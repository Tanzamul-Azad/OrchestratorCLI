"""
Algorithmic CLI Installer Service — no LLM agent involved, no quota consumed.

Installs Node.js and AI CLI tools into the user's home directory:
  Windows:  %USERPROFILE%\\.ai-clis
  macOS:    ~/.ai-clis
  Linux:    ~/.ai-clis

All npm installs use --prefix so no admin/root is required.
"""

from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
import hashlib
import tempfile
import weakref
import zipfile
import json
import logging
import os
import platform
import re
import shutil
import subprocess
import sys
import urllib.request
from dataclasses import dataclass, field
from enum import Enum
from pathlib import Path
from typing import Any, AsyncIterator, Dict, List, Optional

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Install prefix — user home, no admin needed
# ---------------------------------------------------------------------------

def get_cli_prefix() -> Path:
    """Return the user-local directory where all AI CLIs are installed."""
    return Path.home() / ".ai-clis"


# Only used on Windows x64 when no compatible Node/npm pair is available.
# Pin the vendor zip and its digest together. Never execute an unverified MSI.
_NODE_DIST = "node-v26.15.0-win-x64"
_NODE_SHA256 = "879421a4c4fc4c77a55c8e12ac1e1dadb3c4d4a52292d89d86a853468ba97f53"


def _portable_node() -> Path:
    return get_cli_prefix() / "runtime" / _NODE_DIST


def _node_env() -> dict:
    env = os.environ.copy()
    runtime = _portable_node()
    if sys.platform == "win32" and (runtime / "node.exe").is_file() and (runtime / "npm.cmd").is_file():
        env["PATH"] = os.pathsep.join((str(runtime), env.get("PATH", "")))
    return env


def get_cli_bin_dir() -> Path:
    """Return the .bin directory inside the CLI prefix (npm puts binaries here)."""
    return get_cli_prefix() / "node_modules" / ".bin"


def get_cli_bin_dirs() -> list:
    """Return all bin directories under ~/.ai-clis that should be on PATH.

    Returns existing directories only; callers may prepend the whole list to
    os.environ["PATH"] without checking individually.
    """
    prefix = get_cli_prefix()
    candidates = [
        prefix / "node_modules" / ".bin",  # standard npm --prefix layout
        prefix / ".bin",                    # legacy / flat installs
    ]
    if sys.platform == "win32":
        candidates.extend([prefix, _portable_node()])
    return [p for p in candidates if p.is_dir()]


# ---------------------------------------------------------------------------
# Data models
# ---------------------------------------------------------------------------

class InstallStatus(str, Enum):
    UNKNOWN = "unknown"
    PENDING = "pending"
    RUNNING = "running"
    DONE = "done"
    ERROR = "error"
    ALREADY_INSTALLED = "already_installed"


@dataclass
class CLIInstallEvent:
    """Emitted during installation to stream progress to the frontend via SSE."""
    slug: str
    status: InstallStatus
    message: str
    progress_pct: int = 0
    detail: str = ""


@dataclass
class NodeStatus:
    installed: bool
    version: Optional[str] = None
    npm_version: Optional[str] = None
    min_required: int = 18
    meets_requirement: bool = False
    error: Optional[str] = None


@dataclass
class CLIStatus:
    slug: str
    name: str
    installed: bool
    version: Optional[str] = None
    bin_path: Optional[str] = None
    error: Optional[str] = None
    node_required: bool = True


# ---------------------------------------------------------------------------
# Node.js detection + installation
# ---------------------------------------------------------------------------

def detect_node() -> NodeStatus:
    """Check if Node.js ≥ 18 and npm are available."""
    try:
        env = _node_env()
        node_cmd = shutil.which("node", path=env.get("PATH"))
        npm_cmd = shutil.which("npm", path=env.get("PATH"))
        if not node_cmd or not npm_cmd:
            return NodeStatus(installed=False, error="node or npm not found in PATH")

        _cflags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
        node_result = subprocess.run(
            [node_cmd, "--version"],
            capture_output=True, text=True, timeout=8, env=env, creationflags=_cflags
        )
        npm_result = subprocess.run(
            [npm_cmd, "--version"],
            capture_output=True, text=True, timeout=8, env=env, creationflags=_cflags
        )
        if node_result.returncode != 0 or npm_result.returncode != 0:
            return NodeStatus(installed=False, error="node or npm returned non-zero")

        node_ver = node_result.stdout.strip().lstrip("v")
        npm_ver = npm_result.stdout.strip()
        major = int(node_ver.split(".")[0]) if node_ver else 0
        return NodeStatus(
            installed=True,
            version=node_ver,
            npm_version=npm_ver,
            meets_requirement=major >= 18,
        )
    except FileNotFoundError:
        return NodeStatus(installed=False, error="node not found in PATH")
    except Exception as exc:
        return NodeStatus(installed=False, error=str(exc))


def _install_portable_node() -> None:
    target = _portable_node()
    target.parent.mkdir(parents=True, exist_ok=True)
    version = _NODE_DIST.split("-")[1]
    url = f"https://nodejs.org/dist/{version}/{_NODE_DIST}.zip"
    with tempfile.TemporaryDirectory(dir=target.parent) as scratch:
        archive = Path(scratch) / "node.zip"
        digest = hashlib.sha256()
        with urllib.request.urlopen(url, timeout=45) as response, archive.open("wb") as stream:
            while block := response.read(1024 * 1024):
                if stream.tell() + len(block) > 128 * 1024 * 1024:
                    raise ValueError("Unexpected runtime size")
                digest.update(block)
                stream.write(block)
        if digest.hexdigest() != _NODE_SHA256:
            raise ValueError("Node.js checksum mismatch")
        scratch_root = Path(scratch).resolve()
        with zipfile.ZipFile(archive) as bundle:
            for member in bundle.infolist():
                member_name = member.filename
                if member_name.startswith(("/", "\\")) or "\x00" in member_name:
                    raise ValueError(f"Unsafe archive entry path: {member_name}")
                dest_path = (scratch_root / member_name).resolve()
                if not dest_path.is_relative_to(scratch_root):
                    raise ValueError(f"Zip Slip path traversal detected: {member_name}")
                # Reject symlinks inside zip archives (Unix S_IFLNK = 0o120000)
                if (member.external_attr >> 16) & 0o170000 == 0o120000:
                    raise ValueError(f"Symlink entry not allowed in archive: {member_name}")
            bundle.extractall(scratch_root)
        unpacked = scratch_root / _NODE_DIST
        if not all((unpacked / file).is_file() for file in ("node.exe", "npm.cmd", "node_modules/npm/bin/npm-cli.js")):
            raise ValueError("Incomplete Node.js bundle")
        try:
            unpacked.rename(target)
        except FileExistsError:
            if not (target / "node.exe").is_file():
                raise


async def install_node_windows(emit) -> bool:
    await emit(CLIInstallEvent("node", InstallStatus.RUNNING,
        "Preparing a private Node.js runtime for your CLI tools…", 10))
    try:
        await asyncio.to_thread(_install_portable_node)
    except (OSError, ValueError, zipfile.BadZipFile) as exc:
        logger.warning("Node runtime setup failed: %s", exc)
        await emit(CLIInstallEvent("node", InstallStatus.ERROR,
            "Could not prepare Node.js. Check your connection and retry, or install Node.js LTS from nodejs.org.", 100))
        return False
    await emit(CLIInstallEvent("node", InstallStatus.DONE, "Local Node.js runtime ready.", 100))
    return True


async def _terminate_proc(proc: asyncio.subprocess.Process) -> None:
    """Terminate a running subprocess cleanly on cancellation."""
    if proc.returncode is not None:
        return
    try:
        proc.terminate()
        await asyncio.wait_for(proc.wait(), timeout=3.0)
    except Exception:
        try:
            proc.kill()
            await proc.wait()
        except Exception:
            pass


async def install_node_macos(emit) -> bool:
    """
    Install Node.js LTS on macOS via Homebrew, falling back to the .pkg installer.
    """
    await emit(CLIInstallEvent("node", InstallStatus.RUNNING,
                               "Checking Homebrew availability...", 5))
    brew = shutil.which("brew")
    if brew:
        await emit(CLIInstallEvent("node", InstallStatus.RUNNING,
                                   "Installing Node.js via brew...", 15))
        proc: Optional[asyncio.subprocess.Process] = None
        try:
            proc = await asyncio.create_subprocess_exec(
                "brew", "install", "node@lts",
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT,
            )
            async for line in _read_lines(proc):
                await emit(CLIInstallEvent("node", InstallStatus.RUNNING, line.strip(), 50))
            await proc.wait()
            if proc.returncode == 0:
                await emit(CLIInstallEvent("node", InstallStatus.DONE,
                                           "Node.js installed via Homebrew.", 100))
                return True
        except asyncio.CancelledError:
            if proc is not None:
                await _terminate_proc(proc)
            raise
        except Exception as exc:
            logger.warning("brew install failed: %s", exc)

    # Fallback: download .pkg into a private temporary directory
    await emit(CLIInstallEvent("node", InstallStatus.RUNNING,
                               "Downloading Node.js LTS .pkg...", 20))
    proc = None
    try:
        pkg_url = _get_node_pkg_url()
        with tempfile.TemporaryDirectory(prefix="orchestrator-node-") as tmp_dir:
            tmp = Path(tmp_dir) / "node_lts_installer.pkg"
            await asyncio.to_thread(_download_file, pkg_url, tmp)
            await emit(CLIInstallEvent("node", InstallStatus.RUNNING,
                                       "Running .pkg installer (needs password if asked)...", 60))
            proc = await asyncio.create_subprocess_exec(
                "installer", "-pkg", str(tmp), "-target", "/",
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT,
            )
            await proc.wait()
            if proc.returncode == 0:
                await emit(CLIInstallEvent("node", InstallStatus.DONE,
                                           "Node.js installed via .pkg.", 100))
                return True
            await emit(CLIInstallEvent("node", InstallStatus.ERROR,
                                       f".pkg installer failed (code {proc.returncode})", 100))
            return False
    except asyncio.CancelledError:
        if proc is not None:
            await _terminate_proc(proc)
        raise
    except Exception as exc:
        await emit(CLIInstallEvent("node", InstallStatus.ERROR, str(exc), 100))
        return False


async def ensure_node(emit) -> bool:
    """Check Node.js; install if missing. Returns True when Node ≥ 18 is available."""
    status = await asyncio.to_thread(detect_node)
    if status.installed and status.meets_requirement:
        await emit(CLIInstallEvent(
            "node", InstallStatus.ALREADY_INSTALLED,
            f"Node.js {status.version} (npm {status.npm_version}) already installed.", 100
        ))
        return True

    if status.installed and not status.meets_requirement:
        await emit(CLIInstallEvent(
            "node", InstallStatus.RUNNING,
            f"Node.js {status.version} found but requires ≥ 18. Upgrading...", 0
        ))
    else:
        await emit(CLIInstallEvent(
            "node", InstallStatus.RUNNING,
            "Node.js not found. Installing...", 0
        ))

    system = platform.system().lower()
    if system == "windows":
        ok = await install_node_windows(emit)
    elif system == "darwin":
        ok = await install_node_macos(emit)
    else:
        await emit(CLIInstallEvent(
            "node", InstallStatus.ERROR,
            "Automatic Node.js install not supported on this OS. "
            "Please install Node.js 18+ from https://nodejs.org/ and restart.", 100
        ))
        return False

    if ok:
        # Re-verify after install (new PATH may require shell reload)
        status2 = await asyncio.to_thread(detect_node)
        if status2.installed and status2.meets_requirement:
            return True
        await emit(CLIInstallEvent(
            "node", InstallStatus.ERROR,
            "Node.js installed but still not detected in PATH. "
            "You may need to restart your terminal / app.", 100
        ))
        return False
    return False


# ---------------------------------------------------------------------------
# CLI detection + installation
# ---------------------------------------------------------------------------

def detect_cli(slug: str, bin_name: str) -> CLIStatus:
    """
    Check if a CLI binary is available — first in ~/.ai-clis/node_modules/.bin, then in PATH.
    Returns CLIStatus with installed=True and the path if found.
    """
    env = _node_env()
    search = os.pathsep.join([*(str(p) for p in get_cli_bin_dirs()), env.get("PATH", "")])
    binary = shutil.which(bin_name, path=search)
    if binary:
        try:
            result = subprocess.run(
                [binary, "--version"],
                env=env,
                capture_output=True,
                text=True,
                timeout=20,
                errors="replace",
                creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
            )
            version = (result.stdout or result.stderr).strip()
            if result.returncode == 0 and version:
                return CLIStatus(slug=slug, name=bin_name, installed=True,
                                 version=version.splitlines()[0][:100], bin_path=binary)
        except (OSError, subprocess.TimeoutExpired):
            pass
    return CLIStatus(slug=slug, name=bin_name, installed=False)


async def install_cli(
    slug: str,
    npm_package: str,
    emit,
    bin_name: Optional[str] = None,
) -> bool:
    """
    Install a single CLI via npm into ~/.ai-clis (no admin needed).
    Streams progress events via emit().
    """
    prefix = get_cli_prefix()

    await emit(CLIInstallEvent(slug, InstallStatus.RUNNING,
                               f"Installing {npm_package} into {prefix}...", 10))

    env = _node_env()
    npm_cmd = shutil.which("npm", path=env.get("PATH")) or "npm"
    proc: Optional[asyncio.subprocess.Process] = None
    try:
        prefix.mkdir(parents=True, exist_ok=True)
        proc = await asyncio.create_subprocess_exec(
            npm_cmd, "install", "--prefix", str(prefix),
            npm_package,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
            env={**env, "NPM_CONFIG_UPDATE_NOTIFIER": "false"},
        )
        last_pct = 10
        async for line in _read_lines(proc):
            line = line.strip()
            if not line:
                continue
            # Estimate progress from npm output keywords
            if "added" in line or "packages" in line:
                last_pct = min(last_pct + 20, 90)
            await emit(CLIInstallEvent(slug, InstallStatus.RUNNING, line, last_pct))

        await proc.wait()
        if proc.returncode == 0:
            if bin_name and not (await asyncio.to_thread(detect_cli, slug, bin_name)).installed:
                await emit(CLIInstallEvent(slug, InstallStatus.ERROR,
                    "The CLI was downloaded but could not start. Retry setup or check your Node.js installation.", 100))
                return False
            await emit(CLIInstallEvent(slug, InstallStatus.DONE,
                                       f"{npm_package} installed successfully.", 100))
            return True
        else:
            await emit(CLIInstallEvent(slug, InstallStatus.ERROR,
                                       f"npm install exited with code {proc.returncode}", 100))
            return False
    except asyncio.CancelledError:
        if proc is not None:
            await _terminate_proc(proc)
        raise
    except FileNotFoundError:
        await emit(CLIInstallEvent(slug, InstallStatus.ERROR,
                                   "npm not found. Please install Node.js first.", 100))
        return False
    except Exception as exc:
        await emit(CLIInstallEvent(slug, InstallStatus.ERROR, str(exc), 100))
        return False


# ---------------------------------------------------------------------------
# High-level service
# ---------------------------------------------------------------------------

async def _drive_install(run, queue, slug: str):
    """Deliver a final event even when a platform installer raises unexpectedly."""
    try:
        await run()
    except asyncio.CancelledError:
        raise
    except Exception as exc:
        logger.warning("CLI installation failed for %s: %s", slug, exc)
        await queue.put(CLIInstallEvent(slug, InstallStatus.ERROR,
            "Unexpected installer failure. Check your connection and retry.", 100))
    finally:
        await queue.put(None)


class CLIInstallerService:
    """
    Coordinates Node.js + CLI detection and installation.
    Loads the CLI registry from packaging/bootstrapper/cli_registry.json.
    """

    def __init__(self, registry_path: Optional[Path] = None) -> None:
        if registry_path is None:
            registry_path = (
                Path(__file__).resolve().parents[2]
                / "packaging" / "bootstrapper" / "cli_registry.json"
            )
        self._registry_path = registry_path
        self._registry: List[Dict[str, Any]] = []
        self._install_locks: "weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, asyncio.Lock]" = weakref.WeakKeyDictionary()
        self._load_registry()

    def _get_install_lock(self) -> asyncio.Lock:
        loop = asyncio.get_running_loop()
        lock = self._install_locks.get(loop)
        if lock is None:
            lock = asyncio.Lock()
            self._install_locks[loop] = lock
        return lock

    def _load_registry(self) -> None:
        try:
            data = json.loads(self._registry_path.read_text(encoding="utf-8"))
            self._registry = data.get("clis", [])
        except Exception as exc:
            logger.warning("Could not load CLI registry: %s", exc)
            self._registry = []

    def get_registry(self) -> List[Dict[str, Any]]:
        return self._registry

    def _find_entry(self, slug: str) -> Optional[Dict[str, Any]]:
        for entry in self._registry:
            if entry.get("slug") == slug:
                return entry
        return None

    @staticmethod
    def entry_status(entry: Dict[str, Any], detected: Optional[CLIStatus]) -> Dict[str, Any]:
        slug = entry.get("slug", "")
        bin_name = entry.get("bin_name")
        node_required = entry.get("node_required", True)
        if not node_required and not bin_name:
            return {
                "slug": slug,
                "name": entry.get("name", slug),
                "installed": True,
                "node_required": False,
                "api_only": True,
                "description": entry.get("description", ""),
                "specialties": entry.get("specialties", []),
                "fallback_doc_url": entry.get("fallback_doc_url", ""),
            }
        s = detected or CLIStatus(slug=slug, name=bin_name or slug, installed=False)
        npm_pkg = entry.get("npm_package") or entry.get("package")
        if npm_pkg == "n/a":
            npm_pkg = None
        return {
            "slug": slug,
            "name": entry.get("name", slug),
            "installed": s.installed,
            "version": s.version,
            "bin_path": s.bin_path,
            "node_required": node_required,
            "api_only": False,
            "description": entry.get("description", ""),
            "specialties": entry.get("specialties", []),
            "npm_package": npm_pkg,
            "fallback_doc_url": entry.get("fallback_doc_url", ""),
        }

    def _format_status_payload(self, node: NodeStatus, cli_statuses: List[Dict[str, Any]]) -> Dict[str, Any]:
        return {
            "node": {
                "installed": node.installed,
                "version": node.version,
                "npm_version": node.npm_version,
                "meets_requirement": node.meets_requirement,
                "min_required": node.min_required,
                "error": node.error,
            },
            "install_prefix": str(get_cli_prefix()),
            "clis": cli_statuses,
        }

    def status_all(self) -> Dict[str, Any]:
        """Return current install status for Node.js and all CLIs (probed in parallel)."""
        def _probe_entry(entry: Dict[str, Any]) -> Dict[str, Any]:
            slug = entry.get("slug", "")
            bin_name = entry.get("bin_name")
            node_required = entry.get("node_required", True)
            if not node_required and not bin_name:
                return self.entry_status(entry, None)
            detected = detect_cli(slug, bin_name or slug)
            return self.entry_status(entry, detected)

        max_workers = max(2, min(8, len(self._registry) + 1))
        with ThreadPoolExecutor(max_workers=max_workers) as pool:
            node_fut = pool.submit(detect_node)
            cli_futs = [pool.submit(_probe_entry, entry) for entry in self._registry]
            node = node_fut.result()
            cli_statuses = [f.result() for f in cli_futs]
        return self._format_status_payload(node, cli_statuses)

    async def status_all_async(self) -> Dict[str, Any]:
        """Non-blocking async variant of status_all() parallelizing probes via asyncio.to_thread."""
        async def _probe_entry(entry: Dict[str, Any]) -> Dict[str, Any]:
            slug = entry.get("slug", "")
            bin_name = entry.get("bin_name")
            node_required = entry.get("node_required", True)
            if not node_required and not bin_name:
                return self.entry_status(entry, None)
            detected = await asyncio.to_thread(detect_cli, slug, bin_name or slug)
            return self.entry_status(entry, detected)

        node_task = asyncio.to_thread(detect_node)
        cli_tasks = [_probe_entry(entry) for entry in self._registry]
        results = await asyncio.gather(node_task, *cli_tasks)
        node = results[0]
        cli_statuses = list(results[1:])
        return self._format_status_payload(node, cli_statuses)

    async def install_node_stream(self) -> AsyncIterator[CLIInstallEvent]:
        """Stream Node.js installation events."""
        queue: asyncio.Queue[Optional[CLIInstallEvent]] = asyncio.Queue()

        async def emit(event: CLIInstallEvent) -> None:
            await queue.put(event)

        async def _run():
            await ensure_node(emit)

        async with self._get_install_lock():
            task = asyncio.create_task(_drive_install(_run, queue, "node"))
            try:
                while True:
                    event = await queue.get()
                    if event is None:
                        break
                    yield event
            finally:
                if not task.done():
                    task.cancel()
                    try:
                        await task
                    except (asyncio.CancelledError, Exception):
                        pass

    async def install_cli_stream(self, slug: str) -> AsyncIterator[CLIInstallEvent]:
        """Stream installation events for a single CLI."""
        entry = self._find_entry(slug)
        if not entry:
            yield CLIInstallEvent(slug, InstallStatus.ERROR,
                                  f"Unknown CLI slug: {slug}", 100)
            return

        bin_name = entry.get("bin_name")
        if not entry.get("node_required", True) and not bin_name:
            yield CLIInstallEvent(slug, InstallStatus.DONE,
                                  "This provider is API-key only — no binary to install.", 100)
            return

        npm_package = entry.get("npm_package") or entry.get("package")
        if not npm_package or npm_package == "n/a":
            doc_url = entry.get("fallback_doc_url", "")
            msg = (
                f"Install {entry.get('name', slug)} using its official installer: {doc_url}"
                if doc_url
                else "No npm package defined for this CLI."
            )
            yield CLIInstallEvent(slug, InstallStatus.ERROR, msg, 100)
            return

        resolved_bin = bin_name or slug
        queue: asyncio.Queue[Optional[CLIInstallEvent]] = asyncio.Queue()

        async def emit(event: CLIInstallEvent) -> None:
            await queue.put(event)

        async def _run():
            # 1. Ensure Node.js
            node_ok = await ensure_node(emit)
            if not node_ok:
                await queue.put(CLIInstallEvent(
                    slug, InstallStatus.ERROR,
                    "Node.js installation failed — cannot continue.", 100
                ))
                return

            # 2. Check if already installed
            existing = await asyncio.to_thread(detect_cli, slug, resolved_bin)
            if existing.installed:
                await queue.put(CLIInstallEvent(
                    slug, InstallStatus.ALREADY_INSTALLED,
                    f"{entry['name']} is already installed ({existing.version}).", 100
                ))
                return

            # 3. Install
            await install_cli(slug, npm_package, emit, resolved_bin)

        async with self._get_install_lock():
            task = asyncio.create_task(_drive_install(_run, queue, slug))
            try:
                while True:
                    event = await queue.get()
                    if event is None:
                        break
                    yield event
            finally:
                if not task.done():
                    task.cancel()
                    try:
                        await task
                    except (asyncio.CancelledError, Exception):
                        pass

    async def install_all_stream(
        self, slugs: Optional[List[str]] = None
    ) -> AsyncIterator[CLIInstallEvent]:
        """Stream installation events for all CLIs (or a subset by slug list)."""
        queue: asyncio.Queue[Optional[CLIInstallEvent]] = asyncio.Queue()

        async def emit(event: CLIInstallEvent) -> None:
            await queue.put(event)

        entries = [
            e for e in self._registry
            if (slugs is None or e.get("slug") in slugs)
            and e.get("node_required", True)
            and (e.get("npm_package") or e.get("package")) not in (None, "n/a")
        ]

        if not entries:
            yield CLIInstallEvent("all", InstallStatus.ERROR, "No installable CLIs selected.", 100)
            return

        async def _run():
            node_ok = await ensure_node(emit)
            if not node_ok:
                await queue.put(CLIInstallEvent(
                    "node", InstallStatus.ERROR,
                    "Node.js installation failed — aborting.", 100
                ))
                return

            for entry in entries:
                slug = entry["slug"]
                bin_name = entry.get("bin_name") or slug
                npm_package = entry.get("npm_package") or entry.get("package")
                existing = await asyncio.to_thread(detect_cli, slug, bin_name)
                if existing.installed:
                    await emit(CLIInstallEvent(
                        slug, InstallStatus.ALREADY_INSTALLED,
                        f"{entry['name']} already installed.", 100
                    ))
                    continue
                await install_cli(slug, npm_package, emit, bin_name)

        async with self._get_install_lock():
            task = asyncio.create_task(_drive_install(_run, queue, "all"))
            try:
                while True:
                    event = await queue.get()
                    if event is None:
                        break
                    yield event
            finally:
                if not task.done():
                    task.cancel()
                    try:
                        await task
                    except (asyncio.CancelledError, Exception):
                        pass

    def verify(self, slug: str) -> CLIStatus:
        entry = self._find_entry(slug)
        if not entry:
            return CLIStatus(slug=slug, name=slug, installed=False,
                             error="Unknown slug")
        bin_name = entry.get("bin_name") or slug
        return detect_cli(slug, bin_name)

    async def verify_async(self, slug: str) -> CLIStatus:
        """Non-blocking async variant of verify() using asyncio.to_thread."""
        return await asyncio.to_thread(self.verify, slug)


# ---------------------------------------------------------------------------
# Singleton
# ---------------------------------------------------------------------------

_service: Optional[CLIInstallerService] = None


def get_cli_installer_service() -> CLIInstallerService:
    global _service
    if _service is None:
        _service = CLIInstallerService()
    return _service


# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------

async def _read_lines(proc: asyncio.subprocess.Process):
    """Async generator that yields decoded lines from a subprocess stdout."""
    assert proc.stdout is not None
    while True:
        line = await proc.stdout.readline()
        if not line:
            break
        yield line.decode(errors="replace")


def _get_node_pkg_url() -> str:
    """Return the macOS .pkg URL for the current Node.js LTS release."""
    index_url = "https://nodejs.org/dist/index.json"
    with urllib.request.urlopen(index_url, timeout=15) as resp:
        releases = json.loads(resp.read())
    lts_releases = [r for r in releases if r.get("lts")]
    latest = lts_releases[0]
    version = latest["version"]
    arch = "arm64" if platform.machine() == "arm64" else "x64"
    return (
        f"https://nodejs.org/dist/{version}/node-{version}.pkg"
    )


def _download_file(url: str, dest: Path) -> None:
    """Download a file with a User-Agent header."""
    req = urllib.request.Request(url, headers={"User-Agent": "OrchestratorCLI-Installer/1.0"})
    with urllib.request.urlopen(req, timeout=120) as resp, open(dest, "wb") as f:
        while chunk := resp.read(65536):
            f.write(chunk)
