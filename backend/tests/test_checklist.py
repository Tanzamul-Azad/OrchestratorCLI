"""Workers show a live checklist: a PLAN block with numbered steps, then DONE marks."""
import json
import unittest

from backend.services.orchestrator.workflow import _format_live_stream, worker_steps
from backend.services.providers import cli_llm


class WorkerStepsTests(unittest.TestCase):
    def test_plan_and_done_marks_become_steps(self):
        text = ("I'll start.\n**PLAN**\n1. Read budget.py\n2. Write `export.py`\n3. Run the tests\n\n"
                "DONE 1\nWriting now.\nDONE 2\n")
        self.assertEqual(worker_steps(text), [
            {"text": "Read budget.py", "status": "done"},
            {"text": "Write `export.py`", "status": "done"},
            {"text": "Run the tests", "status": "pending"},
        ])

    def test_a_new_plan_replaces_the_old_one(self):
        text = "PLAN\n1. a\n2. b\nDONE 1\nPLAN:\n1. c\n2. d\n3. e\nDONE 1, 2\n"
        self.assertEqual([s["status"] for s in worker_steps(text)], ["done", "done", "pending"])
        self.assertEqual(worker_steps(text)[0]["text"], "c")

    def test_task_list_boxes_are_not_shown_as_text(self):
        text = "PLAN\n1. [ ] Read the storage API\n2. [x] Write export.py\n3. ☐ Run checks\nDONE 1"
        self.assertEqual(worker_steps(text), [
            {"text": "Read the storage API", "status": "done"},
            {"text": "Write export.py", "status": "done"},
            {"text": "Run checks", "status": "pending"},
        ])

    def test_no_plan_means_no_steps(self):
        self.assertEqual(worker_steps("Plan: read the file first.\nDONE 1\n1. not a plan"), [])

    def test_live_answer_hides_the_checklist_and_formats_the_report(self):
        text = 'Starting.\nPLAN\n1. Read\n2. Edit\nDONE 1\nDONE 2\n{"status":"done","summary":"All **good**"}'
        self.assertEqual(_format_live_stream(text), "Starting.\n\nAll **good**")


class ReportWithChecklistTests(unittest.TestCase):
    def test_done_marks_next_to_the_report_do_not_break_it(self):
        from backend.services.orchestrator.workflow import _parse_report
        report = '{"status":"done","summary":"Added tests"}'
        for content in (report + "\nDONE 3", "DONE 2, 3\n" + report, "PLAN\n1. a\n2. b\nDONE 1, 2\n" + report):
            self.assertEqual(_parse_report(content), (True, "Added tests"))


class MessageBoundaryTests(unittest.TestCase):
    """Streamed text keeps each message on its own lines, so DONE marks are not glued to text."""

    def test_each_cli_ends_a_message_with_a_line_break(self):
        claude = json.dumps({"type": "stream_event", "event": {"type": "message_stop"}}).encode()
        codex = json.dumps({"type": "item.completed", "item": {"type": "agent_message", "text": "DONE 1"}}).encode()
        agy = json.dumps({"event": "step_update", "step_update": {"step_type": "agent_response", "state": "DONE"}}).encode()
        self.assertEqual(cli_llm._answer_delta("claude", claude), "\n")
        self.assertEqual(cli_llm._answer_delta("codex", codex), "DONE 1\n")
        self.assertEqual(cli_llm._answer_delta("agy", agy), "\n")


if __name__ == "__main__":
    unittest.main()
