"""Run with python -m backend.tests.benchmark_terminal_recovery.

Uses only a local PTY buffer, asyncio transport simulation and a temporary SQLite DB.
Times are measurements, never thresholds for shared CI hosts.
"""
import asyncio
import json
from pathlib import Path
import tempfile
from time import perf_counter
import tracemalloc

import aiosqlite

from backend.api.routes.runtimes import get_runtime
from backend.api.websockets.terminals import _TerminalOutbox, _safe_json
from backend.database.init_db import init_database
from backend.services.pty_service import PtySession


async def stream_load(directory: Path) -> dict:
    queue = _TerminalOutbox()
    session = PtySession(1, None, "benchmark", str(directory))
    count, size = 8192, 4096
    received, gaps, previous = 0, 0, -1

    def enqueue(chunk):
        queue.put({"type": "output", "data": chunk})

    def produce():
        for i in range(count):
            session._dispatch(f"{i:08d}".ljust(size, "x"))
        queue.put({"type": "status", "state": "exited"})

    session.attach(enqueue)
    tracemalloc.start()
    start = perf_counter()
    producer = asyncio.create_task(asyncio.to_thread(produce))
    while True:
        payload = json.loads(_safe_json(await queue.get()))
        if payload["type"] == "status":
            break
        data = payload["data"]
        if data.startswith("\r\n[orch]"):
            gaps += 1
            continue
        sequence = int(data[:8])
        assert sequence > previous, "Out-of-order or duplicate frame"
        previous = sequence
        received += 1
        await asyncio.sleep(0)
    await producer
    elapsed = perf_counter() - start
    _, peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    session.detach(enqueue)
    try:
        # Simulate another 32 MiB accumulating during a network outage.
        await asyncio.to_thread(produce)
        start = perf_counter()
        replay = session.attach(enqueue)
        replay_ms = (perf_counter() - start) * 1000
        assert len(replay) <= session._HISTORY_CHARS
        assert replay[-size:].startswith(f"{count - 1:08d}")
        assert received == count or gaps, "Silent output loss"
    finally:
        queue.close()
        session.kill()
    return {
        "stream_mib": count * size / (1024 ** 2), "stream_seconds": round(elapsed, 3),
        "frames": count, "lost_frames": count - received, "visible_gaps": gaps,
        "peak_traced_mib": round(peak / (1024 ** 2), 2),
        "offline_replay_chars": len(replay), "reattach_ms": round(replay_ms, 2),
    }


async def database_load(directory: Path) -> dict:
    path = directory / "load.db"
    init_database(str(path))
    writers, batches, batch_size = 8, 20, 100
    baseline = 100000
    insert = "INSERT INTO cli_logs(runtime_id,log_type,content) VALUES(1,'stdout',?)"
    async with aiosqlite.connect(path) as reader:
        reader.row_factory = aiosqlite.Row
        await reader.execute("PRAGMA journal_mode=WAL")
        await reader.execute("INSERT INTO cli_runtimes(id,command,working_directory) VALUES(1,'test','.')")
        await reader.executemany(insert, ((str(i),) for i in range(baseline)))
        await reader.commit()

        async def write(worker):
            async with aiosqlite.connect(path, timeout=10) as db:
                for batch in range(batches):
                    await db.executemany(insert, [(f"{worker}-{batch}-{i}",) for i in range(batch_size)])
                    await db.commit()

        timings = []
        start = perf_counter()
        tasks = [asyncio.create_task(write(i)) for i in range(writers)]
        while not all(t.done() for t in tasks) or len(timings) < 20:
            before = perf_counter()
            result = await get_runtime(1, True, 100, 0, reader, 1)
            timings.append((perf_counter() - before) * 1000)
            ids = [log.id for log in result.logs]
            assert ids == list(range(ids[-1] - 99, ids[-1] + 1))
        await asyncio.gather(*tasks)
        elapsed = perf_counter() - start
        [(total,)] = await reader.execute_fetchall("SELECT count(*) FROM cli_logs")
        assert total == baseline + writers * batches * batch_size
        return {
            "writers": writers, "rows": total, "concurrent_reads": len(timings),
            "read_p95_ms": round(sorted(timings)[int(len(timings) * 0.95)], 2),
            "contention_seconds": round(elapsed, 3),
        }


async def main():
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory)
        print(json.dumps({**await stream_load(path), **await database_load(path)}, indent=2))


if __name__ == "__main__":
    asyncio.run(main())
