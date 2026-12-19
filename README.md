![Orchestrator for Windows](downloader_page/public/ensemble.png)

# Orchestrator for Windows

One chat for Claude Code, Codex and Antigravity. Ask questions about your project, plan work, and let one or several AI helpers make the changes. Then review the result before you keep it.

**[Download for Windows](https://getorchestrator.tech/)** · [What's new](https://github.com/Tanzamul-Azad/OrchestratorCLI/releases/tag/v1.0.0-rc.4) · [Report a problem](https://github.com/Tanzamul-Azad/OrchestratorCLI/issues/new)

`1.0.0-rc.4` · Windows 10 or 11, 64-bit · Release candidate

## What you need

- A Windows 10 or 11 PC (x64).
- At least one AI account:
  - **ChatGPT**, for Codex
  - **Claude** (Pro or Max), for Claude Code
  - **Google**, for Antigravity (install the Antigravity CLI first)

Orchestrator uses your own signed-in accounts. It needs no API keys and adds no fee of its own.

## Install and start (2 minutes)

1. **Download and run Setup.** [Get the installer](https://github.com/Tanzamul-Azad/OrchestratorCLI/releases/download/v1.0.0-rc.4/AI-Orchestrator-Setup-1.0.0-rc.4.exe) and [check its fingerprint](https://getorchestrator.tech/#verify). This beta is not code-signed yet, so Windows SmartScreen may say *Windows protected your PC*. If the fingerprint matches, select **More info**, then **Run anyway**. If it does not match, delete the file and download it again.
2. **Connect an account.** Choose ChatGPT, Claude or Google and finish the sign-in in the window that opens. You can add more accounts later in **Settings → Providers**.
3. **Choose a project folder.** For your first try, use a test folder or a copy of a project.
4. **Click Open Workspace.**

## Your first task

At the bottom of the chat, set the mode to **Plan only** and paste:

> Plan a keyboard-accessible search feature. Include the empty state, error handling and tests.

You get a plan and no files are changed. Switch to **Auto** when you want the work done.

Press **F1** at any time to open the in-app guide.

## The four modes

| Mode | What it does | Changes files? |
| --- | --- | --- |
| **Ask project** | Answers questions about your files, for example "Where is login handled?" | No |
| **Plan only** | Writes a step-by-step plan for you to read first | No |
| **Auto** | Picks one helper for small jobs, or a team for bigger ones. Open **Why this route?** to see the reason. | Yes |
| **Team workflow** | A planner splits the work, helpers build it and a reviewer checks the result. Uses the most tokens. | Yes |

To choose the AI yourself, start your message with `@claude`, `@codex` or `@gemini` (Antigravity).

## Words you will see

- **Helper** or **agent**: one AI account doing one assignment.
- **Role**: a helper's job, such as planner, builder, tester or reviewer. Set preferences in **Team & instructions → Roles**.
- **Memory**: notes and rules that every helper reads in every new chat. Find it in **Team & instructions → Memory**.
- **Token budget**: an estimate of how much AI usage one request may spend. The app pauses and asks before going over it.
- **Monitor**: progress, checks and usage for each task.

## Stay in control

- Look at the **Changes** panel and the test results before you keep any edit.
- **Stop** cancels work that has not started yet.
- Each AI provider sets its own limits. When one account runs out, the app can ask before switching to another account.

## Privacy

Orchestrator runs on your PC. The AI providers you connect receive your prompts and the project files that their helpers read. Keep passwords, keys and personal data out of the chat. Never post logs or account files in a public issue.

## Help

- **F1** opens the in-app guide.
- [Team guide](docs/TEAM_GUIDE.md): roles, memory, budgets and handoffs.
- [How Auto chooses](docs/AUTO_ROUTING.md): routing rules and measured results.
- [Changelog](CHANGELOG.md).
- Something broken? [Open an issue](https://github.com/Tanzamul-Azad/OrchestratorCLI/issues/new). Say what you clicked, what you expected and what happened.

## For developers

You need Git, Python 3.12 and Node.js 22.12 or newer.

~~~sh
git clone https://github.com/Tanzamul-Azad/OrchestratorCLI.git
cd OrchestratorCLI
python run.py
~~~

Open the URL the launcher prints. More detail:

- [Developer guide](docs/QUICK_START.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Orchestration plan](docs/ORCHESTRATION_PLAN.md)
- [Windows build](packaging/README.md)

### Local verification

Use the Python environment that has the backend requirements installed. Run these commands from the repository root after installing the frontend and desktop dependencies.

~~~sh
python -m pip install "pytest>=9,<10"
python -m pytest backend/tests
npm test
npm run desktop:build
~~~

Pytest runs the function-based tests as well as the unittest classes. The JavaScript tests run the frontend and desktop suites. The desktop build compiles the Electron main process and the production UI. See [Windows end-to-end tests](docs/BETA_CHECKS.md#test-an-unpacked-windows-build) for the packaged renderer, profile upgrade, update download and terminal recovery checks.

## Credits

Built by [Tanzamul Azad](https://github.com/Tanzamul-Azad), [Md Ahbab](https://github.com/MdAhbab), [BariAkib005](https://github.com/BariAkib005) and [contributors](https://github.com/Tanzamul-Azad/OrchestratorCLI/graphs/contributors).

[Original project](https://github.com/MdAhbab/OrchestratorCLI) · [MIT license](LICENSE)
