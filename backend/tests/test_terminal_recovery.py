"""Offline PTY lifecycle, overload and recovery contracts for supported OSes."""
import asyncio
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

import aiosqlite
from fastapi import HTTPException, WebSocket

from backend.api.routes import runtimes
from backend.api.websockets import terminals
from backend.config import settings
from backend.database.init_db import init_database
from backend.services import pty_service
from backend.services.pty_service import PtyManager, PtySession


async def eventually(predicate, timeout=5):
    async with asyncio.timeout(timeout):
        while not predicate():
            await asyncio.sleep(0.02)


class TerminalRecovery(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        directory = tempfile.TemporaryDirectory(prefix="orch terminal ")
        self.addCleanup(directory.cleanup)
        self.cwd = Path(directory.name)
        self.manager = PtyManager()
        self.manager.bind_loop(asyncio.get_running_loop())
        self.enterContext(patch.object(runtimes, "pty_manager", self.manager))
        self.enterContext(patch.object(terminals, "pty_manager", self.manager))
        self.addCleanup(self.manager.shutdown)

    async def database(self):
        path = self.cwd / "terminal.db"
        self.enterContext(patch.object(settings, "database_path", path))
        init_database(str(path))
        db = await aiosqlite.connect(path)
        db.row_factory = aiosqlite.Row
        self.addAsyncCleanup(db.close)
        return db

    def test_ring_buffer_caps_single_huge_write_and_replays_once(self):
        session = PtySession(1, None, "test", str(self.cwd))
        session._dispatch("x" * (session._HISTORY_CHARS * 2))
        self.assertEqual(len(session.buffer_snapshot()), session._HISTORY_CHARS)
        chunks = []
        replay = session.attach(chunks.append)
        session._dispatch("new")
        self.assertEqual(len(replay), session._HISTORY_CHARS)
        self.assertEqual(chunks, ["new"])
        self.assertTrue(session.buffer_snapshot().endswith("new"))
        self.assertEqual(len(session.buffer_snapshot()), session._HISTORY_CHARS)
        session.kill()

    async def test_overload_reports_gap_and_preserves_control_messages(self):
        queue = terminals._TerminalOutbox()
        queue.put({"type": "division.status", "status": "done"})
        queue.put({"type": "output", "data": "x" * queue._MAX_CHARS})
        queue.put({"type": "output", "data": "last"})
        queue.put({"type": "status", "state": "exited"})
        self.assertIn(f"Skipped {queue._MAX_CHARS}", (await queue.get())["data"])
        self.assertEqual((await queue.get())["type"], "division.status")
        self.assertEqual((await queue.get())["data"], "last")
        self.assertEqual((await queue.get())["state"], "exited")

    async def test_dead_sender_detaches_while_receive_blocked_and_can_reconnect(self):
        session = PtySession(12, None, "test", str(self.cwd))
        self.manager._sessions[12] = session
        session._status = "running"
        session._dispatch("before")
        blocked = asyncio.Event()
        cancelled = asyncio.Event()

        class BrokenSocket:
            async def accept(self):
                pass

            async def close(self, code):
                pass

            async def send_text(self, data):
                if json.loads(data)["type"] == "output":
                    await blocked.wait()
                    raise BrokenPipeError("peer disappeared")

            async def receive_text(self):
                blocked.set()
                try:
                    await asyncio.Future()
                finally:
                    cancelled.set()

        with patch.object(terminals, "_verify_ws_runtime", return_value=True):
            await asyncio.wait_for(terminals.terminal_socket(BrokenSocket(), 12), 2)
        self.assertTrue(cancelled.is_set())
        self.assertEqual(session.subscriber_count(), 0)
        timer = session._idle_timer
        session._dispatch(" offline")
        replay = session.attach(lambda _: None)
        self.manager._expire_idle(session, timer)
        self.assertIs(self.manager.get(12), session)
        self.assertEqual(replay, "before offline")

    async def test_shutdown_during_spawn_does_not_publish_late_session(self):
        started, release = threading.Event(), threading.Event()
        late = []

        def slow_start(session, loop, **kwargs):
            late.append(session)
            started.set()
            release.wait(3)

        with patch.object(PtySession, "start", slow_start):
            task = asyncio.create_task(asyncio.to_thread(self.manager.create, 1, None, "test", str(self.cwd)))
            await eventually(started.is_set)
            self.manager.shutdown()
            release.set()
            with self.assertRaisesRegex(RuntimeError, "cancelled"):
                await task
        self.assertEqual(late[0].status, "killed")
        self.assertFalse(self.manager.has(1))

    async def test_native_exit_without_client_persists_and_replays_before_status(self):
        db = await self.database()
        command = [sys.executable, "-c", "import os;print('final-output',flush=True);os._exit(7)"]
        with patch.object(pty_service, "_default_shell", return_value=command), \
             patch.object(pty_service, "_build_cli_env", return_value=dict(os.environ)):
            response = await runtimes.spawn_runtime(
                runtimes.SpawnRequest(workspace_path=str(self.cwd)), db, 1,
            )
        rid = response.runtime_id
        session = self.manager.get(rid)
        await eventually(lambda: session.status == "exited")
        async with asyncio.timeout(4):
            while True:
                detail = await runtimes.get_runtime(runtime_id=rid, include_logs=False, db=db, user_id=1)
                if detail.completed_at:
                    break
                await asyncio.sleep(0.02)
        self.assertEqual((detail.status.value, detail.exit_code), ("failed", 7))
        self.assertIn("token=", (await runtimes.refresh_ws_token(rid, 1)).ws_url)
        received = []

        class Reconnect:
            async def accept(self):
                pass

            async def close(self, code):
                self.code = code

            async def send_text(self, data):
                received.append(json.loads(data))

            async def receive_text(self):
                await asyncio.Future()

        with patch.object(terminals, "_verify_ws_runtime", return_value=True):
            await asyncio.wait_for(terminals.terminal_socket(Reconnect(), rid), 2)
        self.assertEqual([m["type"] for m in received], ["hello", "output", "status"])
        self.assertIn("final-output", received[1]["data"])
        self.assertEqual(received[-1]["exit_code"], 7)
        self.assertFalse(self.manager.has(rid))
        with self.assertRaises(HTTPException) as paused:
            await runtimes.pause_runtime(rid, db, 1)
        self.assertEqual(paused.exception.status_code, 409)

    async def test_native_pause_resume_disconnect_and_tree_cleanup(self):
        # Both processes self-expire if the test assertion fails.
        (self.cwd / "child.py").write_text(
            "import time\nfrom pathlib import Path\n"
            "for i in range(300):\n Path('child').write_text(str(i))\n time.sleep(.05)\n"
        )
        (self.cwd / "parent.py").write_text(
            "from pathlib import Path\nimport subprocess,sys,time\n"
            "subprocess.Popen([sys.executable,'child.py'])\n"
            "for i in range(300):\n Path('parent').write_text(str(i))\n time.sleep(.05)\n"
        )
        session = await asyncio.to_thread(
            self.manager.create, 2, None, "native", str(self.cwd),
            argv=[sys.executable, "parent.py"], env=dict(os.environ),
        )
        parent, child = self.cwd / "parent", self.cwd / "child"
        await eventually(lambda: parent.exists() and child.exists())
        session.pause()
        session.pause()  # A repeated request must not require a second resume.
        await asyncio.sleep(0.1)
        stamp = parent.stat().st_mtime_ns
        await asyncio.sleep(0.2)
        self.assertEqual(parent.stat().st_mtime_ns, stamp)
        session.resume()
        await eventually(lambda: parent.stat().st_mtime_ns != stamp)
        session._idle_seconds = 0.1
        callback = lambda _: None
        session.attach(callback)
        session.detach(callback)
        await eventually(lambda: session.status == "killed")
        await eventually(lambda: session._cleanup_thread is not None and not session._cleanup_thread.is_alive())
        self.assertFalse(self.manager.has(2))
        stamps = [p.stat().st_mtime_ns for p in (parent, child)]
        await asyncio.sleep(0.3)
        self.assertEqual(stamps, [p.stat().st_mtime_ns for p in (parent, child)])

    async def test_tied_log_timestamps_page_stably(self):
        db = await self.database()
        await db.execute("INSERT INTO cli_runtimes(id,command,working_directory) VALUES(1,'test','.')")
        await db.executemany(
            "INSERT INTO cli_logs(runtime_id,log_type,content,timestamp) VALUES(1,'stdout',?,'2026-01-01 00:00:00')",
            [(str(i),) for i in range(10000)],
        )
        await db.commit()
        recent = await runtimes.get_runtime(1, True, 3, 0, db, 1)
        earlier = await runtimes.get_runtime(1, True, 3, 3, db, 1)
        self.assertEqual([log.id for log in earlier.logs + recent.logs], list(range(9995, 10001)))

    async def test_native_asgi_auth_resize_disconnect_refresh_input_and_exit(self):
        db = await self.database()
        command = [sys.executable, "-u", "-c",
                   "print('ready'); text=input(); print('result='+text.upper())"]
        with patch.object(pty_service, "_default_shell", return_value=command), \
             patch.object(pty_service, "_build_cli_env", return_value=dict(os.environ)):
            result = await runtimes.spawn_runtime(
                runtimes.SpawnRequest(workspace_path=str(self.cwd)), db, 1,
            )
        rid = result.runtime_id
        session = self.manager.get(rid)

        async def connect(url, mode):
            incoming, frames = asyncio.Queue(), []
            incoming.put_nowait({"type": "websocket.connect"})

            async def send(event):
                frames.append(event)
                if event["type"] != "websocket.send":
                    return
                msg = json.loads(event["text"])
                if mode == "first" and "ready" in msg.get("data", ""):
                    incoming.put_nowait({"type": "websocket.disconnect", "code": 1006})
                if mode == "reconnect" and msg["type"] == "hello":
                    for payload in ({"type": "resize", "cols": 97, "rows": 33},
                                    {"type": "input", "data": "recover\r"}):
                        incoming.put_nowait({"type": "websocket.receive", "text": json.dumps(payload)})

            socket = WebSocket(
                {"type": "websocket", "headers": [], "query_string": url.split("?")[1].encode()},
                incoming.get, send,
            )
            await asyncio.wait_for(terminals.terminal_socket(socket, rid), 5)
            return frames

        await connect(result.ws_url, "first")
        self.assertTrue(session.is_alive())
        self.assertEqual(session.subscriber_count(), 0)
        replay = await connect(result.ws_url, "used")
        self.assertEqual(replay[-1]["code"], 4403)
        refreshed = await runtimes.refresh_ws_token(rid, 1)
        frames = await connect(refreshed.ws_url, "reconnect")
        self.assertEqual((session.cols, session.rows), (97, 33))
        self.assertEqual(frames[-1]["code"], 1000)
        messages = [json.loads(f["text"]) for f in frames if "text" in f]
        output = "".join(m["data"] for m in messages if m["type"] == "output")
        self.assertEqual(output.count("ready"), 1)
        self.assertIn("result=RECOVER", output)
        self.assertEqual(messages[-1]["exit_code"], 0)
        self.assertFalse(self.manager.has(rid))

    @unittest.skipIf(os.name == "nt", "POSIX controlling terminal")
    async def test_posix_foreground_job_termination_and_denied_start(self):
        (self.cwd / "job.py").write_text(
            "import time,os,signal\nfrom pathlib import Path\n"
            "signal.signal(signal.SIGHUP,signal.SIG_IGN)\n"
            "assert os.tcgetpgrp(0)==os.getpgrp()!=os.getsid(0)\n"
            "for i in range(200):\n Path('job').write_text(str(i))\n time.sleep(.05)\n"
        )
        session = await asyncio.to_thread(
            self.manager.create, 3, None, "shell", str(self.cwd),
            argv=["/bin/bash", "--noprofile", "--norc", "-i"], env=dict(os.environ),
        )
        import shlex
        session.write(f"{shlex.quote(sys.executable)} job.py\r")
        marker = self.cwd / "job"
        await eventually(marker.exists)
        self.manager.remove(3)
        await eventually(lambda: not session._cleanup_thread.is_alive())
        stamp = marker.stat().st_mtime_ns
        await asyncio.sleep(0.3)
        self.assertEqual(marker.stat().st_mtime_ns, stamp)
        with patch.object(pty_service.subprocess, "Popen", side_effect=PermissionError("access denied")):
            with self.assertRaisesRegex(RuntimeError, "access denied"):
                self.manager.create(4, None, "denied", str(self.cwd), env=dict(os.environ))
        self.assertFalse(self.manager.has(4))
        self.assertNotIn(4, self.manager._starting_ids)
