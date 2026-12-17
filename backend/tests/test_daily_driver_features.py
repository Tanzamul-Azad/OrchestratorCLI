"""Tests for all 5 daily-driver upgrades:
1. Visual Git Changes / Diff / Stage / Revert / Commit endpoints
2. Multimodal image attachments & CLI flags
3. Native CLI session persistence (--resume) & stale-resume fallback
4. Real-time worker output streaming (_format_live_stream & live_output)
5. Inline workspace File Explorer / Editor & localhost preview port detection
"""

from __future__ import annotations

import asyncio
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

import aiosqlite
from fastapi import HTTPException

from backend.api.routes.workspace import (
    GitCommitRequest,
    GitRevertRequest,
    GitStageRequest,
    WorkspaceFileSaveRequest,
    browse_local_directories,
    validate_path_endpoint,
    workspace_file_read,
    workspace_file_save,
    workspace_files_tree,
    workspace_git_changes,
    workspace_git_commit,
    workspace_git_diff,
    workspace_git_revert,
    workspace_git_stage,
    workspace_preview_ports,
)
from backend.services.orchestrator.intent import is_project_question
from backend.api.routes.orchestrator import _resolve_context_files
from backend.database.init_db import init_database
from backend.services.orchestrator.context import SharedContext
from backend.services.orchestrator.messages import TaskDivision
from backend.services.orchestrator.native_sessions import (
    clear_native_session,
    get_native_session,
    save_native_session,
)
from backend.services.orchestrator.workflow import (
    WORKERS,
    _format_live_stream,
    answer_run,
    enqueue_plan,
    run_next,
    session_runs,
)
from backend.services.providers import cli_llm
from backend.services.providers.base import CompletionResult


class GitAndFileEditorTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.repo = self.root / "repo"
        self.repo.mkdir()
        self.db_path = self.root / "studio.db"
        init_database(self.db_path)
        self.db = await aiosqlite.connect(self.db_path)
        self.db.row_factory = aiosqlite.Row
        await self.db.execute(
            "UPDATE workspaces SET path = ?, name = 'repo', is_active = 1 WHERE user_id = 1",
            (str(self.repo),),
        )
        await self.db.commit()

        def git(*args):
            subprocess.run(["git", *args], cwd=self.repo, check=True, capture_output=True, text=True)

        git("init")
        git("config", "user.email", "dev@example.com")
        git("config", "user.name", "Dev")
        (self.repo / "src").mkdir()
        (self.repo / "src" / "app.ts").write_text("export const x = 1;\n", encoding="utf-8")
        git("add", "-A")
        git("commit", "-m", "initial")

    async def asyncTearDown(self):
        await self.db.close()
        self.temp.cleanup()

    async def test_git_changes_diff_stage_revert_and_commit(self):
        # Modify tracked file and create an untracked file
        (self.repo / "src" / "app.ts").write_text("export const x = 2;\nexport const y = 3;\n", encoding="utf-8")
        (self.repo / "notes.md").write_text("# New note\nLine 2\n", encoding="utf-8")

        changes = await workspace_git_changes(self.db, 1)
        self.assertTrue(changes["is_repo"])
        by_path = {f["path"]: f for f in changes["files"]}
        self.assertIn("src/app.ts", by_path)
        self.assertIn("notes.md", by_path)
        self.assertTrue(by_path["notes.md"]["untracked"])
        self.assertEqual(by_path["src/app.ts"]["additions"], 2)
        self.assertEqual(by_path["src/app.ts"]["deletions"], 1)

        # Unified diff for tracked file
        diff_tracked = await workspace_git_diff("src/app.ts", False, self.db, 1)
        self.assertIn("-export const x = 1;", diff_tracked["diff"])
        self.assertIn("+export const x = 2;", diff_tracked["diff"])

        # Synthetic diff for untracked file
        diff_new = await workspace_git_diff("notes.md", False, self.db, 1)
        self.assertTrue(diff_new["untracked"])
        self.assertIn("+# New note", diff_new["diff"])

        # Revert rejects unconfirmed or traversal attempts
        with self.assertRaises(HTTPException):
            await workspace_git_revert(GitRevertRequest(path="src/app.ts", confirm=False), self.db, 1)
        with self.assertRaises(HTTPException):
            await workspace_git_revert(GitRevertRequest(path="../outside.txt", confirm=True), self.db, 1)

        # Delete untracked file cleanly
        rev_new = await workspace_git_revert(GitRevertRequest(path="notes.md", confirm=True), self.db, 1)
        self.assertEqual(rev_new["action"], "deleted_untracked")
        self.assertFalse((self.repo / "notes.md").exists())

        # Stage and commit tracked change
        await workspace_git_stage(GitStageRequest(paths=["src/app.ts"]), self.db, 1)
        commit_res = await workspace_git_commit(GitCommitRequest(message="Update app.ts"), self.db, 1)
        self.assertTrue(commit_res["ok"])
        self.assertTrue(commit_res["commit_hash"])
        after = await workspace_git_changes(self.db, 1)
        self.assertEqual(after["total"], 0)

        # Edit and revert tracked file back to HEAD
        (self.repo / "src" / "app.ts").write_text("broken\n", encoding="utf-8")
        await workspace_git_revert(GitRevertRequest(path="src/app.ts", confirm=True), self.db, 1)
        self.assertIn("export const x = 2;", (self.repo / "src" / "app.ts").read_text(encoding="utf-8"))

    async def test_nested_project_matches_git_paths_and_commits_only_this_folder(self):
        folder = self.repo / "src"
        await self.db.execute("UPDATE workspaces SET path=? WHERE user_id=1", (str(folder),))
        await self.db.commit()
        (folder / "app.ts").write_text("updated\n")
        (self.repo / "outside.txt").write_text("unrelated\n")
        result = await workspace_git_changes(self.db, 1)
        self.assertEqual([f["path"] for f in result["files"]], ["app.ts"])
        self.assertEqual(result["files"][0]["additions"], 1)
        diff = await workspace_git_diff("app.ts", False, self.db, 1)
        self.assertIn("+updated", diff["diff"])
        await workspace_git_commit(GitCommitRequest(message="subfolder only", stage_all=True), self.db, 1)
        self.assertEqual(subprocess.check_output(
            ["git", "show", "--format=", "--name-only", "HEAD"], cwd=self.repo, text=True
        ).strip(), "src/app.ts")
        (folder / "app.ts").write_text("later edit\n")
        await workspace_git_revert(GitRevertRequest(path="app.ts", confirm=True), self.db, 1)
        self.assertEqual((folder / "app.ts").read_text(), "updated\n")

    async def test_nested_staging_preserves_other_staged_files(self):
        folder = self.repo / "src"
        await self.db.execute("UPDATE workspaces SET path=? WHERE user_id=1", (str(folder),))
        await self.db.commit()
        (self.repo / "outside.txt").write_text("elsewhere")
        subprocess.run(["git", "add", "outside.txt"], cwd=self.repo, check=True)
        (folder / "app.ts").write_text("edited\n")
        await workspace_git_stage(GitStageRequest(all=True), self.db, 1)
        for stage_all in (False, True):
            with self.assertRaises(HTTPException) as err:
                await workspace_git_commit(GitCommitRequest(message="test", stage_all=stage_all), self.db, 1)
            self.assertEqual(err.exception.status_code, 409)
        await workspace_git_stage(GitStageRequest(all=True, unstage=True), self.db, 1)
        self.assertEqual(subprocess.check_output(
            ["git", "diff", "--cached", "--name-only"], cwd=self.repo, text=True
        ).strip(), "outside.txt")

    async def test_stale_editor_save_never_overwrites_agent_edits(self):
        path = self.repo / "src/app.ts"
        opened = await workspace_file_read("src/app.ts", self.db, 1)
        save = WorkspaceFileSaveRequest(path="src/app.ts", content="user edit", revision=opened["revision"])
        path.write_bytes(b"export const x = 2;\n")
        with self.assertRaises(HTTPException) as conflict:
            await workspace_file_save(save, self.db, 1)
        self.assertEqual(conflict.exception.status_code, 409)
        self.assertEqual(path.read_bytes(), b"export const x = 2;\n")
        path.unlink()
        with self.assertRaises(HTTPException) as conflict:
            await workspace_file_save(save, self.db, 1)
        self.assertEqual(conflict.exception.status_code, 409)
        self.assertFalse(path.exists())

    async def test_two_editors_and_crlf(self):
        path = self.repo / "src/app.ts"
        path.write_bytes(b"one\r\n")
        opened = await workspace_file_read("src/app.ts", self.db, 1)
        results = await asyncio.gather(*[
            workspace_file_save(WorkspaceFileSaveRequest(
                path="src/app.ts", content=value, revision=opened["revision"]
            ), self.db, 1) for value in ("two\n", "three\n")
        ], return_exceptions=True)
        self.assertEqual([r.status_code for r in results if isinstance(r, HTTPException)], [409])
        saved = next(r for r in results if isinstance(r, dict))
        self.assertEqual(saved["revision"], (await workspace_file_read("src/app.ts", self.db, 1))["revision"])
        self.assertTrue(path.read_bytes().endswith(b"\r\n"))

    async def test_inline_file_explorer_editor_and_preview_ports(self):
        (self.repo / "node_modules").mkdir()
        (self.repo / "node_modules" / "pkg.js").write_text("x", encoding="utf-8")
        (self.repo / "img.bin").write_bytes(b"\x00\x01\x02\x03")

        tree = await workspace_files_tree("", False, self.db, 1)
        names = [e["name"] for e in tree["entries"]]
        self.assertIn("src", names)
        self.assertNotIn("node_modules", names)
        self.assertNotIn(".git", names)

        read_res = await workspace_file_read("src/app.ts", self.db, 1)
        self.assertFalse(read_res["binary"])
        self.assertIn("export const x = 1;", read_res["content"])

        bin_res = await workspace_file_read("img.bin", self.db, 1)
        self.assertTrue(bin_res["binary"])

        save_res = await workspace_file_save(
            WorkspaceFileSaveRequest(path="src/app.ts", revision=read_res["revision"], content="export const x = 99;\n"), self.db, 1,
        )
        self.assertTrue(save_res["ok"])
        self.assertEqual((self.repo / "src" / "app.ts").read_text(encoding="utf-8"), "export const x = 99;\n")

        with self.assertRaises(HTTPException):
            await workspace_file_read("../studio.db", self.db, 1)

        ports = await workspace_preview_ports(1)
        self.assertIn("ports", ports)
        self.assertIsInstance(ports["ports"], list)


class MultimodalResumeAndStreamingTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.db_path = self.root / "resume.db"
        init_database(self.db_path)
        self.db = await aiosqlite.connect(self.db_path)
        self.db.row_factory = aiosqlite.Row
        await self.db.execute("UPDATE workspaces SET path = ? WHERE user_id = 1", (str(self.root),))
        await self.db.execute(
            "INSERT INTO sessions(id,user_id,workspace_id,title,status,session_type) VALUES (1,1,1,'Chat','active','chat')"
        )
        await self.db.commit()

    async def asyncTearDown(self):
        await self.db.close()
        self.temp.cleanup()

    async def test_resolve_context_files_handles_images_and_text(self):
        shared = self.root / "shared"
        shared.mkdir()
        (shared / "spec.md").write_text("Build a header", encoding="utf-8")
        (shared / "shot.png").write_bytes(b"\x89PNG\r\n\x1a\nfake-png-bytes")

        texts, images = await _resolve_context_files(self.db, 1, 1, ["spec.md", "shot.png"])
        self.assertEqual(len(texts), 1)
        self.assertIn("Build a header", texts[0])
        self.assertEqual(len(images), 1)
        self.assertEqual(images[0]["filename"], "shot.png")
        self.assertTrue(images[0]["path"].endswith("shot.png"))

    def test_cli_argv_supports_images_and_native_resume(self):
        shot = self.root / "ui.png"
        shot.write_bytes(b"\x89PNG\r\n\x1a\n")

        # Claude fresh + image + persist_session
        c_args = cli_llm.CLAUDE_CLI_PROVIDER._build_argv(
            "claude", "sonnet", worker=False, persist_session=True, image_paths=[str(shot)],
        )
        self.assertNotIn("--no-session-persistence", c_args)
        self.assertIn("--add-dir", c_args)
        self.assertIn("Read", c_args)

        # Claude resume
        c_resume = cli_llm.CLAUDE_CLI_PROVIDER._build_argv(
            "claude", "sonnet", worker=True, read_only=True, persist_session=True, resume_session_id="sess-abc123",
        )
        self.assertIn("--resume", c_resume)
        self.assertIn("sess-abc123", c_resume)

        # Codex fresh with image + persist
        x_args = cli_llm.CODEX_CLI_PROVIDER._build_argv(
            "codex", None, worker=True, read_only=True, persist_session=True, image_paths=[str(shot)],
        )
        self.assertNotIn("--ephemeral", x_args)
        self.assertIn("-i", x_args)
        self.assertIn(str(shot.resolve()), x_args)

        # Codex resume with image
        x_resume = cli_llm.CODEX_CLI_PROVIDER._build_argv(
            "codex", None, worker=True, read_only=False, persist_session=True,
            resume_session_id="thread-999", image_paths=[str(shot)],
        )
        self.assertEqual(x_resume[x_resume.index("exec") + 1], "resume")
        self.assertIn("thread-999", x_resume)
        self.assertIn("-i", x_resume)
        self.assertEqual(x_resume[-1], "-")

        # Agy resume + image dir
        g_resume = cli_llm.GEMINI_CLI_PROVIDER._build_argv(
            "agy", None, worker=True, read_only=True, resume_session_id="conv-777", image_paths=[str(shot)],
        )
        self.assertIn("--resume", g_resume)
        self.assertIn("conv-777", g_resume)
        self.assertIn("--add-dir", g_resume)

    async def test_native_session_isolation_and_stale_resume_fallback(self):
        await save_native_session(
            self.db, session_id=1, provider_slug="claude", profile="default",
            workspace_path=str(self.root), mode_kind="ask", native_session_id="claude-sess-111",
        )
        # Same key hits
        self.assertEqual(
            await get_native_session(
                self.db, session_id=1, provider_slug="claude", profile="default",
                workspace_path=str(self.root), mode_kind="ask",
            ),
            "claude-sess-111",
        )
        # Different profile or mode does not collide
        self.assertIsNone(
            await get_native_session(
                self.db, session_id=1, provider_slug="claude", profile="second",
                workspace_path=str(self.root), mode_kind="ask",
            )
        )
        self.assertIsNone(
            await get_native_session(
                self.db, session_id=1, provider_slug="claude", profile="default",
                workspace_path=str(self.root), mode_kind="worker_rw",
            )
        )
        await clear_native_session(
            self.db, session_id=1, provider_slug="claude", profile="default",
            workspace_path=str(self.root), mode_kind="ask",
        )
        self.assertIsNone(
            await get_native_session(
                self.db, session_id=1, provider_slug="claude", profile="default",
                workspace_path=str(self.root), mode_kind="ask",
            )
        )

        # Stale resume falls back automatically to fresh session
        ok_stdout = json.dumps({
            "type": "result", "subtype": "success", "is_error": False,
            "session_id": "fresh-sess-222", "result": "Recovered nicely",
            "usage": {"input_tokens": 10, "output_tokens": 5},
        })
        with (
            patch.object(cli_llm.CLAUDE_CLI_PROVIDER, "resolve_binary", return_value="claude"),
            patch.object(
                cli_llm, "run_cli", new_callable=AsyncMock,
                side_effect=[(1, "", "session not found"), (0, ok_stdout, "")],
            ) as run_mock,
        ):
            res = await cli_llm.CLAUDE_CLI_PROVIDER._run_prompt(
                "Full prompt with history", "sonnet", str(self.root), worker=True, read_only=True,
                persist_session=True, resume_session_id="stale-999", resume_prompt="Short follow-up",
            )
        self.assertEqual(run_mock.await_count, 2)
        self.assertIn("--resume", run_mock.await_args_list[0].args[0])
        self.assertNotIn("--resume", run_mock.await_args_list[1].args[0])
        self.assertEqual(res.content, "Recovered nicely")
        self.assertTrue(res.raw["resume_fell_back"])
        self.assertEqual(res.raw["native_session_id"], "fresh-sess-222")

    async def test_worker_live_output_streaming_and_json_unescaping(self):
        self.assertEqual(
            _format_live_stream('{"status":"done","summary":"## Updated\\nFixed `App.tsx`'),
            "## Updated\nFixed `App.tsx`",
        )
        self.assertEqual(_format_live_stream("Plain streamed text"), "Plain streamed text")

        ctx = SharedContext(1, str(self.root), "Update header")
        div = TaskDivision("Claude Code", "claude", "Update header component", task_id="single-edit", effort="small")
        meta = {"divisions": [vars(div)], "model": "local-dispatch"}
        await enqueue_plan(self.db, 1, 99, meta, ctx)
        await self.db.commit()

        observed_live = []

        async def fake_worker(prompt, workspace, model, effort, *, read_only, on_activity, on_answer_delta=None, **kwargs):
            self.assertIsNotNone(on_answer_delta)
            on_answer_delta('{"status":"done","summary":"Editing `Header.tsx`\\nAll checks')
            runs = await session_runs(self.db, 1)
            observed_live.append(runs[0].get("live_output"))
            return CompletionResult(
                '{"status":"done","summary":"Editing `Header.tsx`\\nAll checks passed."}',
                "claude-sonnet-5-5", "claude-cli",
                raw={"native_session_id": "worker-sess-42"},
            )

        with patch.object(WORKERS["claude"], "run_task", side_effect=fake_worker):
            await run_next(self.db)

        self.assertEqual(observed_live, ["Editing `Header.tsx`\nAll checks"])
        saved_sid = await get_native_session(
            self.db, session_id=1, provider_slug="claude", profile="default",
            workspace_path=str(self.root), mode_kind="worker_rw",
        )
        self.assertEqual(saved_sid, "worker-sess-42")

    async def test_interactive_needs_input_pauses_and_resumes_with_user_answer(self):
        ctx = SharedContext(1, str(self.root), "Add hero banner")
        div = TaskDivision("Claude Code", "claude", "Add a hero banner to the landing page", task_id="hero", effort="small")
        meta = {"divisions": [vars(div)], "model": "local-dispatch"}
        await enqueue_plan(self.db, 1, 105, meta, ctx)
        await self.db.commit()
        exec_id = meta["divisions"][0]["execution_id"]

        seen_resume_ids = []
        seen_resume_prompts = []

        async def first_turn(prompt, workspace, model, effort, *, read_only, on_activity, resume_session_id=None, resume_prompt=None, **kwargs):
            seen_resume_ids.append(resume_session_id)
            return CompletionResult(
                json.dumps({
                    "status": "needs_input",
                    "question": "Which style for the hero banner?",
                    "options": ["Minimal text", "Split with photo"],
                    "summary": "Pick a layout before editing Hero.tsx.",
                }),
                "claude-sonnet-5-5", "claude-cli",
                raw={"native_session_id": "hero-sess-1"},
            )

        async def second_turn(prompt, workspace, model, effort, *, read_only, on_activity, resume_session_id=None, resume_prompt=None, **kwargs):
            seen_resume_ids.append(resume_session_id)
            seen_resume_prompts.append(resume_prompt or prompt)
            return CompletionResult(
                json.dumps({"status": "done", "summary": "Updated Hero.tsx with Minimal text layout."}),
                "claude-sonnet-5-5", "claude-cli",
                raw={"native_session_id": "hero-sess-1"},
            )

        with patch.object(WORKERS["claude"], "run_task", side_effect=first_turn):
            await run_next(self.db)

        runs = await session_runs(self.db, 1)
        self.assertEqual(runs[0]["status"], "waiting")
        self.assertEqual(runs[0]["pending_question"]["question"], "Which style for the hero banner?")
        self.assertEqual(runs[0]["pending_question"]["options"], ["Minimal text", "Split with photo"])

        # Scheduler must NOT re-run while waiting for answer
        self.assertFalse(await run_next(self.db))

        # User answers -> resumes seamlessly with native session ID and answer
        ans = await answer_run(self.db, 1, exec_id, "Minimal text")
        self.assertTrue(ans["resumed"])
        with patch.object(WORKERS["claude"], "run_task", side_effect=second_turn):
            self.assertTrue(await run_next(self.db))

        final_runs = await session_runs(self.db, 1)
        self.assertEqual(final_runs[0]["status"], "done")
        self.assertIsNone(final_runs[0]["pending_question"])
        self.assertEqual(seen_resume_ids, [None, "hero-sess-1"])
        self.assertIn("Minimal text", seen_resume_prompts[0])

    def test_claude_activity_shows_safe_basename_and_redacts_sensitive_paths(self):
        def evt(name, path):
            return json.dumps({
                "type": "assistant",
                "message": {"content": [{"type": "tool_use", "name": name, "input": {"file_path": path}}]},
            }).encode()

        self.assertEqual(cli_llm._activity_from_cli("claude", evt("Read", "src/components/TopBar.tsx")), "Reading TopBar.tsx")
        self.assertEqual(cli_llm._activity_from_cli("claude", evt("Edit", "backend/core.py")), "Editing core.py")
        self.assertEqual(cli_llm._activity_from_cli("claude", evt("Read", "/app/.env.secret")), "Reading a project file")

    def test_agy_activity_shows_safe_basename_and_intent_matches_file_questions(self):
        agy_evt = json.dumps({
            "event": "step_update",
            "step_update": {
                "step_type": "tool",
                "state": "ACTIVE",
                "tool_name": "write_file",
                "tool_info": {"name": "write_file", "parameters": {"Path": "C:\\proj\\src\\App.tsx"}},
            },
        }).encode()
        self.assertEqual(cli_llm._activity_from_cli("agy", agy_evt), "Writing App.tsx")
        secret_evt = json.dumps({
            "event": "step_update",
            "step_update": {
                "step_type": "tool",
                "state": "ACTIVE",
                "tool_name": "read_file",
                "tool_info": {"name": "read_file", "parameters": {"Path": "C:\\proj\\.env.secret"}},
            },
        }).encode()
        self.assertEqual(cli_llm._activity_from_cli("agy", secret_evt), "Reading a project file")
        self.assertTrue(is_project_question("src/App.tsx e ki lekha ase?"))
        self.assertTrue(is_project_question("what's in TopBar.tsx?"))
        self.assertFalse(is_project_question("Update src/App.tsx to add a footer"))

    async def _silent_edit(self, target, text, owns=None):
        repo = self.root / "nested"
        (repo / "src").mkdir(parents=True)
        subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
        (repo / "src/app.ts").write_text("dirty 1")
        ctx = SharedContext(1, str(repo), "Update src/app.ts")
        div = TaskDivision("Antigravity CLI", "gemini", "Update src/app.ts to v=2",
                           task_id="edit-app", effort="small", owns_files=owns or [])
        await enqueue_plan(self.db, 1, 201, {"divisions": [vars(div)], "model": "local-dispatch"}, ctx)
        await self.db.commit()

        async def worker(prompt, workspace, *args, **kwargs):
            (Path(workspace) / target).write_text(text)
            return CompletionResult("", "gemini-4-hydrogen-low", "gemini-cli", raw={})

        with patch.object(WORKERS["gemini"], "run_task", side_effect=worker):
            await run_next(self.db)
        return (await session_runs(self.db, 1, str(repo)))[0]

    def assert_handed_over(self, result):
        # Never marked done. Another worker takes over and checks the files as they are now.
        self.assertEqual(result["status"], "queued")
        self.assertEqual([a["status"] for a in result["attempts"]], ["stopped"])

    async def test_unrelated_file_cannot_complete_a_silent_edit(self):
        result = await self._silent_edit("unrelated.txt", "new")
        self.assert_handed_over(result)

    async def test_silent_same_size_dirty_edit_detected(self):
        result = await self._silent_edit("src/app.ts", "dirty 2")
        self.assertEqual(result["status"], "done")
        self.assertIn("src/app.ts", result["output"])

    async def test_silent_rewrite_of_identical_bytes_is_not_a_change(self):
        result = await self._silent_edit("src/app.ts", "dirty 1", ["src/app.ts"])
        self.assert_handed_over(result)

    async def test_silent_partial_edits_are_not_done(self):
        result = await self._silent_edit("src/app.ts", "dirty 2", ["src/app.ts", "src/other.ts"])
        self.assert_handed_over(result)

    async def test_edit_worker_recovers_when_files_changed_without_final_summary(self):
        repo = self.root / "edit_repo"
        repo.mkdir()
        subprocess.run(["git", "init"], cwd=repo, check=True, capture_output=True)
        subprocess.run(["git", "config", "user.email", "t@example.com"], cwd=repo, check=True, capture_output=True)
        subprocess.run(["git", "config", "user.name", "T"], cwd=repo, check=True, capture_output=True)
        (repo / "app.ts").write_text("export const v = 1;\n", encoding="utf-8")
        subprocess.run(["git", "add", "-A"], cwd=repo, check=True, capture_output=True)
        subprocess.run(["git", "commit", "-m", "init"], cwd=repo, check=True, capture_output=True)

        val = await validate_path_endpoint(str(repo), require_existing=True)
        self.assertTrue(val["valid"])
        self.assertTrue(val["is_git_repo"])
        self.assertTrue(bool(val["branch"]))

        browse = await browse_local_directories(str(self.root), 1)
        self.assertTrue(any(d["name"] == "edit_repo" and d["is_git"] for d in browse["dirs"]))

        ctx = SharedContext(1, str(repo), "Update app.ts")
        div = TaskDivision("Antigravity CLI", "gemini", "Update app.ts to v=2", task_id="edit-app", effort="small")
        meta = {"divisions": [vars(div)], "model": "local-dispatch"}
        await enqueue_plan(self.db, 1, 200, meta, ctx)
        await self.db.commit()

        async def silent_edit_worker(prompt, workspace, model, effort, *, read_only, on_activity, **kwargs):
            (Path(workspace) / "app.ts").write_text("export const v = 2;\n", encoding="utf-8")
            return CompletionResult("", "gemini-4-hydrogen-low", "gemini-cli", raw={})

        with patch.object(WORKERS["gemini"], "run_task", side_effect=silent_edit_worker):
            await run_next(self.db)

        runs = await session_runs(self.db, 1, str(repo))
        self.assertEqual(runs[0]["status"], "done")
        self.assertIn("app.ts", runs[0]["output"])


if __name__ == "__main__":
    unittest.main()
