"""Recognize a few workspace actions that do not require an LLM planner."""

import re

from .context import SharedContext


def _normalized(text: str) -> str:
    return " ".join(text.casefold().split()).rstrip(".?!।")


_FOLLOW_UP = frozenset({"can you", "can you do it", "please do", "do it", "go ahead", "করো", "পারবে"})
_LINK_FOLLOW_UP = frozenset({"link", "link pls", "link please", "send the link", "লিংক দাও"})
_REPO_LINK = re.compile(
    r"(?:(?:can|could|would) you )?(?:please )?"
    r"(?:(?:send|share|give|show|get|find) (?:me )?(?:the )?)?"
    r"(?:(?:git(?:hub)? |repo(?:sitory)? )?link(?: (?:for|to) (?:this|the|my) (?:repo|repository))?"
    r"|(?:git(?:hub)? )?repo(?:sitory)?(?: (?:url|link))?|github url)"
    r"(?: (?:please|pls))?"
)
_UI_REFRESH = re.compile(
    r"(?:(?:can|could|would) you )?(?:please )?(?:update|improve|polish|refresh|redesign) "
    r"(?:(?:(?:the |this |my )?(?:app|orchestrator)(?:'s)? )?(?:the )?(?:ui/ux|ux/ui|ui and ux|ui|ux)"
    r"(?: (?:of|for|in) (?:the |this |my )?(?:app|orchestrator|workspace))?)"
    r"(?: please)?"
)


def is_repo_link_request(text: str) -> bool:
    normalized = _normalized(text)
    return normalized not in _LINK_FOLLOW_UP and bool(_REPO_LINK.fullmatch(normalized))


def is_broad_ui_request(text: str) -> bool:
    return bool(_UI_REFRESH.fullmatch(_normalized(text)))


def is_workspace_inspection(text: str) -> bool:
    """Keep project-status and file discovery requests on a read-only worker path."""
    value = _normalized(text)
    if len(value) > 600 or re.search(
        r"\b(?:edit|change|delete|modify|implement|deploy|install|commit|push|run|execute|create|replace|add|fix|update)\b|"
        r"যোগ করো|মুছে ফেল|বদলে দাও|চালাও|ঠিক করো|add koro|fix koro", value,
    ):
        return False
    scope = re.search(r"\b(?:project|workspace|repo|repository|codebase|portfolio|files?|folders?)\b|প্রজেক্ট|ফাইল|ফোল্ডার|পোর্টফোলিও", value)
    inspection = re.search(
        r"\b(?:inspect|check|list|review|summarize|status|currently|where is|what.s in|what is in|obostha)\b"
        r"|দেখে বল|অবস্থা|কোথায়|খুঁজে বল|ফাইলগুলো দেখ", value,
    )
    return bool(scope and inspection)


def is_quick_question(text: str) -> bool:
    """Keep ambiguous workspace instructions on the planner path."""
    value = _normalized(text)
    if len(value) > 350 or "\n" in text or "@" in value:
        return False
    if re.search(
        r"\b(project|repo|repository|workspace|git|codebase|file|folder|branch|diff|terminal|"
        r"run|execute|implement|install|check|fix|build|test|change|create|edit|deploy|update|"
        r"commit|push|agent|latest|current|search|look up|this|my|our|here|these)\b|"
        r"প্রজেক্ট|ফাইল|করো|করবা|চালাও|খুঁজে|আমার|আমাদের|এখানে|এটা|https?://",
        value,
    ):
        return False
    return bool(re.match(
        r"^(what (is|are|does)|what's|who (is|are)|why (is|are|do|does)|how (does|do i|many|much)|"
        r"explain|define|translate|summarize|tell me about|reply with|কি হলো|কীভাবে|কিভাবে) ", value,
    ) or value.endswith((" কী", " কি", " কী বলে")) or re.fullmatch(r"[\d\s+*/().%-]+", value))


def resolve_follow_up(context: SharedContext) -> str | None:
    current = _normalized(context.user_message)
    if current not in _FOLLOW_UP and current not in _LINK_FOLLOW_UP:
        return context.user_message
    for message in reversed(context.history):
        if message.role != "user":
            continue
        previous = _normalized(message.content)
        if previous in _FOLLOW_UP or previous in _LINK_FOLLOW_UP:
            continue
        if current in _LINK_FOLLOW_UP and not is_repo_link_request(message.content):
            return None
        # A confirmation can carry a known action forward. A new instruction
        # should be required before replaying an arbitrary prior turn.
        if is_repo_link_request(message.content) or is_broad_ui_request(message.content):
            return message.content
        return None
    return None


def single_worker_request(text: str, roster: dict[str, str]) -> bool:
    """Use a shorter planner schema only when a single eligible worker was requested."""
    if len(roster) != 1 or len(text) > 800:
        return False
    match = re.match(
        r"^(?:please )?(?:assign|use|ask) (?:a single|one|a) (codex|claude|gemini) (?:worker|agent) to "
        r"(?:fix|edit|change|update|implement|add|write|create|check|review|test)\b", _normalized(text),
    )
    return bool(match and match[1] in roster and not re.search(
        r"\b(critical|production|security|auth|credentials|migration|payment|deploy|independent|parallel)\b", text, re.I
    ))


def local_tools_only(text: str) -> bool:
    """Narrow the CLI tool catalogue only on explicit offline requests."""
    return bool(re.search(r"(?:^|[.!?\n]\s*)(?:no network\b|offline only\b|without network access\b)", text, re.I)
                and not re.search(r"[$@]|\b(?:plugins?|skills?|mcp|connectors?|subagents?)\b", text, re.I))
