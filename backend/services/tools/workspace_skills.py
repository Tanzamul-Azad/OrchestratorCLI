"""Discover and read explicitly selected project skills within the workspace."""

from pathlib import Path

_SKILL_ROOTS = (".agents/skills", ".claude/skills", ".codex/skills", ".gemini/skills", "skills")


def workspace_skills(workspace: str) -> dict[str, Path]:
    root = Path(workspace).resolve()
    result = {}
    for name in _SKILL_ROOTS:
        directory = root / name
        if not directory.is_dir() or not directory.resolve().is_relative_to(root):
            continue
        for path in sorted(directory.glob("*/SKILL.md")):
            try:
                resolved = path.resolve(strict=True)
            except (OSError, RuntimeError):
                continue
            if resolved.is_relative_to(root) and resolved.is_file():
                result[path.relative_to(root).as_posix()] = resolved
            if len(result) >= 100:
                return result
    return result


def read_workspace_skills(workspace: str, selected: list[str]) -> list[tuple[str, str]]:
    allowed = workspace_skills(workspace)
    content = []
    for relative in list(dict.fromkeys(selected))[:5]:
        path = allowed.get(relative)
        if path is None:
            raise ValueError("A selected skill is no longer in this workspace.")
        with path.open(encoding="utf-8", errors="replace") as stream:
            content.append((relative, stream.read(6000)))
    return content
