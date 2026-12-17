"""Show project files cited in answers as relative paths the chat can open.

CLIs cite files in different ways: Antigravity writes absolute `file:///`
links, others write Markdown links to relative paths with line anchors. The
chat only opens inline-code paths, and absolute paths reveal the user's
folder layout. Links to files inside the project become `relative/path`.
Other links are left unchanged.
"""

from __future__ import annotations

import re
from pathlib import Path
from urllib.parse import unquote

_LINK = re.compile(r"\[([^\]\n]{1,200})\]\(([^)\s]{1,600})\)")
_ANCHOR = re.compile(r"(?:#L\d+(?:-L?\d+)?|:\d+(?:-\d+)?)$")


def _relative(target: str, root: Path) -> str | None:
    if re.match(r"^[a-z][a-z0-9+.-]*://", target, re.I) and not target.lower().startswith("file://"):
        return None  # Web and other links stay as they are.
    path = unquote(_ANCHOR.sub("", target))
    if path.lower().startswith("file://"):
        path = re.sub(r"^file:/*", "", path, flags=re.I)
        if not re.match(r"^[a-z]:", path, re.I):
            path = "/" + path
    candidate = Path(path)
    try:
        full = (candidate if candidate.is_absolute() else root / candidate).resolve()
        rel = full.relative_to(root)
    except (OSError, ValueError):
        return None
    if not full.is_file():
        return None
    return rel.as_posix()


def relative_file_links(text: str, workspace: str | None) -> str:
    if not text or not workspace or "](" not in text:
        return text
    try:
        root = Path(workspace).resolve()
    except OSError:
        return text
    if not root.is_dir():
        return text

    def replace(match: re.Match[str]) -> str:
        label, target = match.group(1), match.group(2)
        rel = _relative(target, root)
        if rel is None:
            return match.group(0)
        plain = label.strip("`")
        if plain in (rel, Path(rel).name) or plain.startswith(rel):
            return f"`{rel}`"
        return f"{label} (`{rel}`)"

    return _LINK.sub(replace, text)
