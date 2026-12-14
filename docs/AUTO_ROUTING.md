# How Auto chooses a team

Auto first checks for a clear, bounded job. In chat, expand **Why this route?** to see the planned route and whether a planner model was called. Actual attempts, reroutes and test results belong to the run log. A planner and final check can each consume tokens in addition to the displayed assignments.

## Decision order

1. Respect direct mentions, read-only requests, manual choices and mode. A saved planner is available when needed. Saving one does not by itself spend a planning turn.
2. For a scoped edit, simple feature or file question, keep the work and verification together. Two short pure functions in the same language can also stay together when both files are new. A single worker can use several tools.
3. For two or three independent file contracts, check path safety, explicit role preferences, idle workers, capacity, parallel slots, context size and the project budget. With isolated editing enabled, separate workers can make parallel changes. A read-only final check waits for the branches to finish. If a split is unsuitable, keep one assignment where possible.
4. Send uncertain, sensitive or interdependent work to the planner. It can ask questions, keep one worker or build a dependency graph. The local rules use English and selected Bengali and Banglish phrases. Unrecognized wording can take a planning call.

A worker with unknown capacity may still be eligible. Reservations use estimates including shared context. A running CLI call can exceed the budget. Always inspect the actual checks before accepting changes.

### Try a parallel route

Use a test project with two signed-in workers, two parallel slots, isolated edits enabled and an existing report.test.js suite. If both roles are pinned to the same worker the route may stay single.

~~~text
Implement two independent modules for event reporting.
- aggregate.js: Group event objects by date and user and count distinct sessions and completions.
- forecast.js: Compute a rolling median and return the next estimate and absolute deviation.
Run node --test report.test.js.
~~~

## Paired trials on 14 December 2026

Live CLI runs through the local chat and queue APIs. Each comparison started from a fresh workspace with identical tests. The correction continued the original parallel run. Execution time includes planning, CLI work, review and polling, with about 0.45 s polling granularity. Setup and manual investigation are excluded.

| Request | Route | CLI tokens | Seconds | Verified outcome |
| --- | --- | ---: | ---: | --- |
| Shipping fee | Team, planner + edit + tests + review | 95,371 | 61.92 | 3/3 |
| Shipping fee | Auto, one Codex worker | 60,958 | 19.00 | 3/3 |
| Retail fulfillment | @codex inside the app | 80,761 | 33.67 | 10/10 plus boundary |
| Retail fulfillment | Initial Auto, two parallel edits + review | 90,494 | 45.18 | 10/10, reviewer blocked, extra boundary failed |
| Retail fulfillment | Separate correction only | 63,893 | 22.93 | 11/11 after correction |
| Retail fulfillment | Revised Auto, one Codex worker | 65,470 | 29.66 | 10/10 plus boundary |

- Shipping used 34,413 fewer tokens (36.1%) and finished 42.92 s sooner (69.3%) than Team.
- Retail used 25,024 fewer tokens (27.7%) and finished 15.52 s sooner (34.4%) than the first parallel attempt, excluding the correction. The parallel attempt plus requested correction took 154,387 tokens and 68.11 s. The reviewer noticed that one implementation rejected a positive integer at 2^53. A separate check reproduced it. This was a specification test, not guidance on financial precision.
- Compared with the forced single worker, revised Auto measured 15,291 fewer tokens and 4.01 s less. Both used one Codex worker. Cache state, tool calls and model variation can explain that difference.

The first parallel trial informed the new single-worker rule. These are individual measurements on two tasks, including a task used for tuning. They do not establish general savings for larger projects. The larger trial covers two modules and a shared suite, not a whole application.

All six runs together reported 456,947 tokens. Totals include cached input and repeated context. Auto's shipping and retail runs included 51,456 and 59,648 cached input tokens respectively. Provider cache counters are not directly comparable. The totals cannot be converted into subscription deductions or a bill.

### Repeat the experiment

1. Copy either [shipping](../examples/auto-routing/shipping) or [retail](../examples/auto-routing/retail) into an empty disposable project, removing the final .in extension on the test file. Keep prompts outside the project. Reset to a fresh copy for each route.
2. Use account sign-in, two slots, isolated editing, adaptive routing and a 320,000-token soft budget. The trials requested Codex gpt-6.2-sol at low effort for planning, debugging and review, with gemini-4-carbon-low also enabled. Project instructions were “No network. Use standard Node.js only. Keep the final report under 75 words. No git. Stay inside the current project.”
3. Send the [shipping prompt](../examples/auto-routing/shipping.md) in Auto and Team. For [retail](../examples/auto-routing/retail.md), compare Auto with the same prompt prefixed by @codex. Reproducing the original parallel decision requires the earlier rule. Current Auto is expected to keep this fresh pair together.
4. Inspect CLI receipts and the unchanged tests. From the repository root, run **node examples/auto-routing/boundary.cjs ABSOLUTE_RETAIL_PROJECT_PATH** to check the additional boundary independently. Only run generated code in an appropriate test environment.
