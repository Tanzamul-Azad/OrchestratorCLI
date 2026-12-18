"""Start the project's dev server in a terminal panel, as Claude Code keeps a background shell.

A worker's processes end with the worker, so "run my portfolio" used to start a server that
died at once, and a read-only worker could not start it at all. Orchestrator now types the
project's own dev command into one of the project's terminal panels, keeps that shell alive,
and reads its output for the local URL, an error or a prompt waiting for input.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
import time
from dataclasses import dataclass
from pathlib import Path

from .terminal_context import clean

_RUN_REQUEST = re.compile(
    r"(?i)^(?:please |pls |can you |could you |would you |now |ok |okay )*"
    r"(?:run|start|launch|serve|boot|open|spin up|bring up)\b.{0,40}"
    r"\b(?:project|app|site|website|portfolio|server|dev server|it|this|locally|in local|local|localhost|frontend|backend)\b"
    r"|^(?:npm|pnpm|yarn|bun)(?:\.cmd)? (?:run )?(?:dev|start)\b"
    r"|\b(?:run|chalao|chalaw|chaliye dao|run kore dao|run koro|start koro|start kore dao)\b.{0,30}$"
    r"|(?:চালাও|চালু করো|রান করো|রান করে দাও)")
_NOT_RUN = re.compile(r"(?i)\b(?:tests?|lint|typecheck|build|migration|script \S+\.py|benchmark)\b|\?\s*$")
_URL = re.compile(r"https?://(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|[\w.-]+\.local)(?::\d+)?[^\s'\"<>)]*")
_PROMPT_LINE = re.compile(r"^(?:PS [^\n>]*>|[A-Za-z]:\\[^\n>]*>|[\w.@-]*[$#])\s*$")
_FAILURE = re.compile(
    r"(?i)\b(?:error|failed to compile|eaddrinuse|address already in use|err!|cannot find module|"
    r"module not found|traceback|exception|is not recognized as)\b")
_WAITING = re.compile(r"(?i)(?:\?\s*$|use (?:↑|arrow)|press (?:enter|any key)|\(y/n\)|\[y/n\]|which .+\?|select .+:)")
_MENU_CHOICE = re.compile(r"^\s*[›❯▸◉]\s+\S")
_READY = re.compile(r"(?i)\b(?:ready|compiled|started server|listening|running (?:at|on)|local:|serving)\b")


@dataclass
class Started:
    panel: str
    command: str
    url: str = ""
    state: str = "starting"  # starting, ready, failed, waiting, already
    output: str = ""


def is_run_request(text: str) -> bool:
    value = " ".join((text or "").split())
    if not value or len(value) > 160 or _NOT_RUN.search(value):
        return False
    return bool(_RUN_REQUEST.search(value))


def _tool(name: str) -> str:
    """`npm.cmd` on Windows, because PowerShell's execution policy often blocks npm.ps1."""
    if os.name == "nt" and shutil.which(name + ".cmd"):
        return name + ".cmd"
    return name


def dev_command(workspace: str) -> str | None:
    """The project's own dev command: package.json scripts first, then Django."""
    root = Path(workspace)
    package = root / "package.json"
    if package.is_file():
        try:
            scripts = json.loads(package.read_text(encoding="utf-8")).get("scripts") or {}
        except (OSError, ValueError, AttributeError):
            scripts = {}
        script = next((name for name in ("dev", "start", "serve") if name in scripts), None)
        if script:
            manager = ("pnpm" if (root / "pnpm-lock.yaml").is_file() else
                       "yarn" if (root / "yarn.lock").is_file() else
                       "bun" if (root / "bun.lockb").is_file() or (root / "bun.lock").is_file() else "npm")
            exe = _tool(manager)
            run = f"{exe} run {script}"
            if not (root / "node_modules").exists():
                run = f"{exe} install; {run}"
            return run
    if (root / "manage.py").is_file():
        from .project_checks import _python
        python = _python(root) or "python"
        return f'& "{python}" manage.py runserver' if " " in python else f"{python} manage.py runserver"
    return None


def _same(a: str, b: str) -> bool:
    return os.path.normcase(os.path.abspath(a)) == os.path.normcase(os.path.abspath(b))


def _last_line(text: str) -> str:
    lines = [line for line in text.splitlines() if line.strip()]
    return lines[-1] if lines else ""


def waiting_for_input(text: str) -> bool:
    """An interactive question or menu at the end of the output, such as Next.js's upgrade offer."""
    lines = [line for line in text.splitlines() if line.strip()][-8:]
    if not lines or _PROMPT_LINE.match(lines[-1]):
        return False
    return bool(_WAITING.search(lines[-1]) or any(_MENU_CHOICE.match(line) for line in lines))


def read_state(text: str, since: int = 0) -> tuple[str, str]:
    """(state, url) from a panel's cleaned output after position `since`."""
    fresh = text[since:]
    urls = _URL.findall(fresh)
    last = _last_line(fresh)
    if waiting_for_input(fresh):
        return "waiting", urls[0] if urls else ""
    if urls and _READY.search(fresh):
        return "ready", urls[0]
    if _FAILURE.search(fresh) and _PROMPT_LINE.match(last):
        return "failed", urls[-1] if urls else ""
    return "starting", urls[0] if urls else ""


def busy_server(sessions, workspace: str):
    """A panel in this project that already serves the site: a local URL and no shell prompt."""
    for session in sessions:
        if not _same(session.cwd, workspace):
            continue
        text = clean(session.buffer_snapshot(), lines=200, chars=20000)
        if _URL.search(text) and not _PROMPT_LINE.match(_last_line(text)):
            return session, text
    return None, ""


def idle_panel(sessions, workspace: str):
    for session in sessions:
        if _same(session.cwd, workspace) and _PROMPT_LINE.match(_last_line(clean(session.buffer_snapshot()))):
            return session
    return None


async def start(db, user_id: int, session_id: int | None, workspace: str, command: str,
                wait_seconds: float = 75.0, on_activity=None) -> Started | None:
    """Type the dev command into a panel of this project and report what the server says."""
    from ..pty_service import PTY_AVAILABLE, pty_manager
    from ...utils import utc_now
    from ...utils.paths import normalize_workspace_path

    if not PTY_AVAILABLE:
        return None
    cwd = str(Path(normalize_workspace_path(workspace)))
    sessions = pty_manager.list_active()
    running, text = busy_server(sessions, cwd)
    if running is not None:
        state, url = read_state(text)
        return Started(running.provider_name, "", url, "already" if state != "waiting" else "waiting",
                       tidy(text))
    session = idle_panel(sessions, cwd)
    if session is None:
        # Open the shell of a CLI panel that has none in this project, so the app shows it.
        used = {s.provider_id for s in sessions if _same(s.cwd, cwd)}
        cursor = await db.execute(
            "SELECT id, display_name FROM providers WHERE name IN ('codex','claude','gemini') AND is_enabled = 1 "
            "ORDER BY CASE name WHEN 'codex' THEN 0 WHEN 'claude' THEN 1 ELSE 2 END")
        free = [row for row in await cursor.fetchall() if row["id"] not in used]
        if not free:
            return None
        from ..pty_service import _shell_label
        provider_id, name = free[0]["id"], free[0]["display_name"]
        cursor = await db.execute(
            "INSERT INTO cli_runtimes (session_id, provider_id, process_id, command, working_directory, status, started_at)"
            " VALUES (?, ?, NULL, ?, ?, 'running', ?)",
            (session_id, provider_id, _shell_label(), cwd, utc_now().isoformat()))
        await db.commit()
        runtime_id = int(cursor.lastrowid)
        session = await asyncio.wait_for(asyncio.to_thread(
            pty_manager.create, runtime_id=runtime_id, provider_id=provider_id,
            provider_name=name, cwd=cwd, user_id=user_id), timeout=10)
        if session.pid is not None:
            await db.execute("UPDATE cli_runtimes SET process_id = ? WHERE id = ?", (session.pid, runtime_id))
            await db.commit()
        for _ in range(40):  # wait for the shell prompt
            await asyncio.sleep(0.25)
            if _PROMPT_LINE.match(_last_line(clean(session.buffer_snapshot()))):
                break
    # A server must outlive the chat request: keep the shell even when no panel is open.
    if not getattr(session, "kept_open", False):
        session.attach(lambda _chunk: None)
        session.kept_open = True
    before = len(clean(session.buffer_snapshot(), lines=10_000, chars=1_000_000))
    session.write(command + "\r")
    if on_activity:
        on_activity(f"Started {command} in the {session.provider_name} terminal")
    result = Started(session.provider_name, command)
    deadline = time.monotonic() + wait_seconds
    while time.monotonic() < deadline:
        await asyncio.sleep(1.0)
        text = clean(session.buffer_snapshot(), lines=10_000, chars=1_000_000)
        state, url = read_state(text, before)
        result.state, result.url = state, url or result.url
        if state in ("failed", "waiting"):
            break
        if state == "ready":
            # Some dev servers ask a question right after they start (Next.js offers upgrades).
            settle = min(deadline, time.monotonic() + 8)
            while time.monotonic() < settle:
                await asyncio.sleep(1.0)
                later = clean(session.buffer_snapshot(), lines=10_000, chars=1_000_000)
                if waiting_for_input(later[before:]):
                    result.state = "waiting"
                    break
            break
        if not session.is_alive():
            result.state = "failed"
            break
    result.output = tidy(clean(session.buffer_snapshot(), lines=10_000, chars=1_000_000)[before:], command)
    return result


_SPINNER = re.compile(r"^[\\|/-]+(?=[^\x00-\x7f])|^[\\|/-]+$")


def tidy(text: str, command: str = "", lines: int = 25) -> str:
    """Output for the reply: without the shell's redrawn echo of the command or spinner frames."""
    keep = []
    for line in text.splitlines():
        if command and line.rstrip().endswith(command):
            continue
        stripped = _SPINNER.sub("", line)
        if line.strip() and not stripped.strip():
            continue  # a spinner frame on its own
        line = stripped
        if line.strip() or (keep and keep[-1].strip()):
            keep.append(line)
    return clean("\n".join(keep), lines=lines, chars=2500)


def reply(result: Started) -> str:
    where = f"the **{result.panel}** terminal panel"
    tail = f"\n\n```text\n{result.output}\n```" if result.output else ""
    if result.state == "already":
        return (f"Your project is already running in {where}" + (f" at {result.url}." if result.url else ".")
                + " I did not start a second copy." + tail)
    if result.state == "waiting":
        started = f"Started `{result.command}` in {where}" if result.command else f"The server in {where}"
        return (f"{started}" + (f" at {result.url}" if result.url else "") + ", but it is waiting for your answer "
                "in the terminal. Open the panel and choose an option with the arrow keys and Enter; until then "
                "the site may not respond." + tail)
    if result.state == "ready":
        return f"Started `{result.command}` in {where}. It is running at {result.url}." + tail
    if result.state == "failed":
        return (f"I ran `{result.command}` in {where}, but it stopped with an error. "
                "Ask me to fix it and I will read this output." + tail)
    return (f"Started `{result.command}` in {where}. It has not reported a local URL yet; "
            "the output so far is below." + tail)
