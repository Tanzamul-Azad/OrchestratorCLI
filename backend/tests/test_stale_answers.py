"""A resumed Ask session is told which files changed since its last answer."""

import os
import tempfile
import time
import unittest
from pathlib import Path

import aiosqlite

from backend.services.orchestrator.native_sessions import last_ask_reply_time
from backend.services.orchestrator.workspace_digest import changed_since


class ChangedSinceTests(unittest.TestCase):
    def test_lists_files_changed_after_the_last_answer_only(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            old = time.time() - 3600
            for name in ("budget.py", "src/app.py", "node_modules/x/index.js", ".git/HEAD", ".env", "notes.md"):
                path = root / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("x", encoding="utf-8")
                os.utime(path, (old, old))
            since = time.time() - 60
            for name in ("budget.py", "src/app.py", "node_modules/x/index.js", ".git/HEAD", ".env"):
                os.utime(root / name, None)
            self.assertEqual(sorted(changed_since(directory, since)), ["budget.py", "src/app.py"])
            self.assertEqual(changed_since(directory, 0), [])
            self.assertEqual(changed_since(None, since), [])


class ReplyTimeTests(unittest.IsolatedAsyncioTestCase):
    async def test_reads_iso_and_sqlite_timestamps(self):
        async with aiosqlite.connect(":memory:") as db:
            await db.execute("CREATE TABLE messages (id INTEGER PRIMARY KEY, created_at TEXT)")
            await db.executemany("INSERT INTO messages VALUES (?, ?)", [
                (1, "2026-12-17T15:42:51.616936+00:00"), (2, "2026-12-17 15:42:51"), (3, None)])
            first, second = await last_ask_reply_time(db, 1), await last_ask_reply_time(db, 2)
            self.assertAlmostEqual(first, second, delta=1)
            self.assertEqual(await last_ask_reply_time(db, 3), 0.0)
            self.assertEqual(await last_ask_reply_time(db, 0), 0.0)


if __name__ == "__main__":
    unittest.main()
