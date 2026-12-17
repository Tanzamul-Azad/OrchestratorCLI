"""Who takes over when a provider's quota runs out, and when to ask first.

A provider that hits its limit mid-task can hand the task to another CLI.
Handing over is cheap when little work was done, and costly when the new
model must catch up on partial output and changed files. Above a threshold
the task pauses and the user chooses: hand off now, wait for the reset, or stop.
"""

from __future__ import annotations

import time
from typing import Any, Optional

AGENTS = ("claude", "codex", "gemini")
NAMES = {"claude": "Claude", "codex": "Codex", "gemini": "Antigravity"}

# Claude and Codex are the strongest coders, so each covers for the other first.
# Antigravity is the slowest to start (about 6 s per call), so it comes last.
DEFAULT_ORDER: dict[str, list[str]] = {
    "claude": ["codex", "gemini"],
    "codex": ["claude", "gemini"],
    "gemini": ["claude", "codex"],
}
DEFAULT_ASK_ABOVE = 30000

# A replacement re-reads each changed file. Most source files are 2–8 KB.
_TOKENS_PER_CHANGED_FILE = 1500
_CHARS_PER_TOKEN = 3.5


def order_for(settings: Optional[dict], slug: str) -> list[str]:
    """The takeover order for ``slug``: user order first, then any agent it left out."""
    custom = ((settings or {}).get("order") or {}).get(slug) or []
    order = [agent for agent in custom if agent in AGENTS and agent != slug]
    order += [agent for agent in DEFAULT_ORDER.get(slug, []) if agent not in order]
    return list(dict.fromkeys(order))


def settings_from(policy: Any) -> dict:
    """The part of a project policy that travels with each queued job."""
    order = dict(getattr(policy, "handoff", None) or {})
    ask_above = getattr(policy, "handoff_ask_above", DEFAULT_ASK_ABOVE)
    return {"order": {k: order_for({"order": order}, k) for k in AGENTS}, "ask_above": ask_above}


def changed_files(workspace_status: str) -> int:
    return sum(1 for line in (workspace_status or "").splitlines() if line.strip())


def catch_up_tokens(attempt: dict) -> int:
    """Extra input a new provider needs beyond a fresh start of the same task.

    The interrupted attempt's partial report and git status are sent in the
    prompt, and the new model re-reads every file the attempt changed. The
    original provider would instead resume its own session at no extra cost.
    """
    partial = len(str(attempt.get("partial") or ""))
    status = str(attempt.get("workspace_status") or "")
    return int((partial + len(status)) / _CHARS_PER_TOKEN) + changed_files(status) * _TOKENS_PER_CHANGED_FILE


def decide(settings: Optional[dict], slug: str, attempt: dict, retry_at: Optional[int],
           available: list[str]) -> Optional[dict]:
    """Return a pause for the user when a handoff is costly, else None (hand off at once).

    ``available`` lists agents that can take the task now, best first.
    """
    ask_above = (settings or {}).get("ask_above", DEFAULT_ASK_ABOVE)
    if not available or ask_above is None or ask_above < 0:
        return None
    tokens = catch_up_tokens(attempt)
    if tokens <= ask_above and ask_above != 0:
        return None
    return {
        "from": slug,
        "to": available[0],
        "options": available[:2],
        "tokens": tokens,
        "changed_files": changed_files(attempt.get("workspace_status") or ""),
        "reset_at": retry_at if retry_at and retry_at > time.time() else None,
    }


def describe(hold: dict) -> str:
    """One line for the task list while the pause waits for the user."""
    source = NAMES.get(hold.get("from"), hold.get("from"))
    target = NAMES.get(hold.get("to"), hold.get("to"))
    return f"{source} reached its limit · hand off to {target} or wait"
