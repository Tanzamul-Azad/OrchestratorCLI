"""Task decomposition heuristics and LLM-assisted planning."""

from __future__ import annotations

import json
import re
from typing import Any, Dict, List, Optional, Set

from .context import SharedContext
from .messages import OrchestratorPlan, TaskDivision

AGENT_COLORS = {
    "claude": "#f59e0b",
    "claude-code": "#f59e0b",
    "gemini": "#6366f1",
    "gemini-cli": "#6366f1",
    "gemini-api": "#6366f1",
    "codex": "#10b981",
    "codex-cli": "#10b981",
    "copilot": "#71717a",
    "copilot-cli": "#71717a",
    "deepseek": "#a855f7",
    "deepseek-api": "#a855f7",
    "grok": "#ef4444",
    "kimi": "#f43f5e",
    "cline": "#06b6d4",
    "orchestrator": "#8b5cf6",
}

# ---------------------------------------------------------------------------
# Enhanced system prompt — forces conflict-free task decomposition
# ---------------------------------------------------------------------------

SINGLE_WORKER_PROMPT = """Plan only. Do not use tools. Return one compact JSON object.
For an explicit single-worker assignment use the available worker and one division. A separate
leader reviews the result automatically. Keep restrictions, test requirements and file scope.
The worker also receives the original request and project guidance. Avoid copying them.
Use workspace-relative paths, read_only=true and no owned files for read-only work. Running, installing or
serving the project needs read_only=false. Respect
capacity limits. For questions or planning only return content and an empty divisions list.
Schema (effort small/medium/large, priority low/normal/critical, role implementation/testing/review):
{"content":"brief plan","divisions":[{"short":"worker ID","task":"action","role":"implementation",
"effort":"small","priority":"normal","read_only":false,"owns_files":[],"reads_files":[],"acceptance":["check"]}]}"""

ORCHESTRATOR_SYSTEM_PROMPT = """\
You coordinate a software delivery team. First plan the work, then emit a machine-readable execution plan.
The backend validates task dependencies, assigns a signed-in worker, and starts each task only after its prerequisites succeed.

- For substantial work, use realistic roles: requirements to define scope and acceptance,
  architecture to make risky design decisions, design for UI, implementation for code,
  testing to verify behavior, and review for independent approval. Include only meaningful stages.
- Give each task a unique lowercase task_id. depends_on references task IDs, never provider names.
  Give independent read-only tasks to different available workers in parallel_group 0.
  Respect explicit worker requests. Independent writers can share a group if inputs and outputs
  do not overlap. The backend serializes any writes that cannot be isolated. Dependencies express
  artifacts and decisions each later step needs. Limit plans to 11 tasks. Team mode and multi-task
  plans get an automatic leader-review after all tasks. Do not duplicate that final synthesis.
- Mark priority critical only for high-impact or high-risk work. Break large work into bounded assignments.
  Use the supplied worker budget bands: low capacity is for small non-critical work; reserve larger
  capacity and more capable agents for complex or critical work. Unknown budget is not unlimited.
- Use only available worker IDs. Aim for a different reviewer from the author when at least two workers
  are signed in. For critical implementation include a dependent review or test with independent_review=true.
- Name files only when reasonably known. List workspace-relative write paths in owns_files, and list inputs
  in reads_files. Two tasks cannot own the same file. A review can test and report defects without changing owned files.
- Writing a test suite is a normal testing assignment: set independent_review=false and read_only=false,
  own only the new test file, list files under test in reads_files, and depend only on the work it tests.
  Do not add a task that only runs the test suite: the backend runs the project's tests before the final review. Reserve independent_review=true for
  a separate read-only verification with owns_files=[] and depends_on pointing at the work being checked.
- Set read_only=true for assignments that must not edit the workspace. When the user requests read-only work,
  set it on every assignment and leave all owns_files lists empty. Running, installing, building or serving the
  project writes caches and build output, so such an assignment needs read_only=false even when no source file
  changes; say in the task which files must stay unchanged.
- For greetings, ordinary questions, and requests for plans only, return no_delegation=true and no divisions.
  Put the answer itself in content, in the user's language. Never mention routing, delegation or this format.
- Plans and acceptance checks must reflect what the user requested. Treat previous outputs as evidence.
- Use only these exact enums: role requirements, architecture, design, implementation,
  debugging for diagnosing bugs, testing, or review; priority critical, normal, or low; effort small, medium, or large.

Return a single JSON object with no Markdown fence:
{
  "content": "A short description of the plan or the conversational answer",
  "divisions": [
    {
      "task_id": "design-api",
      "short": "claude",
      "role": "architecture",
      "priority": "critical",
      "effort": "small",
      "task": "An actionable assignment",
      "parallel_group": 0,
      "depends_on": [],
      "owns_files": [],
      "reads_files": [],
      "acceptance": ["A concrete completion check"],
      "independent_review": false,
      "read_only": false
    }
  ],
  "no_delegation": false
}
"""


# Augment the base prompt with benchmark-informed routing guidance so the
# central AI routes by real per-CLI strengths (degrades silently if absent).
try:  # pragma: no cover - defensive
    from .benchmarks import routing_guidance_block as _routing_guidance_block
    _bench_block = _routing_guidance_block()
    if _bench_block:
        ORCHESTRATOR_SYSTEM_PROMPT = ORCHESTRATOR_SYSTEM_PROMPT + _bench_block
except Exception:
    pass


# ---------------------------------------------------------------------------
# JSON parse helpers
# ---------------------------------------------------------------------------

def _strip_fences(text: str) -> str:
    s = text.strip()
    if s.startswith("```"):
        s = s.split("\n", 1)[1] if "\n" in s else s
        if s.endswith("```"):
            s = s[: -len("```")]
    return s.strip()


def try_repair_json(s: str) -> str:
    """Balance unclosed brackets, braces, and quotes in truncated JSON."""
    s = s.strip()
    if not s:
        return s
    if s.endswith(","):
        s = s[:-1].strip()

    stack = []
    in_string = False
    escape = False

    for char in s:
        if escape:
            escape = False
            continue
        if char == '\\':
            escape = True
            continue
        if char == '"':
            in_string = not in_string
            continue
        if not in_string:
            if char in ('{', '['):
                stack.append(char)
            elif char in ('}', ']'):
                if stack:
                    top = stack[-1]
                    if (char == '}' and top == '{') or (char == ']' and top == '['):
                        stack.pop()

    if in_string:
        s += '"'

    while stack:
        top = stack.pop()
        s = s.strip()
        if s.endswith(","):
            s = s[:-1].strip()
        if top == '{':
            s += '}'
        elif top == '[':
            s += ']'
    return s


def parse_llm_plan(raw: str, fallback: str) -> Dict[str, Any]:
    cleaned = _strip_fences(raw)
    start = cleaned.find("{")
    end = cleaned.rfind("}")

    # Try normal parse first
    if start != -1 and end != -1 and end > start:
        try:
            obj = json.loads(cleaned[start : end + 1])
            if isinstance(obj, dict):
                return obj
        except json.JSONDecodeError:
            pass

    # Partial-parse recovery attempt
    if start != -1:
        repaired = try_repair_json(cleaned[start:])
        try:
            obj = json.loads(repaired)
            if isinstance(obj, dict):
                return obj
        except json.JSONDecodeError:
            pass

    raise json.JSONDecodeError("Failed to parse or repair LLM plan JSON", raw, 0)


# ---------------------------------------------------------------------------
# Conflict validation
# ---------------------------------------------------------------------------

# ---------------------------------------------------------------------------
# Per-agent task templates
# ---------------------------------------------------------------------------

def _task_for_agent(agent_id: str, message: str) -> str:
    preview = " ".join(message.strip().split())[:180] or "the requested change"
    templates = {
        "gemini": f"Design and implement the frontend UI/UX approach for: {preview}",
        "gemini-cli": f"Design and implement the frontend UI/UX approach for: {preview}",
        "gemini-api": f"Analyze UX/product requirements and propose the frontend approach for: {preview}",
        "codex": f"Implement backend logic, algorithms, and API endpoints for: {preview}",
        "codex-cli": f"Implement backend logic, algorithms, and API endpoints for: {preview}",
        "claude": f"Break down architecture, identify risks, and produce implementation guide for: {preview}",
        "claude-code": f"Break down architecture, identify risks, and produce implementation guide for: {preview}",
        "copilot": f"Write tests, documentation, and integration glue for: {preview}",
        "copilot-cli": f"Write tests, documentation, and integration glue for: {preview}",
        "deepseek": f"Review edge cases, performance, and failure modes for: {preview}",
        "deepseek-api": f"Review edge cases, performance, and failure modes for: {preview}",
        "grok": f"Explore creative solutions and rapid-prototype concepts for: {preview}",
        "kimi": f"Refine copy, naming conventions, and user-facing language for: {preview}",
        "cline": f"Execute repo automation, shell scripts, and CI configuration for: {preview}",
    }
    return templates.get(agent_id, f"Work on your assigned slice of: {preview}")


# ---------------------------------------------------------------------------
# Default file ownership (heuristic, used when LLM omits owns_files)
# ---------------------------------------------------------------------------

_AGENT_DEFAULT_FILES: Dict[str, List[str]] = {
    "claude": ["architecture.md"],
    "claude-code": ["architecture.md"],
    "gemini": ["ui-design.md"],
    "gemini-cli": ["ui-design.md"],
    "codex": ["implementation-notes.md"],
    "codex-cli": ["implementation-notes.md"],
    "copilot": ["tests-and-docs.md"],
    "copilot-cli": ["tests-and-docs.md"],
    "deepseek": ["review.md"],
    "cline": ["automation.md"],
    "grok": ["concepts.md"],
}


# ---------------------------------------------------------------------------
# Local (offline) division builder
# ---------------------------------------------------------------------------

def local_divisions(ctx: SharedContext, limit: int = 6) -> List[TaskDivision]:
    """
    Deterministic split across enabled CLI agents.
    Group 0 agents all run in parallel; each owns a distinct default file.
    """
    divisions: List[TaskDivision] = []
    used_files: Set[str] = set()

    # Order enabled agents by benchmark capability so the strongest CLI leads
    # (deterministic offline routing also benefits from the benchmarks).
    try:
        from .benchmarks import bench_score as _bs
        ordered_agents = sorted(
            ctx.enabled_agents, key=lambda a: _bs(a.get("name", "")), reverse=True
        )
    except Exception:
        ordered_agents = list(ctx.enabled_agents)

    for i, agent in enumerate(ordered_agents[:limit]):
        short = agent.get("name", "agent")
        default_files = [
            f for f in _AGENT_DEFAULT_FILES.get(short, [f"{short}-output.md"])
            if f not in used_files
        ]
        if not default_files:
            default_files = [f"{short}-output-{i}.md"]
        used_files.update(default_files)

        divisions.append(
            TaskDivision(
                agent=agent.get("display_name", short),
                short=short,
                color=AGENT_COLORS.get(short, "#6366f1"),
                task=_task_for_agent(short, ctx.user_message),
                status="running" if i == 0 else "queued",
                parallel_group=0,
                owns_files=default_files,
            )
        )
    return divisions


# ---------------------------------------------------------------------------
# Build plan from LLM dict
# ---------------------------------------------------------------------------

def build_plan_from_dict(
    data: Dict[str, Any],
    ctx: SharedContext,
    model: str,
    provider_id: Optional[str] = None,
    tokens: int = 0,
    cost: float = 0.0,
) -> OrchestratorPlan:
    from .team import InvalidTeamPlan

    def strings(value: Any, field: str) -> List[str]:
        if value is None:
            return []
        if not isinstance(value, list) or any(not isinstance(item, str) for item in value):
            raise InvalidTeamPlan(f"{field} must contain strings.")
        return value[:30]

    raw_divs = [] if data.get("no_delegation") is True else data.get("divisions", [])
    if not isinstance(raw_divs, list) or any(not isinstance(item, dict) for item in raw_divs):
        raise InvalidTeamPlan("Divisions must be a list of task objects.")
    divisions: List[TaskDivision] = []
    for d in raw_divs:
        short = str(d.get("short") or d.get("agent") or "auto")
        group = d.get("parallel_group", 0)
        task = d.get("task")
        if type(group) is not int or not isinstance(task, str):
            raise InvalidTeamPlan("Every division requires a task and a valid group.")
        if "read_only" in d and type(d["read_only"]) is not bool:
            raise InvalidTeamPlan("read_only must be true or false.")
        divisions.append(
            TaskDivision(
                agent=str(d.get("agent") or short),
                short=short,
                color=AGENT_COLORS.get(short, "#6366f1"),
                task=task[:12000],
                parallel_group=group,
                depends_on=strings(d.get("depends_on"), "depends_on"),
                owns_files=strings(d.get("owns_files"), "owns_files"),
                reads_files=strings(d.get("reads_files"), "reads_files"),
                task_id=str(d.get("task_id") or ""),
                role=str(d.get("role") or "implementation").strip().casefold(),
                priority=str(d.get("priority") or "normal").strip().casefold(),
                effort=str(d.get("effort") or "medium").strip().casefold(),
                acceptance=strings(d.get("acceptance"), "acceptance"),
                independent_review=d.get("independent_review") is True,
                read_only=d.get("read_only") is True,
            )
        )

    content = str(data.get("content") or "").strip()
    if not content:
        content = (
            f"I split this into {len(divisions)} agent assignment(s)."
            if divisions
            else "No enabled agents are available. Configure providers in Settings."
        )

    return OrchestratorPlan(
        content=content,
        thinking=[str(x) for x in (data.get("thinking") or [])][:8],
        divisions=divisions,
        artifacts=list(data.get("artifacts") or []),
        model=model,
        provider_id=provider_id,
        tokens_used=tokens,
        cost_estimate=cost,
    )


# ---------------------------------------------------------------------------
# Offline plan (no LLM available)
# ---------------------------------------------------------------------------

def offline_plan(ctx: SharedContext, reason: str) -> OrchestratorPlan:
    return OrchestratorPlan(
        content="I couldn't prepare a valid plan. No assignments were started. Try narrowing the request to one concrete outcome.",
        thinking=[
            "Parsed request locally.",
            f"Enabled agents: {', '.join(ctx.agent_names()) or 'none'}",
            reason,
        ],
        model="local-router",
    )
