import asyncio
import json
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

import aiosqlite

from backend.database.init_db import init_database
from backend.services.orchestrator.context import SharedContext
from backend.services.orchestrator.capacity import Capacity, _antigravity_snapshot, _codex_snapshot, fits
from backend.services.orchestrator.messages import TaskDivision
from backend.services.orchestrator.team import InvalidTeamPlan, prepare_team
from backend.services.providers.cli_llm import ProviderLimitError, ProviderResponseError, _limit_error
from backend.services.orchestrator.workflow import WORKERS, enqueue_plan, run_next, session_runs
from backend.services.providers.base import CompletionResult


class WorkflowTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.workspace = Path(directory.name)
        path = self.workspace / "queue.db"
        init_database(str(path))
        self.db = await aiosqlite.connect(path)
        self.addAsyncCleanup(self.db.close)
        self.db.row_factory = aiosqlite.Row
        await self.db.execute("INSERT INTO sessions (id, user_id, title) VALUES (1, 1, 'Workflow test')")
        await self.db.execute("UPDATE providers SET is_enabled = 1 WHERE name IN ('codex', 'gemini')")
        await self.db.commit()

    async def test_direct_route_respects_low_capacity_and_disabled_providers(self):
        from backend.api.routes.orchestrator import _maybe_direct_mention_plan
        from backend.services.orchestrator.capacity import Capacity
        from backend.services.orchestrator.workflow import _assignment
        ctx = SharedContext(session_id=1, workspace_path=str(self.workspace),
                            user_message="@codex Read only orders.csv and total refunds.")
        roster = [{"name": s, "display_name": s} for s in ("codex","gemini")]
        with patch("backend.api.routes.orchestrator.get_orchestrator_engine") as engine:
            engine.return_value.load_enabled_agents = AsyncMock(return_value=roster)
            plan = await _maybe_direct_mention_plan(self.db, 1, ctx)
            self.assertTrue(plan.divisions[0].read_only)
            self.assertEqual(plan.divisions[0].effort, "small")
            await enqueue_plan(self.db, 1, 79, plan.to_metadata_dict(), ctx)
            row = await (await self.db.execute("SELECT * FROM task_queue")).fetchone()
            job = dict(row, data=json.loads(row["payload"]))
            self.assertFalse(job["data"]["auto_failover"])
            caps = {"codex": Capacity(.08), "gemini": Capacity(1)}
            self.assertEqual(await _assignment(job, [], [], caps), ("codex", None))
            caps["codex"] = Capacity(0)
            self.assertEqual(await _assignment(job, [], [], caps), (None, None))
            ctx.user_message = "@claude-cli fix this"
            reply = await _maybe_direct_mention_plan(self.db, 1, ctx)
            self.assertFalse(reply.divisions)
            self.assertIn("Connect claude", reply.content)

    def test_handoff_keeps_conclusions_and_bounds_repeated_evidence(self):
        from backend.services.orchestrator.workflow import _handoff_outputs
        parents = [{"division_id": str(i), "data": {"output": str(i) + "a"*8000 + "FAIL"}}
                   for i in range(10)]
        past = [{"execution_id": "prior", "output": "earlier"}, {"execution_id": "same", "output": "seen"}]
        reports = _handoff_outputs(parents, past * 2, [{"role": "assistant", "content": "seen"}])
        self.assertEqual(len(reports), 11)
        self.assertTrue(all(r["output"].endswith("FAIL") for r in reports[:10]))
        self.assertEqual(sum(len(r["output"]) for r in reports[:10]), 10000)
        self.assertEqual(reports[-1]["output"], "earlier")

    async def test_history_precedes_this_message_even_if_a_sibling_finished(self):
        for mid in [4, 5, 6]:
            await self.db.execute("INSERT INTO task_queue(session_id,division_id,agent_slug,status,payload) "
                                  "VALUES(1,?,'codex','done',?)",
                                  (f"workflow:{mid}:0", json.dumps({"message_id":mid,"division":{}})))
        rows = await session_runs(self.db, 1, completed_only=True, before_message_id=5)
        self.assertEqual([r["message_id"] for r in rows], [4])

    async def test_route_busy_unpinned_tasks_and_protect_manual_assignments(self):
        from backend.services.orchestrator.workflow import _assignment
        d = {"role":"testing", "read_only":True}
        job = {"agent_slug":"codex", "data":{"division":d, "workspace":str(self.workspace)}}
        caps = {"codex":Capacity(1), "gemini":Capacity(1)}
        async def choose():
            return (await _assignment(job, [], [], caps, {1:job}))[0]
        with patch("backend.services.orchestrator.workflow._verified_worker", new_callable=AsyncMock) as check:
            check.return_value = True
            self.assertEqual(await choose(), "gemini")
            d["route"] = {"agent":"codex"}
            self.assertEqual(await choose(), "codex")
            d.pop("route")
            check.side_effect = OSError()
            self.assertEqual(await choose(), "codex")
            d["read_only"] = False
            check.side_effect = None
            self.assertEqual(await choose(), "codex")

    async def test_review_avoids_actual_author_after_failover(self):
        from backend.services.orchestrator.workflow import _assignment
        d = {"role":"review", "read_only":True, "task_id":"leader-review"}
        job = {"agent_slug":"codex", "data":{"division":d}}
        parent = {"agent_slug":"codex", "data":{"division":{}}}
        caps = {"codex":Capacity(1), "gemini":Capacity(1)}
        with patch("backend.services.orchestrator.workflow._verified_worker", return_value=True):
            self.assertEqual(await _assignment(job, [parent], [], caps), ("gemini", None))
            d["independent_review"] = True
            job["data"]["approved"] = {"profile":"other"}
            self.assertEqual(await _assignment(job, [parent], [], caps), (None, None))

    def test_accept_only_unambiguous_trailing_worker_report(self):
        from backend.services.orchestrator.workflow import _parse_report
        done = '{"status":"done","summary":"NET=5093"}'
        blocked = '{"status":"blocked","summary":"invalid input"}'
        self.assertEqual(_parse_report("5555 minus 462.\n\n" + done), (True, "NET=5093"))
        self.assertFalse(_parse_report("Input missing.\n" + blocked)[0])
        fence = chr(96) * 3
        fenced = fence + "json\n" + done + "\n" + fence
        self.assertEqual(_parse_report("5555 minus 462.\n\n" + fenced), (True, "NET=5093"))
        for text in (blocked + "\n" + fenced, fenced + "\n" + fenced, blocked + "\n" + done, "example " + done, "ok\n" + done + " other", "no report"):
            with self.assertRaises(ValueError):
                _parse_report(text)

    def test_claude_normalizes_cache_without_double_counting_nested_usage(self):
        event = dict(type="result", subtype="success", result="done", usage={
            "input_tokens":4, "output_tokens":372, "cache_read_input_tokens":53732,
            "cache_creation_input_tokens":27764, "cache_creation":{"ephemeral_5m_input_tokens":27764}})
        _, _, total, usage = WORKERS["claude"]._parse_result(json.dumps(event))
        self.assertEqual(total, 81872)
        self.assertEqual(usage["input_tokens"], 81500)
        self.assertEqual(usage["cached_input_tokens"], 53732)
        self.assertEqual(usage["cache_creation_input_tokens"], 27764)

    async def test_parallel_workers_then_automatic_review(self):
        from backend.services.orchestrator.team import add_final_review
        from backend.services.orchestrator.messages import OrchestratorPlan
        roster = {"codex": "Codex", "gemini": "Antigravity"}
        divisions = [TaskDivision(agent="", short=slug, task=slug, read_only=True) for slug in roster]
        prepare_team(divisions, roster, {})
        add_final_review(divisions, roster, {}, "codex-cli")
        context = SharedContext(session_id=1, workspace_path=str(self.workspace), user_message="Check both")
        plan = OrchestratorPlan(content="Test", divisions=divisions)
        await enqueue_plan(self.db, 1, 15, plan.to_metadata_dict(), context)
        await self.db.commit()
        release = asyncio.Event()
        both = asyncio.Event()
        entered = []
        prompts = []

        async def worker(prompt, workspace, model, effort, **kwargs):
            entered.append(kwargs["read_only"])
            prompts.append(prompt)
            if len(entered) == 2:
                both.set()
            await release.wait()
            return CompletionResult('{"status":"done","summary":"verified"}', "m", "codex-cli")

        active = {}
        with (patch.object(WORKERS["codex"], "run_task", side_effect=worker),
              patch.object(WORKERS["gemini"], "run_task", side_effect=worker)):
            try:
                self.assertTrue(await run_next(self.db, active))
                self.assertTrue(await run_next(self.db, active))
                await asyncio.wait_for(both.wait(), timeout=3)
                self.assertFalse(await run_next(self.db, active))
                self.assertEqual([r["status"] for r in await session_runs(self.db, 1)], ["running", "running", "queued"])
            finally:
                release.set()
                await asyncio.gather(*active)
            self.assertTrue(await run_next(self.db))
        self.assertEqual(entered, [True, True, True])
        self.assertIn('"automatic_final_review": true', prompts[-1])
        self.assertIn('"finished_at":', prompts[-1])
        self.assertIn("Check both", prompts[-1])
        self.assertEqual([r["status"] for r in await session_runs(self.db, 1)], ["done"] * 3)

    async def test_run_excludes_other_workspace_writers_and_duplicate_provider(self):
        from backend.services.orchestrator.workflow import _conflicts
        def job(slug, read_only, path):
            return {"agent_slug": slug, "data": {"workspace": str(path), "division": {"read_only": read_only}}}
        running = job("codex", True, self.workspace)
        self.assertTrue(_conflicts(job("gemini", False, self.workspace), "gemini", running))
        self.assertTrue(_conflicts(job("gemini", False, self.workspace/"sub"), "gemini", running))
        self.assertTrue(_conflicts(job("codex", True, self.workspace), "codex", running))
        self.assertFalse(_conflicts(job("gemini", True, self.workspace), "gemini", running))

    async def test_project_switch_pins_chat_and_prevents_cross_project_send(self):
        from fastapi import HTTPException
        from backend.api.routes.workspace import open_project, ProjectSelection, projects
        from backend.api.routes.sessions import create_session
        from backend.api.routes.orchestrator import _prepare_chat_context
        from backend.database.models import SessionCreate, ChatRequest
        async def select(name):
            folder = self.workspace / name
            folder.mkdir()
            return await open_project(ProjectSelection(path=str(folder)), self.db, 1)
        first = await select("alpha")
        chat = await create_session(SessionCreate(user_id=1, title="New chat"), self.db, 1)
        second = await select("beta")
        self.assertEqual(chat.workspace_id, first["id"])
        _, ctx, _ = await _prepare_chat_context(ChatRequest(session_id=chat.id, message="Alpha only"), self.db, 1)
        self.assertEqual(ctx.workspace_path, first["path"])
        with self.assertRaises(HTTPException):
            await _prepare_chat_context(ChatRequest(session_id=chat.id, workspace_id=second["id"], message="wrong"), self.db, 1)
        _, other, _ = await _prepare_chat_context(ChatRequest(message="Beta only"), self.db, 1)
        self.assertEqual(other.workspace_path, second["path"])
        self.assertNotIn("Alpha only", str(other.history))
        chats = (await projects(self.db, 1))["chats"]
        self.assertEqual(next(c["title"] for c in chats if c["id"] == chat.id), "Alpha only")

    async def test_stream_owns_connection_after_dependency_closes(self):
        from backend.api.routes.orchestrator import chat_inference
        from backend.database.models import ChatRequest
        from backend.config import settings
        with patch.object(settings, "database_path", self.workspace / "queue.db"):
            async with aiosqlite.connect(self.workspace / "queue.db") as db:
                response = await chat_inference(ChatRequest(message="hi"), db, 1)
            events = [json.loads(line[6:]) async for line in response.body_iterator]
            self.assertEqual([e["type"] for e in events], ["start", "token", "done"])
            self.assertEqual(events[-1]["metadata"]["model"], "local-reply")

    def test_question_routing_and_evidence_scope(self):
        from backend.services.orchestrator.intent import is_quick_question
        from backend.services.orchestrator.workflow import _artifact_evidence
        self.assertTrue(is_quick_question("What is a mutex?"))
        self.assertFalse(is_quick_question("What is failing in this project?"))
        self.assertFalse(is_quick_question("Explain the file and fix it"))
        (self.workspace / "proof").write_bytes(b"OK")
        (self.workspace / "unrelated").write_bytes(b"private data")
        parents = [{"data":{"division":{"owns_files":["proof","unrelated","../other"]}}}]
        items = _artifact_evidence(self.workspace, parents, "Write OK")
        self.assertEqual(items[0]["exact_text_from_request"], "OK")
        self.assertFalse(items[2]["measured"])
        self.assertNotIn("private data", str(items))

    async def test_profiles_require_login_and_keep_usage_and_limits_separate(self):
        from backend.api.routes.onboarding import NewProfile, add_profile, verify_profile, account_list
        from backend.services.providers import accounts
        from backend.services.orchestrator.capacity import record_limit, worker_capacities
        from fastapi import HTTPException
        from backend.config import settings
        alias = accounts.identity("one@example.org")
        other = accounts.identity("two@example.org")
        self.assertNotEqual(alias, other)
        self.assertNotIn("one@", alias)
        created = await add_profile("codex", NewProfile(label="Other"), self.db, 1)
        key = created["profile"]
        with (patch.dict(accounts.active, {"codex":"default"}), patch.dict(accounts.identities, {}),
              patch.object(settings, "database_path", self.workspace / "queue.db"),
              patch.object(accounts, "probe", return_value=None) as probe,
              patch("backend.services.orchestrator.capacity.invalidate_capacity")):
            await record_limit(self.db, 1, "codex", None)
            await self.db.commit()
            with self.assertRaises(HTTPException):
                await verify_profile("codex", key, True, self.db, 1)
            self.assertEqual(accounts.profile_for("codex"), "default")
            probe.return_value = other
            with patch.dict(accounts.busy, {"codex":1}), self.assertRaises(HTTPException):
                await verify_profile("codex", key, True, self.db, 1)
            await verify_profile("codex", key, True, self.db, 1)
            self.assertEqual(accounts.profile_for("codex"), key)
            self.assertNotEqual((await worker_capacities(self.db,1))["codex"].band, "limited")
            await accounts.receipt("codex", key, other, "model", 17)
            await accounts.receipt("codex", "default", alias, "model", 22)
            rows = (await account_list(self.db, 1))["usage"]
            self.assertEqual({r["account"]:r["tokens"] for r in rows}, {alias:22, other:17})
            probe.return_value = alias
            await verify_profile("codex", "default", True, self.db, 1)
            self.assertEqual((await worker_capacities(self.db,1))["codex"].band, "limited")

    def test_answer_stream_only_releases_public_text(self):
        from backend.services.providers.cli_llm import _answer_delta
        def claude(kind):
            return json.dumps({"type":"stream_event", "event":{"type":"content_block_delta",
                               "delta":{"type":kind, "text":"hello"}}}).encode()
        self.assertEqual(_answer_delta("claude", claude("text_delta")), "hello")
        self.assertEqual(_answer_delta("claude", claude("thinking_delta")), "")
        self.assertEqual(_answer_delta("agy", b'{"event":"step_update","step_update":{"step_type":"tool","text_delta":"private"}}'), "")
        self.assertEqual(_answer_delta("agy", b'{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"hi"}}'), "hi")

    async def enqueue_chain(self):
        context = SharedContext(session_id=1, workspace_path=str(self.workspace))
        context.append_history("user", "Earlier conversation")
        metadata = {"divisions": [
            {"short": "gemini", "task": "Use the recorded output", "depends_on": ["codex"]},
            {"short": "codex", "task": "Generate an identifier"},
        ]}
        await enqueue_plan(self.db, 1, 52, metadata, context)
        await self.db.commit()

    async def test_dependent_agent_waits_and_receives_saved_context(self):
        await self.enqueue_chain()
        async def run_first(prompt, workspace, model, effort, *, read_only, on_activity):
            on_activity("Model turn started")
            runs = await session_runs(self.db, 1)
            states = {run["agent"]: run["status"] for run in runs}
            self.assertEqual(states, {"gemini": "queued", "codex": "running"})
            self.assertEqual(runs[1]["attempts"][0]["activity"][0]["label"], "Model turn started")
            return CompletionResult('{"status":"done","summary":"QMVKT"}', "codex-test", "codex-cli")

        codex = AsyncMock(side_effect=run_first)
        gemini = AsyncMock(return_value=CompletionResult(
            '{"status":"done","summary":"VERIFIED QMVKT"}', "gemini-test", "gemini-cli"
        ))
        with patch.object(WORKERS["codex"], "run_task", codex), patch.object(WORKERS["gemini"], "run_task", gemini):
            self.assertTrue(await run_next(self.db))
            gemini.assert_not_awaited()
            self.assertTrue(await run_next(self.db))
            self.assertFalse(await run_next(self.db))

        prompt = gemini.await_args.args[0]
        self.assertIn("QMVKT", prompt)
        self.assertIn("Earlier conversation", prompt)
        second, first = await session_runs(self.db, 1)
        self.assertEqual((first["status"], second["status"]), ("done", "done"))
        self.assertEqual(first["attempts"][0]["activity"][0]["label"], "Model turn started")
        self.assertLessEqual(first["finished_at"], second["started_at"])

    async def test_blocked_report_prevents_dependent_agent_from_starting(self):
        await self.enqueue_chain()
        codex = AsyncMock(return_value=CompletionResult(
            json.dumps({"status": "blocked", "summary": "Required file is missing."}),
            "codex-test", "codex-cli",
        ))
        gemini = AsyncMock()
        with patch.object(WORKERS["codex"], "run_task", codex), patch.object(WORKERS["gemini"], "run_task", gemini):
            await run_next(self.db)
            await run_next(self.db)
            gemini.assert_not_awaited()

        second, first = await session_runs(self.db, 1)
        self.assertEqual((first["status"], second["status"]), ("failed", "failed"))
        self.assertEqual(first["output"], "Required file is missing.")
        self.assertIn("Prerequisite failed", second["error"])
        self.assertIsNone(second["started_at"])


    async def test_planner_reports_test_write_conflict_without_double_billing(self):
        from backend.services.orchestrator.core import OrchestratorEngine
        from backend.services.orchestrator.router import RoutingDecision
        from backend.services.providers.base import ProviderHealth, ProviderHealthStatus
        engine = OrchestratorEngine()
        ctx = SharedContext(1, str(self.workspace), "Build a game and write tests")
        bad = json.dumps({"divisions": [{"role": "testing", "task": "Write tests", "short": "codex",
                                         "owns_files": ["game.test.js"], "independent_review": True}]})
        with (patch.object(WORKERS["codex"], "resolve_binary", return_value="codex"),
              patch.object(engine.router, "health_check_all", return_value=[
                  ProviderHealth("codex-cli", ProviderHealthStatus.HEALTHY)]),
              patch("backend.services.orchestrator.core.schedule_capacity_refresh"),
              patch.object(engine.router, "complete_with_fallback", return_value=(
                  CompletionResult(bad, "sol", "codex-cli", tokens_used=200, raw={"reported_tokens": 200}),
                  RoutingDecision("codex-cli", "sol", "test"),
              )) as complete):
            plan = await engine.run(self.db, 1, ctx, mode="team")
        self.assertFalse(plan.divisions)
        self.assertEqual(complete.await_count, 2)
        self.assertIn("independent_review=false", complete.await_args.args[1][-1].content)
        self.assertEqual(sum(p["reported_tokens"] for p in plan.metadata["rejected_planners"]), 400)
        self.assertIsNone(plan.metadata.get("reported_tokens"))
        self.assertIsNone(plan.provider_id)

    async def test_plan_only_skips_workspace_dispatch_and_keeps_guidance(self):
        from backend.services.orchestrator.core import OrchestratorEngine
        from backend.services.orchestrator.router import RoutingDecision
        engine = OrchestratorEngine()
        ctx = SharedContext(session_id=1, workspace_path=str(self.workspace),user_message="Implement a search box")
        ctx.task_state["instructions"] = "Keep the interface keyboard accessible"
        ctx.append_history("user",ctx.user_message)
        with (patch.object(engine.router,"complete_with_fallback",return_value=(
                CompletionResult("1. Review 2. Implement", "example","codex-cli"),
                RoutingDecision("codex-cli","example","test"),
              )) as complete, patch("backend.services.orchestrator.core.schedule_capacity_refresh")):
            plan = await engine.run(self.db,1,ctx,mode="plan")
        self.assertFalse(plan.divisions)
        self.assertEqual(plan.metadata["mode"],"plan")
        prompt = " ".join(m.content for m in complete.await_args.args[1])
        self.assertIn("Do not execute",prompt)
        self.assertEqual(prompt.count(ctx.task_state["instructions"]),1)

    async def test_concurrent_invocations_do_not_share_approved_profile(self):
        from backend.services.providers import accounts, cli_llm
        from backend.config import settings
        backup = "b"*32
        overlap = asyncio.Event()
        environments = {}
        async def cli(argv,binary,**kwargs):
            if "login" in argv:
                return 0, "Logged in using ChatGPT", ""
            if "sandbox" in argv:
                return 0, "ORCHESTRATOR_OK", ""
            key = kwargs["prompt"]
            if environments:
                overlap.set()
            environments[key]=cli_llm.build_subscription_env(binary).get("CODEX_HOME")
            await asyncio.wait_for(overlap.wait(),3)
            return 0, json.dumps({"type":"item.completed","item":{"type":"agent_message","text":"ok"}})+"\n"+json.dumps({"type":"turn.completed","usage":{"input_tokens":4,"output_tokens":1}}),""
        async def run(label,choice=None):
            with accounts.for_request("codex",choice):
                return await WORKERS["codex"].run_task(label,str(self.workspace),read_only=True)
        default=cli_llm.build_subscription_env("codex").get("CODEX_HOME")
        with (patch.object(cli_llm,"run_cli",side_effect=cli),
              patch.object(WORKERS["codex"],"resolve_binary",return_value="codex"),
              patch.object(WORKERS["codex"],"_auth_lock",asyncio.Lock()),
              patch.object(WORKERS["codex"],"_auth_cache",None,create=True),
              patch.object(settings,"database_path",self.workspace/"queue.db"),
              patch.object(accounts,"verify",side_effect=lambda slug,p:p)):
            first,second = await asyncio.gather(run("primary"),run("resumed",{"account":backup,"profile":backup}))
        self.assertEqual(environments["primary"],default)
        self.assertTrue(environments["resumed"].endswith(backup))
        self.assertEqual([r.raw["profile"] for r in (first,second)],["default",backup])
        self.assertEqual({tuple(r) for r in await self.db.execute_fetchall("select profile,tokens from cli_usage_receipts")},{("default",5),(backup,5)})

    async def test_project_instructions_are_saved_once_and_isolated(self):
        from backend.api.routes.workspace import save_instructions, ProjectInstructions, open_project, ProjectSelection
        from backend.api.routes.orchestrator import _prepare_chat_context
        from backend.database.models import ChatRequest
        alpha = await open_project(ProjectSelection(path=str(self.workspace)), self.db, 1)
        await save_instructions(alpha["id"], ProjectInstructions(text="Use pnpm"), self.db, 1)
        _,ctx,_ = await _prepare_chat_context(ChatRequest(message="Review", workspace_id=alpha["id"]), self.db, 1)
        for i in range(20):
            ctx.append_history("assistant","x"*6000)
        ctx.append_history("user","Review")
        brief = ctx.brief(5,exclude_request=True,worker=True)
        self.assertEqual(sum("Use pnpm" in m.content for m in brief),1)
        self.assertFalse(any(m.content=="Review" for m in brief))
        self.assertTrue(all(len(m.content)<=3000 for m in brief))
        folder = self.workspace/"beta"
        folder.mkdir()
        beta = await open_project(ProjectSelection(path=str(folder)), self.db, 1)
        _,ctx,_ = await _prepare_chat_context(ChatRequest(message="Check", workspace_id=beta["id"]), self.db, 1)
        self.assertNotIn("instructions",ctx.task_state)

    async def test_preflight_quota_and_duplicate_accounts(self):
        from backend.services.orchestrator import switching
        from backend.services.providers import accounts
        await self._add_alternate()
        await self.enqueue_chain()
        caps = {"codex":Capacity(0, source="Codex account"),"gemini":Capacity(1)}
        with (patch.object(accounts,"verify",return_value="same"),
              patch.object(switching,"_codex_request",return_value={})):
            self.assertIsNone(await switching.offer(self.db,1,"codex",1,"Task"))
        with (patch.object(accounts,"verify",side_effect=lambda slug,p:p),
              patch.object(switching,"_codex_request",return_value={}),
              patch("backend.services.orchestrator.workflow.worker_capacities",return_value=caps)):
            await run_next(self.db)
            self.assertEqual(len(await switching.pending(self.db,1)),1)
            self.assertFalse(await run_next(self.db))

    async def _add_alternate(self):
        await self.db.execute("INSERT INTO cli_profiles VALUES('codex',?,'Backup',0)", ("b"*32,))
        await self.db.commit()

    async def test_consent_waits_resumes_exact_worker_and_keeps_default(self):
        from backend.services.orchestrator import switching
        from backend.services.providers import accounts
        from fastapi import HTTPException
        await self._add_alternate()
        await self.enqueue_chain()
        calls = []
        async def worker(prompt, *args, **kwargs):
            calls.append((accounts.profile_for("codex"), prompt))
            if len(calls) == 1:
                raise ProviderLimitError("quota", partial="checkpoint-82")
            return CompletionResult('{"status":"done","summary":"restored"}', "m", "codex-cli")
        async def verify(slug,profile):
            return "Primary" if profile=="default" else "Backup"
        with (patch.object(WORKERS["codex"],"run_task",side_effect=worker),
              patch.object(accounts,"verify",side_effect=verify),
              patch.object(switching,"_codex_request",return_value={})):
            await run_next(self.db)
            ticket, = await switching.pending(self.db,1)
            self.assertEqual(await switching.pending(self.db,2),[])
            self.assertFalse(await run_next(self.db))
            self.assertEqual(len(calls),1)
            with self.assertRaises(HTTPException):
                await switching.decide(self.db,1,ticket["id"],"forged")
            with patch.object(accounts,"verify",return_value="Changed"):
                with self.assertRaises(HTTPException):
                    await switching.decide(self.db,1,ticket["id"],"b"*32)
            await switching.decide(self.db,1,ticket["id"],"b"*32)
            with self.assertRaises(HTTPException):
                await switching.decide(self.db,1,ticket["id"],"b"*32)
            await run_next(self.db)
            self.assertEqual([c[0] for c in calls],["default","b"*32])
            self.assertIn("Earlier conversation",calls[1][1])
            self.assertIn("checkpoint-82",calls[1][1])
            self.assertEqual(accounts.profile_for("codex"),"default")
            self.assertEqual((await session_runs(self.db,1))[1]["status"],"done")

    async def test_decline_never_executes_another_account(self):
        from backend.services.orchestrator import switching
        from backend.services.providers import accounts
        await self._add_alternate()
        await self.enqueue_chain()
        with (patch.object(accounts,"verify",side_effect=lambda slug,p:p),
              patch.object(switching,"_codex_request",return_value={}),
              patch.object(WORKERS["codex"],"run_task",side_effect=ProviderLimitError("quota")) as worker):
            await run_next(self.db)
            ticket, = await switching.pending(self.db,1)
            await switching.decide(self.db,1,ticket["id"],None)
            await run_next(self.db)
            self.assertEqual(worker.await_count,1)
            self.assertEqual([r["status"] for r in await session_runs(self.db,1)],["failed","failed"])

    async def test_streamed_answer_uses_scoped_approval(self):
        from backend.services.orchestrator import switching
        from backend.services.orchestrator.router import ProviderRouter
        from backend.services.providers.base import ProviderConfig
        from backend.services.providers import accounts
        await self._add_alternate()
        router = ProviderRouter()
        worker = router.registry.get("codex-cli")
        calls = []
        async def respond(cfg,req):
            calls.append(accounts.profile_for("codex"))
            if len(calls)==1:
                raise ProviderLimitError("quota")
            return CompletionResult("answer", "m", "codex-cli")
        config = ProviderConfig("codex-cli","Codex",extra={"cli_subscription":True})
        ready = asyncio.Event()
        with (patch.object(accounts,"verify",side_effect=lambda slug,p:p),
              patch.object(switching,"_codex_request",return_value={}),
              patch.object(worker,"is_configured",return_value=True),
              patch.object(worker,"complete",side_effect=respond)):
            task = asyncio.create_task(router.complete_with_fallback(
                [config],[],quick=True,session_id=1,db=self.db,user_id=1,
                on_activity=lambda label:ready.set() if "Quota" in label else None))
            await asyncio.wait_for(ready.wait(),3)
            ticket, = await switching.pending(self.db,1)
            self.assertEqual(calls,["default"])
            await switching.decide(self.db,1,ticket["id"],"b"*32)
            result,_ = await asyncio.wait_for(task,3)
            self.assertEqual(result.content,"answer")
            self.assertEqual(calls,["default","b"*32])
            self.assertEqual(await switching.pending(self.db,1),[])

    async def test_rate_limit_continues_same_task_with_checkpoint_and_unlocks_dependency(self):
        await self.db.execute("UPDATE providers SET is_enabled = 1 WHERE name = 'claude'")
        await self.db.commit()
        await self.enqueue_chain()
        codex = AsyncMock(side_effect=ProviderLimitError("Provider quota reached.", partial="Saved checkpoint FZJQK"))
        claude = AsyncMock(return_value=CompletionResult(
            '{"status":"done","summary":"Continued checkpoint FZJQK"}', "claude-test", "claude-cli",
        ))
        gemini = AsyncMock(return_value=CompletionResult(
            '{"status":"done","summary":"Verified output FZJQK"}', "gemini-test", "gemini-cli",
        ))
        with (
            patch.object(WORKERS["codex"], "run_task", codex),
            patch.object(WORKERS["claude"], "run_task", claude),
            patch.object(WORKERS["gemini"], "run_task", gemini),
            patch("backend.services.orchestrator.workflow._verified_worker", return_value=True),
            patch("backend.services.orchestrator.workflow._workspace_checkpoint", return_value=" M planned.py"),
            patch("backend.services.orchestrator.workflow.rank_team", side_effect=lambda slugs, *_: sorted(slugs)),
        ):
            await run_next(self.db)
            downstream, original = await session_runs(self.db, 1)
            self.assertEqual((downstream["status"], original["status"]), ("queued", "queued"))
            self.assertEqual(original["attempts"][0]["status"], "quota")
            self.assertEqual(original["execution_id"], "workflow:52:1")
            await run_next(self.db)
            gemini.assert_not_awaited()
            await run_next(self.db)
        self.assertIn("Saved checkpoint FZJQK", claude.await_args.args[0])
        self.assertIn("planned.py", claude.await_args.args[0])
        self.assertIn("Continued checkpoint FZJQK", gemini.await_args.args[0])
        downstream, original = await session_runs(self.db, 1)
        self.assertEqual(original["agent"], "claude")
        self.assertEqual([(a["agent"], a["status"]) for a in original["attempts"]], [("codex", "quota"), ("claude", "done")])
        self.assertEqual(downstream["status"], "done")

    async def test_waits_for_capacity_without_starting_dependents(self):
        await self.enqueue_chain()
        retry = int(time.time()) + 360
        blocked = {"codex": Capacity(0, retry, "provider limit"), "gemini": Capacity(0, retry, "provider limit")}
        with patch("backend.services.orchestrator.workflow.worker_capacities", return_value=blocked):
            self.assertTrue(await run_next(self.db))
            self.assertFalse(await run_next(self.db))
        downstream, original = await session_runs(self.db, 1)
        self.assertEqual((original["status"], original["wait_until"]), ("waiting", retry))
        self.assertEqual(downstream["status"], "queued")
        self.assertIsNone(downstream["started_at"])

    async def test_read_only_worker_handoff_on_missing_final_answer(self):
        context = SharedContext(session_id=1, workspace_path=str(self.workspace))
        await enqueue_plan(self.db, 1, 53, {"divisions": [
            {"short": "gemini", "task_id": "review-ui", "task": "Review the UI", "read_only": True},
        ]}, context)
        await self.db.commit()
        gemini = AsyncMock(side_effect=ProviderResponseError("No final answer"))
        codex = AsyncMock(return_value=CompletionResult('{"status":"done","summary":"UI reviewed"}', "sol", "codex-cli"))
        with (
            patch.object(WORKERS["gemini"], "run_task", gemini),
            patch.object(WORKERS["codex"], "run_task", codex),
            patch("backend.services.orchestrator.workflow._verified_worker", return_value=True),
            patch("backend.services.orchestrator.workflow.worker_capacities", return_value={"gemini": Capacity(0.8), "codex": Capacity(0.8)}),
        ):
            await run_next(self.db)
            self.assertEqual((await session_runs(self.db, 1))[0]["status"], "queued")
            await run_next(self.db)
        self.assertTrue(gemini.await_args.kwargs["read_only"])
        self.assertTrue(codex.await_args.kwargs["read_only"])
        run, = await session_runs(self.db, 1)
        self.assertEqual(run["status"], "done")
        self.assertEqual([(a["agent"], a["status"]) for a in run["attempts"]], [("gemini", "failed"), ("codex", "done")])


class TeamPlanTests(unittest.TestCase):
    def test_critical_work_uses_available_capacity_and_independent_reviewer(self):
        agents = {"claude": "Claude", "codex": "Codex", "gemini": "Antigravity"}
        capacities = {"claude": Capacity(0.08), "codex": Capacity(0.9), "gemini": Capacity(0.75)}
        implementation = TaskDivision("Claude", "claude", "Implement behavior", task_id="build",
                                      role="implementation", priority="critical", effort="large")
        review = TaskDivision("Codex", "codex", "Run independent checks", task_id="check", role="review",
                              depends_on=["build"], independent_review=True)
        prepare_team([implementation, review], agents, capacities)
        self.assertIn(implementation.short, {"codex", "gemini"})
        self.assertNotEqual(implementation.short, review.short)
        self.assertEqual(review.depends_on, ["build"])
        self.assertTrue(fits(capacities["claude"], "small", "normal"))
        self.assertFalse(fits(capacities["claude"], "medium", "normal"))

    def test_review_of_everyone_s_work_goes_to_who_built_least(self):
        # Every connected worker built part of what is reviewed. The plan still runs.
        agents = {"codex": "Codex"}
        build = TaskDivision("Codex", "codex", "Build", task_id="build", role="implementation", owns_files=["a.py"])
        review = TaskDivision("Codex", "codex", "Check", task_id="check", role="testing",
                              depends_on=["build"], independent_review=True)
        prepare_team([build, review], agents, {})
        self.assertEqual(review.short, "codex")

    def budget_plan(self):
        """The plan a live planner made for two features with their tests."""
        T = TaskDivision
        return [
            T("Codex", "codex", "Create export.py", task_id="export-impl", owns_files=["export.py"]),
            T("Claude", "claude", "Create report.py", task_id="report-impl", owns_files=["report.py"]),
            T("Claude", "claude", "Write test_export.py covering export.py", task_id="export-tests",
              role="testing", owns_files=["test_export.py"], reads_files=["export.py", "budget.py"], parallel_group=1),
            T("Codex", "codex", "Write test_report.py for report.py", task_id="report-tests",
              role="testing", owns_files=["test_report.py"], parallel_group=1),
            T("Codex", "codex", "Run the full test suite once and report the results", task_id="run-all-tests",
              role="testing", read_only=True, parallel_group=2),
        ]

    def test_test_tasks_wait_only_for_the_work_they_test(self):
        plan = self.budget_plan()
        prepare_team(plan, {"claude": "Claude", "codex": "Codex"}, {})
        tasks = {d.task_id: d for d in plan}
        self.assertEqual(tasks["export-tests"].depends_on, ["export-impl"])
        self.assertEqual(tasks["report-tests"].depends_on, ["report-impl"])
        self.assertEqual({d.parallel_group for d in plan}, {0})
        # The suite run still waits for everything before it.
        self.assertEqual(len(tasks["run-all-tests"].depends_on), 4)

    def test_a_task_that_only_runs_the_tests_is_left_to_orchestrator(self):
        from backend.services.orchestrator.team import creates_tests, drop_test_runs
        plan = self.budget_plan()
        prepare_team(plan, {"claude": "Claude", "codex": "Codex"}, {})
        self.assertTrue(creates_tests(plan))
        dropped = drop_test_runs(plan)
        self.assertEqual([d.task_id for d in dropped], ["run-all-tests"])
        self.assertNotIn("run-all-tests", [d.task_id for d in plan])
        # A read-only review that names tests is kept.
        review = TaskDivision("Codex", "codex", "Review the tests for missing cases", task_id="check",
                              role="review", read_only=True, depends_on=["export-tests"])
        self.assertEqual(drop_test_runs([*plan, review]), [])

    def test_rejects_cycle_and_shared_write_paths(self):
        agents = {"codex": "Codex", "gemini": "Antigravity"}
        tasks = [
            TaskDivision("Codex", "codex", "One", task_id="first", depends_on=["second"]),
            TaskDivision("Antigravity", "gemini", "Two", task_id="second", depends_on=["first"]),
        ]
        with self.assertRaisesRegex(InvalidTeamPlan, "cycle"):
            prepare_team(tasks, agents, {})
        tasks[0].owns_files = ["src/Run.py"]
        tasks[1].owns_files = ["src/run.py"]
        with self.assertRaisesRegex(InvalidTeamPlan, "same file"):
            prepare_team(tasks, agents, {})

    def test_quota_parsers_use_tightest_window_and_ignore_normal_output(self):
        from datetime import datetime, timezone
        now = int(time.time())
        sample = _codex_snapshot({"rateLimits": {
            "primary": {"usedPercent": 20, "resetsAt": now + 900},
            "secondary": {"usedPercent": 98, "resetsAt": now + 1500},
        }})
        self.assertEqual(sample.band, "low")
        self.assertEqual(sample.retry_at, now + 1500)
        date = datetime.fromtimestamp(now + 1000, timezone.utc).isoformat()
        agy = _antigravity_snapshot(f"Gemini Models\tWeekly Limit Remaining\t12%\t{date}")
        self.assertEqual(agy.band, "low")
        regular = json.dumps({"type": "item.completed", "item": {"type": "agent_message", "text": "quota exceeded"}})
        self.assertIsNone(_limit_error("codex", regular, "", failed_exit=False))
        limited = json.dumps({"type": "turn.failed", "error": {"message": "usage_limit_reached"}})
        self.assertIsInstance(_limit_error("codex", regular + "\n" + limited, "", failed_exit=True), ProviderLimitError)
