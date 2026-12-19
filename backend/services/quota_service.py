"""Track usage and reset windows for the most recent active provider credential."""

from __future__ import annotations

import logging
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Literal

import aiosqlite

from backend.utils import utc_now

logger = logging.getLogger(__name__)

QuotaStatus = Literal["ok", "warn", "exhausted", "unlimited"]

WARN_THRESHOLD_PCT = 0.85      # 85 % of limit → warn
QUOTA_PREEMPT_PCT = 0.90       # 90 % of limit → pre-empt (reroute before exhaustion)


# ---------------------------------------------------------------------------
# Low-level helpers
# ---------------------------------------------------------------------------


def _parse_dt(value: Optional[str]) -> Optional[datetime]:
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(value)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt
    except ValueError:
        return None


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------


async def record_usage(
    db: aiosqlite.Connection,
    provider_db_id: int,
    user_id: int,
    tokens: int = 0,
    requests: int = 1,
) -> None:
    """
    Increment quota_used for the active credential of a given provider+user.
    Also resets the window first if it has elapsed.
    """
    try:
        # Let SQLite serialize the reset and increment as one operation. Multiple
        # workers can legitimately finish on separate connections at once.
        now = utc_now()
        await db.execute(
            """
            UPDATE provider_credentials
            SET quota_used = CASE WHEN julianday(quota_reset_at) <= julianday(:now)
                                  THEN 0 ELSE COALESCE(quota_used, 0) END + :increment,
                quota_reset_at = CASE WHEN julianday(quota_reset_at) <= julianday(:now)
                                      THEN :next_reset ELSE quota_reset_at END
            WHERE id = (
                SELECT id FROM provider_credentials
                WHERE provider_id = :provider AND user_id = :user AND is_active = 1
                ORDER BY id DESC LIMIT 1
            )
            """,
            {"provider": provider_db_id, "user": user_id, "now": now.isoformat(),
             "next_reset": (now + timedelta(days=1)).isoformat(),
             "increment": max(0, requests, tokens // 1000)},
        )
        await db.commit()
    except Exception:
        logger.exception("record_usage failed for provider_db_id=%s", provider_db_id)


async def record_cli_usage(
    db: aiosqlite.Connection,
    provider_db_id: int,
    user_id: int,
    parsed: Dict[str, Any],
) -> None:
    """
    Update quota_used / quota_limit / quota_reset_at from a parsed CLI usage dict
    (output of cli_usage.parse_usage_from_text).

    Q-1: worker-CLI usage signal feed-in.
    Q-4: honours 'quota_window' key if present ('daily'|'weekly'|'monthly'|'hourly').
    Does NOT remove or rename existing functions.
    """
    if not parsed or not (parsed.get("exhausted") or parsed.get("reset_at")
                          or parsed.get("used") is not None or parsed.get("pct") is not None):
        # A mention of quota alone must never renew a previously expired limit.
        return
    try:
        cur = await db.execute(
            """
            SELECT id, quota_used, quota_limit, quota_reset_at
            FROM provider_credentials
            WHERE provider_id = ? AND user_id = ? AND is_active = 1
            ORDER BY id DESC
            LIMIT 1
            """,
            (provider_db_id, user_id),
        )
        row = await cur.fetchone()
        if row is None:
            return  # No credential row — nothing to track.

        cred_id: int = row["id"]
        now = utc_now()

        # Determine the reset window from the parsed dict (Q-4), defaulting to daily.
        window = str(parsed.get("quota_window") or "daily").lower()
        _WINDOW_DELTA = {
            "hourly": timedelta(hours=1),
            "daily":  timedelta(days=1),
            "weekly": timedelta(weeks=1),
            "monthly": timedelta(days=30),
        }
        window_delta = _WINDOW_DELTA.get(window, timedelta(days=1))

        updates: Dict[str, Any] = {}

        # Apply parsed used/limit if present.
        if parsed.get("used") is not None:
            updates["quota_used"] = int(parsed["used"])
        if parsed.get("limit") is not None:
            updates["quota_limit"] = int(parsed["limit"])

        # Derive pct-based quota_used estimate when only pct is available.
        if parsed.get("pct") is not None and parsed.get("used") is None:
            existing_limit = updates.get("quota_limit") or row["quota_limit"]
            if not existing_limit:
                existing_limit = updates["quota_limit"] = 100
            updates["quota_used"] = round(float(parsed["pct"]) * int(existing_limit))

        # Handle exhausted=True: force quota_used to quota_limit.
        if parsed.get("exhausted"):
            limit_val = updates.get("quota_limit") or row["quota_limit"]
            if limit_val:
                updates["quota_used"] = int(limit_val)
            else:
                # No limit known — store a sentinel large enough to exceed QUOTA_PREEMPT_PCT.
                updates["quota_used"] = 9999
                updates["quota_limit"] = 9999

        # Apply reset_at from parsed signal (authoritative when present).
        if parsed.get("reset_at"):
            updates["quota_reset_at"] = parsed["reset_at"]
        elif "quota_reset_at" not in updates:
            # Ensure reset_at is set if it was missing.
            existing_reset = _parse_dt(row["quota_reset_at"])
            if existing_reset is None or now >= existing_reset:
                updates["quota_reset_at"] = (now + window_delta).isoformat()

        if "quota_used" not in updates and (previous := _parse_dt(row["quota_reset_at"])) and now >= previous:
            updates["quota_used"] = 0
        if not updates:
            return

        set_clause = ", ".join(f"{k} = ?" for k in updates)
        values = list(updates.values()) + [cred_id]
        await db.execute(
            f"UPDATE provider_credentials SET {set_clause} WHERE id = ?",
            values,
        )
        await db.commit()
        logger.debug(
            "record_cli_usage: cred_id=%s updates=%s",
            cred_id, {k: updates[k] for k in updates},
        )
    except Exception:
        logger.exception("record_cli_usage failed for provider_db_id=%s", provider_db_id)


def _quota_state(row: aiosqlite.Row, now: datetime) -> Dict[str, Any]:
    used, limit, reset_at = row["quota_used"] or 0, row["quota_limit"], row["quota_reset_at"]
    reset_dt = _parse_dt(reset_at)
    if reset_dt and now >= reset_dt:
        used, reset_at = 0, None
    pct = used / limit if limit else 0.0
    status: QuotaStatus = "unlimited"
    if limit:
        status = "exhausted" if pct >= 1 else "warn" if pct >= WARN_THRESHOLD_PCT else "ok"
    return {"used": used, "limit": limit or None, "pct": round(pct, 4),
            "reset_at": reset_at, "status": status}


async def get_quota_state(
    db: aiosqlite.Connection,
    provider_db_id: int,
    user_id: int,
) -> Dict[str, Any]:
    """
    Return a dict: {used, limit, pct, reset_at, status}
    status ∈ {'ok', 'warn', 'exhausted', 'unlimited'}
    """
    try:
        cur = await db.execute(
            """
            SELECT quota_used, quota_limit, quota_reset_at
            FROM provider_credentials
            WHERE provider_id = ? AND user_id = ? AND is_active = 1
            ORDER BY id DESC
            LIMIT 1
            """,
            (provider_db_id, user_id),
        )
        row = await cur.fetchone()
        if row is None:
            return {"used": 0, "limit": None, "pct": 0.0, "reset_at": None, "status": "unlimited"}

        return _quota_state(row, utc_now())
    except Exception:
        logger.exception("get_quota_state failed for provider_db_id=%s", provider_db_id)
        return {"used": 0, "limit": None, "pct": 0.0, "reset_at": None, "status": "unlimited"}


async def get_quota_states_bulk(
    db: aiosqlite.Connection,
    user_id: int,
) -> Dict[int, Dict[str, Any]]:
    """
    Return quota state keyed by provider_db_id for all credentials of a user.
    More efficient than calling get_quota_state in a loop.
    """
    try:
        cur = await db.execute(
            """
            SELECT provider_id, quota_used, quota_limit, quota_reset_at
            FROM provider_credentials
            WHERE user_id = ? AND is_active = 1
            ORDER BY id ASC
            """,
            (user_id,),
        )
        now = utc_now()
        # Later credentials replace earlier ones, matching the single-provider query.
        return {row["provider_id"]: _quota_state(row, now) for row in await cur.fetchall()}
    except Exception:
        logger.exception("get_quota_states_bulk failed for user_id=%s", user_id)
        return {}
