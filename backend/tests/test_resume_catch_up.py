"""A resumed native CLI session must learn what other models said since its last turn."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

import aiosqlite

from backend.database.init_db import init_database
from backend.services.orchestrator.native_sessions import (
    CATCH_UP_CHARS,
    catch_up,
    last_ask_reply_id,
    previous_worker_message_id,
)


class ResumeCatchUpTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.db_path = Path(self.temp.name) / "catchup.db"
        init_database(self.db_path)
        self.db = await aiosqlite.connect(self.db_path)
        self.db.row_factory = aiosqlite.Row
        await self.db.execute(
            "INSERT INTO sessions(id,user_id,workspace_id,title,status,session_type) VALUES (1,1,1,'Chat','active','chat')"
        )
        await self.db.commit()

    async def asyncTearDown(self):
        await self.db.close()
        self.temp.cleanup()

    async def add(self, role, content, *, provider=None, model=None, mode=None):
        meta = json.dumps({"provider_id": provider, "mode": mode}) if role == "assistant" else "{}"
        cursor = await self.db.execute(
            "INSERT INTO messages(session_id, role, content, content_type, metadata, model_name) VALUES (1,?,?,?,?,?)",
            (role, content, "text", meta, model),
        )
        await self.db.commit()
        return cursor.lastrowid

    async def test_provider_switch_replays_turns_from_other_models(self):
        await self.add("user", "Where are prices stored?")
        await self.add("assistant", "In api/orders.py.", provider="gemini-cli", model="gemini-4-carbon-medium", mode="ask")
        await self.add("user", "Should we store cents?")
        await self.add("assistant", "Yes, integer cents.", provider="claude-cli", model="claude-sonnet-5-5", mode="ask")
        await self.add("user", "Which file changes first?")  # the current request

        seen = await last_ask_reply_id(self.db, 1, "gemini-cli")
        missed = await catch_up(self.db, session_id=1, after_id=seen)

        self.assertIn("User: Should we store cents?", missed)
        self.assertIn("Assistant (claude-sonnet-5-5): Yes, integer cents.", missed)
        self.assertNotIn("Which file changes first?", missed)  # sent separately as the request
        self.assertNotIn("In api/orders.py.", missed)  # Gemini's own session already has it

    async def test_resuming_right_after_own_reply_adds_nothing(self):
        await self.add("user", "Explain the router.")
        await self.add("assistant", "It orders providers.", provider="claude-cli", model="claude-sonnet-5-5", mode="ask")
        await self.add("user", "And the fallback?")

        seen = await last_ask_reply_id(self.db, 1, "claude-cli")
        self.assertEqual(await catch_up(self.db, session_id=1, after_id=seen), "")

    async def test_local_replies_are_skipped_and_size_is_bounded(self):
        await self.add("assistant", "Hi! What would you like to work on?", model="local-reply")
        for i in range(12):
            await self.add("user", f"question {i} " + "x" * 3000)
            await self.add("assistant", f"answer {i} " + "y" * 3000, provider="codex-cli", model="gpt-6.2-sol", mode="answer")
        await self.add("user", "current request")

        missed = await catch_up(self.db, session_id=1, after_id=0)

        self.assertNotIn("What would you like to work on", missed)
        self.assertIn("older messages omitted", missed)
        self.assertLessEqual(len(missed), CATCH_UP_CHARS + 400)
        self.assertIn("answer 11", missed)  # newest turns win

    async def test_worker_resume_uses_previous_job_in_same_mode(self):
        first_plan = await self.add("assistant", "Queued for Codex.", model="local-dispatch")
        await self.add("user", "Use integer cents everywhere.")
        await self.add("assistant", "Agreed.", provider="claude-cli", model="claude-sonnet-5-5", mode="ask")
        await self.add("user", "Now update totals.py")
        current_plan = await self.add("assistant", "Queued for Codex.", model="local-dispatch")
        for job_id, message_id, read_only in ((1, first_plan, False), (2, 99, True), (3, current_plan, False)):
            payload = {"message_id": message_id, "division": {"read_only": read_only}}
            await self.db.execute(
                "INSERT INTO task_queue (id, session_id, division_id, agent_slug, payload) VALUES (?,1,?,?,?)",
                (job_id, f"workflow:{job_id}", "codex", json.dumps(payload)),
            )
        await self.db.commit()

        seen = await previous_worker_message_id(self.db, session_id=1, job_id=3, agent_slug="codex", read_only=False)
        self.assertEqual(seen, first_plan)  # the read-only job 2 has a different native session
        missed = await catch_up(self.db, session_id=1, after_id=seen, before_id=current_plan)
        self.assertIn("Use integer cents everywhere.", missed)
        self.assertIn("Assistant (claude-sonnet-5-5): Agreed.", missed)
        self.assertNotIn("Now update totals.py", missed)



class TurnAttributionTests(unittest.TestCase):
    """A model that takes over a chat sees which model wrote each earlier reply."""

    def test_cli_prompt_names_the_model_behind_each_reply(self):
        from backend.services.providers.base import ChatMessage, CompletionRequest
        from backend.services.providers.cli_llm import _format_messages_for_cli

        prompt = _format_messages_for_cli(CompletionRequest(messages=[
            ChatMessage("user", "Plan the cache."),
            ChatMessage("assistant", "Use an LRU.", author="gemini-4-carbon-medium"),
            ChatMessage("assistant", "Hi!"),
            ChatMessage("user", "Now build it."),
        ]))
        self.assertIn("Assistant (gemini-4-carbon-medium):\nUse an LRU.", prompt)
        self.assertIn("Assistant:\nHi!", prompt)

    def test_local_replies_carry_no_label(self):
        from backend.api.routes.orchestrator import message_author

        self.assertEqual(message_author("assistant", "claude-sonnet-5-5"), "claude-sonnet-5-5")
        self.assertIsNone(message_author("assistant", "local-reply"))
        self.assertIsNone(message_author("assistant", "CLI default"))
        self.assertIsNone(message_author("user", "claude-sonnet-5-5"))

    def test_worker_history_keeps_the_author(self):
        from backend.services.orchestrator.context import SharedContext
        from backend.services.orchestrator.policy import worker_history

        ctx = SharedContext(session_id=1, user_message="Now build it.")
        ctx.append_history("user", "Plan the cache.")
        ctx.append_history("assistant", "Use an LRU." + "x" * 3500, "gpt-6.2-astra")
        ctx.append_history("user", "Now build it.")
        history = worker_history(ctx)
        self.assertEqual(history[1]["author"], "gpt-6.2-astra")
        self.assertNotIn("author", history[0])


if __name__ == "__main__":
    unittest.main()
