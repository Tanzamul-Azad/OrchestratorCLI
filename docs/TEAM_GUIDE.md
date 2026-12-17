# Working with agents

[Back to the Windows setup guide](../README.md)

## Build your project team

Open **Team & instructions → Roles** and choose **Fill available examples** for a starting point. The template fills empty roles from connected CLI catalogues. You can choose different models from the same provider. Actual access depends on the account.

| Role | Example preference | Responsibility |
| --- | --- | --- |
| Team lead | Astra | Scope, ordering and dependencies |
| UI and design | Sonnet | Interaction, layout and accessibility |
| Architecture | Opus | Boundaries, interfaces and failure cases |
| Implementation | Neon | Build the assigned change |
| Debugging | Sol | Diagnose defects and run regression tests |
| Final review | Opus | Compare results with the brief and flag missing evidence |

**Quality** at the top of Roles sets the defaults for roles left on Auto:

| Level | What workers get | Use it for |
| --- | --- | --- |
| Fast | Lighter models and low effort on small tasks | Quick fixes, fewest tokens |
| Balanced (default) | Lighter Claude model on small tasks, each CLI's own effort for every edit | Everyday work |
| Best | Each CLI's own model and effort, as when you use it directly | Work where depth matters most |

On the same two-feature task, `@claude` wrote 26 passing tests on Balanced and 32 on Best, the same as Claude Code used directly. **Quick answers** and **Project questions** at the top of the role list choose the model for chat answers. A model picked in the chat still wins.

Use **Memory** to record instructions and decisions that should survive a new chat. **Limits** controls the per-request token budget, project history and parallel edits. Parallel edits are automatic in git projects: each independent edit gets its own worktree with your installed dependencies linked in, and only its own files are merged back.

## How it works

~~~mermaid
flowchart TD
    Brief[Project brief and saved decisions] --> Mode{Task mode}
    Mode -->|Plan only| Draft[Proposal without edits]
    Mode -->|Auto| Scope{Scope and capacity}
    Scope -->|Cohesive| Worker[One assignment]
    Scope -->|Independent files| Pick
    Scope -->|Uncertain| Lead
    Mode -->|Direct mention| Worker
    Mode -->|Team| Lead[Plan and validate dependencies]
    Lead --> Pick[Role preference and available capacity]
    Pick --> Gate{Within budget?}
    Worker --> Gate
    Gate -->|No| Pause[Ask to raise this run or stop]
    Pause -->|Approved| Gate
    Gate -->|Yes| Run[Run and record evidence]
    Run -->|Team| Review[Final review against checks]
    Run -->|Single worker| Result[Result in chat]
    Review --> Result
~~~

- **Auto** keeps a bounded feature and its tests with one worker. Independent file contracts can run in parallel when project settings, budget and worker capacity allow. Unclear requests go to a planner. Open **Why this route?** in chat to see the decision. [See the routing rules, sample prompts and measured results](AUTO_ROUTING.md).
- **Direct assignment** · Start with @codex in Auto to stay with that provider. Start with “Read only” for a read-only run, for example “Read only orders.csv and total the paid rows”.
- **Team** keeps planning and a separate final check for delegated tasks. With a single connected provider the same provider can perform several stages. Explicit independent review needs a different available worker.
- **Routing** respects capacity and independent-review constraints. Unassigned non-critical roles can use recent local results from that project after at least three attempts and a completion rate of at least 75%. Jobs are grouped by role, effort and whether they are read-only. Equal success rates favor the lower median reported token count when there are at least three measurements from successful jobs. This is a routing heuristic. A completed task can still contain defects.
- **Small files** · In Team & instructions → Limits, enable “Include small files to save a read” only for projects safe to share. Eligible single-file Auto edits and direct read requests include the full named UTF-8 file up to 4 KiB. The app reads it before the CLI checks file access. Keep this off for private projects or those with CLI-specific access restrictions. The default is off. This single-file option does not affect Team plans.
- **Reuse new files in testing and review** is a separate option in Limits. It requires parallel copies. For trusted projects only, it can send up to 16 KiB of explicitly named new code directly to testers and the final reviewer, including fallback providers, before CLI file access checks. It checks the published file hash and blocks a stale verification result. Both options are off by default.
- **Budget** starts at 500,000 tokens per request, enough for about five planned tasks. Set zero to disable the soft limit. Cached input counts at a tenth. An active call may exceed the estimate. Missing usage is reserved at the estimated amount. Pending jobs can pause for high usage, repeated failures or an estimate above the budget. Stop cancels pending assignments only.
- **Parallel edits** are optional. Independent workers can each create or update one source file in an existing folder in separate temporary directories, with declared inputs and project guidance. A successful report allows a checked replacement or a new file without overwriting a concurrent creation. Changes outside the declared target are not copied back. Keep this off when workers need the entire repository. Staging is not a security sandbox.

See the [interactive example](https://getorchestrator.tech/#how) and [measured comparison with Direct Codex](BETA_CHECKS.md). The test showed lower total usage in one pair but higher uncached usage and longer elapsed time. It does not establish a general saving.

[Play Signal Snake offline](../examples/signal-snake) or read the [Team mode benchmark](SIGNAL_SNAKE_BENCHMARK.md). It covers two parallel writers, a provider limit, the testing handoff, and a defect caught during review.

## How a task moves between agents

The planner assigns work to available agents. Independent assignments can run in parallel. A dependent assignment receives a summary of earlier work. Review the output and test results in the same project.

When an eligible saved Codex or Claude login hits a limit, you can approve a switch for the interrupted task. The next agent gets the available project instructions, recent context and recorded progress. Unreported work may need to be checked again. Google uses one active CLI login.

Each provider controls its own models, free or paid access and limits. The usage shown in Monitor comes from local CLI reports. Claude Code totals from beta.10 include cache reads and cache creation. Older receipts keep their original totals. Check the provider account for billing.

**Privacy** · The desktop engine runs locally. CLI providers may receive prompts, instructions and project files. Keep secrets out of shared context and never post unredacted logs or account files in an issue.
