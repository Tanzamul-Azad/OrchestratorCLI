"""Subscription-backed CLI LLM providers for the Central Orchestrator.

Allows using already-logged-in local AI CLIs (Claude Code via Claude Pro/Max,
Gemini / Antigravity CLI via Google sign-in, Codex CLI via ChatGPT Plus/Pro)
as the Central Orchestrator brain with zero paid API keys required.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import shutil
import sqlite3
import sys
import subprocess
import time
import tempfile
from collections.abc import Callable
from pathlib import Path
from datetime import datetime
from typing import Dict, List, Optional, Sequence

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
    env.update(accounts.profile_env(binary, profile or accounts.profile_for(binary)))
    return env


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
) -> tuple[int, str, str]:
    # Windows ASGI reload uses a selector loop without asyncio subprocess support.
    proc = subprocess.Popen(
        argv,
        stdin=subprocess.PIPE if prompt is not None else subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        cwd=cwd,
        env=build_subscription_env(binary, profile),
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
        if proc.poll() is None:
            proc.kill()
        await asyncio.to_thread(proc.wait)
        if isinstance(exc, TimeoutError):
            raise asyncio.TimeoutError from None
        raise
    return proc.returncode, *(_strip_ansi(data.decode("utf-8", errors="replace")).strip() for data in (stdout, stderr))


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
    for line in stdout.splitlines():
        event = json.loads(line)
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
            return {
                "command_execution": "Workspace command finished",
                "file_change": "Workspace files changed",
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
        if binary == "agy" and event.get("event") == "step_update":
            step = event["step_update"]
            if step["step_type"] == "agent_response" and isinstance(step.get("text_delta"), str):
                return step["text_delta"]
        if binary == "codex" and event.get("type") == "item.completed":
            item = event.get("item")
            if isinstance(item, dict) and item.get("type") == "agent_message":
                text = item.get("text")
                return text if isinstance(text, str) else ""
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
    if any(term in low for term in ("model_not_found", "model_not_in_accessible_catalog", "invalid model selection")):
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
            convo_parts.append(f"Assistant:\n{content}")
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
            if not persist_session and not resume_session_id:
                argv.append("--no-session-persistence")
            if resume_session_id:
                argv.extend(["--resume", resume_session_id])
            if not worker:
                argv.extend(["--tools", "Read" if valid_images else "", "--strict-mcp-config"])
            for img_dir in dict.fromkeys(str(Path(p).parent) for p in valid_images):
                argv.extend(["--add-dir", img_dir])
        elif self.binary == "agy":
            argv = [
                exe, "--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands",
                "--settings", '{"useG1Credits":false,"modelProvider":""}',
                "--mode", "accept-edits" if worker and not read_only else "plan",
            ]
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

        async with self._auth_lock:
            return await self._probe_account(exe, force)

    async def _probe_account(self, exe: str, force: bool) -> ProviderHealth:
        cached = getattr(self, "_auth_cache", None)
        now = time.monotonic()
        if not force and cached and cached[0] == (exe, accounts.profile_for(self.binary)) and now - cached[1] < (180 if cached[2].status == ProviderHealthStatus.HEALTHY else 8):
            return cached[2]

        args = {
            "claude": ["auth", "status"],
            "codex": ["login", "status"],
            "agy": ["models"],
        }[self.binary]
        try:
            rc, stdout, stderr = await run_cli([exe, *args], self.binary, timeout=16 if self.binary == "agy" else 8)
            combined = (stdout + "\n" + stderr).lower()
            signed_in = False
            if self.binary == "claude":
                auth = json.loads(stdout) if stdout else {}
                method = str(auth.get("authMethod") or "").lower()
                signed_in = rc == 0 and auth.get("loggedIn") is True and method in {
                    "claude.ai", "oauth", "subscription",
                }
                if signed_in:
                    ident = accounts.identity(auth.get("email"))
                    if ident:
                        prof_key = ("claude", accounts.profile_for("claude"))
                        accounts.identities[prof_key] = ident
                        accounts._verified_at[prof_key] = time.monotonic()
                    try:
                        version_rc, version, version_err = await run_cli([exe, "--version"], self.binary, timeout=4)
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
                self._static_models = list(dict.fromkeys(catalog))
            health = ProviderHealth(
                self.provider_id,
                ProviderHealthStatus.HEALTHY if signed_in else ProviderHealthStatus.DEGRADED,
                latency_ms=int((time.monotonic() - now) * 1000),
                message="Account verified by CLI" if signed_in else f"{self.binary} account sign-in could not be verified.",
            )
        except (OSError, ValueError, asyncio.TimeoutError):
            health = ProviderHealth(
                self.provider_id, ProviderHealthStatus.UNAVAILABLE,
                message=f"{self.binary} account check did not complete.",
            )
        self._auth_cache = ((exe, accounts.profile_for(self.binary)), now, health)
        return health

    def _parse_result(self, stdout: str) -> tuple[str, Optional[str], int, dict]:
        if self.binary == "codex":
            events = [json.loads(line) for line in stdout.splitlines()]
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
            events = [json.loads(line) for line in stdout.splitlines()]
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
            return content, result.get("model"), usage.get("total_tokens", 0), counts

        events = [json.loads(line) for line in stdout.splitlines()]
        result = next((event for event in reversed(events) if event.get("type") == "result"), {})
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
        try:
            if choice and await identity_task != choice["account"]:
                raise RuntimeError("The approved login changed. Check your account before continuing.")
            with accounts.for_request(slug, choice or {"profile": profile}):
                result = await self._run_prompt(*args, **kwargs)
            account = await identity_task
            if result.raw is not None:
                result.raw["account"] = account
                result.raw["profile"] = profile
                try:
                    await accounts.receipt(slug, profile, account, result.model, result.raw.get("reported_tokens"))
                except (OSError, sqlite3.Error):
                    logger.warning("Could not store CLI usage receipt for %s", slug)
            return result
        except ProviderLimitError as exc:
            exc.profile = profile
            raise
        finally:
            accounts.busy[slug] -= 1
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
    ) -> CompletionResult:
        exe = self.resolve_binary()
        if not exe:
            raise RuntimeError(f"{self.display_name}: '{self.binary}' executable not found")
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
                cli_in = json.dumps({"event": "user", "message": {"content": active_prompt}}, ensure_ascii=False) + "\n"
            args = self._build_argv(
                exe, model, worker=worker, effort=effort, read_only=read_only,
                persist_session=persist_session, resume_session_id=active_resume,
                image_paths=valid_images,
            )
            if self.binary == "claude" and worker and local_tools and read_only:
                args.extend(["--tools", "Read,Glob,Grep", "--strict-mcp-config"])
            if self.binary == "codex" and local_tools:
                # Request-scoped. Keep native project instructions, plugins, skills and sandbox rules.
                args[1:1] = ["-c", "features.apps=false", "-c", "features.multi_agent=false",
                             "-c", 'web_search="disabled"']
            if on_answer_delta and self.binary == "claude":
                args.append("--include-partial-messages")
            return args, cli_in, active_prompt

        def on_stdout(line: bytes) -> None:
            if on_answer_delta and (delta := _answer_delta(self.binary, line)):
                on_answer_delta(delta)
                return
            if on_activity and (activity := _activity_from_cli(self.binary, line)):
                on_activity(activity)

        if on_activity:
            on_activity("Resuming native session" if resume_session_id else "Starting the provider CLI")

        active_resume = resume_session_id
        resume_fell_back = False
        while True:
            argv, cli_input, used_prompt = _prepare_argv_and_input(active_resume)
            try:
                rc, stdout, stderr = await run_cli(
                    argv, self.binary, prompt=cli_input, cwd=cwd,
                    timeout=900 if worker else self.timeout_seconds,
                    on_stdout=on_stdout if on_activity or on_answer_delta else None,
                )
            except asyncio.TimeoutError:
                raise RuntimeError(f"{self.display_name} timed out.") from None

            if rc != 0 or self.binary == "claude":
                limit = _limit_error(self.binary, stdout, stderr, failed_exit=rc != 0)
                if limit:
                    raise limit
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
        return CompletionResult(
            content=content.strip(),
            model=reported_model or model or "CLI default",
            provider_id=self.provider_id,
            tokens_used=tokens or max(1, (len(used_prompt) + len(content)) // 4),
            cost_estimate=0.0,
            finish_reason="stop",
            raw={
                "cli_binary": self.binary,
                "actions": _codex_actions(stdout, cwd, used_prompt) if worker and cwd and self.binary == "codex" else None,
                "effort": effort,
                "reported_tokens": tokens or None,
                "cli_usage": usage,
                "auth_source": auth_source,
                "native_session_id": native_sid,
                "resumed": bool(active_resume),
                "resume_fell_back": resume_fell_back,
                "capacity_events": self._claude_capacity_events(stdout) if self.binary == "claude" else [],
            },
        )

    def _claude_capacity_events(self, stdout: str) -> list[dict]:
        events = [json.loads(line) for line in stdout.splitlines()]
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
        if workspace:
            if options["on_activity"]:
                options["on_activity"]("Opening the project in read-only mode")
            return await self._complete_prompt(prompt, model, workspace, worker=True, read_only=True, **options)
        # Keep the planner and general replies away from workspace hooks and instructions.
        with tempfile.TemporaryDirectory() as directory:
            return await self._complete_prompt(prompt, model, directory, worker=False, **options)

    async def run_task(
        self, prompt: str, workspace: str, model: Optional[str] = None, effort: Optional[str] = None,
        *, read_only: bool = False, on_activity: Callable[[str], None] | None = None, local_tools: bool = False,
        on_answer_delta: Callable[[str], None] | None = None,
        image_paths: Sequence[str] | None = None,
        persist_session: bool = False,
        resume_session_id: Optional[str] = None,
        resume_prompt: Optional[str] = None,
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
        return await self._complete_prompt(
            prompt, model, workspace, worker=True, effort=effort, read_only=read_only, on_activity=on_activity,
            local_tools=local_tools, **extra,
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
