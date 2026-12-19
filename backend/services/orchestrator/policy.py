"""Project preferences, short single-worker plans and per-run cost checks."""
import json
import re
from statistics import median
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

# "quick" and "ask" are chat lanes, not team roles: quick answers and project questions.
Role = Literal["planner", "requirements", "architecture", "design", "implementation",
               "debugging", "routine", "testing", "review", "quick", "ask"]
# fast: cheaper models and low effort on small tasks. balanced: each CLI's own effort.
# best: each CLI's own model and effort, as when the CLI is used directly.
Quality = Literal["fast", "balanced", "best"]
Agent = Literal["codex", "gemini", "claude"]


class Route(BaseModel):
    model_config = ConfigDict(extra="forbid")
    agent: Literal["codex", "gemini", "claude"]
    model: str = Field(default="", max_length=128, pattern=r"^[a-zA-Z0-9._-]*$")
    effort: Literal["", "low", "medium", "high", "xhigh", "max"] = ""


class Policy(BaseModel):
    model_config = ConfigDict(extra="forbid")
    routes: dict[Role, Route] = Field(default_factory=dict)
    # Weighted tokens per request (cached reads count one tenth). Five planned tasks fit.
    budget: int = Field(default=500000, ge=0, le=10000000, strict=True)
    decisions: str = Field(default="", max_length=3000)
    adapt: bool = True
    quality: Quality = "balanced"
    # Parallel edits. None: automatic, in git worktrees only. True: also single-file copies in
    # folders without git. False: one edit at a time in the project folder.
    isolated: bool | None = None
    # Claude Code workers skip the user's global MCP servers and plugins (about 10k
    # tokens on every turn) unless the project needs them.
    worker_mcp: bool = False
    inline_small_files: bool = False
    share_new_sources: bool = False
    # Who takes over a task when a provider's quota runs out, best first.
    handoff: dict[Agent, list[Agent]] = Field(default_factory=dict)
    # Ask before a handoff whose catch-up needs more tokens than this.
    # 0 always asks; -1 never asks.
    handoff_ask_above: int = Field(default=30000, ge=-1, le=10000000, strict=True)


async def load_policy(db, user, project):
    async with db.execute("SELECT preference_value FROM user_preferences WHERE user_id=? AND preference_key=?",
                          (user, f"project.team.{project}")) as cur:
        row = await cur.fetchone()
    return Policy.model_validate_json(row[0]) if row else Policy()


async def history(db, workspace, user):
    """Recent project-local outcomes only. Never add historical prompts to the planner."""
    async with db.execute(
        """SELECT q.status, json_extract(q.payload,'$.division.role'),
                  json_extract(q.payload,'$.attempts[#-1].agent'),
                  json_extract(q.payload,'$.attempts[#-1].model'),
                  json_extract(q.payload,'$.attempts[#-1].reported_tokens'),
                  json_extract(q.payload,'$.division.effort'),
                  json_extract(q.payload,'$.division.read_only'),
                  json_extract(q.payload,'$.attempts[#-1].cli_usage.cache_creation_input_tokens')
           FROM task_queue q JOIN sessions s ON q.session_id=s.id
           WHERE s.user_id=? AND q.status IN ('done','failed') AND q.division_id LIKE 'workflow:%'
           AND json_extract(q.payload,'$.workspace')=? ORDER BY q.id DESC LIMIT 100""",
        (user, workspace),
    ) as cur:
        stats = {}
        for status, role, agent, model, tokens, size, readonly, cache_writes in await cur.fetchall():
            if not agent or not model:
                continue
            key = (role, size, bool(readonly), agent, model)
            entry = stats.setdefault(key, [0, 0, []])
            entry[0] += 1
            entry[1] += int(status == "done")
            # Avoid learning artificially cheap routes from partial failures or
            # pre-beta.10 Claude receipts which omitted cache reads and writes.
            if status == "done" and tokens and (agent != "claude" or cache_writes is not None):
                entry[2].append(tokens)
    return stats


def preference(division, policy, stats, models):
    role = division.role
    if role == "implementation" and re.search(r"\b(debug|bug|fix|regression|troubleshoot)\b", division.task, re.I):
        role = "debugging"
    routes = policy.routes
    route = routes.get(role)
    if not route and role == "debugging":
        route = routes.get("implementation")
    if role == "implementation" and division.effort == "small" and division.priority != "critical":
        if "routine" in routes:
            route, role = routes["routine"], "routine"
    if route:
        return route, f"Project preference for {role}"
    if not policy.adapt or division.priority == "critical":
        return None, ""
    candidates = []
    for (past_role, size, readonly, slug, model), (count, done, costs) in stats.items():
        if size != division.effort or readonly != division.read_only:
            continue
        if past_role != division.role or count < 3 or done / count < .75 or slug not in models:
            continue
        if model != "CLI default" and model not in models[slug]:
            continue
        typical = median(costs) if len(costs) >= 3 else float("inf")
        candidates.append((done/count, -typical, count, slug, model, done))
    if not candidates:
        return None, ""
    _, neg_cost, count, slug, model, done = max(candidates)
    reason = f"Project history {done}/{count} completed"
    if neg_cost != -float("inf"):
        reason += f" · median {-neg_cost:,.0f} tokens"
    return Route(agent=slug, model="" if model == "CLI default" else model), reason


def estimate(division, chars=0):
    base = 27000 if division.get("role") == "review" else {
        "small": 55000, "medium": 75000, "large": 125000
    }.get(division.get("effort"), 75000)
    return base + (chars + 2) // 3


# Providers bill a cached input read at about a tenth of new input. Claude Code
# re-reads its own system prompt from cache on every tool turn, so counting those
# reads in full made almost every Claude step look like a budget spike.
CACHED_READ_WEIGHT = 0.1


def spent_tokens(attempt):
    """Budget cost of one attempt, or None when the CLI reported no usage."""
    actual = attempt.get("reported_tokens")
    if actual is None:
        return None
    cached = (attempt.get("cli_usage") or {}).get("cached_input_tokens") or 0
    return max(0, round(actual - min(cached, actual) * (1 - CACHED_READ_WEIGHT)))


def budget_check(job, batch):
    """Reserve active siblings before admitting more work. Never interrupt a running write."""
    data = job["data"]
    cap = data.get("budget", 0)
    if not cap:
        return
    used = data.get("planner_spend", 0)
    spike = False
    for row in batch:
        item = row["data"]
        cost = item.get("estimate", 75000)
        for a in item.get("attempts", []):
            actual = spent_tokens(a)
            used += actual if actual is not None else cost
            if actual and actual >= cost * 2:
                spike = True
    attempts = data.get("attempts", [])
    resuming_clarification = bool(
        attempts and attempts[-1].get("status") == "needs_input" and data.get("user_answers")
    )
    extra = data["estimate"]
    if resuming_clarification:
        extra = min(extra, max(10000, extra // 3))
    if used + extra > cap or (spike and used > data.get("acknowledged", 0)):
        return {"used": used, "next": extra, "cap": cap, "spike": spike,
                "proposed": max(cap, used + extra)}


def worker_history(context):
    """One context calculation for route estimates and actual queue reservations."""
    history = [
        {"role": msg.role, "content": msg.content if msg.role == "system" else msg.content[:8000],
         **({"author": msg.author} if msg.author else {})}
        for msg in context.brief(12, exclude_request=True, worker=True)
    ]
    if context.task_state.get("instructions"):
        history = history[1:]  # Guidance is sent separately.
    return compact_history(history)


def compact_history(records):
    """Identical neighbouring evidence is safe to collapse. Preserve user turns verbatim."""
    out = []
    for r in records:
        if r["role"] == "assistant" and out and out[-1] == r:
            continue
        out.append(r)
    return out



def narrow_edit(text):
    """Recognise a single explicit source edit, leaving ambiguous work to the planner."""
    if len(text) > 650 or "\n" in text or "?" in text or re.search(
        r"\b(?:auth|security|payment|deploy|git push|migration|production|delete|review|plan|permission|credential|critical|read.only|do not (?:edit|change|write))\b", text, re.I
    ):
        return None
    path = r"[\w-]+(?:/[\w-]+)*\.(?:js|ts|tsx|jsx|py|css|html|md|go|rs|java|c|cpp)"
    match = re.match(rf"(?:Please )?(fix|update|edit|change) ({path})(?=\s|[.,])", text, re.I)
    if not match:
        return None
    name = match[2]
    scope = re.findall(rf"\b(?:change|edit|modify|update) only ({path})\b", text, re.I)
    if scope != [name]:
        return None
    return name, "debugging" if match[1].lower() == "fix" else "implementation"
