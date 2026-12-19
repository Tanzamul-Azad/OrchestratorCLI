"""
Cross-platform PTY service for the Parallel Terminals page.

Each agent card in the UI is backed by a `PtySession` that wraps a real
shell using ConPTY or a POSIX pseudoterminal. Output is broadcast to all attached WS
subscribers, and a rolling ring buffer is kept so newly attached clients
get the recent history.
"""

from __future__ import annotations

import asyncio
import codecs
import logging
import os
import secrets
import shlex
import subprocess
import sys
import threading
import time
from collections import deque
from pathlib import Path
from typing import Any, Callable, Deque, Dict, List, Optional

logger = logging.getLogger(__name__)


class PtyLimitError(RuntimeError):
    """Raised when the configured concurrent-terminal cap is reached."""


_NativePTY: Any = None
_PTY_AVAILABLE = False
_PTY_IMPORT_ERROR: Optional[str] = None

if sys.platform == "win32":
    try:
        from winpty import PTY as _NativePTY  # type: ignore

        _PTY_AVAILABLE = True
    except Exception as e:  # pragma: no cover
        import traceback
        _PTY_IMPORT_ERROR = traceback.format_exc()
        logger.warning("pywinpty unavailable: %s", e)
else:
    _PTY_AVAILABLE = True  # PosixPTY defined below; import may still fail at runtime


PTY_AVAILABLE = _PTY_AVAILABLE


class PosixPTY:
    """POSIX PTY backend (Linux/macOS) with a pywinpty-compatible surface."""

    def __init__(self, cols: int, rows: int) -> None:
        import pty as pty_mod

        self._master, self._slave = pty_mod.openpty()
        self._closed = False
        self._decoder = codecs.getincrementaldecoder("utf-8")("replace")
        self._set_winsize(cols, rows)
        self._pid: Optional[int] = None
        self._child: Optional[subprocess.Popen] = None

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        fd = self._master
        self._master = -1
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass
        slave_fd = getattr(self, "_slave", -1)
        self._slave = -1
        if slave_fd >= 0:
            try:
                os.close(slave_fd)
            except OSError:
                pass

    def __del__(self) -> None:
        try:
            self.close()
        except Exception:
            pass

    @staticmethod
    def _set_winsize_fd(fd: int, cols: int, rows: int) -> None:
        import fcntl
        import struct
        import termios

        winsize = struct.pack("HHHH", rows, cols, 0, 0)
        fcntl.ioctl(fd, termios.TIOCSWINSZ, winsize)

    def _set_winsize(self, cols: int, rows: int) -> None:
        if self._closed or self._master < 0:
            return
        self._set_winsize_fd(self._master, cols, rows)

    def spawn(
        self,
        appname: str,
        cmdline: Optional[str] = None,
        cwd: Optional[str] = None,
        env: Optional[Dict[str, str]] = None,
    ) -> bool:
        argv = [appname]
        if cmdline:
            argv.extend(shlex.split(cmdline))
        # A Python post-fork callback can deadlock against locks held by the
        # ASGI server's other threads. Claim the controlling terminal only in
        # a fresh interpreter, then replace it with the shell (same pid/pgid).
        bootstrap = (
            "import fcntl,os,sys,termios;"
            "fcntl.ioctl(0,termios.TIOCSCTTY,0);"
            "os.execvp(sys.argv[1],sys.argv[1:])"
        )
        self._child = subprocess.Popen(
            [sys.executable, "-I", "-S", "-c", bootstrap, *argv],
            stdin=self._slave, stdout=self._slave, stderr=self._slave,
            start_new_session=True, cwd=cwd, env=env,
        )
        self._pid = self._child.pid
        if self._slave >= 0:
            os.close(self._slave)
            self._slave = -1
        return True

    @property
    def pid(self) -> Optional[int]:
        return self._pid

    def read(self, blocking: bool = False) -> str:
        import select

        if self._closed or self._master < 0:
            return ""
        if blocking:
            ready = True
        else:
            ready, _, _ = select.select([self._master], [], [], 0)
        if not ready:
            return ""
        try:
            data = os.read(self._master, 4096)
        except OSError:
            return ""
        if not data:
            return self._decoder.decode(b"", final=True)
        return self._decoder.decode(data, final=False)

    def write(self, data: str) -> None:
        if self._closed or self._master < 0:
            return
        payload = data.encode("utf-8", errors="replace") if isinstance(data, str) else data
        pending = memoryview(payload)
        while pending:
            written = os.write(self._master, pending)
            if not written:
                raise BrokenPipeError("PTY input closed")
            pending = pending[written:]

    def isalive(self) -> bool:
        return self._child is not None and self._child.poll() is None

    def signal_tree(self, sig: int) -> None:
        # Interactive shells move their foreground job into its own group.
        # Never signal a group outside the session we created.
        if not self._pid or not self.isalive():
            raise ProcessLookupError("Terminal process has exited")
        try:
            foreground = os.tcgetpgrp(self._master)
            if foreground > 0 and foreground != self._pid and os.getsid(foreground) == self._pid:
                os.killpg(foreground, sig)
        except ProcessLookupError:
            pass
        except OSError as exc:
            import errno
            if exc.errno not in (errno.ENOTTY, errno.EIO):
                raise
        os.killpg(self._pid, sig)

    def get_exitstatus(self) -> Optional[int]:
        return self._child.poll() if self._child is not None else None

    def set_size(self, cols: int, rows: int) -> None:
        self._set_winsize(max(20, int(cols)), max(5, int(rows)))


if sys.platform != "win32":
    _NativePTY = PosixPTY


def _build_cli_env(provider_name: str = "") -> Dict[str, str]:
    """Return a copy of os.environ with ~/.ai-clis bin dirs prepended to PATH
    and subscription-safe env isolation so $0 API keys don't hijack OAuth logins.
    """
    env = dict(os.environ)
    try:
        from backend.services.cli_installer import get_cli_bin_dirs  # lazy to avoid circular
        extra_dirs = [str(p) for p in get_cli_bin_dirs()]
    except Exception:
        extra_dirs = []
    if extra_dirs:
        env["PATH"] = os.pathsep.join(extra_dirs) + os.pathsep + env.get("PATH", "")

    from backend.services.providers import accounts
    from backend.services.providers.cli_llm import strip_app_env, strip_auth_overrides

    strip_app_env(env)

    # A worker panel can run any of the signed-in CLIs.
    if any(name in provider_name.lower() for name in ("claude", "codex", "gemini", "antigravity")):
        for binary in ("claude", "codex", "agy"):
            strip_auth_overrides(env, binary)
    for slug in accounts.VARIABLES:
        env.update(accounts.profile_env(slug, accounts.profile_for(slug)))
    return env


def _default_shell() -> List[str]:
    """Return the preferred shell command line for this platform."""
    if sys.platform == "win32":
        # PowerShell is preferred; fall back to cmd if missing.
        ps = os.environ.get("ComSpec", "cmd.exe")
        powershell = None
        for candidate in (
            r"C:\Program Files\PowerShell\7\pwsh.exe",
            r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe",
        ):
            if Path(candidate).exists():
                powershell = candidate
                break
        if powershell:
            return [powershell, "-NoLogo"]
        return [ps]
    # Non-Windows (development convenience): use bash or zsh.
    for sh in ("/bin/zsh", "/bin/bash", "/bin/sh"):
        if Path(sh).exists():
            return [sh, "-i"]
    return ["/bin/sh", "-i"]


def _shell_label() -> str:
    """Human-readable label for the OS shell that will be spawned."""
    shell_argv = _default_shell()
    exe = Path(shell_argv[0]).stem.lower()
    if "pwsh" in exe or "powershell" in exe:
        return "PowerShell"
    if "zsh" in exe:
        return "zsh"
    if "bash" in exe:
        return "bash"
    if "cmd" in exe:
        return "Command Prompt"
    return exe


def _windows_pause_tree(pid: int, paused: bool) -> None:
    """Include launchers and their active children, rolling back partial changes."""
    import ctypes
    from ctypes import wintypes

    class ProcessEntry(ctypes.Structure):
        _fields_ = [
            ("size", wintypes.DWORD), ("usage", wintypes.DWORD), ("pid", wintypes.DWORD),
            ("heap", ctypes.c_size_t), ("module", wintypes.DWORD), ("threads", wintypes.DWORD),
            ("parent", wintypes.DWORD), ("priority", wintypes.LONG), ("flags", wintypes.DWORD),
            ("name", wintypes.WCHAR * 260),
        ]

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.OpenProcess.restype = kernel.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    snapshot = kernel.CreateToolhelp32Snapshot(2, 0)  # TH32CS_SNAPPROCESS
    if snapshot == wintypes.HANDLE(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    children: Dict[int, List[int]] = {}
    try:
        entry = ProcessEntry()
        entry.size = ctypes.sizeof(entry)
        more = kernel.Process32FirstW(wintypes.HANDLE(snapshot), ctypes.byref(entry))
        while more:
            children.setdefault(entry.parent, []).append(entry.pid)
            more = kernel.Process32NextW(wintypes.HANDLE(snapshot), ctypes.byref(entry))
    finally:
        kernel.CloseHandle(wintypes.HANDLE(snapshot))

    tree = [pid]
    for parent in tree:
        tree.extend(child for child in children.get(parent, ()) if child not in tree)
    ntdll = ctypes.windll.ntdll
    suspend, resume = ntdll.NtSuspendProcess, ntdll.NtResumeProcess
    change, rollback = (suspend, resume) if paused else (resume, suspend)
    changed = []
    try:
        for child in tree if paused else reversed(tree):
            handle = wintypes.HANDLE(kernel.OpenProcess(0x0800, False, child))
            if not handle:
                if child != pid and ctypes.get_last_error() == 87:  # Already exited
                    continue
                raise ctypes.WinError(ctypes.get_last_error())
            if change(handle) != 0:
                kernel.CloseHandle(handle)
                raise OSError("Unable to change terminal process state")
            changed.append(handle)
    except OSError:
        for handle in reversed(changed):
            rollback(handle)
        raise
    finally:
        for handle in changed:
            kernel.CloseHandle(handle)


class PtySession:
    """A single PTY-backed shell session that streams output to subscribers."""

    def __init__(
        self,
        runtime_id: int,
        provider_id: Optional[int],
        provider_name: str,
        cwd: str,
        cols: int = 120,
        rows: int = 30,
    ) -> None:
        self.runtime_id = runtime_id
        self.provider_id = provider_id
        self.provider_name = provider_name
        self.cwd = str(cwd)
        self.cols = cols
        self.rows = rows

        self._pty: Any = None
        self._pid: Optional[int] = None
        self._reader_thread: Optional[threading.Thread] = None
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._stopped = threading.Event()
        # Ring buffer of UTF-8 chunks (rendered output, ANSI included).
        self._buffer: Deque[str] = deque()
        self._buffer_chars = 0
        self._manager: Optional[PtyManager] = None
        self._on_exit: Optional[Callable[[PtySession], None]] = None
        # Subscriber callbacks. Each one accepts a single string chunk.
        self._subscribers: List[Callable[[str], None]] = []
        self._exit_code: Optional[int] = None
        self.exit_recorded = False
        self._started_at: float = time.time()
        self._status: str = "starting"
        self._lock = threading.Lock()
        self.user_id: Optional[int] = None
        self._idle_timer: Optional[threading.Timer] = None
        self._idle_seconds: float = 300.0  # 5 min — gives user time to reconnect
        self._cleanup_thread: Optional[threading.Thread] = None
        self._shell_label: str = _shell_label()
        # Adaptive reader sleep: fast while output flows, backing off toward
        # _READ_SLEEP_MAX on quiet terminals so idle sessions don't spin.
        self._read_sleep: float = self._READ_SLEEP_MIN

    _HISTORY_CHARS = 2 * 1024 * 1024
    _HISTORY_CHUNKS = 4000
    _READ_SLEEP_MIN = 0.02
    _READ_SLEEP_MAX = 0.25

    @property
    def status(self) -> str:
        return self._status

    @property
    def shell_label(self) -> str:
        """Human-readable name of the OS shell being used (e.g. 'PowerShell', 'bash')."""
        return self._shell_label

    @property
    def pid(self) -> Optional[int]:
        return self._pid

    @property
    def exit_code(self) -> Optional[int]:
        return self._exit_code

    def buffer_snapshot(self) -> str:
        with self._lock:
            return "".join(self._buffer)

    def start(
        self, loop: asyncio.AbstractEventLoop, *, argv: Optional[List[str]] = None,
        env: Optional[Dict[str, str]] = None,
    ) -> None:
        """Spawn the underlying shell and begin pumping output."""
        if not PTY_AVAILABLE or _NativePTY is None:
            msg = (
                "Native PTY is not available on this platform. "
                "Install pywinpty on Windows."
            )
            if sys.platform == "win32" and _PTY_IMPORT_ERROR:
                msg += f"\nImport error details:\n{_PTY_IMPORT_ERROR}\nIf you see 'DLL load failed', make sure the Microsoft Visual C++ Redistributable is installed on your system."
            raise RuntimeError(msg)
        self._loop = loop

        aug_env = env if env is not None else _build_cli_env(self.provider_name)
        if argv is not None:
            self._shell_label = self.provider_name
        argv = argv or _default_shell()
        appname = argv[0]
        cmdline_args = (subprocess.list2cmdline(argv[1:]) if sys.platform == "win32" else shlex.join(argv[1:])) or None
        pty_obj: Any = None
        try:
            pty_obj = _NativePTY(self.cols, self.rows)
            if sys.platform == "win32":
                # pywinpty's low-level PTY API expects a Windows environment
                # block string: "KEY=VALUE\0KEY2=VALUE2\0".
                win_env = "\0".join(
                    f"{k}={v}" for k, v in aug_env.items() if "\0" not in k and "\0" not in v
                ) + "\0"
                ok = pty_obj.spawn(appname, cmdline=cmdline_args, cwd=self.cwd, env=win_env)
            else:
                ok = pty_obj.spawn(appname, cmdline=cmdline_args, cwd=self.cwd, env=aug_env)
            if not ok:
                raise RuntimeError(f"PTY spawn failed for {appname} {cmdline_args or ''}")
            with self._lock:
                self._pty = pty_obj
                self._pid = getattr(pty_obj, "pid", None)
                self._status = "running"
        except Exception as e:
            if pty_obj is not None and hasattr(pty_obj, "close"):
                try:
                    pty_obj.close()
                except Exception:
                    pass
            with self._lock:
                self._pty = None
                self._status = "failed"
            raise RuntimeError(f"Failed to start PTY: {e}") from e

        self._reader_thread = threading.Thread(
            target=self._read_loop, name=f"pty-reader-{self.runtime_id}", daemon=True
        )
        self._reader_thread.start()
        # M2: if no client ever attaches (e.g. the spawner crashed before
        # opening the WS), tear the session down after the idle window instead
        # of leaking the shell process. attach() cancels this timer.
        with self._lock:
            if not self._subscribers and not self._stopped.is_set():
                self._schedule_idle_teardown()

    def _read_loop(self) -> None:
        # ConPTY's `blocking=True` behaviour is unreliable; poll non-blocking
        # and sleep briefly. This keeps the reader responsive to kill().
        idle_strikes = 0
        try:
            while not self._stopped.is_set():
                with self._lock:
                    pty_obj = self._pty
                if pty_obj is None:
                    break
                try:
                    chunk = pty_obj.read(blocking=False)
                except Exception as e:
                    logger.debug(f"pty[{self.runtime_id}] read error: {e}")
                    break
                if not chunk:
                    # Nothing to read right now. If the process is gone, exit.
                    try:
                        alive = pty_obj.isalive()
                    except Exception:
                        alive = False
                    if not alive:
                        idle_strikes += 1
                        if idle_strikes > 3:
                            break
                        # Drain any output buffered by ConPTY after process exit.
                        self._stopped.wait(self._READ_SLEEP_MIN)
                        continue
                    else:
                        idle_strikes = 0
                    self._stopped.wait(self._read_sleep)
                    # Back off gradually while quiet; write() resets this so
                    # keystroke echo stays snappy.
                    self._read_sleep = min(self._read_sleep * 1.5, self._READ_SLEEP_MAX)
                    continue
                idle_strikes = 0
                self._read_sleep = self._READ_SLEEP_MIN
                if isinstance(chunk, bytes):  # safety
                    try:
                        chunk = chunk.decode("utf-8", errors="replace")
                    except Exception:
                        chunk = chunk.decode("latin-1", errors="replace")
                self._dispatch(chunk)
        finally:
            # Process exit handling — serialize _pty access and never overwrite "killed".
            with self._lock:
                pty_obj = self._pty
            try:
                if pty_obj is not None and not pty_obj.isalive():
                    self._exit_code = pty_obj.get_exitstatus()
            except Exception:
                self._exit_code = None
            with self._lock:
                if self._status != "killed":
                    self._status = "exited"
            self._dispatch("\r\n[orch] process exited\r\n", system=True)
            # A disconnected shell can finish without a WebSocket finally block.
            if self._on_exit is not None and self.subscriber_count() == 0:
                self._on_exit(self)

    def _dispatch(self, chunk: str, system: bool = False) -> None:
        # A new subscriber must see each chunk either in history or live, never both.
        with self._lock:
            if not system:
                retained = chunk[-self._HISTORY_CHARS:]
                self._buffer.append(retained)
                self._buffer_chars += len(retained)
                while len(self._buffer) > self._HISTORY_CHUNKS:
                    self._buffer_chars -= len(self._buffer.popleft())
                while self._buffer_chars > self._HISTORY_CHARS:
                    oldest = self._buffer.popleft()
                    excess = min(len(oldest), self._buffer_chars - self._HISTORY_CHARS)
                    if excess < len(oldest):
                        self._buffer.appendleft(oldest[excess:])
                    self._buffer_chars -= excess
            subs = list(self._subscribers)
        for cb in subs:
            try:
                cb(chunk)
            except Exception as e:
                logger.warning(f"pty subscriber error: {e}")

    def attach(self, callback: Callable[[str], None]) -> str:
        with self._lock:
            self._subscribers.append(callback)
            if self._idle_timer is not None:
                self._idle_timer.cancel()
                self._idle_timer = None
            return "".join(self._buffer)

    def detach(self, callback: Callable[[str], None]) -> None:
        with self._lock:
            try:
                self._subscribers.remove(callback)
            except ValueError:
                pass
            if not self._subscribers and not self._stopped.is_set():
                self._schedule_idle_teardown()

    def subscriber_count(self) -> int:
        with self._lock:
            return len(self._subscribers)

    def _schedule_idle_teardown(self) -> None:
        if self._idle_timer is not None:
            self._idle_timer.cancel()

        def _teardown() -> None:
            (self._manager or pty_manager)._expire_idle(self, timer)

        timer = threading.Timer(self._idle_seconds, _teardown)
        self._idle_timer = timer
        self._idle_timer.daemon = True
        self._idle_timer.start()

    def write(self, data: str) -> None:
        with self._lock:
            pty_obj = self._pty
        if pty_obj is None:
            return
        try:
            if not pty_obj.isalive():
                return
            self._read_sleep = self._READ_SLEEP_MIN
            pty_obj.write(data)
        except Exception as e:
            logger.warning(f"pty[{self.runtime_id}] write failed: {e}")

    def resize(self, cols: int, rows: int) -> None:
        with self._lock:
            pty_obj = self._pty
            self.cols = min(1000, max(20, int(cols)))
            self.rows = min(500, max(5, int(rows)))
            target_cols, target_rows = self.cols, self.rows
        if pty_obj is None:
            return
        try:
            pty_obj.set_size(target_cols, target_rows)
        except Exception as e:
            logger.debug(f"pty resize ignored: {e}")

    def _set_paused(self, paused: bool) -> None:
        with self._lock:
            pid = self._pid
            if not pid or self._pty is None or not self._pty.isalive():
                raise ProcessLookupError("Terminal process has exited")
            target = "paused" if paused else "running"
            if self._status == target:
                return
            if sys.platform == "win32":
                _windows_pause_tree(pid, paused)
            else:
                import signal
                self._pty.signal_tree(signal.SIGSTOP if paused else signal.SIGCONT)
            self._status = target

    def pause(self) -> None:
        self._set_paused(True)

    def resume(self) -> None:
        self._set_paused(False)

    def kill(self) -> Optional[threading.Thread]:
        self._stopped.set()
        with self._lock:
            if self._idle_timer is not None:
                self._idle_timer.cancel()
                self._idle_timer = None
            # Never send a tree-kill to a PID already reaped or released.
            pid = self._pid
            self._pid = None
            pty_obj = self._pty
            self._pty = None
            if self._status not in ("exited", "failed"):
                self._status = "killed"

        # Closing pywinpty's ConPTY handle (`del pty_obj`) and running Windows
        # `taskkill /T /F` can each block up to ~3s waiting on the child shell.
        # Perform both asynchronously on a tracked daemon thread so DELETE /api/runtimes/{id}
        # returns immediately (<10ms) while still tearing down the full process tree.
        if pty_obj is not None or pid:
            def _cleanup_pty(handle: Any, target_pid: Optional[int], rid: int) -> None:
                # Preserve the process handle until tree termination is complete.
                # Closing ConPTY or sending Ctrl+C first can orphan its children.
                try:
                    if not target_pid or handle is None or not handle.isalive():
                        return
                    if sys.platform == "win32":
                        result = subprocess.run(
                            ["taskkill", "/PID", str(target_pid), "/T", "/F"],
                            capture_output=True, timeout=10,
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                        )
                        if result.returncode and handle.isalive():
                            logger.warning("pty[%s] taskkill failed (%s)", rid, result.returncode)
                    else:
                        import signal
                        handle.signal_tree(signal.SIGKILL)
                        deadline = time.monotonic() + 1.5
                        while handle.isalive() and time.monotonic() < deadline:
                            time.sleep(0.01)
                except ProcessLookupError:
                    pass
                except Exception:
                    logger.warning("pty[%s] tree cleanup failed", rid, exc_info=True)
                finally:
                    if hasattr(handle, "close"):
                        try:
                            handle.close()
                        except Exception:
                            logger.debug("pty[%s] close failed", rid, exc_info=True)

            t = threading.Thread(
                target=_cleanup_pty,
                args=(pty_obj, pid, self.runtime_id),
                name=f"pty-kill-{self.runtime_id}",
                daemon=True,
            )
            with self._lock:
                self._cleanup_thread = t
            t.start()
            return t
        return None

    def is_alive(self) -> bool:
        with self._lock:
            pty_obj = self._pty
        if pty_obj is None:
            return False
        try:
            return bool(pty_obj.isalive())
        except Exception:
            return False


class PtyManager:
    """Singleton manager that owns all PTY sessions in the process."""

    def __init__(self) -> None:
        self._sessions: Dict[int, PtySession] = {}
        self._starting_ids: Dict[int, object] = {}
        self._cleanup_threads: List[threading.Thread] = []
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._lock = threading.Lock()
        # Map runtime_id -> {token: expires_ts}. Each request mints a unique
        # short-lived token so concurrent StrictMode mounts or pop-out windows
        # never consume each other's single-use token.
        self._ws_tokens: Dict[int, Dict[str, float]] = {}

    def generate_ws_token(self, runtime_id: int) -> str:
        with self._lock:
            now = time.time()
            bucket = self._ws_tokens.setdefault(runtime_id, {})
            # Prune expired tokens and cap bucket size
            expired = [t for t, exp in bucket.items() if exp <= now]
            for t in expired:
                bucket.pop(t, None)
            if len(bucket) >= 16:
                oldest = sorted(bucket.items(), key=lambda kv: kv[1])[: len(bucket) - 15]
                for t, _ in oldest:
                    bucket.pop(t, None)
            token = secrets.token_hex(16)
            bucket[token] = now + 60.0
            return token

    def verify_ws_token(self, runtime_id: int, token: Optional[str]) -> bool:
        if not token or len(token) != 32 or not token.isascii():
            return False
        with self._lock:
            bucket = self._ws_tokens.get(runtime_id)
            if not bucket:
                return False
            now = time.time()
            matched_key: Optional[str] = None
            for stored_token in list(bucket.keys()):
                if secrets.compare_digest(stored_token, token):
                    matched_key = stored_token
                    break
            if matched_key is None:
                return False
            expires = bucket.pop(matched_key, 0.0)
            if not bucket:
                self._ws_tokens.pop(runtime_id, None)
            return now <= expires

    def bind_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop

    @property
    def loop(self) -> asyncio.AbstractEventLoop:
        if self._loop is None:
            self._loop = asyncio.get_running_loop()
        return self._loop

    def has(self, runtime_id: int) -> bool:
        with self._lock:
            return runtime_id in self._sessions

    def get(self, runtime_id: int) -> Optional[PtySession]:
        with self._lock:
            return self._sessions.get(runtime_id)

    def active_for_provider(
        self, provider_id: int, user_id: Optional[int] = None, cwd: Optional[str] = None
    ) -> Optional[PtySession]:
        with self._lock:
            for session in list(self._sessions.values()):
                if session.provider_id != provider_id or not session.is_alive():
                    continue
                if user_id is not None and session.user_id not in (None, user_id):
                    continue
                if cwd is not None and os.path.normcase(session.cwd) != os.path.normcase(cwd):
                    continue
                return session
            return None

    def list_active(self) -> List[PtySession]:
        with self._lock:
            return [s for s in list(self._sessions.values()) if s.is_alive()]

    def _track_cleanup_thread(self, thread: Optional[threading.Thread]) -> None:
        if thread is None:
            return
        with self._lock:
            self._cleanup_threads = [t for t in self._cleanup_threads if t.is_alive()]
            self._cleanup_threads.append(thread)

    def create(
        self,
        runtime_id: int,
        provider_id: Optional[int],
        provider_name: str,
        cwd: str,
        user_id: Optional[int] = None,
        *,
        argv: Optional[List[str]] = None,
        env: Optional[Dict[str, str]] = None,
        on_exit: Optional[Callable[[PtySession], None]] = None,
    ) -> PtySession:
        with self._lock:
            if runtime_id in self._sessions:
                existing = self._sessions[runtime_id]
                if user_id is not None:
                    existing.user_id = user_id
                return existing
            # Enforce the configured process cap atomically by reserving the slot
            # under _lock before releasing it to spawn the OS PTY.
            from backend.config import settings as _settings

            cap = max(1, int(getattr(_settings, "max_concurrent_processes", 5)))
            alive = [s for s in self._sessions.values() if s.is_alive()]
            if len(alive) + len(self._starting_ids) >= cap:
                raise PtyLimitError(
                    f"Concurrent terminal limit reached ({cap}). "
                    "Stop an existing terminal before starting a new one."
                )
            if runtime_id in self._starting_ids:
                raise PtyLimitError(f"Terminal {runtime_id} is already starting")
            reservation = object()
            self._starting_ids[runtime_id] = reservation

        session = PtySession(
            runtime_id=runtime_id,
            provider_id=provider_id,
            provider_name=provider_name,
            cwd=cwd,
        )
        session.user_id = user_id
        session._manager = self
        session._on_exit = on_exit
        try:
            session.start(self.loop, argv=argv, env=env)
        except Exception:
            with self._lock:
                if self._starting_ids.get(runtime_id) is reservation:
                    del self._starting_ids[runtime_id]
            raise

        with self._lock:
            if self._starting_ids.get(runtime_id) is reservation:
                del self._starting_ids[runtime_id]
                self._sessions[runtime_id] = session
                return session
        self._track_cleanup_thread(session.kill())
        raise RuntimeError("Terminal startup cancelled")

    def _expire_idle(self, session: PtySession, timer: threading.Timer) -> None:
        # Reattachment, replacement and cancellation invalidate the old timer.
        with self._lock, session._lock:
            if (session._subscribers or session._idle_timer is not timer
                    or self._sessions.get(session.runtime_id) is not session):
                return
            self._sessions.pop(session.runtime_id)
            self._ws_tokens.pop(session.runtime_id, None)
        self._track_cleanup_thread(session.kill())

    def remove(self, runtime_id: int) -> None:
        with self._lock:
            self._starting_ids.pop(runtime_id, None)
            session = self._sessions.pop(runtime_id, None)
            self._ws_tokens.pop(runtime_id, None)
        if session is not None:
            self._track_cleanup_thread(session.kill())

    def shutdown(self) -> None:
        with self._lock:
            sessions = list(self._sessions.values())
            self._sessions.clear()
            self._starting_ids.clear()
            self._ws_tokens.clear()
            threads = [t for t in self._cleanup_threads if t.is_alive()]
            self._cleanup_threads.clear()
        for s in sessions:
            t = s.kill()
            if t is not None:
                threads.append(t)
        deadline = time.monotonic() + 2.0
        for t in threads:
            remaining = max(0.0, deadline - time.monotonic())
            if remaining <= 0.0:
                break
            if t.is_alive():
                t.join(timeout=remaining)


# Global singleton consumed by routes + websockets.
pty_manager = PtyManager()
