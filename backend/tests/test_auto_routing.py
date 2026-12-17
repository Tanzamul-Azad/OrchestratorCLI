"""Exercise the same decision path used by the chat API without contacting providers."""
import tempfile
import unittest
from pathlib import Path

from backend.services.orchestrator.auto import bounded_scope, dispatch
from backend.services.orchestrator.capacity import Capacity
from backend.services.orchestrator.context import SharedContext
from backend.services.orchestrator.policy import Policy, Route
from backend.services.orchestrator.workflow import WORKERS

FEATURE = "No network. Build a simple offline arcade game. Create exactly three files. " \
          "Use engine.js for movement, index.html for keyboard and touch. Run node --test game.test.js."
PARTS = """Implement two independent modules for event reporting.
- aggregate.js: Group event objects by date and user and count distinct sessions and completions.
- forecast.js: Compute a rolling median and return the next estimate and absolute deviation.
Run node --test report.test.js."""
PURE = PARTS.replace("independent modules", "independent pure functions")


class AutoRouting(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.ctx = SharedContext(1, folder.name)
        self.roster = {"codex": "Codex", "gemini": "Gemini"}
        self.caps = {}
        self.policy = Policy(isolated=True)
        self.options = dict(policy=self.policy, stats={}, models={k: w.default_models for k, w in WORKERS.items()})

    def route(self, text, **kwargs):
        self.ctx.user_message = text
        return dispatch(text, self.ctx, self.roster, self.caps, self.options, **kwargs)

    def test_cohesive_game_and_tests_use_one_context(self):
        p = self.route(FEATURE)
        self.assertEqual(p.metadata["auto_decision"]["strategy"], "single")
        self.assertEqual(p.divisions[0].task, FEATURE)
        self.assertEqual(p.divisions[0].short, "codex")
        self.assertEqual(p.model, "local-dispatch")
        self.assertIsNone(p.provider_id)

    def test_bengali_banglish_and_english(self):
        for text in ["একটা ছোট গেম বানাও", "ekta simple snake game baniye dao",
                     "Fix price.js and check rounding.", "Create a stopwatch widget."]:
            with self.subTest(text=text):
                self.assertEqual(self.route(text).metadata["auto_decision"]["strategy"], "single")

    def test_independent_real_outputs_join_before_review(self):
        p = self.route(PARTS)
        a, b, check = p.divisions
        self.assertNotEqual(a.short, b.short)
        self.assertEqual(a.parallel_group, b.parallel_group)
        self.assertEqual([a.owns_files, b.owns_files], [["aggregate.js"], ["forecast.js"]])
        self.assertTrue(check.read_only)
        self.assertEqual(check.task_id, "leader-review")
        self.assertEqual(set(check.depends_on), {a.task_id, b.task_id})
        self.assertEqual(p.metadata["auto_decision"]["providers"], [a.short, b.short])

    def test_new_pure_functions_and_existing_implementations_differ(self):
        self.assertEqual(len(self.route(PURE).divisions), 1)
        for filename in ["aggregate.js", "forecast.js"]:
            (Path(self.ctx.workspace_path) / filename).write_text("/* current implementation */")
        self.assertEqual(len(self.route(PURE).divisions), 3)

    def test_low_capacity_busy_and_single_slot(self):
        self.assertEqual(len(self.route(PARTS, busy={"gemini"}).divisions), 1)
        self.caps["gemini"] = Capacity(.05)
        self.assertEqual(self.route(PARTS).divisions[0].short, "codex")
        self.caps["codex"] = Capacity(0)
        self.assertIsNone(self.route(PARTS))
        self.caps.clear()
        self.ctx.task_state["parallelism"] = 1
        self.assertEqual(len(self.route(PARTS).divisions), 1)

    def test_busy_worker_is_skipped_unless_preferred(self):
        self.assertEqual(self.route(FEATURE, busy={"codex"}).divisions[0].short, "gemini")
        self.policy.routes["implementation"] = Route(agent="codex")
        self.assertEqual(self.route(FEATURE, busy={"codex"}).divisions[0].short, "codex")
        self.assertIsNone(self.route(PURE.replace("aggregate.js", "missing/aggregate.js")))

    def test_budget_and_context_reservations(self):
        self.policy.budget = 179000
        self.assertEqual(len(self.route(PARTS).divisions), 3)
        self.policy.share_new_sources = True
        self.assertEqual(len(self.route(PARTS).divisions), 1)
        self.policy.share_new_sources = False
        self.ctx.task_state["instructions"] = "Keep this reference. " * 160
        self.assertIn("budget", self.route(PARTS).metadata["auto_decision"]["reason"])

    def test_recorded_benchmark_prompts(self):
        examples = Path(__file__).resolve().parents[2] / "examples" / "auto-routing"
        for case in ("shipping", "retail"):
            text = (examples / (case + ".md")).read_text(encoding="utf8").strip()
            plan = self.route(text)
            self.assertEqual(plan.metadata["auto_decision"]["strategy"], "single")
            self.assertEqual(plan.divisions[0].task, text)
        (Path(self.ctx.workspace_path) / "reconcile.js").write_text("module.exports = {}")
        self.assertEqual(self.route(text).metadata["auto_decision"]["strategy"], "team")

    def test_explicit_choices_and_permissions(self):
        self.assertIsNone(self.route(FEATURE, explicit_selection=True))
        self.policy.routes["implementation"] = Route(agent="gemini")
        self.assertEqual(self.route(FEATURE).divisions[0].short, "gemini")
        self.ctx.task_state["attachments"] = True
        self.assertIsNone(self.route(FEATURE))
        self.ctx.task_state.clear()
        self.ctx.task_state["instructions"] = "Read only. Ask first."
        self.assertIsNone(self.route(FEATURE))

    def test_unsafe_uncertain_and_cross_references_go_to_planner(self):
        for text in [
            "Fix account.js authentication and migrate the database.",
            "Create a small game and deploy it", "Create a game? Just explain.",
            "একটা গেম বানাও কিন্তু কোড লিখো না", "Fix a.js with independent review",
            "Build a full stack game with multiplayer", "Create a game with @claude",
            PARTS.replace("forecast.js", "aggregate.js"),
            PARTS.replace("forecast.js", "../forecast.js"),
            PARTS.replace("Compute", "From aggregate.js compute"),
            PARTS.replace("Compute", "This depends on the first module. Compute"),
            "Build a game. Read-only. Suggest options first.",
        ]:
            with self.subTest(text=text):
                self.assertIsNone(bounded_scope(text))

    def test_isolation_off_preserves_scope_and_does_not_fan_out(self):
        self.policy.isolated = False
        p = self.route(PARTS)
        self.assertEqual(len(p.divisions), 1)
        self.assertEqual(p.divisions[0].task, PARTS)
        self.assertIn("Parallel edits are off", p.metadata["auto_decision"]["reason"])
