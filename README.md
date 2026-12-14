<img align="right" src="downloader_page/public/orbit.jpg" width="168" alt="Orchestrator's three glass rings">

# Orchestrator for Windows

Give Claude Code, Codex and Antigravity a shared project brief. Plan a change in one conversation, follow each assignment and review what changed.

**[Download for Windows](https://tanzamul-azad.github.io/OrchestratorCLI/)** · [Release notes](https://github.com/Tanzamul-Azad/OrchestratorCLI/releases/tag/v0.9.2-beta.7) · [Report a bug](https://github.com/Tanzamul-Azad/OrchestratorCLI/issues/new)

Windows 10 or 11 · x64 · 0.9.2-beta.7 · Unsigned test build

## Try it on a project

1. Download the [installer](https://github.com/Tanzamul-Azad/OrchestratorCLI/releases/download/v0.9.2-beta.7/AI-Orchestrator-Setup-0.9.2-beta.7.exe) and [verify the SHA-256 checksum](https://tanzamul-azad.github.io/OrchestratorCLI/#verify). If Windows blocks installation, wait for a signed build.
2. Run Setup and open **AI Orchestrator Beta**. Pick one CLI. For Codex or Claude, select **Install & sign in** if needed. Setup can download a private Node.js runtime. Sign in through your browser and return to the app. If the page expires, select **Restart sign-in**. Add more under **Settings → Providers**.
3. Open a disposable copy of your project. Save its conventions and test command in **Instructions**.
4. Start in **Plan only**. Try “Find where settings are saved. Propose a fix for invalid values and list the tests you would run.”
5. Review the plan. Choose **Team workflow** when you are ready to let agents edit files and run commands. Expand the status row in chat for reported tokens, stages and retries. Use **Checks and attempts** for recorded tests and changes. Inspect the diff before merging.

## How a task moves between agents

The planner assigns work to available agents. Independent assignments can run in parallel. A dependent assignment receives a summary of earlier work. Review the output and test results in the same project.

When an eligible saved Codex or Claude login hits a limit, you can approve a switch for the interrupted task. The next agent gets the available project instructions, recent context and recorded progress. Unreported work may need to be checked again. Google uses one active CLI login.

Each provider controls its own models, free or paid access and limits. The usage shown in Monitor comes from local CLI reports. Check the provider account for billing.

**Privacy** · The desktop engine runs locally. CLI providers may receive prompts, instructions and project files. Keep secrets out of shared context and never post unredacted logs or account files in an issue.

## Windows beta development

[Tanzamul Azad](https://github.com/Tanzamul-Azad) maintains this Windows beta. This fork builds on [Md Ahbab’s original OrchestratorCLI](https://github.com/MdAhbab/OrchestratorCLI) and the work of its contributors.

This release adds project chats, task handoffs with account approval, per-profile usage tracking and Windows onboarding. See the [implementation changes](https://github.com/Tanzamul-Azad/OrchestratorCLI/compare/6c4bb3e...v0.9.2-beta.7), [test notes](docs/BETA_CHECKS.md) and [MIT license](LICENSE).

### Run from source

Use Python 3.12, Node.js 22.12 or newer, npm and Git. From the project root on Windows, run

```powershell
git clone https://github.com/Tanzamul-Azad/OrchestratorCLI.git
cd OrchestratorCLI
python run.py
```

The launcher prepares dependencies and prints the local URLs. For Windows packaging, see the [build guide](packaging/README.md). For onboarding, switching accounts and uninstalling, see the [tester guide](docs/WINDOWS_BETA.md).

Only a Windows x64 installer is distributed for this beta. Updates are manual through [GitHub Releases](https://github.com/Tanzamul-Azad/OrchestratorCLI/releases).
