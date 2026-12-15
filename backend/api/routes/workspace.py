"""
Workspace management API routes.
Handles context files and artifacts management.
"""

from typing import List, Optional, Set
from fastapi import APIRouter, Depends, HTTPException, Request, status, UploadFile, File, Form, Query
from fastapi.responses import FileResponse, Response
from datetime import datetime, timezone
from pydantic import BaseModel, Field
import aiosqlite
import json
import hashlib
import mimetypes
import aiofiles
import logging
import os
import shutil
import tempfile
from pathlib import Path


from backend.utils import utc_now
from backend.services.orchestrator.isolated import publish_lock

from backend.database.models import (
    ContextFile, ContextFileCreate, SessionArtifact,
    SessionArtifactCreate, ArtifactType
)
from backend.api.dependencies import (
    get_db, get_current_user_id, validate_file_type, validate_file_size,
    fetch_active_workspace_path, session_workspace,
)
from backend.config import settings
from backend.utils.paths import normalize_workspace_path


router = APIRouter(prefix="/workspace", tags=["workspace"])
logger = logging.getLogger(__name__)


class ProjectSelection(BaseModel):
    path: str
    name: Optional[str] = None
    file_chat: Optional[int] = None


from backend.services.orchestrator.policy import Policy, load_policy


@router.get("/projects/{project_id}/team")
async def project_team(project_id: int, db=Depends(get_db), user_id: int = Depends(get_current_user_id)):
    await instructions(project_id, db, user_id)
    return await load_policy(db, user_id, project_id)


class TeamSettings(Policy):
    instructions: Optional[str] = Field(default=None, max_length=4000)


@router.put("/projects/{project_id}/team")
async def save_team(project_id: int, body: TeamSettings, db=Depends(get_db), user_id: int = Depends(get_current_user_id)):
    from .onboarding import _set_preference
    from backend.services.orchestrator.workflow import WORKERS
    await instructions(project_id, db, user_id)
    for role, route in body.routes.items():
        if route.model and route.model not in WORKERS[route.agent].default_models:
            raise HTTPException(422, f"Refresh models and choose a listed model for {role}.")
    if body.instructions is not None:
        await _set_preference(db, user_id, f"project.instructions.{project_id}", body.instructions.strip(), "workspace")
    saved = Policy.model_validate(body.model_dump(exclude={"instructions"}))
    await _set_preference(db, user_id, f"project.team.{project_id}", saved.model_dump_json(), "workspace")
    await db.commit()
    return saved


class ProjectInstructions(BaseModel):
    text: str = Field(max_length=4000)


@router.get("/projects/{project_id}/instructions")
async def instructions(project_id: int, db=Depends(get_db), user_id: int = Depends(get_current_user_id)):
    async with db.execute(
        """SELECT p.preference_value FROM workspaces w LEFT JOIN user_preferences p
           ON p.user_id=w.user_id AND p.preference_key='project.instructions.' || w.id
           WHERE w.id=? AND w.user_id=?""", (project_id, user_id),
    ) as cur:
        row = await cur.fetchone()
    if not row:
        raise HTTPException(404, "Project unavailable.")
    return {"text": row[0] or ""}


@router.put("/projects/{project_id}/instructions")
async def save_instructions(project_id: int, body: ProjectInstructions, db=Depends(get_db),
                            user_id: int = Depends(get_current_user_id)):
    from .onboarding import _set_preference
    await instructions(project_id, db, user_id)
    await _set_preference(db, user_id, f"project.instructions.{project_id}", body.text.strip(), "workspace")
    await db.commit()
    return {"text": body.text.strip()}


@router.get("/projects")
async def projects(db=Depends(get_db), user_id: int = Depends(get_current_user_id)):
    async with db.execute(
        "SELECT id, name, path, is_active FROM workspaces WHERE user_id=? ORDER BY is_active DESC, updated_at DESC, id DESC",
        (user_id,),
    ) as cur:
        folders = [dict(row) for row in await cur.fetchall()]
    async with db.execute(
        """SELECT s.id, s.workspace_id, s.title, s.updated_at,
           EXISTS (SELECT 1 FROM task_queue q WHERE q.session_id=s.id AND q.status='running') AS busy
           FROM sessions s WHERE s.user_id=? AND s.status != 'archived'
           ORDER BY julianday(s.updated_at) DESC, s.id DESC""", (user_id,),
    ) as cur:
        chats = [dict(row) for row in await cur.fetchall()]
    return {"projects": folders, "chats": chats}


@router.post("/projects")
async def open_project(selection: ProjectSelection, db=Depends(get_db), user_id: int = Depends(get_current_user_id)):
    from .onboarding import OnboardingWorkspace, _upsert_workspace, _set_preference
    path = normalize_workspace_path(selection.path)
    if not path or not path.strip() or not Path(path).is_dir():
        raise HTTPException(400, "Select an existing local project folder.")
    name = (selection.name or "").strip() or Path(path).name or path
    await db.execute("BEGIN IMMEDIATE")
    try:
        wid = await _upsert_workspace(db, user_id, OnboardingWorkspace(path=path, name=name))
        if selection.file_chat is not None:
            changed = await db.execute(
                "UPDATE sessions SET workspace_id=? WHERE id=? AND user_id=? AND workspace_id IS NULL",
                (wid, selection.file_chat, user_id),
            )
            if changed.rowcount != 1:
                raise HTTPException(409, "Chat is missing or already belongs to a project.")
        await _set_preference(db, user_id, "ui.workspace.path", path, "ui")
        await _set_preference(db, user_id, "ui.workspace.name", name, "ui")
        await db.commit()
    except Exception:
        await db.rollback()
        raise
    return {"id": wid, "name": name, "path": path}

# Files typically authored by the orchestrator inside workspace/shared/.
ORCHESTRATOR_SHARED_NAMES: Set[str] = {
    "divisions.md",
    "task-graph.md",
}


class ContextFileResponse(BaseModel):
    """Response model for context file."""
    id: int
    filename: str
    file_type: Optional[str]
    size_bytes: int
    uploaded_at: datetime
    is_indexed: bool


class ContextFilesResponse(BaseModel):
    """Response model for context files list."""
    files: List[ContextFileResponse]
    total: int


class SharedContextFileResponse(BaseModel):
    """A file on disk under the active workspace's shared/ directory."""
    name: str
    relative_path: str
    size_bytes: int
    modified_at: datetime
    source: str = "user"


class SharedContextFilesResponse(BaseModel):
    workspace_path: Optional[str] = None
    shared_dir: Optional[str] = None
    exists: bool = False
    files: List[SharedContextFileResponse]
    total: int


class ArtifactResponse(BaseModel):
    """Response model for artifact."""
    id: int
    artifact_type: ArtifactType
    name: str
    path: Optional[str]
    mime_type: Optional[str]
    size_bytes: Optional[int]
    created_at: datetime
    session_id: int


class ArtifactsResponse(BaseModel):
    """Response model for artifacts list."""
    artifacts: List[ArtifactResponse]
    total: int


def calculate_file_hash(content: bytes) -> str:
    """Calculate SHA256 hash of file content."""
    return hashlib.sha256(content).hexdigest()


class GitStatus(BaseModel):
    """Snapshot of git state for the user's active workspace."""
    workspace_path: Optional[str] = None
    branch: Optional[str] = None
    head_short: Optional[str] = None
    head_subject: Optional[str] = None
    github_url: Optional[str] = None
    ahead: int = 0
    behind: int = 0
    files_changed: int = 0
    is_repo: bool = False
    is_app_dir: bool = False
    error: Optional[str] = None


class GitCommandRequest(BaseModel):
    """Body for /api/workspace/git/run."""
    command: str
    confirm: Optional[bool] = False


class GitCommandResponse(BaseModel):
    """Stdout/stderr from a sandboxed git command."""
    command: str
    stdout: str
    stderr: str
    exit_code: int
    cwd: str


def _list_shared_dir(shared_dir: Path) -> List[SharedContextFileResponse]:
    """List files under workspace/shared (recursive, skips hidden paths)."""
    if not shared_dir.is_dir():
        return []

    shared_resolved = shared_dir.resolve()
    entries: List[SharedContextFileResponse] = []

    for path in sorted(shared_resolved.rglob("*")):
        if path.is_symlink() or not path.is_file():
            continue
        rel = path.relative_to(shared_resolved)
        rel_posix = rel.as_posix()
        if rel_posix.startswith(".") or "/." in rel_posix:
            continue
        try:
            stat = path.stat()
        except OSError as exc:
            logger.debug("skip shared file %s: %s", path, exc)
            continue
        name = path.name
        entries.append(
            SharedContextFileResponse(
                name=name,
                relative_path=rel_posix,
                size_bytes=int(stat.st_size),
                modified_at=datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc),
                source="orchestrator"
                if name.lower() in ORCHESTRATOR_SHARED_NAMES
                else "user",
            )
        )
    return entries


async def _active_workspace_path(
    db: aiosqlite.Connection, user_id: int
) -> Optional[str]:
    raw = await fetch_active_workspace_path(db, user_id)
    if not raw:
        return None
    try:
        return normalize_workspace_path(raw)
    except Exception:
        return raw


@router.get("/validate-path")
async def validate_path_endpoint(path: str, require_existing: bool = False) -> dict:
    import asyncio as _asyncio
    from pathlib import Path
    try:
        # Expand user (~) and resolve absolute path
        p = Path(normalize_workspace_path(path))
        # It's valid if it exists as a directory, or if it doesn't exist but its parent exists and is a directory
        is_valid = False
        if p.exists():
            is_valid = p.is_dir()
        elif not require_existing:
            is_valid = p.parent.exists() and p.parent.is_dir()
        is_git_repo = False
        branch: Optional[str] = None
        if is_valid and p.is_dir():
            rc, out, _ = await _asyncio.to_thread(_run_git_sync, str(p), ["rev-parse", "--abbrev-ref", "HEAD"], 3.0)
            if rc == 0:
                is_git_repo = True
                branch = out.strip() or None
            elif (p / ".git").exists():
                is_git_repo = True
        return {"valid": is_valid, "path": str(p), "is_git_repo": is_git_repo, "branch": branch}
    except Exception as e:
        return {"valid": False, "error": str(e)}


@router.get("/browse-dirs")
async def browse_local_directories(
    path: Optional[str] = Query(default=None, description="Directory path to inspect (defaults to user home)"),
    _user_id: int = Depends(get_current_user_id),
) -> dict:
    """List local subdirectories for the browser-mode folder picker."""
    import asyncio as _asyncio
    import os as _os
    import string as _string

    def _scan() -> dict:
        target = Path(normalize_workspace_path(path)) if (path and path.strip()) else Path.home()
        if not target.exists() or not target.is_dir():
            target = Path.home()
        dirs: list[dict] = []
        try:
            for entry in target.iterdir():
                name = entry.name
                if name.startswith(".") or name in {"node_modules", "__pycache__", "$RECYCLE.BIN", "System Volume Information"}:
                    continue
                try:
                    if not entry.is_dir() or entry.is_symlink():
                        continue
                except OSError:
                    continue
                dirs.append({
                    "name": name,
                    "path": str(entry),
                    "is_git": (entry / ".git").exists(),
                })
        except OSError:
            pass
        dirs.sort(key=lambda d: (not d["is_git"], d["name"].casefold()))
        parent = str(target.parent) if target.parent != target else None
        roots: list[str] = []
        if _os.name == "nt":
            for letter in _string.ascii_uppercase:
                drive = f"{letter}:\\"
                if Path(drive).exists():
                    roots.append(drive)
        else:
            roots = ["/"]
        quick = []
        for label, cand in [
            ("Home", Path.home()),
            ("Desktop", Path.home() / "Desktop"),
            ("Documents", Path.home() / "Documents"),
            ("Projects", Path.home() / "Projects"),
        ]:
            if cand.is_dir():
                quick.append({"label": label, "path": str(cand)})
        return {
            "current": str(target),
            "parent": parent,
            "is_git": (target / ".git").exists(),
            "dirs": dirs[:200],
            "roots": roots,
            "quick": quick,
        }

    return await _asyncio.to_thread(_scan)


def _github_repo_url(remote: str) -> Optional[str]:
    import re
    remote = remote.strip()
    match = re.fullmatch(
        r"(?:https://github\.com/|git@github\.com:|ssh://git@github\.com/)"
        r"([a-zA-Z0-9][a-zA-Z0-9-]{0,38})/([a-zA-Z0-9_.-]{1,110})/?",
        remote, re.IGNORECASE,
    )
    if match is None:
        return None
    repo = match[2].removesuffix(".git")
    if repo in {"", ".", ".."}:
        return None
    return f"https://github.com/{match[1]}/{repo}"


@router.get("/skills")
async def list_workspace_skills(
    db: aiosqlite.Connection = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
) -> list[dict[str, str]]:
    import asyncio
    from backend.services.tools.workspace_skills import workspace_skills

    workspace = await _active_workspace_path(db, user_id)
    if not workspace:
        return []
    skills = await asyncio.to_thread(workspace_skills, workspace)
    return [{"path": relative, "name": Path(relative).parent.name} for relative in skills]


@router.get("/git", response_model=GitStatus)
async def workspace_git_status(
    db: aiosqlite.Connection = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
) -> GitStatus:
    """Run git status / branch / log in the active workspace and return a snapshot."""
    return await read_workspace_git_status(await _active_workspace_path(db, user_id))


async def read_workspace_git_status(ws: Optional[str]) -> GitStatus:
    import asyncio as _asyncio
    import subprocess

    if not ws or not Path(ws).is_dir():
        return GitStatus(error="No active workspace configured")

    def run(cmd: list[str]) -> tuple[int, str, str]:
        try:
            out = subprocess.run(
                cmd, cwd=ws, capture_output=True, text=True, timeout=8
            )
            return out.returncode, out.stdout, out.stderr
        except FileNotFoundError:
            return 127, "", "git not installed"
        except Exception as e:
            return 1, "", str(e)

    app_root = Path(__file__).resolve().parents[3]
    try:
        is_app_dir = Path(ws).resolve() == app_root
    except OSError:
        is_app_dir = False

    code, _, _ = await _asyncio.to_thread(run, ["git", "rev-parse", "--is-inside-work-tree"])
    if code != 0:
        return GitStatus(workspace_path=ws, is_repo=False, is_app_dir=is_app_dir)

    results = await _asyncio.gather(
        _asyncio.to_thread(run, ["git", "rev-parse", "--abbrev-ref", "HEAD"]),
        _asyncio.to_thread(run, ["git", "rev-parse", "--short", "HEAD"]),
        _asyncio.to_thread(run, ["git", "log", "-1", "--format=%s"]),
        _asyncio.to_thread(run, ["git", "status", "--porcelain", "--", "."]),
        _asyncio.to_thread(run, ["git", "rev-list", "--left-right", "--count", "HEAD...@{upstream}"]),
        _asyncio.to_thread(run, ["git", "remote", "get-url", "origin"]),
    )

    _, branch, _ = results[0]
    _, sh, _ = results[1]
    _, subj, _ = results[2]
    _, porc, _ = results[3]
    code_ab, ab, _ = results[4]

    ahead = behind = 0
    if code_ab == 0 and ab.strip():
        parts = ab.split()
        if len(parts) == 2:
            try:
                ahead, behind = int(parts[0]), int(parts[1])
            except ValueError:
                pass

    return GitStatus(
        workspace_path=ws,
        branch=branch.strip() or None,
        head_short=sh.strip() or None,
        head_subject=subj.strip() or None,
        github_url=_github_repo_url(results[5][1]) if results[5][0] == 0 else None,
        ahead=ahead,
        behind=behind,
        files_changed=len([line for line in porc.splitlines() if line.strip()]),
        is_repo=True,
        is_app_dir=is_app_dir,
    )


_GIT_READ = {
    "status", "log", "branch", "remote", "diff", "show", "rev-parse",
    "config", "fetch", "blame", "shortlog",
}
_GIT_WRITE = {
    "pull", "switch", "add", "stash", "push", "commit", "checkout",
    "merge", "rebase", "reset",
}

# Argument-level escape hatches that turn allowed subcommands into arbitrary
# command execution or file writes (e.g. `fetch --upload-pack=<cmd>`,
# `log --output=<path>`, `push --exec=<cmd>`).
_GIT_ARG_BLOCKLIST = (
    "--upload-pack", "--receive-pack", "--exec", "--output",
    "--output-directory", "--open-files-in-pager", "--ext-diff",
    "--textconv", "--config-env",
)

# `git config` may only read: writes can plant core.fsmonitor/core.editor
# hooks that execute on the next git invocation.
_GIT_CONFIG_READ_FLAGS = {"--get", "--get-all", "--get-regexp", "--list", "-l"}
_GIT_CONFIG_BLOCKED = {"--file", "-f", "--blob", "--edit", "-e", "--global", "--system"}


@router.post("/git/run", response_model=GitCommandResponse)
async def workspace_git_run(
    payload: GitCommandRequest,
    confirm: bool = False,
    db: aiosqlite.Connection = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
) -> GitCommandResponse:
    """Run a constrained `git <command>` in the active workspace."""
    import asyncio as _asyncio
    import shlex
    import subprocess

    cmd_text = payload.command.strip()
    if not cmd_text:
        raise HTTPException(400, "command is required")
    if cmd_text.startswith("git "):
        cmd_text = cmd_text[4:]
    try:
        parts = shlex.split(cmd_text, posix=False)
    except ValueError as e:
        raise HTTPException(400, f"invalid shell tokens: {e}")
    if not parts:
        raise HTTPException(400, "empty command")

    subcmd = parts[0]
    if subcmd not in _GIT_READ and subcmd not in _GIT_WRITE:
        raise HTTPException(
            400,
            f"git subcommand '{subcmd}' is not in the allowed list",
        )

    for arg in parts[1:]:
        low = arg.lower()
        if any(low == blocked or low.startswith(blocked + "=") for blocked in _GIT_ARG_BLOCKLIST):
            raise HTTPException(400, f"git argument '{arg}' is not allowed")

    # Hardening: A blocklist flag must never appear as a bare token whose
    # value follows as a separate shell token (e.g. `git fetch --upload-pack
    # evil`), because then neither the flag nor the value would match the
    # blocklist string match above. Walk the parsed argv and reject any
    # blocklisted long option that does not already carry `=value`.
    for i, arg in enumerate(parts[1:], start=1):
        low = arg.lower()
        for blocked in _GIT_ARG_BLOCKLIST:
            if low == blocked:
                raise HTTPException(
                    400,
                    f"git argument '{arg}' is not allowed (use '{blocked}=...' "
                    f"form only if absolutely required, and even then it is "
                    f"blocked by policy for safety)",
                )

    if subcmd == "config":
        flags = {p for p in parts[1:] if p.startswith("-")}
        if flags & _GIT_CONFIG_BLOCKED or not (flags & _GIT_CONFIG_READ_FLAGS):
            raise HTTPException(
                400,
                "only read-only git config is allowed (--get/--get-all/--get-regexp/--list)",
            )

    # Require confirmation for write operations (safety guard)
    confirm_action = confirm or getattr(payload, "confirm", False)
    if subcmd in _GIT_WRITE and not confirm_action:
        raise HTTPException(
            400,
            f"Confirmation required to run git write command '{subcmd}'",
        )

    ws = await _active_workspace_path(db, user_id)
    if not ws or not Path(ws).is_dir():
        raise HTTPException(404, "no active workspace")

    if subcmd in _GIT_WRITE and await _git_prefix(ws):
        raise HTTPException(409, "Open the repository root for Git commands or use Changes for this folder.")

    def run() -> subprocess.CompletedProcess:
        return subprocess.run(
            ["git", *parts], cwd=ws, capture_output=True, text=True, timeout=20
        )

    try:
        proc = await _asyncio.to_thread(run)
    except FileNotFoundError:
        raise HTTPException(500, "git is not installed on this system")
    except subprocess.TimeoutExpired:
        raise HTTPException(504, "git command timed out")

    return GitCommandResponse(
        command="git " + " ".join(parts),
        stdout=proc.stdout,
        stderr=proc.stderr,
        exit_code=proc.returncode,
        cwd=ws,
    )


def _resolve_workspace_path(ws: str, rel_path: str, *, allow_root: bool = False) -> tuple[Path, Path, str]:
    """Validate and resolve a workspace-relative path without allowing escapes."""
    raw = (rel_path or "").replace("\\", "/")
    if "\x00" in raw:
        raise HTTPException(400, "Invalid path")
    if not raw or raw == ".":
        if not allow_root:
            raise HTTPException(400, "Relative file path is required")
        root = Path(ws).resolve(strict=True)
        return root, root, ""
    if raw.startswith("/") or ":" in raw:
        raise HTTPException(400, "Path must be relative to the workspace")
    parts = [p for p in raw.split("/") if p and p != "."]
    if any(p == ".." or p.lower() == ".git" for p in parts):
        raise HTTPException(400, "Path traversal is not allowed")
    rel_posix = "/".join(parts)
    root = Path(ws).resolve(strict=True)
    candidate = root / rel_posix
    target = candidate.resolve()
    if target != candidate or candidate.is_symlink() or not target.is_relative_to(root):
        raise HTTPException(400, "Choose a file directly inside the workspace, without links.")
    if target == root and not allow_root:
        raise HTTPException(400, "File path required")
    return root, target, rel_posix


def _run_git_sync(ws: str, args: list[str], timeout: float = 12.0) -> tuple[int, str, str]:
    import os
    import subprocess

    try:
        proc = subprocess.run(
            ["git", "--literal-pathspecs", "-c", "core.quotepath=false", *args],
            cwd=ws,
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=timeout,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
        )
        return proc.returncode, proc.stdout, proc.stderr
    except FileNotFoundError:
        return 127, "", "git not installed"
    except subprocess.TimeoutExpired:
        return 124, "", "git command timed out"
    except UnicodeDecodeError:
        return 1, "", "Git output contains unsupported file names or text."


async def _git_prefix(ws: str) -> str:
    import asyncio
    code, prefix, _ = await asyncio.to_thread(_run_git_sync, ws, ["rev-parse", "--show-prefix"])
    if code:
        raise HTTPException(409, "Cannot determine the current Git folder.")
    return prefix.rstrip("\r\n")


class GitStageRequest(BaseModel):
    paths: List[str] = Field(default_factory=list)
    all: bool = False
    unstage: bool = False


class GitRevertRequest(BaseModel):
    path: str
    confirm: bool = False


class GitCommitRequest(BaseModel):
    message: str = Field(min_length=1, max_length=2000)
    stage_all: bool = False


class WorkspaceFileSaveRequest(BaseModel):
    path: str
    content: str = Field(max_length=1_000_000)
    revision: str = Field(pattern=r"^[a-f0-9]{64}$")


def _editor_revision(target: Path, raw: bytes) -> str:
    # Bind a read to this project and path, even if another project has identical bytes.
    return hashlib.sha256(os.fsencode(target) + b"\0" + raw).hexdigest()


@router.get("/git/changes")
async def workspace_git_changes(
    db: aiosqlite.Connection = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
) -> dict:
    """Return structured list of changed, staged, and untracked files with diff stats."""
    import asyncio as _asyncio

    ws = await _active_workspace_path(db, user_id)
    if not ws or not Path(ws).is_dir():
        return {"is_repo": False, "files": [], "error": "No active workspace configured"}

    code, _, _ = await _asyncio.to_thread(_run_git_sync, ws, ["rev-parse", "--is-inside-work-tree"])
    if code != 0:
        return {"is_repo": False, "files": []}

    prefix, status_res, branch_res, num_work, num_staged = await _asyncio.gather(
        _git_prefix(ws),
        _asyncio.to_thread(_run_git_sync, ws, ["status", "--porcelain=v1", "-z", "--no-renames", "-uall", "--", "."]),
        _asyncio.to_thread(_run_git_sync, ws, ["rev-parse", "--abbrev-ref", "HEAD"]),
        _asyncio.to_thread(_run_git_sync, ws, ["diff", "--relative", "--no-renames", "--numstat", "-z", "--", "."]),
        _asyncio.to_thread(_run_git_sync, ws, ["diff", "--relative", "--no-renames", "--cached", "--numstat", "-z", "--", "."]),
    )
    if status_res[0]:
        raise HTTPException(409, "Cannot read changes in this folder.")

    stats: dict[str, list[int]] = {}
    for _, out, _ in (num_work, num_staged):
        for line in out.split("\0"):
            parts = line.split("\t", 2)
            if len(parts) < 3:
                continue
            add_s, del_s, fpath = parts
            entry = stats.setdefault(fpath, [0, 0])
            if add_s.isdigit():
                entry[0] += int(add_s)
            if del_s.isdigit():
                entry[1] += int(del_s)

    files = []
    for line in status_res[1].split("\0"):
        if len(line) < 4 or not line[3:].startswith(prefix):
            continue
        idx_st = line[0]
        wt_st = line[1]
        raw_path = line[3 + len(prefix):]
        old_path = None
        untracked = idx_st == "?" and wt_st == "?"
        staged = idx_st not in (" ", "?")
        unstaged = wt_st not in (" ", "?")
        adds, dels = stats.get(raw_path, [0, 0])
        files.append({
            "path": raw_path,
            "old_path": old_path,
            "index_status": idx_st.strip(),
            "worktree_status": wt_st.strip(),
            "staged": staged,
            "unstaged": unstaged,
            "untracked": untracked,
            "additions": adds,
            "deletions": dels,
        })

    return {
        "is_repo": True,
        "branch": branch_res[1].strip() or "main",
        "files": files,
        "total": len(files),
    }


@router.get("/git/diff")
async def workspace_git_diff(
    path: str = Query(..., description="Workspace-relative file path"),
    staged: bool = False,
    db: aiosqlite.Connection = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
) -> dict:
    """Return unified git diff for a tracked or untracked workspace file."""
    import asyncio as _asyncio

    ws = await _active_workspace_path(db, user_id)
    if not ws or not Path(ws).is_dir():
        raise HTTPException(404, "No active workspace configured")
    _, target, rel_posix = _resolve_workspace_path(ws, path)

    args = ["diff", "--relative", "--no-ext-diff"]
    if staged:
        args.append("--cached")
    args.extend(["--", rel_posix])
    rc, stdout, stderr = await _asyncio.to_thread(_run_git_sync, ws, args)
    if rc != 0:
        raise HTTPException(400, stderr.strip() or "Could not compute diff")

    if stdout.strip():
        truncated = len(stdout) > 250_000
        return {
            "path": rel_posix,
            "staged": staged,
            "untracked": False,
            "binary": "Binary files " in stdout[:400],
            "truncated": truncated,
            "diff": stdout[:250_000],
        }

    # If unstaged diff is empty, check if file is untracked and synthesize unified diff.
    if not staged and target.is_file():
        tr_rc, _, _ = await _asyncio.to_thread(_run_git_sync, ws, ["ls-files", "--error-unmatch", "--", rel_posix])
        if tr_rc != 0:
            raw = await _asyncio.to_thread(lambda: target.read_bytes()[:200_001])
            if b"\x00" in raw:
                return {"path": rel_posix, "staged": False, "untracked": True, "binary": True, "truncated": False, "diff": ""}
            truncated = len(raw) > 200_000
            text = raw[:200_000].decode("utf-8", errors="replace")
            lines = text.splitlines()
            body = "\n".join(f"+{ln}" for ln in lines)
            synthetic = f"--- /dev/null\n+++ b/{rel_posix}\n@@ -0,0 +1,{len(lines)} @@\n{body}\n"
            return {
                "path": rel_posix,
                "staged": False,
                "untracked": True,
                "binary": False,
                "truncated": truncated,
                "diff": synthetic,
            }

    return {"path": rel_posix, "staged": staged, "untracked": False, "binary": False, "truncated": False, "diff": ""}


@router.post("/git/stage")
async def workspace_git_stage(
    body: GitStageRequest,
    db: aiosqlite.Connection = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
) -> dict:
    """Stage or unstage selected files (or all changes) inside the active workspace."""
    import asyncio as _asyncio

    ws = await _active_workspace_path(db, user_id)
    if not ws or not Path(ws).is_dir():
        raise HTTPException(404, "No active workspace configured")

    cleaned: list[str] = []
    for p in body.paths:
        _, _, rel = _resolve_workspace_path(ws, p)
        cleaned.append(rel)

    if body.unstage:
        if not body.all and not cleaned:
            raise HTTPException(400, "Provide paths or set all=true")
        args = ["reset", "--", *(["."] if body.all else cleaned)]
    else:
        if body.all:
            args = ["add", "-A", "--", "."]
        elif cleaned:
            args = ["add", "--", *cleaned]
        else:
            raise HTTPException(400, "Provide paths or set all=true")

    rc, stdout, stderr = await _asyncio.to_thread(_run_git_sync, ws, args)
    if rc != 0:
        raise HTTPException(400, stderr.strip() or stdout.strip() or "Git stage failed")
    return {"ok": True, "staged": not body.unstage}


@router.post("/git/revert")
async def workspace_git_revert(
    body: GitRevertRequest,
    db: aiosqlite.Connection = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
) -> dict:
    """Revert a single modified file back to HEAD or remove a single untracked file."""
    import asyncio as _asyncio

    if not body.confirm:
        raise HTTPException(400, "Confirmation is required to revert changes.")
    ws = await _active_workspace_path(db, user_id)
    if not ws or not Path(ws).is_dir():
        raise HTTPException(404, "No active workspace configured")
    _, target, rel_posix = _resolve_workspace_path(ws, body.path)

    if target.is_dir():
        raise HTTPException(400, "Select a single file.")
    prefix = await _git_prefix(ws)
    in_head, _, _ = await _asyncio.to_thread(_run_git_sync, ws, ["cat-file", "-e", f"HEAD:{prefix}{rel_posix}"])
    if in_head == 0:
        rc, stdout, stderr = await _asyncio.to_thread(_run_git_sync, ws, ["checkout", "HEAD", "--", rel_posix])
        if rc != 0:
            raise HTTPException(400, stderr.strip() or stdout.strip() or "Could not revert file")
        return {"ok": True, "path": rel_posix, "action": "reverted"}

    tracked, _, _ = await _asyncio.to_thread(_run_git_sync, ws, ["ls-files", "--error-unmatch", "--", rel_posix])
    if tracked == 0:
        raise HTTPException(409, "Unstage this new file before discarding it.")

    st_rc, st_out, _ = await _asyncio.to_thread(_run_git_sync, ws, ["status", "--porcelain=v1", "--", rel_posix])
    if st_rc == 0 and any(ln.startswith("?? ") for ln in st_out.splitlines()):
        if target.is_file():
            await _asyncio.to_thread(target.unlink)
            return {"ok": True, "path": rel_posix, "action": "deleted_untracked"}
        raise HTTPException(400, "Only single untracked files can be discarded here.")
    raise HTTPException(404, "File has no revertible changes.")


@router.post("/git/commit")
async def workspace_git_commit(
    body: GitCommitRequest,
    db: aiosqlite.Connection = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
) -> dict:
    """Commit staged (or all) workspace changes with the given commit message."""
    import asyncio as _asyncio

    msg = body.message.strip()
    if not msg:
        raise HTTPException(400, "Commit message cannot be empty.")
    ws = await _active_workspace_path(db, user_id)
    if not ws or not Path(ws).is_dir():
        raise HTTPException(404, "No active workspace configured")

    prefix = await _git_prefix(ws)
    if prefix:
        # A plain commit includes the entire index. Never absorb a sibling's staged work.
        code, staged, _ = await _asyncio.to_thread(
            _run_git_sync, ws, ["diff", "--cached", "--no-relative", "--no-renames", "--name-only", "-z"]
        )
        if code or any(path and not path.startswith(prefix) for path in staged.split("\0")):
            raise HTTPException(409, "Other files are staged outside this folder. Review them at the repository root first.")
    if body.stage_all:
        add_rc, _, add_err = await _asyncio.to_thread(_run_git_sync, ws, ["add", "-A", "--", "."])
        if add_rc != 0:
            raise HTTPException(400, add_err.strip() or "git add failed")

    args = ["commit", "-m", msg]
    if prefix and body.stage_all:
        args.extend(["--only", "--", "."])
    rc, stdout, stderr = await _asyncio.to_thread(_run_git_sync, ws, args, 20.0)
    if rc != 0:
        raise HTTPException(400, (stderr or stdout).strip() or "git commit failed")
    _, rev, _ = await _asyncio.to_thread(_run_git_sync, ws, ["rev-parse", "--short", "HEAD"])
    return {"ok": True, "commit_hash": rev.strip(), "stdout": stdout.strip(), "stderr": stderr.strip()}


_EXPLORER_SKIP = frozenset({
    ".git", "node_modules", "__pycache__", ".venv", "venv", ".next", ".nuxt",
    "dist", "build", "target", ".pytest_cache", ".mypy_cache", ".turbo", ".cache",
})


@router.get("/files/tree")
async def workspace_files_tree(
    path: str = Query(default="", description="Optional relative subfolder"),
    show_hidden: bool = False,
    db: aiosqlite.Connection = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
) -> dict:
    """List one directory level of the active workspace for the inline file explorer."""
    import asyncio as _asyncio

    ws = await _active_workspace_path(db, user_id)
    if not ws or not Path(ws).is_dir():
        raise HTTPException(404, "No active workspace configured")
    root, folder, rel_posix = _resolve_workspace_path(ws, path, allow_root=True)
    if not folder.is_dir():
        raise HTTPException(404, "Folder not found")

    def scan() -> list[dict]:
        items: list[dict] = []
        for entry in folder.iterdir():
            name = entry.name
            if not show_hidden and (name in _EXPLORER_SKIP or (name.startswith(".") and name not in {".env.example", ".gitignore", ".github"})):
                continue
            if entry.is_symlink():
                try:
                    if not entry.resolve().is_relative_to(root):
                        continue
                except OSError:
                    continue
            try:
                is_dir = entry.is_dir()
                size = 0 if is_dir else int(entry.stat().st_size)
            except OSError:
                continue
            rel = entry.relative_to(root).as_posix()
            items.append({"name": name, "path": rel, "is_dir": is_dir, "size_bytes": size})
        items.sort(key=lambda x: (not x["is_dir"], x["name"].casefold()))
        return items[:400]

    entries = await _asyncio.to_thread(scan)
    return {"path": rel_posix, "workspace_name": root.name, "entries": entries}


@router.get("/files/content")
async def workspace_file_read(
    path: str = Query(..., description="Workspace-relative file path"),
    db: aiosqlite.Connection = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
) -> dict:
    """Read a single file from the active workspace for the inline viewer/editor."""
    import asyncio as _asyncio

    ws = await _active_workspace_path(db, user_id)
    if not ws or not Path(ws).is_dir():
        raise HTTPException(404, "No active workspace configured")
    _, target, rel_posix = _resolve_workspace_path(ws, path)
    if not target.is_file():
        raise HTTPException(404, "File not found")

    def read_file_sync() -> dict:
        st = target.stat()
        size = int(st.st_size)
        if size > 512_000:
            return {
                "path": rel_posix,
                "size_bytes": size,
                "binary": False,
                "too_large": True,
                "content": "",
                "modified_at": datetime.fromtimestamp(st.st_mtime, tz=timezone.utc).isoformat(),
            }
        raw = target.read_bytes()
        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError:
            text = None
        if text is None or b"\x00" in raw:
            return {
                "path": rel_posix,
                "size_bytes": size,
                "binary": True,
                "too_large": False,
                "content": "",
                "modified_at": datetime.fromtimestamp(st.st_mtime, tz=timezone.utc).isoformat(),
            }
        return {
            "path": rel_posix,
            "size_bytes": size,
            "binary": False,
            "too_large": False,
            "content": text,
            "revision": _editor_revision(target, raw),
            "modified_at": datetime.fromtimestamp(st.st_mtime, tz=timezone.utc).isoformat(),
        }

    return await _asyncio.to_thread(read_file_sync)


@router.put("/files/content")
async def workspace_file_save(
    body: WorkspaceFileSaveRequest,
    db: aiosqlite.Connection = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
) -> dict:
    """Save edits to an existing file inside the active workspace."""
    import asyncio as _asyncio

    ws = await _active_workspace_path(db, user_id)
    if not ws or not Path(ws).is_dir():
        raise HTTPException(404, "No active workspace configured")
    _, target, rel_posix = _resolve_workspace_path(ws, body.path)
    if target.is_dir():
        raise HTTPException(400, "Cannot overwrite a directory")

    def check_revision() -> bytes:
        if not target.is_file() or target.stat().st_nlink != 1 or target.stat().st_size > 512_000:
            raise HTTPException(409, "File unavailable or replaced. Your draft has been kept.")
        current = target.read_bytes()
        if _editor_revision(target, current) != body.revision:
            raise HTTPException(409, "File changed on disk. Copy your draft or reload the latest version.")
        return current

    def write_sync() -> dict:
        with publish_lock:
            current = check_revision()
            content = body.content
            if b"\r\n" in current and b"\n" not in current.replace(b"\r\n", b""):
                content = content.replace("\r\n", "\n").replace("\n", "\r\n")
            data = content.encode("utf-8")
            if len(data) > 512_000 or b"\x00" in data:
                raise HTTPException(400, "Save text files up to 512 KB in this editor.")
            with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as f:
                temp = Path(f.name)
            try:
                temp.write_bytes(data)
                shutil.copymode(target, temp)
                check_revision()
                os.replace(temp, target)
            finally:
                temp.unlink(missing_ok=True)
        st = target.stat()
        return {
            "ok": True,
            "path": rel_posix,
            "revision": _editor_revision(target, data),
            "size_bytes": int(st.st_size),
            "modified_at": datetime.fromtimestamp(st.st_mtime, tz=timezone.utc).isoformat(),
        }

    return await _asyncio.to_thread(write_sync)


@router.get("/preview/ports")
async def workspace_preview_ports(
    _user_id: int = Depends(get_current_user_id),
    exclude_port: Optional[int] = Query(default=None),
    request: Request = None,  # type: ignore[assignment]
) -> dict:
    """Detect local dev servers listening on common localhost ports, excluding Orchestrator itself."""
    import asyncio as _asyncio
    from urllib.parse import urlparse

    excluded = {settings.api_port}
    if isinstance(exclude_port, int) and 1 <= exclude_port <= 65535:
        excluded.add(exclude_port)
    if request is not None:
        for hdr in ("origin", "referer"):
            raw = request.headers.get(hdr)
            if not raw:
                continue
            try:
                parsed = urlparse(raw)
                if parsed.port:
                    excluded.add(parsed.port)
            except ValueError:
                pass
    # Also exclude Orchestrator's own Vite dev frontend if running on 5173 while caller didn't send Origin.
    if 5173 not in excluded:
        async def _is_self_vite(port: int) -> bool:
            try:
                reader, writer = await _asyncio.wait_for(_asyncio.open_connection("127.0.0.1", port), timeout=0.18)
                writer.write(b"GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
                await writer.drain()
                chunk = await _asyncio.wait_for(reader.read(1600), timeout=0.25)
                writer.close()
                try:
                    await writer.wait_closed()
                except Exception:
                    pass
                text = chunk.decode("utf-8", errors="ignore").lower()
                return "<title>orchestrator" in text or "ai orchestrator" in text
            except Exception:
                return False

        if await _is_self_vite(5173):
            excluded.add(5173)

    candidates = [3000, 3001, 4173, 4200, 4321, 5173, 5174, 5175, 5176, 8000, 8080, 8888]

    async def probe(port: int) -> Optional[int]:
        if port in excluded:
            return None
        try:
            _, writer = await _asyncio.wait_for(_asyncio.open_connection("127.0.0.1", port), timeout=0.18)
            writer.close()
            try:
                await writer.wait_closed()
            except Exception:
                pass
            return port
        except Exception:
            return None

    results = await _asyncio.gather(*(probe(p) for p in candidates))
    ports = [p for p in results if p is not None and p not in excluded]
    return {"ports": [{"port": p, "url": f"http://localhost:{p}"} for p in ports]}


@router.post("/shared", response_model=SharedContextFileResponse, status_code=status.HTTP_201_CREATED)
async def upload_shared_context_file(
    file: UploadFile = File(...),
    db: aiosqlite.Connection = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
) -> SharedContextFileResponse:
    """Upload a file into workspace/shared (no session required)."""
    if not file.filename:
        raise HTTPException(status_code=400, detail="Filename is required")
    if not validate_file_type(file.filename):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"File type not allowed. Allowed types: {', '.join(settings.allowed_file_types)}",
        )
    ws = await fetch_active_workspace_path(db, user_id)
    if not ws:
        raise HTTPException(status_code=404, detail="No active workspace configured")
    shared_dir = Path(ws) / "shared"
    shared_dir.mkdir(parents=True, exist_ok=True)
    safe_name = Path(file.filename).name
    file_ext = Path(safe_name).suffix.lower()
    if file_ext not in settings.allowed_file_types:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"File extension {file_ext} is not allowed.",
        )
    dangerous_exts = {
        ".exe",
        ".bat",
        ".cmd",
        ".com",
        ".pif",
        ".scr",
        ".vbs",
        ".js",
        ".jar",
        ".msi",
        ".dll",
        ".sh",
        ".py",
        ".ps1",
    }
    if file_ext in dangerous_exts:
        safe_name = safe_name + ".txt"
    dest = shared_dir / safe_name
    content = await file.read()
    if not validate_file_size(len(content)):
        raise HTTPException(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            detail=f"File size exceeds maximum allowed size of {settings.max_upload_size} bytes",
        )
    async with aiofiles.open(dest, "wb") as f:
        await f.write(content)
    stat = dest.stat()
    return SharedContextFileResponse(
        name=safe_name,
        relative_path=safe_name,
        size_bytes=stat.st_size,
        modified_at=datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc),
        source="user",
    )


@router.get("/shared", response_model=SharedContextFilesResponse)
async def list_shared_context_files(
    db: aiosqlite.Connection = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
) -> SharedContextFilesResponse:
    """
    List context files from the active workspace's on-disk ``shared/`` folder.
    """
    ws = await _active_workspace_path(db, user_id)
    if not ws:
        return SharedContextFilesResponse(
            workspace_path=None,
            shared_dir=None,
            exists=False,
            files=[],
            total=0,
        )

    shared_dir = Path(ws) / "shared"
    files = _list_shared_dir(shared_dir)
    return SharedContextFilesResponse(
        workspace_path=ws,
        shared_dir=str(shared_dir),
        exists=shared_dir.is_dir(),
        files=files,
        total=len(files),
    )


@router.delete("/shared", status_code=status.HTTP_204_NO_CONTENT)
async def delete_shared_context_file(
    path: str = Query(..., description="Relative path under shared/"),
    db: aiosqlite.Connection = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
):
    """Delete a file from workspace/shared by relative path."""
    ws = await _active_workspace_path(db, user_id)
    if not ws:
        raise HTTPException(status_code=404, detail="No active workspace configured")

    shared_dir = Path(ws) / "shared"
    shared_root = shared_dir.resolve()
    target = (shared_dir / path).resolve()
    if shared_root not in target.parents and target != shared_root:
        raise HTTPException(status_code=400, detail="Invalid shared file path")
    if not target.is_file():
        raise HTTPException(status_code=404, detail="Shared file not found")

    try:
        target.unlink()
    except OSError as exc:
        raise HTTPException(status_code=500, detail=f"Failed to delete file: {exc}") from exc


# ---------------------------------------------------------------------------
# Session-scoped artifact endpoints
# CLIs write their output to workspace/shared/artifacts/<session_id>/
# Other CLIs can read any file in that directory.
# ---------------------------------------------------------------------------

class SessionArtifactFileResponse(BaseModel):
    """A file in the per-session shared artifact directory."""
    name: str
    relative_path: str
    size_bytes: int
    modified_at: datetime
    owner_agent: Optional[str] = None  # populated from divisions.md if parseable


class SessionArtifactDirResponse(BaseModel):
    session_id: int
    artifact_dir: Optional[str] = None
    exists: bool = False
    files: List[SessionArtifactFileResponse] = []
    total: int = 0


def _parse_owner_from_divisions(divisions_text: str) -> dict:
    """
    Parse divisions.md to build a map of {filename: agent_short_id}.
    Used to label which agent owns each artifact file.
    """
    owners: dict = {}
    current_agent = None
    for line in divisions_text.splitlines():
        line = line.strip()
        if line.startswith("## "):
            current_agent = line[3:].strip()
        elif line.startswith("- **Agent ID**:") and current_agent:
            # Extract backtick-quoted agent id
            import re as _re
            m = _re.search(r"`([^`]+)`", line)
            if m:
                current_agent = m.group(1)
        elif line.startswith("- **Owns files**:") and current_agent:
            import re as _re
            for m in _re.finditer(r"`([^`]+)`", line):
                owners[m.group(1)] = current_agent
    return owners


@router.get("/artifacts/session/{session_id}", response_model=SessionArtifactDirResponse)
async def list_session_artifacts(
    session_id: int,
    db: aiosqlite.Connection = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
) -> SessionArtifactDirResponse:
    """
    List all artifact files in the shared artifact directory for a session.
    The directory is: <workspace>/shared/artifacts/<session_id>/
    """
    ws = await session_workspace(db, user_id, session_id)
    if not ws:
        return SessionArtifactDirResponse(session_id=session_id, exists=False, total=0)

    workspace_path = Path(ws).resolve()
    art_dir = (workspace_path / "shared" / "artifacts" / str(session_id)).resolve()

    # Security: ensure art_dir is under workspace
    try:
        art_dir.relative_to(workspace_path)
    except ValueError:
        raise HTTPException(status_code=400, detail="Invalid session artifact path")

    if not art_dir.is_dir():
        return SessionArtifactDirResponse(
            session_id=session_id,
            artifact_dir=str(art_dir),
            exists=False,
            total=0,
        )

    # Try to parse ownership from divisions.md
    div_file = art_dir / "divisions.md"
    owner_map: dict = {}
    if div_file.is_file():
        try:
            owner_map = _parse_owner_from_divisions(div_file.read_text(encoding="utf-8"))
        except Exception:
            pass

    files: List[SessionArtifactFileResponse] = []
    for path in sorted(art_dir.rglob("*")):
        if not path.is_file() or path.is_symlink():
            continue
        rel = path.relative_to(art_dir).as_posix()
        if rel.startswith(".") or "/." in rel:
            continue
        try:
            stat = path.stat()
        except OSError:
            continue
        files.append(SessionArtifactFileResponse(
            name=path.name,
            relative_path=rel,
            size_bytes=int(stat.st_size),
            modified_at=datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc),
            owner_agent=owner_map.get(rel),
        ))

    return SessionArtifactDirResponse(
        session_id=session_id,
        artifact_dir=str(art_dir),
        exists=True,
        files=files,
        total=len(files),
    )


@router.get("/artifacts/session/{session_id}/{file_path:path}")
async def get_session_artifact_file(
    session_id: int,
    file_path: str,
    db: aiosqlite.Connection = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
):
    """
    Serve a specific file from the per-session shared artifact directory.
    Supports text (returned as plain text) and binary (returned as file download).
    """
    ws = await session_workspace(db, user_id, session_id)
    if not ws:
        raise HTTPException(status_code=404, detail="No active workspace configured")

    workspace_path = Path(ws).resolve()
    art_dir = (workspace_path / "shared" / "artifacts" / str(session_id)).resolve()
    target = (art_dir / file_path).resolve()

    # Security: prevent path traversal
    try:
        target.relative_to(workspace_path)
    except ValueError:
        raise HTTPException(status_code=400, detail="Invalid artifact file path")

    if not target.is_file():
        raise HTTPException(status_code=404, detail="Artifact file not found")

    mime, _ = mimetypes.guess_type(str(target))
    return FileResponse(
        path=str(target),
        media_type=mime or "application/octet-stream",
        filename=target.name,
    )


@router.get("/context", response_model=ContextFilesResponse)
async def get_context_files(
    session_id: Optional[int] = None,
    db: aiosqlite.Connection = Depends(get_db),
    user_id: int = Depends(get_current_user_id)
) -> ContextFilesResponse:
    """
    Get all context files for the current user.
    
    Args:
        session_id: Optional filter by session ID
        db: Database connection
        user_id: Current user ID
        
    Returns:
        List of context files
    """
    where_clauses = ["cf.user_id = ?"]
    params = [user_id]
    
    if session_id is not None:
        where_clauses.append("cf.session_id = ?")
        params.append(session_id)
    
    where_clause = " AND ".join(where_clauses)
    
    cursor = await db.execute(
        f"""
        SELECT cf.id, cf.filename, cf.file_type, cf.size_bytes, cf.uploaded_at, cf.is_indexed
        FROM context_files cf
        JOIN sessions s ON cf.session_id = s.id
        WHERE {where_clause} -- s.deleted_at IS NULL can be added here if soft-delete is implemented
        ORDER BY cf.uploaded_at DESC
        """,
        params
    )
    rows = await cursor.fetchall()
    
    files = []
    for row in rows:
        files.append(ContextFileResponse(
            id=row["id"],
            filename=row["filename"],
            file_type=row["file_type"],
            size_bytes=row["size_bytes"],
            uploaded_at=datetime.fromisoformat(row["uploaded_at"]),
            is_indexed=bool(row["is_indexed"])
        ))
    
    return ContextFilesResponse(
        files=files,
        total=len(files)
    )


@router.post("/context", response_model=ContextFileResponse, status_code=status.HTTP_201_CREATED)
async def upload_context_file(
    file: UploadFile = File(...),
    session_id: int = Form(...),
    db: aiosqlite.Connection = Depends(get_db),
    user_id: int = Depends(get_current_user_id)
) -> ContextFileResponse:
    """
    Upload a context file.
    
    Args:
        file: File to upload
        session_id: Session ID to associate with
        db: Database connection
        user_id: Current user ID
        
    Returns:
        Uploaded file information
        
    Raises:
        HTTPException: If file validation fails or session not found
    """
    # Verify session belongs to user
    cursor = await db.execute(
        "SELECT id FROM sessions WHERE id = ? AND user_id = ?",
        (session_id, user_id)
    )
    if await cursor.fetchone() is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Session {session_id} not found"
        )
    
    # Validate filename exists
    if not file.filename:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Filename is required"
        )
    
    # Validate file type
    if not validate_file_type(file.filename):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"File type not allowed. Allowed types: {', '.join(settings.allowed_file_types)}"
        )
    
    # Read file content
    content = await file.read()
    file_size = len(content)
    
    # Validate file size
    if not validate_file_size(file_size):
        raise HTTPException(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            detail=f"File size exceeds maximum allowed size of {settings.max_upload_size} bytes"
        )
    
    # Calculate file hash
    content_hash = calculate_file_hash(content)
    
    # Generate storage path
    now = utc_now()
    file_ext = Path(file.filename).suffix.lower()
    
    # Enforce allowed_file_types at storage step (SC-02)
    if file_ext not in settings.allowed_file_types:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"File extension {file_ext} is not allowed."
        )

    # Never write files with executable or script extensions directly (SC-02)
    dangerous_exts = {".exe", ".bat", ".cmd", ".com", ".pif", ".scr", ".vbs", ".js", ".jar", ".msi", ".dll", ".sh", ".py", ".ps1"}
    if file_ext in dangerous_exts:
        file_ext = file_ext + ".txt"

    stored_filename = f"{content_hash}{file_ext}"
    stored_path = settings.context_files_dir / stored_filename
    
    # Save file to disk
    async with aiofiles.open(stored_path, 'wb') as f:
        await f.write(content)
    
    # Store file metadata in database
    cursor = await db.execute(
        """
        INSERT INTO context_files (
            session_id, user_id, filename, original_path, stored_path,
            file_type, mime_type, size_bytes, content_hash, is_indexed,
            uploaded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            session_id,
            user_id,
            file.filename,
            None,  # original_path
            str(stored_path),
            file_ext,
            file.content_type,
            file_size,
            content_hash,
            0,  # is_indexed
            now.isoformat()
        )
    )
    await db.commit()
    
    file_id = cursor.lastrowid
    if file_id is None:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to create context file"
        )
    
    return ContextFileResponse(
        id=file_id,
        filename=file.filename,
        file_type=file_ext,
        size_bytes=file_size,
        uploaded_at=now,
        is_indexed=False
    )


@router.get("/context/{file_id}/content")
async def get_context_file_content(
    file_id: int,
    db: aiosqlite.Connection = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
):
    """Serve an uploaded context file (e.g., pasted screenshot thumbnail) owned by the user."""
    cursor = await db.execute(
        "SELECT filename, stored_path, mime_type FROM context_files WHERE id = ? AND user_id = ?",
        (file_id, user_id),
    )
    row = await cursor.fetchone()
    if row is None:
        raise HTTPException(status_code=404, detail="Context file not found")
    uploads_root = settings.context_files_dir.resolve()
    target = Path(row["stored_path"]).resolve()
    if not target.is_relative_to(uploads_root) or not target.is_file():
        raise HTTPException(status_code=404, detail="Stored file unavailable")
    mime = row["mime_type"] or mimetypes.guess_type(row["filename"])[0] or "application/octet-stream"
    return FileResponse(path=str(target), media_type=mime, filename=row["filename"])


@router.delete("/context/{file_id}", status_code=status.HTTP_204_NO_CONTENT)
async def remove_context_file(
    file_id: int,
    db: aiosqlite.Connection = Depends(get_db),
    user_id: int = Depends(get_current_user_id)
):
    """
    Remove a context file.
    
    Args:
        file_id: File ID to remove
        db: Database connection
        user_id: Current user ID
        
    Raises:
        HTTPException: If file not found or access denied
    """
    # Get file info with user verification
    cursor = await db.execute(
        "SELECT stored_path FROM context_files WHERE id = ? AND user_id = ?",
        (file_id, user_id)
    )
    row = await cursor.fetchone()
    
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Context file with id {file_id} not found"
        )
    
    # Delete file from disk (with error handling)
    try:
        stored_path = Path(row["stored_path"])
        if stored_path.exists():
            stored_path.unlink()
    except Exception as e:
        # Log error but continue with database deletion
        import logging
        logging.warning(f"Failed to delete file from disk: {e}")
    
    # Delete from database
    await db.execute(
        "DELETE FROM context_files WHERE id = ?",
        (file_id,)
    )
    await db.commit()


@router.get("/artifacts", response_model=ArtifactsResponse)
async def get_artifacts(
    session_id: Optional[int] = None,
    artifact_type: Optional[ArtifactType] = None,
    db: aiosqlite.Connection = Depends(get_db),
    user_id: int = Depends(get_current_user_id)
) -> ArtifactsResponse:
    """
    Get artifacts with optional filtering.
    
    Args:
        session_id: Filter by session ID
        artifact_type: Filter by artifact type
        db: Database connection
        user_id: Current user ID
        
    Returns:
        List of artifacts
    """
    # Build query with user verification through sessions
    where_clauses = []
    params = []
    
    query_base = """
        SELECT a.* FROM session_artifacts a
        JOIN sessions s ON a.session_id = s.id
        WHERE s.user_id = ?
    """
    params.append(user_id)
    
    if session_id is not None:
        where_clauses.append("a.session_id = ?")
        params.append(session_id)
    
    if artifact_type:
        where_clauses.append("a.artifact_type = ?")
        params.append(artifact_type.value)
    
    if where_clauses:
        query_base += " AND " + " AND ".join(where_clauses)
    
    query_base += " ORDER BY a.created_at DESC"
    
    cursor = await db.execute(query_base, params)
    rows = await cursor.fetchall()
    
    artifacts = []
    for row in rows:
        artifacts.append(ArtifactResponse(
            id=row["id"],
            artifact_type=ArtifactType(row["artifact_type"]),
            name=row["name"],
            path=row["path"],
            mime_type=row["mime_type"],
            size_bytes=row["size_bytes"],
            created_at=datetime.fromisoformat(row["created_at"]),
            session_id=row["session_id"]
        ))
    
    return ArtifactsResponse(
        artifacts=artifacts,
        total=len(artifacts)
    )


@router.post("/artifacts", response_model=ArtifactResponse, status_code=status.HTTP_201_CREATED)
async def create_artifact(
    artifact_data: SessionArtifactCreate,
    db: aiosqlite.Connection = Depends(get_db),
    user_id: int = Depends(get_current_user_id)
) -> ArtifactResponse:
    """
    Create a new artifact.
    
    Args:
        artifact_data: Artifact creation data
        db: Database connection
        user_id: Current user ID
        
    Returns:
        Created artifact
        
    Raises:
        HTTPException: If session not found or access denied
    """
    # Verify session belongs to user
    cursor = await db.execute(
        "SELECT id FROM sessions WHERE id = ? AND user_id = ?",
        (artifact_data.session_id, user_id)
    )
    if await cursor.fetchone() is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Session {artifact_data.session_id} not found"
        )
    
    now = utc_now()
    
    cursor = await db.execute(
        """
        INSERT INTO session_artifacts (
            session_id, message_id, artifact_type, name, path,
            content, mime_type, size_bytes, metadata, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            artifact_data.session_id,
            artifact_data.message_id,
            artifact_data.artifact_type.value,
            artifact_data.name,
            artifact_data.path,
            artifact_data.content,
            artifact_data.mime_type,
            artifact_data.size_bytes,
            json.dumps(artifact_data.metadata) if artifact_data.metadata else None,
            now.isoformat()
        )
    )
    await db.commit()
    
    artifact_id = cursor.lastrowid
    if artifact_id is None:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to create artifact"
        )
    
    return ArtifactResponse(
        id=artifact_id,
        artifact_type=artifact_data.artifact_type,
        name=artifact_data.name,
        path=artifact_data.path,
        mime_type=artifact_data.mime_type,
        size_bytes=artifact_data.size_bytes,
        created_at=now,
        session_id=artifact_data.session_id
    )


async def _fetch_artifact_row(
    artifact_id: int,
    db: aiosqlite.Connection,
    user_id: int,
) -> aiosqlite.Row:
    cursor = await db.execute(
        """
        SELECT a.* FROM session_artifacts a
        JOIN sessions s ON a.session_id = s.id
        WHERE a.id = ? AND s.user_id = ?
        """,
        (artifact_id, user_id),
    )
    row = await cursor.fetchone()
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Artifact with id {artifact_id} not found",
        )
    return row


@router.get("/artifacts/{artifact_id}/download")
async def download_artifact(
    artifact_id: int,
    db: aiosqlite.Connection = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
) -> Response:
    """Stream artifact bytes as a file download."""
    row = await _fetch_artifact_row(artifact_id, db, user_id)
    name = row["name"] or f"artifact-{artifact_id}"
    mime_type = row["mime_type"] or mimetypes.guess_type(name)[0] or "application/octet-stream"
    disposition = f'attachment; filename="{name}"'

    if row["path"]:
        file_path = Path(row["path"])
        if not file_path.is_absolute():
            ws = await fetch_active_workspace_path(db, user_id)
            if ws:
                file_path = Path(normalize_workspace_path(ws)) / file_path
        file_path = file_path.resolve()
        ws_root = await _active_workspace_path(db, user_id)
        if file_path.is_file():
            if ws_root:
                try:
                    file_path.relative_to(Path(ws_root).resolve())
                except ValueError:
                    raise HTTPException(
                        status_code=status.HTTP_403_FORBIDDEN,
                        detail="Artifact path is outside the active workspace",
                    )
            return FileResponse(
                path=file_path,
                media_type=mime_type,
                filename=name,
                headers={"Content-Disposition": disposition},
            )

    if row["content"]:
        body = row["content"]
        if isinstance(body, str):
            body = body.encode("utf-8")
        return Response(
            content=body,
            media_type=mime_type,
            headers={"Content-Disposition": disposition},
        )

    raise HTTPException(
        status_code=status.HTTP_404_NOT_FOUND,
        detail="Artifact has no downloadable content",
    )


@router.get("/artifacts/{artifact_id}", response_model=SessionArtifact)
async def get_artifact(
    artifact_id: int,
    db: aiosqlite.Connection = Depends(get_db),
    user_id: int = Depends(get_current_user_id)
) -> SessionArtifact:
    """
    Get artifact details by ID.
    
    Args:
        artifact_id: Artifact ID
        db: Database connection
        user_id: Current user ID
        
    Returns:
        Artifact details
        
    Raises:
        HTTPException: If artifact not found or access denied
    """
    row = await _fetch_artifact_row(artifact_id, db, user_id)

    return SessionArtifact(
        id=row["id"],
        session_id=row["session_id"],
        message_id=row["message_id"],
        artifact_type=ArtifactType(row["artifact_type"]),
        name=row["name"],
        path=row["path"],
        content=row["content"],
        mime_type=row["mime_type"],
        size_bytes=row["size_bytes"],
        metadata=json.loads(row["metadata"]) if row["metadata"] else None,
        created_at=datetime.fromisoformat(row["created_at"])
    )

