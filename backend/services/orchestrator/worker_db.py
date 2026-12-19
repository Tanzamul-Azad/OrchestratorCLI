"""Each parallel worker owns its SQLite transaction and connection lifetime."""

from contextlib import asynccontextmanager

import aiosqlite


@asynccontextmanager
async def worker_connection(db):
    # Follow the request/queue database, including temporary test DBs.
    # In-memory SQLite databases cannot be reopened by filename.
    async with db.execute("PRAGMA database_list") as cursor:
        path = next(row[2] for row in await cursor.fetchall() if row[1] == "main")
    if not path:
        yield db
        return
    async with aiosqlite.connect(path, timeout=15) as worker:
        worker.row_factory = aiosqlite.Row
        await worker.execute("PRAGMA foreign_keys = ON")
        yield worker
