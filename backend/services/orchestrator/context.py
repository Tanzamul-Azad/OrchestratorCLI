"""Unified session context shared across agents and the orchestrator."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

from ..providers.base import ChatMessage


@dataclass
class SharedContext:
    """In-memory + persistable context for a session."""

    session_id: int
    workspace_path: Optional[str] = None
    user_message: str = ""
    enabled_agents: List[Dict[str, str]] = field(default_factory=list)
    history: List[ChatMessage] = field(default_factory=list)
    task_state: Dict[str, Any] = field(default_factory=dict)
    shared_files: List[str] = field(default_factory=list)
    on_answer_delta: Callable[[str], None] | None = field(default=None, repr=False)
    on_activity: Callable[[str], None] | None = field(default=None, repr=False)

    def append_history(self, role: str, content: str, author: Optional[str] = None) -> None:
        self.history.append(ChatMessage(role=role, content=content, author=author))

    def recent_messages(self, limit: int = 12) -> List[ChatMessage]:
        return self.history[-limit:]

    def brief(self, limit=10, *, exclude_request=False, worker=False):
        """Keep project guidance and fresh inputs once, with bounded older history."""
        recent = self.recent_messages(limit)
        if exclude_request and recent and recent[-1].role == "user" and recent[-1].content == self.user_message:
            recent = recent[:-1]
        result = []
        instructions = self.task_state.get("instructions")
        if instructions:
            result.append(ChatMessage(role="user", content="Project preferences for this task (subject to the current request):\n" + instructions))
        for msg in recent:
            if worker and msg.content.startswith("Recorded worker outputs for this workspace:"):
                continue  # The worker receives these with execution IDs.
            if msg.role != "system" and msg.content != self.user_message and len(msg.content) > 3000:
                msg = ChatMessage(role=msg.role, content=msg.content[:1800] + "\n[…]\n" + msg.content[-1100:],
                                  author=msg.author)
            result.append(msg)
        return result

    def agent_names(self) -> List[str]:
        return [a.get("name", "") for a in self.enabled_agents if a.get("name")]
