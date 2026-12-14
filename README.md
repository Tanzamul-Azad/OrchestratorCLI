![Orchestrator. One project. Your team of agents.](downloader_page/public/ensemble.png)

# Orchestrator for Windows

Give your team a project brief, choose a model for each role and follow the work in one chat. Start with one connected account and add others when you need them.

**[Download for Windows](https://tanzamul-azad.github.io/Orchestrator/)** · [Release notes](https://github.com/Tanzamul-Azad/Orchestrator/releases/tag/v0.9.2-beta.13) · [Report a bug](https://github.com/Tanzamul-Azad/Orchestrator/issues/new)

Windows 10 or 11 · x64 · 0.9.2-beta.13 · Unsigned test build

Maintained by [Tanzamul Azad](https://tanzamul.dev/) · [Project credits](#credits)

## Try it on a project

1. Download the [installer](https://github.com/Tanzamul-Azad/Orchestrator/releases/download/v0.9.2-beta.13/AI-Orchestrator-Setup-0.9.2-beta.13.exe) and [verify the SHA-256 checksum](https://tanzamul-azad.github.io/Orchestrator/#verify). If Windows blocks installation, wait for a signed build.
2. Run Setup and open **AI Orchestrator Beta**. Pick one CLI. For Codex or Claude, select **Install & sign in** if needed. Setup can download a private Node.js runtime. Sign in through your browser and return to the app. If the page expires, select **Restart sign-in**. Add more under **Settings → Providers**.
3. Open a disposable copy of your project. Open **Team & instructions** in the composer. Save your conventions and test command under **Memory**.
4. Start in **Plan only**. Try “Find where settings are saved. Propose a fix for invalid values and list the tests you would run.”
5. Review the plan. Choose **Team workflow** when you are ready to let agents edit files and run commands. Expand the status row in chat for reported tokens, stages and retries. Use **Checks and attempts** for recorded tests and changes. Inspect the diff before merging.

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

Use **Memory** to record instructions and decisions that should survive a new chat. **Limits** controls the per-request token estimate, project history and opt-in isolated edits.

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

- **Auto** keeps a bounded feature and its tests with one worker. Independent file contracts can run in parallel when project settings, budget and worker capacity allow. Unclear requests go to a planner. Open **Why this route?** in chat to see the decision. [See the routing rules, sample prompts and measured results](docs/AUTO_ROUTING.md).
- **Direct assignment** · Start with @codex in Auto to stay with that provider. Start with “Read only” for a read-only run, for example “Read only orders.csv and total the paid rows”.
- **Team** keeps planning and a separate final check for delegated tasks. With a single connected provider the same provider can perform several stages. Explicit independent review needs a different available worker.
- **Routing** respects capacity and independent-review constraints. Unassigned non-critical roles can use recent local results from that project after at least three attempts and a completion rate of at least 75%. Jobs are grouped by role, effort and whether they are read-only. Equal success rates favor the lower median reported token count when there are at least three measurements from successful jobs. This is a routing heuristic. A completed task can still contain defects.
- **Small files** · In Team & instructions → Limits, enable “Include small files to save a read” only for projects safe to share. Eligible single-file Auto edits and direct read requests include the full named UTF-8 file up to 4 KiB. The app reads it before the CLI checks file access. Keep this off for private projects or those with CLI-specific access restrictions. The default is off. This single-file option does not affect Team plans.
- **Reuse new files in testing and review** is a separate option in Limits. It requires parallel copies. For trusted projects only, it can send up to 16 KiB of explicitly named new code directly to testers and the final reviewer, including fallback providers, before CLI file access checks. It checks the published file hash and blocks a stale verification result. Both options are off by default.
- **Budget** starts at 200,000 reported tokens per request. Set zero to disable the soft limit. Cached input counts. An active call may exceed the estimate. Missing usage is reserved at the estimated amount. Pending jobs can pause for high usage, repeated failures or an estimate above the budget. Stop cancels pending assignments only.
- **Parallel edits** are optional. Independent workers can each create or update one source file in an existing folder in separate temporary directories, with declared inputs and project guidance. A successful report allows a checked replacement or a new file without overwriting a concurrent creation. Changes outside the declared target are not copied back. Keep this off when workers need the entire repository. Staging is not a security sandbox.

See the [interactive example](https://tanzamul-azad.github.io/Orchestrator/#how) and [measured comparison with Direct Codex](docs/BETA_CHECKS.md). The test showed lower total usage in one pair but higher uncached usage and longer elapsed time. It does not establish a general saving.

[Play Signal Snake offline](examples/signal-snake) or read the [Team mode benchmark](docs/SIGNAL_SNAKE_BENCHMARK.md). It covers two parallel writers, a provider limit, the testing handoff, and a defect caught during review.

## How a task moves between agents

The planner assigns work to available agents. Independent assignments can run in parallel. A dependent assignment receives a summary of earlier work. Review the output and test results in the same project.

When an eligible saved Codex or Claude login hits a limit, you can approve a switch for the interrupted task. The next agent gets the available project instructions, recent context and recorded progress. Unreported work may need to be checked again. Google uses one active CLI login.

Each provider controls its own models, free or paid access and limits. The usage shown in Monitor comes from local CLI reports. Claude Code totals from beta.10 include cache reads and cache creation. Older receipts keep their original totals. Check the provider account for billing.

**Privacy** · The desktop engine runs locally. CLI providers may receive prompts, instructions and project files. Keep secrets out of shared context and never post unredacted logs or account files in an issue.

## Windows beta development

Windows beta by [Tanzamul Azad](https://tanzamul.dev/). Visit the portfolio for contact details or [open an issue](https://github.com/Tanzamul-Azad/Orchestrator/issues/new) for product feedback.

This release adds project chats, task handoffs with account approval, per-profile usage tracking and Windows onboarding. See the [implementation changes](https://github.com/Tanzamul-Azad/OrchestratorCLI/compare/6c4bb3e...v0.9.2-beta.13), [test notes](docs/BETA_CHECKS.md) and [MIT license](LICENSE).

### Run from source

Use Python 3.12, Node.js 22.12 or newer, npm and Git. From the project root on Windows, run

```powershell
git clone https://github.com/Tanzamul-Azad/Orchestrator.git
cd Orchestrator
python run.py
```

The launcher prepares dependencies and prints the local URLs. For Windows packaging, see the [build guide](packaging/README.md). For onboarding, switching accounts and uninstalling, see the [tester guide](docs/WINDOWS_BETA.md).

Only a Windows x64 installer is distributed for this beta. Updates are manual through [GitHub Releases](https://github.com/Tanzamul-Azad/Orchestrator/releases).

## Credits

Windows product development and release · [Tanzamul Azad](https://tanzamul.dev/)

This standalone Windows edition is maintained by [@Tanzamul-Azad](https://github.com/Tanzamul-Azad). Its history starts with a snapshot of the [Windows beta.13 source](https://github.com/Tanzamul-Azad/OrchestratorCLI/tree/ff35071579262df6a2787767d2c8a4cf2ca2d9cf). The [earlier commits](https://github.com/Tanzamul-Azad/OrchestratorCLI/commits/ff35071579262df6a2787767d2c8a4cf2ca2d9cf/) document the original work and subsequent changes.

Thanks to [Md Ahbab](https://github.com/MdAhbab), [BariAkib005](https://github.com/BariAkib005) and the [original OrchestratorCLI contributors](https://github.com/MdAhbab/OrchestratorCLI/graphs/contributors). The original [MIT license](LICENSE) and copyright notice are preserved.
