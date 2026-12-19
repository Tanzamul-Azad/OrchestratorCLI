"""Tests for fast single-pass project Q&A, workspace digest, model tiering, and run cancellation."""

from __future__ import annotations

import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

import aiosqlite

from backend.database.init_db import init_database
from backend.services.orchestrator.context import SharedContext
from backend.services.orchestrator.core import OrchestratorEngine
from backend.services.orchestrator.intent import is_project_question, is_quick_question
from backend.services.orchestrator.messages import TaskDivision
from backend.services.orchestrator.router import RoutingDecision
from backend.services.orchestrator.workflow import (
    WORKERS,
    _selected_effort,
    _selected_model,
    cancel_run,
    enqueue_plan,
    run_next,
    session_runs,
)
from backend.services.orchestrator.workspace_digest import build_workspace_digest, clear_digest_cache
from backend.services.providers.base import ChatMessage, CompletionRequest, CompletionResult, ProviderConfig
from backend.services.providers import cli_llm


class IntentAndDigestTests(unittest.TestCase):
    def setUp(self):
        clear_digest_cache()

    def test_banglish_bangla_and_english_project_questions(self):
        for prompt in (
            "ki niye eta?",
            "eta ki?",
            "ekhane ki ase?",
            "এটা কী নিয়ে?",
            "Portfolio er current obostha check kore bolo?",
            "Achievement section kothay?",
            "what is this about?",
            "what does this project do?",
            "What is failing in this project?",
            "Review our current git changes across the workspace, flag edge cases, and suggest improvements.",
        ):
            with self.subTest(prompt=prompt):
                self.assertTrue(is_project_question(prompt))

    def test_edit_and_team_requests_never_route_as_project_question(self):
        for prompt in (
            "Achievement section e scholarship image add koro",
            "Fix price.js and check rounding.",
            "ekta simple snake game baniye dao",
            "একটা ছোট গেম বানাও",
            "Explain the file and fix it",
            "@claude check this repo",
            "Can you update UI/UX of orchestrator?",
            "Create a stopwatch widget.",
        ):
            with self.subTest(prompt=prompt):
                self.assertFalse(is_project_question(prompt))

    def test_quick_question_supports_banglish_general_queries(self):
        self.assertTrue(is_quick_question("What is a mutex?"))
        self.assertTrue(is_quick_question("mutex ki?"))
        self.assertFalse(is_quick_question("ki niye eta?"))
        self.assertFalse(is_quick_question("What is failing in this project?"))

    def test_workspace_digest_captures_structure_and_skips_secrets(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "package.json").write_text(json.dumps({
                "name": "portfolio-site",
                "description": "Personal portfolio",
                "dependencies": {"react": "^19.0.0", "vite": "^6.0.0"},
                "scripts": {"dev": "vite", "build": "vite build"},
            }), encoding="utf-8")
            (root / "README.md").write_text("# My Portfolio\nShows projects and achievements.\n", encoding="utf-8")
            (root / "src").mkdir()
            (root / "src" / "Achievements.tsx").write_text("export const Achievements = () => null;", encoding="utf-8")
            (root / "node_modules").mkdir()
            (root / "node_modules" / "ignored.js").write_text("ignored", encoding="utf-8")
            (root / ".env").write_text("API_KEY=sk-secretvalue1234567890", encoding="utf-8")

            digest = build_workspace_digest(str(root), "ki niye eta?")
            self.assertIn("portfolio-site", digest)
            self.assertIn("src/Achievements.tsx", digest)
            self.assertIn("My Portfolio", digest)
            self.assertNotIn("node_modules", digest)
            self.assertNotIn("sk-secretvalue", digest)
            self.assertNotIn(".env", digest)
            # Explicit opt-out suppresses digest
            self.assertEqual(build_workspace_digest(str(root), "Do not read or share files"), "")


class TieringAndActivityTests(unittest.TestCase):
    def test_claude_smart_tiering_avoids_opus_default_for_fast_and_plan_paths(self):
        cfg = ProviderConfig("claude-cli", "Claude Code")
        claude = cli_llm.CLAUDE_CLI_PROVIDER
        orig_cache = getattr(claude, "_auth_cache", None)
        orig_models = list(claude._static_models)
        try:
            claude._static_models = ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5"]
            claude._auth_cache = (("claude", "default"), 1.0, None)
            # General quick Q&A -> haiku
            self.assertEqual(
                claude._resolve_model_override(cfg, CompletionRequest(messages=[], metadata={"quick": True})),
                "claude-haiku-5-5",
            )
            # Project read-only Q&A -> sonnet (smart + fast)
            self.assertEqual(
                claude._resolve_model_override(
                    cfg, CompletionRequest(messages=[], metadata={"quick": True, "read_workspace": "/tmp"}),
                ),
                "claude-sonnet-5-5",
            )
            # Planner -> sonnet
            self.assertEqual(
                claude._resolve_model_override(cfg, CompletionRequest(messages=[], metadata={"tier": "plan"})),
                "claude-sonnet-5-5",
            )
            # Explicit user selection always wins
            self.assertEqual(
                claude._resolve_model_override(
                    cfg, CompletionRequest(messages=[], model="claude-opus-5-5", metadata={"quick": True}),
                ),
                "claude-opus-5-5",
            )
            # Worker small/medium -> sonnet, large/critical -> CLI default (None)
            self.assertEqual(
                _selected_model({"division": {"short": "claude", "effort": "small", "priority": "normal"}}, "claude"),
                "claude-sonnet-5-5",
            )
            small = {"short": "claude", "effort": "small", "priority": "normal"}
            # Fast lowers the effort on small tasks. Balanced keeps the CLI's own effort.
            self.assertEqual(_selected_effort({"division": small, "quality": "fast"}, "claude"), "low")
            self.assertIsNone(_selected_effort({"division": small}, "claude"))
            self.assertIsNone(_selected_effort({"division": {**small, "short": "codex"}}, "codex"))
            self.assertEqual(_selected_effort({"division": {**small, "read_only": True}}, "claude"), "low")
            # Best uses the CLI's own model, as when it is used directly; a project route still wins.
            self.assertIsNone(_selected_model({"division": small, "quality": "best"}, "claude"))
            self.assertEqual(
                _selected_model({"division": {**small, "route": {"agent": "claude", "model": "claude-haiku-5-5"}},
                                 "quality": "best"}, "claude"),
                "claude-haiku-5-5",
            )
            self.assertIsNone(
                _selected_model({"division": {"short": "claude", "effort": "large", "priority": "normal"}}, "claude")
            )
            self.assertIsNone(
                _selected_model({"division": {"short": "claude", "effort": "small", "priority": "critical"}}, "claude")
            )
        finally:
            claude._auth_cache = orig_cache
            claude._static_models = orig_models

    def test_claude_activity_maps_allowlisted_tool_names(self):
        def line(name):
            return json.dumps({
                "type": "assistant",
                "message": {"content": [{"type": "tool_use", "name": name, "input": {"file_path": "/secret/path"}}]},
            }).encode()

        self.assertEqual(cli_llm._activity_from_cli("claude", line("Read")), "Reading a project file")
        self.assertEqual(cli_llm._activity_from_cli("claude", line("Glob")), "Listing project files")
        self.assertEqual(cli_llm._activity_from_cli("claude", line("Grep")), "Searching project files")
        self.assertEqual(cli_llm._activity_from_cli("claude", line("UnknownTool")), "Agent requested a tool")


class FastRoutingAndCancelTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        (self.root / "package.json").write_text('{"name":"demo-portfolio","dependencies":{"react":"19"}}', encoding="utf-8")
        self.db_path = self.root / "fast.db"
        init_database(self.db_path)
        self.db = await aiosqlite.connect(self.db_path)
        self.db.row_factory = aiosqlite.Row
        await self.db.execute("INSERT INTO sessions(id,user_id,title,status,session_type) VALUES (1,1,'Chat','active','chat')")
        await self.db.commit()

    async def asyncTearDown(self):
        await self.db.close()
        self.temp.cleanup()

    async def test_ki_niye_eta_routes_single_pass_with_digest_and_zero_workers(self):
        engine = OrchestratorEngine()
        ctx = SharedContext(1, str(self.root), "ki niye eta?")
        ctx.append_history("user", "ki niye eta?")
        captured_messages = []

        async def fake_complete(configs, messages, **kwargs):
            captured_messages.extend(messages)
            self.assertEqual(kwargs["read_workspace"], str(self.root))
            self.assertTrue(kwargs["quick"])
            self.assertTrue(kwargs["local_tools"])
            return (
                CompletionResult("Eta ekta React portfolio project.", "claude-sonnet-5-5", "claude-cli", tokens_used=120),
                RoutingDecision("claude-cli", "claude-sonnet-5-5", "primary provider"),
            )

        with (
            patch.object(WORKERS["claude"], "resolve_binary", return_value="claude"),
            patch("backend.services.orchestrator.core.schedule_capacity_refresh"),
            patch.object(engine.router, "health_check_all") as health_all,
            patch.object(engine.router, "complete_with_fallback", side_effect=fake_complete),
        ):
            plan = await engine.run(self.db, 1, ctx, mode="ask")

        health_all.assert_not_called()
        self.assertEqual(plan.divisions, [])
        self.assertEqual(plan.metadata["mode"], "ask")
        joined = "\n".join(m.content for m in captured_messages)
        self.assertIn("demo-portfolio", joined)

    async def test_project_choice_for_project_questions_is_used(self):
        from backend.services.orchestrator.policy import Policy
        engine = OrchestratorEngine()
        ctx = SharedContext(1, str(self.root), "ki niye eta?")
        ctx.append_history("user", "ki niye eta?")
        ctx.task_state["policy"] = Policy(routes={"ask": {"agent": "codex", "model": "gpt-6-astra", "effort": "high"}})
        seen = {}

        async def fake_complete(configs, messages, **kwargs):
            seen.update(kwargs)
            return (
                CompletionResult("A React portfolio.", "gpt-6-astra", "codex-cli", tokens_used=90),
                RoutingDecision("codex-cli", "gpt-6-astra", "primary provider"),
            )

        with (
            patch.object(WORKERS["codex"], "resolve_binary", return_value="codex"),
            patch("backend.services.orchestrator.core.schedule_capacity_refresh"),
            patch.object(engine.router, "complete_with_fallback", side_effect=fake_complete),
        ):
            # The chat sends the global Orchestrator model when none is picked in the chat.
            await engine.run(self.db, 1, ctx, model="claude-opus-5-5", mode="ask")
        self.assertEqual((seen["preferred_provider_id"], seen["model"], seen["effort"]),
                         ("codex-cli", "gpt-6-astra", "high"))

    async def test_cancel_run_stops_queued_and_running_jobs(self):
        ctx = SharedContext(1, str(self.root), "Check files")
        div = TaskDivision("Claude Code", "claude", "Inspect repo", task_id="check", read_only=True, effort="small")
        meta = {"divisions": [vars(div)], "model": "local-dispatch"}
        await enqueue_plan(self.db, 1, 10, meta, ctx)
        await self.db.commit()
        exec_id = meta["divisions"][0]["execution_id"]

        res = await cancel_run(self.db, 1, exec_id)
        self.assertTrue(res["cancelled"])
        runs = await session_runs(self.db, 1)
        self.assertEqual(runs[0]["status"], "failed")
        self.assertEqual(runs[0]["error"], "Cancelled by user.")

        # Wrong user cannot cancel another user's run
        other = await cancel_run(self.db, 999, exec_id)
        self.assertFalse(other["found"])

    async def test_claude_read_only_worker_uses_local_tools_by_default(self):
        ctx = SharedContext(1, str(self.root), "Inspect portfolio structure")
        div = TaskDivision("Claude Code", "claude", "Inspect portfolio files", task_id="inspect", read_only=True, effort="small")
        meta = {"divisions": [vars(div)], "model": "local-dispatch"}
        await enqueue_plan(self.db, 1, 20, meta, ctx)
        await self.db.commit()

        seen_kwargs = {}

        async def fake_run_task(prompt, workspace, model, effort, **kwargs):
            seen_kwargs.update(kwargs)
            seen_kwargs["model"] = model
            seen_kwargs["effort"] = effort
            return CompletionResult('{"status":"done","summary":"Checked files"}', "claude-sonnet-5-5", "claude-cli")

        with patch.object(WORKERS["claude"], "run_task", side_effect=fake_run_task):
            await run_next(self.db)

        self.assertTrue(seen_kwargs.get("local_tools"))
        self.assertTrue(seen_kwargs.get("read_only"))
        self.assertEqual(seen_kwargs.get("effort"), "low")
        self.assertIn("sonnet", str(seen_kwargs.get("model") or ""))

    async def test_codex_windows_sandbox_check_caches_success_only(self):
        cli_llm._CODEX_SANDBOX_CACHE.clear()
        with patch.object(cli_llm, "run_cli", new_callable=AsyncMock, return_value=(0, "ORCHESTRATOR_OK\n", "")) as run:
            await cli_llm.check_codex_windows_workspace("codex", str(self.root), read_only=True)
            await cli_llm.check_codex_windows_workspace("codex", str(self.root), read_only=True)
            self.assertEqual(run.await_count, 1)
            # Different mode (workspace-write) runs separately
            await cli_llm.check_codex_windows_workspace("codex", str(self.root), read_only=False)
            self.assertEqual(run.await_count, 2)
        cli_llm._CODEX_SANDBOX_CACHE.clear()


if __name__ == "__main__":
    unittest.main()
