"""
Onboarding API: persist the result of the first-run setup wizard.

The frontend collects:
  - The workspace folder the user picked.
  - The list of CLI providers (by short id e.g. "claude", "gemini") they want enabled.
  - Per-CLI auth config (api_key, account email, endpoint, key path, etc.).

This endpoint upserts the workspace, flips `providers.is_enabled` based on the
selection, stores any provided API keys as encrypted `provider_credentials`,
mirrors UI prefs into `user_preferences`, and marks `ui.onboarded = true`.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import sys
import uuid
from backend.services.providers import accounts
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

import aiosqlite
from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field

from backend.api.dependencies import get_current_user_id, get_db
from backend.config import settings
from backend.utils.credentials import encrypt_credential, is_masked_credential
from backend.utils.paths import normalize_workspace_path

router = APIRouter(prefix="/onboarding", tags=["onboarding"])
logger = logging.getLogger(__name__)

# Orchestrator HTTP LLM providers — never disabled by CLI onboarding selection (CRIT-006)
ORCHESTRATOR_LLM_NAMES = frozenset({"grok", "gemini-api", "deepseek-api"})
INFRA_PROVIDER_NAMES = frozenset(
    {"openai", "anthropic", "google", "ollama", "openai-embedding", "openai-tts", "openai-stt", "bob"}
)


from backend.utils import utc_now


def utc_now_iso() -> str:
    return utc_now().isoformat()


class OnboardingWorkspace(BaseModel):
    path: str
    name: Optional[str] = None


class OnboardingCliConfig(BaseModel):
    method: str = "api_key"
    email: Optional[str] = None
    secret: Optional[str] = None
    endpoint: Optional[str] = None
    keyPath: Optional[str] = None
    model: Optional[str] = None
    accountEmail: Optional[str] = None
    accountProvider: Optional[str] = None
    accountPlan: Optional[str] = None


class OnboardingRequest(BaseModel):
    workspace: OnboardingWorkspace
    selected: List[str] = Field(
        default_factory=list,
        description="Provider short ids (e.g. ['claude','gemini','bob']).",
    )
    cli_configs: Dict[str, OnboardingCliConfig] = Field(default_factory=dict)
    shared_email: Optional[str] = None
    preferred_planner: str = "auto"


class OnboardingResponse(BaseModel):
    workspace_id: int
    enabled_providers: List[str]
    stored_credentials: List[str]
    preferences_written: int


async def _upsert_workspace(
    db: aiosqlite.Connection, user_id: int, workspace: OnboardingWorkspace
) -> int:
    """Insert or update a workspace row for this user."""
    path_resolved = normalize_workspace_path(workspace.path)
    name = workspace.name or Path(path_resolved).name or "workspace"
    now = utc_now_iso()

    cur = await db.execute(
        "SELECT id FROM workspaces WHERE user_id = ? AND path = ?",
        (user_id, path_resolved),
    )
    row = await cur.fetchone()
    if row:
        wid = int(row["id"])
        # Release the current selection before claiming the unique active slot.
        await db.execute(
            "UPDATE workspaces SET is_active = 0 WHERE user_id = ? AND is_active = 1 AND id != ?",
            (user_id, wid),
        )
        await db.execute(
            "UPDATE workspaces SET name = ?, path = ?, is_active = 1, updated_at = ? WHERE id = ?",
            (name, path_resolved, now, wid),
        )
        return wid

    await db.execute(
        "UPDATE workspaces SET is_active = 0 WHERE user_id = ? AND is_active = 1",
        (user_id,),
    )
    cur = await db.execute(
        """
        INSERT INTO workspaces (user_id, name, description, path, is_active, created_at, updated_at)
        VALUES (?, ?, ?, ?, 1, ?, ?)
        """,
        (user_id, name, f"Workspace at {path_resolved}", path_resolved, now, now),
    )
    return int(cur.lastrowid or 0)


async def _set_provider_enabled(
    db: aiosqlite.Connection,
    provider_name: str,
    enabled: bool,
    default_model: Optional[str] = None,
) -> Optional[int]:
    """Toggle `is_enabled` on a provider keyed by `name`. Returns provider id."""
    cur = await db.execute(
        "SELECT id FROM providers WHERE name = ?",
        (provider_name,),
    )
    row = await cur.fetchone()
    if not row:
        return None
    pid = int(row["id"])
    if default_model:
        await db.execute(
            "UPDATE providers SET is_enabled = ?, default_model = ?, updated_at = ? WHERE id = ?",
            (1 if enabled else 0, default_model, utc_now_iso(), pid),
        )
    else:
        await db.execute(
            "UPDATE providers SET is_enabled = ?, updated_at = ? WHERE id = ?",
            (1 if enabled else 0, utc_now_iso(), pid),
        )
    return pid


async def _upsert_credential(
    db: aiosqlite.Connection,
    user_id: int,
    provider_id: int,
    cfg: OnboardingCliConfig,
) -> bool:
    """Encrypt + store/refresh a credential row for this provider. Returns True if stored."""
    if cfg.method in {"account", "oauth"}:
        return False
    if not cfg.secret or is_masked_credential(cfg.secret):
        return False

    now = utc_now_iso()
    encrypted = encrypt_credential(cfg.secret)
    additional = {
        "auth_method": cfg.method,
        "endpoint": cfg.endpoint,
        "key_path": cfg.keyPath,
        "account_email": cfg.accountEmail or cfg.email,
        "account_provider": cfg.accountProvider,
        "account_plan": cfg.accountPlan,
        "model": cfg.model,
    }
    additional_json = json.dumps({k: v for k, v in additional.items() if v})

    cur = await db.execute(
        """
        SELECT id FROM provider_credentials
        WHERE user_id = ? AND provider_id = ? AND credential_name = 'default'
        """,
        (user_id, provider_id),
    )
    row = await cur.fetchone()
    if row:
        await db.execute(
            """
            UPDATE provider_credentials
            SET api_key = ?, additional_config = ?, is_active = 1, updated_at = ?
            WHERE id = ?
            """,
            (encrypted, additional_json, now, int(row["id"])),
        )
    else:
        await db.execute(
            """
            INSERT INTO provider_credentials (
                user_id, provider_id, credential_name, api_key,
                additional_config, is_active, created_at, updated_at
            ) VALUES (?, ?, 'default', ?, ?, 1, ?, ?)
            """,
            (user_id, provider_id, encrypted, additional_json, now, now),
        )
    return True


async def _set_preference(
    db: aiosqlite.Connection,
    user_id: int,
    key: str,
    value: Any,
    category: Optional[str] = None,
) -> None:
    """Upsert a single user preference row."""
    if isinstance(value, bool):
        text = "true" if value else "false"
        ptype = "boolean"
    elif isinstance(value, (int, float)):
        text = str(value)
        ptype = "number"
    elif isinstance(value, (dict, list)):
        text = json.dumps(value)
        ptype = "json"
    else:
        text = "" if value is None else str(value)
        ptype = "string"

    now = utc_now_iso()
    await db.execute(
        """
        INSERT INTO user_preferences (user_id, preference_key, preference_value, preference_type, category, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id, preference_key) DO UPDATE SET
            preference_value = excluded.preference_value,
            preference_type = excluded.preference_type,
            category = excluded.category,
            updated_at = excluded.updated_at
        """,
        (user_id, key, text, ptype, category, now, now),
    )


@router.post("/complete", response_model=OnboardingResponse)
async def complete_onboarding(
    payload: OnboardingRequest,
    db: aiosqlite.Connection = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
) -> OnboardingResponse:
    """Persist everything the onboarding wizard collected."""
    if not payload.workspace.path.strip():
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="workspace.path is required",
        )

    path_resolved = normalize_workspace_path(payload.workspace.path)
    if not Path(path_resolved).is_dir():
        raise HTTPException(status_code=400, detail="Choose an existing project folder.")
    workspace_id = await _upsert_workspace(
        db,
        user_id,
        OnboardingWorkspace(path=path_resolved, name=payload.workspace.name),
    )

    selected = set(payload.selected)
    preferred = payload.preferred_planner
    if preferred not in {f"{name}-cli" for name in selected & {"claude", "codex", "gemini"}}:
        preferred = "auto"

    enabled_map: Dict[str, bool] = {}

    # Look up every known provider so we can flip the ones not selected to disabled.
    cur = await db.execute("SELECT id, name, is_enabled FROM providers")
    rows = await cur.fetchall()
    all_provider_names = {row["name"]: int(row["id"]) for row in rows}

    enabled_providers: List[str] = []
    stored_credentials: List[str] = []

    for name, pid in all_provider_names.items():
        existing = next(row for row in rows if row["name"] == name)
        managed = name in {"claude", "codex", "gemini"}
        is_selected = name in selected if managed or name in selected else bool(existing["is_enabled"])
        # Keep orchestrator HTTP LLM providers enabled regardless of CLI picks;
        # preserve existing is_enabled for INFRA_PROVIDER_NAMES rather than forcing True.
        if name in ORCHESTRATOR_LLM_NAMES:
            is_selected = True
        enabled_map[name] = is_selected
        cfg = payload.cli_configs.get(name)
        default_model = cfg.model if (cfg and cfg.model) else None
        await _set_provider_enabled(db, name, is_selected, default_model)
        if is_selected:
            enabled_providers.append(name)
            if cfg and await _upsert_credential(db, user_id, pid, cfg):
                stored_credentials.append(name)

    # Mirror UI preferences for parity with the existing store hydration code.
    prefs_written = 0
    pref_pairs: List[tuple] = [
        ("ui.onboarded", True, "ui"),
        ("ui.workspace.path", path_resolved, "ui"),
        ("ui.workspace.name", payload.workspace.name or Path(path_resolved).name, "ui"),
        ("ui.orchestrator.model", preferred, "ui"),
    ]
    for name in all_provider_names:
        cfg = payload.cli_configs.get(name)
        forced = name in ORCHESTRATOR_LLM_NAMES
        pref_pairs.append((f"cli.{name}.enabled", enabled_map.get(name, name in selected), "cli"))
        pref_pairs.append((f"cli.{name}.configured", bool(cfg) or forced, "cli"))
        if cfg:
            if cfg.model:
                pref_pairs.append((f"cli.{name}.model", cfg.model, "cli"))
            if cfg.method:
                pref_pairs.append((f"cli.{name}.authMethod", cfg.method, "cli"))
            if cfg.endpoint:
                pref_pairs.append((f"cli.{name}.endpoint", cfg.endpoint, "cli"))
            if cfg.accountEmail or cfg.email:
                pref_pairs.append(
                    (f"cli.{name}.accountEmail", cfg.accountEmail or cfg.email, "cli")
                )
            if cfg.accountProvider:
                pref_pairs.append((f"cli.{name}.accountProvider", cfg.accountProvider, "cli"))
            if cfg.accountPlan:
                pref_pairs.append((f"cli.{name}.accountPlan", cfg.accountPlan, "cli"))

    for key, value, category in pref_pairs:
        await _set_preference(db, user_id, key, value, category)
        prefs_written += 1

    await db.commit()

    logger.info(
        "Onboarding complete for user %s: workspace=%s enabled=%s secrets=%s prefs=%s",
        user_id, workspace_id, enabled_providers, stored_credentials, prefs_written,
    )

    return OnboardingResponse(
        workspace_id=workspace_id,
        enabled_providers=enabled_providers,
        stored_credentials=stored_credentials,
        preferences_written=prefs_written,
    )


# ---------------------------------------------------------------------------
# Live CLI Subscription Auth Detection & 1-Click Login
# ---------------------------------------------------------------------------

_ONBOARDING_CLI_SPECS = [
    {
        "id": "claude",
        "installer_slug": "claude-code",
        "name": "Claude Code",
        "plan_label": "Eligible Claude plans",
        "binary": "claude",
        "login_command": "claude auth login --claudeai",
        "auth_hint": "Choose your Claude account when Anthropic opens in your browser. Access depends on your Claude plan.",
        "login_args": ("auth", "login", "--claudeai"),
        "specialty": "Architecture, complex refactors & hard debugging",
    },
    {
        "id": "gemini",
        "installer_slug": "antigravity-cli",
        "name": "Antigravity CLI",
        "plan_label": "Free or Google AI plan",
        "binary": "agy",
        "login_command": "agy login",
        "auth_hint": "Choose the Google account in the browser and complete sign-in.",
        "login_args": ("login",),
        "specialty": "Frontend UI, TypeScript & large-context analysis",
    },
    {
        "id": "codex",
        "installer_slug": "codex-cli",
        "name": "Codex CLI",
        "plan_label": "ChatGPT Free or paid",
        "binary": "codex",
        "login_command": "codex login",
        "auth_hint": "Choose the ChatGPT account you want when OpenAI opens in your browser.",
        "login_args": ("login",),
        "specialty": "Backend APIs, scripts, DevOps & algorithms",
    },
    {
        "id": "copilot",
        "installer_slug": "copilot-cli",
        "name": "Copilot CLI",
        "plan_label": "GitHub Copilot",
        "binary": "copilot",
        "login_command": "copilot",
        "auth_hint": "Signs in with your GitHub account.",
        "login_args": (),
        "specialty": "Tests, GitHub workflows & glue code",
    },
]


async def _probe_single_cli_auth(spec: Dict[str, Any], *, fresh: bool = False) -> Dict[str, Any]:
    """Detect installed state + real OAuth/subscription login state for one CLI."""
    from backend.services.providers.cli_llm import resolve_cli_executable, run_cli

    cli_id = spec["id"]
    exe = resolve_cli_executable(spec["binary"])
    home = Path.home()

    result: Dict[str, Any] = {
        "id": cli_id,
        "installer_slug": spec["installer_slug"],
        "name": spec["name"],
        "plan_label": spec["plan_label"],
        "specialty": spec["specialty"],
        "login_command": spec["login_command"],
        "auth_hint": spec["auth_hint"],
        "installed": exe is not None,
        "version": None,
        "logged_in": False,
        "auth_method": None,
        "account": None,
        "profile": accounts.profile_for(cli_id),
        "auth_detail": "Not installed" if exe is None else "Sign in required",
    }

    if not exe:
        return result

    from backend.services.orchestrator.workflow import WORKERS
    from backend.services.providers.base import ProviderConfig, ProviderHealthStatus

    async def _probe_version() -> Optional[str]:
        if fresh:
            return None
        try:
            version_rc, version, stderr = await run_cli([exe, "--version"], spec["binary"], timeout=8.0)
            if version_rc == 0 and (version or stderr):
                return (version or stderr).splitlines()[0][:80]
        except (OSError, asyncio.TimeoutError):
            pass
        return None

    if cli_id in WORKERS:
        provider = WORKERS[cli_id]
        profile = result["profile"]

        async def _check_health():
            with accounts.for_request(cli_id, None, profile=profile):
                return await provider.health_check(
                    ProviderConfig(provider.provider_id, provider.display_name), force=fresh,
                )

        async def _check_identity():
            # Claude's health_check already populates accounts.identities from `claude auth status`.
            if cli_id == "claude" and not fresh:
                return None
            return await (accounts.verify(cli_id, profile) if fresh else accounts.verify_cached(cli_id, profile))

        version_val, health, identity_val = await asyncio.gather(
            _probe_version(),
            _check_health(),
            _check_identity(),
        )
        result["version"] = version_val
        result["logged_in"] = health.status == ProviderHealthStatus.HEALTHY
        result["auth_method"] = "account" if result["logged_in"] else None
        if result["logged_in"]:
            result["account"] = identity_val or await accounts.verify_cached(cli_id, profile)
        result["auth_detail"] = health.message or "Account check unavailable."
        return result

    result["version"] = await _probe_version()
    if cli_id == "copilot":
        if (home / ".copilot").is_dir() or (home / ".config" / "gh" / "hosts.yml").is_file():
            result["logged_in"] = True
            result["auth_method"] = "oauth"
            result["auth_detail"] = "Signed in · GitHub account"

    return result


@router.get("/cli-auth-status")
async def get_cli_auth_status(
    provider: Optional[str] = None,
    fresh: bool = False,
    db=Depends(get_db),
    _user_id: int = Depends(get_current_user_id),
) -> Dict[str, Any]:
    """Detect installation and real OAuth login state for subscription CLIs."""
    specs = [spec for spec in _ONBOARDING_CLI_SPECS if provider is None or spec["id"] == provider]
    if not specs:
        raise HTTPException(status_code=404, detail="Unknown provider.")
    items = await asyncio.gather(*(_probe_single_cli_auth(spec, fresh=fresh) for spec in specs))
    ready_count = sum(1 for item in items if item["installed"] and item["logged_in"])
    async with db.execute("SELECT slug, profile, label FROM cli_profiles ORDER BY rowid") as cursor:
        profiles = [dict(row) for row in await cursor.fetchall()]
    return {
        "profiles": profiles,
        "clis": list(items),
        "ready_count": ready_count,
        "total": len(items),
    }


@router.get("/accounts")
async def account_list(db=Depends(get_db), user_id: int = Depends(get_current_user_id)):
    from backend.services.orchestrator.capacity import worker_capacities, schedule_capacity_refresh
    async with db.execute("SELECT * FROM cli_profiles ORDER BY slug, active DESC, rowid") as cur:
        profiles = [dict(row) for row in await cur.fetchall()]
    async with db.execute(
        """SELECT slug,profile,account,model,
                  CASE WHEN COUNT(tokens)=COUNT(*) THEN SUM(tokens) END AS tokens, COUNT(*) AS calls
           FROM cli_usage_receipts GROUP BY slug,profile,account,model ORDER BY MAX(id) DESC"""
    ) as cur:
        usage = [dict(row) for row in await cur.fetchall()]
    caps = await worker_capacities(db, user_id)
    schedule_capacity_refresh(set(caps))
    for row in profiles:
        key = (row["slug"], row["profile"])
        row["account"] = accounts.identities.get(key)
        cap = caps.get(row["slug"])
        row["remaining"] = cap.remaining if row["active"] and cap and cap.source != "Configured cap" else None
    return {"profiles": profiles, "usage": usage}


async def _known_profile(db, slug, profile):
    async with db.execute("SELECT 1 FROM cli_profiles WHERE slug=? AND profile=?", (slug, profile)) as cur:
        if not await cur.fetchone():
            raise HTTPException(404, "Unknown provider profile.")


class NewProfile(BaseModel):
    label: str = Field(min_length=1, max_length=48)


@router.post("/accounts/{slug}")
async def add_profile(slug: str, body: NewProfile, db=Depends(get_db), user_id: int = Depends(get_current_user_id)):
    if slug not in accounts.VARIABLES or not body.label.strip():
        raise HTTPException(400, "Choose a profile name for Codex or Claude.")
    profile = uuid.uuid4().hex
    await db.execute("INSERT INTO cli_profiles(slug,profile,label) VALUES (?,?,?)", (slug,profile,body.label.strip()))
    await db.commit()
    return {"profile": profile}


@router.post("/accounts/{slug}/{profile}/verify")
async def verify_profile(slug: str, profile: str, activate: bool = False, db=Depends(get_db),
                         user_id: int = Depends(get_current_user_id)):
    from backend.services.orchestrator.workflow import WORKERS
    from backend.services.orchestrator import capacity
    await _known_profile(db, slug, profile)
    account = await accounts.verify(slug, profile)
    if activate and not account:
        raise HTTPException(409, "The CLI has not verified this profile yet. Finish signing in first.")
    if activate:
        async with accounts.switch_lock:
            async with db.execute("SELECT 1 FROM task_queue WHERE status='running' AND agent_slug=?", (slug,)) as cur:
                running = await cur.fetchone()
            if running or accounts.busy.get(slug):
                raise HTTPException(409, "This provider is working. Switch after the current task finishes.")
            await db.execute("UPDATE cli_profiles SET active=0 WHERE slug=?", (slug,))
            await db.execute("UPDATE cli_profiles SET active=1 WHERE slug=? AND profile=?", (slug,profile))
            # Wake this provider's automatic quota waits only. A manual
            # handoff or a pending decision must survive an account switch.
            if accounts.active.get(slug, "default") != profile:
                await db.execute(
                    """UPDATE task_queue SET payload=json_remove(payload,'$.wait_until','$.wait_reason')
                       WHERE status='queued' AND division_id LIKE 'workflow:%' AND agent_slug=?
                         AND json_valid(payload) AND json_extract(payload,'$.wait_until') IS NOT NULL
                         AND COALESCE(json_extract(payload,'$.wait_for'),json_extract(payload,'$.handoff_to'),
                                      json_extract(payload,'$.approval'),json_extract(payload,'$.budget_hold'),
                                      json_extract(payload,'$.handoff_hold'),json_extract(payload,'$.pending_question'))
                             IS NULL""",
                    (slug,),
                )
            await db.commit()
            accounts.active[slug] = profile
            WORKERS[slug]._auth_cache = None
            capacity.invalidate_capacity(slug)
            from backend.services.orchestrator.router import invalidate_health_cache
            invalidate_health_cache(f"{slug}-cli")
    return {"account": account, "active": accounts.profile_for(slug) == profile}


@router.post("/cli-login/{slug}")
async def start_cli_login_terminal(
    slug: str,
    profile: Optional[str] = None,
    db: aiosqlite.Connection = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
) -> Dict[str, Any]:
    """Spawn a live interactive terminal and start the CLI's official browser OAuth login."""
    from backend.services.orchestrator.benchmarks import canonical_agent_slug
    from backend.services.pty_service import pty_manager, PtyLimitError, PTY_AVAILABLE
    from backend.services.providers.cli_llm import build_subscription_env, resolve_cli_executable

    if not PTY_AVAILABLE:
        raise HTTPException(
            status_code=status.HTTP_501_NOT_IMPLEMENTED,
            detail="Native terminal is unavailable on this platform.",
        )

    canon = canonical_agent_slug(slug)
    spec = next((s for s in _ONBOARDING_CLI_SPECS if s["id"] == canon), None)
    if not spec:
        raise HTTPException(status_code=404, detail=f"Unknown CLI '{slug}'")

    executable = resolve_cli_executable(spec["binary"])
    if not executable:
        raise HTTPException(status_code=409, detail=f"Install {spec['name']} before signing in.")
    argv = [executable, *spec["login_args"]]
    if sys.platform == "win32" and Path(executable).suffix.lower() in (".cmd", ".bat"):
        # Windows npm launchers are scripts. Run only the resolved, known vendor login command.
        ps = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32/WindowsPowerShell/v1.0/powershell.exe"
        quoted_executable = executable.replace("'", "''")
        vendor_args = " ".join(spec["login_args"])
        argv = [str(ps), "-NoLogo", "-NoProfile", "-Command", f"& '{quoted_executable}' {vendor_args}"]
    if canon in {"claude", "codex", "gemini"}:
        profile = profile or accounts.profile_for(canon)
        await _known_profile(db, canon, profile)
        if accounts.busy.get(canon):
            raise HTTPException(409, "Wait for the provider to finish before signing in.")
        for directory in accounts.profile_env(canon, profile).values():
            Path(directory).mkdir(mode=0o700, parents=True, exist_ok=True)
    elif profile:
        raise HTTPException(400, "Unsupported profile.")
    env = build_subscription_env(spec["binary"], profile)
    env.pop("CI", None)
    cwd = settings.temp_dir / "account-setup"
    cwd.mkdir(parents=True, exist_ok=True)

    # Account setup runs outside the workspace and is separate from provider shells.
    now = utc_now_iso()
    cur = await db.execute(
        """
        INSERT INTO cli_runtimes (
            session_id, provider_id, process_id, command,
            working_directory, status, started_at
        ) VALUES (NULL, ?, NULL, ?, ?, 'running', ?)
        """,
        (None, spec["login_command"], str(cwd), now),
    )
    await db.commit()
    runtime_id = int(cur.lastrowid or 0)
    pty_manager.bind_loop(asyncio.get_running_loop())
    creation = asyncio.create_task(
        asyncio.to_thread(
            pty_manager.create,
            runtime_id=runtime_id, provider_id=None,
            provider_name=f"{spec['name']} sign-in", cwd=str(cwd), user_id=user_id,
            argv=argv, env=env,
        )
    )
    try:
        session = await asyncio.wait_for(asyncio.shield(creation), timeout=10)
        if session.pid is not None:
            await db.execute(
                "UPDATE cli_runtimes SET process_id = ? WHERE id = ?",
                (session.pid, runtime_id),
            )
            await db.commit()
        token = pty_manager.generate_ws_token(runtime_id)
    except (Exception, asyncio.CancelledError) as exc:
        # A timed-out thread can still create a terminal after its HTTP
        # request ends. Reap it as soon as creation finishes.
        def cleanup(task):
            if not task.cancelled() and task.exception() is None:
                pty_manager.remove(runtime_id)

        creation.add_done_callback(cleanup)
        await db.execute(
            "UPDATE cli_runtimes SET status = 'failed', completed_at = ? WHERE id = ?",
            (utc_now_iso(), runtime_id),
        )
        await db.commit()
        if isinstance(exc, asyncio.CancelledError):
            raise
        if isinstance(exc, asyncio.TimeoutError):
            raise HTTPException(504, "Timed out opening the sign-in window. Try again.") from None
        if isinstance(exc, PtyLimitError):
            raise HTTPException(status_code=409, detail=str(exc)) from None
        logger.exception("Could not start %s account sign-in", canon)
        raise HTTPException(status_code=503, detail="Could not open the provider sign-in window.") from None
    return {
        "runtime_id": runtime_id,
        "ws_url": f"/ws/terminals/{runtime_id}?token={token}",
        "login_command": spec["login_command"],
        "name": spec["name"],
        "auth_hint": spec["auth_hint"],
    }
