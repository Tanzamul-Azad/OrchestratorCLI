import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import aiosqlite
from fastapi import HTTPException

from backend.api.routes.orchestrator import BudgetDecision, budget_decision, task_activity
from backend.database.init_db import init_database
from backend.services.orchestrator.capacity import Capacity
from backend.services.orchestrator.context import SharedContext
from backend.services.orchestrator.isolated import StagedEdit, eligible, independent
from backend.services.orchestrator.messages import OrchestratorPlan, TaskDivision
from backend.services.orchestrator.policy import Policy, Route, budget_check, spent_tokens, narrow_edit
from backend.services.orchestrator.team import prepare_team
from backend.services.orchestrator.workflow import WORKERS, enqueue_plan, run_next, session_runs, _selected_model
from backend.services.providers.base import CompletionResult


class TeamTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        path = self.root / "queue.db"
        init_database(str(path))
        self.db = await aiosqlite.connect(path)
        self.addAsyncCleanup(self.db.close)
        self.db.row_factory = aiosqlite.Row
        await self.db.execute("INSERT INTO sessions (id,user_id,title) VALUES (1,1,'Test')")
        await self.db.execute("UPDATE providers SET is_enabled=1 WHERE name IN ('codex','gemini')")
        await self.db.commit()

    async def queue(self, divisions, policy, message=7):
        ctx = SharedContext(1, str(self.root), "Test the project")
        ctx.task_state.update(policy=policy, instructions="Keep reference GT-33")
        meta = OrchestratorPlan("Plan", divisions=divisions).to_metadata_dict()
        await enqueue_plan(self.db, 1, message, meta, ctx)
        await self.db.commit()
        return meta

    async def test_budget_persists_and_approval_is_one_use(self):
        d = TaskDivision("Codex","codex","Read",task_id="read",read_only=True)
        await self.queue([d],Policy(budget=500))
        response = CompletionResult('{"status":"done","summary":"ok"}',"sol","codex-cli")
        with patch.object(WORKERS["codex"], "run_task", return_value=response) as worker:
            self.assertTrue(await run_next(self.db))
            self.assertFalse(await run_next(self.db))
            worker.assert_not_called()
            job = (await task_activity(self.db,1))["jobs"][0]
            self.assertGreater(job["hold"]["proposed"],500)
            with self.assertRaises(HTTPException):
                await budget_decision(job["id"],BudgetDecision(resume=True),self.db,2)
            await budget_decision(job["id"],BudgetDecision(resume=True),self.db,1)
            with self.assertRaises(HTTPException):
                await budget_decision(job["id"],BudgetDecision(resume=True),self.db,1)
            self.assertTrue(await run_next(self.db))
            self.assertEqual(worker.await_count,1)
            self.assertEqual(worker.await_args.args[0].count("GT-33"),1)
            await self.queue([d],Policy(budget=500),message=9)
            await run_next(self.db)
            job = (await task_activity(self.db,1))["jobs"][0]
            await budget_decision(job["id"],BudgetDecision(resume=False),self.db,1)
            self.assertFalse(await run_next(self.db))
            self.assertEqual(worker.await_count,1)

    def test_reservations_and_spike(self):
        job={"data":{"budget":100000,"estimate":50000,"planner_spend":12000}}
        other={"data":{"estimate":45000,"attempts":[{"status":"running"}]}}
        self.assertEqual(budget_check(job,[job,other])["proposed"],107000)
        other["data"]["attempts"]=[{"reported_tokens":95000}]
        job["data"]["budget"]=300000
        self.assertTrue(budget_check(job,[other])["spike"])

    def test_cached_reads_count_at_a_tenth(self):
        # A small Claude edit: 237,694 reported, of which 200,150 were cached re-reads.
        attempt={"reported_tokens":237694,"cli_usage":{"cached_input_tokens":200150}}
        self.assertEqual(spent_tokens(attempt),57559)
        self.assertEqual(spent_tokens({"reported_tokens":1000}),1000)
        self.assertIsNone(spent_tokens({"status":"running"}))
        job={"data":{"budget":200000,"estimate":56000,"planner_spend":0}}
        done={"data":{"estimate":56661,"attempts":[attempt]}}
        self.assertIsNone(budget_check(job,[done]))
        done["data"]["attempts"]=[{"reported_tokens":237694}]
        self.assertIsNotNone(budget_check(job,[done]))

    def test_planner_final_review_is_not_duplicated(self):
        from backend.services.orchestrator.team import add_final_review, redundant_final_reviews
        d = lambda tid, role="implementation", after=(), **kw: TaskDivision("", "codex", tid, task_id=tid, role=role,
                                                                             depends_on=list(after), **kw)
        plan = [d("export-impl"), d("report-impl"), d("export-tests", "testing", ["export-impl"]),
                d("report-tests", "testing", ["report-impl"]),
                d("final-review", "review", ["export-tests", "report-tests"], read_only=True)]
        agents = {"codex": "Codex", "claude": "Claude"}
        add_final_review(plan, agents, {}, "claude-cli")
        self.assertEqual([x.task_id for x in plan],
                         ["export-impl", "report-impl", "export-tests", "report-tests", "leader-review"])
        # A review the user asked for on its own, or one other work depends on, stays.
        self.assertEqual(redundant_final_reviews([d("review", "review", read_only=True)]), [])
        kept = [d("audit", "review", read_only=True), d("fix", "debugging", ["audit"])]
        self.assertEqual(redundant_final_reviews(kept), [])
        partial = [d("a"), d("b"), d("check-a", "review", ["a"], read_only=True)]
        self.assertEqual(redundant_final_reviews(partial), [])

    def test_distinct_models_and_learning(self):
        ds=[TaskDivision("","gemini","work",task_id=r,role=r) for r in ("design","architecture","debugging")]
        policy=Policy(routes={"design":Route(agent="claude",model="sonnet"),
                              "architecture":Route(agent="claude",model="opus")})
        agents={"codex":"Codex","claude":"Claude","gemini":"Google"}
        options=dict(policy=policy,stats={("debugging","medium",False,"codex","sol"):[4,4,[300,340]]},
                     models={"claude":["sonnet","opus"],"codex":["sol"]})
        prepare_team(ds,agents,{},**options)
        self.assertEqual([_selected_model({"division":vars(d)},d.short) for d in ds],["sonnet","opus","sol"])
        self.assertIsNone(_selected_model({"division":vars(ds[0])},"codex"))
        d=TaskDivision("","gemini","layout",role="design")
        prepare_team([d],agents,{"claude":Capacity(0)},**options)
        self.assertNotEqual(d.short,"claude")

    async def test_isolated_parallel_writes(self):
        ds=[]
        for name, agent in [("a.js","codex"),("b.js","gemini")]:
            (self.root/name).write_text("before")
            ds.append(TaskDivision(agent,agent,name,task_id=agent,owns_files=[name]))
        await self.queue(ds, Policy(isolated=True))
        release=asyncio.Event()
        active={}
        dirs=[]
        async def worker(prompt, workspace, *args, **kwargs):
            directory=Path(workspace)
            dirs.append(directory)
            self.assertNotEqual(self.root,directory)
            self.assertEqual(len(list(directory.iterdir())),1)
            next(directory.iterdir()).write_text("after")
            if len(dirs)==2:
                release.set()
            await asyncio.wait_for(release.wait(),3)
            target = next(directory.iterdir())
            report = json.dumps({"status":"done","summary": f"Updated [{target.name}]({target.as_uri()})"})
            return CompletionResult(report,"model","codex-cli",raw={})
        with (patch.object(WORKERS["codex"],"run_task",side_effect=worker),
              patch.object(WORKERS["gemini"],"run_task",side_effect=worker)):
            self.assertTrue(await run_next(self.db,active))
            self.assertTrue(await run_next(self.db,active))
            await asyncio.gather(*active)
        runs = await session_runs(self.db, 1)
        self.assertEqual([r["status"] for r in runs],["done","done"])
        self.assertEqual({r["output"] for r in runs}, {"Updated `a.js`", "Updated `b.js`"})
        self.assertTrue(all((self.root/name).read_text()=="after" for name in ["a.js","b.js"]))
        self.assertEqual(len(set(dirs)),2)
        self.assertFalse(any(d.exists() for d in dirs))

    async def test_empty_report_discards_staged_write_and_routes_once_with_receipts(self):
        ds = [TaskDivision(name, name, "Create " + target, task_id=name, owns_files=[target])
              for name, target in [("gemini", "ui.js"), ("codex", "logic.js")]]
        await self.db.execute("UPDATE providers SET is_enabled=0 WHERE name='claude'")
        await self.queue(ds, Policy(isolated=True))
        async def incomplete(prompt, directory, *args, **kwargs):
            (Path(directory) / "ui.js").write_text("unfinished")
            return CompletionResult("", "carbon", "gemini-cli", raw={"reported_tokens": 71})
        async def recover(prompt, directory, *args, **kwargs):
            self.assertEqual((Path(directory) / "ui.js").read_bytes(), b"")
            self.assertIn("GT-33", prompt)
            (Path(directory) / "ui.js").write_text("verified")
            return CompletionResult('{"status":"done","summary":"verified"}', "sol", "codex-cli",
                                    raw={"reported_tokens": 27})
        with (patch.object(WORKERS["gemini"], "run_task", side_effect=incomplete),
              patch.object(WORKERS["codex"], "run_task", side_effect=recover),
              patch("backend.services.orchestrator.workflow._verified_worker", return_value=True)):
            self.assertTrue(await run_next(self.db))
            self.assertFalse((self.root / "ui.js").exists())
            self.assertTrue(await run_next(self.db))
        attempts = (await session_runs(self.db, 1))[0]["attempts"]
        self.assertEqual([a["reported_tokens"] for a in attempts], [71, 27], attempts[1].get("reason"))
        self.assertEqual(attempts[1]["routed_from"], "gemini")
        self.assertGreater(attempts[1]["prompt_chars"], 0)
        self.assertEqual((self.root / "ui.js").read_text(), "verified")

    def test_share_only_new_named_unchanged_files_for_the_current_stage(self):
        from backend.services.orchestrator.economy import shared_sources
        data = {"division": {"isolated": True, "owns_files": ["game.js"]}}
        parent = {"status": "done", "data": data}
        stage = {"role": "testing", "reads_files": ["game.js"]}
        def sources(request="Create game.js", task=stage):
            return shared_sources(self.root, request, task, [parent])
        with tempfile.TemporaryDirectory() as folder:
            writer = StagedEdit(self.root, folder, data["division"])
            (Path(folder) / "game.js").write_text("const x = 42")
            writer.publish()
            self.assertFalse(sources())
            data["created_digest"] = writer.created_digest
        self.assertIn("const x = 42", sources()["game.js"])
        self.assertFalse(sources("Create src/game.js"))
        self.assertFalse(sources("Create game.js but do not share it"))
        self.assertFalse(sources(task={"role": "testing", "reads_files": []}))
        self.assertFalse(sources(task={"role": "design", "reads_files": ["game.js"]}))
        self.assertIn("game.js", sources(task={"task_id": "leader-review"}))
        tester = {"status": "done", "data": {"division": {"role": "testing"},
                  "verified_inputs": {"game.js": data["created_digest"]}}}
        self.assertFalse(shared_sources(self.root, "Create game.js", {"task_id": "leader-review"}, [parent, tester]))
        (self.root / "game.js").write_text("updated")
        self.assertFalse(sources())

    def test_review_measures_mixed_newlines_without_sending_source(self):
        from backend.services.orchestrator.workflow import _artifact_evidence
        (self.root / "index.html").write_bytes(b"one\r\n\ntwo\nend")
        parent = {"data": {"division": {"owns_files": ["index.html"]}}}
        row, = _artifact_evidence(self.root, [parent], "Check line count")
        self.assertEqual(row["lines"], 4)
        self.assertNotIn("one", json.dumps(row))

    def test_create_without_clobbering_a_concurrent_file(self):
        for race in (False, True):
            name = f"new-{race}.js"
            with tempfile.TemporaryDirectory() as folder:
                stage = StagedEdit(self.root, folder, {"owns_files": [name]})
                self.assertEqual((Path(folder) / name).read_bytes(), b"")
                self.assertFalse((self.root / name).exists())
                with self.assertRaises(ValueError):
                    stage.publish()
                (Path(folder) / name).write_text("worker")
                if race:
                    (self.root / name).write_text("user")
                    with self.assertRaises(FileExistsError):
                        stage.publish()
                else:
                    self.assertTrue(stage.publish())
            self.assertEqual((self.root / name).read_text(), "user" if race else "worker")

    def test_conflict_leaves_local_file_intact(self):
        (self.root/"a.js").write_text("first")
        d={"owns_files":["a.js"]}
        self.assertFalse(eligible({"owns_files":["../a.js"]}))
        self.assertFalse(independent(d,{"reads_files":["A.js"]}))
        with tempfile.TemporaryDirectory() as folder:
            stage=StagedEdit(self.root,folder,d)
            (Path(folder)/"a.js").write_text("model edit")
            (self.root/"a.js").write_text("user edit")
            with self.assertRaises(ValueError):
                stage.publish()
        self.assertEqual((self.root/"a.js").read_text(),"user edit")

    def test_fast_path_stays_narrow(self):
        self.assertEqual(narrow_edit("Fix src/cart.js correctly. Change only src/cart.js."),("src/cart.js","debugging"))
        for text in ("Fix cart.js for production. Change only cart.js.", "Fix cart.js. Change only b.js.",
                     "Fix cart.js and deploy", "Plan changes", "Fix ../a.js. Change only ../a.js."):
            self.assertIsNone(narrow_edit(text))


    async def test_repeated_failure_requires_confirmation(self):
        d = TaskDivision("Codex","codex","Work",task_id="task")
        response = CompletionResult('{"status":"blocked","summary":"missing tests"}',"sol","codex-cli")
        with patch.object(WORKERS["codex"], "run_task", return_value=response) as worker:
            for mid in (11,12,13):
                await self.queue([d], Policy(budget=0), message=mid)
                await run_next(self.db)
            self.assertEqual(worker.await_count,2)
            job = (await task_activity(self.db,1))["jobs"][0]
            self.assertTrue(job["hold"]["repeat"])

    async def test_project_memory_and_planner_guard(self):
        from backend.api.routes.workspace import ProjectSelection, open_project, save_team, TeamSettings
        from backend.api.routes.orchestrator import _prepare_chat_context, _plan_chat_request
        from backend.database.models import ChatRequest
        from backend.services.orchestrator.core import OrchestratorEngine
        project = await open_project(ProjectSelection(path=str(self.root)),self.db,1)
        policy = TeamSettings(instructions="Test with npm",decisions="Use SQLite",budget=750)
        await save_team(project["id"],policy,self.db,1)
        for _ in range(2):
            req=ChatRequest(message="Plan the app",mode="team",workspace_id=project["id"])
            _,ctx,strategy=await _prepare_chat_context(req,self.db,1)
            self.assertEqual(ctx.task_state["instructions"].count("Use SQLite"),1)
            self.assertIn("Test with npm",ctx.task_state["instructions"])
            with (patch("backend.services.orchestrator.router.ProviderRouter.health_check_all",return_value=[]),
                  patch("backend.services.orchestrator.core.schedule_capacity_refresh"),
                  patch("backend.services.orchestrator.router.ProviderRouter.complete_with_fallback") as complete):
                result=await _plan_chat_request(req,self.db,1,ctx,strategy)
                self.assertIn("budget",result.content)
                complete.assert_not_called()

    def test_snapshot_requires_explicit_scope_and_consent(self):
        from backend.services.orchestrator.economy import narrow_read, snapshot_target
        task = {"read_only": True, "task":"Read only sample.csv and calculate the total."}
        prompt = "@codex " + task["task"]
        self.assertEqual(snapshot_target(prompt, task, "direct-mention", True), "sample.csv")
        self.assertIsNone(snapshot_target(prompt, task, "direct-mention", False))
        self.assertIsNone(snapshot_target("Go ahead", task, "local-dispatch", True))
        self.assertIsNone(snapshot_target(task["task"], task, "sol", True))
        self.assertEqual(narrow_read("Summarize src/doc.md."), "src/doc.md")
        for text in ("Read only ../a.csv", "Read only .env", "Read only a.csv and b.csv",
                     "Read only secret.txt", "Read only a.js then deploy", "Read only a.js and review it",
                     "Read only C:/a.txt", "Read only a.md and run tests", "Explain /tmp/a.py",
                     "Read only a.md and use my MCP", "Read only a.js. Use independent agents."):
            self.assertIsNone(narrow_read(text),text)
        edit = {"task_id":"single-edit","owns_files":["a.js"],"task":"Fix a.js. Change only a.js."}
        self.assertEqual(snapshot_target(edit["task"], edit, "local-dispatch", True),"a.js")
        edit["task"] += " Do not share the contents."
        self.assertIsNone(snapshot_target(edit["task"], edit, "local-dispatch", True))

    def test_snapshot_rejects_links_binary_large_and_sensitive_inputs(self):
        import os
        from backend.services.orchestrator.economy import snapshot
        p = self.root/"input.txt"
        for content in (b"",b"x"*4097,b"credentials=test",b"api_key=test",b"a\0b",b"\xff"):
            p.write_bytes(content)
            self.assertIsNone(snapshot(self.root,p.name))
        p.write_bytes(b"a"*4096)
        self.assertEqual(json.loads(snapshot(self.root,p.name))["text"], "a"*4096)
        self.assertIsNone(snapshot(self.root,"../input.txt"))
        self.assertIsNone(snapshot(self.root,"C:/input.txt"))
        os.link(p,self.root/"second.txt")
        self.assertIsNone(snapshot(self.root,p.name))
        self.assertIsNone(snapshot(self.root,"second.txt"))

    async def test_ask_uses_session_root_and_cli_read_only_even_for_an_edit(self):
        from backend.services.orchestrator.core import OrchestratorEngine
        from backend.services.providers.cli_llm import CODEX_CLI_PROVIDER as cli
        engine = OrchestratorEngine()
        ctx = SharedContext(1, str(self.root), "Change the scholarship text")
        ctx.append_history("user", ctx.user_message)
        events = []
        ctx.on_activity = events.append
        with (patch.object(cli, "resolve_binary", return_value="codex"),
              patch("backend.services.orchestrator.core.schedule_capacity_refresh"),
              patch.object(cli, "_complete_prompt", return_value=CompletionResult(
                  "See achievements.txt", "demo", "codex-cli", tokens_used=43)) as run):
            for mode in ["ask", "answer", "plan"]:
                result = await engine.run(self.db, 1, ctx, preferred_provider_key="codex-cli", mode=mode)
                self.assertEqual(result.content, "See achievements.txt")
                self.assertFalse(result.divisions)
                self.assertEqual(result.metadata["mode"], mode)
                self.assertEqual(result.tokens_used, 43)
                args, opts = run.await_args
                if mode == "ask":
                    self.assertIn("Cite relative paths", args[0])
                    self.assertEqual(args[2], str(self.root))
                    self.assertTrue(opts["worker"] and opts["read_only"] and opts["local_tools"])
                    self.assertIn("Opening the project in read-only mode", events)
                else:
                    self.assertFalse(opts["worker"])
                    self.assertNotEqual(args[2], str(self.root))
            self.assertEqual(run.await_count, 3)
            ctx.workspace_path = str(self.root / "missing")
            result = await engine.run(self.db, 1, ctx, mode="ask")
            self.assertIn("Open an available project", result.content)
            self.assertEqual(run.await_count, 3)

    async def test_ask_does_not_send_project_questions_to_api_only_models(self):
        from backend.services.orchestrator.core import OrchestratorEngine
        engine = OrchestratorEngine()
        ctx = SharedContext(1, str(self.root), "Find the scholarship section")
        with (patch("backend.services.orchestrator.core.schedule_capacity_refresh"),
              patch.object(engine.router, "complete_with_fallback") as complete):
            result = await engine.run(self.db, 1, ctx, mode="ask", preferred_provider_key="some-api")
            self.assertIn("connected CLI", result.content)
            complete.assert_not_called()

    async def test_auto_in_a_project_goes_to_the_lead_agent(self):
        from backend.services.orchestrator.core import OrchestratorEngine
        from backend.services.orchestrator.router import RoutingDecision
        from backend.services.providers.base import ProviderHealth, ProviderHealthStatus
        engine = OrchestratorEngine()
        ctx = SharedContext(1, str(self.root))
        ctx.task_state.update(policy=Policy(isolated=True))
        healthy = [ProviderHealth(slug + "-cli", ProviderHealthStatus.HEALTHY) for slug in ("codex", "gemini")]
        with (patch("backend.services.providers.cli_llm.resolve_cli_executable", side_effect=lambda binary: binary),
              patch.object(engine.router, "health_check_all", return_value=healthy),
              patch("backend.services.orchestrator.core.schedule_capacity_refresh"),
              patch.object(engine.router, "complete_with_fallback") as complete):
            complete.return_value = (
                CompletionResult("Portfolio summary", "gpt-6-astra", "codex-cli", tokens_used=95),
                RoutingDecision("codex-cli", "gpt-6-astra", "primary provider"),
            )
            # No keyword decides the route: a question, a build and a narrow read all reach the lead.
            for text in ("Portfolio er current obostha check kore bolo?",
                         "Create a simple offline game with keyboard controls.",
                         "Read only data.csv and count paid orders."):
                ctx.user_message = text
                plan = await engine.run(self.db, 1, ctx)
                self.assertEqual(plan.divisions, [])
                self.assertEqual(plan.metadata["mode"], "lead")
                self.assertEqual(plan.metadata["auto_decision"]["strategy"], "lead")
                kwargs = complete.await_args.kwargs
                self.assertTrue(kwargs["lead"])
                self.assertEqual(kwargs["read_workspace"], str(self.root))
                self.assertEqual(kwargs["session_mode"], "lead")
                self.assertIn("orchestrator", kwargs["mcp_servers"])
                # Claude is not signed in, so Codex leads and Antigravity is next.
                self.assertEqual([c.provider_id for c in complete.await_args.args[0]], ["codex-cli", "gemini-cli"])
                self.assertIn("lead agent", complete.await_args.args[1][0].content)

            # The project's lead setting comes first; when it is signed out, the next agent leads.
            ctx.task_state["project_planner"] = True
            seen = []
            ctx.on_activity = seen.append
            await engine.run(self.db, 1, ctx, preferred_provider_key="claude-cli", model="claude-opus-5-5")
            self.assertEqual(complete.await_args.kwargs["preferred_provider_id"], "codex-cli")
            self.assertIsNone(complete.await_args.kwargs["model"])
            self.assertTrue(any("Codex is leading" in line for line in seen))

            # A model picked in the chat is strict: no silent takeover.
            ctx.task_state["project_planner"] = False
            calls = complete.await_count
            plan = await engine.run(self.db, 1, ctx, preferred_provider_key="claude-cli")
            self.assertIn("not signed in", plan.content)
            self.assertEqual(complete.await_count, calls)

    async def test_one_lead_turn_at_a_time_per_project(self):
        import asyncio
        from backend.services.orchestrator.core import OrchestratorEngine
        from backend.services.orchestrator.router import RoutingDecision
        from backend.services.providers.base import ProviderHealth, ProviderHealthStatus
        engine = OrchestratorEngine()
        running, overlap = [0], [False]

        async def slow(configs, messages, **kwargs):
            running[0] += 1
            overlap[0] |= running[0] > 1
            await asyncio.sleep(0.2)
            running[0] -= 1
            return (CompletionResult("ok", "gpt-6-astra", "codex-cli", tokens_used=1),
                    RoutingDecision("codex-cli", "gpt-6-astra", "primary provider"))

        with (patch("backend.services.providers.cli_llm.resolve_cli_executable", side_effect=lambda binary: binary),
              patch.object(engine.router, "health_check_all",
                           return_value=[ProviderHealth("codex-cli", ProviderHealthStatus.HEALTHY)]),
              patch("backend.services.orchestrator.core.schedule_capacity_refresh"),
              patch.object(engine.router, "complete_with_fallback", side_effect=slow)):
            first, second = SharedContext(1, str(self.root), "fix the footer"), SharedContext(1, str(self.root), "also add a link")
            await asyncio.gather(engine.run(self.db, 1, first), engine.run(self.db, 1, second))
        self.assertFalse(overlap[0])

    async def test_no_signed_in_agent_says_how_to_continue(self):
        from backend.services.orchestrator.core import OrchestratorEngine
        engine = OrchestratorEngine()
        ctx = SharedContext(1, str(self.root), "run my project")
        # No CLI is signed in and no API key is set (a developer's .env may hold one).
        with (patch.object(engine.router, "health_check_all", return_value=[]),
              patch.object(engine, "load_llm_configs", return_value=[]),
              patch("backend.services.orchestrator.core.schedule_capacity_refresh"),
              patch.object(engine.router, "complete_with_fallback") as complete):
            plan = await engine.run(self.db, 1, ctx)
        complete.assert_not_called()
        self.assertIn("No agent is signed in", plan.content)
        self.assertIn("Antigravity", plan.content)

    async def test_team_and_plan_keep_the_budget_check(self):
        from backend.services.orchestrator.core import OrchestratorEngine
        from backend.services.providers.base import ProviderHealth, ProviderHealthStatus
        engine = OrchestratorEngine()
        ctx = SharedContext(1, str(self.root), "Read only data.csv and count paid orders.")
        ctx.task_state.update(policy=Policy(budget=500))
        with (patch.object(engine.router, "health_check_all",return_value=[
                  ProviderHealth("codex-cli",ProviderHealthStatus.HEALTHY)]),
              patch("backend.services.orchestrator.core.schedule_capacity_refresh"),
              patch.object(engine.router, "complete_with_fallback") as complete):
            for mode in ["team","plan"]:
                other = await engine.run(self.db,1,ctx,mode=mode)
                self.assertIn("budget",other.content)
                self.assertFalse(other.divisions)
            complete.assert_not_called()

    async def test_snapshot_is_ephemeral_preserves_context_and_detects_changed_input(self):
        p = self.root/"input.csv"
        p.write_text("sku\nSNAP36\n")
        request = "Read only input.csv and count rows."
        ctx = SharedContext(1, str(self.root), request)
        ctx.append_history("user","Preserve headers")
        ctx.task_state.update(policy=Policy(inline_small_files=True),instructions="REF-473")
        d = TaskDivision("Codex","codex",request,read_only=True,effort="small")
        meta = OrchestratorPlan("Read",model="local-dispatch",divisions=[d]).to_metadata_dict()
        await enqueue_plan(self.db,1,71,meta,ctx)
        self.assertGreater(meta["estimated_total"],59000)
        async def worker(prompt,*args,**kwargs):
            self.assertTrue(kwargs["read_only"])
            for text in ("SNAP36","Preserve headers","REF-473",request):
                self.assertEqual(prompt.count(text),1)
            p.write_text("a changed file")
            return CompletionResult('{"status":"done","summary":"one"}',"sol","codex-cli")
        with patch.object(WORKERS["codex"],"run_task",side_effect=worker):
            await run_next(self.db)
        row = await (await self.db.execute("SELECT payload,status FROM task_queue")).fetchone()
        self.assertNotIn("SNAP36",row["payload"])
        self.assertEqual(row["status"],"failed")
        self.assertIn("changed during",row["payload"])

    def test_token_routing_compares_similar_work_and_prioritizes_reliability(self):
        from backend.services.orchestrator.policy import preference
        agents={"codex":["sol"],"gemini":["carbon"]}
        stats={("testing","small",True,"codex","sol"):[6,6,[60]*6],
               ("testing","small",True,"gemini","carbon"):[3,3,[28,29,900]],
               ("testing","small",False,"codex","sol"):[3,3,[1,1,1]]}
        d=TaskDivision("","auto","Read data",role="testing",effort="small",read_only=True)
        pick, reason=preference(d,Policy(),stats,agents)
        self.assertEqual(pick.model,"carbon")
        self.assertIn("29 tokens",reason)
        stats["testing","small",True,"gemini","carbon"][0]=4
        self.assertEqual(preference(d,Policy(),stats,agents)[0].model,"sol")
        d.priority="critical"
        self.assertIsNone(preference(d,Policy(),stats,agents)[0])
