"""Single-user desktop CLI profile selection. Never read or copy vendor credential files."""
import asyncio
from contextlib import closing, contextmanager
from contextvars import ContextVar
import hashlib
import os
import subprocess
from pathlib import Path
import re
import sqlite3
import time

from backend.config import settings

VARIABLES = {"claude": "CLAUDE_CONFIG_DIR", "codex": "CODEX_HOME"}
active: dict[str, str] = {}
identities: dict[tuple[str, str], str] = {}
_verified_at: dict[tuple[str, str], float] = {}
_VERIFY_CACHE_TTL_S = 300.0
busy: dict[str, int] = {}
switch_lock = asyncio.Lock()


_override = ContextVar("cli_profile_override", default=None)


@contextmanager
def for_request(slug, choice, *, profile=None):
    """Pin an ordinary request to the selected profile or carry one explicit approval."""
    token = _override.set((slug, choice, profile) if choice or profile else None)
    try:
        yield
    finally:
        _override.reset(token)


def request_choice(slug):
    override = _override.get()
    return override[1] if override and override[0] == slug else None


def profile_for(slug):
    choice = request_choice(slug)
    if choice:
        return choice["profile"]
    override = _override.get()
    if override and override[0] == slug and override[2]:
        return override[2]
    return active.get(slug, "default")


def profile_env(slug, profile):
    if profile == "default":
        return {}
    if slug not in VARIABLES or not re.fullmatch("[a-f0-9]{32}", profile):
        raise ValueError("Invalid account profile.")
    root = Path(os.environ.get("LOCALAPPDATA") or Path.home()) / ".orchestrator-cli" / "profiles"
    return {VARIABLES[slug]: str(root / slug / profile)}


def identity(email):
    if not isinstance(email, str) or not re.fullmatch(r"[^@\s]+@[^@\s]+", email.strip()):
        return None
    normalized = email.strip().casefold()
    local, domain = normalized.split("@")
    tag = hashlib.sha256(normalized.encode()).hexdigest()[:8]
    return f"{local[:2]}***@{domain} · {tag}"


async def restore(db):
    async with db.execute("SELECT slug,profile FROM cli_profiles WHERE active=1") as cur:
        rows = await cur.fetchall()
        active.clear()
        active.update({row[0]: row[1] for row in rows})


async def receipt(slug, profile, account, model, tokens):
    path = settings.database_path.resolve()

    def write():
        # A detached receipt can be cancelled while opening the database.
        # Keep open, commit and close on one thread even if the event loop exits.
        with closing(sqlite3.connect(path, timeout=15)) as db:
            db.execute(
                "INSERT INTO cli_usage_receipts(slug,profile,account,model,tokens) VALUES (?,?,?,?,?)",
                (slug, profile, account or "Unverified identity", model, tokens),
            )
            db.commit()

    await asyncio.to_thread(write)


async def probe(slug, profile):
    """Use official status commands. Never trust a saved label or an old session."""
    import json
    import tempfile
    from .cli_llm import resolve_cli_executable, run_cli
    binary = "agy" if slug == "gemini" else slug
    exe = resolve_cli_executable(binary)
    if not exe:
        return None
    with tempfile.TemporaryDirectory() as folder:
        if slug == "codex":
            from backend.services.orchestrator.capacity import _codex_request
            data = await _codex_request("account/read", profile)
            account = data.get("account") or {}
            return identity(account.get("email")) if account.get("type") == "chatgpt" else None
        args = ["login", "--status"] if slug == "gemini" else ["auth", "status"]
        rc, output, stderr = await run_cli([exe, *args], binary, cwd=folder, timeout=10, profile=profile)
        if rc:
            return None
        if slug == "gemini":
            match = re.search(r"Signed in as\s+([^\s]+@[^\s]+)", output + "\n" + stderr, re.I)
            return identity(match[1]) if match else None
        value = json.loads(output)
        method = str(value.get("authMethod") or "").lower()
        if value.get("loggedIn") is True and method in {"claude.ai", "oauth", "subscription"}:
            return identity(value.get("email"))
        return None


def remember_identity(slug, profile, account):
    key = (slug, profile)
    if account:
        identities[key] = account
        _verified_at[key] = time.monotonic()
    else:
        identities.pop(key, None)
        _verified_at.pop(key, None)


async def verify(slug, profile):
    try:
        account = await probe(slug, profile)
    except (asyncio.TimeoutError, ValueError, OSError, subprocess.TimeoutExpired, AttributeError, TypeError):
        account = None
    remember_identity(slug, profile, account)
    return account


async def verify_cached(slug, profile):
    key = (slug, profile)
    cached = identities.get(key)
    checked = _verified_at.get(key, 0.0)
    if cached and (time.monotonic() - checked) < _VERIFY_CACHE_TTL_S:
        return cached
    return await verify(slug, profile)
