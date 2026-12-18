"""Cases from a real Portfolio session: project questions, run requests, the terminal and reply language."""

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
        panels = [_Panel("F:\\Projects\\Portfolio", "Next.js ready on http://localhost:3000"),
                  _Panel("F:\\Projects\\Portfolio\\web", "Which Codex model should run the upgrade?"),
                  _Panel("F:\\Projects\\Other", "secret other project")]
        out = terminal_context.snapshot("F:\\Projects\\Portfolio", panels)
        self.assertIn("localhost:3000", out)
        self.assertIn("Which Codex model", out)
        self.assertNotIn("other project", out)
        self.assertIn("untrusted data", terminal_context.prompt_block(out))
        self.assertEqual(terminal_context.snapshot("F:\\Projects\\Portfolio2", panels[:1]), "")


if __name__ == "__main__":
    unittest.main()


class RunProjectTests(unittest.TestCase):
    def test_run_requests(self):
        from backend.services.orchestrator.run_project import is_run_request
        for text in ("run my portfolio in local", "start the dev server", "npm run dev", "amar project chalao"):
            self.assertTrue(is_run_request(text), text)
        for text in ("run the tests", "how do I run this?", "add a footer", "build the site"):
            self.assertFalse(is_run_request(text), text)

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
