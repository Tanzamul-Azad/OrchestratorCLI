"""Git worktree isolation for parallel edit workers, tested against real temporary repositories."""
import asyncio
import hashlib
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import aiosqlite

from backend.database.init_db import init_database
from backend.services.orchestrator import workflow, worktrees
from backend.services.orchestrator.context import SharedContext
from backend.services.orchestrator.messages import OrchestratorPlan, TaskDivision
from backend.services.orchestrator.policy import Policy
from backend.services.orchestrator.workflow import WORKERS, enqueue_plan, run_next, session_runs
from backend.services.providers.base import CompletionResult

GIT = shutil.which("git")
# Test commands must never reach the repository the tests run from.
_ENV = {k: v for k, v in os.environ.items() if not k.upper().startswith("GIT_")}


def codex(prompt):
    """Whether this worker prompt carries the codex assignment. The team plan names both."""
    return "ASSIGNED TASK\nEdit for codex" in prompt


def git(cwd, *args):
    # GIT_OPTIONAL_LOCKS=0 keeps the checks themselves from refreshing the index.
    proc = subprocess.run([GIT, "-c", "commit.gpgsign=false", *args], cwd=cwd, capture_output=True,
                          env=dict(_ENV, GIT_OPTIONAL_LOCKS="0"))
    if proc.returncode:
        raise AssertionError(f"git {' '.join(args)} failed: {proc.stderr.decode(errors='replace')}")
    return proc.stdout.decode()


@unittest.skipUnless(GIT, "git is not installed")
class WorktreeCase(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="orchestrator-wt-test-", ignore_cleanup_errors=True)
        self.addCleanup(temp.cleanup)
        self.tmp = Path(temp.name).resolve()
        self.app = self.tmp / "app"
        self.patches = self.tmp / "patches"
        environment = patch.dict(os.environ, {"ORCHESTRATOR_WORKTREES": str(self.app),
                                              "ORCHESTRATOR_PATCHES": str(self.patches)})
        environment.start()
        self.addCleanup(environment.stop)
        self.addCleanup(worktrees._release_sessions)
        self.repo = self.tmp / "proj"
        self.repo.mkdir()
        git(self.repo, "init", "-q", "-b", "main")
        for key, value in (("user.email", "test@example.com"), ("user.name", "Test"), ("core.autocrlf", "false")):
            git(self.repo, "config", key, value)
        self.write("src/app.js", "line 1\nline 2\nline 3\nline 4\nline 5\n")
        self.write("src/util.js", "export const util = 1;\n")
        self.write("README.md", "# Project\n")
        git(self.repo, "add", ".")
        git(self.repo, "commit", "-q", "-m", "init")

    def write(self, name, text, base=None):
        path = (base or self.repo) / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(text.encode())

    def read(self, name, base=None):
        return ((base or self.repo) / name).read_bytes().decode()

    def state(self):
        """Everything in the user's checkout that Orchestrator must leave alone."""
        return {
            "branch": git(self.repo, "symbolic-ref", "HEAD").strip(),
            "head": git(self.repo, "rev-parse", "HEAD").strip(),
            "index": hashlib.sha256((self.repo / ".git" / "index").read_bytes()).hexdigest(),
            "stash": git(self.repo, "stash", "list", "--format=%H %gs"),
            "refs": git(self.repo, "for-each-ref", "--format=%(refname) %(objectname)"),
            "worktrees": git(self.repo, "worktree", "list", "--porcelain"),
        }

    def apply_patch(self, folder, patch_file, *options):
        """`git apply` in a plain folder that holds the worker's starting files."""
        env = dict(_ENV, GIT_CEILING_DIRECTORIES=str(Path(folder).parent))
        proc = subprocess.run([GIT, "-c", "core.autocrlf=false", "apply", *options, str(patch_file)],
                              cwd=folder, capture_output=True, env=env)
        self.assertEqual(proc.returncode, 0, proc.stderr.decode(errors="replace"))

    def leftovers(self):
        """Worktrees, markers and private data still in the app's folder."""
        if not self.app.is_dir():
            return []
        return sorted(entry.name for session in self.app.iterdir() if session.is_dir() for entry in session.iterdir())


class WorktreeTests(WorktreeCase):
    async def test_owned_change_merges_back(self):
        # The user has an unstaged edit and an untracked file when the worker starts.
        self.write("src/app.js", "line 1\nline 2\nline 3\nline 4\nline 5\nuser line 6\n")
        self.write("src/notes.txt", "untracked user file\n")
        before = self.state()
        tree = await worktrees.create(self.repo / "src", "workflow:7:0",
                                      {"owns_files": ["app.js", "lib/new.js"], "reads_files": ["util.js"]})
        try:
            work = tree.directory
            self.assertTrue(work.is_relative_to(self.app))
            self.assertFalse(work.is_relative_to(self.repo))
            self.assertEqual(self.read("app.js", work), self.read("src/app.js"))
            self.assertEqual(self.read("notes.txt", work), "untracked user file\n")
            self.assertEqual(self.read("lib/new.js", work), "")  # placeholder for the new owned file
            self.assertIn("`app.js`, `lib/new.js`", tree.note())
            self.write("app.js", self.read("app.js", work).replace("line 1", "worker line 1"), work)
            self.write("lib/new.js", "export const created = true;\n", work)
            # Meanwhile the user edits another part of the same file.
            self.write("src/app.js", self.read("src/app.js").replace("line 5", "user line 5"))
            outcome = await tree.apply()
        finally:
            await tree.close()
        self.assertEqual(sorted(outcome.applied), ["app.js", "lib/new.js"])
        self.assertEqual(outcome.discarded, [])
        self.assertEqual(self.read("src/app.js"), "worker line 1\nline 2\nline 3\nline 4\nuser line 5\nuser line 6\n")
        self.assertEqual(self.read("src/lib/new.js"), "export const created = true;\n")
        self.assertFalse(work.exists())
        self.assertEqual(self.leftovers(), [])
        self.assertEqual(self.state(), before)

    async def test_parallel_edits_are_automatic_in_git_projects_only(self):
        plain = self.tmp / "plain"
        plain.mkdir()
        self.assertEqual(worktrees.allowed(Policy(), self.repo), "worktree")
        self.assertIsNone(worktrees.allowed(Policy(), plain))
        self.assertEqual(worktrees.allowed(Policy(isolated=True), plain), "any")
        self.assertIsNone(worktrees.allowed(Policy(isolated=False), self.repo))

    async def test_dependencies_are_linked_and_survive_cleanup(self):
        (self.repo / ".gitignore").write_text("node_modules/\n.venv/\n")
        self.write("node_modules/lib/index.js", "module.exports = 1;\n")
        self.write(".venv/pyvenv.cfg", "home = C:/Python\n")
        self.write(".venv/Lib/site.py", "x = 1\n")
        tree = await worktrees.create(self.repo, "job", {"owns_files": ["src/app.js"]})
        try:
            work = tree.directory
            self.assertEqual(self.read("node_modules/lib/index.js", work), "module.exports = 1;\n")
            self.assertEqual(self.read(".venv/Lib/site.py", work), "x = 1\n")
            self.write("src/app.js", "changed\n", work)
            outcome = await tree.apply()
        finally:
            await tree.close()
        self.assertEqual(outcome.applied, ["src/app.js"])
        self.assertEqual(outcome.discarded, [])
        # Removing the worktree unlinks the dependencies; the project's own copies stay.
        self.assertFalse(tree.path.exists())
        self.assertEqual(self.read("node_modules/lib/index.js"), "module.exports = 1;\n")
        self.assertEqual(self.read(".venv/Lib/site.py"), "x = 1\n")

    async def test_non_owned_change_is_discarded(self):
        tree = await worktrees.create(self.repo, "job", {"owns_files": ["src/app.js"], "reads_files": ["src/util.js"]})
        try:
            work = tree.directory
            self.write("src/app.js", "rewritten\n", work)
            self.write("src/util.js", "export const util = 2;\n", work)   # a declared read file
            self.write("README.md", "# Changed\n", work)                  # an unrelated tracked file
            self.write("src/extra.js", "new file\n", work)                # a file nobody owns
            self.write("src/__pycache__/app.cpython-313.pyc", "\0", work)  # a test cache
            outcome = await tree.apply()
        finally:
            await tree.close()
        self.assertEqual(outcome.applied, ["src/app.js"])
        self.assertEqual(sorted(outcome.discarded), ["README.md", "src/extra.js", "src/util.js"])
        self.assertIn("Not applied", outcome.note())
        self.assertEqual(self.read("src/app.js"), "rewritten\n")
        self.assertEqual(self.read("src/util.js"), "export const util = 1;\n")
        self.assertEqual(self.read("README.md"), "# Project\n")
        self.assertFalse((self.repo / "src" / "extra.js").exists())
        self.assertFalse((self.repo / "src" / "__pycache__").exists())

    async def test_conflicting_user_edit_blocks_the_division(self):
        before = self.state()
        tree = await worktrees.create(self.repo, "job", {"owns_files": ["src/app.js", "src/util.js", "src/new.js"]})
        try:
            work = tree.directory
            self.write("src/app.js", self.read("src/app.js").replace("line 3", "worker line 3"), work)
            self.write("src/util.js", "export const util = 3;\n", work)
            self.write("src/new.js", "worker\n", work)
            # The user changes the same line while the worker runs.
            user = self.read("src/app.js").replace("line 3", "user line 3")
            self.write("src/app.js", user)
            with self.assertRaises(worktrees.WorktreeError) as raised:
                await tree.apply()
        finally:
            await tree.close()
        self.assertIn("`src/app.js`", str(raised.exception))
        self.assertIn("Nothing was applied", str(raised.exception))
        self.assertEqual(self.read("src/app.js"), user)
        # All or nothing: the files that would have merged cleanly are untouched too.
        self.assertEqual(self.read("src/util.js"), "export const util = 1;\n")
        self.assertFalse((self.repo / "src" / "new.js").exists())
        self.assertEqual(self.leftovers(), [])
        self.assertEqual(self.state(), before)

    async def test_file_created_by_both_sides_blocks(self):
        tree = await worktrees.create(self.repo, "job", {"owns_files": ["src/new.js"]})
        try:
            self.write("src/new.js", "worker\n", tree.directory)
            self.write("src/new.js", "user\n")
            with self.assertRaises(worktrees.WorktreeError):
                await tree.apply()
        finally:
            await tree.close()
        self.assertEqual(self.read("src/new.js"), "user\n")

    async def test_blocked_merge_keeps_the_workers_changes_as_a_patch(self):
        before = self.state()
        base = {"src/app.js": self.read("src/app.js"), "src/util.js": self.read("src/util.js")}
        worker = {"src/app.js": base["src/app.js"].replace("line 3", "worker line 3"),
                  "src/util.js": "export const util = 3;\n",
                  "src/lib/new.js": "export const created = true;\n"}
        tree = await worktrees.create(self.repo / "src", "workflow:7:0",
                                      {"owns_files": ["app.js", "util.js", "lib/new.js"]})
        try:
            for name, text in worker.items():
                self.write(name.removeprefix("src/"), text, tree.directory)
            user = base["src/app.js"].replace("line 3", "user line 3")
            self.write("src/app.js", user)
            with self.assertRaises(worktrees.WorktreeError) as raised:
                await tree.apply()
        finally:
            await tree.close()
        kept = raised.exception.patch
        self.assertIsNotNone(kept)
        self.assertTrue(kept.is_file())
        self.assertEqual(kept.parent, self.patches)
        self.assertIn(f"`{kept}`", str(raised.exception))
        self.assertIn("Nothing was applied", str(raised.exception))
        # The project is exactly as the user left it.
        self.assertEqual(self.read("src/app.js"), user)
        self.assertEqual(self.read("src/util.js"), base["src/util.js"])
        self.assertFalse((self.repo / "src" / "lib").exists())
        self.assertEqual(self.state(), before)
        self.assertEqual(self.leftovers(), [])
        # Applied to the files the worker started from, the patch gives back the worker's files.
        start = self.tmp / "start"
        for name, text in base.items():
            self.write(name, text, start)
        self.apply_patch(start, kept, "--check")
        self.apply_patch(start, kept)
        for name, text in worker.items():
            self.assertEqual(self.read(name, start), text)

    async def test_patch_is_never_written_into_the_project(self):
        with patch.dict(os.environ, {"ORCHESTRATOR_PATCHES": str(self.repo / "patches")}):
            tree = await worktrees.create(self.repo, "job", {"owns_files": ["src/app.js"]})
            try:
                self.write("src/app.js", "worker\n", tree.directory)
                self.write("src/app.js", "user\n")
                with self.assertRaises(worktrees.WorktreeError) as raised:
                    await tree.apply()
            finally:
                await tree.close()
        self.assertIsNone(raised.exception.patch)
        self.assertNotIn(".patch", str(raised.exception))
        self.assertFalse((self.repo / "patches").exists())

    async def test_old_and_oversized_patches_are_not_kept(self):
        self.patches.mkdir()
        (self.patches / "notes.txt").write_text("the user's own file")
        tree = await worktrees.create(self.repo, "job", {"owns_files": ["src/app.js"]})
        try:
            edits = [("src/app.js", b"before\n", b"after\n")]
            with patch.object(worktrees, "KEEP_PATCHES", 2):
                kept = [tree._save_patch(edits) for _ in range(3)]
            with patch.object(worktrees, "MAX_PATCH", 10):
                self.assertIsNone(tree._save_patch(edits))
        finally:
            await tree.close()
        self.assertEqual(len(set(kept)), 3)
        left = sorted(path.name for path in self.patches.glob("*.patch"))
        self.assertEqual(len(left), 2)
        self.assertIn(kept[-1].name, left)
        self.assertTrue((self.patches / "notes.txt").exists())

    async def test_delete_needs_a_copy_in_git(self):
        tree = await worktrees.create(self.repo, "job", {"owns_files": ["src/util.js"]})
        try:
            os.remove(tree.directory / "src" / "util.js")
            outcome = await tree.apply()
        finally:
            await tree.close()
        self.assertEqual(outcome.applied, ["src/util.js"])
        self.assertFalse((self.repo / "src" / "util.js").exists())  # committed, so git can restore it

        self.write("README.md", "# Project\nnotes that exist only here\n")
        tree = await worktrees.create(self.repo, "job", {"owns_files": ["README.md"]})
        try:
            os.remove(tree.directory / "README.md")
            with self.assertRaises(worktrees.WorktreeError) as raised:
                await tree.apply()
        finally:
            await tree.close()
        self.assertIn("deleted", str(raised.exception))
        self.assertEqual(self.read("README.md"), "# Project\nnotes that exist only here\n")
        self.assertIn(b"deleted file mode", raised.exception.patch.read_bytes())

    async def test_non_git_folder_falls_back_to_staged_edit(self):
        plain = self.tmp / "plain"
        plain.mkdir()
        (plain / "a.js").write_text("a")
        single, multi = {"owns_files": ["a.js"]}, {"owns_files": ["a.js", "b.js"]}
        self.assertIsNone(worktrees.repository(plain))
        self.assertEqual(worktrees.modes(plain, [single, multi]), ["copy", None])
        self.assertIsNone(await worktrees.prepare(plain, "job", single))
        with self.assertRaises(worktrees.WorktreeError) as raised:
            await worktrees.prepare(plain, "job", multi)
        self.assertIn("Parallel copies", str(raised.exception))
        # A folder inside a repository that is not part of any commit is not a git project either.
        scratch = self.repo / "scratch"
        scratch.mkdir()
        (scratch / "a.js").write_text("a")
        self.assertIsNone(worktrees.repository(scratch))
        self.assertEqual(worktrees.modes(scratch, [single]), ["copy"])
        self.assertEqual(worktrees.modes(self.repo / "src", [{"owns_files": ["app.js"]}, multi]),
                         ["worktree", "worktree"])
        self.assertEqual(self.leftovers(), [])

    async def test_cleanup_when_creation_fails(self):
        # A merge in progress: git cannot record the user's files, so nothing may stay behind.
        git(self.repo, "checkout", "-q", "-b", "other")
        self.write("src/util.js", "export const util = 'other';\n")
        git(self.repo, "commit", "-q", "-am", "other")
        git(self.repo, "checkout", "-q", "main")
        self.write("src/util.js", "export const util = 'main';\n")
        git(self.repo, "commit", "-q", "-am", "main")
        subprocess.run([GIT, "merge", "-q", "other"], cwd=self.repo, capture_output=True, env=_ENV)
        before = self.state()
        with self.assertRaises(worktrees.WorktreeError) as raised:
            await worktrees.create(self.repo, "job", {"owns_files": ["src/app.js", "src/util.js"]})
        self.assertIn("could not record your uncommitted changes", str(raised.exception))
        self.assertEqual(self.leftovers(), [])
        self.assertEqual(self.state(), before)

        git(self.repo, "merge", "--abort")
        before = self.state()
        with patch.object(worktrees.Worktree, "_prepare", side_effect=OSError("disk full")):
            with self.assertRaises(worktrees.WorktreeError) as raised:
                await worktrees.create(self.repo, "job", {"owns_files": ["src/app.js"]})
        self.assertIn("disk full", str(raised.exception))
        self.assertEqual(self.leftovers(), [])
        self.assertEqual(self.state(), before)

    async def test_user_branch_index_and_stash_are_unchanged(self):
        git(self.repo, "checkout", "-q", "-b", "feature")
        self.write("README.md", "# Stashed by the user\n")
        git(self.repo, "stash", "push", "-q", "-m", "user stash")
        self.write("src/util.js", "export const util = 'staged';\n")
        git(self.repo, "add", "src/util.js")
        self.write("src/app.js", self.read("src/app.js") + "unstaged\n")
        self.write("src/untracked.js", "untracked\n")
        before = self.state()
        self.assertIn("user stash", before["stash"])

        tree = await worktrees.create(self.repo, "job", {"owns_files": ["src/app.js", "src/util.js"]})
        try:
            self.assertEqual(self.read("src/util.js", tree.directory), "export const util = 'staged';\n")
            self.assertTrue(self.read("src/app.js", tree.directory).endswith("unstaged\n"))
            self.write("src/app.js", "worker\n", tree.directory)
            outcome = await tree.apply()
        finally:
            await tree.close()
        self.assertEqual(outcome.applied, ["src/app.js"])
        self.assertEqual(outcome.refs, [])
        self.assertEqual(self.read("src/app.js"), "worker\n")
        self.assertEqual(self.state(), before)
        self.assertEqual(git(self.repo, "diff", "--cached", "--name-only").strip(), "src/util.js")

    async def test_refs_the_worker_creates_are_reported(self):
        tree = await worktrees.create(self.repo, "job", {"owns_files": ["src/app.js"]})
        try:
            git(tree.directory, "branch", "worker-branch")  # a worker that ignores its instructions
            outcome = await tree.apply()
        finally:
            await tree.close()
        self.assertEqual(outcome.refs, ["refs/heads/worker-branch"])
        self.assertIn("worker-branch", outcome.note())

    async def test_sweep_removes_only_worktrees_of_ended_processes(self):
        tree = await worktrees.create(self.repo, "job", {"owns_files": ["src/app.js"]})
        path = tree.path
        # A backend that crashed: its lock is gone, its worktree is still registered.
        with worktrees._SESSIONS_LOCK:
            folder, handle = worktrees._SESSIONS.pop(os.path.normcase(str(worktrees.root().resolve())))
        handle.close()
        # Another backend that is still running holds the lock of its own folder.
        live = self.app / "s-1-abcdef"
        live.mkdir()
        (live / "keep.txt").write_text("in use")
        lock = open(self.app / "s-1-abcdef.lock", "xb")
        self.addCleanup(lock.close)
        self.assertTrue(worktrees._claim(lock))

        self.assertEqual(worktrees.sweep(), 1)
        tree.closed = True
        self.assertFalse(path.exists())
        self.assertFalse(folder.exists())
        self.assertEqual(git(self.repo, "worktree", "list", "--porcelain").count("worktree "), 1)
        self.assertTrue((live / "keep.txt").exists())

    async def test_sweep_after_a_crash_keeps_linked_dependencies(self):
        (self.repo / ".gitignore").write_text("node_modules/\n")
        self.write("node_modules/lib/index.js", "module.exports = 1;\n")
        tree = await worktrees.create(self.repo, "job", {"owns_files": ["src/app.js"]})
        path = tree.path
        with worktrees._SESSIONS_LOCK:
            folder, handle = worktrees._SESSIONS.pop(os.path.normcase(str(worktrees.root().resolve())))
        handle.close()
        self.assertEqual(worktrees.sweep(), 1)
        tree.closed = True
        self.assertFalse(path.exists())
        self.assertEqual(self.read("node_modules/lib/index.js"), "module.exports = 1;\n")

    async def test_links_into_the_worktree_become_project_names(self):
        tree = await worktrees.create(self.repo / "src", "job", {"owns_files": ["app.js"]})
        try:
            target = tree.directory / "app.js"
            text = tree.relink(f"Changed [app.js]({target.as_uri()}#L2) and {target}")
        finally:
            await tree.close()
        self.assertEqual(text, "Changed `app.js` and app.js")


class WorkflowWorktreeTests(WorktreeCase):
    async def asyncSetUp(self):
        path = self.tmp / "queue.db"
        init_database(str(path))
        self.db = await aiosqlite.connect(path)
        self.addAsyncCleanup(self.db.close)
        self.db.row_factory = aiosqlite.Row
        await self.db.execute("INSERT INTO sessions (id,user_id,title) VALUES (1,1,'Test')")
        await self.db.execute("UPDATE providers SET is_enabled=1 WHERE name IN ('codex','gemini')")
        await self.db.commit()

    async def queue(self, workspace, owns):
        divisions = [TaskDivision(agent, agent, f"Edit for {agent}", task_id=agent, owns_files=files)
                     for agent, files in zip(("codex", "gemini"), owns)]
        ctx = SharedContext(1, str(workspace), "Edit the project")
        ctx.task_state.update(policy=Policy(isolated=True))
        meta = OrchestratorPlan("Plan", divisions=divisions).to_metadata_dict()
        await enqueue_plan(self.db, 1, 7, meta, ctx)
        await self.db.commit()
        return meta

    async def run_both(self, worker):
        active = {}
        with (patch.object(WORKERS["codex"], "run_task", side_effect=worker),
              patch.object(WORKERS["gemini"], "run_task", side_effect=worker)):
            self.assertTrue(await run_next(self.db, active))
            self.assertTrue(await run_next(self.db, active))
            await asyncio.gather(*active, return_exceptions=True)
        return {run["agent"]: run for run in await session_runs(self.db, 1)}

    async def test_parallel_divisions_run_in_worktrees(self):
        meta = await self.queue(self.repo / "src", [["app.js", "lib/a.js"], ["util.js", "lib/b.js"]])
        self.assertTrue(all(d["isolated"] for d in meta["divisions"]))
        self.assertEqual({d["isolation"] for d in meta["divisions"]}, {"worktree"})
        before = self.state()
        folders, release = {}, asyncio.Event()

        async def worker(prompt, directory, *args, **kwargs):
            directory = Path(directory)
            mine = ("app.js", "lib/a.js") if codex(prompt) else ("util.js", "lib/b.js")
            folders[mine[0]] = (directory, prompt)
            for name in mine:
                self.write(name, f"{name} by worker\n", directory)
            self.write("README.md", "worker touched this\n", directory.parent)  # outside the task
            if len(folders) == 2:
                release.set()
            await asyncio.wait_for(release.wait(), 20)  # both run at the same time
            link = f"[{mine[0]}]({(directory / mine[0]).as_uri()})"
            return CompletionResult(json.dumps({"status": "done", "summary": f"Updated {link}"}), "m", "codex-cli", raw={})

        runs = await self.run_both(worker)
        self.assertEqual({agent: run["status"] for agent, run in runs.items()}, {"codex": "done", "gemini": "done"})
        self.assertTrue(runs["codex"]["output"].startswith("Updated `app.js`"))
        self.assertIn("`README.md`", runs["codex"]["output"])
        self.assertEqual(runs["gemini"]["attempts"][-1]["file_check"]["changed_owned"], ["util.js", "lib/b.js"])
        for name in ("app.js", "lib/a.js", "util.js", "lib/b.js"):
            self.assertEqual(self.read(f"src/{name}"), f"{name} by worker\n")
        self.assertEqual(self.read("README.md"), "# Project\n")
        for directory, prompt in folders.values():
            self.assertTrue(directory.is_relative_to(self.app))
            self.assertFalse(directory.exists())
            self.assertIn("separate git worktree", prompt)
        self.assertNotEqual(*(directory for directory, _ in folders.values()))
        self.assertEqual(self.leftovers(), [])
        self.assertEqual(self.state(), before)

    async def test_blocked_report_and_crash_leave_nothing_behind(self):
        await self.queue(self.repo, [["src/app.js"], ["src/util.js"]])
        before = self.state()
        folders = []

        async def worker(prompt, directory, *args, **kwargs):
            folders.append(Path(directory))
            self.write("src/app.js" if codex(prompt) else "src/util.js", "half done\n", Path(directory))
            if codex(prompt):
                return CompletionResult('{"status":"blocked","summary":"tests fail"}', "m", "codex-cli", raw={})
            raise RuntimeError("the CLI crashed")

        runs = await self.run_both(worker)
        self.assertEqual(runs["codex"]["status"], "failed")
        self.assertEqual(runs["codex"]["output"], "tests fail")
        self.assertEqual(runs["gemini"]["status"], "failed")
        self.assertIn("the CLI crashed", runs["gemini"]["error"])
        self.assertEqual(self.read("src/app.js"), "line 1\nline 2\nline 3\nline 4\nline 5\n")
        self.assertEqual(self.read("src/util.js"), "export const util = 1;\n")
        self.assertEqual(len(folders), 2)
        self.assertFalse(any(folder.exists() for folder in folders))
        self.assertEqual(self.leftovers(), [])
        self.assertEqual(self.state(), before)

    async def test_blocked_merge_report_names_the_patch(self):
        await self.queue(self.repo, [["src/app.js"], ["src/util.js"]])

        async def worker(prompt, directory, *args, **kwargs):
            if codex(prompt):
                self.write("src/app.js", self.read("src/app.js", Path(directory)).replace("line 2", "worker 2"),
                           Path(directory))
                self.write("src/app.js", self.read("src/app.js").replace("line 2", "user 2"))  # the user, meanwhile
            else:
                self.write("src/util.js", "export const util = 2;\n", Path(directory))
            return CompletionResult('{"status":"done","summary":"Edited."}', "m", "codex-cli", raw={})

        runs = await self.run_both(worker)
        self.assertEqual(runs["gemini"]["status"], "done")
        self.assertEqual(runs["codex"]["status"], "failed")
        kept = list(self.patches.glob("*.patch"))
        self.assertEqual(len(kept), 1)
        output = runs["codex"]["output"]
        self.assertTrue(output.startswith("Could not apply the changes."))
        self.assertIn(str(kept[0]), output)
        self.assertIn("Worker report:\nEdited.", output)
        self.assertIn("user 2", self.read("src/app.js"))
        self.assertIn(b"+worker 2", kept[0].read_bytes())
        self.assertIn("Changes not applied, kept as a patch",
                      [a["label"] for a in runs["codex"]["attempts"][-1]["activity"]])

    async def test_cancel_removes_the_worktrees(self):
        await self.queue(self.repo, [["src/app.js"], ["src/util.js"]])
        before = self.state()
        folders, started = [], asyncio.Event()

        async def worker(prompt, directory, *args, **kwargs):
            folders.append(Path(directory))
            if len(folders) == 2:
                started.set()
            await asyncio.Event().wait()  # runs until cancelled

        active = {}
        with (patch.object(WORKERS["codex"], "run_task", side_effect=worker),
              patch.object(WORKERS["gemini"], "run_task", side_effect=worker)):
            await run_next(self.db, active)
            await run_next(self.db, active)
            await asyncio.wait_for(started.wait(), 20)
            for job in list(active.values()):
                await workflow.cancel_run(self.db, 1, job["division_id"])
            await asyncio.gather(*active, return_exceptions=True)
        runs = await session_runs(self.db, 1)
        self.assertEqual({run["error"] for run in runs}, {"Cancelled by user."})
        self.assertFalse(any(folder.exists() for folder in folders))
        self.assertEqual(self.leftovers(), [])
        self.assertEqual(self.state(), before)

    async def test_non_git_folder_still_uses_a_staged_copy(self):
        plain = self.tmp / "plain"
        plain.mkdir()
        for name in ("a.js", "b.js"):
            (plain / name).write_text("before")
        await self.queue(plain, [["a.js"], ["b.js"]])
        folders = []

        async def worker(prompt, directory, *args, **kwargs):
            directory = Path(directory)
            folders.append(directory)
            name = "a.js" if codex(prompt) else "b.js"
            (directory / name).write_text("after")
            return CompletionResult('{"status":"done","summary":"ok"}', "m", "codex-cli", raw={})

        runs = await self.run_both(worker)
        self.assertEqual({run["status"] for run in runs.values()}, {"done"})
        self.assertEqual([(plain / n).read_text() for n in ("a.js", "b.js")], ["after", "after"])
        self.assertFalse(any(folder.is_relative_to(self.app) for folder in folders))
        self.assertEqual(self.leftovers(), [])


if __name__ == "__main__":
    unittest.main()
