"""
CLI Tool Layer (Subagent 1 — Part C of ORCHESTRATOR_V0.9.md).

Provides build_command(), run_task(), set_model(), set_mode(), get_usage(),
login(), and stop() — the abstract MCP-facing operations that the central AI
uses to drive worker CLIs (Claude Code, Gemini CLI, Codex CLI, Copilot CLI)
without hardcoding per-CLI flags elsewhere.

Safety:
  MU-3 — DESTRUCTIVE_DENY blocks obviously destructive shell commands.
  MU-5 — owns_files scope is threaded through run_task(); enforcement TODO.
  MU-8 — shlex.quote() wraps every interpolated value; control bytes stripped.
"""

from __future__ import annotations

import json
import logging
import re
import shlex
import sys
from functools import lru_cache
from pathlib import Path
from typing import Any, Dict, List, Optional

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Path helpers
# ---------------------------------------------------------------------------

_JSON_PATH = Path(__file__).parent / "cli_commands.json"

# Slug → human-readable provider_name stored in PtySession.provider_name.
_SLUG_TO_PROVIDER_NAME: Dict[str, str] = {
    "claude":       "Claude Code",
    "claude-code":  "Claude Code",
    "gemini":       "Gemini CLI",
    "gemini-cli":   "Gemini CLI",
    "codex":        "Codex CLI",
    "codex-cli":    "Codex CLI",
    "copilot":      "Copilot CLI",
    "copilot-cli":  "GitHub Copilot CLI",
    "cline":        "Cline CLI",
}


# ---------------------------------------------------------------------------
# Command registry loading
# ---------------------------------------------------------------------------

@lru_cache(maxsize=1)
def load_cli_commands() -> Dict[str, Any]:
    """Load and cache cli_commands.json.  Returns the full dict."""
    try:
        with open(_JSON_PATH, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        logger.debug("Loaded cli_commands.json (%d slugs)", len(data))
        return data
    except Exception as exc:
        logger.error("Failed to load cli_commands.json: %s", exc)
        return {}


def _verb_template(slug: str, verb: str) -> str:
    """Return the raw template string for (slug, verb), falling back to _default."""
    commands = load_cli_commands()
    entry = commands.get(slug) or commands.get("_default") or {}
    return entry.get(verb, "")


# ---------------------------------------------------------------------------
# MU-8 — safe interpolation
# ---------------------------------------------------------------------------

_CTRL_RE = re.compile(r"[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f]")


def _strip_control(text: str) -> str:
    """Remove ASCII control bytes (excluding TAB/LF/CR) from text."""
    return _CTRL_RE.sub("", text)


def quote_for_shell(value: str, shell: Optional[str] = None) -> str:
    """Quote a value safely for PowerShell (Windows) or POSIX shells (bash/zsh)."""
    clean = _strip_control(str(value)).replace("\r\n", " ").replace("\n", " ").replace("\r", " ")
    target = (shell or ("powershell" if sys.platform == "win32" else "posix")).lower()
    if "powershell" in target or "pwsh" in target:
        return "'" + clean.replace("'", "''") + "'"
    return shlex.quote(clean)


def build_command(
    slug: str,
    verb: str,
    prompt: Optional[str] = None,
    model: Optional[str] = None,
    mode: Optional[str] = None,
    shell: Optional[str] = None,
) -> str:
    """Fill a cli_commands.json template and return the ready-to-run string.

    All interpolated values are shell-quoted for the target OS shell (MU-8).
    """
    effective_verb = "interactive" if (verb == "run" and mode == "interactive") else verb
    template = _verb_template(slug, effective_verb)
    if not template and effective_verb == "interactive":
        template = _verb_template(slug, "run")
    if not template:
        return ""

    if prompt is not None:
        safe_prompt = quote_for_shell(prompt, shell=shell)
        template = template.replace("{prompt}", safe_prompt)
    else:
        template = template.replace("{prompt}", "").strip()

    if model is not None:
        safe_model = quote_for_shell(model, shell=shell)
        template = template.replace("{model}", safe_model)

    commands = load_cli_commands()
    entry = commands.get(slug) or commands.get("_default") or {}
    run_tpl = entry.get("run", "")
    bin_name = quote_for_shell(run_tpl.split()[0], shell=shell) if run_tpl else slug
    template = template.replace("{bin}", bin_name)

    if verb == "run" and mode and mode != "interactive":
        mode_flag = _verb_template(slug, mode)
        if mode_flag:
            template = f"{template} {mode_flag}"

    if verb == "run" and model is not None and model.strip():
        model_flag = _verb_template(slug, "model")
        if model_flag:
            safe_model = quote_for_shell(model.strip(), shell=shell)
            model_flag = model_flag.replace("{model}", safe_model)
            template = f"{template} {model_flag}"

    return template.strip()


# ---------------------------------------------------------------------------
# MU-3 — destructive command deny-list
# ---------------------------------------------------------------------------

# Patterns that should never be injected into a PTY by the tool layer (MU-3).
# Named DESTRUCTIVE_DENY for discoverability; also accessible via _DESTRUCTIVE_PATTERNS.
DESTRUCTIVE_DENY: List[re.Pattern[str]] = [
    re.compile(r"\brm\s+-[^\s]*r[^\s]*\s", re.IGNORECASE),           # rm -rf / rm -r
    re.compile(r"\brm\s+--recursive\b", re.IGNORECASE),
    re.compile(r"\bmkfs\b", re.IGNORECASE),                           # mkfs.*
    re.compile(r"\bdd\b.*\bof=", re.IGNORECASE),                      # dd if= of=
    re.compile(r":\(\)\s*\{.*:\|:.*&", re.DOTALL),                    # fork bomb :(){:|:&};:
    re.compile(r"\bgit\s+push\s+.*--force\b", re.IGNORECASE),         # git push --force
    re.compile(r"\bcurl\b[^|]*\|[^|]*\bsh\b", re.IGNORECASE),        # curl | sh
    re.compile(r"\bwget\b[^|]*\|[^|]*\bsh\b", re.IGNORECASE),        # wget | sh
    re.compile(r"\bshutdown\b", re.IGNORECASE),                       # shutdown
    re.compile(r"\breboot\b", re.IGNORECASE),                         # reboot
    re.compile(r"\bpoweroff\b", re.IGNORECASE),                       # poweroff
    re.compile(r"\bnpm\s+publish\b", re.IGNORECASE),                  # npm publish
    re.compile(r"\bpip\s+install\b.*--break-system-packages\b", re.IGNORECASE),
    re.compile(r"\bsudo\b", re.IGNORECASE),                           # sudo escalation
    re.compile(r"\bchmod\s+777\b", re.IGNORECASE),                    # chmod 777
]


_WRITE_TARGET_RE = re.compile(
    r"(?:edit|modify|write|overwrite|delete|remove|update)\s+`?([A-Za-z0-9_./\\-]+\.[A-Za-z0-9]{1,8})`?",
    re.IGNORECASE,
)


def check_ownership_scope(
    prompt: str,
    owns_files: Optional[List[str]],
    reads_files: Optional[List[str]] = None,
) -> List[str]:
    """Return file paths targeted for mutation in *prompt* that lie outside *owns_files* (MU-5)."""
    if not owns_files:
        return []
    allowed = {p.replace("\\", "/").lstrip("./").lower() for p in owns_files if p}
    read_only = {p.replace("\\", "/").lstrip("./").lower() for p in (reads_files or []) if p}
    violations: List[str] = []
    for match in _WRITE_TARGET_RE.finditer(prompt or ""):
        candidate = match.group(1).replace("\\", "/").lstrip("./")
        low = candidate.lower()
        # Allow exact match, basename match, or directory prefix match
        in_scope = any(
            low == a or low.startswith(a.rstrip("/") + "/") or Path(low).name == a
            for a in allowed
        )
        if not in_scope and (low in read_only or "/" in candidate):
            if candidate not in violations:
                violations.append(candidate)
    return violations


def check_safe(command: str) -> None:
    """Raise ValueError if *command* matches the destructive deny-list (MU-3)."""
    for pattern in DESTRUCTIVE_DENY:
        if pattern.search(command):
            raise ValueError(
                f"Command blocked by destructive deny-list (MU-3): matched /{pattern.pattern}/"
            )


# ---------------------------------------------------------------------------
# PTY resolution helpers
# ---------------------------------------------------------------------------

def _find_session_for_slug(slug: str) -> Any:
    """Return the live PtySession for *slug*, or None if not found.

    Matches by provider_name (case-insensitive) using _SLUG_TO_PROVIDER_NAME.
    Falls back to matching the slug string itself against provider_name.
    """
    try:
        from backend.services.pty_service import pty_manager  # lazy import
    except ImportError:
        logger.warning("pty_service not available; no PTY lookup possible")
        return None

    target_name = _SLUG_TO_PROVIDER_NAME.get(slug, slug).lower()
    for session in pty_manager.list_active():
        if session.provider_name and session.provider_name.lower() == target_name:
            return session
        # Fuzzy: slug substring match against provider_name
        if slug.lower() in (session.provider_name or "").lower():
            return session
    return None


# ---------------------------------------------------------------------------
# Public tool functions
# ---------------------------------------------------------------------------

def run_task(
    slug: str,
    prompt: str,
    model: Optional[str] = None,
    mode: str = "auto",
    owns_files: Optional[List[str]] = None,
) -> Dict[str, Any]:
    """Build the run command for *slug*, safety-check it, and write it to the PTY.

    Args:
        slug:        CLI slug (e.g. "claude-code").
        prompt:      The task description / instruction.
        model:       Optional model override (e.g. "claude-opus-4-5").
        mode:        Permission mode: "auto" | "yolo" | "interactive".
        owns_files:  Declared file-ownership scope for this agent (MU-5).
                     # TODO(0.9.1): before writing to the PTY, parse the prompt
                     #              for file references and reject any that fall
                     #              outside this list.

    Returns:
        Dict with keys: status, command, agent.
        status is one of: "dispatched", "no_runtime", "blocked", "error".
    """
    if owns_files:
        violations = check_ownership_scope(prompt, owns_files)
        if violations:
            return {
                "status": "blocked",
                "command": "",
                "agent": slug,
                "error": f"Prompt targets files outside owns_files scope: {', '.join(violations)}",
                "owns_files": owns_files,
            }

    try:
        command = build_command(slug, "run", prompt=prompt, model=model, mode=mode)
    except Exception as exc:
        logger.exception("build_command failed for slug=%s", slug)
        return {"status": "error", "command": "", "agent": slug, "error": str(exc)}

    if not command:
        return {
            "status": "error",
            "command": command,
            "agent": slug,
            "error": f"No 'run' template for slug '{slug}'",
        }

    try:
        check_safe(command)
    except ValueError as exc:
        logger.warning("run_task blocked for slug=%s: %s", slug, exc)
        return {"status": "blocked", "command": command, "agent": slug, "error": str(exc)}

    session = _find_session_for_slug(slug)
    if session is None:
        return {"status": "no_runtime", "command": command, "agent": slug}

    session.write(command + "\r")
    logger.info("run_task dispatched slug=%s command=%r", slug, command)
    # owns_files is included in the response so callers can audit scope (MU-5).
    return {
        "status": "dispatched",
        "command": command,
        "agent": slug,
        "owns_files": owns_files,
    }


def set_model(slug: str, model: str) -> Dict[str, Any]:
    """Write the model-selection command into the agent's PTY.

    For interactive CLIs that support a /model slash command this writes the
    flag form; for non-interactive use callers should pass model into run_task.
    """
    session = _find_session_for_slug(slug)
    if session is None:
        return {"status": "no_runtime", "agent": slug}

    command = build_command(slug, "model", model=model)
    if not command:
        return {"status": "error", "agent": slug, "error": f"No 'model' template for '{slug}'"}

    session.write(command + "\r")
    return {"status": "dispatched", "command": command, "agent": slug}


def set_mode(slug: str, mode: str) -> Dict[str, Any]:
    """Write the mode-selection flag into the agent's PTY.

    *mode* must be "auto" or "yolo"; "interactive" is a no-op (already there).
    """
    if mode == "interactive":
        return {"status": "ok", "agent": slug, "note": "interactive mode; no command needed"}

    if mode not in ("auto", "yolo"):
        return {"status": "error", "agent": slug, "error": f"Unknown mode '{mode}'"}

    session = _find_session_for_slug(slug)
    if session is None:
        return {"status": "no_runtime", "agent": slug}

    flag = _verb_template(slug, mode)
    if not flag:
        return {"status": "error", "agent": slug, "error": f"No '{mode}' template for '{slug}'"}

    session.write(flag + "\r")
    return {"status": "dispatched", "command": flag, "agent": slug}


def get_usage(slug: str) -> Dict[str, Any]:
    """Write the usage command to the PTY and return best-effort metadata.

    The actual usage numbers must be parsed from the PTY output stream; this
    function only dispatches the query.  Full parsing is handled by
    backend/services/cli_usage.py (Subagent 2 — TODO(0.9.1)).
    """
    session = _find_session_for_slug(slug)
    if session is None:
        return {"status": "no_runtime", "agent": slug}

    command = _verb_template(slug, "usage")
    if not command:
        return {
            "status": "error",
            "agent": slug,
            "error": f"No 'usage' template for '{slug}'",
        }

    session.write(command + "\r")
    return {"status": "dispatched", "command": command, "agent": slug}


def login(slug: str) -> Dict[str, Any]:
    """Write the login command into the agent's PTY for the user to complete."""
    session = _find_session_for_slug(slug)
    if session is None:
        return {"status": "no_runtime", "agent": slug}

    command = _verb_template(slug, "login")
    if not command:
        return {"status": "error", "agent": slug, "error": f"No 'login' template for '{slug}'"}

    session.write(command + "\r")
    return {"status": "dispatched", "command": command, "agent": slug}


def stop(slug: str) -> Dict[str, Any]:
    """Send a graceful interrupt (Ctrl-C) to the agent's PTY (MU-3 / Q-3).

    If a slug-specific stop command exists in cli_commands.json it is written
    first; then Ctrl-C is always sent as a fallback.
    """
    session = _find_session_for_slug(slug)
    if session is None:
        return {"status": "no_runtime", "agent": slug}

    stop_cmd = _verb_template(slug, "stop")
    if stop_cmd:
        session.write(stop_cmd + "\r")

    # Ctrl-C as a universal graceful interrupt.
    session.write("\x03")
    return {"status": "dispatched", "command": stop_cmd or "<Ctrl-C>", "agent": slug}
