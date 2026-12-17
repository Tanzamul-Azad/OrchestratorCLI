"""Files cited in answers become relative paths the chat can open."""

import tempfile
import unittest
from pathlib import Path

from backend.services.orchestrator.answer_links import relative_file_links


class AnswerLinkTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        (self.root / "backend").mkdir()
        (self.root / "backend" / "main.py").write_text("app = 1\n")
        (self.root / "notes.txt").write_text("maple\n")

    def test_absolute_and_relative_project_links_become_paths(self):
        absolute = (self.root / "notes.txt").as_uri() + "#L1"
        text = (f"- Secret in [notes.txt]({absolute})\n"
                "- App in [main.py](backend/main.py#L1-L2) and [the entry point](backend/main.py:1)")
        out = relative_file_links(text, str(self.root))
        self.assertIn("`notes.txt`", out)
        self.assertIn("`backend/main.py`", out)
        self.assertIn("the entry point (`backend/main.py`)", out)
        self.assertNotIn(str(self.root), out)
        self.assertNotIn("file://", out)

    def test_web_links_missing_files_and_outside_paths_stay(self):
        outside = Path(tempfile.gettempdir()).resolve().as_uri()
        text = ("[docs](https://example.com/a.py) [gone](src/missing.py) "
                f"[outside]({outside}) [up](../secret.txt)")
        self.assertEqual(relative_file_links(text, str(self.root)), text)

    def test_no_workspace_leaves_text_unchanged(self):
        self.assertEqual(relative_file_links("[a](b.py)", None), "[a](b.py)")


if __name__ == "__main__":
    unittest.main()
