"""
WebSocket endpoint for real-time PTY terminal streaming.
"""

from __future__ import annotations

import asyncio
from collections import deque
from contextlib import asynccontextmanager
import json
import logging
import re
import time
import threading
from typing import Any, AsyncIterator, Dict, Optional, Set

import aiosqlite
from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from backend.api.dependencies import verify_runtime_owned_by_user, get_current_user_id
from backend.api.origins import allows_browser_origin
from backend.config import settings
from backend.services.pty_service import PtySession, pty_manager
from backend.utils import utc_now

router = APIRouter()
logger = logging.getLogger(__name__)
_DEVICE_ATTRIBUTES_QUERY = re.compile(r"\x1b\[(?:[=>])?0?c")


def _safe_json(payload: Dict[str, Any]) -> str:
    return json.dumps(payload, separators=(",", ":"), ensure_ascii=False)


class _TerminalOutbox:
    """Bound pending data before it crosses from the PTY reader to asyncio."""

    _MAX_CHARS = 1024 * 1024
    _MAX_MESSAGES = 256

    def __init__(self) -> None:
        self._loop = asyncio.get_running_loop()
        self._owner = threading.get_ident()
        self._ready = asyncio.Event()
        self._condition = threading.Condition()
        self._pending: deque[Dict[str, Any]] = deque()
        self._chars = 0
        self._skipped = 0
        self._closed = False

    def put(self, payload: Dict[str, Any]) -> None:
        with self._condition:
            if self._closed:
                return
            if payload["type"] == "output":
                data = payload["data"]
                if len(data) > self._MAX_CHARS:
                    self._skipped += len(data) - self._MAX_CHARS
                    data = data[-self._MAX_CHARS:]
                    payload = {"type": "output", "data": data}

                def fits() -> bool:
                    return (self._chars + len(data) <= self._MAX_CHARS
                            and len(self._pending) < self._MAX_MESSAGES)

                # Absorb brief transport stalls, but never block asyncio or let
                # one stalled viewer indefinitely block the other subscribers.
                if not fits() and threading.get_ident() != self._owner:
                    self._condition.wait_for(lambda: self._closed or fits(), timeout=0.025)
                    if self._closed:
                        return
                if not fits():
                    # Keep control messages. Report the precise output gap.
                    self._skipped += self._chars
                    self._chars = 0
                    self._pending = deque(p for p in self._pending if p["type"] != "output")
                self._chars += len(data)
            if len(self._pending) >= self._MAX_MESSAGES:
                # Control-message flood: force a reconnect instead of silently
                # dropping status or continuing to allocate.
                self._closed = True
                self._condition.notify_all()
                return
            if not self._pending:
                self._loop.call_soon_threadsafe(self._ready.set)
            self._pending.append(payload)

    async def get(self) -> Dict[str, Any]:
        while True:
            with self._condition:
                if self._closed:
                    raise ConnectionError("Terminal client cannot keep up")
                if self._skipped:
                    skipped, self._skipped = self._skipped, 0
                    return {"type": "output", "data": f"\r\n[orch] Skipped {skipped} characters due to a slow connection.\r\n"}
                if self._pending:
                    payload = self._pending.popleft()
                    if payload["type"] == "output":
                        self._chars -= len(payload["data"])
                    self._condition.notify()
                    return payload
                self._ready.clear()
            await self._ready.wait()

    def close(self) -> None:
        with self._condition:
            self._closed = True
            self._condition.notify_all()


@asynccontextmanager
async def _short_db() -> AsyncIterator[aiosqlite.Connection]:
    """Open a short-lived SQLite connection for a single WS operation."""
    async with aiosqlite.connect(str(settings.database_path.resolve()), timeout=10) as conn:
        conn.row_factory = aiosqlite.Row
        await conn.execute("PRAGMA foreign_keys = ON")
        yield conn


async def _update_runtime_db_status(
    runtime_id: int,
    status_value: str,
    exit_code: Optional[int] = None,
) -> None:
    """Persist terminal runtime status transition using a short-lived DB connection."""
    try:
        async with _short_db() as db:
            await db.execute(
                """
                UPDATE cli_runtimes
                SET status = ?,
                    exit_code = COALESCE(?, exit_code),
                    completed_at = COALESCE(completed_at, ?)
                WHERE id = ?
                """,
                (status_value, exit_code, utc_now().isoformat(), runtime_id),
            )
            await db.commit()
    except Exception:
        logger.debug("runtime %s status update to %s skipped", runtime_id, status_value, exc_info=True)


async def _verify_ws_runtime(
    websocket: WebSocket,
    runtime_id: int,
) -> bool:
    """Authenticate WebSocket and verify runtime ownership (HIGH-001)."""
    if not allows_browser_origin(websocket.headers):
        await websocket.close(code=1008)
        return False

    token = websocket.query_params.get("token")
    user_id = await get_current_user_id()
    if not pty_manager.verify_ws_token(runtime_id, token):
        await websocket.accept()
        await websocket.send_text(
            _safe_json({"type": "error", "error": "Invalid, expired, or missing WebSocket token"})
        )
        await websocket.close(code=4403)
        return False
    try:
        async with _short_db() as db:
            await verify_runtime_owned_by_user(runtime_id, user_id, db)
    except Exception:
        await websocket.accept()
        await websocket.send_text(
            _safe_json({"type": "error", "error": "Runtime access denied"})
        )
        await websocket.close(code=4403)
        return False
    return True


@router.websocket("/ws/terminals/{runtime_id}")
async def terminal_socket(
    websocket: WebSocket,
    runtime_id: int,
) -> None:
    """Bi-directional bridge between an xterm.js client and a backend PtySession."""

    if not await _verify_ws_runtime(websocket, runtime_id):
        return

    await websocket.accept()

    session = pty_manager.get(runtime_id)
    if session is None:
        await websocket.send_text(
            _safe_json({"type": "error", "error": f"Runtime {runtime_id} not found"})
        )
        await websocket.close(code=4404)
        return

    loop = asyncio.get_running_loop()
    pty_manager.bind_loop(loop)

    outbox = _TerminalOutbox()
    _enqueue = outbox.put
    bg_tasks: Set[asyncio.Task] = set()
    closed = False

    async def safe_send(payload: Dict[str, Any]) -> None:
        _enqueue(payload)

    def _spawn_bg(coro) -> None:
        if closed:
            coro.close()
            return
        task = loop.create_task(coro)
        bg_tasks.add(task)
        task.add_done_callback(bg_tasks.discard)

    async def _sender_loop(history: str) -> None:
        if history:
            await asyncio.wait_for(websocket.send_text(_safe_json({"type": "output", "data": history})), 15)
        while True:
            payload = await outbox.get()
            await asyncio.wait_for(websocket.send_text(_safe_json(payload)), 15)
            if payload["type"] == "status" and payload.get("state") in ("exited", "killed"):
                return

    # Rolling tail buffer for split-chunk sentinel detection + throttled live quota scan.
    sentinel_tail = ""
    last_quota_scan = 0.0

    async def handle_completion_sentinel(slug: str, exit_code: int) -> None:
        """Persist output snapshot, flip divisions.md status, and push live update to UI."""
        try:
            from backend.api.routes.orchestrator import update_division_status_for_provider
            from backend.services.orchestrator.dispatch import save_agent_output_snapshot
            from backend.services import cli_usage as _cli_usage
            from backend.services import quota_service as _quota_service

            ws_user_id = await get_current_user_id()
            next_status = "done" if exit_code == 0 else "failed"
            snapshot = session.buffer_snapshot()
            async with _short_db() as db:
                workspace = session.cwd
                await update_division_status_for_provider(db, ws_user_id, slug, next_status, workspace=workspace)
                if session.provider_id is not None:
                    parsed = _cli_usage.parse_usage_from_text(snapshot[-8000:])
                    if parsed is not None:
                        await _quota_service.record_cli_usage(
                            db,
                            provider_db_id=session.provider_id,
                            user_id=ws_user_id,
                            parsed=parsed,
                        )

            await save_agent_output_snapshot(workspace, slug, snapshot, exit_code=exit_code)
            await safe_send({
                "type": "division.status",
                "short": slug,
                "status": next_status,
                "exit_code": exit_code,
            })
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.debug("live sentinel handling failed", exc_info=True)

    async def handle_live_quota_scan(text_chunk: str) -> None:
        """Parse live quota/rate-limit signals mid-session so QuotaBar updates immediately."""
        if session.provider_id is None:
            return
        try:
            from backend.services import cli_usage as _cli_usage
            from backend.services import quota_service as _quota_service

            parsed = _cli_usage.parse_usage_from_text(text_chunk)
            if parsed is not None:
                ws_user_id = await get_current_user_id()
                async with _short_db() as db:
                    await _quota_service.record_cli_usage(
                        db,
                        provider_db_id=session.provider_id,
                        user_id=ws_user_id,
                        parsed=parsed,
                    )
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.debug("live quota scan skipped", exc_info=True)

    def on_chunk(chunk: str) -> None:
        nonlocal sentinel_tail, last_quota_scan
        if not chunk or closed:
            return
        try:
            if session.status in ("exited", "killed"):
                _enqueue({"type": "status", "state": session.status,
                                                     "exit_code": session.exit_code})
                return
            _enqueue({"type": "output", "data": chunk})

            # Inspect cleaned rolling tail for __ORCH_DONE__:<slug>:<exit_code>
            from backend.services.orchestrator.dispatch import COMPLETION_SENTINEL_RE, strip_ansi
            clean_chunk = strip_ansi(chunk)
            combined = sentinel_tail + clean_chunk
            consumed = 0
            for m in COMPLETION_SENTINEL_RE.finditer(combined):
                slug = m.group(1).lower()
                try:
                    code = int(m.group(2))
                except ValueError:
                    code = 0
                # Clear tail after consuming sentinel so it fires once.
                consumed = m.end()
                loop.call_soon_threadsafe(_spawn_bg, handle_completion_sentinel(slug, code))

            sentinel_tail = combined[consumed:][-512:]
            now = time.monotonic()
            if now - last_quota_scan > 15.0 and any(
                kw in clean_chunk.lower() for kw in ("limit", "quota", "429", "reset")
            ):
                last_quota_scan = now
                loop.call_soon_threadsafe(_spawn_bg, handle_live_quota_scan(clean_chunk))
        except RuntimeError:
            pass

    async def handle_ask(prompt: str, model: Optional[str]) -> None:
        """Stream LLM answer using DB credentials from Settings (HIGH-018)."""
        try:
            from backend.services.orchestrator.core import get_orchestrator_engine
            from backend.services.providers.base import ChatMessage, CompletionRequest
            from backend.services.providers.registry import get_provider_registry

            user_id = await get_current_user_id()
            engine = get_orchestrator_engine()
            async with _short_db() as db:
                configs = await engine.load_llm_configs(db, user_id)
            registry = get_provider_registry()
            messages = [ChatMessage(role="user", content=prompt)]
            last_err: Optional[str] = None
            for cfg in configs:
                impl = registry.get(cfg.provider_id)
                if not impl or not impl.is_configured(cfg):
                    continue
                try:
                    async for token in impl.stream(
                        cfg,
                        CompletionRequest(
                            messages=messages,
                            model=model or cfg.default_model,
                            stream=True,
                        ),
                    ):
                        if token:
                            await safe_send({"type": "ask.token", "text": token})
                    await safe_send({"type": "ask.done"})
                    return
                except asyncio.CancelledError:
                    raise
                except Exception as e:
                    last_err = str(e)
                    continue
            await safe_send(
                {
                    "type": "ask.error",
                    "error": last_err or "No orchestrator LLM keys configured",
                }
            )
        except asyncio.CancelledError:
            raise
        except Exception as e:
            logger.exception("ask failed")
            await safe_send({"type": "ask.error", "error": str(e)})

    await websocket.send_text(
        _safe_json(
            {
                "type": "hello",
                "runtime_id": runtime_id,
                "status": session.status,
                "pid": session.pid,
                "provider_name": session.provider_name,
            }
        )
    )

    async def _receiver_loop() -> None:
        while True:
            raw = await websocket.receive_text()
            try:
                msg = json.loads(raw)
            except json.JSONDecodeError:
                continue
            if not isinstance(msg, dict):
                continue
            t = msg.get("type")
            if t == "input":
                data = msg.get("data", "")
                if isinstance(data, str) and data:
                    await asyncio.to_thread(session.write, data)
            elif t == "resize":
                try:
                    cols = int(msg.get("cols", session.cols))
                    rows = int(msg.get("rows", session.rows))
                except (TypeError, ValueError, OverflowError):
                    await safe_send({"type": "error", "error": "Invalid resize dimensions"})
                    continue
                await asyncio.to_thread(session.resize, cols, rows)
            elif t == "ask":
                prompt = str(msg.get("prompt", "")).strip()
                model = msg.get("model")
                if prompt:
                    _spawn_bg(handle_ask(prompt, model))
            elif t == "kill":
                pty_manager.remove(runtime_id)
                await _update_runtime_db_status(runtime_id, "killed", -1)
                await safe_send({"type": "status", "state": "killed"})
            elif t == "ping":
                await safe_send({"type": "pong"})
            else:
                await safe_send({"type": "error", "error": f"unknown type: {t}"})
    # History is a separate bounded snapshot, always sent before live data.
    history = _DEVICE_ATTRIBUTES_QUERY.sub("", session.attach(on_chunk))
    if session.status in ("exited", "killed"):
        _enqueue({"type": "status", "state": session.status, "exit_code": session.exit_code})
    sender_task = asyncio.create_task(_sender_loop(history))
    receiver_task = asyncio.create_task(_receiver_loop())
    try:
        done, _ = await asyncio.wait((sender_task, receiver_task), return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            task.result()
        if sender_task in done:
            await websocket.close(code=1000)
    except WebSocketDisconnect:
        pass
    except Exception as e:
        logger.warning("terminal ws closed: %s", e)
        try:
            await asyncio.wait_for(websocket.close(code=1013), 1)
        except Exception:
            pass
    finally:
        closed = True
        session.detach(on_chunk)
        outbox.close()
        tasks = [sender_task, receiver_task, *bg_tasks]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        if session.status in ("exited", "killed"):
            await persist_terminal_exit(session)
            pty_manager.remove(runtime_id)


async def persist_terminal_exit(session: PtySession) -> None:
    """Handle completion once even if several sockets observe the same exit."""
    if session.exit_recorded:
        return
    session.exit_recorded = True
    runtime_id = session.runtime_id
    if session.status == "exited":
        exit_status = "completed" if session.exit_code == 0 else "failed"
        await _update_runtime_db_status(runtime_id, exit_status, session.exit_code)
        if session.provider_id is not None:
            try:
                from backend.api.routes.orchestrator import update_division_status_for_provider

                ws_user_id = await get_current_user_id()
                async with _short_db() as db:
                    cur = await db.execute(
                        "SELECT name FROM providers WHERE id = ?",
                        (session.provider_id,),
                    )
                    row = await cur.fetchone()
                    if row:
                        slug = str(row["name"])
                        await update_division_status_for_provider(
                            db, ws_user_id, slug, "done" if session.exit_code == 0 else "failed",
                            workspace=session.cwd,
                        )
            except Exception:
                logger.debug("division status update skipped", exc_info=True)

            # Q-1: parse usage signal from the terminal buffer and record it.
            try:
                from backend.services import cli_usage as _cli_usage
                from backend.services import quota_service as _quota_service

                snapshot = session.buffer_snapshot()
                parsed = _cli_usage.parse_usage_from_text(snapshot[-8000:])
                if parsed is not None:
                    exit_user_id = await get_current_user_id()
                    async with _short_db() as db:
                        await _quota_service.record_cli_usage(
                            db,
                            provider_db_id=session.provider_id,
                            user_id=exit_user_id,
                            parsed=parsed,
                        )
                    logger.debug(
                        "PTY exit: recorded CLI usage for provider_id=%s pct=%s exhausted=%s",
                        session.provider_id,
                        parsed.get("pct"),
                        parsed.get("exhausted"),
                    )
            except Exception:
                # Never break terminal teardown due to usage recording.
                logger.debug("CLI usage recording skipped on PTY exit", exc_info=True)
    elif session.status == "killed":
        await _update_runtime_db_status(runtime_id, "killed", -1)
