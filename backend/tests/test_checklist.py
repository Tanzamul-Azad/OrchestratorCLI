"""Workers show a live checklist: a PLAN block with numbered steps, then DONE marks."""
import json
import unittest

from backend.services.orchestrator.workflow import (
    REPORT_STEPS_RULE, _format_live_stream, _parse_report, activity_steps, report_steps, worker_steps,
)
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


class AntigravityStepsTests(unittest.TestCase):
    """Antigravity cannot write a PLAN line without ending its run, so its steps come
    from its tool events while it works and from its final report when it finishes."""

    def test_tool_events_become_phases_with_only_the_latest_open(self):
        labels = ["Model session initialized", "Reading budget.py", "Searching project files", "Reading cli.py",
                  "Workspace tool returned", "Editing export.py", "Running a workspace command"]
        self.assertEqual(activity_steps(labels), [
            {"text": "Read the project files", "status": "done"},
            {"text": "Edit export.py", "status": "done"},
            {"text": "Run commands and checks", "status": "pending"},
        ])

    def test_a_phase_seen_again_moves_to_the_end(self):
        labels = ["Editing a.py", "Running a workspace command", "Editing a.py"]
        self.assertEqual(activity_steps(labels), [
            {"text": "Run commands and checks", "status": "done"},
            {"text": "Edit a.py", "status": "pending"},
        ])

    def test_no_tool_events_means_no_steps(self):
        self.assertEqual(activity_steps(["Model session initialized", "Agent is responding"]), [])

    def test_report_steps_are_marked_done_or_skipped(self):
        content = ('Done.\n{"status":"done","summary":"Added export","steps":['
                   '{"text":"Read the storage API","done":true},{"text":"Write export.py","done":true},'
                   '{"text":"Add a test for empty input","done":false},"Run the tests"]}')
        self.assertEqual(report_steps(content), [
            {"text": "Read the storage API", "status": "done"},
            {"text": "Write export.py", "status": "done"},
            {"text": "Add a test for empty input", "status": "skipped"},
            {"text": "Run the tests", "status": "done"},
        ])
        self.assertEqual(_parse_report(content), (True, "Added export"))

    def test_reports_without_steps_or_broken_json_give_none(self):
        self.assertEqual(report_steps('{"status":"done","summary":"ok"}'), [])
        self.assertEqual(report_steps('{"status":"done","summary":"ok","steps":'), [])
        self.assertEqual(report_steps(""), [])

    def test_antigravity_is_asked_for_report_steps_not_a_plan(self):
        self.assertIn('"steps"', REPORT_STEPS_RULE)
        self.assertNotIn("PLAN", REPORT_STEPS_RULE)


if __name__ == "__main__":
    unittest.main()
