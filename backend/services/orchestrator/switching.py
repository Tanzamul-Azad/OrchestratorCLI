"""One-use consent for resuming an interrupted request with another CLI login."""
import asyncio
import json
import secrets
import time

from fastapi import HTTPException

from ..providers import accounts
from .capacity import _codex_request, _codex_snapshot

# Chat requests live only as long as their stream. Worker requests live in task_queue.
_pending = {}


async def _eligible(db, user, slug, profile, expected=None):
    key = slug if profile == "default" else f"{slug}:{profile}"
    async with db.execute(
        """SELECT 1 FROM cli_profiles WHERE slug=? AND profile=? AND NOT EXISTS
           (SELECT 1 FROM cli_quota_cooldowns WHERE agent_slug=? AND user_id=? AND retry_at>?)""",
        (slug, profile, key, user, int(time.time())),
    ) as cursor:
        if not await cursor.fetchone():
            return None
    identity = await accounts.verify(slug, profile)
    if not identity or (expected and expected != identity):
        return None
    if slug == "codex":
        try:
            sample = _codex_snapshot(await _codex_request("account/rateLimits/read", profile))
            if sample.band == "limited":
                return None
        except (TimeoutError, OSError, ValueError):
            pass  # A missing estimate does not mean a zero balance.
    return identity


async def offer(db, user, slug, session_id, task, excluded=(), source=None):
    if slug not in accounts.VARIABLES:
        return None
    source = source or accounts.profile_for(slug)
    async with db.execute(
        "SELECT profile,label FROM cli_profiles WHERE slug=? ORDER BY rowid", (slug,)
    ) as cursor:
        profiles = dict(await cursor.fetchall())
    candidates = [p for p in profiles if p != source and p not in excluded]
    if not candidates:
        return None
    origin = await accounts.verify(slug, source)
    if not origin:
        return None
    seen = {origin}
    options = []
    for profile in candidates:
        identity = await _eligible(db, user, slug, profile)
        if identity and identity not in seen:
            seen.add(identity)
            options.append({"profile": profile, "account": identity, "label": profiles[profile]})
            if len(options) == 4:
                break
    if not options:
        return None
    async with db.execute(
        """SELECT s.title, w.name FROM sessions s LEFT JOIN workspaces w ON s.workspace_id=w.id
           WHERE s.id=? AND s.user_id=?""", (session_id, user),
    ) as cursor:
        row = await cursor.fetchone()
    if not row:
        return None
    return {"id": secrets.token_hex(16), "slug": slug, "source": origin, "options": options,
            "session": session_id, "project": row[1] or "Workspace", "title": row[0][:90],
            "task": task[:160], "kind": "worker"}


async def ask_chat(db, user, slug, session_id, activity, deadline, source, quick):
    if not session_id or not activity:
        return None
    ticket = await offer(db, user, slug, session_id, "Answer" if quick else "Plan", source=source)
    if not ticket:
        return None
    ticket["kind"] = "chat"
    future = asyncio.get_running_loop().create_future()
    # Exclude the user's decision time from the model response budget.
    end = deadline.when() if deadline and hasattr(deadline, "when") else None
    start = time.monotonic()
    if end:
        deadline.reschedule(end + 90)
    _pending[ticket["id"]] = (user, ticket, future)
    try:
        activity("Quota reached. Choose another account to resume.")
        return await asyncio.wait_for(future, 90)
    except asyncio.TimeoutError:
        raise RuntimeError("Account approval expired. No alternate account was used.")
    finally:
        _pending.pop(ticket["id"], None)
        if end and not deadline.expired():
            deadline.reschedule(end + time.monotonic() - start)


async def pending(db, user):
    items = [ticket for owner, ticket, future in _pending.values() if owner == user and not future.done()]
    async with db.execute(
        """SELECT json_extract(q.payload,'$.approval') FROM task_queue q
           JOIN sessions s ON s.id=q.session_id WHERE s.user_id=? AND q.status='queued'
           AND q.division_id LIKE 'workflow:%' AND json_extract(q.payload,'$.approval.id') IS NOT NULL""",
        (user,),
    ) as cur:
        items.extend(json.loads(row[0]) for row in await cur.fetchall())
    return items


async def decide(db, user, ticket_id, profile):
    ticket = next((t for t in await pending(db, user) if t["id"] == ticket_id), None)
    if not ticket:
        raise HTTPException(409, "This decision is no longer pending.")
    selected = None
    if profile:
        selected = next((o for o in ticket["options"] if o["profile"] == profile), None)
        if not selected or not await _eligible(db, user, ticket["slug"], profile, selected["account"]):
            raise HTTPException(409, "The account changed or has no available quota. Check Providers.")
    if ticket["kind"] == "chat":
        item = _pending.get(ticket_id)
        if not item or item[2].done():
            raise HTTPException(409, "The chat request has ended.")
        item[2].set_result(selected or False)
        return
    changes = {"approval": None, "wait_reason": None, "approved": selected, "wait_until": None}
    if not selected:
        from backend.utils import utc_now
        changes.update(error="Account switch declined. Work stopped.", finished_at=utc_now().isoformat())
    cursor = await db.execute(
        """UPDATE task_queue SET status=?,payload=json_patch(payload,?) WHERE session_id=?
           AND status='queued' AND json_extract(payload,'$.approval.id')=?""",
        ("queued" if selected else "failed", json.dumps(changes), ticket["session"], ticket_id),
    )
    await db.commit()
    if cursor.rowcount != 1:
        raise HTTPException(409, "The decision was already handled.")

