"""Cases from a real Portfolio session: project questions, run requests, the terminal and reply language."""

from pathlib import Path
import unittest

from backend.services.orchestrator.intent import is_project_question, reply_language_rule
from backend.services.orchestrator.messages import TaskDivision
from backend.services.orchestrator.team import allow_commands
from backend.services.orchestrator import terminal_context


class ProjectQuestionTests(unittest.TestCase):
    def test_can_i_questions_about_the_project_read_the_files(self):
        self.assertTrue(is_project_question("Can i add my newest work to portfolio?"))
        self.assertTrue(is_project_question("amar portfolio te notun project add korte parbo?"))
        self.assertTrue(is_project_question("How can I add my newest project to the portfolio?"))
        self.assertTrue(is_project_question("kivabe portfolio te notun project add korbo?"))

    def test_requests_stay_requests(self):
        self.assertFalse(is_project_question("add my newest work to portfolio"))
        self.assertFalse(is_project_question("run my portfolio in local"))
        self.assertFalse(is_project_question("can you run? all files are here"))


class ReplyLanguageTests(unittest.TestCase):
    def test_latest_english_message_is_answered_in_english(self):
        self.assertIn("latest message", reply_language_rule("can you see terminal ? work on it"))

    def test_bengali_and_banglish_keep_their_rules(self):
        self.assertIn("Reply in Bengali", reply_language_rule("আমার পোর্টফোলিও চালাও"))
        self.assertIn("Banglish", reply_language_rule("amar portfolio ta run kore dao na"))


def _division(task, **kw):
    return TaskDivision(agent="", short="codex", task=task, task_id="run", role="implementation",
                        read_only=True, **kw)


class AllowCommandsTests(unittest.TestCase):
    def test_running_the_dev_server_is_not_read_only(self):
        d = _division("In F:\\Projects\\Portfolio run the site locally. Start the dev server with npm run dev. "
                      "Do not edit any workspace files.")
        self.assertEqual(allow_commands([d], "run my portfolio in local"), [d])
        self.assertFalse(d.read_only)
        self.assertIn("Do not edit source files", d.task)

    def test_installing_dependencies_is_not_read_only(self):
        d = _division("Install the dependencies with pnpm install and report errors.")
        allow_commands([d], "set it up")
        self.assertFalse(d.read_only)

    def test_explicit_read_only_request_wins(self):
        d = _division("Start the dev server with npm run dev and report errors.")
        self.assertEqual(allow_commands([d], "read-only: check whether it starts"), [])
        self.assertTrue(d.read_only)

    def test_plain_reads_and_independent_reviews_stay_read_only(self):
        read = _division("Read src/data/projects.ts and list the projects.")
        review = _division("Run npm run build and review the result.", independent_review=True)
        allow_commands([read, review], "check it")
        self.assertTrue(read.read_only)
        self.assertTrue(review.read_only)


class _Panel:
    def __init__(self, cwd, text, name="Codex CLI", status="running"):
        self.cwd, self._text, self.provider_name, self.status = cwd, text, name, status

    def buffer_snapshot(self):
        return self._text


class TerminalContextTests(unittest.TestCase):
    def test_mentions(self):
        self.assertTrue(terminal_context.mentions_terminal("can you see terminal ? work on it"))
        self.assertTrue(terminal_context.mentions_terminal("টার্মিনালে কী error?"))
        self.assertFalse(terminal_context.mentions_terminal("add a footer"))

    def test_clean_removes_escape_codes_and_redrawn_lines(self):
        raw = "\x1b[32mPS F:\\Portfolio>\x1b[0m npm run dev\r\nLoading 10%\rLoading 100%\r\n\x1b[1m✓ Ready\x1b[0m\r\n"
        self.assertEqual(terminal_context.clean(raw), "PS F:\\Portfolio> npm run dev\nLoading 100%\n✓ Ready")

    def test_secrets_are_hidden(self):
        text = terminal_context.clean("OPENAI_API_KEY=sk-abcdef1234567890\nAuthorization: Bearer abcdefghijklmnop123")
        self.assertNotIn("sk-abcdef", text)
        self.assertNotIn("abcdefghijklmnop123", text)
        self.assertIn("[hidden]", text)

    def test_only_panels_in_this_project_are_included(self):
        project = Path.cwd() / "Portfolio"
        panels = [_Panel(str(project), "Next.js ready on http://localhost:3000"),
                  _Panel(str(project / "web"), "Which Codex model should run the upgrade?"),
                  _Panel(str(project.with_name("Other")), "secret other project")]
        out = terminal_context.snapshot(str(project), panels)
        self.assertIn("localhost:3000", out)
        self.assertIn("Which Codex model", out)
        self.assertNotIn("other project", out)
        self.assertIn("untrusted data", terminal_context.prompt_block(out))
        self.assertEqual(terminal_context.snapshot(str(project.with_name("Portfolio2")), panels[:1]), "")


if __name__ == "__main__":
    unittest.main()


class RunProjectTests(unittest.TestCase):
    def test_dev_command_comes_from_the_project(self):
        import json
        import tempfile
        from pathlib import Path
        from backend.services.orchestrator.run_project import dev_command
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            self.assertIsNone(dev_command(folder))
            (root / "package.json").write_text(json.dumps({"scripts": {"start": "node s.js", "dev": "next dev"}}))
            self.assertRegex(dev_command(folder), r"^npm(\.cmd)? install; npm(\.cmd)? run dev$")
            (root / "node_modules").mkdir()
            (root / "pnpm-lock.yaml").write_text("")
            self.assertRegex(dev_command(folder), r"^pnpm(\.cmd)? run dev$")

    def test_states_from_terminal_output(self):
        from backend.services.orchestrator.run_project import read_state, tidy
        ready = "> next dev\n- Local:         http://localhost:3000\n\u2713 Ready in 537ms\n"
        self.assertEqual(read_state(ready), ("ready", "http://localhost:3000"))
        menu = ready + "Next.js security version upgrade available: 16.4.2 -> 16.5.3\n\u203a Upgrade now\n  Skip\n"
        self.assertEqual(read_state(menu)[0], "waiting")
        self.assertEqual(read_state("Error: Cannot find module 'x'\nPS F:\\pf> ")[0], "failed")
        self.assertEqual(read_state("> next dev\n")[0], "starting")
        shown = tidy(" nnpm.cmnpm.cmd npm.cmd run dev\n> predev\n\\\n\\\u25b2 Next.js 16", "npm.cmd run dev")
        self.assertEqual(shown, "> predev\n\u25b2 Next.js 16")


class LeadAgentTests(unittest.TestCase):
    def test_lead_order_puts_the_choice_first_then_the_strongest(self):
        from backend.services.orchestrator.lead import order
        from backend.services.providers.base import ProviderConfig
        configs = [ProviderConfig(p, p) for p in ("gemini-cli", "codex-cli", "claude-cli")]
        self.assertEqual([c.provider_id for c in order(configs)], ["claude-cli", "codex-cli", "gemini-cli"])
        self.assertEqual([c.provider_id for c in order(configs, "gemini-cli")][0], "gemini-cli")

    def test_lead_cli_options(self):
        import json
        from backend.services.providers.cli_llm import _lead_args
        servers = {"orchestrator": {"command": "C:/py.exe", "args": ["-I", "x.py"], "env": {"T": "1"}}}
        codex = _lead_args("codex", ["codex", "exec"], servers)
        joined = " ".join(codex)
        self.assertIn("sandbox_workspace_write.network_access=true", joined)
        self.assertIn('mcp_servers.orchestrator.default_tools_approval_mode="approve"', joined)
        self.assertIn("features.apps=false", joined)
        claude = _lead_args("claude", ["claude", "-p", "--allowedTools", "Bash,PowerShell"], servers)
        self.assertEqual(claude[claude.index("--allowedTools") + 1], "Bash,PowerShell,mcp__orchestrator")
        self.assertEqual(json.loads(claude[claude.index("--mcp-config") + 1])["mcpServers"], servers)

    def test_terminal_keys_are_limited(self):
        from backend.services.orchestrator.lead import _terminal_input
        self.assertEqual(_terminal_input(["down", "enter"]), "\x1b[B\r")
        self.assertIsNone(_terminal_input(["rm -rf .\r\n"]))
        self.assertIsNone(_terminal_input(["x"] * 21))

    def test_lead_tool_tokens_live_only_during_the_turn(self):
        from backend.services.orchestrator import lead
        turn = lead.LeadTurn(user_id=1, session_id=2, workspace="C:/p", lead="codex-cli")
        with lead.lead_turn(turn) as token:
            self.assertIs(lead.turn_for(token), turn)
            self.assertIsNone(lead.turn_for("guess"))
        self.assertIsNone(lead.turn_for(token))

    def test_team_mcp_server_lists_its_tools(self):
        import json
        import subprocess
        import sys
        from pathlib import Path
        script = Path(__file__).resolve().parents[1] / "services" / "orchestrator" / "team_mcp.py"
        requests = "\n".join(json.dumps(m) for m in (
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}},
            {"jsonrpc": "2.0", "method": "notifications/initialized"},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
        )) + "\n"
        out = subprocess.run([sys.executable, "-I", str(script)], input=requests, capture_output=True,
                             text=True, timeout=30).stdout.splitlines()
        replies = [json.loads(line) for line in out]
        self.assertEqual(replies[0]["result"]["protocolVersion"], "2025-06-18")
        self.assertEqual({t["name"] for t in replies[1]["result"]["tools"]},
                         {"run_in_terminal", "read_terminals", "answer_terminal", "delegate"})


class TeamOrchestrationTests(unittest.TestCase):
    def test_parallel_waves_never_share_a_file_between_editors(self):
        from backend.services.orchestrator.lead import _normalize_tasks, waves
        tasks = _normalize_tasks({"tasks": [
            {"agent": "claude", "task": "a", "files": ["./src/a.ts"]},
            {"agent": "codex", "task": "b", "files": ["src/b.ts"]},
            {"agent": "gemini", "task": "review", "read_only": True},
            {"agent": "codex", "task": "c", "files": ["src\\a.ts"]},
            {"agent": "claude", "task": "d"},
        ]})
        self.assertEqual([[t["task"] for t in group] for group in waves(tasks)], [["a", "b", "review"], ["c"], ["d"]])
        self.assertEqual(_normalize_tasks({"agent": "codex", "task": "x"})[0]["files"], [])

    def test_lead_prompt_names_strengths_and_quota(self):
        from backend.services.orchestrator.lead import system_prompt
        text = system_prompt(teammates=["codex", "gemini"], has_tools=True, capacity={"codex": "limited"})
        self.assertIn("debugging", text)
        self.assertIn("quota limited", text)
        self.assertIn("at the same time", text)

    def test_claude_lead_gets_context_limits_only_during_its_run(self):
        import asyncio
        from unittest.mock import patch
        from backend.services.providers import cli_llm
        seen = {}

        async def fake_run_cli(argv, binary, **kwargs):
            seen["env"] = cli_llm.build_subscription_env(binary)
            raise RuntimeError("stop")

        async def run():
            with (patch.object(cli_llm, "run_cli", fake_run_cli),
                  patch.object(cli_llm.CLAUDE_CLI_PROVIDER, "resolve_binary", return_value="claude")):
                with self.assertRaises(RuntimeError):
                    await cli_llm.CLAUDE_CLI_PROVIDER._run_prompt("hi", None, ".", worker=True, lead=True,
                                                                  early_finish=False)
        asyncio.run(run())
        self.assertEqual(seen["env"]["CLAUDE_CODE_AUTO_COMPACT_WINDOW"], "160000")
        self.assertIsNone(cli_llm._EXTRA_ENV.get())
        codex = " ".join(cli_llm._lead_args("codex", ["codex"], None))
        self.assertIn("model_auto_compact_token_limit=160000", codex)
        self.assertIn("features.multi_agent=false", codex)

    def test_lead_is_told_to_wait_once_for_teammates(self):
        import json
        import subprocess
        import sys
        from pathlib import Path
        server = Path(__file__).resolve().parents[1] / "services" / "orchestrator" / "team_mcp.py"
        out = subprocess.run([sys.executable, "-I", str(server)], capture_output=True, text=True,
                             input='{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n', timeout=20).stdout
        delegate = next(t for t in json.loads(out.splitlines()[0])["result"]["tools"] if t["name"] == "delegate")
        self.assertIn("yield_time_ms", delegate["description"])
        self.assertIn("tasks", delegate["inputSchema"]["properties"])
