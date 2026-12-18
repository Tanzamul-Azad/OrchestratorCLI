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


_WRITE_OR_TEAM_INTENT = re.compile(
    r"@|\b(?:edit|change|delete|remove|modify|implement|deploy|install|commit|push|run|execute|"
    r"create|replace|add|fix|update|refactor|build|write|make|style|redesign|polish|refresh|"
    r"migrate|parallel|team|delegate|assign|plan|draft|compare|benchmark|spawn|open terminal)\b|"
    r"যোগ করো|মুছে ফেল|বদলে দাও|বদলাও|চালাও|ঠিক করো|বানাও|বানিয়ে দাও|তৈরি করো|লিখো|"
    r"\b(?:add koro|fix koro|edit koro|update koro|change koro|delete koro|run koro|banao|banaw|baniye dao|banai dao|kore dao|thik koro|likho)\b",
    re.I,
)

# "How do I run this?" asks for an explanation. It does not ask Orchestrator to run anything.
_HOW_TO_QUESTION = re.compile(
    r"^(?:how (?:do|can|should|would) (?:i|we|you)|how to|kivabe|kibhabe|কীভাবে|কিভাবে)\b"
    r"|\b(?:kivabe|kibhabe) \w+ (?:korbo|korbo\?|korte hoy|kori|korte pari)\b|(?:কীভাবে|কিভাবে) .+ (?:করবো|করব|করতে হয়)",
    re.I,
)
_HOW_TO_ACTIONS = re.compile(r"\b(?:run|build|install|deploy|test|execute|start|setup|set up)\b|চালাব|চালাবো", re.I)
_IMPERATIVE = re.compile(r"\b(?:koro|kore dao|dao|please|pls)\b|করো|করে দাও|দাও", re.I)


def _how_to_question(text: str, value: str) -> bool:
    return ("?" in text or bool(re.search(r"\b(?:korbo|korte hoy)$", value))) and bool(
        _HOW_TO_QUESTION.search(value)) and not _IMPERATIVE.search(value)


# "Can I add my newest work to the portfolio?" asks whether and how. The answer needs the files.
_CAPABILITY_QUESTION = re.compile(
    r"^(?:(?:can|could|should|may) (?:i|we)|how (?:do|can|should|would) (?:i|we)|how to|where (?:do|should) (?:i|we)"
    r"|is it possible|do i need|is there a way|kivabe|kibhabe|কীভাবে|কিভাবে)\b"
    r"|\b(?:korte parbo|kora jabe|kora jay|parbo)$|(?:করা যাবে|করতে পারব|পারব)$",
    re.I,
)


_SEQUENCE = re.compile(r"\b(?:and then|then|after that|and also)\b", re.I)


def _capability_question(text: str, value: str) -> bool:
    # "How do I deploy this and then update the readme?" asks for work in steps, not how-to help.
    return ("?" in text and not _SEQUENCE.search(value) and bool(_CAPABILITY_QUESTION.search(value))
            and bool(_PROJECT_SCOPE.search(value)))


def _write_intent(text: str, value: str) -> bool:
    """Write or team intent, except how-to questions about running or building."""
    match = _WRITE_OR_TEAM_INTENT.search(value)
    if not match:
        return False
    if _how_to_question(text, value):
        rest = _WRITE_OR_TEAM_INTENT.sub(lambda m: "" if _HOW_TO_ACTIONS.fullmatch(m.group(0)) else m.group(0), value)
        return bool(_WRITE_OR_TEAM_INTENT.search(rest))
    return True


_FILE_PATH_REF = re.compile(
    r"(?:^|[\s`'\"(])(?:[\w.-]+[\\/])*[\w.-]+\.(?:tsx?|jsx?|py|json|md|css|scss|html|yml|yaml|toml|sql|sh|go|rs|java|kt|swift|rb|php|vue|svelte|env|txt|cfg|ini)\b",
    re.I,
)

_PROJECT_SCOPE = re.compile(
    r"\b(?:project|workspace|repo|repository|codebase|portfolio|app|application|site|website|"
    r"files?|folders?|directory|directories|structure|stack|tech stack|architecture|branch|git|"
    r"diff|changes|commits?|section|component|page|route|endpoint|module|package|readme|error|errors|bug|bugs|issue|issues|failing)\b|"
    r"প্রজেক্ট|ফাইল|ফোল্ডার|পোর্টফোলিও|অ্যাপ|সাইট|কোড|সেকশন|শাখা|পরিবর্তন",
    re.I,
)

_INSPECTION_CUE = re.compile(
    r"\b(?:inspect|check|list|review|audit|summarize|summarise|explain|describe|status|currently|"
    r"where is|where are|where's|what's in|what is in|what does|what is|what are|which file|"
    r"show me|tell me|find|overview|summary|obostha|kothay|kivabe|kemon|ki ase|ki ache|ki niye|"
    r"ki lekha|lekha ase|lekha ache|ki kore|dekhe bolo|check kore bolo|dekhao|dekho|poro|bujhao|bujhai dao|bolo)\b|"
    r"দেখে বল|অবস্থা|কোথায়|কোথায়|খুঁজে বল|ফাইলগুলো দেখ|কী নিয়ে|কি নিয়ে|কী আছে|কি আছে|কী লেখা|কি লেখা|বোঝাও|বলো|দেখ",
    re.I,
)

_DEICTIC_PROJECT_QUESTION = re.compile(
    r"^(?:"
    r"(?:what(?:'s| is| are| does)? (?:this|it|here|in here|going on|happening|all this)(?: about| for| do| doing| built with| made of| using)?)"
    r"|(?:explain|describe|summarize|summarise|overview|tell me about|show me) (?:this|it|here|the project|this project|my project|this repo|the repo|this codebase|the codebase|everything here)\b.*"
    r"|(?:how does (?:this|it) work\b.*)"
    r"|(?:where (?:is|are) .+|where (?:do|does|did|should) (?:we|i|you|it|this|the app|the project) .+|which file .+|find .+)"
    r"|(?:ki niye eta|eta ki niye|eta ki|eta ki kaj kore|eta kivabe kaj kore|etay ki ase|etay ki ache|"
    r"ekhane ki ase|ekhane ki ache|ei project ki niye|amar project ki niye|eta kemon|kothay .+|kon file e .+)"
    r"|(?:এটা ক[ীি](?: নিয়ে| নিয়ে| কাজ করে|ভাবে কাজ করে)?|ক[ীি] নিয়ে এটা|ক[ীি] নিয়ে এটা|"
    r"এখানে ক[ীি] আছে|এই প্রজেক্ট ক[ীি] নিয়ে|কোথায় .+|কোথায় .+|কোন ফাইলে .+)"
    r")$",
    re.I,
)


def is_workspace_inspection(text: str) -> bool:
    """Keep project-status and file discovery requests on a fast read-only path."""
    value = _normalized(text)
    if not value or len(value) > 600 or _write_intent(text, value):
        return False
    has_scope = bool(_PROJECT_SCOPE.search(value) or _FILE_PATH_REF.search(value))
    return bool(has_scope and (_INSPECTION_CUE.search(value) or ("?" in text and _FILE_PATH_REF.search(value))))


def is_project_question(text: str) -> bool:
    """Recognize read-only questions about the open project (English, Bangla, Banglish)."""
    value = _normalized(text)
    if not value or len(value) > 600 or "\n" in text or "http://" in value or "https://" in value:
        return False
    if _capability_question(text, value):
        return True
    if _write_intent(text, value):
        return False
    if is_workspace_inspection(text):
        return True
    if len(value) <= 220 and _DEICTIC_PROJECT_QUESTION.fullmatch(value):
        return True
    # Short Bangla/Banglish questions referencing "eta / ekhane / amar / ei" + question mark or cue.
    if len(value) <= 180 and re.search(r"\b(?:eta|etay|ekhane|ei|amar|amader|this|here)\b|এটা|এখানে|এই|আমার", value, re.I):
        if "?" in text or re.search(r"\b(?:ki|kothay|kivabe|keno|kemon|obostha|explain|describe|summary|what|where|how|why|which)\b|কী|কি|কোথায়|কোথায়|কীভাবে|কিভাবে|কেন|কেমন|অবস্থা", value, re.I):
            return True
    return False


def is_quick_question(text: str) -> bool:
    """Keep ambiguous workspace instructions on the project/planner path."""
    value = _normalized(text)
    if len(value) > 350 or "\n" in text or "@" in value:
        return False
    if re.search(
        r"\b(project|repo|repository|workspace|git|codebase|portfolio|file|folder|branch|diff|terminal|"
        r"run|execute|implement|install|check|fix|build|test|change|create|edit|deploy|update|"
        r"commit|push|agent|latest|current|search|look up|this|my|our|here|these|eta|etay|ekhane|amar|amader)\b|"
        r"প্রজেক্ট|পোর্টফোলিও|ফাইল|করো|করবা|চালাও|খুঁজে|আমার|আমাদের|এখানে|এটা|https?://",
        value,
    ):
        return False
    # General yes/no and who/where questions, unless they name something in the project.
    general = not _PROJECT_SCOPE.search(value) and not _FILE_PATH_REF.search(value)
    # "Python e dataclass ki? Short e bolo": a Banglish question followed by how to answer.
    if general and re.search(r"(?:^|\s)(?:ki|কী|কি|mane ki|keno|কেন)\s*\?", text, re.I):
        return True
    yes_no = ("?" in text and not _PROJECT_SCOPE.search(value) and not _FILE_PATH_REF.search(value)
              and re.match(r"^(which (is|are|one)|is|are|can|could|does|do|should|will|would|where|when|who) ", value))
    return bool(yes_no or re.match(
        r"^(what (is|are|does)|what's|who (is|are)|why (is|are|do|does)|how (does|do i|many|much)|"
        r"explain|define|translate|summarize|tell me about|reply with|কি হলো|কীভাবে|কিভাবে) ", value,
    ) or value.endswith((" কী", " কি", " কী বলে", " ki", " kivabe kaj kore", " mane ki")) or re.fullmatch(r"[\d\s+*/().%-]+", value))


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


# Bengali words written in Latin letters that Hindi does not share. Models given
# only "reply in the user's language" often answer Banglish in Hindi.
_BANGLISH = re.compile(
    r"\b(?:ki|koro|kore|korbo|korte|korchi|korcho|korbe|kivabe|kibhabe|keno|ache|achhe|achi|hoy|hobe|hocche|"
    r"bolo|bolben|dao|diyo|ekta|amar|amake|tumi|tomar|apni|apnar|ami|kothay|kothai|eta|oita|ota|gula|gulo|"
    r"jonno|shob|sob|shudhu|dekho|dekhao|bujhi|bujhte|lagbe|parbo|parben|chai|theke|ekhane|kemon|kokhon)\b",
    re.I)
_BENGALI_SCRIPT = re.compile(r"[\u0980-\u09ff]")


def reply_language_rule(text: str) -> str:
    """An explicit reply-language instruction for Bengali and Banglish, else empty."""
    text = text or ""
    if _BENGALI_SCRIPT.search(text):
        return " The user writes Bengali. Reply in Bengali."
    if len({m.group(0).casefold() for m in _BANGLISH.finditer(text)}) >= 2:
        return (" The user writes Bengali in Latin letters (Banglish). Reply in Banglish, "
                "not Hindi or Urdu. Keep code, file names and technical terms in English.")
    if re.search(r"[A-Za-z]{3,}", text):
        # Earlier turns may be in another language; the latest message decides.
        return (" Reply in the language of the user's latest message (English unless it is clearly "
                "another language), even if earlier messages used Bengali.")
    return ""

