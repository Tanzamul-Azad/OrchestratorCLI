"""Regression checks for local orchestration, with no live provider traffic."""

import asyncio
import json
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import AsyncMock, Mock, patch

import httpx

from backend.services.orchestrator import capacity, lead, project_checks, router, run_project, workflow
from backend.services.orchestrator.context import SharedContext
from backend.services.orchestrator.core import OrchestratorEngine
from backend.services.orchestrator.router import RoutingDecision
from backend.services.orchestrator.worker_db import worker_connection
from backend.services.providers import cli_llm, gemini
from backend.services.providers.base import (
    CompletionRequest, CompletionResult, ProviderConfig, ProviderHealth, ProviderHealthStatus,
)
from backend.tests.test_failover import QueueCase


class LifecycleTests(unittest.IsolatedAsyncioTestCase):
    async def test_rate_limited_api_falls_back_immediately_using_its_own_model(self):
        primary = Mock(complete=AsyncMock(side_effect=cli_llm.ProviderLimitError("HTTP 429")))
        fallback = Mock(complete=AsyncMock(return_value=CompletionResult("ok", "second-model", "test-b")))
        configs = [ProviderConfig("test-a", "First", api_key="dummy"),
                   ProviderConfig("test-b", "Second", api_key="dummy", default_model="second-model")]
        choice = router.ProviderRouter(registry={"test-a": primary, "test-b": fallback})
        with patch.object(router, "_provider_health_cache", {}), patch.object(router, "_response_times", {}):
            result, decision = await choice.complete_with_fallback(
                configs, [], model="first-model", preferred_provider_id="test-a")
        self.assertEqual(result.content, "ok")
        self.assertEqual(decision.fallbacks_used, ["test-a"])
        primary.complete.assert_awaited_once()
        self.assertEqual(fallback.complete.await_args.args[1].model, "second-model")

    def test_temporary_health_failure_expires(self):
        status = ProviderHealthStatus.UNAVAILABLE
        with patch.object(router, "_provider_health_cache", {"test": (100, status)}):
            with patch.object(router.time, "monotonic", return_value=120):
                self.assertEqual(router._cached_health("test"), status)
            with patch.object(router.time, "monotonic", return_value=147):
                self.assertIsNone(router._cached_health("test"))

    async def test_failed_probe_does_not_hide_other_workers(self):
        failed, ready = AsyncMock(), AsyncMock()
        failed.health_check.side_effect = OSError("launcher unavailable")
        ready.health_check.return_value = ProviderHealth("test-b", ProviderHealthStatus.HEALTHY)
        registry = {"test-a": failed, "test-b": ready}
        configs = [ProviderConfig(pid, pid) for pid in registry]
        with patch.object(router, "_provider_health_cache", {}):
            health = await router.ProviderRouter(registry=registry).health_check_all(configs)
        self.assertEqual([item.status for item in health],
                         [ProviderHealthStatus.UNAVAILABLE, ProviderHealthStatus.HEALTHY])

    def test_partial_report_and_trailing_fields_keep_windows_paths(self):
        message = r"C:\temp\new\target" + '\n"quoted"'
        report = json.dumps({"status": "done", "summary": message, "steps": ["finished"]})
        for incoming in (report, report.split('", "steps"')[0], report.split('", "steps"')[0] + r"\u12"):
            self.assertEqual(workflow._format_live_stream(incoming), message)

    def test_virtualenv_prompt_is_idle(self):
        for prompt in (r"(.venv) PS C:\Dev\my app>", r"(project) C:\Dev>", "(venv) dev@host:~/repo$"):
            self.assertEqual(run_project.read_state("Error: could not compile\n" + prompt)[0], "failed")

    def test_editor_scope_normalizes_dot_segments(self):
        tasks = [{"read_only": False, "files": [path]} for path in ("pkg/../main.py", "main.py")]
        self.assertEqual(len(lead.waves(tasks)), 2)

    def test_unexpected_claude_json_shapes_do_not_stop_a_turn(self):
        for line in (b'["message_delta"]', b'{"type":"stream_event","event":{"type":"message_delta","delta":42}}'):
            self.assertFalse(cli_llm._claude_turn_finished(line))

    async def test_lead_teardown_drains_live_tool(self):
        turn = lead.LeadTurn(1, 1, ".", "codex-cli")
        started, cleaned = asyncio.Event(), asyncio.Event()

        async def blocked(*args):
            try:
                started.set()
                await asyncio.Event().wait()
            finally:
                await asyncio.sleep(0)
                cleaned.set()

        with patch.object(lead, "_delegate", blocked):
            async with lead.lead_turn(turn) as token:
                tool = asyncio.create_task(lead.handle_tool(None, None, turn, "delegate", {}))
                await asyncio.wait_for(started.wait(), 3)
            self.assertTrue(cleaned.is_set())
            self.assertIsNone(lead.turn_for(token))
            self.assertFalse(turn.active_tasks)
            with self.assertRaises(asyncio.CancelledError):
                await tool

    async def test_stop_during_session_flush_does_not_launch_a_new_turn(self):
        old = asyncio.create_task(asyncio.sleep(20))
        cli_llm.track_pending_exit("flush-test", old)
        try:
            waiting = asyncio.create_task(cli_llm.await_previous_turn("flush-test"))
            await asyncio.sleep(0)
            waiting.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await waiting
            self.assertFalse(old.done())
        finally:
            old.cancel()
            await asyncio.gather(old, return_exceptions=True)

    async def test_project_test_cancellation_reaps_the_process(self):
        with tempfile.TemporaryDirectory() as tmp:
            with patch.object(project_checks.subprocess, "Popen", wraps=subprocess.Popen) as launch:
                command = [sys.executable, "-c", "import time; time.sleep(20)"]
                task = asyncio.create_task(project_checks.run_project_tests(tmp, command))
                await asyncio.sleep(0)
                with patch.object(project_checks, "_kill_tree", wraps=cli_llm._kill_tree) as kill:
                    task.cancel()
                    with self.assertRaises(asyncio.CancelledError):
                        await asyncio.wait_for(task, timeout=8)
                    child = kill.call_args.args[0]
                    self.assertIsNotNone(child.poll())
                    self.assertEqual(launch.call_args_list[0].args[0], command)

    async def test_timed_out_check_returns_recent_output(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(project_checks, "TIMEOUT_SECONDS", 1):
            result = await project_checks.run_project_tests(
                tmp, [sys.executable, "-c", "import time; print('started', flush=True); time.sleep(20)"])
            self.assertTrue(result["timed_out"])
            self.assertIn("started", result["output_tail"])

    async def test_gemini_key_is_absent_from_request_urls(self):
        def reply(request):
            self.assertNotIn("test-api-key", str(request.url))
            self.assertEqual(request.headers["x-goog-api-key"], "test-api-key")
            return httpx.Response(200, json={"candidates": [{"content": {"parts": [{"text": "ok"}]}}]})

        config = ProviderConfig("gemini-api", "Gemini", api_key="test-api-key")
        client = httpx.AsyncClient(transport=httpx.MockTransport(reply))
        with patch.object(gemini.httpx, "AsyncClient", return_value=client):
            result = await gemini.GEMINI_PROVIDER.complete(config, CompletionRequest(messages=[]))
        self.assertEqual(result.content, "ok")


class QueueLifecycleTests(QueueCase):
    async def test_cancelled_clarification_disappears_from_the_queue(self):
        await self.enqueue()
        await self.db.execute(
            """UPDATE task_queue SET payload=json_set(payload, '$.pending_question.question', 'Continue?')
               WHERE division_id='workflow:70:0'""")
        await self.db.commit()
        await workflow.cancel_run(self.db, 1, "workflow:70:0")
        first = (await workflow.session_runs(self.db, 1))[0]
        self.assertEqual(first["status"], "failed")
        self.assertIsNone(first["pending_question"])

    async def test_concurrent_clarification_answers_only_resume_once(self):
        await self.enqueue()
        await self.db.execute(
            """UPDATE task_queue SET payload=json_set(payload, '$.pending_question.question', 'Continue?')
               WHERE division_id='workflow:70:0'""")
        await self.db.commit()
        results = await asyncio.gather(*(workflow.answer_run(self.db, 1, "workflow:70:0", answer)
                                         for answer in ("Yes", "No")))
        self.assertEqual(sum(result["resumed"] for result in results), 1)

    async def test_worker_rollback_does_not_commit_or_change_queue_connection(self):
        async with worker_connection(self.db) as worker:
            self.assertIsNot(worker, self.db)
            await worker.execute("UPDATE sessions SET title='worker' WHERE id=1")
            await self.db.commit()
            await worker.rollback()
        row = await (await self.db.execute("SELECT title FROM sessions WHERE id=1")).fetchone()
        self.assertEqual(row[0], "Handoff test")

    async def test_absent_cooldown_does_not_hold_the_database_write_lock(self):
        await capacity.clear_limit(self.db, 1, "codex", "default")
        self.assertFalse(self.db.in_transaction)

    async def test_runs_include_dependency_edges_for_the_graph(self):
        await self.enqueue()
        first, second = await workflow.session_runs(self.db, 1)
        self.assertEqual(first["task"], "Build the feature")
        self.assertEqual(second["depends_on"], [first["task_id"]])

    async def test_explicit_api_in_auto_routes_only_to_that_api(self):
        engine = OrchestratorEngine()
        ctx = SharedContext(1, str(self.workspace), "Describe the project")
        config = ProviderConfig("gemini-api", "Gemini", api_key="dummy")
        local = ProviderConfig("codex-cli", "Codex", extra={"cli_subscription": True})
        result = (CompletionResult("ok", "gemini", "gemini-api"),
                  RoutingDecision("gemini-api", "gemini", "primary"))
        with (patch.object(engine, "load_llm_configs", return_value=[config, local]),
              patch("backend.services.orchestrator.core.schedule_capacity_refresh"),
              patch.object(engine.router, "complete_with_fallback", new=AsyncMock(return_value=result)) as complete):
            plan = await engine.run(self.db, 1, ctx, preferred_provider_key="gemini-api")
        self.assertEqual(plan.provider_id, "gemini-api")
        self.assertEqual(complete.await_args.args[0], [config])
        self.assertIsNone(complete.await_args.kwargs["read_workspace"])
