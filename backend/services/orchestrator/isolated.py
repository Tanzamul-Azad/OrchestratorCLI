"""Opt-in staging for independent edits. Publish one checked file per successful task."""
import hashlib
import os
import re
import shutil
import tempfile
import threading
from pathlib import Path

SOURCE = re.compile(r"(?:[\w-]+/)*[\w-]+\.(?:css|js|jsx|ts|tsx|html|md|py|rs|go|java|cpp|c|vue|svelte)$", re.I)
MAX_SIZE = 1024 * 1024
# Serialize the final check and replacement with saves from the inline editor.
publish_lock = threading.Lock()


def _reserved(name):
    if hasattr(os.path, "isreserved"):
        return os.path.isreserved(name)
    return any(Path(part).is_reserved() for part in Path(name).parts)


def eligible(division):
    names = division.get("owns_files", []) + division.get("reads_files", [])
    return (not division.get("read_only") and not division.get("independent_review")
            and len(division.get("owns_files", [])) == 1 and len(names) <= 20
            and all(SOURCE.fullmatch(name) and not _reserved(name) for name in names))


def independent(left, right):
    def paths(task, key):
        return {s.casefold() for s in task.get(key, [])}
    a, b = paths(left, "owns_files"), paths(right, "owns_files")
    return not (a & (b | paths(right, "reads_files")) or b & paths(left, "reads_files"))


def checked(root, name, *, allow_new=False):
    current = root
    for part in Path(name).parts:
        current = current / part
        if current.is_symlink() or getattr(current, "is_junction", lambda: False)():
            raise ValueError("Linked files cannot be used for parallel edits.")
    if allow_new and not current.exists() and current.parent.is_dir() and current.resolve() == current:
        return current
    if current.resolve() != current or not current.is_file() or current.stat().st_size > MAX_SIZE:
        raise ValueError("Parallel edits require existing regular files up to 1 MiB. Disable isolation to run serially.")
    if current.stat().st_nlink > 1:
        raise ValueError("Hard-linked files cannot be used for parallel edits.")
    return current


class StagedEdit:
    def __init__(self, root, folder, division):
        if not eligible(division):
            raise ValueError("Ineligible parallel assignment.")
        self.root, self.stage = Path(root).resolve(), Path(folder).resolve()
        self.target = division["owns_files"][0]
        names = {self.target, *division.get("reads_files", [])}
        for name in list(names):
            for parent in Path(name).parents:
                for guide in ("AGENTS.md", "AGENTS.override.md", "CLAUDE.md", "GEMINI.md"):
                    if (self.root / parent / guide).exists():
                        names.add((parent / guide).as_posix())
        self.originals = {}
        self.created_digest = None
        for name in sorted(names):
            source = checked(self.root, name, allow_new=name == self.target)
            dest = self.stage / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            if name == self.target and not source.exists():
                # On Windows a file created by a sandbox identity in a private temp
                # directory may be unreadable by the desktop process. Own the empty
                # placeholder here; never create it in the real project.
                self.originals[name] = None
                dest.touch(exist_ok=False)
                continue
            self.originals[name] = source.read_bytes()
            dest.write_bytes(self.originals[name])

    def publish(self):
        with publish_lock:
            return self._publish_checked()

    def _publish_checked(self):
        for name, before in self.originals.items():
            if before is None:
                continue
            if checked(self.root, name).read_bytes() != before:
                raise ValueError("A project file changed during this task. Parallel result was not applied.")
            if name != self.target and checked(self.stage, name).read_bytes() != before:
                raise ValueError("Worker changed a read-only input. Parallel result was not applied.")
        new_file = self.originals[self.target] is None
        target = checked(self.root, self.target, allow_new=new_file)
        if self.stage.is_symlink() or self.stage.resolve() != self.stage:
            raise ValueError("Staging directory was replaced.")
        updated = checked(self.stage, self.target).read_bytes()
        if updated == self.originals[self.target]:
            return False
        if not updated.strip() or b"\x00" in updated:
            raise ValueError("Empty and binary replacements require manual review.")
        updated.decode("utf-8")
        with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as f:
            temp = Path(f.name)
            f.write(updated)
        try:
            if new_file:
                # Same-directory link publishes complete bytes without replacing a racing creator.
                checked(self.root, self.target, allow_new=True)
                os.link(temp, target)
                self.created_digest = hashlib.sha256(updated).hexdigest()
                return True
            shutil.copymode(target, temp)
            if checked(self.root, self.target).read_bytes() != self.originals[self.target]:
                raise ValueError("Parallel result conflicted with a newer edit.")
            os.replace(temp, target)
            return True
        finally:
            temp.unlink(missing_ok=True)
