"""The final review gets one fresh run of the project's tests, made by Orchestrator."""

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from backend.services.orchestrator import project_checks
from backend.services.orchestrator.policy import Policy
from backend.services.orchestrator.context import SharedContext
from backend.services.orchestrator.workflow import enqueue_plan, run_next
from backend.tests.test_failover import QueueCase


class DetectAndRunTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)

    def test_detects_pytest_and_ignores_the_npm_placeholder(self):
        self.assertIsNone(project_checks.detect_test_command(str(self.root)))
        (self.root / "package.json").write_text(json.dumps(
            {"scripts": {"test": 'echo "Error: no test specified" && exit 1'}}), encoding="utf-8")
        self.assertIsNone(project_checks.detect_test_command(str(self.root)))
        (self.root / "test_budget.py").write_text("def test_ok():\n    assert True\n", encoding="utf-8")
        command = project_checks.detect_test_command(str(self.root))
        self.assertEqual(command[1:4], ["-m", "pytest", "-q"])

    def test_respects_requests_not_to_run_anything(self):
        self.assertTrue(project_checks.commands_allowed("Add export.py with tests and run all tests"))
        for text in ("Review this, don't run anything", "Do not run the tests", "read-only review", "kichu run koro na"):
            with self.subTest(text=text):
                self.assertFalse(project_checks.commands_allowed(text))

    async def test_reports_the_result_and_leaves_the_folder_clean(self):
        before = sorted(p.name for p in self.root.iterdir())
        passed = await project_checks.run_project_tests(
            str(self.root), [sys.executable, "-c", "print('3 passed in 0.1s')"])
        failed = await project_checks.run_project_tests(
            str(self.root), [sys.executable, "-c", "import sys; print('1 failed'); sys.exit(1)"])
        self.assertTrue(passed["passed"])
        self.assertIn("3 passed", passed["output_tail"])
        self.assertEqual((failed["passed"], failed["exit_code"]), (False, 1))
        self.assertEqual(sorted(p.name for p in self.root.iterdir()), before)


class FinalReviewEvidenceTests(QueueCase):
    async def run_plan(self, request):
        context = SharedContext(session_id=1, workspace_path=str(self.workspace), user_message=request)
        context.task_state["policy"] = Policy()
        await enqueue_plan(self.db, 1, 80, {"divisions": [
            {"short": "codex", "task_id": "build", "task": "Build export.py and its tests", "owns_files": ["export.py"]},
            {"short": "claude", "task_id": "leader-review", "task": "Review the work", "role": "review",
             "read_only": True, "depends_on": ["build"]},
        ]}, context)
        await self.db.commit()
        claude = self.done("claude")
        for item in self.patches(self.done("codex"), claude, self.done("gemini")):
            item.start()
            self.addCleanup(item.stop)
        fake = {"command": "python -m pytest -q", "exit_code": 0, "passed": True, "seconds": 0.4,
                "output_tail": "21 passed in 0.33s"}
        runner = AsyncMock(return_value=fake)
        with patch.object(project_checks, "run_project_tests", runner):
            await run_next(self.db)
            await run_next(self.db)
        return runner, claude.await_args.args[0]

    async def test_reviewer_gets_a_fresh_test_run(self):
        runner, prompt = await self.run_plan("Add export.py with tests. Run all tests at the end.")
        runner.assert_awaited_once()
        self.assertIn("orchestrator_test_run", prompt)
        self.assertIn("21 passed in 0.33s", prompt)
        self.assertIn("do not run it again", prompt)

    async def test_no_run_when_the_user_says_not_to(self):
        runner, prompt = await self.run_plan("Add export.py with tests, but don't run the tests.")
        runner.assert_not_awaited()
        self.assertNotIn("orchestrator_test_run", prompt)


class ChecklistRuleTests(QueueCase):
    async def test_checklist_rule_goes_to_claude_and_codex_but_not_antigravity(self):
        context = SharedContext(session_id=1, workspace_path=str(self.workspace), user_message="Add a and b")
        context.task_state["policy"] = Policy()
        await enqueue_plan(self.db, 1, 82, {"divisions": [
            {"short": "codex", "task_id": "a", "task": "Build a.py", "owns_files": ["a.py"]},
            {"short": "gemini", "task_id": "b", "task": "Build b.py", "owns_files": ["b.py"], "depends_on": ["a"]},
        ]}, context)
        await self.db.commit()
        codex, gemini = self.done("codex"), self.done("gemini")
        for item in self.patches(codex, self.done("claude"), gemini):
            item.start()
            self.addCleanup(item.stop)
        await run_next(self.db)
        await run_next(self.db)
        self.assertIn("write a line PLAN", codex.await_args.args[0])
        self.assertNotIn("write a line PLAN", gemini.await_args.args[0])


class ParallelTestTasksTests(QueueCase):
    async def test_test_tasks_for_new_files_run_in_parallel_copies(self):
        (self.workspace / "budget.py").write_text("def load():\n    return []\n", encoding="utf-8")
        context = SharedContext(session_id=1, workspace_path=str(self.workspace), user_message="Add export and report")
        context.task_state["policy"] = Policy(isolated=True)
        await enqueue_plan(self.db, 1, 81, {"divisions": [
            {"short": "codex", "task_id": "export-impl", "task": "Build export.py", "owns_files": ["export.py"],
             "reads_files": ["budget.py"], "parallel_group": 0},
            {"short": "claude", "task_id": "report-impl", "task": "Build report.py", "owns_files": ["report.py"],
             "reads_files": ["budget.py"], "parallel_group": 0},
            {"short": "claude", "task_id": "export-tests", "task": "Test export.py", "role": "testing",
             "owns_files": ["test_export.py"], "reads_files": ["export.py", "budget.py"],
             "depends_on": ["export-impl", "report-impl"], "parallel_group": 1},
            {"short": "codex", "task_id": "report-tests", "task": "Test report.py", "role": "testing",
             "owns_files": ["test_report.py"], "reads_files": ["report.py", "budget.py"],
             "depends_on": ["export-impl", "report-impl"], "parallel_group": 1},
        ]}, context)
        await self.db.commit()
        async with self.db.execute("SELECT payload FROM task_queue WHERE division_id LIKE 'workflow:81:%' ORDER BY id") as cur:
            isolated = [json.loads(row[0])["division"]["isolated"] for row in await cur.fetchall()]
        self.assertEqual(isolated, [True, True, True, True])

    async def test_a_file_nobody_creates_still_blocks_a_copy(self):
        context = SharedContext(session_id=1, workspace_path=str(self.workspace), user_message="Test")
        context.task_state["policy"] = Policy(isolated=True)
        await enqueue_plan(self.db, 1, 82, {"divisions": [
            {"short": "codex", "task_id": "a", "task": "Test a", "owns_files": ["test_a.py"], "reads_files": ["a.py"]},
            {"short": "claude", "task_id": "b", "task": "Test b", "owns_files": ["test_b.py"], "reads_files": ["b.py"]},
        ]}, context)
        await self.db.commit()
        async with self.db.execute("SELECT payload FROM task_queue WHERE division_id LIKE 'workflow:82:%' ORDER BY id") as cur:
            self.assertEqual([json.loads(r[0])["division"]["isolated"] for r in await cur.fetchall()], [False, False])


if __name__ == "__main__":
    unittest.main()
