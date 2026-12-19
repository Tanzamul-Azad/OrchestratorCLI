"""Run isolated edit workers in their own git worktrees and merge the result back.

In a git project each isolated division gets a detached worktree outside the
project, made from the user's current files: ``git stash create`` (run against a
private copy of the index), or HEAD when nothing changed. Untracked files of the
workspace and the files the division names are copied in as well.

When the worker is done, only changes to the files the division owns are merged
into the project, with a three-way merge under ``isolated.publish_lock``.
Changes to any other file are discarded and listed in the report. Overlapping
edits block the division instead of overwriting anything; the worker's version
of its files is then kept as a patch in ``patches()``, outside the project.

Orchestrator never creates branches or refs here, never commits in the user's
checkout, never touches the stash list and never writes the user's index.
Snapshots of the worktree use a private index and a private object folder. The
only things written to the user's repository are the objects of the stash
commit (unreferenced, so ``git gc`` collects them) and git's own registration of
the worktree, which is removed with the worktree.

Folders that are not git repositories keep using ``isolated.StagedEdit``.
"""
from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import logging
import os
import re
import secrets
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
import weakref
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from urllib.parse import unquote

from . import isolated

logger = logging.getLogger(__name__)

MAX_OWNED = 10                    # owned files of one worktree division
MAX_NAMES = 40                    # owned plus declared read files
MAX_SIZE = 4 * 1024 * 1024        # one owned file
MAX_COPY = 64 * 1024 * 1024       # named read files together, and untracked files together
MAX_UNTRACKED = 2000              # untracked files copied into one worktree
MAX_PATCH = 4 * 1024 * 1024       # a patch kept for a blocked task
KEEP_PATCHES = 50                 # patches kept, newest first
_PATCH_NAME = re.compile(r"\d{8}-\d{6}-[A-Za-z0-9_-]+\.patch")
GUIDES = ("AGENTS.md", "AGENTS.override.md", "CLAUDE.md", "GEMINI.md")
_BINARY = re.compile(
    r"\.(?:png|jpe?g|gif|bmp|ico|icns|webp|avif|tiff?|psd|pdf|docx?|xlsx?|pptx?|zip|gz|tgz|bz2|xz|7z|rar|"
    r"jar|war|exe|dll|so|dylib|bin|obj|o|a|lib|pyc|pyo|class|wasm|woff2?|ttf|otf|eot|mp3|mp4|m4a|wav|ogg|"
    r"flac|avi|mov|mkv|webm|sqlite3?|db)$",
    re.I,
)
# Caches that test and build tools create. They are never copied in or reported.
_GENERATED_DIRS = {"__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox", ".nox",
                   "node_modules", ".venv", "venv", ".gradle", ".next", ".turbo", ".parcel-cache", ".cache"}
# Installed dependencies are linked into a worktree, never copied, so its tests and builds run.
# A virtual environment needs its pyvenv.cfg; node_modules is linked as it is.
_DEPENDENCIES = ("node_modules", ".venv", "venv")
_GENERATED_FILES = {".ds_store", "thumbs.db", "desktop.ini", ".coverage"}
# The stash commit is a loose object only. Give it an identity so it works without user.name.
_IDENT = {
    "GIT_AUTHOR_NAME": "Orchestrator", "GIT_AUTHOR_EMAIL": "orchestrator@localhost",
    "GIT_COMMITTER_NAME": "Orchestrator", "GIT_COMMITTER_EMAIL": "orchestrator@localhost",
}
# Never let the backend's own environment point git at another repository or index.
_REPO_ENV = ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
             "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_PREFIX",
             "GIT_CEILING_DIRECTORIES", "GIT_DISCOVERY_ACROSS_FILESYSTEM")
_CASE_INSENSITIVE = os.name == "nt" or sys.platform == "darwin"
_LOCKS: "weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, dict[str, asyncio.Lock]]" = weakref.WeakKeyDictionary()
_SESSION_NAME = re.compile(r"s-[0-9a-f]+-[0-9a-f]+")
_SESSIONS: dict[str, tuple[Path, object]] = {}
_SESSIONS_LOCK = threading.Lock()


class WorktreeError(ValueError):
    """A user-facing reason why a worktree run could not start or be applied."""

    patch: Path | None = None  # where the worker's blocked changes were kept, if anywhere


class _Conflict(Exception):
    pass


@dataclass(frozen=True)
class Repo:
    top: Path       # top of the checkout that contains the workspace
    common: Path    # shared git directory, the same for all worktrees of the repository
    index: Path     # the checkout's index file, copied and never written
    prefix: str     # workspace folder relative to top, "" or "sub/dir/"
    key: str        # short hash of the common directory


@dataclass
class Outcome:
    """What publishing a worktree did to the project."""
    applied: list[str] = field(default_factory=list)     # owned files written, created or deleted
    discarded: list[str] = field(default_factory=list)   # other files the worker changed, not applied
    refs: list[str] = field(default_factory=list)        # git refs that changed while the worker ran

    def note(self) -> str:
        parts = []
        if self.discarded:
            parts.append(f"Not applied, because they are outside this task's files: {_names(self.discarded)}.")
        if self.refs:
            parts.append(f"Git refs changed while the worker ran: {_names(self.refs)}. "
                         "Orchestrator does not create refs, so check whether the worker did.")
        return ("\n\n" + " ".join(parts)) if parts else ""


def root() -> Path:
    """Folder that holds the app's own worktrees, outside every project."""
    override = os.environ.get("ORCHESTRATOR_WORKTREES")
    if override:
        return Path(override)
    return Path(os.environ.get("LOCALAPPDATA") or Path.home()) / ".orchestrator-cli" / "worktrees"


def patches() -> Path:
    """Folder that keeps the changes of blocked worktree tasks, outside every project."""
    override = os.environ.get("ORCHESTRATOR_PATCHES")
    if override:
        return Path(override)
    return Path(os.environ.get("LOCALAPPDATA") or Path.home()) / ".orchestrator-cli" / "patches"


def _prune_patches(folder: Path, newest: Path) -> None:
    """Keep `newest` and the most recent other patches the app wrote, KEEP_PATCHES in all.

    Only files named like the app's patches are removed; anything else in the folder is left alone.
    """
    saved = []
    for entry in folder.iterdir():
        try:
            if (entry.name != newest.name and _PATCH_NAME.fullmatch(entry.name)
                    and entry.is_file() and not entry.is_symlink()):
                saved.append((entry.stat().st_mtime_ns, entry.name, entry))
        except OSError:
            continue
    for _mtime, _name, old in sorted(saved, reverse=True)[max(KEEP_PATCHES - 1, 0):]:
        try:
            old.unlink()
        except OSError:
            pass


# --------------------------------------------------------------------------- helpers

def _fold(text: str) -> str:
    return text.casefold() if _CASE_INSENSITIVE else text


def _same(left, right) -> bool:
    try:
        return os.path.normcase(str(Path(left).resolve())) == os.path.normcase(str(Path(right).resolve()))
    except OSError:
        return False


def _within(path, folder) -> bool:
    """True if path is folder or inside it, after resolving both."""
    try:
        return Path(path).resolve().is_relative_to(Path(folder).resolve())
    except (OSError, ValueError):
        return False


def _long(path: Path | str) -> str:
    """Windows paths over MAX_PATH need the extended prefix for Python file calls."""
    text = str(path)
    if os.name != "nt" or len(text) < 240 or text.startswith("\\\\?\\"):
        return text
    text = os.path.abspath(text)
    return "\\\\?\\UNC\\" + text[2:] if text.startswith("\\\\") else "\\\\?\\" + text


def _junction(path: Path) -> bool:
    check = getattr(os.path, "isjunction", None)
    try:
        return bool(check and check(path))
    except OSError:
        return False


def _text(data: bytes) -> str:
    return data.decode("utf-8", "surrogateescape")


def _last_line(data: bytes) -> str:
    lines = [line.strip() for line in _text(data).splitlines() if line.strip()]
    return lines[-1][:300] if lines else "no details"


def _names(names) -> str:
    names = list(names)
    shown = ", ".join(f"`{name}`" for name in names[:8])
    return shown + (f" and {len(names) - 8} more" if len(names) > 8 else "")


def _label(args) -> str:
    words = [a for a in args if not a.startswith("-") and "=" not in a]
    return " ".join(words[:2])


def _git(args, cwd, *, stdin: bytes | None = None, env: dict | None = None,
         timeout: float = 60.0, check: bool = True) -> subprocess.CompletedProcess:
    exe = shutil.which("git")
    if not exe:
        raise WorktreeError("Git is not installed or not on PATH.")
    full_env = {k: v for k, v in os.environ.items() if k.upper() not in _REPO_ENV}
    # No credential prompts, and no opportunistic index refresh in the user's checkout.
    full_env.update(GIT_TERMINAL_PROMPT="0", GIT_OPTIONAL_LOCKS="0")
    full_env.update(env or {})
    command = [
        exe, "-c", "core.longpaths=true", "-c", "core.quotepath=false",
        # A file system monitor daemon would keep the worktree open on Windows.
        "-c", "core.fsmonitor=false", "-c", "core.splitIndex=false", "-c", "core.safecrlf=false",
        "-c", "gc.auto=0", "-c", "maintenance.auto=false",
        # Hooks belong to the user's checkout. None of them runs for the app's commands.
        "-c", f"core.hooksPath={root() / '.no-hooks'}",
        *args,
    ]
    try:
        proc = subprocess.run(
            command, cwd=str(cwd), input=stdin, capture_output=True, env=full_env, timeout=timeout,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
        )
    except subprocess.TimeoutExpired:
        raise WorktreeError(f"git {_label(args)} timed out.") from None
    except OSError as exc:
        raise WorktreeError(f"Could not run git: {exc}") from None
    if check and proc.returncode:
        raise WorktreeError(f"git {_label(args)} failed: {_last_line(proc.stderr)}")
    return proc


def _quiet_git(args, cwd, **kwargs):
    try:
        return _git(args, cwd, check=False, **kwargs)
    except WorktreeError as exc:
        logger.debug("Worktree command failed: %s", exc)
        return None


def _repo_args(top, common):
    """Run repository commands from the checkout, or the git dir if the checkout is gone."""
    if top and Path(top).is_dir():
        return [], Path(top)
    folder = root() if root().is_dir() else Path(tempfile.gettempdir())
    return [f"--git-dir={common}"], folder


def _walk(base: Path, name: str) -> Path:
    """Join a relative name to base, refusing links and junctions on the way."""
    current = Path(base)
    for part in PurePosixPath(name).parts:
        current = current / part
        if current.is_symlink() or _junction(current):
            raise WorktreeError(f"`{name}` goes through a link. Turn off Parallel copies to edit it in place.")
    return current


def _read(path: Path, limit: int, name: str) -> bytes | None:
    if not os.path.lexists(_long(path)):
        return None
    if path.is_symlink() or _junction(path) or not path.is_file():
        raise WorktreeError(f"`{name}` is not a regular file.")
    with open(_long(path), "rb") as handle:
        data = handle.read(limit + 1)
    if len(data) > limit:
        raise WorktreeError(f"`{name}` is larger than {limit // (1024 * 1024)} MiB.")
    return data


def _write(target: Path, data: bytes, mode: int | None) -> None:
    """Replace target with complete bytes in one rename."""
    fd, temp = tempfile.mkstemp(dir=_long(target.parent), prefix=".orchestrator-")
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        if mode is not None:
            os.chmod(temp, stat.S_IMODE(mode))
        os.replace(temp, _long(target))
    finally:
        try:
            os.unlink(temp)
        except OSError:
            pass


def _rmtree(path: Path) -> None:
    path = Path(path)
    if path.is_symlink() or _junction(path):
        try:
            os.unlink(path) if path.is_symlink() else os.rmdir(path)
        except OSError:
            pass
        return

    def retry(func, name, _exc):
        try:
            os.chmod(name, stat.S_IWRITE)
            func(name)
        except OSError:
            pass

    if not os.path.lexists(_long(path)):
        return
    if sys.version_info >= (3, 12):
        shutil.rmtree(_long(path), onexc=retry)
    else:  # pragma: no cover - older Python
        shutil.rmtree(_long(path), onerror=retry)


def _generated(path: str) -> bool:
    parts = path.split("/")
    return (any(part.casefold() in _GENERATED_DIRS for part in parts[:-1])
            or parts[-1] in _DEPENDENCIES
            or parts[-1].casefold() in _GENERATED_FILES or parts[-1].endswith((".pyc", ".pyo")))


def _lock(key: str) -> asyncio.Lock:
    loop = asyncio.get_running_loop()
    locks = _LOCKS.setdefault(loop, {})
    return locks.setdefault(key, asyncio.Lock())


async def _settled(func):
    """Run blocking git work in a thread. On cancel, let it finish before cleanup starts."""
    task = asyncio.ensure_future(asyncio.to_thread(func))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        try:
            await task
        except BaseException:  # noqa: BLE001 - the cancellation is what is reported
            pass
        raise


def _key(value) -> str:
    text = re.sub(r"[^A-Za-z0-9_-]+", "-", str(value)).strip("-")[-24:] or "job"
    return f"{text}-{secrets.token_hex(3)}"


# --------------------------------------------------------------------------- sessions

def _claim(handle) -> bool:
    """Take a non-blocking exclusive lock that the OS releases when the process ends."""
    try:
        if os.name == "nt":
            import msvcrt
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        return False
    return True


def _session() -> Path:
    """This process's folder under root(). Its lock file stays locked while the process lives,
    so sweep() in another process never removes worktrees that are still in use."""
    base = root().resolve()
    token = os.path.normcase(str(base))
    with _SESSIONS_LOCK:
        known = _SESSIONS.get(token)
        if known and known[0].is_dir():
            return known[0]
        if known:
            try:
                known[1].close()
            except OSError:
                pass
        base.mkdir(parents=True, exist_ok=True)
        for _attempt in range(3):
            name = f"s-{os.getpid():x}-{secrets.token_hex(3)}"
            try:
                handle = open(base / f"{name}.lock", "xb")
            except FileExistsError:
                continue
            if _claim(handle):
                folder = base / name
                folder.mkdir()
                _SESSIONS[token] = (folder, handle)
                return folder
            handle.close()
        raise WorktreeError("Could not reserve a folder for worktrees.")


def _release_sessions() -> None:
    """Unlock this process's worktree folders, removing those that are empty."""
    with _SESSIONS_LOCK:
        sessions = list(_SESSIONS.values())
        _SESSIONS.clear()
    for folder, handle in sessions:
        try:
            handle.close()
        except OSError:
            pass
        try:
            folder.rmdir()
            folder.with_name(folder.name + ".lock").unlink(missing_ok=True)
        except OSError:
            pass  # still holds a worktree; sweep() removes it on a later start


def _registered(top, common, path: Path) -> bool:
    args, cwd = _repo_args(top, common)
    proc = _quiet_git([*args, "worktree", "list", "--porcelain"], cwd)
    if proc is None or proc.returncode:
        return False
    return any(line.startswith("worktree ") and _same(Path(line[9:].strip()), path)
               for line in _text(proc.stdout).splitlines())


def _drop_links(path: Path) -> bool:
    """Remove the dependency links recorded for this worktree. False if one is still there."""
    try:
        links = json.loads((path.parent / f"{path.name}.json").read_text(encoding="utf-8")).get("links") or []
    except (OSError, ValueError, AttributeError):
        links = []
    clear = True
    for link in map(Path, links):
        # Resolving the link itself would follow it to its target, so check the folder it sits in.
        if not _within(link.parent, path):
            continue
        try:
            if link.is_symlink():
                os.unlink(link)
            elif _junction(link):
                os.rmdir(link)  # Removes the junction itself, never what it points to.
        except OSError:
            pass
        clear = clear and not (link.is_symlink() or _junction(link))
    return clear


def _remove(top, common, path: Path) -> bool:
    """Remove one of the app's worktrees and its registration. Never raises."""
    path = Path(path)
    if not _within(path, root()) or _same(path, root()):
        logger.error("Refusing to remove %s: it is not inside the worktree folder.", path)
        return False
    if not _drop_links(path):
        # Deleting the folder could reach through a link into the user's dependencies.
        logger.warning("Could not unlink the dependencies of %s yet. It is removed on a later start.", path)
        return False
    args, cwd = _repo_args(top, common) if common else ([], None)
    if common and os.path.lexists(_long(path)):
        for delay in (0.0, 0.25, 1.0):
            if delay:
                time.sleep(delay)  # Windows can hold a just-closed file for a moment.
            _quiet_git([*args, "worktree", "remove", "--force", "--force", str(path)], cwd, timeout=120)
            if not os.path.lexists(_long(path)):
                break
    if os.path.lexists(_long(path)):
        # Without its .git file the registration is stale, so prune drops it.
        try:
            gitfile = path / ".git"
            if gitfile.is_file() and not gitfile.is_symlink():
                gitfile.unlink()
        except OSError:
            pass
        _rmtree(path)
    if common and _registered(top, common, path):
        # Only needed when the folder was deleted by hand. `worktree remove` drops its own entry.
        _quiet_git([*args, "worktree", "prune"], cwd)
    return not os.path.lexists(_long(path))


def _gitfile_info(folder: Path) -> dict | None:
    try:
        line = (folder / ".git").read_text(encoding="utf-8", errors="replace").strip()
    except OSError:
        return None
    if not line.startswith("gitdir:"):
        return None
    admin = Path(line[7:].strip())
    # <common>/worktrees/<id>
    return {"top": None, "common": str(admin.parent.parent)} if admin.parent.name == "worktrees" else None


def _marker(path: Path) -> dict | None:
    try:
        info = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return info if isinstance(info, dict) and info.get("common") else None


def _sweep_session(folder: Path) -> int:
    removed = 0
    if folder.is_dir() and not folder.is_symlink() and not _junction(folder):
        for key in sorted({entry.name.split(".", 1)[0] for entry in folder.iterdir()}):
            tree = folder / key
            info = _marker(folder / f"{key}.json") or (_gitfile_info(tree) if tree.is_dir() else None) or {}
            existed = os.path.lexists(_long(tree))
            gone = _remove(info.get("top"), info.get("common"), tree)
            removed += int(existed and gone)
            if existed and not gone:
                return removed  # Left for a later start rather than deleted past a link.
    _rmtree(folder)
    return removed


def sweep() -> int:
    """Remove worktrees that ended processes left behind, for example after a crash.

    Worktrees of a process that is still running are kept. Returns folders removed.
    """
    try:
        base = root().resolve()
        if not base.is_dir():
            return 0
        entries = list(base.iterdir())
    except OSError:
        return 0
    with _SESSIONS_LOCK:
        mine = {os.path.normcase(str(folder)) for folder, _handle in _SESSIONS.values()}
    names = {entry.name[:-5] if entry.name.endswith(".lock") else entry.name for entry in entries}
    removed = 0
    for name in sorted(n for n in names if _SESSION_NAME.fullmatch(n)):
        folder, lock = base / name, base / f"{name}.lock"
        if os.path.normcase(str(folder)) in mine:
            continue
        handle = None
        if lock.exists():
            try:
                handle = open(lock, "r+b")
            except OSError:
                continue
            if not _claim(handle):
                handle.close()
                continue  # the owning process is still running
        try:
            removed += _sweep_session(folder)
        except OSError as exc:
            logger.warning("Could not remove old worktrees in %s: %s", folder, exc)
        finally:
            if handle is not None:
                handle.close()
        if not os.path.lexists(_long(folder)):
            try:
                lock.unlink(missing_ok=True)
            except OSError:
                pass
    return removed


# --------------------------------------------------------------------------- eligibility

def repository(workspace) -> Repo | None:
    """Return the git repository that tracks this workspace, or None to use copies instead."""
    folder = Path(workspace)
    if not shutil.which("git") or not folder.is_dir():
        return None
    try:
        folder = folder.resolve()
        proc = _git(["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir",
                     "--git-path", "index", "--show-prefix"], folder)
        lines = [*_text(proc.stdout).split("\n"), "", "", "", ""]
        top_text, common_text, index_text = (lines[i].rstrip("\r") for i in range(3))
        prefix = lines[3].rstrip("\r")
        if not top_text or not common_text or not index_text:
            return None
        top, common, index = Path(top_text).resolve(), Path(common_text).resolve(), Path(index_text)
        if not _within(folder, top):
            return None
        # The worktrees must live outside the project and the project outside them.
        base = root()
        if _within(top, base) or _within(base, top):
            return None
        # The workspace must be part of a commit. An untracked folder inside some
        # parent repository (a dotfiles home, for example) is not a git project.
        spec = f"HEAD:{prefix.rstrip('/')}" if prefix else "HEAD^{tree}"
        if _git(["rev-parse", "--verify", "--quiet", spec], folder, check=False).returncode:
            return None
    except (WorktreeError, OSError):
        return None
    key = hashlib.sha256(os.path.normcase(str(common)).encode("utf-8", "surrogateescape")).hexdigest()[:12]
    return Repo(top, common, index, prefix, key)


def _plain(name) -> bool:
    if not isinstance(name, str) or not name or len(name) > 240 or "\\" in name or ":" in name:
        return False
    if name.startswith("/") or any(ord(c) < 32 for c in name):
        return False
    parts = name.split("/")
    if any(p in ("", ".", "..") or p.casefold() == ".git" or p.endswith((" ", ".")) for p in parts):
        return False
    return not isolated._reserved(name)


def _reads(division) -> list:
    return [n.rstrip("/") if isinstance(n, str) else n for n in division.get("reads_files") or []]


def eligible(division) -> bool:
    """Up to MAX_OWNED owned text files with plain relative names."""
    owns = list(division.get("owns_files") or [])
    reads = _reads(division)
    return (not division.get("read_only") and not division.get("independent_review")
            and 1 <= len(owns) <= MAX_OWNED and len(owns) + len(reads) <= MAX_NAMES
            and all(_plain(n) for n in owns + reads)
            and not any(_BINARY.search(n) for n in owns)
            and len({_fold(n) for n in owns}) == len(owns))


def _usable(workspace: Path, division) -> bool:
    try:
        for name in division.get("owns_files") or []:
            path = _walk(workspace, name)
            if not path.exists():
                continue
            info = path.stat()
            if not path.is_file() or info.st_size > MAX_SIZE or info.st_nlink > 1:
                return False
            with open(_long(path), "rb") as handle:
                if b"\0" in handle.read(8000):
                    return False
        for name in _reads(division):
            _walk(workspace, name)
    except (OSError, WorktreeError):
        return False
    return True


def _copyable(workspace: Path, division, planned=frozenset()) -> bool:
    owns = division.get("owns_files") or []
    try:
        for name in owns + list(division.get("reads_files") or []):
            # A test task may read a file a prerequisite creates; it exists by the
            # time the task starts, and the copy is checked again then.
            isolated.checked(workspace, name, allow_new=name in owns or name.casefold() in planned)
    except (OSError, ValueError, RuntimeError):
        return False
    return True


def _planned(division, divisions) -> frozenset:
    """Files that this division's prerequisites will create."""
    after = set(division.get("depends_on") or [])
    return frozenset(name.casefold() for other in divisions if other is not division
                     and other.get("task_id") in after for name in other.get("owns_files") or [])


def allowed(policy, workspace) -> str | None:
    """The isolation a project allows: "any" (worktree or copy), "worktree" or None."""
    setting = getattr(policy, "isolated", False)
    if setting is True:
        return "any"
    if setting is False or not workspace:
        return None
    try:
        return "worktree" if repository(Path(workspace).resolve()) else None
    except Exception:  # noqa: BLE001 - a broken git install must never block planning
        return None


def modes(workspace, divisions) -> list[str | None]:
    """For each division: "worktree", "copy" (single-file StagedEdit) or None (not isolated)."""
    folder = Path(workspace).resolve()
    repo = None
    if any(eligible(d) for d in divisions):
        try:
            repo = repository(folder)
        except Exception:  # noqa: BLE001 - a broken git install must never block planning
            repo = None
    result = []
    for division in divisions:
        if repo and eligible(division) and _usable(folder, division):
            result.append("worktree")
        elif isolated.eligible(division) and _copyable(folder, division, _planned(division, divisions)):
            result.append("copy")
        else:
            result.append(None)
    return result


# --------------------------------------------------------------------------- worktree

class Worktree:
    """One isolated division's worktree: create, run, publish, remove."""

    def __init__(self, repo: Repo, workspace, key, division):
        self.repo = repo
        self.workspace = Path(workspace).resolve()
        self.key = _key(key)
        self.owned = list(dict.fromkeys(division.get("owns_files") or []))
        self.reads = [n for n in _reads(division) if isinstance(n, str)]
        self.path: Path | None = None
        self.directory: Path | None = None
        self.marker: Path | None = None
        self.data: Path | None = None
        self.base: str | None = None
        self.tree0: str | None = None
        self.refs0: dict[str, str] | None = None
        self.originals: dict[str, bytes | None] = {}
        self.placeholders: set[str] = set()
        self.created_digest: str | None = None
        self.closed = False
        self._env: dict = {}

    # ---- create

    def _create_locked(self) -> None:
        session = _session()
        self.path = session / self.key
        self.marker = session / f"{self.key}.json"
        self.data = session / f"{self.key}.data"
        prefix = PurePosixPath(self.repo.prefix.rstrip("/")).parts if self.repo.prefix else ()
        self.directory = self.path.joinpath(*prefix)
        (self.data / "objects").mkdir(parents=True)
        # Written first, so a crash at any later point still lets sweep() find the repository.
        self.marker.write_text(json.dumps({"top": str(self.repo.top), "common": str(self.repo.common)}),
                               encoding="utf-8")
        self.base = self._base()
        self.refs0 = self._refs()
        detail = "no details"
        for _attempt in range(2):
            proc = _git(["worktree", "add", "--detach", "--quiet", str(self.path), self.base],
                        self.repo.top, timeout=600, check=False)
            if proc.returncode == 0 and self._healthy():
                return
            detail = _last_line(proc.stderr) if proc.returncode else "the new worktree failed its check"
            _remove(self.repo.top, self.repo.common, self.path)
        raise WorktreeError(f"Could not create a git worktree: {detail}")

    def _base(self) -> str:
        """A commit of the user's tracked files as they are now, without touching the stash list or index."""
        head = _text(_git(["rev-parse", "--verify", "HEAD^{commit}"], self.repo.top).stdout).strip()
        if not self.repo.index.is_file():
            return head
        # `git stash create` refreshes and rewrites the index it reads, so give it a copy.
        index = self.data / "stash-index"
        shutil.copyfile(_long(self.repo.index), _long(index))
        proc = _git(["stash", "create", "orchestrator worktree base"], self.repo.top,
                    env=dict(_IDENT, GIT_INDEX_FILE=str(index)), timeout=300, check=False)
        if proc.returncode:
            raise WorktreeError(f"Git could not record your uncommitted changes ({_last_line(proc.stderr)}). "
                                "Finish any merge or rebase in progress, or turn off Parallel copies.")
        return _text(proc.stdout).strip() or head

    def _inside_env(self) -> dict:
        # Never let a command in the worktree find a repository above it.
        return {"GIT_CEILING_DIRECTORIES": str(self.path.parent)}

    def _linked(self) -> bool:
        """The folder is still a worktree of its own, not a plain folder inside another repository."""
        if not (self.path / ".git").is_file():
            return False
        try:
            top = _text(_git(["rev-parse", "--show-toplevel"], self.path, env=self._inside_env()).stdout).strip()
        except (WorktreeError, OSError):
            return False
        return _same(Path(top), self.path)

    def _healthy(self) -> bool:
        if not self._linked():
            return False
        try:
            head = _text(_git(["rev-parse", "--verify", "HEAD"], self.path, env=self._inside_env()).stdout).strip()
        except (WorktreeError, OSError):
            return False
        return head == self.base

    def _refs(self) -> dict[str, str] | None:
        proc = _quiet_git(["for-each-ref", "--format=%(objectname) %(refname)",
                           "refs/heads", "refs/tags", "refs/stash"], self.repo.top)
        if proc is None or proc.returncode:
            return None
        refs = {}
        for line in _text(proc.stdout).splitlines():
            sha, _, name = line.partition(" ")
            if name:
                refs[name] = sha
        return refs

    def _guides(self) -> list[str]:
        found = []
        for name in [*self.owned, *self.reads]:
            for parent in PurePosixPath(name).parents:
                for guide in GUIDES:
                    candidate = (parent / guide).as_posix()
                    if (self.workspace / candidate).is_file():
                        found.append(candidate)
        return found

    def _copy_untracked(self) -> None:
        """Copy the workspace's untracked, not ignored files, so the worker sees the user's current files."""
        proc = _quiet_git(["ls-files", "--others", "--exclude-standard", "-z", "--full-name", "--", "."],
                          self.workspace, timeout=120)
        if proc is None or proc.returncode:
            logger.info("Could not list untracked files for the worktree.")
            return
        budget, count = MAX_COPY, 0
        for name in _text(proc.stdout).split("\0"):
            if not name or _generated(name):
                continue
            if count >= MAX_UNTRACKED or budget <= 0:
                logger.info("Copied %s untracked files into the worktree; skipped the rest.", count)
                return
            try:
                source = _walk(self.repo.top, name)
                dest = _walk(self.path, name)
                if not source.is_file() or os.path.lexists(_long(dest)):
                    continue
                size = source.stat().st_size
                if size > budget:
                    continue
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(_long(source), _long(dest))
                shutil.copymode(_long(source), _long(dest))
            except (OSError, WorktreeError):
                continue
            budget -= size
            count += 1

    def _link_dependencies(self) -> None:
        """Link the project's installed dependencies into the worktree, recorded in its marker."""
        links = []
        for name in _DEPENDENCIES:
            source, dest = self.workspace / name, self.directory / name
            if (source.is_symlink() or _junction(source) or not source.is_dir() or os.path.lexists(_long(dest))
                    or (name != "node_modules" and not (source / "pyvenv.cfg").is_file())):
                continue
            # Recorded before it exists, so removal after a crash still unlinks it first.
            record = json.loads(self.marker.read_text(encoding="utf-8"))
            record["links"] = [*links, str(dest)]
            self.marker.write_text(json.dumps(record), encoding="utf-8")
            try:
                if os.name == "nt":
                    import _winapi  # A junction needs no administrator rights or developer mode.
                    _winapi.CreateJunction(str(source.resolve()), str(dest))
                else:
                    os.symlink(source.resolve(), dest, target_is_directory=True)
            except OSError as exc:
                logger.info("Could not link %s into the worktree: %s", name, exc)
                continue
            links.append(str(dest))

    def _prepare(self) -> None:
        """Mirror the named files byte for byte, record the start, add placeholders."""
        self.directory.mkdir(parents=True, exist_ok=True)
        self._copy_untracked()
        self._link_dependencies()
        budget = MAX_COPY
        for name in dict.fromkeys([*self.owned, *self.reads, *self._guides()]):
            owned = name in self.owned
            try:
                source = _walk(self.workspace, name)
                dest = _walk(self.directory, name)
            except WorktreeError:
                if owned:
                    raise
                continue
            if source.is_file():
                try:
                    data = _read(source, MAX_SIZE if owned else min(budget, MAX_COPY), name)
                except WorktreeError:
                    if owned:
                        raise
                    continue
                if os.path.lexists(_long(dest)) and not dest.is_file():
                    if owned:
                        raise WorktreeError(f"`{name}` is not a regular file in the worktree.")
                    continue
                dest.parent.mkdir(parents=True, exist_ok=True)
                with open(_long(dest), "wb") as handle:
                    handle.write(data)
                if owned:
                    self.originals[name] = data
                else:
                    budget -= len(data)
            elif owned:
                if os.path.lexists(_long(source)):
                    raise WorktreeError(f"`{name}` is not a regular file.")
                self.originals[name] = None
                if dest.is_file():
                    dest.unlink()  # the user removed it after the base was taken
        self.tree0 = self._snapshot()
        for name in self.owned:
            dest = self.directory / name
            if self.originals.get(name) is None and not os.path.lexists(_long(dest)):
                # A file created by a sandboxed CLI can be unreadable for the desktop
                # process on Windows. Own an empty placeholder here instead.
                dest.parent.mkdir(parents=True, exist_ok=True)
                with open(_long(dest), "xb"):
                    pass
                self.placeholders.add(name)

    def _snapshot(self) -> str:
        """Tree of everything git would track in the worktree.

        It uses a private index and a private object folder, so neither the worktree's
        index nor the user's object database changes. No refs are written.
        """
        index = self.data / "snapshot-index"
        if not index.exists():
            source = _git(["rev-parse", "--path-format=absolute", "--git-path", "index"], self.path,
                          env=self._inside_env())
            path = Path(_text(source.stdout).strip())
            if path.is_file():
                # A copy keeps the checkout's file stats, so unchanged files are not hashed again.
                shutil.copyfile(_long(path), _long(index))
        env = {**self._inside_env(), "GIT_INDEX_FILE": str(index),
               "GIT_OBJECT_DIRECTORY": str(self.data / "objects"),
               "GIT_ALTERNATE_OBJECT_DIRECTORIES": str(self.repo.common / "objects")}
        proc = _git(["add", "--all", "--ignore-errors"], self.path, env=env, timeout=300, check=False)
        if proc.returncode:
            logger.warning("Some worktree files could not be read: %s", _last_line(proc.stderr))
        self._env = env
        return _text(_git(["write-tree"], self.path, env=env, timeout=120).stdout).strip()

    # ---- publish

    def _changes(self, tree1: str) -> list[tuple[str, str]]:
        proc = _git(["diff-tree", "-r", "-z", "--no-renames", "--name-status", self.tree0, tree1],
                    self.path, env=self._env)
        items = _text(proc.stdout).split("\0")
        return [(items[i], items[i + 1]) for i in range(0, len(items) - 1, 2) if items[i]]

    def _discarded(self, changes) -> list[str]:
        prefix = _fold(self.repo.prefix)
        owned = {_fold(name) for name in self.owned}
        other = []
        for status, path in changes:
            folded = _fold(path)
            inside = folded.startswith(prefix)
            if inside and folded[len(prefix):] in owned:
                continue
            if status.startswith("A") and _generated(path):
                continue  # caches from test runs are left behind, never applied
            other.append(path[len(self.repo.prefix):] if inside else path)
        return other

    def _edits(self) -> list[tuple[str, bytes | None, bytes | None]]:
        edits = []
        for name in self.owned:
            after = _read(_walk(self.directory, name), MAX_SIZE, name)
            if name in self.placeholders and after == b"":
                after = None
            before = self.originals.get(name)
            if after != before:
                edits.append((name, before, after))
        return edits

    def _changed_refs(self) -> list[str]:
        """Branches or tags created or removed, and stash changes, while the worker ran.

        A moved branch is most likely the user's own commit, so it is not reported.
        """
        refs1 = self._refs()
        if self.refs0 is None or refs1 is None:
            return []
        return sorted(name for name in self.refs0.keys() ^ refs1.keys() | {"refs/stash"}
                      if self.refs0.get(name) != refs1.get(name))

    def publish(self) -> Outcome:
        """Apply the worker's changes to the owned files and report the rest.

        Raises WorktreeError (or OSError) and leaves the project as it was when
        anything cannot be applied completely.
        """
        if self.tree0 is None or self.path is None:
            raise WorktreeError("The worktree was not prepared.")
        if not self._linked():
            raise WorktreeError("The worker removed or moved the worktree's git link. Nothing was applied.")
        try:
            discarded = self._discarded(self._changes(self._snapshot()))
        except WorktreeError as exc:
            logger.warning("Could not list the worker's other changes: %s", exc)
            discarded = []
        try:
            edits = self._edits()
        except (WorktreeError, OSError) as exc:
            raise WorktreeError(f"Could not read the worker's changes. {exc}") from None
        outcome = Outcome(discarded=discarded, refs=self._changed_refs())
        if not edits:
            return outcome
        try:
            with isolated.publish_lock:
                steps, conflicts = [], []
                for name, before, after in edits:
                    try:
                        step = self._plan(name, before, after)
                    except _Conflict:
                        conflicts.append(name)
                        continue
                    if step:
                        steps.append(step)
                if conflicts:
                    raise WorktreeError(self._conflict_message(conflicts))
                outcome.applied = self._apply(steps)
        except (WorktreeError, OSError) as exc:
            # _plan writes nothing and _apply rolls back what it wrote, so the worker's
            # version would be lost with the worktree. Keep it for the user to review.
            saved = self._save_patch(edits)
            if saved is None:
                raise
            reason = str(exc).rstrip()
            if reason and reason[-1] not in ".!?":
                reason += "."
            error = WorktreeError(f"{reason} The worker's version is saved as a patch: `{saved}`. "
                                  "To apply the parts that still fit, run `git apply --reject` with it "
                                  "from the repository's top folder.")
            error.patch = saved
            raise error from exc
        return outcome

    def _save_patch(self, edits) -> Path | None:
        """Write the worker's owned changes as a git patch in patches(). Best effort.

        Paths are relative to the repository top and the patch applies to the files
        the worker started from. Returns None when it is too large, would land inside
        the project or its git folder, or cannot be written.
        """
        try:
            folder = patches()
            if any(_within(folder, place) for place in (self.repo.top, self.repo.common, self.workspace)):
                logger.warning("Not saving a patch inside the project: %s", folder)
                return None
            with tempfile.TemporaryDirectory(prefix="patch-", dir=self.data) as temp:
                for side in ("a", "b"):
                    os.mkdir(os.path.join(temp, side))
                for name, before, after in edits:
                    parts = PurePosixPath(self.repo.prefix + name).parts
                    for side, data in (("a", before), ("b", after)):
                        if data is not None:
                            path = Path(temp, side, *parts)
                            if not _within(path, Path(temp, side)):
                                raise WorktreeError(f"Unexpected file name: {name}")
                            path.parent.mkdir(parents=True, exist_ok=True)
                            path.write_bytes(data)
                # Raw bytes on both sides: no line-ending conversion, attributes or diff drivers.
                proc = _git(["-c", "core.autocrlf=false", "-c", f"core.attributesFile={Path(temp) / 'none'}",
                             "diff", "--no-index", "--binary", "--no-color", "--no-ext-diff", "--no-textconv",
                             "--no-renames", "--no-prefix", "a", "b"],
                            temp, env={"GIT_CEILING_DIRECTORIES": str(Path(temp).parent)}, timeout=120, check=False)
            if proc.returncode not in (0, 1) or not proc.stdout:
                logger.warning("Could not make a patch of the worker's changes: %s", _last_line(proc.stderr))
                return None
            if len(proc.stdout) > MAX_PATCH:
                logger.warning("The worker's changes are too large to keep as a patch (%s bytes).", len(proc.stdout))
                return None
            folder.mkdir(parents=True, exist_ok=True)
            stem = f"{time.strftime('%Y%m%d-%H%M%S')}-{self.key}"
            for attempt in range(100):
                target = folder / (f"{stem}.patch" if not attempt else f"{stem}-{attempt}.patch")
                try:
                    handle = open(_long(target), "xb")
                except FileExistsError:
                    continue
                try:
                    with handle:
                        handle.write(proc.stdout)
                except OSError:
                    with contextlib.suppress(OSError):
                        os.unlink(_long(target))  # no half-written patch
                    raise
                _prune_patches(folder, target)
                return target
        except (OSError, WorktreeError) as exc:
            logger.warning("Could not keep the worker's changes as a patch: %s", exc)
        return None

    async def apply(self) -> Outcome:
        """publish() in a thread. A cancel waits for it, so the worktree is never removed mid-write."""
        return await _settled(self.publish)

    @staticmethod
    def _conflict_message(names) -> str:
        return (f"{_names(names)} changed in the project while the worker ran, and the changes overlap. "
                "Nothing was applied, so no edit was overwritten. Review the worker's summary or run the task again.")

    def _plan(self, name, before, after):
        target = _walk(self.workspace, name)
        current = _read(target, MAX_SIZE, name)
        if current == after:
            return None  # the same change is already there
        if current == before:
            final = after
        elif before is None or after is None or current is None:
            raise _Conflict(name)
        else:
            final = self._merge(name, current, before, after)
            if final == current:
                return None
        if final is not None and b"\0" in final and (before is None or b"\0" not in before):
            raise WorktreeError(f"`{name}` became binary. Binary results need manual review. Nothing was applied.")
        if current is not None and current.strip() and (final is None or not final.strip()):
            # Deleting or emptying a file is applied only when git can bring it back.
            if not self._recoverable(name, current):
                what = "deleted" if final is None else "emptied"
                raise WorktreeError(f"The worker {what} `{name}`, and git has no copy of your version to restore. "
                                    "Nothing was applied.")
        source = target if current is not None else _walk(self.directory, name)
        mode = os.stat(_long(source)).st_mode if os.path.lexists(_long(source)) else None
        return name, target, current, final, mode

    def _recoverable(self, name: str, data: bytes) -> bool:
        path = self.repo.prefix + name
        head = _quiet_git(["rev-parse", "--verify", "--quiet", f"HEAD:{path}"], self.repo.top)
        blob = _quiet_git(["hash-object", f"--path={path}", "--stdin"], self.repo.top, stdin=data)
        if not head or not blob or head.returncode or blob.returncode:
            return False
        return _text(head.stdout).strip() == _text(blob.stdout).strip()

    def _merge(self, name, current: bytes, before: bytes, after: bytes) -> bytes:
        with tempfile.TemporaryDirectory(prefix="merge-", dir=_long(self.data)) as folder:
            files = []
            for label, data in (("project", current), ("base", before), ("worker", after)):
                path = Path(folder) / label
                path.write_bytes(data)
                files.append(str(path))
            proc = _git(["merge-file", "-p", "--quiet", "-L", "project", "-L", "base", "-L", "worker", *files],
                        folder, check=False)
        if proc.returncode != 0:
            raise _Conflict(name)  # 1+ for overlapping hunks, 255 for binary or unreadable input
        return proc.stdout

    def _apply(self, steps) -> list[str]:
        done: list[tuple[Path, bytes | None, int | None]] = []
        made: list[Path] = []
        try:
            for name, target, current, final, mode in steps:
                # The inline editor takes the same lock, but other programs do not.
                if _read(_walk(self.workspace, name), MAX_SIZE, name) != current:
                    raise WorktreeError(self._conflict_message([name]))
                if final is None:
                    os.unlink(_long(target))
                elif current is None:
                    self._create(name, target, final, mode, made)
                else:
                    _write(target, final, mode)
                done.append((target, current, mode))
        except BaseException:
            self._rollback(done, made)
            raise
        created = [final for _n, _t, current, final, _m in steps if current is None and final is not None]
        if len(self.owned) == 1 and len(created) == 1:
            self.created_digest = hashlib.sha256(created[0]).hexdigest()
        return [name for name, *_ in steps]

    def _create(self, name, target: Path, data: bytes, mode: int | None, made: list[Path]) -> None:
        missing = []
        parent = target.parent
        while not os.path.lexists(_long(parent)):
            missing.append(parent)
            parent = parent.parent
        for folder in reversed(missing):
            os.mkdir(_long(folder))
            made.append(folder)
        _walk(self.workspace, name)
        if not _same(target.parent, self.workspace / PurePosixPath(name).parent):
            raise WorktreeError(f"`{name}` resolves outside the project. Nothing was applied.")
        fd, temp = tempfile.mkstemp(dir=_long(target.parent), prefix=".orchestrator-")
        try:
            with os.fdopen(fd, "wb") as handle:
                handle.write(data)
                handle.flush()
                os.fsync(handle.fileno())
            if mode is not None:
                os.chmod(temp, stat.S_IMODE(mode))
            try:
                # A same-folder link publishes complete bytes and never replaces a racing creator.
                os.link(temp, _long(target))
            except FileExistsError:
                raise WorktreeError(self._conflict_message([name])) from None
            except OSError:
                try:
                    with open(_long(target), "xb") as handle:
                        handle.write(data)
                except FileExistsError:
                    raise WorktreeError(self._conflict_message([name])) from None
        finally:
            try:
                os.unlink(temp)
            except OSError:
                pass

    @staticmethod
    def _rollback(done, made) -> None:
        for target, previous, mode in reversed(done):
            try:
                if previous is None:
                    os.unlink(_long(target))
                else:
                    _write(target, previous, mode)
            except OSError as exc:
                logger.warning("Could not restore %s after a failed merge: %s", target, exc)
        for folder in reversed(made):
            try:
                os.rmdir(_long(folder))
            except OSError:
                pass

    # ---- worker-facing text

    def note(self) -> str:
        owned = ", ".join(f"`{name}`" for name in self.owned)
        text = (f"\nThis is a separate git worktree of the project with the user's current files. "
                f"Only your changes to {owned} are copied back to the project; changes to any other file are "
                "discarded. Do not commit, stash, switch or create branches, or change git settings.")
        if self.placeholders:
            text += (" New files " + ", ".join(f"`{n}`" for n in self.owned if n in self.placeholders)
                     + " exist as empty placeholders. Fill them in place.")
        return text

    def relink(self, summary: str) -> str:
        """Turn links into this disposable folder into project-relative names."""
        if self.path is None:
            return summary
        flags = re.I if _CASE_INSENSITIVE else 0
        bases = dict.fromkeys(str(base) for folder in (self.directory, self.path)
                              for base in (folder.as_uri(), folder.as_posix(), folder))
        for base in bases:
            link = re.compile(r"\[[^\]\n]*\]\(<?" + re.escape(base) + r"[/\\]([^)\s#>]+)(?:#L\d+(?:-L?\d+)?)?>?\)", flags)
            summary = link.sub(lambda m: "`" + unquote(m.group(1)).replace("\\", "/") + "`", summary)
            summary = re.compile(re.escape(base) + r"[/\\]?", flags).sub("", summary)
        return summary

    # ---- remove

    def _remove_sync(self) -> None:
        if self.path is None:
            return
        gone = _remove(self.repo.top, self.repo.common, self.path)
        if self.data is not None:
            _rmtree(self.data)
        if gone:
            try:
                self.marker.unlink(missing_ok=True)
            except OSError:
                pass
        else:
            logger.warning("Could not remove worktree %s yet. It is removed on a later start.", self.path)

    async def close(self) -> None:
        """Always remove the worktree, also after errors and cancellation."""
        if self.closed:
            return
        self.closed = True
        await asyncio.shield(self._close())

    async def _close(self) -> None:
        async with _lock(self.repo.key):
            await asyncio.to_thread(self._remove_sync)


async def create(workspace, key, division) -> Worktree:
    """Create a fresh worktree for this division. Raises WorktreeError."""
    if not eligible(division):
        raise WorktreeError("This task cannot run in a separate worktree.")
    repo = await asyncio.to_thread(repository, workspace)
    if repo is None:
        raise WorktreeError("The project is not a git repository with at least one commit.")
    tree = Worktree(repo, workspace, key, division)
    try:
        if not await asyncio.to_thread(_usable, tree.workspace, division):
            raise WorktreeError("The owned files must be regular text files without links.")
        async with _lock(repo.key):  # `worktree add` and `remove` of one repository, one at a time
            await _settled(tree._create_locked)
        await _settled(tree._prepare)
    except BaseException as exc:
        await tree.close()
        if isinstance(exc, OSError):
            raise WorktreeError(f"Could not prepare the worktree: {exc}") from None
        raise
    return tree


async def prepare(workspace, key, division) -> Worktree | None:
    """A worktree for this division, or None to fall back to a single-file copy."""
    try:
        return await create(workspace, key, division)
    except WorktreeError as exc:
        if isolated.eligible(division):
            logger.info("Using a single-file copy instead of a git worktree: %s", exc)
            return None
        raise WorktreeError(f"Could not prepare a separate git worktree. {exc} "
                            "Turn off Parallel copies to run this task in the project folder.") from None
