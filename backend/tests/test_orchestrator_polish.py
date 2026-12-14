"""Unit tests for subscription CLI orchestrators, slug normalization, and shared-context dispatch."""

from __future__ import annotations

import asyncio
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from backend.services.orchestrator.benchmarks import (
    bench_score,
    canonical_agent_slug,
    rank_eligible,
    routing_guidance_block,
)
from backend.services.orchestrator.dispatch import (
    COMPLETION_SENTINEL_RE,
    build_panel_dispatch_command,
    parse_direct_agent_mentions,
    save_agent_output_snapshot,
    write_agent_context_brief,
)
from backend.services.providers.base import ChatMessage, CompletionRequest, ProviderConfig
from backend.api.websockets.terminals import _DEVICE_ATTRIBUTES_QUERY
from backend.api.routes.onboarding import get_cli_auth_status
from backend.services.orchestrator.context import SharedContext
from backend.services.orchestrator.intent import is_broad_ui_request, is_repo_link_request, resolve_follow_up
from backend.services.providers.cli_llm import (
    CLAUDE_CLI_PROVIDER,
    CODEX_CLI_PROVIDER,
    GEMINI_CLI_PROVIDER,
    _activity_from_cli,
    _claude_cli_models,
    run_cli,
)


class CliActivityTests(unittest.IsolatedAsyncioTestCase):
    async def test_fresh_account_check_probes_only_the_selected_provider(self):
        with patch("backend.api.routes.onboarding._probe_single_cli_auth", new_callable=AsyncMock) as probe:
            probe.return_value = {"id": "codex", "installed": True, "logged_in": True}
            from unittest.mock import MagicMock
            db = MagicMock()
            cursor = db.execute.return_value.__aenter__.return_value
            cursor.fetchall.return_value = []
            result = await get_cli_auth_status(provider="codex", fresh=True, db=db, _user_id=1)
        self.assertEqual(result["ready_count"], 1)
        self.assertEqual(result["total"], 1)
        self.assertEqual(probe.await_args.args[0]["id"], "codex")
        self.assertTrue(probe.await_args.kwargs["fresh"])

    def test_antigravity_uses_completed_public_deltas_when_result_is_empty(self):
        def step(step_index, step_type, state, text_delta=""):
            return {"event": "step_update", "step_update": {
                "step_index": step_index, "step_type": step_type, "state": state, "text_delta": text_delta,
            }}

        def result(*steps):
            envelope = {"event": "result", "result": {"status": "SUCCESS", "response": "", "usage": {
                "input_tokens": 9, "output_tokens": 4, "cache_read_tokens": 3, "total_tokens": 13,
            }}}
            return GEMINI_CLI_PROVIDER._parse_result("\n".join(json.dumps(event) for event in (*steps, envelope)))

        first = step(4, "agent_response", "ACTIVE", "beta")
        last = step(4, "agent_response", "DONE", " ready")
        content, _, tokens, counts = result(first, last)
        self.assertEqual(content, "beta ready")
        self.assertEqual(tokens, 13)
        self.assertEqual(counts["cached_input_tokens"], 3)
        self.assertEqual(result(first)[0], "")
        self.assertEqual(result(first, last, step(5, "run_command", "DONE"))[0], "")

    async def test_structured_work_event_arrives_before_process_exit(self):
        with tempfile.TemporaryDirectory() as directory:
            release = Path(directory) / "release"
            observed = asyncio.Event()
            event = json.dumps({"type": "item.started", "item": {
                "type": "command_execution", "command": "never display raw commands",
            }})
            script = (
                "import sys, time\n"
                "from pathlib import Path\n"
                "print(sys.argv[1], flush=True)\n"
                "while not Path(sys.argv[2]).exists():\n"
                "    time.sleep(0.02)\n"
            )

            def on_line(line):
                if _activity_from_cli("codex", line) == "Running a workspace command":
                    observed.set()

            task = asyncio.create_task(run_cli(
                [sys.executable, "-c", script, event, str(release)],
                "codex", timeout=5, on_stdout=on_line,
            ))
            try:
                await asyncio.wait_for(observed.wait(), 3)
                self.assertFalse(task.done())
            finally:
                release.touch()
                code, stdout, _ = await task
            self.assertEqual(code, 0)
            self.assertEqual(stdout, event)
            self.assertIsNone(_activity_from_cli(
                "codex", b'{"type":"item.completed","item":{"type":"reasoning","text":"private"}}',
            ))


class SlugAndBenchmarkTests(unittest.TestCase):
    def test_canonical_slug_aliases(self):
        self.assertEqual(canonical_agent_slug("claude-code"), "claude")
        self.assertEqual(canonical_agent_slug("gemini-cli"), "gemini")
        self.assertEqual(canonical_agent_slug("codex-cli"), "codex")
        self.assertEqual(canonical_agent_slug("copilot-cli"), "copilot")
        self.assertEqual(canonical_agent_slug("claude"), "claude")

    def test_bench_score_works_with_db_short_slugs(self):
        self.assertEqual(bench_score("claude"), bench_score("claude-code"))
        self.assertGreater(bench_score("claude"), 80)
        self.assertGreater(bench_score("gemini"), 75)
        self.assertGreater(bench_score("codex"), 75)

    def test_rank_eligible_prefers_specialty(self):
        ranked_ui = rank_eligible(["codex", "gemini", "claude"], task_hint="build frontend ui css")
        self.assertEqual(ranked_ui[0], "gemini")
        ranked_api = rank_eligible(["gemini", "codex"], task_hint="implement backend api")
        self.assertEqual(ranked_api[0], "codex")

    def test_guidance_block_uses_canonical_db_slugs(self):
        block = routing_guidance_block()
        self.assertIn("| claude |", block)
        self.assertIn("| gemini |", block)
        self.assertIn("| codex |", block)
        self.assertNotIn("| claude-code |", block)


class DirectMentionTests(unittest.TestCase):
    def test_single_and_multi_mentions(self):
        enabled = ["claude", "gemini", "codex"]
        targets, cleaned = parse_direct_agent_mentions("@claude refactor auth module", enabled)
        self.assertEqual(targets, ["claude"])
        self.assertEqual(cleaned, "refactor auth module")

        targets2, cleaned2 = parse_direct_agent_mentions("@gemini-cli @codex build navbar and api", enabled)
        self.assertEqual(targets2, ["gemini", "codex"])
        self.assertEqual(cleaned2, "build navbar and api")

    def test_all_mention(self):
        enabled = ["claude", "gemini", "codex"]
        targets, cleaned = parse_direct_agent_mentions("@all review this repo", enabled)
        self.assertEqual(targets, ["claude", "gemini", "codex"])
        self.assertEqual(cleaned, "review this repo")

    def test_unknown_mention_ignored(self):
        targets, cleaned = parse_direct_agent_mentions("@nobody fix it", ["claude", "gemini"])
        self.assertEqual(targets, [])
        self.assertEqual(cleaned, "@nobody fix it")


class DispatchCommandAndSentinelTests(unittest.TestCase):
    def test_powershell_quoting_and_sentinel(self):
        res = build_panel_dispatch_command(
            slug="claude",
            task="Fix user's login bug",
            shell="powershell",
            model="claude-sonnet-4-6",
            mode="auto",
            brief_rel_path="shared/context/brief-claude.md",
        )
        self.assertEqual(res["status"], "ok")
        cmd = res["command"]
        self.assertIn("claude -p", cmd)
        self.assertIn("user''s login bug", cmd)
        self.assertIn("--permission-mode acceptEdits", cmd)
        self.assertIn("--model 'claude-sonnet-4-6'", cmd)
        self.assertIn("__ORCH_DONE__:claude:", cmd)

    def test_posix_quoting_and_sentinel(self):
        res = build_panel_dispatch_command(
            slug="gemini",
            task="Don't break CSS",
            shell="posix",
            mode="yolo",
        )
        self.assertEqual(res["status"], "ok")
        self.assertTrue(
            "--yolo" in res["command"] or "--dangerously-skip-permissions" in res["command"]
        )
        self.assertIn("printf", res["command"])
        self.assertIn("__ORCH_DONE__:gemini:", res["command"])

    def test_owns_files_guard_blocks_out_of_scope_mutation(self):
        res = build_panel_dispatch_command(
            slug="codex",
            task="Edit frontend/src/App.tsx to add a button",
            shell="powershell",
            owns_files=["backend/api/users.py"],
            reads_files=["frontend/src/App.tsx"],
        )
        self.assertEqual(res["status"], "blocked")
        self.assertIn("outside owns_files", res["error"])

    def test_destructive_command_blocked(self):
        res = build_panel_dispatch_command(
            slug="claude",
            task="Run rm -rf / immediately",
            shell="posix",
        )
        self.assertEqual(res["status"], "blocked")

    def test_sentinel_regex_matches_exit_codes(self):
        m = COMPLETION_SENTINEL_RE.search("output...\n__ORCH_DONE__:gemini:0\n")
        self.assertIsNotNone(m)
        assert m is not None
        self.assertEqual(m.group(1), "gemini")
        self.assertEqual(m.group(2), "0")

    def test_brief_and_output_persistence(self):
        async def _run():
            with tempfile.TemporaryDirectory() as tmp:
                brief = await write_agent_context_brief(
                    workspace_path=tmp,
                    agent_slug="claude-code",
                    task="Design API schema",
                    session_history=[{"role": "user", "content": "Build invoice tracker"}],
                    owns_files=["backend/schema.py"],
                )
                self.assertIsNotNone(brief)
                assert brief is not None
                text = brief.read_text(encoding="utf-8")
                self.assertIn("Design API schema", text)
                self.assertIn("backend/schema.py", text)
                self.assertIn("Build invoice tracker", text)

                out = await save_agent_output_snapshot(
                    tmp, "claude", "\x1b[32mDone!\x1b[0m\n__ORCH_DONE__:claude:0\n", exit_code=0
                )
                self.assertIsNotNone(out)
                assert out is not None
                out_text = out.read_text(encoding="utf-8")
                self.assertIn("Done!", out_text)
                self.assertNotIn("__ORCH_DONE__", out_text)

        asyncio.run(_run())


class TerminalHistoryTests(unittest.TestCase):
    def test_history_replay_drops_device_attribute_requests(self):
        prompt = "\x1b[32mPS D:\\Demo\\sample> \x1b[0m"
        history = f"\x1b[c\x1b[0c\x1b[>0c{prompt}"
        self.assertEqual(_DEVICE_ATTRIBUTES_QUERY.sub("", history), prompt)


class CLISubscriptionModelResolutionTests(unittest.TestCase):
    def test_codex_usage_does_not_double_count_cached_input(self):
        stdout = '\n'.join((
            '{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}',
            '{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":75,"output_tokens":8}}',
        ))
        _, _, total, usage = CODEX_CLI_PROVIDER._parse_result(stdout)
        self.assertEqual(total, 108)
        self.assertEqual(usage["cached_input_tokens"], 75)

    def test_claude_catalog_matches_installed_cli_version(self):
        self.assertEqual(_claude_cli_models("2.1.283 (Claude Code)"), [
            "claude-sonnet-4-6", "claude-opus-5-5", "claude-haiku-4-5",
        ])
        self.assertEqual(_claude_cli_models("2.1.333 (Claude Code)"), [
            "claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5",
        ])

    def test_cross_provider_model_not_forwarded(self):
        cfg = ProviderConfig(provider_id="claude-cli", display_name="Claude", default_model="claude-sonnet-4-6")
        req_grok = CompletionRequest(messages=[ChatMessage(role="user", content="hi")], model="grok-3")
        req_auto = CompletionRequest(messages=[ChatMessage(role="user", content="hi")], model="auto")
        req_native = CompletionRequest(messages=[ChatMessage(role="user", content="hi")], model="claude-opus-4-6")

        self.assertIsNone(CLAUDE_CLI_PROVIDER._resolve_model_override(cfg, req_grok))
        self.assertIsNone(CLAUDE_CLI_PROVIDER._resolve_model_override(cfg, req_auto))
        self.assertEqual(CLAUDE_CLI_PROVIDER._resolve_model_override(cfg, req_native), "claude-opus-4-6")

        cfg_gem = ProviderConfig(provider_id="gemini-cli", display_name="Gemini")
        self.assertEqual(
            GEMINI_CLI_PROVIDER._resolve_model_override(
                cfg_gem, CompletionRequest(messages=[], model="gemini-2.5-pro")
            ),
            "gemini-2.5-pro",
        )
        self.assertEqual(
            GEMINI_CLI_PROVIDER._resolve_model_override(
                cfg_gem, CompletionRequest(messages=[], model="claude-sonnet-5-5-low")
            ),
            "claude-sonnet-5-5-low",
        )
        # Codex falls back to catalog model (or None if cache absent) instead of forwarding a Gemini model
        codex_override = CODEX_CLI_PROVIDER._resolve_model_override(
            ProviderConfig(provider_id="codex-cli", display_name="Codex"),
            CompletionRequest(messages=[], model="gemini-2.5-pro"),
        )
        self.assertNotEqual(codex_override, "gemini-2.5-pro")


class LocalIntentTests(unittest.TestCase):
    def test_link_follow_up_uses_the_previous_repository_request(self):
        context = SharedContext(1, user_message="link pls")
        context.append_history("user", "Can you send me the git repo?")
        context.append_history("assistant", "Which link?")
        context.append_history("user", context.user_message)
        self.assertTrue(is_repo_link_request(resolve_follow_up(context) or ""))
        self.assertFalse(is_repo_link_request("push the Git repo"))

    def test_short_confirmation_keeps_the_ui_request(self):
        context = SharedContext(1, user_message="can you?")
        context.append_history("user", "Can you update UI/UX of orchestrator?")
        context.append_history("assistant", "The planner could not produce an executable plan.")
        context.append_history("user", context.user_message)
        self.assertTrue(is_broad_ui_request(resolve_follow_up(context) or ""))


if __name__ == "__main__":
    unittest.main()

