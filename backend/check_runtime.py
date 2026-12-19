"""Shared startup and packaging check, using only the active interpreter."""
from importlib import import_module
from importlib.metadata import version
from pathlib import Path
import sys


def check_runtime():
    if sys.version_info < (3, 12):
        raise RuntimeError("Python 3.12 or newer is required")
    for line in Path(__file__).with_name("requirements.txt").read_text(encoding="utf-8").splitlines():
        requirement = line.partition("#")[0].partition(";")[0].strip()
        if "==" in requirement:
            package, expected = requirement.split("==", 1)
            name = package.partition("[")[0]
            actual = version(name)
            if actual != expected.strip():
                raise RuntimeError(f"{name} {actual} installed, expected {expected}")
    for module in ("fastapi", "uvicorn", "aiosqlite", "pydantic_settings", "cryptography",
                   "httpx", "aiofiles", "filelock", "pypdf", "email_validator", "websockets"):
        import_module(module)
    if sys.platform == "win32":
        import_module("winpty")


if __name__ == "__main__":
    check_runtime()
