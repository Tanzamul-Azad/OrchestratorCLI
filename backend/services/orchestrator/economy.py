"""Bounded fast paths. Only the user's own prompt can select a file to inline."""
import hashlib
import json
import os
import re
from pathlib import Path

from .isolated import checked, _reserved
from .policy import narrow_edit

MAX_BYTES = 4096
TEAM_BYTES = 16384
_FILE = r"(?:[\w-]+/)*[\w-]+\.(?:csv|tsv|txt|md|js|ts|tsx|jsx|py|css|html|go|rs|java|cpp|c)"
_READ = re.compile(rf"(?:please )?read[- ]only\s+({_FILE})(?=[,.!?]?(?:\s|$))", re.I)
_SUMMARY = re.compile(rf"(?:please )?(?:summari[sz]e|explain)\s+({_FILE})[.!?]?", re.I)
_SCOPE = re.compile(
    r"[\n@$]|https?://|\b(?:deploy|security|auth|credential\w*|secret\w*|password\w*|private|"
    r"production|critical|audit|review|independent|verify|parallel|team|agent|plan|compare|"
    r"tool\w*|mcp|skills?|plugins?|connector\w*|browser|shell|terminal|git|execute|"
    r"edit|write|delete|install|modify|change|create|replace|push|upload)\b", re.I)
_SENSITIVE = re.compile(
    r"(?i)pass(?:word|phrase)|api[_ -]?key|access[_ -]?token|secret|credential|private[_ -]?key|"
    r"authorization\s*[:=]|bearer\s+|-----BEGIN |gh[pousr]_|github_pat_|sk-[\w-]{16,}")


def narrow_read(text):
    if len(text) > 500 or _SCOPE.search(text):
        return None
    match = _READ.match(text) or _SUMMARY.fullmatch(text)
    if not match or re.search(r"[\w-]+\.[a-zA-Z]\w*|\b(?:then|run|also)\b", text[match.end():], re.I):
        return None
    return match[1] if not _reserved(match[1]) else None


def snapshot_target(request, task, plan_model, enabled):
    if not enabled or re.search(
            r"\b(?:don't|do not|never|avoid|without|no) (?:send|share|attach|include|inline|read|upload|provide|expose|transmit|forward)",
            request, re.I):
        return None
    # Do not accept a filename inferred by the planner or lifted from a prior turn.
    if plan_model == "direct-mention":
        request = re.sub(r"^\s*(?:@[\w-]+\s+)+", "", request).strip()
    elif plan_model != "local-dispatch":
        return None
    if request != task["task"]:
        return None
    if task.get("read_only"):
        return narrow_read(request)
    edit = narrow_edit(request)
    if (edit and task.get("task_id") == "single-edit" and task.get("owns_files") == [edit[0]]
            and not _reserved(edit[0]) and not _SENSITIVE.search(request)):
        return edit[0]
    return None


def snapshot(workspace, name, *, limit=MAX_BYTES, digest=None):
    """Return the full small text or nothing. Never persist file contents in queue payloads."""
    if not re.fullmatch(_FILE, name, re.I) or _reserved(name) or _SENSITIVE.search(name):
        return None
    try:
        root = Path(workspace).resolve(strict=True)
        path = checked(root, name)
        before = path.stat()
        if before.st_nlink != 1 or not 0 < before.st_size <= limit:
            return None
        with path.open("rb") as f:
            opened = os.fstat(f.fileno())
            if not os.path.samestat(before, opened):
                return None
            raw = f.read(limit + 1)
        after = checked(root, name).stat()
        if (not os.path.samestat(before, after) or before.st_mtime_ns != after.st_mtime_ns
                or len(raw) != before.st_size or b"\0" in raw):
            return None
        if digest is not None and hashlib.sha256(raw).hexdigest() != digest:
            return None
        text = raw.decode("utf-8")
        if _SENSITIVE.search(text):
            return None
        result = json.dumps({"path": name, "text": text}, ensure_ascii=False)
        return result if len(result.encode()) <= limit + 512 else None
    except (ValueError, OSError, RuntimeError):
        return None


def shared_sources(workspace, request, division, parents):
    """Only explicitly named, newly created staged outputs from completed dependencies."""
    if re.search(r"\b(?:don't|do not|never|avoid|without|no) (?:send|share|attach|include|inline|read|upload|provide|expose|transmit|forward)", request, re.I):
        return {}
    leader = division.get("task_id") == "leader-review"
    if not leader and division.get("role") != "testing":
        return {}
    # Reviewing the same source a second time costs another full context window.
    # The leader still has the original checks and can inspect missing evidence.
    tested = {}
    if leader:
        for row in parents:
            if row["status"] == "done" and row["data"]["division"].get("role") == "testing":
                tested.update(row["data"].get("verified_inputs") or {})
    remaining = TEAM_BYTES
    sources = {}
    for parent in parents:
        data = parent["data"]
        files = data["division"].get("owns_files", [])
        digest = data.get("created_digest")
        if not digest or not data["division"].get("isolated") or len(files) != 1 or parent["status"] != "done":
            continue
        name = files[0]
        if tested.get(name) == digest:
            continue
        if not leader and name not in division.get("reads_files", []):
            continue
        if not re.search(r"(?<![\w./\\-])" + re.escape(name) + r"(?![\w/\\-]|\.\w)", request):
            continue
        encoded = snapshot(workspace, name, limit=remaining, digest=digest)
        if encoded and len(encoded.encode()) <= remaining:
            sources[name] = encoded
            remaining -= len(encoded.encode())
    return sources
