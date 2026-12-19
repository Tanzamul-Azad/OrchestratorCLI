"""Run the project's own tests once before the final review.

Workers each test their own part. Nobody runs the whole suite after the last
edit, and the final reviewer is read-only, so it cannot. Without a fresh run
the reviewer either blocks ("no evidence") or trusts older reports. One
deterministic run here costs no tokens and gives the verdict real evidence.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from ..providers.cli_llm import _kill_tree

TIMEOUT_SECONDS = 180
_OUTPUT_CHARS = 2500
_NO_COMMANDS = re.compile(
    r"\b(?:do not|don't|dont|never|without)\s+(?:run(?:ning)?|execut\w*)\b|\bno (?:commands|tests|test runs?)\b|"
    r"\b(?:read[ -]?only|dry[ -]?run)\b|কমান্ড চালাবে না|চালিও না|run koro na|cholaio na", re.I)
_NPM_PLACEHOLDER = "no test specified"


def commands_allowed(*texts: str) -> bool:
    return not any(_NO_COMMANDS.search(text or "") for text in texts)


def _python(root: Path) -> str | None:
    for venv in (".venv", "venv", "env"):
        for exe in ("Scripts/python.exe", "bin/python"):
            candidate = root / venv / exe
            if candidate.is_file():
                return str(candidate)
    return shutil.which("python") or shutil.which("python3") or shutil.which("py")


def _has_python_tests(root: Path) -> bool:
    if any(root.glob("test_*.py")) or any(root.glob("*_test.py")) or (root / "pytest.ini").is_file():
        return True
    tests = root / "tests"
    if tests.is_dir() and any(tests.rglob("test_*.py")):
        return True
    for config in ("pyproject.toml", "setup.cfg", "tox.ini"):
        path = root / config
        try:
            if path.is_file() and "pytest" in path.read_text(encoding="utf-8", errors="replace"):
                return True
        except OSError:
            continue
    return False


def detect_test_command(workspace: str) -> list[str] | None:
    """Return the project's test command, or None when there is no clear one."""
    root = Path(workspace)
    package = root / "package.json"
    if package.is_file():
        try:
            script = (json.loads(package.read_text(encoding="utf-8")).get("scripts") or {}).get("test")
        except (OSError, ValueError, AttributeError):
            script = None
        npm = shutil.which("npm")
        if npm and isinstance(script, str) and script.strip() and _NPM_PLACEHOLDER not in script:
            return [npm, "test", "--silent"]
    if _has_python_tests(root):
        python = _python(root)
        if python:
            return [python, "-m", "pytest", "-q", "-p", "no:cacheprovider"]
    return None


def _summary(output: str) -> str:
    lines = [line.rstrip() for line in output.splitlines() if line.strip()]
    tail = "\n".join(lines[-40:])
    return tail[-_OUTPUT_CHARS:]


async def run_project_tests(workspace: str, command: list[str] | None = None) -> dict | None:
    """Run the tests in the workspace. Leaves no caches or temp folders behind in it."""
    command = command or await asyncio.to_thread(detect_test_command, workspace)
    if not command:
        return None
    env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1", "CI": "1", "NO_COLOR": "1", "FORCE_COLOR": "0"}
    started = time.monotonic()
    with tempfile.TemporaryDirectory(prefix="orchestrator-checks-") as scratch:
        argv = list(command)
        if "pytest" in argv:
            argv += ["--basetemp", str(Path(scratch) / "pytest")]
        try:
            # Keep only the end of large test logs in memory. A file also avoids
            # blocking on pipes inherited by a test runner's child processes.
            with tempfile.TemporaryFile(dir=scratch) as output:
                proc = subprocess.Popen(
                    argv, cwd=workspace, env=env, stdout=output, stderr=subprocess.STDOUT,
                    stdin=subprocess.DEVNULL, start_new_session=sys.platform != "win32",
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0) if sys.platform == "win32" else 0,
                )
                timed_out = False
                try:
                    await asyncio.to_thread(proc.wait, timeout=TIMEOUT_SECONDS)
                except (subprocess.TimeoutExpired, asyncio.CancelledError) as exc:
                    await asyncio.to_thread(_kill_tree, proc)
                    await asyncio.to_thread(proc.wait)
                    if isinstance(exc, asyncio.CancelledError):
                        raise
                    timed_out = True
                output.seek(max(0, output.tell() - 4 * _OUTPUT_CHARS))
                tail = _summary(output.read().decode("utf-8", errors="replace"))
                if timed_out:
                    return {"command": _display(command), "exit_code": None, "timed_out": True,
                            "seconds": TIMEOUT_SECONDS, "output_tail": tail}
        except OSError as exc:
            return {"command": _display(command), "exit_code": None, "error": str(exc)[:300],
                    "seconds": round(time.monotonic() - started, 1), "output_tail": ""}
    return {
        "command": _display(command),
        "exit_code": proc.returncode,
        "passed": proc.returncode == 0,
        "seconds": round(time.monotonic() - started, 1),
        "output_tail": tail,
    }


def _display(command: list[str]) -> str:
    head = Path(command[0]).stem if command else ""
    return " ".join([head, *command[1:]])
