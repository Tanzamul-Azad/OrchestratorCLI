"""Codex models a ChatGPT plan refuses are skipped, and the working one is remembered."""

import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from backend.services.providers import cli_llm
from backend.services.providers.base import ProviderHealthStatus

REFUSED = "\n".join(json.dumps(e) for e in (
    {"type": "thread.started", "thread_id": "t1"},
    {"type": "error", "message": "{\"error\":{\"message\":\"The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account.\"}}"},
    {"type": "turn.failed", "error": {"message": "The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account."}},
)).encode()
ANSWERED = "\n".join(json.dumps(e) for e in (
    {"type": "thread.started", "thread_id": "t2"},
    {"type": "item.completed", "item": {"type": "agent_message", "text": "OK"}},
    {"type": "turn.completed", "usage": {"input_tokens": 10, "cached_input_tokens": 0, "output_tokens": 2}},
)).encode()
WARNING_ONLY = json.dumps({"type": "error", "message": "Model metadata for `gpt-6.3-astra` not found. Defaulting to fallback metadata"})


class CodexModelFallbackTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        cli_llm._CODEX_MODELS.clear()
        self.addCleanup(cli_llm._CODEX_MODELS.clear)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.models_file = Path(folder.name) / "codex-models.json"
        saved = patch.object(cli_llm, "_codex_models_file", return_value=self.models_file)
        saved.start()
        self.addCleanup(saved.stop)
        healthy = type("H", (), {"status": ProviderHealthStatus.HEALTHY})()
        for item in (
            patch.object(cli_llm.CODEX_CLI_PROVIDER, "resolve_binary", return_value="codex"),
            patch.object(cli_llm.CODEX_CLI_PROVIDER, "health_check", AsyncMock(return_value=healthy)),
            patch.object(cli_llm, "discover_codex_models",
                         return_value=["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6-astra"]),
            patch.object(cli_llm, "codex_configured_model", return_value="gpt-6.3-astra"),
        ):
            item.start()
            self.addCleanup(item.stop)

    def test_detects_a_refused_model_but_not_a_metadata_warning(self):
        self.assertTrue(cli_llm.codex_model_rejected(REFUSED.decode(), ""))
        self.assertFalse(cli_llm.codex_model_rejected(WARNING_ONLY + "\n" + ANSWERED.decode(), ""))

    async def test_falls_back_and_remembers_the_working_model(self):
        calls = []

        async def run(argv, *args, **kwargs):
            model = argv[argv.index("--model") + 1] if "--model" in argv else None
            calls.append(model)
            return (0, ANSWERED.decode(), "") if model == "gpt-6-astra" else (1, REFUSED.decode(), "")

        with patch.object(cli_llm, "run_cli", side_effect=run):
            first = await cli_llm.CODEX_CLI_PROVIDER._run_prompt("Say OK", None, None, worker=False)
            self.assertEqual(first.content, "OK")
            # The configured default is gpt-6.3-astra, so it is not tried a second time.
            self.assertEqual(calls, [None, "gpt-6.2-astra", "gpt-6-astra"])
            calls.clear()
            await cli_llm.CODEX_CLI_PROVIDER._run_prompt("Say OK again", None, None, worker=False)
            self.assertEqual(calls, ["gpt-6-astra"])

    async def test_the_working_model_is_remembered_after_a_restart(self):
        async def run(argv, *args, **kwargs):
            model = argv[argv.index("--model") + 1] if "--model" in argv else None
            return (0, ANSWERED.decode(), "") if model == "gpt-6-astra" else (1, REFUSED.decode(), "")

        with patch.object(cli_llm, "run_cli", side_effect=run):
            await cli_llm.CODEX_CLI_PROVIDER._run_prompt("Say OK", None, None, worker=False)
        self.assertTrue(self.models_file.is_file())
        cli_llm._CODEX_MODELS.clear()  # a new app start
        calls = []

        async def run_again(argv, *args, **kwargs):
            calls.append(argv[argv.index("--model") + 1] if "--model" in argv else None)
            return 0, ANSWERED.decode(), ""

        with patch.object(cli_llm, "run_cli", side_effect=run_again):
            await cli_llm.CODEX_CLI_PROVIDER._run_prompt("Say OK", None, None, worker=False)
        self.assertEqual(calls, ["gpt-6-astra"])

    async def test_gives_up_with_a_clear_error_when_nothing_works(self):
        async def run(argv, *args, **kwargs):
            return 1, REFUSED.decode(), ""

        with patch.object(cli_llm, "run_cli", side_effect=run):
            with self.assertRaisesRegex(RuntimeError, "not available on your current plan"):
                await cli_llm.CODEX_CLI_PROVIDER._run_prompt("Say OK", None, None, worker=False)


if __name__ == "__main__":
    unittest.main()
