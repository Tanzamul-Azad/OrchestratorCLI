"""Capacity signals and shared assignment policy for subscription workers."""

import asyncio
import json
import re
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from datetime import datetime

from backend.config import settings
from backend.services import quota_service
from backend.services.providers import accounts
from backend.services.providers.cli_llm import (
    CODEX_CLI_PROVIDER, GEMINI_CLI_PROVIDER, _kill_tree, build_subscription_env, run_cli,
)

from .benchmarks import bench_score, rank_eligible


@dataclass(frozen=True)
class Capacity:
    remaining: float | None = None
    retry_at: int | None = None
    source: str = "unreported"

    @property
    def band(self) -> str:
        if self.retry_at and self.source in {"provider limit", "provider cooldown"}:
            return "limited"
        if self.remaining is None:
            return "unknown"
        if self.remaining <= 0:
            return "limited"
        if self.remaining <= 0.15:
            return "low"
        if self.remaining <= 0.35:
            return "moderate"
        return "available"


def fits(capacity: Capacity, effort: str, priority: str) -> bool:
    if capacity.band == "limited":
        return False
    if capacity.band == "low":
        return effort == "small" and priority != "critical"
    return capacity.band != "moderate" or effort != "large"


def rank_team(slugs: list[str], division: dict, capacities: dict[str, Capacity]) -> list[str]:
    specialty = {
        "requirements": "requirements planning",
        "architecture": "architecture complex reasoning",
        "design": "frontend ui design",
        "implementation": "implementation",
        "testing": "testing quality control",
        "review": "code review reasoning",
    }
    hint = division.get("task", "") + " " + specialty.get(division.get("role"), "")
    task_order = rank_eligible(slugs, hint)
    risk_sensitive = division.get("priority") == "critical" or division.get("effort") == "large"
    bands = {"available": 0, "unknown": 1, "moderate": 2, "low": 3, "limited": 4}

    def score(slug: str) -> tuple:
        band = bands[capacities.get(slug, Capacity()).band]
        return (band, -bench_score(slug), task_order.index(slug)) if risk_sensitive else (
            band == bands["low"], task_order.index(slug), band
        )

    return sorted(task_order, key=score)


def _codex_snapshot(result: dict) -> Capacity:
    rate_limits = (result.get("rateLimitsByLimitId") or {}).get("codex") or result.get("rateLimits") or {}
    now = time.time()
    windows = [
        window for name in ("primary", "secondary")
        if isinstance(window := rate_limits.get(name), dict)
        and type(window.get("usedPercent")) in (int, float)
        and (window.get("resetsAt") is None or (
            type(window["resetsAt"]) in (int, float) and window["resetsAt"] > now
        ))
    ]
    denied = result.get("ordinaryUsageAllowed") is False or rate_limits.get("spendControlReached") is True
    if not windows:
        return Capacity(0, source="Codex account") if denied else Capacity()
    used = max(window["usedPercent"] for window in windows)
    exhausted = [window.get("resetsAt") for window in windows if window["usedPercent"] >= 65]
    retry = max((int(value) for value in exhausted if value is not None), default=None)
    return Capacity(0 if denied else max(0, min(1, 1 - used / 100)), retry, "Codex account")


async def _read_codex_capacity() -> Capacity:
    return _codex_snapshot(await _codex_request("account/rateLimits/read"))


async def _codex_request(method: str, profile=None) -> dict:
    exe = CODEX_CLI_PROVIDER.resolve_binary()
    if not exe:
        return {}
    frames = (
        {"id": 1, "method": "initialize", "params": {"clientInfo": {
            "name": "orchestrator_cli", "version": "1.0",
        }}},
        {"method": "initialized"},
        {"id": 2, "method": method, "params": {"refreshToken": False} if method == "account/read" else {}},
    )
    probe_dir = settings.temp_dir / "codex-probe"
    probe_dir.mkdir(parents=True, exist_ok=True)
    proc = subprocess.Popen(
        [exe, "app-server", "--listen", "stdio://"], stdin=subprocess.PIPE,
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, cwd=str(probe_dir),
        env=build_subscription_env("codex", profile),
        start_new_session=sys.platform != "win32",
        creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0,
    )

    def request() -> dict:
        try:
            proc.stdin.write(("\n".join(map(json.dumps, frames)) + "\n").encode("utf-8"))
            proc.stdin.flush()
            for line in proc.stdout:
                try:
                    event = json.loads(line)
                except ValueError:
                    continue
                if isinstance(event, dict) and event.get("id") == 2:
                    return event["result"] if isinstance(event.get("result"), dict) else {}
            return {}
        finally:
            try:
                proc.stdin.close()
            except OSError:
                pass
            try:
                proc.stdout.close()
            except OSError:
                pass

    def _cleanup() -> None:
        if proc.poll() is None:
            _kill_tree(proc)
        try:
            proc.wait(3)
        except subprocess.TimeoutExpired:
            pass

    try:
        raw = await asyncio.wait_for(asyncio.to_thread(request), 7)
        return raw
    finally:
        await asyncio.to_thread(_cleanup)


def _antigravity_snapshot(report: str) -> Capacity:
    now = int(time.time())
    windows = []
    for line in report.splitlines():
        parts = [part.strip() for part in line.split("\t")]
        if len(parts) != 4 or parts[0].lower() != "gemini models" or "limit remaining" not in parts[1].lower():
            continue
        if not re.fullmatch(r"[0-9]{1,3}(?:\.[0-9]+)?%", parts[2]):
            continue
        try:
            reset_at = int(datetime.fromisoformat(parts[3].replace("Z", "+00:00")).timestamp())
        except (ValueError, OverflowError, OSError):
            continue
        if reset_at > now:
            windows.append((max(0, min(1, float(parts[2][:-1]) / 100)), reset_at))
    if not windows:
        return Capacity()
    return Capacity(
        min(remaining for remaining, _ in windows),
        max((reset for remaining, reset in windows if remaining <= 0.35), default=None),
        "Antigravity CLI",
    )


async def _read_antigravity_capacity() -> Capacity:
    exe = GEMINI_CLI_PROVIDER.resolve_binary()
    if not exe:
        return Capacity()
    with tempfile.TemporaryDirectory() as cwd:
        rc, output, _ = await run_cli(
            [exe, "usage", "--json"], "agy", cwd=cwd, timeout=14,
        )
    if rc != 0:
        return Capacity()
    result = json.loads(output)
    if result.get("status") != "SUCCESS" or "command" not in result:
        return Capacity()
    return _antigravity_snapshot(result.get("response", ""))


_TELEMETRY = {"codex": _read_codex_capacity, "gemini": _read_antigravity_capacity}
_samples: dict[str, tuple[float, Capacity]] = {}
_locks: dict[str, asyncio.Lock] = {}


def observe_worker_capacity(slug: str, raw: dict | None) -> None:
    if slug != "claude" or (raw or {}).get("profile", "default") != accounts.active.get(slug, "default"):
        return
    windows = [
        event for event in (raw or {}).get("capacity_events", [])
        if isinstance(event, dict) and type(event.get("utilization")) in (int, float) and 0 <= event["utilization"] <= 1
    ]
    if not windows:
        return
    used = max(windows, key=lambda event: event["utilization"])
    reset = used.get("resetsAt")
    retry = reset if used["utilization"] >= 0.65 and type(reset) is int else None
    _samples[slug] = (time.monotonic(), Capacity(1 - used["utilization"], retry, "Claude CLI"))


async def refresh_capacity(slugs: set[str]) -> None:
    async def refresh(slug: str) -> None:
        lock = _locks.setdefault(slug, asyncio.Lock())
        async with lock:
            cached_at, _ = _samples.get(slug, (0, Capacity()))
            if cached_at and time.monotonic() - cached_at < 75:
                return
            # This cache describes the selected login only. A one-off approval
            # can pass its override to background tasks via context variables.
            profile = accounts.active.get(slug, "default")
            try:
                with accounts.for_request(slug, None, profile=profile):
                    sample = await _TELEMETRY[slug]()
            except (OSError, ValueError, TypeError, asyncio.TimeoutError, subprocess.TimeoutExpired):
                sample = Capacity()
            if profile == accounts.active.get(slug, "default"):
                _samples[slug] = (time.monotonic(), sample)

    await asyncio.gather(*(refresh(slug) for slug in slugs & _TELEMETRY.keys()))


_refresh_tasks: dict[str, asyncio.Task] = {}


def schedule_capacity_refresh(slugs: set[str]) -> None:
    """Refresh provider telemetry without holding up chat or settings."""
    for slug in slugs & _TELEMETRY.keys():
        sampled_at, _ = _samples.get(slug, (0, Capacity()))
        if sampled_at and time.monotonic() - sampled_at < 75:
            continue
        pending = _refresh_tasks.get(slug)
        if pending is None or pending.done():
            _refresh_tasks[slug] = asyncio.create_task(refresh_capacity({slug}))


def invalidate_capacity(slug):
    pending = _refresh_tasks.pop(slug, None)
    if pending and not pending.done():
        pending.cancel()
    _samples.pop(slug, None)
    schedule_capacity_refresh({slug})


def _quota_key(slug, profile=None):
    profile = profile or accounts.profile_for(slug)
    return slug if profile == "default" else f"{slug}:{profile}"


async def worker_capacities(db, user_id: int) -> dict[str, Capacity]:
    known = await quota_service.get_quota_states_bulk(db, user_id)
    now = int(time.time())
    async with db.execute(
        """SELECT p.id, p.name, c.retry_at, c.reset_known FROM providers p
           LEFT JOIN cli_profiles prof ON prof.slug=p.name AND prof.active=1
           LEFT JOIN cli_quota_cooldowns c ON c.agent_slug =
                CASE WHEN prof.profile IS NULL OR prof.profile='default' THEN p.name ELSE p.name || ':' || prof.profile END
                AND c.user_id = ?
               AND c.retry_at > ?
           WHERE p.is_enabled = 1 AND p.name IN ('claude', 'codex', 'gemini')""",
        (user_id, now),
    ) as cursor:
        rows = await cursor.fetchall()
    result = {}
    for row in rows:
        slug = row["name"]
        timestamp, measured = _samples.get(slug, (0, Capacity()))
        if time.monotonic() - timestamp > 180 or (measured.retry_at and measured.retry_at <= now):
            measured = Capacity()
        cap = known.get(row["id"], {})
        if cap.get("limit") is not None and cap["limit"] > 0:
            try:
                reset = int(datetime.fromisoformat(cap["reset_at"]).timestamp()) if cap.get("reset_at") else None
            except (ValueError, OverflowError, OSError):
                reset = None
            remaining = max(0, 1 - float(cap.get("pct") or 0))
            configured = Capacity(remaining, reset if remaining <= 0.35 and (reset or 0) > now else None, "Configured cap")
            if measured.remaining is None or configured.remaining < measured.remaining:
                measured = configured
        if row["retry_at"]:
            retry_at = max(row["retry_at"], measured.retry_at or 0)
            measured = Capacity(0, retry_at, "provider limit" if row["reset_known"] else "provider cooldown")
        result[slug] = measured
    return result


async def record_limit(db, user_id: int, slug: str, reset_at: int | None, profile=None) -> int:
    now = int(time.time())
    last_sample = _samples.get(slug, (0, Capacity()))[1]
    measured_reset = last_sample.retry_at if last_sample.band == "limited" and profile in (None, accounts.active.get(slug, "default")) else None
    known = max(reset_at or 0, measured_reset or 0)
    retry_at = known if known > now else now + 600
    await db.execute(
        """INSERT INTO cli_quota_cooldowns (user_id, agent_slug, retry_at, reset_known)
           VALUES (?, ?, ?, ?)
           ON CONFLICT (user_id, agent_slug) DO UPDATE SET
               retry_at = excluded.retry_at, reset_known = excluded.reset_known
           WHERE excluded.retry_at > cli_quota_cooldowns.retry_at
              OR (cli_quota_cooldowns.reset_known = 0 AND excluded.reset_known = 1)""",
        (user_id, _quota_key(slug, profile), retry_at, int(known > now)),
    )
    return retry_at


async def clear_limit(db, user_id: int, slug: str, profile=None) -> None:
    """Clear an active cooldown row once a call on this CLI profile succeeds."""
    if db is None or not user_id:
        return
    try:
        await db.execute(
            "DELETE FROM cli_quota_cooldowns WHERE user_id = ? AND agent_slug = ?",
            (user_id, _quota_key(slug, profile)),
        )
        # Even a DELETE matching zero rows starts a SQLite write transaction.
        await db.commit()
    except Exception:
        pass
