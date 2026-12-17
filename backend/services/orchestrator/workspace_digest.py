"""Fast, bounded, privacy-safe local workspace snapshot for instant project context.

Gives single-pass project Q&A and the orchestrator planner immediate visibility into
the folder layout, tech stack, README summary, and git status in <30ms with zero LLM
tokens — avoiding 5-10 blind tool round-trips on simple questions like "what is this?".
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import time
from pathlib import Path
from typing import Dict, List, Optional, Tuple

from .economy import _SENSITIVE
from .isolated import _reserved

_CACHE_TTL_S = 15.0
_MAX_DIGEST_CHARS = 2600
_MAX_TREE_ENTRIES = 52
_MAX_TREE_CHARS = 1350
_MAX_README_CHARS = 650
_PRIORITY_DIRS = frozenset({
    "src",
    "app",
    "pages",
    "components",
    "backend",
    "frontend",
    "api",
    "server",
    "client",
    "lib",
    "packages",
    "apps",
    "cmd",
    "internal",
    "pkg",
})
_NOISY_DIRS = frozenset({"output", "outputs", "screenshots", "captures", "artifacts", "logs"})
_FRAMEWORK_DEPS = (
    "next", "react", "vue", "nuxt", "svelte", "astro", "vite", "electron",
    "express", "fastify", "hono", "tailwindcss", "typescript", "prisma",
    "drizzle-orm", "framer-motion", "three",
)
_SKIP_DIRS = frozenset({
    ".git",
    ".hg",
    ".svn",
    "node_modules",
    ".venv",
    "venv",
    "env",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    "dist",
    "build",
    "out",
    ".next",
    ".nuxt",
    ".svelte-kit",
    ".turbo",
    ".cache",
    "coverage",
    "target",
    "release",
    "releases",
    ".orchestrator",
    ".idea",
    ".vscode",
    "vendor",
    "tmp",
    "temp",
})
_SENSITIVE_NAME = re.compile(
    r"(?i)(?:^|[._-])(?:env|secret|secrets|credential|credentials|token|tokens|key|keys|pem|p12|pfx|keystore|id_rsa|id_ed25519)(?:[._-]|$)|\.sqlite3?$|\.db$"
)
_OPT_OUT = re.compile(
    r"\b(?:don't|do not|never|avoid|without|no) (?:send|share|attach|include|inline|read|upload|provide|expose|transmit|forward)\b",
    re.I,
)

# (resolved_path_str) -> (monotonic_ts, root_mtime_ns, digest_text)
_DIGEST_CACHE: Dict[str, Tuple[float, int, str]] = {}


def _is_safe_name(name: str) -> bool:
    if not name or name in _SKIP_DIRS:
        return False
    if _reserved(name) or _SENSITIVE_NAME.search(name):
        return False
    if name.startswith(".") and name not in {".github", ".gitignore"}:
        return False
    return True


def _shallow_tree(root: Path) -> List[str]:
    """List high-signal entries first (src/app/backend/frontend), bounded cleanly."""
    entries: List[str] = []
    try:
        top = [p for p in root.iterdir() if not p.is_symlink() and _is_safe_name(p.name)]
    except OSError:
        return entries

    def _top_rank(p: Path) -> tuple[int, str]:
        name = p.name.casefold()
        if p.is_dir():
            if name in _PRIORITY_DIRS:
                return (0, name)
            if name in _NOISY_DIRS:
                return (3, name)
            return (2, name)
        return (1, name)

    top.sort(key=_top_rank)
    total_chars = 0

    def _add(line: str) -> bool:
        nonlocal total_chars
        if len(entries) >= _MAX_TREE_ENTRIES or total_chars + len(line) + 1 > _MAX_TREE_CHARS:
            return False
        entries.append(line)
        total_chars += len(line) + 1
        return True

    for item in top:
        if item.is_dir():
            name_low = item.name.casefold()
            is_priority = name_low in _PRIORITY_DIRS
            is_noisy = name_low in _NOISY_DIRS
            if not _add(f"{item.name}/"):
                entries.append("...")
                break
            if is_noisy:
                continue
            try:
                children = sorted(
                    (c for c in item.iterdir() if not c.is_symlink() and _is_safe_name(c.name)),
                    key=lambda c: (not c.is_dir(), c.name.casefold()),
                )
            except OSError:
                continue
            child_cap = 14 if is_priority else 4
            shown = 0
            for child in children:
                if shown >= child_cap:
                    if len(children) > shown:
                        _add(f"  {item.name}/... (+{len(children) - shown} more)")
                    break
                suffix = "/" if child.is_dir() else ""
                if not _add(f"  {item.name}/{child.name}{suffix}"):
                    break
                shown += 1
        else:
            if not _add(item.name):
                entries.append("...")
                break
    return entries


def _read_small_safe_text(path: Path, max_bytes: int = 8192) -> str:
    try:
        if not path.is_file() or path.is_symlink():
            return ""
        st = path.stat()
        if st.st_size <= 0 or st.st_size > max_bytes * 4:
            return ""
        with path.open("rb") as fh:
            raw = fh.read(max_bytes)
        if b"\x00" in raw:
            return ""
        text = raw.decode("utf-8", errors="replace")
        if _SENSITIVE.search(text):
            return ""
        return text
    except OSError:
        return ""


def _manifest_summary(root: Path) -> List[str]:
    notes: List[str] = []

    # package.json (root or frontend/)
    for rel in ("package.json", "frontend/package.json"):
        pkg_path = root / rel
        if not pkg_path.is_file() or pkg_path.is_symlink():
            continue
        raw = _read_small_safe_text(pkg_path, max_bytes=16384)
        if not raw:
            continue
        try:
            data = json.loads(raw)
        except ValueError:
            continue
        if not isinstance(data, dict):
            continue
        parts: List[str] = []
        if name := str(data.get("name") or "").strip():
            parts.append(f"name={name[:60]}")
        if desc := str(data.get("description") or "").strip():
            parts.append(f"desc={desc[:120]}")
        raw_deps = list((data.get("dependencies") or {}).keys())
        raw_dev = list((data.get("devDependencies") or {}).keys())
        all_deps = raw_deps + raw_dev
        key_stack = [d for d in _FRAMEWORK_DEPS if d in all_deps]
        other_deps = [d for d in raw_deps if d not in key_stack][:6]
        if key_stack:
            parts.append("stack=" + ", ".join(key_stack))
        if other_deps:
            parts.append("deps=" + ", ".join(other_deps))
        scripts = list((data.get("scripts") or {}).keys())[:8]
        if scripts:
            parts.append("scripts=" + ", ".join(scripts))
        if parts:
            notes.append(f"{rel}: " + "; ".join(parts))

    # index.html title (helpful for static/SPA portfolios)
    for rel in ("index.html", "public/index.html"):
        html = _read_small_safe_text(root / rel, max_bytes=4096)
        if html:
            match = re.search(r"<title[^>]*>(.*?)</title>", html, re.I | re.S)
            if match:
                title = " ".join(match.group(1).split())[:100]
                if title:
                    notes.append(f"{rel} title: {title}")
                    break

    # pyproject.toml / requirements.txt / go.mod / Cargo.toml
    for rel in ("pyproject.toml", "Cargo.toml", "go.mod"):
        body = _read_small_safe_text(root / rel, max_bytes=2048)
        if body:
            head = " | ".join(ln.strip() for ln in body.splitlines() if ln.strip() and not ln.strip().startswith("#"))[:180]
            if head:
                notes.append(f"{rel}: {head}")

    return notes


def _readme_excerpt(root: Path) -> str:
    for candidate in ("README.md", "readme.md", "README.txt", "README"):
        path = root / candidate
        if path.is_file() and not path.is_symlink():
            text = _read_small_safe_text(path, max_bytes=4096).strip()
            if not text:
                return ""
            # Collapse excessive blank lines while preserving headings.
            lines = [ln.rstrip() for ln in text.splitlines()]
            compact = "\n".join(ln for ln in lines if ln.strip())[:_MAX_README_CHARS]
            return f"{candidate}:\n{compact}"
    return ""


def _git_brief(root: Path) -> str:
    if not (root / ".git").exists():
        return ""
    try:
        res = subprocess.run(
            ["git", "status", "--short", "--branch"],
            cwd=str(root),
            capture_output=True,
            text=True,
            errors="replace",
            timeout=1.5,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
        )
    except (OSError, subprocess.TimeoutExpired):
        return ""
    if res.returncode != 0 or not res.stdout.strip():
        return ""
    lines = [ln.rstrip() for ln in res.stdout.splitlines() if ln.strip()]
    header = lines[0] if lines else ""
    changed = lines[1:16]
    extra = len(lines) - 1 - len(changed)
    parts = [header]
    if changed:
        parts.append("Changed files: " + ", ".join(ln.strip() for ln in changed) + (f" (+{extra} more)" if extra > 0 else ""))
    else:
        parts.append("Working tree clean")
    return " | ".join(parts)


def build_workspace_digest(workspace_path: str | None, user_request: str = "") -> str:
    """Return a compact, cached, untrusted-data overview of workspace_path, or ''."""
    if not workspace_path or _OPT_OUT.search(user_request or ""):
        return ""
    try:
        root = Path(workspace_path).resolve(strict=True)
        if not root.is_dir():
            return ""
        root_mtime = root.stat().st_mtime_ns
    except OSError:
        return ""

    key = str(root)
    now = time.monotonic()
    cached = _DIGEST_CACHE.get(key)
    if cached and cached[1] == root_mtime and (now - cached[0]) < _CACHE_TTL_S:
        return cached[2]

    sections: List[str] = [f"Project folder: {root.name}"]
    git = _git_brief(root)
    if git:
        sections.append(f"Git: {git}")
    manifests = _manifest_summary(root)
    if manifests:
        sections.append("Stack/Manifests:\n" + "\n".join(f"- {m}" for m in manifests))
    tree = _shallow_tree(root)
    if tree:
        sections.append("Layout (depth<=2):\n" + "\n".join(tree))
    readme = _readme_excerpt(root)
    if readme:
        sections.append(readme)

    digest = "\n\n".join(sections)
    if len(digest) > _MAX_DIGEST_CHARS:
        digest = digest[: _MAX_DIGEST_CHARS - 16].rstrip() + "\n[digest trimmed]"

    _DIGEST_CACHE[key] = (now, root_mtime, digest)
    if len(_DIGEST_CACHE) > 24:
        oldest = min(_DIGEST_CACHE, key=lambda k: _DIGEST_CACHE[k][0])
        _DIGEST_CACHE.pop(oldest, None)
    return digest


def clear_digest_cache() -> None:
    _DIGEST_CACHE.clear()


def changed_since(workspace: Optional[str], since: float, *, limit: int = 12, max_entries: int = 4000) -> List[str]:
    """Relative paths of project files modified after `since` (epoch seconds), newest first.

    Bounded walk with the digest's skip rules; hidden and sensitive names are left out.
    """
    if not workspace or since <= 0:
        return []
    root = Path(workspace)
    found: List[Tuple[float, str]] = []
    seen = 0
    stack = [root]
    while stack and seen < max_entries:
        current = stack.pop()
        try:
            entries = list(os.scandir(current))
        except OSError:
            continue
        for entry in entries:
            seen += 1
            if not _is_safe_name(entry.name):
                continue
            try:
                if entry.is_dir(follow_symlinks=False):
                    stack.append(Path(entry.path))
                elif entry.is_file(follow_symlinks=False):
                    mtime = entry.stat(follow_symlinks=False).st_mtime
                    if mtime > since:
                        found.append((mtime, Path(entry.path).relative_to(root).as_posix()))
            except (OSError, ValueError):
                continue
    found.sort(reverse=True)
    return [name for _, name in found[:limit]]

