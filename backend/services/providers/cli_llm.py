"""Subscription-backed CLI LLM providers for the Central Orchestrator.

Allows using already-logged-in local AI CLIs (Claude Code via Claude Pro/Max,
Gemini / Antigravity CLI via Google sign-in, Codex CLI via ChatGPT Plus/Pro)
as the Central Orchestrator brain with zero paid API keys required.
"""

from __future__ import annotations

import asyncio
import contextvars
import json
import logging
import os
import re
import shutil
import signal
import sqlite3
import sys
import subprocess
import time
import tempfile
from collections.abc import Callable
from pathlib import Path
from datetime import datetime
from typing import Any, Dict, List, Optional, Sequence

from . import accounts
from .base import (
    CompletionRequest,
    CompletionResult,
    LLMProvider,
    ProviderConfig,
    ProviderHealth,
    ProviderHealthStatus,
)

logger = logging.getLogger(__name__)

_ANSI_RE = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)")
_CLAUDE_MODELS = (
    ((2, 1, 284), "claude-sonnet-5-5", "claude-sonnet-4-6"),
    ((2, 1, 280), "claude-opus-5-5", "claude-opus-4-6"),
    ((2, 1, 293), "claude-haiku-5-5", "claude-haiku-4-5"),
)


def _claude_cli_models(version_output: str) -> List[str]:
    match = re.search(r"\b(\d+)\.(\d+)\.(\d+)\b", version_output)
    version = tuple(map(int, match.groups())) if match else ()
    return [latest if version >= minimum else legacy for minimum, latest, legacy in _CLAUDE_MODELS]


def _strip_ansi(text: str) -> str:
    return _ANSI_RE.sub("", text)


def _augmented_path() -> str:
    """Include ~/.ai-clis bin dirs alongside the system PATH."""
    base = os.environ.get("PATH", "")
    personal_bins = [Path.home() / ".local" / "bin"]
    if sys.platform == "win32":
        if local_app_data := os.environ.get("LOCALAPPDATA"):
            personal_bins.append(Path(local_app_data) / "agy" / "bin")
        if app_data := os.environ.get("APPDATA"):
            personal_bins.append(Path(app_data) / "npm")
    extra = []
    try:
        from backend.services.cli_installer import get_cli_bin_dirs

        extra = [str(p) for p in get_cli_bin_dirs()]
    except Exception:
        pass
    return os.pathsep.join([*extra, base, *(str(path) for path in personal_bins if path.is_dir())]).strip(os.pathsep)


def resolve_cli_executable(binary: str) -> Optional[str]:
    """Resolve an executable path suitable for subprocess_exec on Windows/POSIX."""
    search_path = _augmented_path()
    if sys.platform == "win32":
        if binary == "claude":
            # Respect PATH order when the official npm launcher and a native copy coexist.
            preferred = shutil.which(binary, path=search_path)
            if preferred and preferred.lower().endswith((".exe", ".cmd", ".bat")):
                return preferred
        for candidate in (f"{binary}.exe", f"{binary}.cmd", f"{binary}.bat", binary):
            found = shutil.which(candidate, path=search_path)
            if found and not found.lower().endswith(".ps1"):
                return found
    return shutil.which(binary, path=search_path)


def discover_codex_models() -> List[str]:
    """Read accessible ChatGPT Plus/Pro models from ~/.codex/models_cache.json when present."""
    home = build_subscription_env("codex").get("CODEX_HOME") or (Path.home() / ".codex")
    cache_fp = Path(home) / "models_cache.json"
    if not cache_fp.is_file():
        return []
    try:
        data = json.loads(cache_fp.read_text(encoding="utf-8", errors="replace"))
        models = data.get("models") if isinstance(data, dict) else data
        if not isinstance(models, list):
            return []
        out: List[str] = []
        for item in models:
            if not isinstance(item, dict):
                continue
            slug = str(item.get("slug") or item.get("id") or "").strip()
            if not slug or slug in ("codex-auto-review", "gpt-reserve"):
                continue
            if slug not in out:
                out.append(slug)
        return out
    except Exception:
        return []


# Codex lists models a ChatGPT plan may still refuse ("not supported when using
# Codex with a ChatGPT account"), including its own configured default. Each
# login remembers what it refused and the model that worked instead.
_CODEX_MODEL_TRIES = 6
_CODEX_MODELS: Dict[str, Dict[str, Any]] = {}
_CODEX_REJECTED = re.compile(
    r"model_not_found|model_not_in_accessible_catalog|invalid model selection|"
    r"model is not supported when using codex|model metadata for [^\n]* not found", re.I)


_CODEX_MODELS_DAYS = 7


def _codex_models_file() -> Path:
    return Path(os.environ.get("LOCALAPPDATA") or Path.home()) / ".orchestrator-cli" / "codex-models.json"


def _codex_models_seen() -> Dict[str, Any]:
    """What this Codex login refused and what worked, kept for a week across app starts.

    Without it every app start first tried the refused default again, about six seconds
    and a failed turn before the first answer.
    """
    home = build_subscription_env("codex").get("CODEX_HOME") or str(Path.home() / ".codex")
    if home not in _CODEX_MODELS:
        seen: Dict[str, Any] = {"good": None, "bad": set()}
        try:
            saved = json.loads(_codex_models_file().read_text(encoding="utf-8")).get(home) or {}
            if time.time() - float(saved.get("at", 0)) < _CODEX_MODELS_DAYS * 86400:
                seen = {"good": saved.get("good") or None, "bad": set(saved.get("bad") or [])}
        except (OSError, ValueError, TypeError, AttributeError):
            pass
        _CODEX_MODELS[home] = seen
    return _CODEX_MODELS[home]


def _save_codex_models() -> None:
    path = _codex_models_file()
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        data = {home: {"good": seen["good"], "bad": sorted(seen["bad"]), "at": time.time()}
                for home, seen in _CODEX_MODELS.items()}
        path.write_text(json.dumps(data), encoding="utf-8")
    except OSError:
        logger.debug("Could not save the Codex model choice", exc_info=True)


def codex_configured_model() -> Optional[str]:
    """The model Codex uses when none is passed: `model` in config.toml."""
    home = build_subscription_env("codex").get("CODEX_HOME") or str(Path.home() / ".codex")
    try:
        import tomllib
        with open(Path(home) / "config.toml", "rb") as handle:
            model = tomllib.load(handle).get("model")
    except (OSError, ValueError):
        return None
    return model.strip() if isinstance(model, str) and model.strip() else None


def codex_model_rejected(stdout: str, stderr: str) -> bool:
    """True when Codex refused the model itself, before doing any work."""
    text = f"{stdout}\n{stderr}"
    if '"turn.failed"' not in text and "error" not in text.lower():
        return False
    # Codex warns about missing metadata and carries on; only a failed turn counts.
    failed = [line for line in text.splitlines() if "turn.failed" in line or '"type":"error"' in line
              or line.lower().startswith("error")]
    return any(_CODEX_REJECTED.search(line) for line in failed) or bool(
        re.search(r"is not supported when using Codex with a ChatGPT account", text, re.I))


# Extra environment for the CLI calls of the current task, e.g. the lead's context limits.
_EXTRA_ENV: "contextvars.ContextVar[Optional[Dict[str, str]]]" = contextvars.ContextVar("cli_extra_env", default=None)

# The lead's context grows with every tool call and is re-sent on each model call. Compacting
# earlier and capping command output keeps each call smaller; the CLIs summarize old turns.
LEAD_COMPACT_TOKENS = 160_000
LEAD_CLAUDE_ENV = {"CLAUDE_CODE_AUTO_COMPACT_WINDOW": str(LEAD_COMPACT_TOKENS), "BASH_MAX_OUTPUT_LENGTH": "20000"}


def build_subscription_env(binary: str, profile=None) -> Dict[str, str]:
    """Build subprocess environment isolated from conflicting/stale API keys.

    Prevents a $0 ANTHROPIC_API_KEY or OPENAI_API_KEY in OS env from hijacking
    the user's Claude Pro / ChatGPT Plus OAuth session.
    """
    env = dict(os.environ)
    env["PATH"] = _augmented_path()
    env.setdefault("NO_COLOR", "1")
    env.setdefault("CI", "1")
    strip_auth_overrides(env, binary)
    strip_app_env(env)
    env.update(accounts.profile_env(binary, profile or accounts.profile_for(binary)))
    env.update(_EXTRA_ENV.get() or {})
    return env


# Variables that configure Orchestrator itself. A user's dev server reads PORT, so an
# inherited PORT put the project on the app's own port.
APP_ONLY_ENV = ("PORT", "API_PORT", "HOST")


def _lead_args(binary: str, args: List[str], mcp_servers: Optional[Dict[str, Dict[str, object]]]) -> List[str]:
    """Options for the lead agent: the CLI as the user runs it, plus the team tools.

    Codex's workspace sandbox blocks the network by default, so `npm install` or a
    package download failed. The lead may use the network, as Claude Code does.
    """
    args = list(args)
    if binary == "codex":
        # ChatGPT apps (connectors) add about 85k tokens of tool definitions to every model call,
        # and a lead turn makes many calls. Project instructions, skills and MCP servers stay.
        args[1:1] = ["-c", "sandbox_workspace_write.network_access=true", "-c", "features.apps=false",
                     # Codex's own sub-agents are copies of itself on the same quota; the lead
                     # hands work to Orchestrator's team through the delegate tool instead.
                     "-c", "features.multi_agent=false",
                     "-c", f"model_auto_compact_token_limit={LEAD_COMPACT_TOKENS}",
                     "-c", "tool_output_token_limit=10000"]
        for name, server in (mcp_servers or {}).items():
            args[1:1] = ["-c", f"mcp_servers.{name}.command={json.dumps(server['command'])}",
                         "-c", f"mcp_servers.{name}.args={json.dumps(server.get('args', []))}",
                         "-c", f"mcp_servers.{name}.tool_timeout_sec=1800",
                         # Headless Codex runs with approvals off and then refuses MCP tools that
                         # would ask. Orchestrator's own tools are pre-approved; others still ask.
                         "-c", f'mcp_servers.{name}.default_tools_approval_mode="approve"']
            for key, value in (server.get("env") or {}).items():
                args[1:1] = ["-c", f"mcp_servers.{name}.env.{key}={json.dumps(value)}"]
    elif binary == "claude" and mcp_servers:
        args.extend(["--mcp-config", json.dumps({"mcpServers": mcp_servers}, separators=(",", ":"))])
        tools = ",".join(f"mcp__{name}" for name in mcp_servers)
        if "--allowedTools" in args:
            at = args.index("--allowedTools") + 1
            args[at] = args[at] + "," + tools
        else:
            args.extend(["--allowedTools", tools])
    return args


def strip_app_env(env: Dict[str, str]) -> None:
    for key in APP_ONLY_ENV:
        env.pop(key, None)


def strip_auth_overrides(env: Dict[str, str], binary: str) -> None:
    if binary == "claude":
        remove = ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY")
    elif binary == "codex":
        remove = ("OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL")
    else:
        remove = ("GEMINI_API_KEY", "GOOGLE_API_KEY", "AGY_ADC_AUTH")
    for key in remove:
        env.pop(key, None)


async def _communicate_lines(proc, payload: bytes | None, on_stdout: Callable[[bytes], None]):
    loop = asyncio.get_running_loop()

    def read_stdout():
        lines = []
        for line in proc.stdout:
            lines.append(line)
            loop.call_soon_threadsafe(on_stdout, line)
        return b"".join(lines)

    def write_stdin():
        if payload is not None:
            try:
                with proc.stdin:
                    proc.stdin.write(payload)
            except BrokenPipeError:
                pass

    stdout, stderr, _ = await asyncio.gather(
        asyncio.to_thread(read_stdout), asyncio.to_thread(proc.stderr.read), asyncio.to_thread(write_stdin),
    )
    await asyncio.to_thread(proc.wait)
    return stdout, stderr


async def run_cli(
    argv: List[str], binary: str, *, profile=None, prompt: Optional[str] = None,
    cwd: Optional[str] = None, timeout: float, on_stdout: Callable[[bytes], None] | None = None,
    finish_when: Callable[[bytes], bool] | None = None,
    on_detach: Callable[[asyncio.Task], None] | None = None,
) -> tuple[int, str, str]:
    """Run a CLI to completion and return (returncode, stdout, stderr).

    With ``finish_when``, return as soon as a stdout line matches it. A process
    still running then is reaped in the background; ``on_detach`` gets that task.
    """
    if finish_when is not None:
        return await _run_cli_until(
            argv, binary, profile=profile, prompt=prompt, cwd=cwd, timeout=timeout,
            on_stdout=on_stdout, finish_when=finish_when, on_detach=on_detach,
        )
    # Windows ASGI reload uses a selector loop without asyncio subprocess support.
    proc = subprocess.Popen(
        argv,
        stdin=subprocess.PIPE if prompt is not None else subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        cwd=cwd,
        env=build_subscription_env(binary, profile),
        start_new_session=sys.platform != "win32",
        creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0,
    )
    payload = prompt.encode("utf-8") if prompt is not None else None
    if on_stdout is None:
        communication = asyncio.create_task(asyncio.to_thread(proc.communicate, payload))
    else:
        communication = asyncio.create_task(_communicate_lines(proc, payload, on_stdout))

    def close_pipes(task: asyncio.Task) -> None:
        if not task.cancelled():
            task.exception()
        for pipe in (proc.stdin, proc.stdout, proc.stderr):
            if pipe and not pipe.closed:
                pipe.close()

    communication.add_done_callback(close_pipes)
    try:
        stdout, stderr = await asyncio.wait_for(asyncio.shield(communication), timeout)
    except (TimeoutError, asyncio.CancelledError) as exc:
        await asyncio.to_thread(_kill_tree, proc)
        await asyncio.to_thread(proc.wait)
        if isinstance(exc, TimeoutError):
            raise asyncio.TimeoutError from None
        raise
    return proc.returncode, *(_strip_ansi(data.decode("utf-8", errors="replace")).strip() for data in (stdout, stderr))


def _answer_folder() -> Path:
    """An empty working folder for tool-free answers and plans, outside any project."""
    folder = Path(tempfile.gettempdir()) / "orchestrator-answers"
    folder.mkdir(parents=True, exist_ok=True)
    return folder


def _kill_tree(proc: subprocess.Popen) -> None:
    """Stop an owned CLI tree. POSIX launchers use a private process group."""
    if sys.platform != "win32":
        # The launcher may already have exited with children holding its pipes.
        try:
            os.killpg(proc.pid, signal.SIGKILL)
            return
        except OSError:
            pass
    if proc.poll() is not None:
        return
    if sys.platform == "win32":
        try:
            subprocess.run(
                ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                capture_output=True,
                timeout=5,
                creationflags=subprocess.CREATE_NO_WINDOW,
            )
        except (OSError, subprocess.TimeoutExpired):
            pass
    if proc.poll() is None:
        try:
            proc.kill()
        except OSError:
            pass


def _parse_json_events(stdout: str) -> List[dict]:
    """Parse newline-delimited JSON objects from CLI stdout, skipping stray banners/warnings."""
    events: List[dict] = []
    for line in (stdout or "").splitlines():
        stripped = line.strip()
        if not stripped or not stripped.startswith("{"):
            continue
        try:
            event = json.loads(stripped)
        except ValueError:
            continue
        if isinstance(event, dict):
            events.append(event)
    return events


# Each CLI keeps working after its answer is final: Claude Code writes a
# post-turn summary with a second model call (2–4 s before `result`), Codex
# takes about 2 s to exit after `turn.completed`, and Antigravity about 1 s
# after `result`. Callers return at the final event while the process finishes
# in the background.
_FINISHED_STOP_REASONS = frozenset({"end_turn", "stop_sequence", "refusal"})
_BACKGROUND_EXITS: set[asyncio.Task] = set()
_PENDING_EXITS: Dict[str, asyncio.Task] = {}
_STOP_HOOK_CACHE: Dict[str, tuple[float, bool]] = {}


def _claude_turn_finished(line: bytes) -> bool:
    if b'"message_delta"' not in line:
        return False
    try:
        event = json.loads(line)
    except ValueError:
        return False
    inner = event.get("event") if isinstance(event, dict) else None
    return bool(
        isinstance(event, dict) and event.get("type") == "stream_event" and event.get("parent_tool_use_id") is None
        and isinstance(inner, dict) and inner.get("type") == "message_delta"
        and isinstance(inner.get("delta"), dict)
        and isinstance(inner["delta"].get("stop_reason"), str)
        and inner["delta"]["stop_reason"] in _FINISHED_STOP_REASONS
    )


def _codex_turn_finished(line: bytes) -> bool:
    if b'"turn.completed"' not in line:
        return False
    try:
        return json.loads(line).get("type") == "turn.completed"
    except (ValueError, AttributeError):
        return False


def _agy_turn_finished(line: bytes) -> bool:
    if b'"result"' not in line:
        return False
    try:
        event = json.loads(line)
        return event.get("event") == "result" and (event.get("result") or {}).get("status") == "SUCCESS"
    except (ValueError, AttributeError):
        return False


_TURN_FINISHED: Dict[str, Callable[[bytes], bool]] = {
    "claude": _claude_turn_finished,
    "codex": _codex_turn_finished,
    "agy": _agy_turn_finished,
}


def _has_stop_hook(settings_file: Path) -> bool:
    try:
        mtime = settings_file.stat().st_mtime
    except OSError:
        return False
    key = str(settings_file)
    cached = _STOP_HOOK_CACHE.get(key)
    if cached and cached[0] == mtime:
        return cached[1]
    try:
        hooks = json.loads(settings_file.read_text(encoding="utf-8")).get("hooks") or {}
        found = isinstance(hooks, dict) and any(hooks.get(name) for name in ("Stop", "SubagentStop"))
    except (OSError, ValueError, AttributeError):
        found = True  # Unreadable settings: keep the safe path.
    _STOP_HOOK_CACHE[key] = (mtime, found)
    return found


def claude_stop_hooks(cwd: Optional[str], config_dir: Optional[str]) -> bool:
    """A Stop hook can make Claude continue after end_turn, so wait for the process then."""
    files = [Path(config_dir or Path.home() / ".claude") / "settings.json"]
    if cwd:
        files += [Path(cwd) / ".claude" / "settings.json", Path(cwd) / ".claude" / "settings.local.json"]
    if sys.platform == "win32":
        files.append(Path(os.environ.get("ProgramData", r"C:\ProgramData")) / "ClaudeCode" / "managed-settings.json")
    return any(_has_stop_hook(path) for path in files)


async def await_previous_turn(native_session_id: Optional[str], timeout: float = 20.0) -> None:
    """Let a session's previous process finish writing before it is resumed again."""
    task = _PENDING_EXITS.get(native_session_id or "")
    if task is not None and not task.done():
        try:
            await asyncio.wait_for(asyncio.shield(task), timeout)
        except asyncio.TimeoutError:
            pass
        except asyncio.CancelledError:
            # Ignore a cancelled background receipt, never the user's Stop.
            if asyncio.current_task().cancelling():
                raise


def track_pending_exit(native_session_id: Optional[str], task: Optional[asyncio.Task]) -> None:
    if not native_session_id or task is None or task.done():
        return
    _PENDING_EXITS[native_session_id] = task
    task.add_done_callback(lambda _t, sid=native_session_id: _PENDING_EXITS.pop(sid, None)
                           if _PENDING_EXITS.get(sid) is _t else None)


async def shutdown_background_exits(timeout: float = 5.0) -> None:
    """Cancel and drain background CLI exit/receipt tasks during app shutdown."""
    tasks = [t for t in list(_BACKGROUND_EXITS) if not t.done()]
    if not tasks:
        return
    for task in tasks:
        task.cancel()
    try:
        await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), timeout=timeout)
    except asyncio.TimeoutError:
        pass


async def _run_cli_until(
    argv: List[str], binary: str, *, finish_when: Callable[[bytes], bool], profile=None,
    prompt: Optional[str] = None, cwd: Optional[str] = None, timeout: float,
    on_stdout: Callable[[bytes], None] | None = None,
    on_detach: Callable[[asyncio.Task], None] | None = None, background_limit: float = 120.0,
) -> tuple[int, str, str]:
    proc = subprocess.Popen(
        argv,
        stdin=subprocess.PIPE if prompt is not None else subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        cwd=cwd,
        env=build_subscription_env(binary, profile),
        start_new_session=sys.platform != "win32",
        creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0,
    )
    loop = asyncio.get_running_loop()
    finished: asyncio.Future = loop.create_future()
    out_lines: list[bytes] = []
    err_chunks: list[bytes] = []
    payload = prompt.encode("utf-8") if prompt is not None else None

    def deliver(line: bytes) -> None:
        if finished.done():
            return
        if on_stdout is not None:
            on_stdout(line)
        if finish_when(line):
            finished.set_result(True)

    def read_stdout():
        for line in proc.stdout:
            out_lines.append(line)
            loop.call_soon_threadsafe(deliver, line)

    def read_stderr():
        err_chunks.append(proc.stderr.read())

    def write_stdin():
        if payload is not None:
            try:
                with proc.stdin:
                    proc.stdin.write(payload)
            except (BrokenPipeError, OSError):
                pass

    async def pump():
        try:
            await asyncio.gather(asyncio.to_thread(read_stdout), asyncio.to_thread(read_stderr),
                                 asyncio.to_thread(write_stdin))
            await asyncio.to_thread(proc.wait)
        finally:
            for pipe in (proc.stdin, proc.stdout, proc.stderr):
                if pipe and not pipe.closed:
                    pipe.close()

    pumping = asyncio.create_task(pump())
    pumping.add_done_callback(lambda _t: finished.done() or finished.set_result(False))

    def text(chunks) -> str:
        return _strip_ansi(b"".join(chunks).decode("utf-8", errors="replace")).strip()

    try:
        early = await asyncio.wait_for(asyncio.shield(finished), timeout)
    except (TimeoutError, asyncio.CancelledError) as exc:
        await asyncio.to_thread(_kill_tree, proc)
        await asyncio.gather(pumping, return_exceptions=True)
        if isinstance(exc, TimeoutError):
            raise asyncio.TimeoutError from None
        raise
    if not early or proc.poll() is not None:
        await pumping
        return proc.returncode, text(out_lines), text(err_chunks)

    snapshot = list(out_lines)

    async def reap():
        try:
            await asyncio.wait_for(asyncio.shield(pumping), background_limit)
        except asyncio.TimeoutError:
            await asyncio.to_thread(_kill_tree, proc)
            await asyncio.gather(pumping, return_exceptions=True)
        except asyncio.CancelledError:
            await asyncio.to_thread(_kill_tree, proc)
            await asyncio.gather(pumping, return_exceptions=True)
            raise

    finisher = asyncio.create_task(reap())
    _BACKGROUND_EXITS.add(finisher)
    finisher.add_done_callback(_BACKGROUND_EXITS.discard)
    if on_detach is not None:
        on_detach(finisher)
    return 0, text(snapshot), text(err_chunks)


_CODEX_SANDBOX_CACHE: Dict[tuple[str, str, bool], float] = {}
_CODEX_SANDBOX_TTL_S = 300.0


async def check_codex_windows_workspace(exe: str, cwd: str, *, read_only: bool) -> None:
    """Check a local command under the same sandbox before spending worker quota."""
    cache_key: Optional[tuple[str, str, bool]] = None
    try:
        if Path(cwd).is_dir():
            cache_key = (exe, str(Path(cwd).resolve()), read_only)
            verified_at = _CODEX_SANDBOX_CACHE.get(cache_key)
            if verified_at and (time.monotonic() - verified_at) < _CODEX_SANDBOX_TTL_S:
                return
    except OSError:
        cache_key = None
    mode = "read-only" if read_only else "workspace-write"
    shell = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "cmd.exe"
    command = [exe, "sandbox", "-c", f'sandbox_mode="{mode}"', "--",
               str(shell), "/d", "/c", "echo", "ORCHESTRATOR_OK"]
    try:
        code, output, diagnostic = await run_cli(command, "codex", cwd=cwd, timeout=20)
    except (OSError, asyncio.TimeoutError):
        raise RuntimeError("Codex could not start its Windows sandbox. Check the project folder and retry.") from None
    if code or "ORCHESTRATOR_OK" not in output:
        if "unexpected argument" in diagnostic.lower() or "unrecognized subcommand" in diagnostic.lower():
            raise RuntimeError("Update Codex CLI to check Windows workspace access before running tasks.")
        raise RuntimeError(
            "Codex could not open this project in its Windows sandbox. Try a project folder owned by "
            "your Windows user or repair Codex setup. This worker did not send a model request."
        )
    if cache_key is not None:
        _CODEX_SANDBOX_CACHE[cache_key] = time.monotonic()


def _simple_local_read(cmd: str) -> bool:
    """Classify only plain reads with simple relative paths, never expressions or pipelines."""
    if not cmd or len(cmd) > 1600 or ".." in cmd or re.search(r"[$|&<>():\x60\r\n]", cmd):
        return False
    name = r"(?:\.[\\/])?[\w.-]+(?:[\\/][\w.-]+)*"
    arg = rf"""(?:{name}|'{name}'|"{name}")"""
    read = rf"(?:get-content|gc|cat|type)(?:\s+-(?:Raw|LiteralPath|Path))*\s+{arg}(?:(?:\s*,\s*|\s+){arg})*(?:\s+-Raw)?"
    listing = r"(?:get-childitem|ls|dir)(?:\s+-(?:Force|Name))*"
    return all(re.fullmatch(rf"(?:{read}|{listing})", part.strip(), re.I) for part in cmd.rstrip(";").split(";"))


def _codex_actions(stdout: str, cwd: str, prompt: str) -> dict:
    """Keep only bounded, non-executable receipts. Never persist shell lines or tool output."""
    actions = {"command_count": 0, "read_commands": 0, "failed_commands": 0, "patch_count": 0, "checks": [], "patched": []}
    root = Path(cwd).resolve()
    for event in _parse_json_events(stdout):
        item = event.get("item") or {}
        if event.get("type") != "item.completed" or not isinstance(item, dict):
            continue
        if item.get("type") == "file_change":
            for change in item.get("changes") or []:
                if not isinstance(change, dict):
                    continue
                actions["patch_count"] += 1
                try:
                    name = (root / change["path"]).resolve().relative_to(root).as_posix()
                except (KeyError, OSError, ValueError, TypeError, RuntimeError):
                    continue
                if name in prompt and len(name) <= 150 and len(actions["patched"]) < 20:
                    actions["patched"].append(name)
        elif item.get("type") == "command_execution":
            actions["command_count"] += 1
            code = item.get("exit_code")
            if code != 0:
                actions["failed_commands"] += 1
            # Match whole invocations, never quoted substrings or composites.
            cmd = str(item.get("command") or "").strip()
            wrapper = re.fullmatch(
                r'(?:"[^"]*(?:powershell|pwsh)(?:\.exe)?"|[^\s"]*(?:powershell|pwsh)(?:\.exe)?) '
                r'(?:-NoProfile )?-Command (.+)', cmd, re.I)
            if wrapper:
                cmd = wrapper[1]
                if cmd[:1] in ("'", '"') and cmd[-1:] == cmd[:1]:
                    cmd = cmd[1:-1]
            if _simple_local_read(cmd):
                actions["read_commands"] += 1
            if (len(actions["checks"]) < 20 and len(cmd) <= 140 and cmd in prompt
                    and re.fullmatch(r"(?:node (?:--test )?[\w./-]+\.[cm]?js|(?:npm|yarn|pnpm|cargo) test|(?:python -m )?pytest|go test \./\.\.\.)", cmd)):
                check = {"command": cmd, "exit_code": code if type(code) is int else None}
                if cmd.startswith("node --test "):
                    # Retain only a complete, consistent TAP footer. Never store arbitrary test output.
                    footer = str(item.get("aggregated_output") or "")[-1024:]
                    counts = re.findall(r"^# (tests|pass|fail|cancelled|skipped|todo) (\d{1,7})\s*$", footer, re.M)
                    if len(counts) == 6 and len(dict(counts)) == 6:
                        totals = {key: int(value) for key, value in counts}
                        if totals["tests"] == sum(totals.values()) - totals["tests"]:
                            check["tap"] = totals
                actions["checks"].append(check)
    return actions


# Built-in Claude Code tools an edit worker keeps when its task needs nothing else.
CLAUDE_CODING_TOOLS = "Read,Edit,Write,Glob,Grep,Bash,PowerShell"


def _activity_from_cli(binary: str, line: bytes) -> str | None:
    """Allowlist observable work events without exposing model reasoning, commands, or tool output."""
    try:
        event = json.loads(line)
    except (ValueError, UnicodeError):
        return None
    if not isinstance(event, dict):
        return None
    kind = event.get("type")
    if binary == "codex":
        item = event.get("item")
        item_kind = item.get("type") if isinstance(item, dict) else None
        if kind == "turn.started":
            return "Model turn started"
        if kind == "item.started":
            return {
                "command_execution": "Running a workspace command",
                "mcp_tool_call": "Calling a workspace tool",
                "web_search": "Searching the web",
            }.get(item_kind) if isinstance(item_kind, str) else None
        if kind == "item.completed":
            if item_kind == "file_change" and isinstance(item, dict):
                changes = item.get("changes")
                if isinstance(changes, list):
                    leaves: List[str] = []
                    for ch in changes:
                        raw_path = ch.get("path") if isinstance(ch, dict) else ""
                        if isinstance(raw_path, str) and raw_path.strip():
                            leaf = Path(raw_path.replace("\\", "/")).name
                            if (
                                leaf
                                and "." in leaf
                                and len(leaf) <= 48
                                and not re.search(r"(?i)secret|env|key|token|cred|pass|pem", raw_path)
                                and leaf not in leaves
                            ):
                                leaves.append(leaf)
                    if len(leaves) == 1:
                        return f"Editing {leaves[0]}"
                    if len(leaves) > 1:
                        return f"Editing {leaves[0]} (+{len(leaves) - 1})"
                return "Workspace files changed"
            return {
                "command_execution": "Workspace command finished",
                "mcp_tool_call": "Workspace tool returned",
                "agent_message": "Agent posted an update",
            }.get(item_kind) if isinstance(item_kind, str) else None
        if kind == "turn.completed":
            return "Model turn finished"
    elif binary == "claude":
        if kind == "system" and event.get("subtype") == "init":
            return "Model session initialized"
        message = event.get("message")
        parts = message.get("content") if isinstance(message, dict) else None
        if isinstance(parts, list):
            tool_labels = {
                "Read": "Reading a project file",
                "Glob": "Listing project files",
                "LS": "Listing project files",
                "Grep": "Searching project files",
                "Edit": "Editing a project file",
                "MultiEdit": "Editing project files",
                "Write": "Writing a project file",
                "Bash": "Running a workspace command",
                "PowerShell": "Running a workspace command",
                "WebSearch": "Searching the web",
                "WebFetch": "Fetching a web page",
            }
            for part in parts:
                if isinstance(part, dict) and part.get("type") == "tool_use":
                    tool_name = str(part.get("name") or "")
                    base_label = tool_labels.get(tool_name, "Agent requested a tool")
                    inp = part.get("input") if isinstance(part.get("input"), dict) else {}
                    raw_path = inp.get("file_path") or inp.get("path") or ""
                    if tool_name in ("Read", "Edit", "MultiEdit", "Write") and isinstance(raw_path, str) and raw_path.strip():
                        leaf = Path(raw_path.replace("\\", "/")).name
                        if (
                            leaf
                            and "." in leaf
                            and len(leaf) <= 48
                            and not re.search(r"(?i)secret|env|key|token|cred|pass|pem", raw_path)
                        ):
                            verb = {"Read": "Reading", "Write": "Writing"}.get(tool_name, "Editing")
                            return f"{verb} {leaf}"
                    return base_label
            if any(isinstance(part, dict) and part.get("type") == "tool_result" for part in parts):
                return "Tool result received"
        if kind == "result" and event.get("subtype") == "success" and not event.get("is_error"):
            return "Agent response received"
    elif binary == "agy":
        if event.get("event") == "init":
            return "Model session initialized"
        step = event.get("step_update")
        if event.get("event") == "step_update" and isinstance(step, dict):
            step_type, state = step.get("step_type"), step.get("state")
            if step_type == "user_input" and state == "DONE":
                return "Model turn started"
            if step_type == "agent_response" and state in ("ACTIVE", "DONE"):
                return "Agent is responding" if state == "ACTIVE" else "Agent posted an update"
            if step_type in ("run_command", "tool_use", "tool_call", "tool") and state in ("ACTIVE", "DONE"):
                if state == "DONE":
                    return "Workspace tool returned"
                tname = str(step.get("tool_name") or (step.get("tool_info") or {}).get("name") or "").lower()
                params = (step.get("tool_info") or {}).get("parameters")
                params = params if isinstance(params, dict) else {}
                raw_path = (
                    params.get("Path") or params.get("path") or params.get("TargetFile")
                    or params.get("file_path") or params.get("AbsolutePath") or ""
                )
                leaf = Path(raw_path.replace("\\", "/")).name if isinstance(raw_path, str) and raw_path.strip() else ""
                safe_leaf = (
                    leaf
                    if leaf and "." in leaf and len(leaf) <= 48
                    and not re.search(r"(?i)secret|env|key|token|cred|pass|pem", raw_path)
                    else ""
                )
                if tname in ("read_file", "view_file", "view_file_outline", "view_code_item"):
                    return f"Reading {safe_leaf}" if safe_leaf else "Reading a project file"
                if tname in ("write_file", "write_to_file"):
                    return f"Writing {safe_leaf}" if safe_leaf else "Writing a project file"
                if tname in ("edit_file", "replace_file_content", "multi_replace_file_content"):
                    return f"Editing {safe_leaf}" if safe_leaf else "Editing a project file"
                if tname in ("grep_search", "find_by_name", "list_dir"):
                    return "Searching project files"
                if tname in ("run_command", "bash", "shell"):
                    return "Running a workspace command"
                return "Running a workspace tool"
        result = event.get("result")
        if event.get("event") == "result" and isinstance(result, dict) and result.get("status") == "SUCCESS" and result.get("response"):
            return "Agent response received"
    return None


def _answer_delta(binary: str, line: bytes) -> str:
    """Expose only public answer text, excluding tool inputs and reasoning events."""
    try:
        event = json.loads(line)
        if binary == "claude" and event.get("type") == "stream_event":
            part = event["event"]
            if part["type"] == "content_block_delta" and part["delta"]["type"] == "text_delta":
                value = part["delta"]["text"]
                return value if isinstance(value, str) else ""
            if part["type"] == "message_stop":
                return "\n"  # Keeps one message's last line apart from the next message.
        if binary == "agy" and event.get("event") == "step_update":
            step = event["step_update"]
            if step["step_type"] == "agent_response" and isinstance(step.get("text_delta"), str):
                return step["text_delta"]
            if step["step_type"] == "agent_response" and step.get("state") == "DONE":
                return "\n"
        if binary == "codex" and event.get("type") == "item.completed":
            item = event.get("item")
            if isinstance(item, dict) and item.get("type") == "agent_message":
                text = item.get("text")
                return text + "\n" if isinstance(text, str) and text else ""
    except (ValueError, KeyError, TypeError, AttributeError):
        pass
    return ""


def _extract_native_session_id(binary: str, stdout: str) -> Optional[str]:
    """Extract the CLI's native session/thread/conversation identifier for --resume continuity."""
    for line in stdout.splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if not isinstance(event, dict):
            continue
        if binary == "claude":
            sid = event.get("session_id")
            if isinstance(sid, str) and sid.strip():
                return sid.strip()
        elif binary == "codex":
            if event.get("type") == "thread.started":
                tid = event.get("thread_id")
                if isinstance(tid, str) and tid.strip():
                    return tid.strip()
        elif binary == "agy":
            for candidate in (
                event.get("conversation_id"),
                event.get("session_id"),
                (event.get("result") or {}).get("conversation_id") if isinstance(event.get("result"), dict) else None,
                (event.get("result") or {}).get("session_id") if isinstance(event.get("result"), dict) else None,
            ):
                if isinstance(candidate, str) and candidate.strip():
                    return candidate.strip()
    return None


_IMAGE_EXTS = frozenset({".png", ".jpg", ".jpeg", ".webp", ".gif"})


def _valid_image_paths(image_paths: Sequence[str] | None) -> List[str]:
    out: List[str] = []
    for raw in image_paths or ():
        try:
            p = Path(raw).resolve()
            if p.is_file() and p.suffix.lower() in _IMAGE_EXTS:
                s = str(p)
                if s not in out:
                    out.append(s)
        except OSError:
            continue
    return out[:6]


def _agy_stream_response(events: list[dict]) -> str:
    """Recover a completed response from the last public step if the result envelope omits it."""
    index = None
    parts: list[str] = []
    done = False
    for event in events:
        if event.get("event") == "result":
            break
        step = event.get("step_update")
        if event.get("event") != "step_update" or not isinstance(step, dict):
            continue
        if step.get("step_type") != "agent_response":
            index, parts, done = None, [], False
            continue
        next_index = step.get("step_index")
        if index != next_index:
            index, parts, done = next_index, [], False
        delta = step.get("text_delta")
        if isinstance(delta, str):
            parts.append(delta)
        elif not parts and isinstance(step.get("text"), str):
            parts.append(step["text"])
        done = step.get("state") == "DONE"
    return "".join(parts) if done else ""


def _summarize_cli_error(binary: str, stdout: str, stderr: str, rc: int) -> str:
    """Extract a concise, human-actionable error message (avoiding noisy CLI banners)."""
    combined = f"{stderr}\n{stdout}".strip()
    low = combined.lower()
    if "credit balance is too low" in low:
        return (
            "Claude Code used ANTHROPIC_API_KEY with $0 credit instead of Claude Pro. "
            "Sign in with Claude Pro (`claude auth login`) in Onboarding or Settings."
        )
    if "ineligibletiererror" in low or "unsupported_client" in low:
        return (
            "Gemini CLI individual OAuth is deprecated by Google (use Antigravity CLI `agy` "
            "or a Gemini API key)."
        )
    if any(term in low for term in ("not logged in", "not logged into", "please log in", "authentication required", "please sign in", "login required")):
        return f"{binary} is not signed in yet. Click Sign in inside Setup Wizard."
    if any(term in low for term in ("model_not_found", "model_not_in_accessible_catalog", "invalid model selection",
                                     "not supported when using codex with a chatgpt account")):
        return f"{binary} rejected the selected model (not available on your current plan)."

    # Prefer the tail of stderr where the actual ERROR line lives (Codex prints banner first).
    lines = [ln.strip() for ln in (stderr or stdout).splitlines() if ln.strip()]
    err_lines = [ln for ln in lines if "error" in ln.lower() or "failed" in ln.lower()]
    tail = "\n".join(err_lines[-3:] if err_lines else lines[-4:])
    return (tail or f"exit code {rc}")[:360]


EFFORTS = ("none", "minimal", "low", "medium", "high", "xhigh", "max")


class ProviderLimitError(RuntimeError):
    """A provider rejected this turn because its quota or rate limit was reached."""

    def __init__(self, message: str, *, partial: str = "", reset_at: Optional[int] = None):
        super().__init__(message)
        self.partial = partial
        self.reset_at = reset_at


class ProviderResponseError(RuntimeError):
    """The CLI finished without a usable result."""


_LIMIT_ERROR = re.compile(
    r"usage[_ ]limit.{0,24}(?:reached|exceeded)|(?:usage_limit_reached|rate_limit_error|"
    r"rate_limit_exceeded|resource_exhausted|insufficient_quota)|"
    r"rate limit(?:ed| exceeded| reached)|too many requests|"
    r"(?:daily|weekly|model|subscription) quota.{0,24}(?:reached|exhausted|exceeded)|"
    r"quota (?:exceeded|exhausted)|you(?:'ve| have) (?:hit|reached) (?:your|the) (?:usage )?limit|"
    r"\bhttp(?: status)?[: ]+429\b",
    re.IGNORECASE,
)


def _limit_error(binary: str, stdout: str, stderr: str, failed_exit: bool) -> Optional[ProviderLimitError]:
    errors = [stderr] if failed_exit else []
    partial = ""
    reset_at = None
    rejected = False
    for line in stdout.splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if not isinstance(event, dict):
            continue
        if binary == "codex":
            if event.get("type") == "item.completed" and event.get("item", {}).get("type") == "agent_message":
                partial = str(event["item"].get("text") or "")
            if event.get("type") in {"error", "turn.failed"}:
                errors.append(json.dumps(event))
        elif binary == "agy" and event.get("event") == "result":
            result = event.get("result") or {}
            if result.get("status") == "ERROR":
                errors.append(str(result.get("error") or ""))
                partial = str(result.get("response") or "")
        elif binary == "claude":
            if event.get("type") == "rate_limit_event":
                quota = event.get("rate_limit_info") or {}
                if quota.get("status") == "rejected":
                    rejected = True
                    if type(quota.get("resetsAt")) is int:
                        reset_at = quota["resetsAt"]
            elif event.get("type") == "assistant" and not rejected:
                parts = event.get("message", {}).get("content", [])
                partial = "\n".join(
                    block["text"] for block in parts
                    if block.get("type") == "text" and isinstance(block.get("text"), str)
                ) or partial
            elif event.get("is_error") or event.get("subtype") == "error_during_execution":
                errors.append(str(event.get("result") or event.get("errors") or ""))

    details = "\n".join(errors)
    if not rejected and not _LIMIT_ERROR.search(details):
        return None
    match = re.search(r"(?i)(?:reset(?:s|_at|At)?(?: at)?|retry after)\W{0,5}(\d{4}-\d\d-\d\dT[0-9:]+(?:Z|[+-][0-9:]+))", details)
    if match:
        try:
            reset_at = int(datetime.fromisoformat(match.group(1).replace("Z", "+00:00")).timestamp())
        except (ValueError, OverflowError, OSError):
            pass
    return ProviderLimitError(
        "Provider quota or rate limit reached.", partial=partial[:8000], reset_at=reset_at,
    )


def _claude_stream_result(events: list[dict]) -> tuple[str, Optional[str], int, dict]:
    """Final answer and usage from Claude stream events when the run returned at end_turn.

    Each model call is one message id; its blocks arrive as separate `assistant`
    events and its final output count in the following `message_delta`.
    """
    calls: Dict[str, dict] = {}
    order: List[str] = []
    current: Optional[str] = None

    def call(message_id: Optional[str]) -> dict:
        key = message_id or f"call-{len(order)}"
        if key not in calls:
            calls[key] = {"model": None, "text": [], "usage": {}, "output": 0}
            order.append(key)
        return calls[key]

    finished = False
    for event in events:
        if event.get("parent_tool_use_id") is not None:
            continue  # Subagent traffic is not the main answer.
        kind = event.get("type")
        if kind == "assistant":
            message = event.get("message") or {}
            record = call(message.get("id"))
            record["model"] = message.get("model") or record["model"]
            usage = message.get("usage") or {}
            if usage:
                record["usage"] = usage
                record["output"] = max(record["output"], int(usage.get("output_tokens") or 0))
            record["text"].extend(
                block.get("text", "") for block in message.get("content") or []
                if isinstance(block, dict) and block.get("type") == "text"
            )
        elif kind == "stream_event":
            inner = event.get("event") or {}
            if inner.get("type") == "message_start":
                current = (inner.get("message") or {}).get("id")
            elif inner.get("type") == "message_delta":
                record = call(current)
                record["output"] = max(record["output"], int((inner.get("usage") or {}).get("output_tokens") or 0))
                finished = finished or (inner.get("delta") or {}).get("stop_reason") in _FINISHED_STOP_REASONS
    if not finished or not order:
        raise RuntimeError("Claude Code did not report success.")
    last = calls[order[-1]]

    def total(key: str) -> int:
        return sum(int(c["usage"].get(key) or 0) for c in calls.values()
                   if type(c["usage"].get(key, 0)) is int)

    cached = total("cache_read_input_tokens")
    created = total("cache_creation_input_tokens")
    incoming = total("input_tokens") + cached + created
    outgoing = sum(c["output"] for c in calls.values())
    counts = {"input_tokens": incoming, "output_tokens": outgoing,
              "cached_input_tokens": cached, "cache_creation_input_tokens": created} if incoming or outgoing else {}
    return "".join(last["text"]), last["model"], incoming + outgoing, counts


def _format_messages_for_cli(request: CompletionRequest) -> str:
    """Serialize structured chat messages into a clean single prompt for headless CLI stdin."""
    system_parts: List[str] = []
    convo_parts: List[str] = []

    for msg in request.messages:
        role = (msg.role or "user").strip().lower()
        content = (msg.content or "").strip()
        if not content:
            continue
        if role == "system":
            system_parts.append(content)
        elif role == "assistant":
            # Name the model behind each earlier reply, so a model taking over the
            # chat knows which statements came from someone else.
            author = getattr(msg, "author", None)
            convo_parts.append(f"Assistant ({author}):\n{content}" if author else f"Assistant:\n{content}")
        else:
            convo_parts.append(f"User:\n{content}")

    sections: List[str] = []
    if system_parts:
        sections.append("### SYSTEM INSTRUCTIONS\n" + "\n\n".join(system_parts))
    if convo_parts:
        sections.append("### CONVERSATION\n" + "\n\n".join(convo_parts))
    return "\n\n".join(sections).strip()


class CLISubscriptionProvider(LLMProvider):
    """Runs an authenticated local coding CLI headlessly as an orchestrator LLM."""

    def __init__(
        self,
        *,
        provider_id: str,
        display_name: str,
        binary: str,
        default_models: List[str],
        model_prefixes: Sequence[str],
        timeout_seconds: float = 40.0,
    ) -> None:
        self.provider_id = provider_id
        self.display_name = display_name
        self.binary = binary
        self._static_models = list(default_models)
        self._model_prefixes = tuple(p.lower() for p in model_prefixes)
        self.timeout_seconds = timeout_seconds
        self._auth_lock = asyncio.Lock()

    @property
    def default_models(self) -> List[str]:  # type: ignore[override]
        if self.binary == "codex":
            discovered = discover_codex_models()
            if discovered:
                return discovered
        return list(self._static_models)

    def resolve_binary(self) -> Optional[str]:
        return resolve_cli_executable(self.binary)

    def _resolve_model_override(
        self, config: ProviderConfig, request: CompletionRequest
    ) -> Optional[str]:
        candidate = (request.model or "").strip()
        if (
            re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", candidate)
            and any(candidate.lower().startswith(prefix) for prefix in self._model_prefixes)
        ):
            return candidate
        if not candidate:
            quick = bool(request.metadata.get("quick"))
            tier = request.metadata.get("tier")
            read_workspace = bool(request.metadata.get("read_workspace"))
            if self.binary == "claude" and (quick or tier == "plan"):
                probed = getattr(self, "_auth_cache", None) is not None
                if quick and not read_workspace and probed:
                    if fast := next((slug for slug in self.default_models if "haiku" in slug), None):
                        return fast
                if probed:
                    if smart := next((slug for slug in self.default_models if "sonnet" in slug), None):
                        return smart
                return "sonnet"
            if self.binary == "agy" and (quick or tier == "plan"):
                candidates = (
                    ("claude-sonnet-5-5-medium", "gemini-4-hydrogen-low", "flash-lite", "flash")
                    if (read_workspace or tier == "plan")
                    else ("gemini-4-hydrogen-low", "flash-lite", "flash")
                )
                for fast_model in candidates:
                    if model := next((slug for slug in self.default_models if fast_model in slug), None):
                        return model
        return None

    def _build_argv(
        self,
        exe: str,
        model: Optional[str],
        *,
        worker: bool = False,
        effort: Optional[str] = None,
        read_only: bool = False,
        persist_session: bool = False,
        resume_session_id: Optional[str] = None,
        image_paths: Sequence[str] = (),
    ) -> List[str]:
        valid_images = _valid_image_paths(image_paths)
        if self.binary == "claude":
            argv = [
                exe, "-p", "--output-format", "stream-json", "--verbose",
                "--permission-mode", "acceptEdits" if worker and not read_only else "plan",
            ]
            if worker and not read_only:
                # Headless Claude Code refuses shell commands it cannot ask about, so an
                # edit worker could change code but never run its tests. Allow the shell
                # and keep publishing out of reach, as Codex's offline sandbox does.
                argv.extend(["--allowedTools", "Bash,PowerShell",
                             "--disallowedTools", "Bash(git push:*),PowerShell(git push:*)"])
            if not persist_session and not resume_session_id:
                argv.append("--no-session-persistence")
            if resume_session_id:
                argv.extend(["--resume", resume_session_id])
            if not worker:
                argv.extend(["--tools", "Read" if valid_images else "", "--strict-mcp-config"])
            for img_dir in dict.fromkeys(str(Path(p).parent) for p in valid_images):
                argv.extend(["--add-dir", img_dir])
        elif self.binary == "agy":
            writes = worker and not read_only
            settings = {"useG1Credits": False, "modelProvider": ""}
            if writes:
                # Headless Antigravity cannot ask for the "command" permission. It denies
                # it and ends the turn with an empty answer, so a worker asked to run
                # tests or a build stops without doing anything. Edit workers may run
                # commands, as in Claude Code and Codex. Read-only runs get no grant.
                settings["permissions"] = {"allow": ["command(*)"]}
            argv = [
                exe, "--input-format", "stream-json", "--output-format", "stream-json",
                "--settings", json.dumps(settings, separators=(",", ":")),
                "--mode", "accept-edits" if writes else "plan",
            ]
            if writes:
                # Antigravity ignores `--mode plan` while slash commands are disabled
                # (agy 1.5.31 warns and then edits files), so read-only runs keep them
                # on. Their prompts never start with "/" (see _prepare_argv_and_input).
                argv.insert(5, "--disable-slash-commands")
            if resume_session_id:
                argv.extend(["--resume", resume_session_id])
            for img_dir in dict.fromkeys(str(Path(p).parent) for p in valid_images):
                argv.extend(["--add-dir", img_dir])
        else:
            sandbox_mode = "workspace-write" if worker and not read_only else "read-only"
            if resume_session_id:
                argv = [
                    exe, "-a", "never", "-c", 'model_provider="openai"',
                    "-c", f'sandbox_mode="{sandbox_mode}"',
                    "exec", "resume", "--json", "--skip-git-repo-check",
                ]
            else:
                argv = [
                    exe, "-a", "never", "-c", 'model_provider="openai"', "exec", "--json",
                    "--skip-git-repo-check", "-s", sandbox_mode,
                ]
                if not persist_session:
                    argv.append("--ephemeral")
            for img in valid_images:
                argv.extend(["-i", img])
        if model:
            argv.extend(["--model", model])
        if effort:
            allowed = EFFORTS if self.binary == "codex" else EFFORTS[2:]
            if effort not in allowed:
                raise RuntimeError(f"Effort '{effort}' is unavailable for {self.display_name}.")
            if self.binary == "codex":
                argv.extend(["-c", f'model_reasoning_effort="{effort}"'])
            else:
                argv.extend(["--effort", effort])
        if self.binary == "codex":
            if resume_session_id:
                argv.append(resume_session_id)
            argv.append("-")
        return argv

    def is_configured(self, config: ProviderConfig) -> bool:
        return config.enabled and self.resolve_binary() is not None

    async def health_check(self, config: ProviderConfig, *, force: bool = False) -> ProviderHealth:
        exe = self.resolve_binary()
        if not exe or not config.enabled:
            return ProviderHealth(
                self.provider_id, ProviderHealthStatus.UNCONFIGURED,
                message=f"{self.binary} CLI is missing or disabled.",
            )

        stale = None if force else self._stale_healthy(exe)
        if stale is not None:
            # A sign-in verified in the last half hour is served at once while a
            # fresh check runs in the background, so a send never waits on
            # `agy models` (7 s) or `claude auth status`. A request that then
            # fails on auth is reported by the CLI itself.
            if self._auth_refresh is None or self._auth_refresh.done():
                self._auth_refresh = asyncio.create_task(self._refresh_account(exe))
            return stale

        async with self._auth_lock:
            return await self._probe_account(exe, force)

    _HEALTH_FRESH_S = 180
    _HEALTH_STALE_S = 1800
    _auth_refresh: Optional[asyncio.Task] = None

    def _stale_healthy(self, exe: str) -> Optional[ProviderHealth]:
        cached = getattr(self, "_auth_cache", None)
        if not cached or cached[0] != (exe, accounts.profile_for(self.binary)):
            return None
        age = time.monotonic() - cached[1]
        if cached[2].status != ProviderHealthStatus.HEALTHY or not self._HEALTH_FRESH_S <= age < self._HEALTH_STALE_S:
            return None
        return cached[2]

    async def _refresh_account(self, exe: str) -> None:
        try:
            async with self._auth_lock:
                await self._probe_account(exe, True)
        except Exception:  # noqa: BLE001 - a background check must never surface as a task error.
            logger.debug("Background account check failed for %s", self.binary, exc_info=True)

    async def _probe_account(self, exe: str, force: bool) -> ProviderHealth:
        cached = getattr(self, "_auth_cache", None)
        now = time.monotonic()
        # A selection can change while the CLI is reporting the previous login.
        profile = accounts.profile_for(self.binary)
        if not force and cached and cached[0] == (exe, profile) and now - cached[1] < (180 if cached[2].status == ProviderHealthStatus.HEALTHY else 8):
            return cached[2]

        args = {
            "claude": ["auth", "status"],
            "codex": ["login", "status"],
            "agy": ["models"],
        }[self.binary]
        try:
            rc, stdout, stderr = await run_cli([exe, *args], self.binary, profile=profile,
                                               timeout=16 if self.binary == "agy" else 8)
            combined = (stdout + "\n" + stderr).lower()
            signed_in = False
            if self.binary == "claude":
                auth = json.loads(stdout) if stdout else {}
                method = str(auth.get("authMethod") or "").lower()
                signed_in = rc == 0 and auth.get("loggedIn") is True and method in {
                    "claude.ai", "oauth", "subscription",
                }
                accounts.remember_identity("claude", profile, accounts.identity(auth.get("email")) if signed_in else None)
                if signed_in:
                    try:
                        version_rc, version, version_err = await run_cli([exe, "--version"], self.binary, profile=profile, timeout=4)
                        if version_rc == 0:
                            self._static_models = _claude_cli_models(version or version_err)
                    except (OSError, asyncio.TimeoutError):
                        pass
            elif self.binary == "codex":
                signed_in = rc == 0 and "logged in using chatgpt" in combined
            else:
                catalog = [
                    match.group(1)
                    for line in stdout.splitlines()
                    if (match := re.match(r"^\s*((?:gemini|claude)-[a-zA-Z0-9_.-]+)\s+\S", line))
                ]
                signed_in = rc == 0 and bool(catalog)
                if signed_in:
                    self._static_models = list(dict.fromkeys(catalog))
            health = ProviderHealth(
                self.provider_id,
                ProviderHealthStatus.HEALTHY if signed_in else ProviderHealthStatus.DEGRADED,
                latency_ms=int((time.monotonic() - now) * 1000),
                message="Account verified by CLI" if signed_in else f"{self.binary} account sign-in could not be verified.",
            )
        except (OSError, ValueError, AttributeError, asyncio.TimeoutError):
            health = ProviderHealth(
                self.provider_id, ProviderHealthStatus.UNAVAILABLE,
                message=f"{self.binary} account check did not complete.",
            )
        self._auth_cache = ((exe, profile), now, health)
        return health

    def _parse_result(self, stdout: str) -> tuple[str, Optional[str], int, dict]:
        events = _parse_json_events(stdout)
        if not events:
            raise ValueError("No JSON events in CLI output.")
        if self.binary == "codex":
            if not any(event.get("type") == "turn.completed" for event in events):
                raise RuntimeError("Codex did not report a completed turn.")
            messages = [
                event["item"].get("text", "")
                for event in events if event.get("type") == "item.completed"
                and event.get("item", {}).get("type") == "agent_message"
            ]
            usage = next((event.get("usage", {}) for event in reversed(events) if event.get("type") == "turn.completed"), {})
            counts = {
                key: usage[key] for key in ("input_tokens", "cached_input_tokens", "output_tokens")
                if type(usage.get(key)) is int and usage[key] >= 0
            }
            return (messages[-1] if messages else ""), None, counts.get("input_tokens", 0) + counts.get("output_tokens", 0), counts

        if self.binary == "agy":
            result = next((event["result"] for event in reversed(events) if event.get("event") == "result"), {})
            if result.get("status") != "SUCCESS":
                raise RuntimeError(str(result.get("error") or "Antigravity did not report success.")[:360])
            content = result.get("response")
            if not isinstance(content, str) or not content.strip():
                content = _agy_stream_response(events)
            usage = result.get("usage") or {}
            counts = {
                key: usage[key] for key in ("input_tokens", "output_tokens")
                if type(usage.get(key)) is int and usage[key] >= 0
            }
            if type(usage.get("cache_read_tokens")) is int and usage["cache_read_tokens"] >= 0:
                counts["cached_input_tokens"] = usage["cache_read_tokens"]
            total = usage.get("total_tokens")
            if type(total) is not int or total < 0:
                total = counts.get("input_tokens", 0) + counts.get("output_tokens", 0)
            elif not counts:
                counts["total_tokens"] = total
            return content, result.get("model"), total, counts

        result = next((event for event in reversed(events) if event.get("type") == "result"), None)
        if result is None:
            return _claude_stream_result(events)
        if result.get("is_error") or result.get("subtype") != "success":
            raise RuntimeError(str(result.get("result") or "Claude Code did not report success.")[:360])
        models = result.get("modelUsage") or {}
        primary_model = next(iter(models)) if len(models) == 1 else None
        usage = result.get("usage") or {}
        # Claude reports fresh input separately from cache reads and writes.
        # Normalize to the inclusive input convention used by the other CLIs.
        def count(key):
            value = usage.get(key)
            return value if type(value) is int and value >= 0 else 0
        cached = count("cache_read_input_tokens")
        created = count("cache_creation_input_tokens")
        incoming = count("input_tokens") + cached + created
        outgoing = count("output_tokens")
        counts = {"input_tokens": incoming, "output_tokens": outgoing,
                  "cached_input_tokens": cached, "cache_creation_input_tokens": created} if usage else {}
        return result.get("result", ""), primary_model, incoming + outgoing, counts

    async def _complete_prompt(self, *args, **kwargs):
        slug = self.provider_id.removesuffix("-cli")
        async with accounts.switch_lock:
            profile = accounts.profile_for(slug)
            accounts.busy[slug] = accounts.busy.get(slug, 0) + 1
        choice = accounts.request_choice(slug)
        identity_task = asyncio.create_task(
            accounts.verify(slug, profile) if choice else accounts.verify_cached(slug, profile)
        )
        detached_identity = False
        try:
            if choice and await identity_task != choice["account"]:
                raise RuntimeError("The approved login changed. Check your account before continuing.")
            with accounts.for_request(slug, choice, profile=profile):
                result = await self._run_prompt(*args, **kwargs)
            if identity_task.done() or choice is not None:
                try:
                    account = await identity_task
                except Exception:
                    account = None
                if result.raw is not None:
                    result.raw["account"] = account
                    result.raw["profile"] = profile
                    try:
                        await accounts.receipt(slug, profile, account, result.model, result.raw.get("reported_tokens"))
                    except (OSError, sqlite3.Error):
                        logger.warning("Could not store CLI usage receipt for %s", slug)
            else:
                detached_identity = True
                cached_account = accounts.identities.get((slug, profile))
                if result.raw is not None:
                    result.raw["account"] = cached_account
                    result.raw["profile"] = profile
                raw_ref = result.raw
                model_name = result.model
                reported = raw_ref.get("reported_tokens") if raw_ref is not None else None

                async def _finish_receipt() -> None:
                    try:
                        account = await identity_task
                    except Exception:
                        account = cached_account
                    if raw_ref is not None:
                        raw_ref["account"] = account
                        try:
                            await accounts.receipt(slug, profile, account, model_name, reported)
                        except (OSError, sqlite3.Error):
                            logger.warning("Could not store CLI usage receipt for %s", slug)

                receipt_task = asyncio.create_task(_finish_receipt())
                _BACKGROUND_EXITS.add(receipt_task)
                receipt_task.add_done_callback(_BACKGROUND_EXITS.discard)
            return result
        except ProviderLimitError as exc:
            exc.profile = profile
            raise
        finally:
            accounts.busy[slug] -= 1
            if not detached_identity:
                if not identity_task.done():
                    identity_task.cancel()
                await asyncio.gather(identity_task, return_exceptions=True)

    async def _run_prompt(
        self, prompt: str, model: Optional[str], cwd: Optional[str], *, worker: bool,
        effort: Optional[str] = None, read_only: bool = False,
        on_activity: Callable[[str], None] | None = None,
        on_answer_delta: Callable[[str], None] | None = None,
        local_tools: bool = False,
        image_paths: Sequence[str] | None = None,
        persist_session: bool = False,
        resume_session_id: Optional[str] = None,
        resume_prompt: Optional[str] = None,
        early_finish: bool = True,
        load_mcp: bool = True,
        coding_tools: bool = False,
        lead: bool = False,
        mcp_servers: Optional[Dict[str, Dict[str, object]]] = None,
    ) -> CompletionResult:
        exe = self.resolve_binary()
        if not exe:
            raise RuntimeError(f"{self.display_name}: '{self.binary}' executable not found")
        if lead is True and self.binary == "claude":  # set the env once, then run with lead="env-set"
            reset = _EXTRA_ENV.set({**(_EXTRA_ENV.get() or {}), **LEAD_CLAUDE_ENV})
            try:
                return await self._run_prompt(
                    prompt, model, cwd, worker=worker, effort=effort, read_only=read_only,
                    on_activity=on_activity, on_answer_delta=on_answer_delta, local_tools=local_tools,
                    image_paths=image_paths, persist_session=persist_session,
                    resume_session_id=resume_session_id, resume_prompt=resume_prompt, early_finish=early_finish,
                    load_mcp=load_mcp, coding_tools=coding_tools, lead="env-set", mcp_servers=mcp_servers)
            finally:
                _EXTRA_ENV.reset(reset)
        # Return at the CLI's final event instead of waiting for it to exit, unless
        # a Claude Stop hook may continue the turn or the caller removes cwd afterwards.
        finish_when = _TURN_FINISHED.get(self.binary) if early_finish else None
        if finish_when and self.binary == "claude" and claude_stop_hooks(
                cwd, build_subscription_env("claude").get("CLAUDE_CONFIG_DIR")):
            finish_when = None
        auth_source = None
        if self.binary == "codex":
            health = await self.health_check(ProviderConfig(self.provider_id, self.display_name))
            if health.status != ProviderHealthStatus.HEALTHY:
                raise RuntimeError("Codex could not verify a ChatGPT sign-in. Connect the account in Providers.")
            auth_source = "chatgpt"
            if worker and cwd and sys.platform == "win32":
                if on_activity:
                    on_activity("Checking Codex access to the project folder")
                await check_codex_windows_workspace(exe, cwd, read_only=read_only)

        valid_images = _valid_image_paths(image_paths)

        def _with_image_footer(base_text: str) -> str:
            if not valid_images or self.binary == "codex":
                return base_text
            listed = "\n".join(f"- {p}" for p in valid_images)
            return (
                base_text
                + "\n\n### ATTACHED IMAGES\n"
                + "The user attached local image(s). Inspect them directly with your Read/image tool before answering:\n"
                + listed
            )

        def _prepare_argv_and_input(active_resume: Optional[str]) -> tuple[List[str], str, str]:
            active_prompt = _with_image_footer(resume_prompt if (active_resume and resume_prompt) else prompt)
            cli_in = active_prompt
            if self.binary == "agy":
                if active_prompt.lstrip().startswith("/"):
                    active_prompt = "Request:\n" + active_prompt  # Never expand as a slash command.
                cli_in = json.dumps({"event": "user", "message": {"content": active_prompt}}, ensure_ascii=False) + "\n"
            args = self._build_argv(
                exe, model, worker=worker, effort=effort, read_only=read_only,
                persist_session=persist_session, resume_session_id=active_resume,
                image_paths=valid_images,
            )
            if self.binary == "claude" and worker and local_tools and read_only:
                args.extend(["--tools", "Read,Glob,Grep", "--strict-mcp-config"])
            elif self.binary == "claude" and worker and not load_mcp:
                # The user's global MCP servers and plugins cost about 10k tokens a turn.
                args.append("--strict-mcp-config")
            if self.binary == "claude" and worker and coding_tools and not read_only:
                # Every turn re-sends the definitions of all built-in tools. A coding task
                # needs only the file and shell tools: no subagents, web, to-do or notebook tools.
                args.extend(["--tools", CLAUDE_CODING_TOOLS])
            if lead:
                args = _lead_args(self.binary, args, mcp_servers)
            if self.binary == "codex" and local_tools:
                # Request-scoped. Keep native project instructions, plugins, skills and sandbox rules.
                args[1:1] = ["-c", "features.apps=false", "-c", "features.multi_agent=false",
                             "-c", 'web_search="disabled"', "-c", "tool_output_token_limit=10000",
                             "-c", f"model_auto_compact_token_limit={LEAD_COMPACT_TOKENS}"]
            if (on_answer_delta or finish_when) and self.binary == "claude":
                args.append("--include-partial-messages")
            return args, cli_in, active_prompt

        def on_stdout(line: bytes) -> None:
            if on_answer_delta and (delta := _answer_delta(self.binary, line)):
                on_answer_delta(delta)
                if delta.strip():
                    return
            if on_activity and (activity := _activity_from_cli(self.binary, line)):
                on_activity(activity)

        if on_activity:
            on_activity("Resuming native session" if resume_session_id else "Starting the provider CLI")

        active_resume = resume_session_id
        resume_fell_back = False
        finisher: Optional[asyncio.Task] = None
        codex_seen = _codex_models_seen() if self.binary == "codex" else None
        if codex_seen and not model and codex_seen["good"]:
            model = codex_seen["good"]
        model_tries = 0
        model_fell_back = False
        while True:
            argv, cli_input, used_prompt = _prepare_argv_and_input(active_resume)
            if active_resume:
                await await_previous_turn(active_resume)
            early: Dict[str, object] = {}
            if finish_when:
                finisher = None

                def detached(task: asyncio.Task) -> None:
                    nonlocal finisher
                    finisher = task

                early = {"finish_when": finish_when, "on_detach": detached}
            try:
                rc, stdout, stderr = await run_cli(
                    argv, self.binary, prompt=cli_input, cwd=cwd,
                    timeout=900 if worker else self.timeout_seconds,
                    on_stdout=on_stdout if on_activity or on_answer_delta else None,
                    **early,
                )
            except asyncio.TimeoutError:
                raise RuntimeError(f"{self.display_name} timed out.") from None

            if rc != 0 or self.binary == "claude":
                limit = _limit_error(self.binary, stdout, stderr, failed_exit=rc != 0)
                if limit:
                    raise limit
            if (rc != 0 and codex_seen is not None and model_tries < _CODEX_MODEL_TRIES
                    and codex_model_rejected(stdout, stderr)):
                refused = model or "default"
                codex_seen["bad"].add(refused)
                if not model and (configured := codex_configured_model()):
                    codex_seen["bad"].add(configured)
                if codex_seen["good"] == refused:
                    codex_seen["good"] = None
                _save_codex_models()
                candidates = [m for m in self.default_models if m not in codex_seen["bad"]]
                if candidates:
                    model_tries += 1
                    model_fell_back = True
                    logger.info("Codex refused model %s; trying %s", refused, candidates[0])
                    if on_activity:
                        on_activity(f"{refused} is not available on this plan. Trying {candidates[0]}")
                    model = candidates[0]
                    continue
                break
            if rc != 0 and active_resume:
                logger.info("Native session resume failed for %s; falling back to fresh session", self.binary)
                active_resume = None
                resume_fell_back = True
                if on_activity:
                    on_activity("Starting fresh provider session")
                continue
            break

        if rc != 0:
            raise RuntimeError(f"{self.display_name}: {_summarize_cli_error(self.binary, stdout, stderr, rc)}")
        if codex_seen is not None and model_fell_back and model:
            codex_seen["good"] = model
            _save_codex_models()
        try:
            content, reported_model, tokens, usage = self._parse_result(stdout)
        except RuntimeError:
            limit = _limit_error(self.binary, stdout, stderr, failed_exit=False)
            if limit:
                raise limit from None
            raise
        except (ValueError, TypeError, KeyError):
            raise ProviderResponseError(f"{self.display_name} did not return a valid JSON result.") from None
        if not isinstance(content, str) or not content.strip():
            if not worker:
                raise ProviderResponseError(f"{self.display_name} returned no final response.")
            # Keep any CLI usage receipt. Workflow validation rejects empty worker reports
            # before publishing edits, and can then retry a discarded isolated copy.
            content = ""

        native_sid = _extract_native_session_id(self.binary, stdout) or active_resume
        if persist_session or active_resume:
            track_pending_exit(native_sid, finisher)
        return CompletionResult(
            content=content.strip(),
            model=reported_model or model or "CLI default",
            provider_id=self.provider_id,
            tokens_used=tokens if tokens or usage else max(1, (len(used_prompt) + len(content)) // 4),
            cost_estimate=0.0,
            finish_reason="stop",
            raw={
                "cli_binary": self.binary,
                "actions": _codex_actions(stdout, cwd, used_prompt) if worker and cwd and self.binary == "codex" else None,
                "effort": effort,
                "reported_tokens": tokens if tokens or usage else None,
                "cli_usage": usage,
                "auth_source": auth_source,
                "native_session_id": native_sid,
                "resumed": bool(active_resume),
                "resume_fell_back": resume_fell_back,
                "capacity_events": self._claude_capacity_events(stdout) if self.binary == "claude" else [],
            },
        )

    def _claude_capacity_events(self, stdout: str) -> list[dict]:
        events = _parse_json_events(stdout)
        return [
            event["rate_limit_info"] for event in events
            if event.get("type") == "rate_limit_event" and isinstance(event.get("rate_limit_info"), dict)
        ]

    async def complete(self, config: ProviderConfig, request: CompletionRequest) -> CompletionResult:
        effort = request.metadata.get("effort")
        is_fast_tier = bool(request.metadata.get("quick") or request.metadata.get("tier") == "plan")
        if self.binary in ("codex", "claude") and not effort and is_fast_tier:
            effort = "low"
        workspace = request.metadata.get("read_workspace")
        lead = bool(request.metadata.get("lead")) and bool(workspace)
        if lead and not request.metadata.get("effort"):
            effort = None  # The lead works at the CLI's own effort, as when used directly.
        image_paths = request.metadata.get("image_paths") or ()
        persist_session = bool(request.metadata.get("persist_session"))
        resume_session_id = request.metadata.get("resume_session_id")
        resume_prompt = request.metadata.get("resume_prompt")
        options: Dict[str, object] = dict(
            effort=effort, local_tools=bool(workspace or request.metadata.get("local_tools")),
            on_activity=request.metadata.get("on_activity"),
            on_answer_delta=request.metadata.get("on_answer_delta"),
        )
        if image_paths:
            options["image_paths"] = image_paths
        if persist_session:
            options["persist_session"] = True
        if resume_session_id:
            options["resume_session_id"] = resume_session_id
            if resume_prompt:
                options["resume_prompt"] = resume_prompt
        prompt = _format_messages_for_cli(request)
        model = self._resolve_model_override(config, request)
        if lead:
            options["local_tools"] = False
            if request.metadata.get("mcp_servers"):
                options["mcp_servers"] = request.metadata["mcp_servers"]
            if options["on_activity"]:
                options["on_activity"](f"{self.display_name} is leading in the project folder")
            return await self._complete_prompt(prompt, model, workspace, worker=True, read_only=False,
                                               lead=True, **options)
        if workspace:
            if options["on_activity"]:
                options["on_activity"]("Opening the project in read-only mode")
            return await self._complete_prompt(prompt, model, workspace, worker=True, read_only=True, **options)
        # Keep the planner and general replies away from workspace hooks and instructions.
        # These calls have no tools and no saved session, so one empty folder serves them
        # all and can outlive a CLI that is still finishing in the background.
        return await self._complete_prompt(prompt, model, str(_answer_folder()), worker=False, **options)

    async def run_task(
        self, prompt: str, workspace: str, model: Optional[str] = None, effort: Optional[str] = None,
        *, read_only: bool = False, on_activity: Callable[[str], None] | None = None, local_tools: bool = False,
        on_answer_delta: Callable[[str], None] | None = None,
        image_paths: Sequence[str] | None = None,
        persist_session: bool = False,
        resume_session_id: Optional[str] = None,
        resume_prompt: Optional[str] = None,
        early_finish: bool = True,
        load_mcp: bool = True,
        coding_tools: bool = False,
    ) -> CompletionResult:
        if model and not self._resolve_model_override(ProviderConfig(self.provider_id, self.display_name), CompletionRequest(messages=[], model=model)):
            raise RuntimeError(f"Invalid model selection for {self.display_name}.")
        extra: Dict[str, object] = {}
        if on_answer_delta is not None:
            extra["on_answer_delta"] = on_answer_delta
        if image_paths:
            extra["image_paths"] = image_paths
        if persist_session:
            extra["persist_session"] = True
        if resume_session_id:
            extra["resume_session_id"] = resume_session_id
            if resume_prompt:
                extra["resume_prompt"] = resume_prompt
        if coding_tools:
            extra["coding_tools"] = True
        return await self._complete_prompt(
            prompt, model, workspace, worker=True, effort=effort, read_only=read_only, on_activity=on_activity,
            local_tools=local_tools, early_finish=early_finish, load_mcp=load_mcp, **extra,
        )


CLAUDE_CLI_PROVIDER = CLISubscriptionProvider(
    provider_id="claude-cli",
    display_name="Claude Code",
    binary="claude",
    default_models=_claude_cli_models(""),
    model_prefixes=("claude", "sonnet", "opus", "haiku"),
)

GEMINI_CLI_PROVIDER = CLISubscriptionProvider(
    provider_id="gemini-cli",
    display_name="Antigravity CLI",
    binary="agy",
    default_models=[],
    model_prefixes=("gemini-", "claude-"),
)

CODEX_CLI_PROVIDER = CLISubscriptionProvider(
    provider_id="codex-cli",
    display_name="Codex CLI",
    binary="codex",
    default_models=["gpt-5.6-sol", "gpt-6-astra", "gpt-5.6-terra", "gpt-5.6-luna"],
    model_prefixes=("gpt-", "o1", "o3", "o4", "codex"),
)

CLI_SUBSCRIPTION_PROVIDERS = (
    CLAUDE_CLI_PROVIDER,
    GEMINI_CLI_PROVIDER,
    CODEX_CLI_PROVIDER,
)
