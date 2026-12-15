"""Per-chat native CLI session persistence for seamless --resume continuity."""

from __future__ import annotations

import logging
import re
from pathlib import Path
from typing import Optional

import aiosqlite

logger = logging.getLogger(__name__)

_SAFE_SESSION_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{3,160}$")


def _norm_ws(workspace_path: Optional[str]) -> str:
    if not workspace_path:
        return ""
    try:
        return str(Path(workspace_path).resolve())
    except OSError:
        return str(workspace_path)


def is_valid_native_session_id(value: Optional[str]) -> bool:
    return bool(value and _SAFE_SESSION_ID.fullmatch(value.strip()))


async def get_native_session(
    db: Optional[aiosqlite.Connection],
    *,
    session_id: Optional[int],
    provider_slug: str,
    profile: str,
    workspace_path: Optional[str],
    mode_kind: str,
) -> Optional[str]:
    if db is None or session_id is None:
        return None
    try:
        async with db.execute(
            """SELECT native_session_id FROM cli_native_sessions
               WHERE session_id = ? AND provider_slug = ? AND profile = ?
                 AND workspace_path = ? AND mode_kind = ?
               LIMIT 1""",
            (int(session_id), provider_slug, profile or "default", _norm_ws(workspace_path), mode_kind),
        ) as cur:
            row = await cur.fetchone()
        if row and is_valid_native_session_id(row[0]):
            return str(row[0]).strip()
    except aiosqlite.Error:
        logger.debug("cli_native_sessions lookup skipped", exc_info=True)
    return None


async def save_native_session(
    db: Optional[aiosqlite.Connection],
    *,
    session_id: Optional[int],
    provider_slug: str,
    profile: str,
    workspace_path: Optional[str],
    mode_kind: str,
    native_session_id: Optional[str],
) -> None:
    if db is None or session_id is None or not is_valid_native_session_id(native_session_id):
        return
    try:
        await db.execute(
            """INSERT INTO cli_native_sessions (
                   session_id, provider_slug, profile, workspace_path, mode_kind, native_session_id, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
               ON CONFLICT(session_id, provider_slug, profile, workspace_path, mode_kind)
               DO UPDATE SET native_session_id = excluded.native_session_id, updated_at = CURRENT_TIMESTAMP""",
            (int(session_id), provider_slug, profile or "default", _norm_ws(workspace_path), mode_kind, native_session_id.strip()),
        )
        await db.commit()
    except aiosqlite.Error:
        logger.debug("cli_native_sessions save skipped", exc_info=True)


async def clear_native_session(
    db: Optional[aiosqlite.Connection],
    *,
    session_id: Optional[int],
    provider_slug: str,
    profile: str,
    workspace_path: Optional[str],
    mode_kind: str,
) -> None:
    if db is None or session_id is None:
        return
    try:
        await db.execute(
            """DELETE FROM cli_native_sessions
               WHERE session_id = ? AND provider_slug = ? AND profile = ?
                 AND workspace_path = ? AND mode_kind = ?""",
            (int(session_id), provider_slug, profile or "default", _norm_ws(workspace_path), mode_kind),
        )
        await db.commit()
    except aiosqlite.Error:
        logger.debug("cli_native_sessions clear skipped", exc_info=True)
