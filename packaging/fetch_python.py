"""
fetch_python.py — download a relocatable Python runtime for self-contained builds.
(Addresses audit finding C-CRIT-01: installer is not self-contained.)

Downloads a `python-build-standalone` "install_only" runtime and extracts it into
`desktop/resources/python/` so electron-builder bundles it. The desktop app
(`desktop/src/paths.ts → getBundledPython()`) then uses it instead of requiring the
end user to have Python installed.

Usage:
  python packaging/fetch_python.py                       # auto-detect host
  python packaging/fetch_python.py --platform mac --arch arm64
  python packaging/fetch_python.py --platform win --arch x64
  python packaging/fetch_python.py --platform linux --arch x64
  python packaging/fetch_python.py --clean               # remove bundled runtime

Notes:
  * Run once per platform/arch you intend to ship (build on/for that target).
  * The runtime is git-ignored; only the folder + README are committed.
  * Bump PBS_RELEASE / PY_VERSION to update the bundled interpreter.
"""

from __future__ import annotations

import argparse
import hashlib
import io
import platform
import shutil
import sys
import tarfile
import tempfile
import urllib.request
from pathlib import Path

# Pinned python-build-standalone release + CPython version. Bump as needed.
# Releases: https://github.com/astral-sh/python-build-standalone/releases
PBS_RELEASE = "20261124"
PY_VERSION = "3.12.16"

BASE_URL = (
    "https://github.com/astral-sh/python-build-standalone/releases/download/"
    f"{PBS_RELEASE}"
)

# (platform, arch) -> target triple used in the asset filename
TRIPLES = {
    ("mac", "arm64"): "aarch64-apple-darwin",
    ("mac", "x64"): "x86_64-apple-darwin",
    ("win", "x64"): "x86_64-pc-windows-msvc",
    ("linux", "x64"): "x86_64-unknown-linux-gnu",
    ("linux", "arm64"): "aarch64-unknown-linux-gnu",
}
SHA256 = {
    "aarch64-apple-darwin": "431b99a9c2cdd37ad9b06e425be0e520d2dbce0552abe454257abef592fe3634",
    "x86_64-apple-darwin": "ccce24cfd3f56f62561d2c9480fcc567ca3a9bac68450cd73e11aeb631befa1f",
    "x86_64-pc-windows-msvc": "8152ff5b6c6c044ddbbaa3531dda59cb9ce5bd6cb670d4c9ac2e3ab91afa8778",
    "x86_64-unknown-linux-gnu": "6774c7f49ee21c1723f7ac91961a5bf9f3ee3ae6e4d82ff58bd358958b546461",
    "aarch64-unknown-linux-gnu": "2e6b3576f96d5b8861e4c265ea6db3d19eb24027bbd6c22f044544989444b20b",
}

DEST = Path(__file__).resolve().parent.parent / "desktop" / "resources" / "python"


def detect_host() -> tuple[str, str]:
    sysname = platform.system().lower()
    plat = {"darwin": "mac", "windows": "win", "linux": "linux"}.get(sysname, sysname)
    machine = platform.machine().lower()
    arch = "arm64" if machine in ("arm64", "aarch64") else "x64"
    return plat, arch


def asset_name(triple: str) -> str:
    # The "install_only" archive extracts to a top-level `python/` directory.
    return f"cpython-{PY_VERSION}+{PBS_RELEASE}-{triple}-install_only.tar.gz"


def clean() -> None:
    if DEST.resolve() != DEST:
        raise ValueError(f"Runtime destination must be a regular directory: {DEST}")
    if not DEST.exists():
        print(f"Nothing to clean at {DEST}")
        return
    for child in DEST.iterdir():
        if child.name in (".gitkeep", "README.md"):
            continue
        if child.is_dir() and not child.is_symlink():
            if child.resolve().parent != DEST:
                raise ValueError(f"Refusing to remove a directory outside the runtime: {child}")
            shutil.rmtree(child)
        else:
            child.unlink()
    print(f"Cleaned bundled runtime from {DEST}")


def fetch(plat: str, arch: str) -> int:
    triple = TRIPLES.get((plat, arch))
    if not triple:
        print(f"ERROR: unsupported platform/arch: {plat}/{arch}")
        print(f"Supported: {sorted(TRIPLES.keys())}")
        return 1

    url = f"{BASE_URL}/{asset_name(triple)}"
    print(f"Downloading {url}")
    try:
        with urllib.request.urlopen(url, timeout=60) as resp:  # noqa: S310 (trusted GitHub URL)
            data = resp.read()
    except Exception as exc:  # pragma: no cover - network
        print(f"ERROR: download failed: {exc}")
        print("Check PBS_RELEASE / PY_VERSION or your network and retry.")
        return 1

    if hashlib.sha256(data).hexdigest() != SHA256[triple]:
        print(f"ERROR: SHA-256 mismatch for {asset_name(triple)}")
        return 1
    print("Extracting…")
    DEST.parent.mkdir(parents=True, exist_ok=True)
    executable = Path("python.exe") if plat == "win" else Path("bin/python3")
    with tempfile.TemporaryDirectory(prefix="python-stage-", dir=DEST.parent) as tmp:
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as tar:
            tar.extractall(tmp, filter="data")
        staged = Path(tmp) / "python"
        if not (staged / executable).is_file():
            print(f"ERROR: expected interpreter not found in {asset_name(triple)}")
            return 1
        clean()
        DEST.mkdir(parents=True, exist_ok=True)
        for item in staged.iterdir():
            shutil.move(str(item), str(DEST / item.name))

    print(f"OK — verified bundled interpreter at {DEST / executable}")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="Download a relocatable Python for bundling.")
    ap.add_argument("--platform", choices=["mac", "win", "linux"])
    ap.add_argument("--arch", choices=["x64", "arm64"])
    ap.add_argument("--clean", action="store_true", help="Remove the bundled runtime and exit.")
    args = ap.parse_args()

    if args.clean:
        clean()
        return 0

    host_plat, host_arch = detect_host()
    plat = args.platform or host_plat
    arch = args.arch or host_arch
    print(f"Target: {plat}/{arch}  (CPython {PY_VERSION}, PBS {PBS_RELEASE})")
    return fetch(plat, arch)


if __name__ == "__main__":
    sys.exit(main())
