"""First-run regressions. No network calls, desktop account, or npm required."""
import asyncio
import io
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

from backend.services import cli_installer as setup
from backend.services.providers import cli_llm


class InstallerTests(unittest.IsolatedAsyncioTestCase):
    def test_rejects_invalid_runtime_before_extraction(self):
        with tempfile.TemporaryDirectory() as folder, \
             patch.object(setup, "get_cli_prefix", return_value=Path(folder)), \
             patch.object(setup.urllib.request, "urlopen", return_value=io.BytesIO(b"unexpected archive")), \
             patch.object(setup.zipfile, "ZipFile") as archive:
            with self.assertRaisesRegex(ValueError, "checksum"):
                setup._install_portable_node()
            archive.assert_not_called()
            self.assertFalse(setup._portable_node().exists())

    def test_node_path_does_not_modify_parent(self):
        with tempfile.TemporaryDirectory() as folder, \
             patch.object(setup, "get_cli_prefix", return_value=Path(folder)), \
             patch.object(setup.sys, "platform", "win32"):
            target = setup._portable_node()
            target.mkdir(parents=True)
            before = os.environ["PATH"]
            self.assertEqual(setup._node_env()["PATH"], before)
            for name in ("node.exe", "npm.cmd"):
                (target / name).touch()
            self.assertEqual(setup._node_env()["PATH"].split(os.pathsep)[0], str(target))
            self.assertEqual(os.environ["PATH"], before)

    def test_failed_version_probe_is_not_installed(self):
        with patch.object(setup.shutil, "which", return_value="codex.cmd"), \
             patch.object(setup.subprocess, "run", return_value=setup.subprocess.CompletedProcess(
                 [], 1, "", "node is unavailable")):
            self.assertFalse(setup.detect_cli("codex-cli", "codex").installed)

    async def test_installer_exception_finishes_stream(self):
        async def collect():
            return [e async for e in setup.CLIInstallerService().install_cli_stream("codex-cli")]
        with patch.object(setup, "ensure_node", side_effect=OSError("offline")):
            result = await asyncio.wait_for(collect(), 2)
        self.assertEqual([e.status for e in result], [setup.InstallStatus.ERROR])

    async def test_windows_sandbox_check_uses_no_model(self):
        with patch.object(cli_llm, "run_cli", new_callable=AsyncMock,
                          return_value=(0, "ORCHESTRATOR_OK\n", "")) as run:
            await cli_llm.check_codex_windows_workspace("codex", "sample", read_only=True)
        args = run.await_args.args[0]
        self.assertEqual(args[:2], ["codex", "sandbox"])
        self.assertIn('sandbox_mode="read-only"', args)
        self.assertNotIn("exec", args)
        self.assertEqual(run.await_args.kwargs["cwd"], "sample")

    async def test_windows_sandbox_failure_stops_before_worker_prompt(self):
        from backend.services.providers.base import ProviderHealthStatus
        provider = cli_llm.CODEX_CLI_PROVIDER
        with patch.object(provider, "resolve_binary", return_value="codex"), \
             patch.object(provider, "health_check", new_callable=AsyncMock) as health, \
             patch.object(cli_llm.sys, "platform", "win32"), \
             patch.object(cli_llm, "run_cli", new_callable=AsyncMock,
                          return_value=(1, "", "setup refresh failed")) as run:
            health.return_value.status = ProviderHealthStatus.HEALTHY
            with self.assertRaisesRegex(RuntimeError, "Windows sandbox"):
                await provider._run_prompt("Edit sample", None, "sample", worker=True)
            run.assert_awaited_once()
            self.assertIn('sandbox_mode="workspace-write"', run.await_args.args[0])
            self.assertNotIn("prompt", run.await_args.kwargs)
