"""Claude answers return at end_turn instead of waiting for the CLI's post-turn summary."""

import asyncio
import json
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
from pathlib import Path

from backend.services.providers import cli_llm


def _line(event: dict) -> bytes:
    return (json.dumps(event) + "\n").encode()


def _delta(stop_reason: str, parent=None, output=5) -> dict:
    return {"type": "stream_event", "parent_tool_use_id": parent,
            "event": {"type": "message_delta", "delta": {"stop_reason": stop_reason}, "usage": {"output_tokens": output}}}


def _start(message_id: str) -> dict:
    return {"type": "stream_event", "parent_tool_use_id": None,
            "event": {"type": "message_start", "message": {"id": message_id}}}


def _assistant(message_id: str, blocks: list, usage: dict, parent=None) -> dict:
    return {"type": "assistant", "parent_tool_use_id": parent,
            "message": {"id": message_id, "model": "claude-haiku-5-5", "content": blocks, "usage": usage}}


class TurnEndDetectionTests(unittest.TestCase):
    def test_only_the_main_answer_end_counts(self):
        self.assertTrue(cli_llm._claude_turn_finished(_line(_delta("end_turn"))))
        self.assertFalse(cli_llm._claude_turn_finished(_line(_delta("tool_use"))))
        self.assertFalse(cli_llm._claude_turn_finished(_line(_delta("end_turn", parent="toolu_1"))))
        self.assertFalse(cli_llm._claude_turn_finished(b"not json message_delta"))
        self.assertFalse(cli_llm._claude_turn_finished(_line({"type": "result", "subtype": "success"})))

    def test_codex_and_antigravity_finish_on_their_final_success_event(self):
        self.assertTrue(cli_llm._codex_turn_finished(_line({"type": "turn.completed", "usage": {}})))
        self.assertFalse(cli_llm._codex_turn_finished(_line({"type": "turn.failed"})))
        self.assertFalse(cli_llm._codex_turn_finished(_line({"type": "item.completed", "item": {"text": "turn.completed"}})))
        self.assertTrue(cli_llm._agy_turn_finished(_line({"event": "result", "result": {"status": "SUCCESS"}})))
        self.assertFalse(cli_llm._agy_turn_finished(_line({"event": "result", "result": {"status": "ERROR"}})))
        self.assertFalse(cli_llm._agy_turn_finished(_line({"event": "step_update", "result": "x"})))


class StreamResultTests(unittest.TestCase):
    def test_answer_and_usage_come_from_the_stream(self):
        usage = {"input_tokens": 10, "cache_read_input_tokens": 100, "cache_creation_input_tokens": 20, "output_tokens": 1}
        events = [
            {"type": "system", "subtype": "init", "session_id": "s-1"},
            _start("m1"),
            _assistant("m1", [{"type": "text", "text": "Let me look."}], usage),
            _assistant("m1", [{"type": "tool_use", "name": "Read", "input": {}}], usage),
            _delta("tool_use", output=30),
            {"type": "user", "message": {"content": [{"type": "tool_result"}]}},
            _assistant("sub", [{"type": "text", "text": "subagent words"}], usage, parent="toolu_1"),
            _start("m2"),
            _assistant("m2", [{"type": "text", "text": "maple "}], usage),
            _assistant("m2", [{"type": "text", "text": "42"}], usage),
            _delta("end_turn", output=12),
        ]
        content, model, tokens, counts = cli_llm._claude_stream_result(events)
        self.assertEqual(content, "maple 42")
        self.assertEqual(model, "claude-haiku-5-5")
        self.assertEqual(counts["input_tokens"], 2 * 130)
        self.assertEqual(counts["cached_input_tokens"], 200)
        self.assertEqual(counts["output_tokens"], 42)
        self.assertEqual(tokens, 260 + 42)

    def test_unfinished_stream_is_not_success(self):
        with self.assertRaises(RuntimeError):
            cli_llm._claude_stream_result([_start("m1"), _assistant("m1", [{"type": "text", "text": "x"}], {})])

    def test_parse_result_falls_back_to_the_stream(self):
        stdout = "\n".join(json.dumps(e) for e in [
            _start("m1"), _assistant("m1", [{"type": "text", "text": "done"}], {"input_tokens": 3, "output_tokens": 1}),
            _delta("end_turn", output=2),
        ])
        content, _model, _tokens, counts = cli_llm.CLAUDE_CLI_PROVIDER._parse_result(stdout)
        self.assertEqual(content, "done")
        self.assertEqual(counts["output_tokens"], 2)


class EarlyReturnTests(unittest.IsolatedAsyncioTestCase):
    async def test_returns_at_the_marker_and_reaps_the_rest(self):
        script = (
            "import sys,time\n"
            "print('first', flush=True)\n"
            "print('DONE', flush=True)\n"
            "time.sleep(2.5)\n"
            "print('late', flush=True)\n"
        )
        detached = []
        started = time.perf_counter()
        rc, out, _err = await cli_llm.run_cli(
            [sys.executable, "-c", script], "claude", timeout=20,
            finish_when=lambda line: line.strip() == b"DONE", on_detach=detached.append,
        )
        self.assertLess(time.perf_counter() - started, 2.0)
        self.assertEqual(rc, 0)
        self.assertEqual(out.splitlines(), ["first", "DONE"])
        self.assertEqual(len(detached), 1)
        await asyncio.wait_for(detached[0], 10)
        self.assertNotIn(detached[0], cli_llm._BACKGROUND_EXITS)

    async def test_without_the_marker_it_waits_for_exit(self):
        detached = []
        rc, out, _err = await cli_llm.run_cli(
            [sys.executable, "-c", "import sys; print('only'); sys.exit(3)"], "claude", timeout=20,
            finish_when=lambda line: False, on_detach=detached.append,
        )
        self.assertEqual((rc, out, detached), (3, "only", []))

    async def test_a_resumed_session_waits_for_its_previous_process(self):
        release = asyncio.Event()

        async def finishing():
            await release.wait()

        task = asyncio.create_task(finishing())
        cli_llm.track_pending_exit("sess-1", task)
        waiter = asyncio.create_task(cli_llm.await_previous_turn("sess-1"))
        await asyncio.sleep(0.05)
        self.assertFalse(waiter.done())
        release.set()
        await asyncio.wait_for(waiter, 2)
        await asyncio.sleep(0)
        self.assertNotIn("sess-1", cli_llm._PENDING_EXITS)


class HealthCacheTests(unittest.IsolatedAsyncioTestCase):
    async def test_recent_sign_in_is_served_while_it_refreshes(self):
        from unittest.mock import AsyncMock, patch

        from backend.services.providers import accounts
        from backend.services.providers.base import ProviderConfig, ProviderHealth, ProviderHealthStatus

        provider = cli_llm.CLAUDE_CLI_PROVIDER
        config = ProviderConfig(provider.provider_id, provider.display_name)
        healthy = ProviderHealth(provider.provider_id, ProviderHealthStatus.HEALTHY, message="ok")
        fresh = ProviderHealth(provider.provider_id, ProviderHealthStatus.HEALTHY, message="fresh")
        key = ("claude", accounts.profile_for("claude"))
        probe = AsyncMock(return_value=fresh)
        with (patch.object(provider, "resolve_binary", return_value="claude"),
              patch.object(provider, "_probe_account", probe),
              patch.object(provider, "_auth_refresh", None),
              patch.object(provider, "_auth_cache", (key, time.monotonic() - 600, healthy), create=True)):
            self.assertIs(await provider.health_check(config), healthy)
            await asyncio.wait_for(provider._auth_refresh, 2)
            probe.assert_awaited_once_with("claude", True)

            provider._auth_cache = (key, time.monotonic() - 4000, healthy)
            probe.reset_mock()
            self.assertIs(await provider.health_check(config), fresh)
            probe.assert_awaited_once_with("claude", False)


class AntigravityReadOnlyTests(unittest.TestCase):
    def test_read_only_runs_keep_plan_mode_effective(self):
        provider = cli_llm.GEMINI_CLI_PROVIDER
        for worker, read_only in ((True, True), (False, False)):
            argv = provider._build_argv("agy", None, worker=worker, read_only=read_only)
            self.assertEqual(argv[argv.index("--mode") + 1], "plan")
            self.assertNotIn("--disable-slash-commands", argv)
            self.assertNotIn("permissions", json.loads(argv[argv.index("--settings") + 1]))
        argv = provider._build_argv("agy", None, worker=True, read_only=False)
        self.assertEqual(argv[argv.index("--mode") + 1], "accept-edits")
        self.assertIn("--disable-slash-commands", argv)
        # Headless Antigravity denies commands it cannot ask about and then stops
        # without an answer, so edit workers get the grant up front.
        settings = json.loads(argv[argv.index("--settings") + 1])
        self.assertEqual(settings["permissions"], {"allow": ["command(*)"]})
        self.assertFalse(settings["useG1Credits"])



class WorkerShellAccessTests(unittest.TestCase):
    """Edit workers can run tests and builds. Read-only runs and answers cannot."""

    def test_claude_edit_workers_may_run_commands_but_not_push(self):
        provider = cli_llm.CLAUDE_CLI_PROVIDER
        argv = provider._build_argv("claude", None, worker=True, read_only=False)
        self.assertEqual(argv[argv.index("--allowedTools") + 1], "Bash,PowerShell")
        self.assertIn("git push", argv[argv.index("--disallowedTools") + 1])
        for worker, read_only in ((True, True), (False, False)):
            argv = provider._build_argv("claude", None, worker=worker, read_only=read_only)
            self.assertNotIn("--allowedTools", argv)
            self.assertEqual(argv[argv.index("--permission-mode") + 1], "plan")

class WorkerMcpTests(unittest.IsolatedAsyncioTestCase):
    """Claude workers skip global MCP servers and plugins unless the project allows them."""

    async def argv_for(self, load_mcp):
        seen = []

        async def run(argv, *args, **kwargs):
            seen.append(argv)
            return 0, json.dumps({"type": "result", "subtype": "success", "result": "done",
                                  "usage": {"input_tokens": 1, "output_tokens": 1}}), ""

        provider = cli_llm.CLAUDE_CLI_PROVIDER
        with tempfile.TemporaryDirectory() as root, \
                patch.object(provider, "resolve_binary", return_value="claude"), \
                patch.object(cli_llm, "run_cli", side_effect=run):
            await provider.run_task("Edit a.py", root, read_only=False, load_mcp=load_mcp, early_finish=False)
        return seen[0]

    async def test_mcp_is_off_unless_the_project_turns_it_on(self):
        self.assertIn("--strict-mcp-config", await self.argv_for(False))
        self.assertNotIn("--strict-mcp-config", await self.argv_for(True))


class StopHookTests(unittest.TestCase):
    def test_project_stop_hook_keeps_the_full_wait(self):
        with tempfile.TemporaryDirectory() as root, tempfile.TemporaryDirectory() as home:
            self.assertFalse(cli_llm.claude_stop_hooks(root, home))
            settings = Path(root) / ".claude" / "settings.json"
            settings.parent.mkdir()
            settings.write_text(json.dumps({"hooks": {"Stop": [{"hooks": [{"type": "command", "command": "x"}]}]}}))
            self.assertTrue(cli_llm.claude_stop_hooks(root, home))


if __name__ == "__main__":
    unittest.main()
