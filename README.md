![Orchestrator for Windows](downloader_page/public/ensemble.png)

# Orchestrator for Windows

Use Codex, Claude Code and Antigravity in one project chat. Start with one account. Add more when you want to split the work or ask another agent to review it.

**[Download for Windows](https://getorchestrator.tech/)** · [Release notes](https://github.com/Tanzamul-Azad/OrchestratorCLI/releases/tag/v0.9.2-beta.14) · [Report an issue](https://github.com/Tanzamul-Azad/OrchestratorCLI/issues/new)

Windows 10 or 11 · x64 · 0.9.2-beta.14 · Unsigned beta

Windows edition developed and maintained by [Tanzamul Azad](https://tanzamul.dev/) · [Project contributors](https://github.com/Tanzamul-Azad/OrchestratorCLI/graphs/contributors)

## Get started

1. **Install the app.** [Download the installer](https://github.com/Tanzamul-Azad/OrchestratorCLI/releases/download/v0.9.2-beta.14/AI-Orchestrator-Setup-0.9.2-beta.14.exe) and [verify the file](https://getorchestrator.tech/#verify). If Windows blocks setup, wait for a signed release.
2. **Open a project.** Launch AI Orchestrator Beta and choose a test folder or a copy of your project.
3. **Connect an account.** Pick Codex or Claude Code and follow the sign-in steps. For Google, install Antigravity first. You can always return to **Settings → Providers**.
4. **Try a first task.** Choose **Plan only** and paste this in chat.

> Draft a checklist for reviewing my portfolio before launch. Include accessibility and mobile layout.

In the upcoming build, open **What's inside** at the top or press **F1**. Choose **Ask project** to explore files in read-only mode. Example prompts open as drafts. **Plan only** works from chat and attachments.

## Choose how to work

| Choose | When you want to |
| --- | --- |
| **Plan only** | See a proposal before editing files. |
| **Auto** | Let Orchestrator decide whether one agent or a team should handle the task. Expand **Why this route?** to see its decision. |
| **Team** | Plan assignments, pass results between agents and review the combined work. |
| **@codex**, **@claude** or **@gemini** | Choose a provider yourself in Auto. |

Save project instructions under **Team & instructions → Memory**. Check progress and reported usage in **Monitor**. Review file changes and test results before keeping them.

**Privacy and usage** · Connected providers may receive project files and prompts. Keep secrets out of the chat. Each provider controls account access and limits. The token budget is an estimate. A running task can exceed it.

## Learn more

[Agent setup and handoffs](docs/TEAM_GUIDE.md) · [Routing examples](docs/AUTO_ROUTING.md) · [Windows testing](docs/BETA_CHECKS.md) · [Changelog](CHANGELOG.md)

## Run from source

With Git, Python 3.12 and Node.js 22.12 or newer installed, run

~~~sh
git clone https://github.com/Tanzamul-Azad/OrchestratorCLI.git
cd OrchestratorCLI
python run.py
~~~

Open the frontend URL printed by the launcher. See the [developer guide](docs/QUICK_START.md) or [Windows build guide](packaging/README.md).

## Credits

[Tanzamul Azad](https://tanzamul.dev/) ([GitHub](https://github.com/Tanzamul-Azad)) maintains the Windows edition and leads work on agent routing, account switching, project chat and release packaging.

Thanks to [Md Ahbab](https://github.com/MdAhbab), [BariAkib005](https://github.com/BariAkib005) and the [original contributors](https://github.com/MdAhbab/OrchestratorCLI/graphs/contributors). The [project history](https://github.com/Tanzamul-Azad/OrchestratorCLI/commits/main/) includes the original collaboration and the Windows edition. The original [MIT license](LICENSE) and copyright notice are preserved.
