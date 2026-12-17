"""Shared-context briefing, panel command builder, and completion sentinel parsing.

Keeps every worker CLI (Claude Code, Gemini CLI, Codex CLI, Copilot, custom CLIs)
synchronized inside ONE shared context by writing a concise per-agent brief file
under `<workspace>/shared/context/` and emitting an OS-safe command wrapped with
a completion sentinel so persistent shells report done/failed status in real time.
"""

from __future__ import annotations

import logging
import re
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from backend.services import artifact_lock as _alock
from backend.services.orchestrator.benchmarks import canonical_agent_slug
from backend.services.tools.cli_tools import (
    build_command,
    check_ownership_scope,
    check_safe,
    quote_for_shell,
)

logger = logging.getLogger(__name__)

# Matches sentinel emitted after a dispatched CLI finishes inside a persistent PTY.
COMPLETION_SENTINEL_RE = re.compile(
    r"__ORCH_DONE__:([a-z0-9_-]+):(-?\d+)",
    re.IGNORECASE,
)

_MENTION_RE = re.compile(r"(?:^|\s)@([a-z0-9_-]+)\b", re.IGNORECASE)
_ANSI_RE = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)")


def strip_ansi(text: str) -> str:
    return _ANSI_RE.sub("", text or "")


def parse_direct_agent_mentions(
    message: str,
    enabled_slugs: List[str],
) -> Tuple[List[str], str]:
    """Extract leading or inline @agent targets (e.g. '@claude', '@gemini', '@codex', '@all').

    Returns (matched_db_slugs, cleaned_message). If no known agent is mentioned,
    returns ([], message).
    """
    if not message or not enabled_slugs:
        return [], message

    enabled_set = {s.lower() for s in enabled_slugs}
    targets: List[str] = []
    seen = set()

    for m in _MENTION_RE.finditer(message):
        token = m.group(1).lower()
        if token == "all":
            for slug in enabled_slugs:
                if slug.lower() not in seen:
                    seen.add(slug.lower())
                    targets.append(slug.lower())
            continue
        canon = canonical_agent_slug(token)
        if canon in enabled_set and canon not in seen:
            seen.add(canon)
            targets.append(canon)

    if not targets:
        return [], message

    # Remove only matched @mentions from the task text so the prompt reads naturally.
    def _strip_match(match: re.Match[str]) -> str:
        tok = match.group(1).lower()
        if tok == "all" or canonical_agent_slug(tok) in enabled_set:
            return " "
        return match.group(0)

    cleaned = re.sub(r"\s+", " ", _MENTION_RE.sub(_strip_match, message)).strip()
    return targets, (cleaned or message.strip())


async def write_agent_context_brief(
    *,
    workspace_path: Optional[str],
    agent_slug: str,
    task: str,
    session_history: Optional[List[Dict[str, str]]] = None,
    owns_files: Optional[List[str]] = None,
    reads_files: Optional[List[str]] = None,
    depends_on: Optional[List[str]] = None,
    shared_files: Optional[List[str]] = None,
) -> Optional[Path]:
    """Persist a structured shared-context brief for *agent_slug* under workspace/shared/context/."""
    if not workspace_path:
        return None
    root = Path(workspace_path).resolve()
    if not root.is_dir():
        return None

    slug = canonical_agent_slug(agent_slug)
    ctx_dir = (root / "shared" / "context").resolve()
    try:
        ctx_dir.relative_to(root)
    except ValueError:
        return None
    ctx_dir.mkdir(parents=True, exist_ok=True)

    lines: List[str] = [
        f"# Shared Orchestrator Brief — `{slug}`",
        "",
        "## Your Assigned Task",
        task.strip(),
        "",
    ]

    if owns_files:
        lines.append("## Exclusive File Ownership (only you should edit these)")
        for f in owns_files:
            lines.append(f"- `{f}`")
        lines.append("")

    if reads_files:
        lines.append("## Shared Files to Read (do not overwrite)")
        for f in reads_files:
            lines.append(f"- `{f}`")
        lines.append("")

    if depends_on:
        lines.append(f"## Upstream Dependencies: {', '.join(depends_on)}")
        lines.append("")

    # Include current divisions.md if present so this agent knows what sibling panels are doing.
    divisions_fp = root / "shared" / "divisions.md"
    if divisions_fp.is_file():
        try:
            div_text = divisions_fp.read_text(encoding="utf-8", errors="replace").strip()
            if div_text:
                lines.extend(["## Team Plan (`shared/divisions.md`)", div_text[:3500], ""])
        except Exception:
            pass

    # Include recent outputs from sibling agents if present.
    outputs_dir = root / "shared" / "outputs"
    if outputs_dir.is_dir():
        sibling_sections: List[str] = []
        for out_fp in sorted(outputs_dir.glob("*.md")):
            if out_fp.stem.lower() == slug:
                continue
            try:
                body = out_fp.read_text(encoding="utf-8", errors="replace").strip()
                if body:
                    sibling_sections.append(f"### Output from `{out_fp.stem}`\n{body[-1800:]}")
            except Exception:
                continue
        if sibling_sections:
            lines.append("## Recent Sibling Agent Outputs")
            lines.extend(sibling_sections)
            lines.append("")

    # Include recent conversation context (one shared context across chat & panels).
    if session_history:
        lines.append("## Shared Session Conversation")
        for msg in session_history[-8:]:
            role = str(msg.get("role", "user")).capitalize()
            if msg.get("author"):
                role += f" ({msg['author']})"
            body = str(msg.get("content", "")).strip()
            if body:
                lines.append(f"- **{role}**: {body[:600]}")
        lines.append("")

    if shared_files:
        lines.append("## Attached Context Files (under `shared/`)")
        for sf in shared_files[:12]:
            lines.append(f"- `shared/{sf}`")
        lines.append("")

    target = (ctx_dir / f"brief-{slug}.md").resolve()
    try:
        target.relative_to(root)
    except ValueError:
        return None
    await _alock.locked_write(target, "\n".join(lines).rstrip() + "\n")
    return target


def build_panel_dispatch_command(
    *,
    slug: str,
    task: str,
    shell: Optional[str] = None,
    model: Optional[str] = None,
    mode: str = "auto",
    brief_rel_path: Optional[str] = None,
    owns_files: Optional[List[str]] = None,
    reads_files: Optional[List[str]] = None,
    custom_cli: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Build a shell-safe command to dispatch *task* into an agent's PTY panel.

    Returns { status, command, agent, error? }.
    """
    canon = canonical_agent_slug(slug)
    shell_target = (shell or ("powershell" if sys.platform == "win32" else "posix")).lower()
    is_ps = "powershell" in shell_target or "pwsh" in shell_target

    if owns_files:
        violations = check_ownership_scope(task, owns_files, reads_files)
        if violations:
            return {
                "status": "blocked",
                "command": "",
                "agent": canon,
                "error": f"Task targets files outside owns_files: {', '.join(violations)}",
            }

    # Compose concise prompt referencing the shared context brief so CLI stays aligned
    # without hitting OS command-line length limits.
    prompt_parts = [task.strip()]
    if brief_rel_path:
        prompt_parts.append(
            f"First read shared context brief at {brief_rel_path} so you stay aligned with the chat session and other agents."
        )
    if owns_files:
        prompt_parts.append(f"Only modify your owned files: {', '.join(owns_files)}.")
    full_prompt = " ".join(p for p in prompt_parts if p)

    if custom_cli:
        cmd_bin = str(custom_cli.get("command") or "").strip()
        args_tpl = str(custom_cli.get("args_template") or "{prompt}")
        quoted = quote_for_shell(full_prompt, shell=shell_target)
        rendered_args = args_tpl.replace("{prompt}", quoted)
        base_cmd = f"{cmd_bin} {rendered_args}".strip()
    else:
        # Only forward model override if non-empty and not a placeholder
        clean_model = (model or "").strip()
        if clean_model.lower() in {"", "auto", "default"}:
            clean_model = None

        # Smart fallback: if dispatching to Gemini without GEMINI_API_KEY and
        # Google's Antigravity CLI (`agy`) is installed, run `agy` (Google deprecated
        # individual OAuth on legacy gemini-cli).
        effective_slug = canon
        if canon == "gemini":
            import os as _os
            from backend.services.providers.cli_llm import resolve_cli_executable
            if not _os.environ.get("GEMINI_API_KEY") and resolve_cli_executable("agy"):
                effective_slug = "agy"
                clean_model = None  # Let agy pick the user's configured Gemini Pro model

        base_cmd = build_command(
            effective_slug,
            "run",
            prompt=full_prompt,
            model=clean_model,
            mode=mode,
            shell=shell_target,
        )

    if not base_cmd:
        return {
            "status": "error",
            "command": "",
            "agent": canon,
            "error": f"No CLI run template configured for '{canon}'",
        }

    try:
        check_safe(base_cmd)
    except ValueError as exc:
        return {
            "status": "blocked",
            "command": base_cmd,
            "agent": canon,
            "error": str(exc),
        }

    # In non-interactive modes, append a completion sentinel so the persistent shell
    # reports completion + exit code back to the orchestrator automatically.
    if mode != "interactive":
        if is_ps:
            wrapped = (
                f"{base_cmd}; "
                f"Write-Host ('__ORCH_DONE__:{canon}:' + $LASTEXITCODE)"
            )
        else:
            wrapped = (
                f"{base_cmd}; "
                f"printf '\\n__ORCH_DONE__:{canon}:%s\\n' \"$?\""
            )
    else:
        wrapped = base_cmd

    return {
        "status": "ok",
        "command": wrapped,
        "agent": canon,
    }


async def save_agent_output_snapshot(
    workspace_path: Optional[str],
    agent_slug: str,
    raw_terminal_text: str,
    exit_code: int = 0,
) -> Optional[Path]:
    """Persist cleaned recent terminal output for *agent_slug* into shared/outputs/<slug>.md."""
    if not workspace_path:
        return None
    root = Path(workspace_path).resolve()
    if not root.is_dir():
        return None
    slug = canonical_agent_slug(agent_slug)
    out_dir = (root / "shared" / "outputs").resolve()
    try:
        out_dir.relative_to(root)
    except ValueError:
        return None
    out_dir.mkdir(parents=True, exist_ok=True)

    cleaned = strip_ansi(raw_terminal_text)
    # Strip sentinel lines themselves and keep the last 6000 chars of meaningful output
    filtered_lines = [
        ln for ln in cleaned.splitlines()
        if "__ORCH_DONE__:" not in ln
    ]
    tail = "\n".join(filtered_lines).strip()[-6000:]
    content = (
        f"# Agent Output — `{slug}`\n\n"
        f"- **Exit code**: {exit_code}\n\n"
        f"```text\n{tail}\n```\n"
    )
    target = (out_dir / f"{slug}.md").resolve()
    try:
        target.relative_to(root)
    except ValueError:
        return None
    await _alock.locked_write(target, content)
    return target

