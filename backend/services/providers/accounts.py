"""Single-user desktop CLI profile selection. Never read or copy vendor credential files."""
import asyncio
from contextlib import contextmanager
from contextvars import ContextVar
import hashlib
import os
import subprocess
from pathlib import Path
import re
import time

import aiosqlite

from backend.config import settings

VARIABLES = {"claude": "CLAUDE_CONFIG_DIR", "codex": "CODEX_HOME"}
active: dict[str, str] = {}
identities: dict[tuple[str, str], str] = {}
_verified_at: dict[tuple[str, str], float] = {}
_VERIFY_CACHE_TTL_S = 45.0
busy: dict[str, int] = {}
switch_lock = asyncio.Lock()


_override = ContextVar("cli_profile_override", default=None)


@contextmanager
def for_request(slug, choice):
    token = _override.set((slug, choice) if choice else None)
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
        active.clear()
        active.update({row[0]: row[1] for row in await cur.fetchall()})


async def receipt(slug, profile, account, model, tokens):
    async with aiosqlite.connect(settings.database_path.resolve(), timeout=3) as db:
        await db.execute(
            "INSERT INTO cli_usage_receipts(slug,profile,account,model,tokens) VALUES (?,?,?,?,?)",
            (slug, profile, account or "Unverified identity", model, tokens or None),
        )
        await db.commit()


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
        if value.get("loggedIn") and value.get("authMethod") in {"claude.ai", "oauth", "subscription"}:
            return identity(value.get("email"))
        return None


async def verify(slug, profile):
    key = (slug, profile)
    try:
        account = await probe(slug, profile)
    except (asyncio.TimeoutError, ValueError, OSError, subprocess.TimeoutExpired, AttributeError, TypeError):
        account = None
    if account:
        identities[key] = account
        _verified_at[key] = time.monotonic()
    else:
        identities.pop(key, None)
        _verified_at.pop(key, None)
    return account


async def verify_cached(slug, profile):
    key = (slug, profile)
    cached = identities.get(key)
    checked = _verified_at.get(key, 0.0)
    if cached and (time.monotonic() - checked) < _VERIFY_CACHE_TTL_S:
        return cached
    return await verify(slug, profile)
