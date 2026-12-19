"""Exercise the account API, router, SQLite and CLI subprocess boundary offline."""
import asyncio
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import aiosqlite
import httpx
import pytest

from backend.config import settings
from backend.database.init_db import init_database
from backend.main import app
from backend.services.orchestrator import capacity, router, switching
from backend.services.orchestrator.context import SharedContext
from backend.services.orchestrator.workflow import WORKERS, enqueue_plan, run_next, session_runs
from backend.services.providers import accounts, cli_llm
from backend.services.providers.base import ChatMessage, ProviderConfig


class ProviderFlows(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="provider flow ")))
        env = self.enterContext(pytest.MonkeyPatch.context())
        env.setenv("LOCALAPPDATA", str(self.root))
        env.setenv("FIXTURE_PROJECT", str(self.root / "project"))
        for variable in accounts.VARIABLES.values():
            env.setenv(variable, str(self.root / "default"))
        for key in ("ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY"):
            env.setenv(key, "fixture-only")
        self.enterContext(patch.object(settings, "temp_dir", self.root))
        self.enterContext(patch.object(settings, "database_path", self.root / "db.sqlite"))
        for mapping in (accounts.active, accounts.busy, accounts.identities, accounts._verified_at,
                        capacity._samples, capacity._locks, router._provider_health_cache,
                        router._response_times, cli_llm._CODEX_MODELS, cli_llm._CODEX_SANDBOX_CACHE):
            self.enterContext(patch.dict(mapping, clear=True))
        self.enterContext(patch.object(capacity, "schedule_capacity_refresh"))
        for provider in WORKERS.values():
            self.enterContext(patch.object(provider, "_auth_cache", None, create=True))
            self.enterContext(patch.object(provider, "_auth_lock", asyncio.Lock()))
            self.enterContext(patch.object(provider, "_static_models", provider._static_models.copy()))
        init_database(str(settings.database_path))
        self.db = await self.enterAsyncContext(aiosqlite.connect(settings.database_path))
        self.db.row_factory = aiosqlite.Row
        await self.db.execute("INSERT INTO sessions(id,user_id,title) VALUES(1,1,'Test')")
        await self.db.commit()
        self.client = await self.enterAsyncContext(httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1:8000/api/",
        ))
        self.enterContext(patch.object(cli_llm, "resolve_cli_executable", side_effect=lambda name: "fixture-" + name))
        real_popen = subprocess.Popen
        fixture = str(Path(__file__).resolve().parent / "fixtures" / "provider_cli.py")

        def launch(argv, *args, **kwargs):
            if argv[0].startswith("fixture-"):
                argv = [sys.executable, "-I", fixture, argv[0][8:], *argv[1:]]
            return real_popen(argv, *args, **kwargs)

        self.enterContext(patch.object(subprocess, "Popen", side_effect=launch))
        self.addAsyncCleanup(self.drain)

    async def drain(self):
        await asyncio.gather(*list(cli_llm._BACKGROUND_EXITS))

    async def post(self, url, **body):
        response = await self.client.post(url, json=body)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    async def ask(self, slug, prompt="hello", activity=None):
        config = ProviderConfig(slug + "-cli", slug, extra={"cli_subscription": True})
        result, _ = await router.ProviderRouter(max_retries=1).complete_with_fallback(
            [config], [ChatMessage("user", prompt)], session_id=1, db=self.db, user_id=1,
            read_workspace=str(self.root), persist_session=True, on_activity=activity,
        )
        return result

    async def test_three_clis_resume_and_attribute_usage_across_profile_switches(self):
        for slug in ("claude", "codex", "gemini"):
            with self.subTest(slug=slug):
                base = "onboarding/accounts/" + slug
                selected = await self.post(base + "/default/verify")
                self.assertEqual(selected["account"], accounts.identity("default@example.test"))
                self.assertEqual((await self.ask(slug)).content, "default fresh")
                if slug in accounts.VARIABLES:
                    other = (await self.post(base, label="Backup"))["profile"]
                    await self.post(base + "/" + other + "/verify?activate=true")
                    self.assertEqual((await self.ask(slug)).content, other + " fresh")
                    await self.post(base + "/default/verify?activate=true")
                self.assertEqual((await self.ask(slug)).content, "default resumed")
                await self.drain()
                rows = (await self.client.get("onboarding/accounts")).json()["usage"]
                usage = {r["profile"]: r for r in rows if r["slug"] == slug}
                self.assertEqual(usage["default"]["tokens"], 12)
                self.assertEqual(usage["default"]["calls"], 2)
                self.assertEqual(usage["default"]["account"], selected["account"])
                if slug in accounts.VARIABLES:
                    self.assertEqual(usage[other]["tokens"], 6)
                    self.assertEqual(usage[other]["account"], accounts.identity(other + "@example.test"))

    async def test_handoff_requires_one_approval_and_leaves_selected_profile_unchanged(self):
        other = (await self.post("onboarding/accounts/codex", label="Backup"))["profile"]
        ready = asyncio.Event()
        task = asyncio.create_task(self.ask(
            "codex", "simulate-limit", lambda msg: ready.set() if "Quota reached" in msg else None,
        ))
        try:
            await asyncio.wait_for(ready.wait(), 10)
            ticket, = (await self.client.get("orchestrator/activity")).json()["approvals"]
            url = "orchestrator/activity/" + ticket["id"]
            await self.post(url, profile=other)
            result = await asyncio.wait_for(task, 10)
            self.assertEqual(result.content, other + " fresh")
            self.assertEqual((await self.client.post(url, json={"profile": other})).status_code, 409)
            self.assertEqual(accounts.profile_for("codex"), "default")
            self.assertEqual(await switching.pending(self.db, 1), [])
            self.assertEqual(result.raw["account"], accounts.identity(other + "@example.test"))
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    async def test_cancel_reaps_each_cli_and_releases_profile(self):
        for slug in ("codex", "gemini", "claude"):
            with self.subTest(slug=slug):
                started = self.root / "started"
                started.unlink(missing_ok=True)
                task = asyncio.create_task(self.ask(slug, "simulate-cancel"))
                try:
                    async with asyncio.timeout(8):
                        while not started.exists():
                            if task.done():
                                await task
                                self.fail("Fixture exited before cancellation")
                            await asyncio.sleep(.025)
                finally:
                    task.cancel()
                    with self.assertRaises(asyncio.CancelledError):
                        await asyncio.wait_for(task, 5)
                self.assertFalse(accounts.busy[slug])
        self.assertEqual(await self.db.execute_fetchall("SELECT * FROM cli_usage_receipts"), [])

    async def test_interrupted_worker_continues_only_remaining_steps_after_approval(self):
        project = self.root / "project"
        project.mkdir()
        other = (await self.post("onboarding/accounts/codex", label="Backup"))["profile"]
        await self.db.execute("UPDATE providers SET is_enabled = (name = 'codex')")
        context = SharedContext(1, str(project), "Run two steps")
        context.append_history("user", "Remember the blue marker")
        plan = {"divisions": [{"short": "codex", "task": "fixture-handoff"}]}
        await enqueue_plan(self.db, 1, 10, plan, context)
        await self.db.commit()
        self.assertTrue(await run_next(self.db))
        first = project / "first-step.txt"
        initial = first.stat()
        self.assertFalse(await run_next(self.db))
        self.assertFalse((project / "second-step.txt").exists())
        ticket, = (await self.client.get("orchestrator/activity")).json()["approvals"]
        self.assertEqual(ticket["kind"], "worker")
        url = "orchestrator/activity/" + ticket["id"]
        await self.post(url, profile=other)
        self.assertEqual((await self.client.post(url, json={"profile": other})).status_code, 409)
        self.assertTrue(await run_next(self.db))
        self.assertFalse(await run_next(self.db))
        run, = await session_runs(self.db, 1)
        self.assertEqual(run["status"], "done", run)
        self.assertEqual(run["output"], "Continued from checkpoint-82")
        self.assertEqual([a["profile"] for a in run["attempts"]], ["default", other])
        self.assertEqual(first.stat().st_mtime_ns, initial.st_mtime_ns)
        self.assertEqual((project / "second-step.txt").read_text(), "second step complete")
        self.assertEqual(accounts.profile_for("codex"), "default")
        rows = await self.db.execute_fetchall("SELECT profile,tokens FROM cli_usage_receipts")
        self.assertEqual([tuple(row) for row in rows], [(other, 12)])

    async def test_switch_preserves_explicit_waits_and_other_providers(self):
        rows = [("claude", {}), ("codex", {}), ("claude", {"wait_for": "claude"}),
                ("claude", {"approval": {"id": "test"}}), ("claude", {"budget_hold": {"cap": 5}})]
        for idx, (slug, data) in enumerate(rows):
            await self.db.execute(
                "INSERT INTO task_queue(session_id,division_id,agent_slug,payload) VALUES(1,?,?,?)",
                ("workflow:" + str(idx), slug, json.dumps(dict(data, wait_until=99, wait_reason="wait"))),
            )
        await self.db.commit()
        other = (await self.post("onboarding/accounts/claude", label="Backup"))["profile"]
        await self.post(f"onboarding/accounts/claude/{other}/verify?activate=true")
        items = await self.db.execute_fetchall("SELECT payload FROM task_queue ORDER BY id")
        self.assertEqual([json.loads(row[0]).get("wait_until") for row in items], [None, 99, 99, 99, 99])

    async def test_reported_zero_and_partial_totals(self):
        for tokens in (6, None):
            await accounts.receipt("codex", "default", "Backup", "partial", tokens)
        await accounts.receipt("codex", "default", "Backup", "zero", 0)
        rows = (await self.client.get("onboarding/accounts")).json()["usage"]
        self.assertEqual({r["model"]: r["tokens"] for r in rows}, {"partial": None, "zero": 0})
