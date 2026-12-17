"""Auto dispatch for well-bounded work. Uncertain scope goes to the semantic planner."""
import re
from pathlib import Path

from . import isolated, worktrees
from .capacity import Capacity, fits, rank_team
from .messages import OrchestratorPlan, TaskDivision
from .policy import estimate, worker_history
from .economy import TEAM_BYTES
from .team import prepare_team, add_final_review

# Named outputs are evidence of scope, not proof of independence. Tests and a UI
# for a single feature often share state and are cheaper in one context.
_FILE = re.compile(r"(?<![\w./\\-])([\w-][\w./-]*\.(?:[cm]?js|jsx|ts|tsx|css|html|py|md|rs|go|java|cpp|vue|svelte))\b", re.I)
_PART = re.compile(r"^\s*(?:[-*]|\d+[.)])?\s*[\x60]?([\w/-]+(?:\.[\w-]+)+)[\x60]?\s*(?::|[-–—])\s*(.+)$")
_RISK = re.compile(
    r"\b(?:security|auth(?:entication|orization)?|oauth|sign[ -]?in|login|permission|password|credential\w*|"
    r"secret\w*|production|deploy\w*|publish|migrat\w*|payment\w*|billing|critical|destructive|delete|"
    r"database|schema|release|push|commit|install|infrastructure|encryption|personal data)\b|"
    r"পাসওয়ার্ড|পেমেন্ট|ডিলিট|ডিপ্লয়|লগইন|নিরাপত্তা", re.I)
_INTENT = re.compile(
    r"^(?:(?:no network|offline only)[.!]\s*)?(?:please\s+)?"
    r"(?:build|create|write|implement|add|fix|update|edit|change|improve|correct|refactor|make|style|design)\b", re.I)
_COMPLEX = re.compile(
    r"\b(?:monorepo|full[ -]?stack|across|services?|architecture|repository|codebase|multi[ -]?(?:page|tenant|platform)|"
    r"end[ -]to[ -]end|entire|system[ -]wide|project[ -]wide|audit|integration|rewrite|multiple|roadmap|"
    r"backend|frontend|api|server|websocket|concurrency|distributed|pipeline|refactor|sync|accounts?|multiplayer|multitenant|cloud|analytics platform)\b", re.I)
_EXPLICIT = re.compile(
    r"@|\b(?:planner|agents?|workers?|parallel|independent review|second opinion|separate review|"
    r"reviewer|delegate|plan|claude|codex|gemini|opus|sonnet|antigravity)\b|এজেন্ট|প্ল্যান", re.I)
_NON_WRITE = re.compile(
    r"\?|(?:\b(?:read[ -]?only|dry[ -]?run|explain|suggest|propose|advice|tutorial|steps|"
    r"before (?:you )?(?:start|edit)|ask (?:me|first)|do not|don't|never|without|avoid|no edits?)\b)|"
    r"করো না|করবে না|লিখো না|বানিও না|কিভাবে|কীভাবে|শুধু দেখ|koro na|kivabe", re.I)
_SMALL = re.compile(
    r"\b(?:simple|tiny|small|basic|mini|standalone|single[ -]page|offline|self[ -]contained|"
    r"calculator|widget|component|button|typo|label|validator|function|parser|script|utility|game|"
    r"choto|chhoto|shohoj)\b|ছোট|সহজ|গেম|ক্যালকুলেটর|বাটন", re.I)
_BN_ACTION = re.compile(
    r"বানাও|বানিয়ে দাও|তৈরি করো|ঠিক করো|বদলাও|যোগ করো|লিখে দাও|"
    r"\b(?:banao|banaw|banai dao|baniye dao|kore dao|thik koro|"
    r"(?:add|fix|update|change|edit|create|implement|refactor) (?:koro|kore dao)|likhe dao|jog koro)\b", re.I)


def guarded(text):
    return bool(_RISK.search(text) or _NON_WRITE.search(text) or _EXPLICIT.search(text))


def guarded_instructions(ctx):
    guidance = ctx.task_state.get("instructions") or ""
    return bool(_EXPLICIT.search(guidance) or _RISK.search(guidance) or re.search(
        r"read[ -]?only|no edits|(?:do not|don't|never) (?:write|edit|change|modify)|ask first|শুধু দেখ|করো না", guidance, re.I))


def _role(text, name=""):
    if re.search(r"\b(?:fix|bug|debug|broken|correct)\b|ঠিক করো", text, re.I):
        return "debugging"
    if name.endswith((".css", ".html", ".jsx", ".tsx", ".vue", ".svelte")) or re.search(
            r"\b(?:style|redesign|layout|typography)\b", text, re.I):
        return "design"
    return "implementation"


def _branches(text):
    """Recognise explicit independent file contracts. Never guess how to split prose."""
    if not re.search(r"\b(?:independent|standalone modules|decoupled|self-contained modules|pure functions?|"
                     r"separate utilities|separate modules)\b|স্বতন্ত্র", text, re.I):
        return []
    if re.search(r"\b(?:depends? on|imports?|sequential|then implement|after implementing|shared state|"
                 r"not independent|in order|reads? from|uses? the other)\b", text, re.I):
        return []
    parts = [m.groups() for line in text.splitlines() if (m := _PART.fullmatch(line))]
    if not 2 <= len(parts) <= 3 or len({name.casefold() for name, _ in parts}) != len(parts):
        return []
    if any(not isolated.eligible({"owns_files": [name]}) or len(description) < 24
           or _FILE.search(description) or re.search(r"\b(?:read|run|edit|modify|open)\s+", description, re.I)
           for name, description in parts):
        return []
    # Any extra source file must be a test input, not an unassigned deliverable.
    others = set(_FILE.findall(text)) - {name for name, _ in parts}
    if any(not re.search(r"(?:^|[./_-])(?:test|spec)(?:[._-]|$)", name, re.I) for name in others):
        return []
    return parts


def bounded_scope(text):
    """Return one cohesive task, independent work, or None for semantic planning."""
    text = text.strip()
    if not text or len(text) > 4800 or guarded(text):
        return None
    if not (_INTENT.match(text) or _BN_ACTION.search(text)):
        return None
    parts = _branches(text)
    if parts:
        return "branches", parts
    if sum(bool(_PART.match(line)) for line in text.splitlines()) > 1:
        return None
    if _COMPLEX.search(text) or re.search(r"\b(?:independent|unrelated|separate modules)\b", text, re.I):
        return None
    names = set(_FILE.findall(text))
    main = [name for name in names if not re.search(r"(?:^|[./_-])(?:tests?|spec)(?:[._-]|$)", name, re.I)]
    # One bounded product can include a controller, UI, and its own tests.
    product = bool(re.search(r"\b(?:game|calculator|widget|timer|stopwatch|converter|form)\b|গেম|ক্যালকুলেটর", text, re.I))
    if len(names) > 4 or len(main) > (3 if product else 1) or text.count("\n") > 12:
        return None
    if not main and not _SMALL.search(text):
        return None
    if len(text) > (2600 if product else 1200):
        return None
    actions = re.findall(r"(?:^|[.;\n])\s*(?:build|create|implement|add|fix|update)\b"
                         r"(?!\s+(?:exactly\s+)?(?:one|two|three|[1-3]) files?\b)", text, re.I)
    if len(actions) > 1:
        return None
    return "single", main


def describe(plan, reason, *, method="local"):
    work = [d for d in plan.divisions if d.task_id != "leader-review"]
    if not work:
        return plan
    plan.metadata["auto_decision"] = {
        "strategy": "team" if len(work) > 1 else "single", "reason": reason,
        "method": method, "assignments": len(work), "providers": list(dict.fromkeys(d.short for d in work)),
    }
    return plan


def _estimated_team_cost(ctx, divisions, policy):
    # Use the same project context and per-task reservations as enqueue_plan.
    guidance = ctx.task_state.get("instructions", "")
    history = worker_history(ctx)
    size = len(ctx.user_message) + len(guidance) + sum(len(m["content"]) for m in history)
    return sum(estimate(vars(d), size) for d in divisions) + (TEAM_BYTES if policy.share_new_sources else 0)


def dispatch(text, ctx, roster, capacities, options, *, explicit_selection=False, busy=()):
    scope = bounded_scope(text)
    if not scope or ctx.task_state.get("attachments") or not roster or explicit_selection:
        return None
    kind, parts = scope
    policy = options["policy"]
    if guarded_instructions(ctx):
        return None
    if kind == "branches":
        try:
            root = Path(ctx.workspace_path).resolve()
            targets = [isolated.checked(root, name, allow_new=True) for name, _ in parts]
            all_new = not any(target.exists() for target in targets)
        except (OSError, ValueError, RuntimeError):
            return None
    # A pair of pure functions created from scratch has no source context to
    # divide. One implementation plus one shared suite avoids two CLI startups.
    if kind == "branches" and len(parts) == 2 and len(text) <= 2000:
        paths = [name for name, _ in parts]
        same_language = len({Path(name).suffix for name in paths}) == 1
        if (same_language and re.search(r"\bpure functions?\b", text, re.I)
                and all(_role(brief, name) == "implementation" for name, brief in parts)
                and all_new):
            kind, parts = "shared", paths
    if kind in ("single", "shared"):
        role = _role(text, parts[0] if len(parts) == 1 else "")
        size = "small" if len(text) < 600 and len(parts) <= 1 else "medium"
        reason = ("Two new pure functions can share one implementation and test pass."
                  if kind == "shared" else "One bounded feature and its checks can share a single context.")
    else:
        size, role = "medium", "implementation"
        reason = "Separate file contracts can run together, then one reviewer checks the combined result."
        parallel = ctx.task_state.get("parallelism", 3)
        available = {s: label for s, label in roster.items()
                     if s not in busy and fits(capacities.get(s, Capacity()), size, "normal")}
        if not worktrees.allowed(policy, ctx.workspace_path):
            reason = "Parallel edits are off here. One worker avoids serial handoffs."
        elif len(available) < len(parts) or parallel < len(parts):
            reason = "Too few parallel slots or workers with sufficient capacity."
        else:
            divisions = []
            for i, (name, brief) in enumerate(parts, 1):
                divisions.append(TaskDivision(
                    "", "auto", f"Implement only {name}. {brief} The final reviewer runs the shared checks. "
                    "Do not run integration commands here. Report the interface and remaining limitations.",
                    task_id=f"part-{i}", role=_role(brief, name), effort=size, owns_files=[name],
                    acceptance=[brief],
                ))
            prepare_team(divisions, available, capacities, **options)
            # Assign distinct workers while leaving explicit role preferences intact.
            used = {d.short for d in divisions if d.route}
            for d in divisions:
                if not d.route:
                    free = [s for s in available if s not in used]
                    if not free:
                        break
                    d.short = rank_team(free, vars(d), capacities)[0]
                    d.agent = available[d.short]
                    d.assignment_reason = "Independent file · " + capacities.get(d.short, Capacity()).band + " capacity"
                    used.add(d.short)
            if len({d.short for d in divisions}) < len(parts):
                reason = "The project routes these parts to the same worker."
            else:
                add_final_review(divisions, roster, capacities, "", **options)
                reviewer = divisions[-1]
                reviewer.task = ("Run the requested local checks on the assembled files now. Report the exact results. "
                                 "If a required check cannot run or fails, report blocked. " + reviewer.task)
                cost = _estimated_team_cost(ctx, divisions, policy)
                if not policy.budget or policy.budget >= cost:
                    return describe(OrchestratorPlan(
                        content=f"I’ll split {len(parts)} independent files and check the result together.",
                        model="local-dispatch", divisions=divisions,
                    ), reason)
                reason = "A team would exceed the estimated project budget. One worker keeps all checks."
        # Do not silently collapse distinct mandatory role assignments.
        roles = {_role(brief, name) for name, brief in parts}
        if any(r in policy.routes for r in ("review", "testing")) or len(roles) > 1 and roles & policy.routes.keys():
            return None
        role = next(iter(roles)) if len(roles) == 1 else "implementation"
    candidates = {s: label for s, label in roster.items() if fits(capacities.get(s, Capacity()), size, "normal")}
    if not candidates:
        return None
    idle = {s: label for s, label in candidates.items() if s not in busy}
    preferred = policy.routes.get(role)
    if idle and not (preferred and preferred.agent in candidates):
        candidates = idle
    # Codex provides machine-readable command and TAP receipts for named Node suites.
    # Keep role preferences and learned assignments above this tie-breaker.
    use_receipt = ("codex" in roster and "codex" not in busy
                   and capacities.get("codex", Capacity()).band not in {"low", "limited"}
                   and re.search(r"\bnode --test [\w./-]+\.[cm]?js\b", text))
    d = TaskDivision("", "codex" if use_receipt else "auto", text, task_id="single-feature", role=role, effort=size,
                     acceptance=["Complete the requested work and verify it. Report exact checks and any gaps."])
    prepare_team([d], candidates, capacities, **options)
    if use_receipt and d.short == "codex" and not d.route:
        reason += " Codex can report the requested test command and counts."
    return describe(OrchestratorPlan(
        content=f"{d.agent} will handle the task and its checks in one pass.",
        model="local-dispatch", divisions=[d],
    ), reason)


def planner_guidance(ctx, capacities, roster, policy):
    eligible = [slug for slug in roster if fits(capacities.get(slug, Capacity()), "medium", "normal")]
    return (
        "\nAUTO: decide how many workers add value. Preserve explicit instructions and read-only boundaries. "
        "A question needs no assignments. Keep one cohesive feature, routine fixes and their tests in one "
        "assignment. Split only for separable substantial outputs or a required independent check. "
        "Coupled steps that share state should stay together. Use dependencies where necessary. "
        "For independent outputs give distinct eligible workers non-overlapping files and the same group. "
        "Do not add a separate planning or final synthesis task. State the deciding reason briefly in content. "
        f"Medium-capacity candidates: {', '.join(eligible) or 'none'}. "
        f"Parallel slots: {ctx.task_state.get('parallelism', 3)}. Isolated edits: {bool(worktrees.allowed(policy, ctx.workspace_path))}. "
        f"Soft budget: {policy.budget or 'unset'}. Typical reservations: small 55k, medium 75k, review 27k."
    )


def describe_planned(plan):
    work = plan.divisions
    if not work:
        return
    if any(d.independent_review for d in work):
        reason = "Independent verification needs a separate worker."
    elif len(work) == 1:
        reason = "The planner kept one assignment and its checks together."
    elif any(d.depends_on for d in work):
        reason = "Later assignments need results from earlier steps."
    else:
        reason = "The planner identified separate assignments."
    describe(plan, reason, method="planner")
