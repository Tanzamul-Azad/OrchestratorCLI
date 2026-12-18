"""Team runs spend fewer tokens: lean Claude tool sets, and no full retry for a report with a note."""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import aiosqlite

from backend.database.init_db import init_database
from backend.services.orchestrator.context import SharedContext
from backend.services.orchestrator.messages import TaskDivision
from backend.services.orchestrator.workflow import (
    CHECKLIST_RULE, REPORT_STEPS_RULE, WORKERS, _parse_report, enqueue_plan, run_next, session_runs,
)
from backend.services.providers import cli_llm
from backend.services.providers.base import CompletionResult


class ReportWithNoteTests(unittest.TestCase):
    """A rejected report means a full retry by another worker (255,595 tokens in one beta.16 run)."""

    def test_a_note_after_the_report_is_accepted(self):
        report = '{"status":"done","summary":"Added test_report.py, 7 passed"}'
        for text in (report + "\n\nAll tests pass.", "Finished.\n" + report + "\nDONE 3\nCleaned up the temp folder."):
            with self.subTest(text=text):
                self.assertEqual(_parse_report(text), (True, "Added test_report.py, 7 passed"))

    def test_ambiguous_reports_are_still_refused(self):
        done = '{"status":"done","summary":"ok"}'
        for text in ("example " + done, "ok\n" + done + " other", done + "\n" + done,
                     done + '\nThen {"x": 1}', '{"status":"done","summary":"cut'):
            with self.subTest(text=text), self.assertRaises(ValueError):
                _parse_report(text)


class ClaudeCodingToolsTests(unittest.IsolatedAsyncioTestCase):
    """Each Claude turn re-sends every built-in tool definition, so edit workers get the coding set."""

    async def argv_for(self, **kwargs):
        seen = []

        async def run(argv, *args, **kw):
            seen.append(argv)
            return 0, json.dumps({"type": "result", "subtype": "success", "result": "done",
                                  "usage": {"input_tokens": 1, "output_tokens": 1}}), ""

        provider = cli_llm.CLAUDE_CLI_PROVIDER
        with tempfile.TemporaryDirectory() as root, \
                patch.object(provider, "resolve_binary", return_value="claude"), \
                patch.object(cli_llm, "run_cli", side_effect=run):
            await provider.run_task("Edit a.py", root, early_finish=False, load_mcp=False, **kwargs)
        return seen[0]

    async def test_edit_workers_get_only_file_and_shell_tools(self):
        argv = await self.argv_for(read_only=False, coding_tools=True)
        self.assertEqual(argv[argv.index("--tools") + 1], cli_llm.CLAUDE_CODING_TOOLS)
        self.assertNotIn("--tools", await self.argv_for(read_only=False))
        # Read-only workers keep their own read set.
        argv = await self.argv_for(read_only=True, coding_tools=True, local_tools=True)
        self.assertEqual(argv[argv.index("--tools") + 1], "Read,Glob,Grep")
        self.assertEqual(argv.count("--tools"), 1)


class WorkerBriefTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        (self.root / "budget.py").write_text("print('hi')\n", encoding="utf-8")
        self.db_path = self.root / "tokens.db"
        init_database(self.db_path)
        self.db = await aiosqlite.connect(self.db_path)
        self.db.row_factory = aiosqlite.Row
        await self.db.execute("INSERT INTO sessions(id,user_id,title,status,session_type) VALUES (1,1,'Chat','active','chat')")
        await self.db.commit()

    async def asyncTearDown(self):
        await self.db.close()
        self.temp.cleanup()

    async def run_one(self, slug, task, message_id, report='{"status":"done","summary":"Done"}'):
        ctx = SharedContext(1, str(self.root), task)
        div = TaskDivision(slug, slug, task, task_id="edit", owns_files=["export.py"], effort="medium")
        await enqueue_plan(self.db, 1, message_id, {"divisions": [vars(div)], "model": "local-dispatch"}, ctx)
        await self.db.commit()
        seen = {}

        async def fake_run_task(prompt, workspace, model, effort, **kwargs):
            seen.update(kwargs, prompt=prompt)
            return CompletionResult(report, "model", f"{slug}-cli")

        with patch.object(WORKERS[slug], "run_task", side_effect=fake_run_task):
            await run_next(self.db)
        return seen

    async def test_claude_edit_workers_drop_unneeded_tools(self):
        self.assertTrue((await self.run_one("claude", "Create export.py with a CSV export", 30)).get("coding_tools"))
        seen = await self.run_one("claude", "Fetch https://example.com and save it in export.py", 31)
        self.assertFalse(seen.get("coding_tools"))

    async def test_antigravity_reports_steps_and_gets_no_plan_rule(self):
        report = '{"status":"done","summary":"Done","steps":[{"text":"Write export.py","done":true},{"text":"Run tests","done":false}]}'
        seen = await self.run_one("gemini", "Create export.py with a CSV export", 32, report)
        self.assertIn(REPORT_STEPS_RULE, seen["prompt"])
        self.assertNotIn(CHECKLIST_RULE, seen["prompt"])
        runs = await session_runs(self.db, 1)
        self.assertEqual(runs[-1]["attempts"][-1]["steps"], [
            {"text": "Write export.py", "status": "done"}, {"text": "Run tests", "status": "skipped"},
        ])


if __name__ == "__main__":
    unittest.main()
