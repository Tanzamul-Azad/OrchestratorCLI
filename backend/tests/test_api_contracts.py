"""Offline contracts for project, terminal, dispatch, attachment and quota flows."""
import asyncio
from datetime import datetime, timezone, timedelta
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

import aiosqlite
import httpx

from backend.api.routes import orchestrator
from backend.api.websockets import terminals
from backend.config import settings
from backend.database.init_db import init_database
from backend.main import app
from backend.services import cli_installer, quota_service
from backend.services.cli_usage import parse_usage_from_text
from backend.services.orchestrator.messages import OrchestratorPlan
from backend.services.pty_service import PtySession, pty_manager


class ApiContracts(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.path = self.root / "audit.db"
        self.project = self.root / "project"
        self.project.mkdir()
        self.enterContext(patch.object(settings, "database_path", self.path))
        self.enterContext(patch.object(settings, "context_files_dir", self.root / "context"))
        init_database(str(self.path))
        self.db = await aiosqlite.connect(self.path)
        self.db.row_factory = aiosqlite.Row
        self.addAsyncCleanup(self.db.close)
        self.client = await self.enterAsyncContext(httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1:8000/api/",
        ))
        self.project_id = await self.select(self.project)

    async def select(self, path):
        res = await self.client.post("workspace/projects", json={"path": str(path)})
        self.assertEqual(res.status_code, 200, res.text)
        return res.json()["id"]

    async def test_legacy_runtime_column_precedes_schema_indexes(self):
        path = self.root / "legacy.db"
        async with aiosqlite.connect(path) as db:
            await db.execute("""CREATE TABLE cli_runtimes (
                id INTEGER PRIMARY KEY, session_id INTEGER NOT NULL, process_id INTEGER NOT NULL,
                command TEXT, working_directory TEXT, status TEXT, exit_code INTEGER,
                started_at TIMESTAMP, completed_at TIMESTAMP)""")
        init_database(str(path))
        async with aiosqlite.connect(path) as db:
            columns = {r[1]: r for r in await db.execute_fetchall("PRAGMA table_info(cli_runtimes)")}
            self.assertIn("provider_id", columns)
            self.assertFalse(columns["session_id"][3])

    async def test_browser_writes_require_app_origin(self):
        path = "sessions"
        payload = {"title": "New chat", "user_id": 1}
        for origin, expected in [("https://unrelated.invalid", 403), ("null", 403),
                                 ("http://127.0.0.1:5173", 201), ("http://127.0.0.1:8000", 201)]:
            result = await self.client.post(path, json=payload, headers={"Origin": origin})
            self.assertEqual(result.status_code, expected, result.text)

    async def test_project_switch_and_migration_replay(self):
        await self.select(self.root)
        self.assertEqual(await self.select(self.project), self.project_id)
        init = init_database(str(self.path))
        self.assertTrue(init.verify_database()["foreign_keys_enabled"])
        self.assertEqual(await self.db.execute_fetchall("PRAGMA foreign_key_check"), [])
        active = await self.db.execute_fetchall("SELECT id FROM workspaces WHERE is_active=1")
        self.assertEqual([row[0] for row in active], [self.project_id])
        with self.assertRaises(sqlite3.IntegrityError):
            await self.db.execute("UPDATE workspaces SET is_active=1")
        await self.db.rollback()

    async def test_dispatch_returns_chat_with_both_turns(self):
        with patch.object(orchestrator, "get_orchestrator_engine") as engine:
            engine.return_value.run = AsyncMock(return_value=OrchestratorPlan("Example plan"))
            res = await self.client.post("orchestrator/dispatch", json={"task": "Review project"})
        self.assertEqual(res.status_code, 200, res.text)
        sid = res.json()["session_id"]
        rows = await self.db.execute_fetchall("SELECT role,content FROM messages WHERE session_id=? ORDER BY id", (sid,))
        self.assertEqual([tuple(r) for r in rows], [("user", "Review project"), ("assistant", "Example plan")])

    async def test_custom_dispatch_previews_only_enabled_commands(self):
        body = {"slug": "sample-cli", "display_name": "Sample", "command": "sample", "args_template": "ask {prompt}"}
        req = {"agent_slug": "sample-cli", "task": "Explain this folder"}
        for enabled in [False, True]:
            result = await self.client.post("cli/custom", json={**body, "enabled": enabled})
            self.assertEqual(result.status_code, 201, result.text)
            result = await self.client.post("orchestrator/build-dispatch", json=req)
            if enabled:
                self.assertEqual(result.status_code, 200, result.text)
                self.assertIn("sample ask", result.json()["command"])
                self.assertFalse(result.json()["executed"])
            else:
                self.assertEqual(result.status_code, 409)
                self.assertEqual(result.json()["detail"], result.json()["error"]["message"])

    async def test_same_name_attachment_and_stream(self):
        res = await self.client.post("sessions", json={"user_id": 1, "title": "New chat"})
        sid = res.json()["id"]
        shared = self.project / "shared"
        shared.mkdir()
        (shared / "shot.png").write_bytes(b"old")
        res = await self.client.post("workspace/context", data={"session_id": sid},
                                     files={"file": ("shot.png", b"new", "image/png")})
        self.assertEqual(res.status_code, 201, res.text)
        fid = res.json()["id"]
        preview = await self.client.get(f"workspace/context/{fid}/content")
        self.assertEqual(preview.content, b"new")
        self.assertTrue(preview.headers["content-disposition"].startswith("inline"))
        body = {"session_id": sid, "message": "Describe it", "stream": True,
                "context_files": ["shot.png"], "context_file_ids": {"shot.png": fid}}
        with patch.object(orchestrator, "_plan_chat_request", new_callable=AsyncMock,
                          return_value=OrchestratorPlan("A sample")) as plan:
            res = await self.client.post("orchestrator/chat", json=body)
        events = [json.loads(line[6:]) for line in res.text.splitlines() if line.startswith("data: ")]
        self.assertEqual([e["type"] for e in events], ["start", "token", "done"], events)
        self.assertEqual(Path(plan.await_args.args[3].task_state["image_paths"][0]).read_bytes(), b"new")
        self.assertEqual(events[-1]["session_id"], sid)
        missing = await self.client.post("orchestrator/chat", json={
            **body, "stream": False, "context_file_ids": {"shot.png": fid + 1}})
        self.assertEqual(missing.status_code, 409)
        self.assertEqual((await self.db.execute_fetchall("SELECT COUNT(*) FROM messages"))[0][0], 2)

    async def test_rejected_skill_does_not_save_a_phantom_prompt(self):
        chat = await self.client.post("sessions", json={"title": "New chat", "user_id": 1})
        sid = chat.json()["id"]
        payload = {"session_id": sid, "message": "Check this", "stream": False, "skill_paths": ["missing.md"]}
        result = await self.client.post("orchestrator/chat", json=payload)
        self.assertEqual(result.status_code, 400, result.text)
        self.assertEqual(await self.db.execute_fetchall("SELECT id FROM messages"), [])
        self.assertEqual((await self.client.get(f"sessions/{sid}")).json()["title"], "New chat")

    async def test_text_attachment_survives_history_reload(self):
        chat = await self.client.post("sessions", json={"title": "New chat", "user_id": 1})
        sid = chat.json()["id"]
        result = await self.client.post("workspace/context", data={"session_id": sid},
                                        files={"file": ("notes.md", b"Hello")})
        fid = result.json()["id"]
        payload = {"session_id": sid, "message": "/status", "stream": False,
                   "context_files": ["notes.md"], "context_file_ids": {"notes.md": fid}}
        result = await self.client.post("orchestrator/chat", json=payload)
        self.assertEqual(result.status_code, 200, result.text)
        history = (await self.client.get(f"sessions/{sid}/messages")).json()
        self.assertEqual(history["messages"][0]["metadata"]["attachments"], [
            {"filename": "notes.md", "context_file_id": fid, "is_image": False}
        ])

    async def test_installer_async_status_and_no_empty_install(self):
        service = cli_installer.CLIInstallerService()
        with patch("backend.api.routes.installer.get_cli_installer_service", return_value=service), \
             patch.object(service, "status_all_async", return_value={
                 "node": {"installed": False, "meets_requirement": False, "min_required": 18},
                 "install_prefix": "sample", "clis": []}) as status, \
             patch.object(cli_installer, "ensure_node", new_callable=AsyncMock) as node:
            res = await self.client.get("installer/status")
            self.assertEqual(res.status_code, 200, res.text)
            status.assert_awaited_once()
            self.assertTrue((await self.client.get("installer/verify/grok")).json()["api_only"])
            res = await self.client.post("installer/install", json={"slugs": []})
            self.assertIn("stream_end", res.text)
            node.assert_not_awaited()

    async def test_concurrent_usage_and_expiry(self):
        await self.db.execute("""INSERT INTO provider_credentials
            (user_id, provider_id, credential_name, api_key, quota_limit, quota_used, quota_reset_at)
            VALUES (1, 1, 'test', 'example', 12, 12, '2020-01-01T00:00:00Z')""")
        await self.db.commit()
        await quota_service.record_cli_usage(self.db, 1, 1, parse_usage_from_text("Checking quota"))
        self.assertEqual((await quota_service.get_quota_state(self.db, 1, 1))["used"], 0)

        async def finish():
            async with aiosqlite.connect(self.path) as db:
                await quota_service.record_usage(db, 1, 1)

        await asyncio.gather(*(finish() for _ in range(12)))
        state = await quota_service.get_quota_state(self.db, 1, 1)
        self.assertEqual(state["used"], 12)
        self.assertEqual(state["status"], "exhausted")
        self.assertEqual(state, (await quota_service.get_quota_states_bulk(self.db, 1))[1])

    async def test_validation_does_not_echo_request(self):
        with self.assertLogs("backend.main", level="WARNING") as logs:
            res = await self.client.post("orchestrator/chat", json={"message": {"draft": "private sample"}})
        self.assertEqual(res.status_code, 422)
        self.assertNotIn("private sample", res.text + str(logs.output))

    async def test_reset_preserves_project_instructions(self):
        route = f"workspace/projects/{self.project_id}/instructions"
        saved = await self.client.put(route, json={"text": "Run the checks."})
        self.assertEqual(saved.status_code, 200)
        reset = await self.client.post("settings/reset")
        self.assertEqual(reset.status_code, 200, reset.text)
        self.assertEqual((await self.client.get(route)).json()["text"], "Run the checks.")

    async def test_clear_history_does_not_orphan_active_workers(self):
        chat = await self.client.post("sessions", json={"user_id": 1, "title": "Testing"})
        sid = chat.json()["id"]
        await self.db.execute(
            """INSERT INTO task_queue(session_id,division_id,agent_slug,payload,status)
               VALUES (?, 'workflow:1:1', 'codex', '{}', 'running')""", (sid,))
        await self.db.commit()
        for route in (f"sessions/{sid}", "sessions?confirm=true"):
            self.assertEqual((await self.client.delete(route)).status_code, 409)
        await self.db.execute("UPDATE task_queue SET status='done'")
        await self.db.commit()
        self.assertEqual((await self.client.delete(f"sessions/{sid}")).status_code, 204)
        self.assertEqual(await self.db.execute_fetchall("SELECT id FROM task_queue"), [])

    async def test_git_mutations_require_the_expected_project(self):
        for action, data in [("stage", {"all": True}), ("revert", {"path": "x", "confirm": True}),
                             ("commit", {"message": "test"})]:
            with patch("backend.api.routes.workspace._run_git_sync") as run:
                response = await self.client.post(f"workspace/git/{action}", json={
                    **data, "workspace_path": str(self.root)})
                self.assertEqual(response.status_code, 409)
                run.assert_not_called()

    async def test_shared_upload_and_delete_reject_stale_project(self):
        path = "workspace/shared"
        files = {"file": ("readme.md", b"sample")}
        current = {"workspace_path": str(self.project)}
        other = {"workspace_path": str(self.root)}
        self.assertEqual((await self.client.post(path, data=other, files=files)).status_code, 409)
        self.assertEqual((await self.client.post(path, data=current, files=files)).status_code, 201)
        result = await self.client.delete(path, params={**other, "path": "readme.md"})
        self.assertEqual(result.status_code, 409)
        self.assertEqual((self.project / "shared" / "readme.md").read_bytes(), b"sample")

    async def test_legacy_duplicate_selection_is_repaired_without_losing_folders(self):
        await self.db.execute("DROP INDEX idx_one_active_workspace")
        await self.db.execute("UPDATE workspaces SET is_active=1 WHERE is_active=0")
        await self.db.execute("UPDATE workspaces SET is_active=1 WHERE id=?", (self.project_id,))
        await self.db.execute("DELETE FROM schema_migrations WHERE name LIKE '010_%'")
        await self.db.commit()
        init_database(str(self.path))
        rows = await self.db.execute_fetchall("SELECT id FROM workspaces ORDER BY updated_at DESC, id DESC")
        self.assertEqual(len(rows), 2)
        active = await self.db.execute_fetchall("SELECT id FROM workspaces WHERE is_active=1")
        self.assertEqual([row[0] for row in active], [self.project_id])

    async def test_terminal_exit_uses_typed_status_and_pinned_workspace(self):
        session = PtySession(42, 1, "Sample", str(self.project))
        session._status = "running"
        session._dispatch("history")
        await self.select(self.root)
        received = []
        closed = asyncio.Event()

        class Socket:
            async def accept(self):
                pass

            async def send_text(self, text):
                msg = json.loads(text)
                received.append(msg)
                if msg["type"] == "status":
                    closed.set()

            async def receive_text(self):
                session._dispatch("more")
                session._status = "exited"
                session._exit_code = 2
                session._dispatch("exit", system=True)
                await closed.wait()
                raise terminals.WebSocketDisconnect()

        with patch.object(terminals, "_verify_ws_runtime", return_value=True), \
             patch.object(pty_manager, "get", return_value=session), \
             patch.object(pty_manager, "remove", side_effect=lambda _: session.kill()), \
             patch.object(orchestrator, "update_division_status_for_provider") as update:
            await asyncio.wait_for(terminals.terminal_socket(Socket(), 42), 2)
        self.assertEqual([m["data"] for m in received if m["type"] == "output"], ["history", "more"])
        self.assertEqual(received[-1], {"type": "status", "state": "exited", "exit_code": 2})
        self.assertEqual(update.await_args.kwargs["workspace"], str(self.project))
        self.assertEqual(update.await_args.args[3], "failed")
        self.assertEqual(session.subscriber_count(), 0)


def test_reset_and_malformed_usage():
    before = datetime.now(timezone.utc)
    reset = datetime.fromisoformat(parse_usage_from_text("Quota resets in 25 minutes")["reset_at"])
    assert before + timedelta(minutes=25) <= reset <= datetime.now(timezone.utc) + timedelta(minutes=25)
    assert parse_usage_from_text("resets at 2027-03-01T03:00+03:00")["reset_at"] == "2027-03-01T00:00:00+00:00"
    assert parse_usage_from_text("used , / ,") is None
    assert parse_usage_from_text("used 8,000 / 10,000, try again")["pct"] == 0.8
