"""Auto sends each request to the right lane before any model runs (English, Bangla, Banglish)."""

import unittest

from backend.services.orchestrator.economy import narrow_read
from backend.services.orchestrator.intent import is_broad_ui_request, is_project_question, is_quick_question


def lane(task: str) -> str:
    """Mirror of the early lane choice in `OrchestratorEngine.run`."""
    if not narrow_read(task) and not is_broad_ui_request(task) and is_project_question(task):
        return "ask"
    if is_quick_question(task) and not narrow_read(task):
        return "quick"
    return "work"


CASES = {
    "quick": [
        "What is a closure in JavaScript?", "Explain the CAP theorem in two sentences.", "How does HTTPS work?",
        "What's the difference between TCP and UDP?", "Python e list comprehension ki?", "recursion mane ki",
        "React hook ki?", "Docker kivabe kaj kore", "ক্লোজার কী", "2+2*5", "Define idempotent",
        "Which is faster, a set or a list lookup in Python?", "Is Rust memory safe?",
        "Should I use Redis or Memcached?", "Where do penguins live?", "Is Rust memory safe? One sentence.", "Python e dataclass ki? Short e bolo", "ডেকোরেটর কী? ছোট করে বলো",
    ],
    "ask": [
        "What does this project do?", "Where is the login handled in this repo?", "ei project ta ki kore?",
        "amar project e database connection kothay?", "এই প্রজেক্টে কী কী ফিচার আছে?", "Which file starts the backend?",
        "How are tests organised in this codebase?", "eta kivabe run korbo?", "What does backend/main.py do?",
        "ekhane auth kivabe kaj kore?", "Is there a bug in app.py?", "Where do we store user sessions?",
        "How do I install the dependencies for this project?", "Will this work on Windows?",
    ],
    "work": [
        "Fix the login bug in auth.py", "Add a dark mode toggle to the settings page", "login bug ta fix koro",
        "README ta update kore dao", "Write unit tests for utils.py and run them", "ekta todo app banao",
        "রিডমি ফাইলটা আপডেট করো", "Refactor the payment module", "Run the tests", "Deploy this to production",
        "How do I fix this? Just fix it", "Run the tests and tell me how to fix failures", "eta run koro",
        "Can you run the tests?", "Can you fix app.py?", "Is the build passing?", "Who wrote the auth module?",
        "how do i deploy this and then update the readme?", "README ta kivabe update korbo? kore dao",
        "What changed in the last commit?",
    ],
}


class LaneTests(unittest.TestCase):
    def test_each_request_takes_its_lane(self):
        for expected, prompts in CASES.items():
            for prompt in prompts:
                with self.subTest(prompt=prompt):
                    self.assertEqual(lane(prompt), expected)



class LocalDispatchTests(unittest.TestCase):
    """Edits that name one file skip the planner in English, Banglish and Bangla."""

    def test_named_file_edits_dispatch_locally(self):
        from backend.services.orchestrator.auto import bounded_scope
        for text in ("Add a summary command to budget.py", "budget.py te ekta summary command add koro",
                     "budget.py er month-total bug ta fix koro", "budget.py te একটা summary command যোগ করো"):
            with self.subTest(text=text):
                self.assertEqual(bounded_scope(text), ("single", ["budget.py"]))

    def test_risky_or_unnamed_work_still_goes_to_the_planner(self):
        from backend.services.orchestrator.auto import bounded_scope
        for text in ("budget.py te ekta delete command add koro",
                     "category filter er test gula run kore dekho, fail korle fix koro"):
            with self.subTest(text=text):
                self.assertIsNone(bounded_scope(text))


class LaneLatencyTests(unittest.TestCase):
    """A slow planner call on one provider does not move quick answers elsewhere."""

    def test_latency_is_kept_per_lane(self):
        from backend.services.orchestrator import router as router_module
        from backend.services.providers.base import ProviderConfig
        configs = [ProviderConfig(pid, pid, extra={"cli_subscription": True})
                   for pid in ("claude-cli", "codex-cli", "gemini-cli")]
        saved = dict(router_module._response_times)
        health = dict(router_module._provider_health_cache)
        self.addCleanup(lambda: (router_module._response_times.clear(), router_module._response_times.update(saved),
                                 router_module._provider_health_cache.clear(),
                                 router_module._provider_health_cache.update(health)))
        router_module._provider_health_cache.clear()
        router_module._response_times.clear()
        router_module._response_times.update({("claude-cli", "plan"): 31000.0, ("codex-cli", "plan"): 9000.0,
                                              ("claude-cli", "quick"): 2500.0, ("codex-cli", "quick"): 5100.0})
        order = lambda lane: [c.provider_id for c in router_module.ProviderRouter.order_configs(
            router_module.ProviderRouter.__new__(router_module.ProviderRouter), configs,
            routing_strategy="fastest", lane=lane)]
        self.assertEqual(order("quick")[0], "claude-cli")
        self.assertEqual(order("plan")[0], "codex-cli")
        self.assertEqual(router_module.call_lane(True, None, None), "quick")
        self.assertEqual(router_module.call_lane(True, "C:/p", None), "ask")
        self.assertEqual(router_module.call_lane(False, None, "plan"), "plan")


class ReplyLanguageTests(unittest.TestCase):
    def test_banglish_and_bengali_get_an_explicit_rule(self):
        from backend.services.orchestrator.intent import reply_language_rule
        for text in ("Python e decorator ki? Short e bolo", "ei project e monthly total kothay calculate hoy?",
                     "eta kivabe run korbo?", "category filter er test gula run kore dekho"):
            with self.subTest(text=text):
                self.assertIn("Banglish", reply_language_rule(text))
        self.assertIn("Bengali", reply_language_rule("ডেকোরেটর কী? ছোট করে বলো"))

    def test_latin_text_answers_in_its_own_language(self):
        # A Bengali chat history must not turn an English question into a Bengali answer.
        from backend.services.orchestrator.intent import reply_language_rule
        for text in ("Is Rust memory safe? One sentence.", "Decorator kya hai? Short mein batao",
                     "Add a summary command to budget.py", "Explain the key idea of this function"):
            with self.subTest(text=text):
                rule = reply_language_rule(text)
                self.assertIn("language of the user's latest message", rule)
                self.assertNotIn("Banglish", rule)


if __name__ == "__main__":
    unittest.main()
