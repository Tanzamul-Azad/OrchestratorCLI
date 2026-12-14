import asyncio
import json
import tempfile
import unittest
from pathlib import Path

from backend.desktop_session import DesktopSession
from backend.services.orchestrator.intent import local_tools_only, single_worker_request
from backend.services.orchestrator.workflow import _small_workspace_state
from backend.services.providers.cli_llm import _codex_actions, _simple_local_read


class TestEfficiency(unittest.TestCase):
    def test_request_scope(self):
        text = "Assign a single Codex worker to fix addition. No network, no git."
        self.assertTrue(single_worker_request(text, {"codex": "Codex"}))
        self.assertTrue(local_tools_only(text))
        self.assertFalse(single_worker_request(text, {"claude": "Claude"}))
        self.assertFalse(single_worker_request(text + " Production.", {"codex": "Codex"}))
        self.assertFalse(local_tools_only("Check for no network errors"))
        self.assertFalse(local_tools_only(text + " Use my local MCP."))
        self.assertFalse(local_tools_only("Read the project and run tests"))

    def test_node_test_receipt_is_bounded_and_ignores_other_commands(self):
        command = "node --test game.test.js"
        footer = "private output\n# tests 6\n# pass 6\n# fail 0\n# skipped 0\n# cancelled 0\n# todo 0\n"
        def checks(cmd, output):
            event = {"type": "item.completed", "item": {"type": "command_execution",
                     "command": cmd, "exit_code": 0, "aggregated_output": output}}
            return _codex_actions(json.dumps(event), ".", command)["checks"]
        receipt, = checks('pwsh.exe -Command "' + command + '"', footer)
        self.assertEqual(receipt["tap"]["pass"], 6)
        self.assertNotIn("private", str(receipt))
        self.assertNotIn("tap", checks(command, footer.replace("pass 6", "pass 5"))[0])
        self.assertFalse(checks(command + " && echo other", footer))

    def test_receipt_includes_only_exact_commands(self):
        with tempfile.TemporaryDirectory() as cwd:
            rows = [{"type": "item.completed", "item": {
                "type": "command_execution", "command": command, "exit_code": 0,
                "aggregated_output": "private content",
            }} for command in [
                'pwsh.exe -Command "Get-Content -Raw a.js,b.js"',
                'pwsh.exe -Command "node test.js"',
                'echo "node test.js"', 'node test.js && echo token',
            ]]
            rows.append({"type": "item.completed", "item": {
                "type": "file_change", "changes": [{"path": "a.js"}, {"path": "../other"}],
            }})
            data = _codex_actions("\n".join(map(json.dumps, rows)), cwd, "edit a.js and run node test.js")
            self.assertEqual(data["checks"], [{"command": "node test.js", "exit_code": 0}])
            self.assertEqual(data["read_commands"], 1)
            self.assertEqual(data["patched"], ["a.js"])
            for secret in ("private content", "echo", "..", "other"):
                self.assertNotIn(secret, str(data))
        for compound in ("Get-Content ../a", "cat x; npm test", "cat $(cmd)", "cat /absolute", "cat x | something"):
            self.assertFalse(_simple_local_read(compound))

    def test_metadata_only_small_folder(self):
        with tempfile.TemporaryDirectory() as cwd:
            file = Path(cwd) / "demo.js"
            file.write_text("private content")
            before = _small_workspace_state(cwd)
            self.assertNotIn("private content", str(before))
            file.write_text("changed")
            self.assertNotEqual(before, _small_workspace_state(cwd))
            (Path(cwd) / "nested").mkdir()
            self.assertIsNone(_small_workspace_state(cwd))

    def test_desktop_session(self):
        async def run(kind, keys):
            events = []
            async def app(scope, receive, send):
                self.assertFalse(scope["headers"])
                events.append("accepted")
            async def send(event):
                events.append(event.get("status", event.get("code")))
            await DesktopSession(app, "local")(
                {"type": kind, "headers": [(b"x-orchestrator-session", k) for k in keys]}, None, send)
            return events[0]
        for kind in ("http", "websocket"):
            self.assertEqual(asyncio.run(run(kind, [b"local"])), "accepted")
            for keys in ([], [b"bad"], [b"local", b"local"]):
                self.assertEqual(asyncio.run(run(kind, keys)), 403 if kind == "http" else 1008)
