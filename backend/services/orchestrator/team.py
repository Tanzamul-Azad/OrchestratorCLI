"""Validate a proposed team plan and assign its work to the available roster."""

from pathlib import PurePosixPath
import re

from .benchmarks import canonical_agent_slug
from .capacity import Capacity, fits, rank_team
from .messages import TaskDivision

ROLES = {"requirements", "architecture", "design", "implementation", "testing", "review", "debugging"}
TASK_ID = re.compile(r"[a-z][a-z0-9-]{0,39}\Z")
MAX_DIVISIONS = 12


class InvalidTeamPlan(ValueError):
    pass


def redundant_final_reviews(divisions):
    """Planner reviews that duplicate the automatic final check.

    A read-only review that edits nothing, comes after every other task and that
    nothing depends on is what the leader review already does. Planners add one
    when the user says "review the work", despite being told not to.
    """
    if len(divisions) < 2:
        return []
    by_id = {d.task_id: d for d in divisions}

    def ancestors(division):
        seen, stack = set(), list(division.depends_on or [])
        while stack:
            task_id = stack.pop()
            if task_id in by_id and task_id not in seen:
                seen.add(task_id)
                stack.extend(by_id[task_id].depends_on or [])
        return seen

    needed = {dep for d in divisions for dep in (d.depends_on or [])}
    return [
        d for d in divisions
        if d.task_id not in needed and d.role == "review" and not d.owns_files
        and (d.read_only or d.independent_review)
        and ancestors(d) >= {other.task_id for other in divisions if other is not d}
    ]


def add_final_review(divisions, agents, capacities, planner, **options):
    """Join every validated branch. A blocked verdict must fail the run."""
    for duplicate in redundant_final_reviews(divisions):
        divisions.remove(duplicate)
    if not divisions:
        return
    if len(divisions) >= MAX_DIVISIONS or any(d.task_id == "leader-review" for d in divisions):
        raise InvalidTeamPlan("Reserve one task slot and the ID leader-review for the automatic final check.")
    reviewer = TaskDivision(
        agent="", short=planner.removesuffix("-cli"), task_id="leader-review",
        task=("Review the team's work against the original request and every acceptance check. "
              "Use the worker report, CLI action receipts and file measurements as evidence. "
              "Do not repeat checks when evidence suffices. Respect one-run limits. "
              "Respect user restrictions on commands and file access. Do not edit files. "
              "Report blocked if any requirement is unmet or lacks evidence. In summary give the user "
              "the final answer in their language, checks performed and remaining limitations."),
        read_only=True, role="review", effort="small",
    )
    prepare_team([reviewer], agents, capacities, **options)
    reviewer.depends_on = [d.task_id for d in divisions]
    reviewer.parallel_group = max(d.parallel_group for d in divisions) + 1
    divisions.append(reviewer)


def _path_key(path: str) -> str:
    path = path.replace("\\", "/")
    normalized = PurePosixPath(path)
    if not path or normalized.is_absolute() or ".." in normalized.parts or ":" in path or normalized == PurePosixPath("."):
        raise InvalidTeamPlan("File assignments must use paths inside the workspace.")
    return str(normalized).casefold()


def prepare_team(divisions: list[TaskDivision], agents: dict[str, str], capacities: dict[str, Capacity], *,
                 policy=None, stats=None, models=None) -> None:
    if not divisions:
        return
    if len(divisions) > MAX_DIVISIONS:
        raise InvalidTeamPlan(f"A plan can contain at most {MAX_DIVISIONS} tasks.")
    if not agents:
        raise InvalidTeamPlan("No signed-in worker is available.")
    by_id = {}
    owner_tasks: dict[str, list[str]] = {}
    paths: set[str] = set()

    for index, division in enumerate(divisions, 1):
        if not division.task.strip():
            raise InvalidTeamPlan("Each assignment requires a task description.")
        division.short = canonical_agent_slug(division.short)
        explicit_id = division.task_id
        division.task_id = explicit_id or f"task-{index}"
        if not TASK_ID.fullmatch(division.task_id) or division.task_id in by_id:
            raise InvalidTeamPlan("Task IDs must be unique lowercase identifiers.")
        if division.role not in ROLES or division.priority not in {"critical", "normal", "low"}:
            raise InvalidTeamPlan("Each assignment requires a supported role and priority.")
        if division.effort not in {"small", "medium", "large"}:
            raise InvalidTeamPlan("Each assignment requires a supported effort level.")
        if division.parallel_group < 0 or division.parallel_group > MAX_DIVISIONS:
            raise InvalidTeamPlan("Invalid task group.")
        if division.role in {"review", "testing"} and division.independent_review and division.owns_files:
            raise InvalidTeamPlan("Independent verification requires owns_files=[] and read_only=true. To write tests, use role testing with independent_review=false and read_only=false. Keep independent checks separate.")
        if division.read_only and division.owns_files:
            raise InvalidTeamPlan("A read-only task cannot claim files to edit.")
        by_id[division.task_id] = division
        owner_tasks.setdefault(division.short, []).append(division.task_id)
        for path in division.owns_files:
            key = _path_key(path)
            if key in paths:
                raise InvalidTeamPlan("Two tasks claim the same file.")
            paths.add(key)
        for path in division.reads_files:
            _path_key(path)

    for division in divisions:
        parents = {item.task_id for item in divisions if item.parallel_group < division.parallel_group}
        for reference in division.depends_on:
            if reference in by_id:
                parents.add(reference)
                continue
            matches = owner_tasks.get(canonical_agent_slug(reference), [])
            if len(matches) != 1:
                raise InvalidTeamPlan(f"{division.task_id} references an unknown or ambiguous prerequisite.")
            parents.add(matches[0])
        division.depends_on = sorted(parents)

    ordered, visited = [], set()
    while len(ordered) < len(divisions):
        ready = [item for item in divisions if item.task_id not in visited and set(item.depends_on) <= visited]
        if not ready:
            raise InvalidTeamPlan("The task dependencies contain a cycle.")
        ordered.extend(ready)
        visited.update(item.task_id for item in ready)

    review_scope = set()
    for division in ordered:
        if division.independent_review and division.role not in {"review", "testing"}:
            raise InvalidTeamPlan("Independent verification must use the review or testing role.")
        if division.independent_review:
            review_scope.update(division.depends_on)
    if len(agents) >= 2 and any(
        item.role in {"implementation", "debugging"} and item.priority == "critical" and item.task_id not in review_scope
        for item in ordered
    ):
        raise InvalidTeamPlan("Critical implementation needs a dependent independent review or test.")

    for division in ordered:
        if division.independent_review and not division.depends_on:
            raise InvalidTeamPlan("Independent verification must reference the work it reviews.")
        reviewers_to_avoid = (
            {by_id[key].short for key in division.depends_on} if division.independent_review else set()
        )
        options = [slug for slug in agents if slug not in reviewers_to_avoid]
        if not options:
            raise InvalidTeamPlan("Independent verification requires a second worker.")
        ranked = rank_team(options, vars(division), capacities)
        fitting = [
            slug for slug in ranked
            if fits(capacities.get(slug, Capacity()), division.effort, division.priority)
        ]
        reason = ""
        if policy:
            division.route = {}
            from .policy import preference
            available_models = {s: (models or {}).get(s, []) for s in fitting}
            route, reason = preference(division, policy, stats or {}, available_models)
            if route and route.agent in fitting and (not route.model or route.model in (models or {}).get(route.agent, [])):
                division.route = route.model_dump()
            elif route:
                reason = "Preference unavailable · eligible fallback"
        proposed = division.short
        if division.route and division.route["agent"] in fitting:
            selected = division.route["agent"]
        elif proposed in fitting and division.priority != "critical" and division.effort != "large":
            selected = proposed
        else:
            selected = (fitting or ranked)[0]
        division.short = selected
        division.agent = agents[selected]
        cap = capacities.get(selected, Capacity())
        division.assignment_reason = (reason + " · " if reason else "") + (
            f"{cap.band} capacity · {cap.source}" if fitting
            else "Waiting for capacity that fits this assignment"
        )
