"""When a provider's quota runs out: who takes over, and when the user decides."""

import json
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

import aiosqlite

from backend.database.init_db import init_database
from backend.services.orchestrator import failover
from backend.services.orchestrator.capacity import Capacity
from backend.services.orchestrator.context import SharedContext
from backend.services.orchestrator.policy import Policy
from backend.services.orchestrator.workflow import WORKERS, enqueue_plan, run_next, session_runs
from backend.services.providers.base import CompletionResult
from backend.services.providers.cli_llm import ProviderLimitError


class TakeoverMapTests(unittest.TestCase):
    def test_custom_order_comes_first_and_missing_agents_follow(self):
        self.assertEqual(failover.order_for(None, "claude"), ["codex", "gemini"])
        self.assertEqual(failover.order_for({"order": {"claude": ["gemini"]}}, "claude"), ["gemini", "codex"])
        self.assertEqual(failover.order_for({"order": {"codex": ["codex", "bogus", "claude"]}}, "codex"), ["claude", "gemini"])

    def test_policy_settings_travel_with_jobs(self):
        policy = Policy(handoff={"gemini": ["codex"]}, handoff_ask_above=0)
        settings = failover.settings_from(policy)
        self.assertEqual(settings["order"]["gemini"], ["codex", "claude"])
        self.assertEqual(settings["ask_above"], 0)
        self.assertEqual(failover.settings_from(None)["ask_above"], failover.DEFAULT_ASK_ABOVE)

    def test_cheap_takeover_runs_and_costly_takeover_asks(self):
        cheap = {"partial": "checkpoint", "workspace_status": " M a.py"}
        costly = {"partial": "x" * 70000, "workspace_status": "\n".join(f" M f{i}.py" for i in range(12))}
        self.assertIsNone(failover.decide(None, "claude", cheap, None, ["codex"]))
        hold = failover.decide(None, "claude", costly, int(time.time()) + 600, ["codex", "gemini"])
        self.assertEqual((hold["from"], hold["to"], hold["options"]), ("claude", "codex", ["codex", "gemini"]))
        self.assertEqual(hold["changed_files"], 12)
        self.assertGreater(hold["tokens"], 30000)
        self.assertIsNotNone(hold["reset_at"])
        self.assertIsNotNone(failover.decide({"ask_above": 0}, "claude", cheap, None, ["codex"]))
        self.assertIsNone(failover.decide({"ask_above": -1}, "claude", costly, None, ["codex"]))
        self.assertIsNone(failover.decide(None, "claude", costly, None, []))


class QueueCase(unittest.IsolatedAsyncioTestCase):
    """A fresh task queue with all three CLIs enabled."""

    async def asyncSetUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.workspace = Path(directory.name)
        path = self.workspace / "queue.db"
        init_database(str(path))
        self.db = await aiosqlite.connect(path)
        self.addAsyncCleanup(self.db.close)
        self.db.row_factory = aiosqlite.Row
        await self.db.execute("INSERT INTO sessions (id, user_id, title) VALUES (1, 1, 'Handoff test')")
        await self.db.execute("UPDATE providers SET is_enabled = 1 WHERE name IN ('codex', 'gemini', 'claude')")
        await self.db.commit()

    async def enqueue(self, policy=None):
        context = SharedContext(session_id=1, workspace_path=str(self.workspace))
        context.task_state["policy"] = policy or Policy()
        await enqueue_plan(self.db, 1, 70, {"divisions": [
            {"short": "codex", "task_id": "build", "task": "Build the feature"},
            {"short": "gemini", "task_id": "test", "task": "Test the feature", "depends_on": ["build"]},
        ]}, context)
        await self.db.commit()

    def patches(self, codex, claude, gemini, status=" M a.py"):
        caps = {"codex": Capacity(0.9), "claude": Capacity(0.9), "gemini": Capacity(0.9)}
        return (
            patch.object(WORKERS["codex"], "run_task", codex),
            patch.object(WORKERS["claude"], "run_task", claude),
            patch.object(WORKERS["gemini"], "run_task", gemini),
            patch("backend.services.orchestrator.workflow._verified_worker", return_value=True),
            patch("backend.services.orchestrator.workflow._workspace_checkpoint", return_value=status),
            patch("backend.services.orchestrator.workflow.worker_capacities", return_value=caps),
            patch("backend.services.orchestrator.workflow.record_limit", new=AsyncMock(return_value=int(time.time()) + 900)),
            patch("backend.services.orchestrator.workflow.switching.offer", new=AsyncMock(return_value=None)),
        )

    @staticmethod
    def done(name):
        return AsyncMock(return_value=CompletionResult('{"status":"done","summary":"ok"}', name, name + "-cli"))



class HandoffWorkflowTests(QueueCase):
    async def test_costly_takeover_pauses_until_the_user_chooses(self):
        from backend.api.routes.orchestrator import HandoffDecision, handoff_decision, task_activity

        await self.enqueue()
        codex = AsyncMock(side_effect=ProviderLimitError("quota", partial="p" * 120000))
        claude, gemini = self.done("claude"), self.done("gemini")
        many = "\n".join(f" M src/f{i}.py" for i in range(10))
        patches = self.patches(codex, claude, gemini, many)
        for item in patches:
            item.start()
        self.addCleanup(lambda: [item.stop() for item in patches])

        await run_next(self.db)
        build, test = await session_runs(self.db, 1)
        self.assertEqual((build["status"], test["status"]), ("waiting", "queued"))
        row = await (await self.db.execute("SELECT id, payload FROM task_queue WHERE division_id='workflow:70:0'")).fetchone()
        hold = json.loads(row["payload"])["handoff_hold"]
        self.assertEqual((hold["from"], hold["to"]), ("codex", "claude"))
        self.assertEqual(hold["changed_files"], 10)

        # Paused: nothing runs, and the dependent test task is not failed.
        self.assertFalse(await run_next(self.db))
        claude.assert_not_awaited()
        self.assertEqual((await session_runs(self.db, 1))[1]["status"], "queued")
        activity = await task_activity(self.db, 1)
        self.assertEqual(activity["jobs"][0]["handoff"]["to"], "claude")

        await handoff_decision(row["id"], HandoffDecision(action="handoff", agent="gemini"), self.db, 1)
        await run_next(self.db)
        gemini.assert_awaited()
        claude.assert_not_awaited()
        build = (await session_runs(self.db, 1))[0]
        self.assertEqual((build["agent"], build["status"]), ("gemini", "done"))

    async def test_waiting_keeps_the_task_for_the_original_provider(self):
        from fastapi import HTTPException

        from backend.api.routes.orchestrator import HandoffDecision, handoff_decision

        await self.enqueue(Policy(handoff_ask_above=0))
        codex = AsyncMock(side_effect=ProviderLimitError("quota", partial="small"))
        for item in self.patches(codex, self.done("claude"), self.done("gemini")):
            item.start()
            self.addCleanup(item.stop)
        await run_next(self.db)
        row = await (await self.db.execute("SELECT id, payload FROM task_queue WHERE division_id='workflow:70:0'")).fetchone()
        self.assertIn("handoff_hold", json.loads(row["payload"]))

        with self.assertRaises(HTTPException):
            await handoff_decision(row["id"], HandoffDecision(action="handoff", agent="codex"), self.db, 1)
        await handoff_decision(row["id"], HandoffDecision(action="wait"), self.db, 1)
        data = json.loads((await (await self.db.execute("SELECT payload FROM task_queue WHERE id=?", (row["id"],))).fetchone())[0])
        self.assertEqual(data["wait_for"], "codex")
        self.assertGreater(data["wait_until"], time.time())
        self.assertNotIn("handoff_hold", data)
        with self.assertRaises(HTTPException):
            await handoff_decision(row["id"], HandoffDecision(action="stop"), self.db, 1)

    async def test_cheap_takeover_follows_the_project_map_without_asking(self):
        await self.enqueue(Policy(handoff={"codex": ["gemini", "claude"]}))
        codex = AsyncMock(side_effect=ProviderLimitError("quota", partial="checkpoint"))
        claude, gemini = self.done("claude"), self.done("gemini")
        for item in self.patches(codex, claude, gemini):
            item.start()
            self.addCleanup(item.stop)
        await run_next(self.db)
        await run_next(self.db)
        gemini.assert_awaited()
        claude.assert_not_awaited()
        self.assertEqual((await session_runs(self.db, 1))[0]["agent"], "gemini")

    async def test_stop_ends_the_task(self):
        from backend.api.routes.orchestrator import HandoffDecision, handoff_decision

        await self.enqueue(Policy(handoff_ask_above=0))
        for item in self.patches(AsyncMock(side_effect=ProviderLimitError("quota")), self.done("claude"), self.done("gemini")):
            item.start()
            self.addCleanup(item.stop)
        await run_next(self.db)
        row = await (await self.db.execute("SELECT id FROM task_queue WHERE division_id='workflow:70:0'")).fetchone()
        await handoff_decision(row["id"], HandoffDecision(action="stop"), self.db, 1)
        build = (await session_runs(self.db, 1))[0]
        self.assertEqual(build["status"], "failed")



class SharedContextTests(QueueCase):
    """Every agent on one request starts from the same context block."""

    async def test_team_members_share_one_opening_block(self):
        context = SharedContext(session_id=1, workspace_path=str(self.workspace), user_message="Add login and tests")
        context.append_history("user", "We use FastAPI.")
        context.append_history("assistant", "Noted: FastAPI with pytest.", "claude-sonnet-5-5")
        context.task_state["policy"] = Policy()
        context.task_state["instructions"] = "Rule GT-41: never touch migrations."
        await enqueue_plan(self.db, 1, 71, {"divisions": [
            {"short": "codex", "task_id": "api", "task": "Build the login API"},
            {"short": "gemini", "task_id": "ui", "task": "Build the login form"},
        ]}, context)
        await self.db.commit()
        codex, gemini = self.done("codex"), self.done("gemini")
        for item in self.patches(codex, self.done("claude"), gemini):
            item.start()
            self.addCleanup(item.stop)
        await run_next(self.db)
        await run_next(self.db)
        first, second = codex.await_args.args[0], gemini.await_args.args[0]
        opening = first.split("YOUR ASSIGNMENT")[0]
        self.assertTrue(opening.startswith("SHARED CONTEXT"))
        self.assertEqual(opening, second.split("YOUR ASSIGNMENT")[0])
        for text in ("GT-41", "Add login and tests", "Build the login form", "claude-sonnet-5-5", "FastAPI"):
            self.assertIn(text, opening)
        self.assertEqual(first.count("GT-41"), 1)
        self.assertIn("Build the login API", first.split("ASSIGNED TASK")[1])


if __name__ == "__main__":
    unittest.main()
