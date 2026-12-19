# Changelog

All notable changes to AI CLI Orchestrator are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.0.0/).

---

## 1.0.0-rc.4 · 19 December 2026

Windows x64 pre-release for manual testing. Download the unsigned installer from [GitHub Releases](https://github.com/Tanzamul-Azad/OrchestratorCLI/releases/tag/v1.0.0-rc.4). This candidate is excluded from automatic updates.

- Review an interrupted task before resuming on another account. The worker receives the earlier checkpoint and chat history.
- See how much text was read from a PDF or DOCX attachment, including when extraction stopped early.
- Keep unsaved edits when another program changes the file. Git and file changes check which project is open.
- Reconnect to terminal output after a disconnect and see a warning if the output exceeded the buffer.
- Navigate onboarding, settings and the workspace with a keyboard. Improve text contrast and screen-reader labels.

## 1.0.0-rc.3 · 19 December 2026

- **Orchestrator updates itself.** It looks for a newer GitHub release when it starts and every four hours, downloads it in the background, checks its SHA-512 and shows a bar with Restart to update; closing the app installs it too. Release candidates now get updates (before, only final builds looked for them), and an rc build moves on to the final release. Settings > About shows the download progress and a Restart to update button. Builds before 1.0.0-rc.3 still need one manual download.
- **Panes you can resize and hide.** Drag the edge of the sidebar or the line between chat and the workspace pane; double-click it to reset. Ctrl+B collapses the sidebar and Ctrl+J hides the workspace pane (also a button in the top bar). Sizes are remembered. Chat and the workspace sit as bordered cards on a darker background, so the areas are easy to tell apart, and the terminals pane has one header row instead of three. On narrow windows chat gets three fifths of the height.

## 1.0.0-rc.2 · 19 December 2026

- **A lead agent runs every Auto request in a project.** Auto no longer sorts messages with keyword rules and a planner that could not see the files. The message goes straight to one agent working in the project folder, as in Claude Code or Codex: it reads, edits, runs commands and checks, and keeps its own session for the chat, so it remembers the conversation. Ask, Plan and Team workflow work as before.
- Who leads: the project's **Lead agent** setting in Team & instructions, or a model picked in the chat. Otherwise the strongest signed-in agent with quota leads: Claude Code, then Codex, then Antigravity. If the lead is signed out or reaches its limit, the next one takes over and the chat says so. A model picked in the chat never switches silently. With no agent signed in, an API key answers general questions and the chat explains how to sign in (Antigravity works with a free Google account).
- The lead has Orchestrator's team tools: start a dev server or watcher in the project's terminal panel, where it keeps running after the reply; read the panels; answer a menu or question a program there waits on; and hand a part of the work to Claude Code, Codex or Antigravity and get its report. Codex as lead may use the network, so installs work, and skips ChatGPT apps, which added about 85k tokens to every call.
- Questions about the terminal include the recent output of the project's open panels, with secrets masked.
- A worker asked to install, build or serve may run commands even when the plan marked it read-only; it still does not edit source files.
- An English message gets an English answer, even after earlier messages in Bengali.
- Workers and terminals no longer inherit the app's own PORT, so a dev server does not try to take the app's port.
- Codex remembers for a week which model works on your plan, so it no longer spends about six seconds retrying the default model after every restart.
- **The lead runs teammates in parallel.** One delegate call can hand several tasks to Claude Code, Codex and Antigravity at once. Reviews and research always run together; editing tasks run together only when each names its files and no file is shared. The lead knows what each teammate is good at and how much quota it has left, and uses Orchestrator's team instead of Codex's own sub-agents, which share Codex's quota.
- **Fewer tokens per request.** The lead waits once for its teammates instead of checking every ten seconds, and each check re-sent the whole conversation. A two-part audit of a portfolio dropped from 1,695,336 to 123,921 lead tokens with the same findings. The lead and its teammates compact their context at 160k tokens and cap long command output.
- One lead turn at a time per project: a second message waits for the first, then continues in the same session. Two leads in one folder gave contradicting answers.
- Review & Synthesize summarizes the recorded runs without starting an agent in the project.

## 1.0.0-rc.1 · 18 December 2026

- First release candidate for 1.0. A cleaner interface in the app and on the download page: no gradients, glow, glass blur or sparkle icons; one accent colour, shared colour tokens, one type scale, and a visible focus ring. Settings switches and setup fields have names for screen readers, and file actions in Changes work from the keyboard. New chats suggest four first tasks.

- Antigravity workers show a live checklist too. Antigravity ends its run on a message without an action, so it cannot write a plan line. Its steps come from its own tool events while it works (read the files, edit each file, run checks), and its final report lists the steps it finished. A step it reports as not finished stays unticked, in amber.
- Runs saved before beta.17 no longer read "Parallel copy" when they used a git worktree. The mode is read from the run's recorded activity, and a run that cannot be told apart reads "Isolated".
- Team runs spend fewer tokens. Claude Code edit workers get only the file and shell tools, unless the task needs the web, images, notebooks, MCP or plugins. Each Claude turn re-sends every tool definition, and the two Claude tasks used 72% of the 605,581 tokens of the two-feature team run. A worker report with a note before or after it is now accepted, instead of the whole task being retried by another worker. In one earlier run such a retry cost 255,595 tokens.
- A stopped parallel task no longer loses its work. Before its worktree is removed, its changes are saved as a patch outside your project, and the task's report says where, so you can review it or apply it yourself.

## 0.9.2-beta.17 · 18 December 2026

- Checklist steps written as task-list boxes ("1. [ ] Read the storage API") no longer show the box as text, and a step written as checked counts as done.
- A task running in its own git worktree is labelled "Own worktree" instead of "Parallel copy".

## 0.9.2-beta.16 · 17 December 2026

- Parallel edits are now automatic in git projects: independent edits run at the same time in their own worktrees. Folders without git run one edit at a time unless you allow single-file copies. On the two-feature task the team finished in 151 s instead of 210 s, with 43 passing tests instead of 21.
- A test task waits only for the work it tests, and a planned task that only runs the test suite is dropped, because Orchestrator runs the tests before the final check. Such a read-only task failed under Codex's read-only sandbox and skipped the final check.
- A plan whose independent review covers work by every connected worker now gives the review to whoever built the least of it, instead of failing the whole request.
- Checklist lines next to a worker's final report no longer make the report unreadable.
- A live checklist in chat, like Claude Code and Codex show. Each task in the plan shows a tick, a spinner or an empty circle, and Claude and Codex workers show their own steps, ticked as they finish them, with their actions underneath. Headless Claude Code and Codex have no to-do tool, so workers write the steps as plain lines that Orchestrator reads and hides from the answer. Antigravity ends its run on a message without an action, so it shows its actions only.
- Parallel worktrees link the project's `node_modules`, `.venv` and `venv`, so tests and builds run there. Removing a worktree unlinks them first and never deletes through a link.
- The default token budget per request is 500,000, enough for about five planned tasks. Projects that saved a budget keep it.
- Quality levels in Team & instructions: Fast, Balanced (default) and Best. Best gives each CLI its own model and effort, as when you use it directly. On the same two-feature task, `@claude` on Best wrote 32 passing tests, as many as Claude Code used directly, with 230k tokens instead of 381k. Balanced wrote 26, up from 21, with 184k instead of 276k.
- Edit workers no longer get low effort on small tasks unless the project is set to Fast. Small read-only lookups stay quick.
- Workers are told to test boundaries, empty and invalid input and data safety, and to fail on bad input with a clear message instead of a traceback.
- Choose the model for quick answers and for project questions per project. A model picked in the chat still wins.
- Model lists leave out models your Codex plan has refused.
- Claude Code workers no longer load your global MCP servers and plugins, about 10,000 tokens on every step. Turn on "Workers may use MCP servers" in Team & instructions if a project needs them.
- Parallel copies use git worktrees in git projects. Each parallel edit task works in its own worktree outside your project, starting from your current files, uncommitted changes included. A task can now own up to 10 files instead of one.
- Only changes to a task's own files are merged back, three ways, so your edits made meanwhile are kept. If you changed the same lines, nothing is applied and the task stops and says why. Changes to other files are discarded and listed in the task's report.
- Orchestrator never commits, creates branches, touches your stash or writes your git index. Worktrees are removed after every run, including failed and cancelled ones, and on the next start after a crash. Folders without git keep using single-file copies.
- Before the final check of a team run, Orchestrator runs your project's tests once itself (pytest, or `npm test` when the project defines it) and gives the result to the reviewer. Before, the read-only reviewer could not run the suite, so a correct run could end as "blocked". It is skipped when you ask for no commands.
- Faster team runs with Parallel copies on: test tasks for files that an earlier task creates can now run side by side too. In a two-feature test, the run took 127 s instead of 210 s.
- Quick answers stay on the fastest model. Response times are now tracked per kind of call, so a slow planning call no longer sends the next quick question to a slower provider.
- Workers delete temporary folders they create, such as pytest output folders, before they finish.
- Claude and Antigravity workers can now run your tests and commands while they edit. Before, Antigravity stopped with no answer as soon as it tried to run a command, and Claude edited files but could not check them. `git push` stays blocked for every worker.
- When a worker stops without an answer, another worker takes over from the current files instead of the task failing. If the replacement also stops, the task pauses and asks before spending more.
- If your ChatGPT plan refuses Codex's default model, Orchestrator tries the next model Codex lists and remembers the one that works.
- The token budget counts cached input at a tenth, as providers bill it. One small Claude edit re-reads about 25,000 cached tokens per turn, which used to trip the budget on its own.
- Plans no longer run the final review twice when you ask for a review: the automatic final check covers it.
- Fixed stale answers in Ask project. A resumed session could cite line numbers from before a file changed. It is now told which files changed since its last answer and re-reads them.
- Banglish questions get Banglish answers. Before, a quick answer to "decorator ki? short e bolo" could come back in Hindi.
- Banglish and Bangla edits that name a file ("budget.py te summary command add koro") start work directly, and Banglish general questions ("dataclass ki? short e bolo") get a quick answer.
- Clearer, calmer interface: text meets WCAG AA contrast in both themes, every control shows a focus ring when you use the keyboard, and animation stops when Windows asks for reduced motion.
- The download page and README explain what to do when SmartScreen stops the unsigned installer.
- Takeover map. Choose who takes over when Claude, Codex or Antigravity reaches its limit (Team & instructions → Limits). If catching the next agent up would cost more than your threshold, the task pauses and asks: hand off, wait for the reset, or stop.
- Every agent on a request now starts from the same shared context: project instructions, the request, the team plan and the conversation, with each reply labelled by its model.
- More accurate routing. How-to questions ("how do I run this?", "eta kivabe run korbo?") go to Ask project instead of starting work, and general yes/no questions get a quick answer. Files cited in answers open in the app instead of showing absolute paths.
- Faster answers. Claude, Codex and Antigravity each kept working for 1–4 s after the answer was ready. Orchestrator now returns as soon as the answer is final. In tests, a project question took 3.3 s instead of 5.3 s, and a general question 2.4 s instead of 3.7 s.
- Sign-in checks no longer hold up a message. A recent check is reused while a fresh one runs in the background, and all three checks run when the app starts.
- Fixed: Ask project and other read-only runs with Antigravity could edit files. Antigravity ignored plan mode when slash commands were turned off. Read-only runs now keep plan mode effective. In a live check, read-only runs with Claude, Codex and Antigravity were each asked to edit a file, and all three left it unchanged.
- When a chat changes model, earlier replies are labelled with the model that wrote them, so the new model can tell who said what.
- When a chat goes back to a model, it now sees what other models said in the meantime. Previously, a resumed Ask project or worker session received only the new request. Now it also gets up to 8 recent messages it missed, and nothing extra when it missed nothing.
- Simpler README: what you need, a 4-step setup in the same order as the app, the four modes in plain words, and a short glossary.
- Added the [orchestration plan](docs/ORCHESTRATION_PLAN.md): request lanes, model tiers per role, playbooks for handoffs, shared memory, and speed and token targets with measured baselines.
- Removed unused code and files: the old landing-page components, unused UI kits, the retired download-server scripts, dead backend modules (`aggregator.py`, `handoff.py`), stale packaging templates and archived audit notes.

## 0.9.2-beta.15 · 15 December 2026

- Choose which signed-in accounts to use. The setup screen masks email addresses and shows the active project before launch.
- Review a typed folder path with one click or Enter. An invalid folder keeps you on the same step.
- Use Ask project to read files without editing, open the guide with F1 and track tasks alongside the conversation.
- The Windows package includes the default agent configuration. Release, support and update links point to OrchestratorCLI.

## 0.9.2-beta.14 · 14 December 2026

- The installed Windows app now opens the standalone Orchestrator repository for releases, credits and changes. Settings also links to the download site and issue form.
- Build checks and the clean Windows install test verify the packaged links and updater destination.
- The README now starts with a first task and a short guide to choosing a mode. Detailed routing and handoff instructions live in the [team guide](docs/TEAM_GUIDE.md).

## 0.9.2-beta.13 · 14 December 2026

- Auto keeps bounded work and its tests together. Independent file assignments can run in parallel with a final check when capacity, isolation and budget allow.
- Chat shows the chosen route and why. Saved planner preferences no longer force an extra planning call for supported requests.
- See [Auto routing and measured results](docs/AUTO_ROUTING.md) for two paired trials, a missed edge case and the follow-up run.

## 0.9.2-beta.12 · 14 December 2026

- Reuse measured outputs and Node test results during review. Trusted projects can optionally include new source files from isolated workers.
- Create new files in parallel copies on Windows. Avoid overwriting files created while a worker runs.
- Route unassigned work to available agents, keep prerequisites separate from unrelated chat replies and preserve the end of long reports.
- Count rejected plans once. Keep the breakdown for reported stages when another provider omits usage.

## 0.9.2-beta.11 · 14 December 2026

- Routed simple single-file questions in Auto to one read-only worker.
- Added an optional project setting for including the requested small file to avoid an extra CLI read. A changed read-only input blocks completion.
- Reduced repeated task context. Project history now compares jobs by role, size and access mode. Matching success rates favor lower median token usage.
- Kept explicit assignments, budget approval, Team planning and review.

## 0.9.2-beta.10 · 14 December 2026

- Kept direct mentions on the selected provider and recognized explicit read-only tasks.
- Included Claude Code cache reads and writes in new receipts and budgets. Hid misleading usage splits when a CLI returned inconsistent counts.
- Accepted a single final JSON report after a short calculation while rejecting conflicting outcomes.
- Added a separate Windows build that requires a selected certificate and verifies both signatures. The downloadable beta remains unsigned.

## 0.9.2-beta.9 · 14 December 2026

- Linked the desktop About screen to the creator portfolio and moved attribution to Credits.
- Extended the clean Windows check to reload project roles, effort, budget and memory after restarting.

## 0.9.2-beta.8 · 14 December 2026

- Added project role templates, saved decisions and optional routing from recent project outcomes.
- Added soft budget checkpoints, retry protection and a shorter Auto path for scoped edits.
- Added optional parallel single-file staging with conflict checks.
- Added a guided website example, portfolio link and direct Codex comparison.

## 0.9.2-beta.7 · 14 December 2026

- Added a task progress row with stage totals, cache breakdown, test receipts, attempts and worker duration.
- Reduced the planning prompt for explicit single-worker assignments and limited the Codex tool catalogue for explicit offline tasks. Kept the final review.
- Combined helper installation and browser sign-in for ChatGPT and Claude.
- Added per-launch desktop session validation for API requests and terminal connections.

## 0.9.2-beta.6 · 14 December 2026

- Added **Restart sign-in** to onboarding. Installation errors stay visible while you troubleshoot.
- Added a checksum-verified, per-user Node.js runtime for Windows x64 CLI setup when Node or npm is missing.
- Check that an installed CLI can launch before reporting success.
- Test the Windows sandbox before sending a Codex worker prompt. Inaccessible projects now show a folder-specific error.
- Added a manual Windows installer test for setup, empty accounts, session persistence, CLI installation, restart and uninstall.

## 0.9.2-beta.5 · 14 December 2026

- Added project chats, reusable instructions, plan-only mode and task progress.
- Added an approval step before continuing a task on another saved account.
- Added first-run CLI setup and local usage reporting by account.
- Bundled the backend runtime and license in the Windows x64 installer.
- Published the Windows beta guide and manual update links for this fork.

This unsigned beta is for testing on a project copy. [Installation guide](https://tanzamul-azad.github.io/OrchestratorCLI/)

## Earlier development

### Performance
- **Dependency prune** — removed 145 unused npm packages and 45 dead shadcn/ui components; the frontend now depends only on what it imports.
- **Code-splitting** — Settings, Onboarding, Processes, and the fullscreen terminal load on demand; xterm, React, and motion ship as separately cacheable vendor chunks. Initial JS payload drops from ~1.04 MB to ~450 kB.
- **Visibility-aware polling** — every dashboard poller pauses while the window is hidden; git status and the session list are fetched once and shared across TopBar/Sidebar/SessionHistory instead of per-panel.
- **Chat streaming** — only the streaming bubble re-renders per token (memoized messages, stable handlers); auto-scroll jumps instantly during streams and no longer hijacks the scrollback while reading history.
- **PTY reader backoff** — idle terminal reader threads back off to 250 ms polls instead of waking 50×/s, and snap back on input/output.

### Fixed
- `POST /agents/a2a/send` crashed with a `NameError` (missing `A2AEnvelope` import).
- A plan division naming an unknown agent no longer 500s the whole dispatch — the division is skipped and annotated, valid ones still delegate.
- Division status updates never applied because the updater regex didn't match the `divisions.md` format the writer emits.
- Quota bars now parse the backend's list response and 0–1 fractions correctly, including the pre-empt tier.
- Terminal WebSockets reconnected in a loop after every token refresh (single-use token URL was an effect dependency); the fullscreen terminal also doubled keystrokes after reconnect (leaked xterm `onData` handler).
- Assigned-task commands are quoted for the actual shell — PowerShell vs zsh/bash — so apostrophes survive on macOS/Linux and the fallback echo works everywhere.
- Killing a terminal now terminates the whole process tree (`taskkill /T` on Windows, process group on POSIX); sessions no client ever attached to tear down after the idle window; concurrent terminals are capped by `max_concurrent_processes` (HTTP 429 when full).
- Hardened `/workspace/git/run` against argument-level escapes (`--upload-pack`, `--receive-pack`, `--output`, `git config` writes).
- Storage-summary and clear-cache endpoints no longer block the event loop on large directory walks.
- Desktop: WebSocket proxy errors no longer crash the main process; quit waits for the backend to stop (no orphaned uvicorn); reopening from the macOS Dock no longer boots a second backend; external links are restricted to http/https/mailto and in-window navigation is locked to the app origin; the auto-updater targets the renamed `MdAhbab/OrchestratorCLI` repository directly.

### Changed
- Analytics strip shows only real route/latency data (fabricated sparklines removed); the orchestrator graph no longer invents dispatch log lines; voice dictation no longer types a canned demo transcript when speech recognition is unavailable.
- The Settings font-size preference now actually scales the UI; dropdowns are keyboard-accessible (arrows/Home/End/Escape, ARIA listbox); each main view is isolated behind its own error boundary so one crash can't drop chat state.
- Remaining legacy branding renamed: desktop bridge is `window.orchestratorDesktop`, dev/env vars are `ORCHESTRATOR_DEV`, `ORCHESTRATOR_VITE_URL`, `ORCHESTRATOR_USER_DATA`, and docs/links point at `MdAhbab/OrchestratorCLI`.

---

## [0.9.1] — 2026-06-06

### Added
- **Benchmark-informed routing** — the orchestrator now routes tasks using real per-CLI benchmark data (SWE-bench / Terminal-Bench / specialties) from `backend/services/orchestrator/cli_benchmarks.json`. The system prompt carries a capability table, the offline split orders by capability, and quota hand-offs pick the strongest eligible CLI (frontend→Gemini, backend→Codex, architecture/hard-bugs→Claude).
- **Quota-aware pre-emptive CLI hand-off** — worker-CLI usage is parsed from terminal output (`cli_usage.py`); when a CLI passes the pre-empt threshold (90%) the orchestrator reroutes the task **before** exhaustion and queues it on an alternate CLI (`task_queue` table + `orchestrator/handoff.py`).
- **CLI tool layer** — uniform MCP tools (`cli.run_task / set_model / set_mode / get_usage / login / stop`) let the central AI drive each CLI via a per-CLI verb map (`cli_commands.json`), with shell-quoting and a destructive-command deny-list.
- **Self-contained, ad-hoc-signed macOS arm64 DMG** — bundles a relocatable Python with all backend deps and the SQL migrations, so it runs with **no system Python and no first-launch network**. A free `codesign -s -` hook (`desktop/scripts/afterPack.js`) avoids the "app is damaged" block — no paid Developer ID required.
- **Desktop bridge** `window.ibbobDesktop` exposed (fixes desktop detection); per-CLI quota bars (`QuotaBar`) in Processes.
- **`central_ai.json`** — orchestrator multi-provider keys + fallback order (seeder wiring tracked for a later release).

### Changed
- **Workspace setup** is now robust in both desktop and browser (text-input + Validate fallback, keep-prior-value on cancel, active-workspace indicator).
- **Downloader / `orchestrator.ahbab.dev`** — direct download links; **all GitHub links removed**; unsigned-build notice reworded for macOS + Windows; the live `/demo` route is preserved; deploy guide added for the custom domain (`public/CNAME`).
- **Version bumped to 0.9.1** across backend, frontend, desktop, packaging, and downloader.

### Fixed
- **GitHub Copilot CLI definition** — corrected the npm package to `@github/copilot` and the binary to `copilot` (was the outdated `@github/copilot-cli` / `github-copilot-cli`), so install/verify/run actually work.
- **Cline CLI** — corrected the npm package to `cline` (was `@cline/cli`).
- **Worker-CLI usage parsing** — recognizes real phrasings ("95% of your daily limit", "429", "resets at HH:MM") so pre-emption fires.
- **Packaged migrations** — `migrations/` is now bundled so `init_db.apply_sql_migrations()` finds and applies them in the installed app.

### Removed
- `AI CLI Research and Benchmarking.md` — research source distilled into `cli_benchmarks.json`.
- `ORCHESTRATOR_V0.9.md` — internal audit/plan, no longer needed (work shipped).

---

## [0.8.1] — 2026-06-05

### Added
- **Quota Tracking & Quota-Aware Rerouting** (`A-CRIT-01`) — Automatically updates user provider usage and gates LLM provider selections if exhausted. Reroutes agent division assignments dynamically to non-exhausted agents, adds annotations to division metadata, and broadcasts the event via WebSocket.
- **Backend Port Auto-Detection** (`C-MED-02`) — Automatically scans for a free port on localhost starting from 8000 to prevent launch failures due to busy ports.
- **winpty Import Failure Diagnostics** (`C-MED-04`) — Windows PTY startup errors now capture and present detailed traceback exception details if `pywinpty` is missing or fails to import.
- **VoiceButton Error Toast Notifications** (`B-MED-03`) — Web Speech API error codes (e.g. microphone access blocked or no speech detected) are now captured and displayed as Sonner toast alerts.
- **Workspace Context File-Upload Failure Feedback** (`B-HIGH-03`) — Displays clear error toast notifications to the user if drag-and-drop workspace file uploads fail.
- **Degraded Heuristic Plan Badge** (`A-HIGH-03`) — Displays warning banner details in the Chat message bubble when the LLM planner response fails to parse or is forced to fallback.
- **Global Backend Offline Banner** (`B-MED-01`) — Displays a clear status indicator in the top header if the desktop frontend fails to communicate with the local FastAPI server.

### Fixed
- **Health-Aware Routing** (`A-MED-01`) — Router now tracks and caches provider health status (`HEALTHY` on success, `UNAVAILABLE` on failures), sorting unavailable providers to the bottom of the candidate list for all routing strategies.
- **Robust SSE/WS Error Handling** (`A-HIGH-02` / `B-HIGH-01`) — Surfaces token generation and model routing errors directly as client toasts and recovers connection states.
- **API Error Handling Envelopes** (`A-LOW-01`) — Normalized parsing of error envelopes (e.g. nested error message structures) in the frontend.
- **Configurable Context Window Limit** (`A-MED-06`) — Exposed context window history loading via `context_window_limit` settings parameter instead of hardcoded 20/30 limits.
- **Drift/Fallback App Version Alignment** (`C-LOW-01`) — Aligned the fallback app version in preload script to match `0.8.1`.
- **Improved Provider Log Tracebacks** (`A-LOW-02`) — Preserves traceback contexts on provider attempt and WebSockets execution failures.

---

## [0.8.0] — 2026-06-02

### Added
- **Auto-update system** — the app checks GitHub Releases on startup and shows a banner when a new version is available. Updates are downloaded and applied on restart.
- **venv auto-installer** — on first launch the Electron shell automatically creates `backend/venv` and installs `backend/requirements.txt` using the system Python (3.8+). No manual pip steps required.
- **Real OS terminal shell labels** — terminal cards now display the actual shell name (`PowerShell`, `bash`, `zsh`) instead of a hardcoded string.
- **Full git integration** — `push`, `commit`, `checkout`, `merge`, `rebase`, and `reset` are now available from the Git panel in single-user desktop mode (all still require `confirm: true`).
- `CHANGELOG.md` — this file.

### Changed
- **Build system** — dropped PyInstaller (incompatible with Python 3.13). The Electron app now bundles the Python source via `electron-builder extraResources`; `packaging/build.py` orchestrates venv setup → frontend build → `electron-builder`.
- **Folder layout** — `release/installer/` renamed to `packaging/` for clarity.
- **Single-user mode** — removed the `ENCRYPTION_KEY` required-in-production gate; the desktop generates its own key at runtime via `backend-manager.ts`.

### Removed
- `report.md` — internal audit artifact, no longer needed.
- `guidelines.md` — internal development notes, no longer needed.
- `release/installer/` — superseded by `packaging/`.
- `packaging/backend/pyinstaller.spec` — PyInstaller no longer used.

### Fixed
- `build.py` no longer fails when PyInstaller is absent on Python 3.13.
- Git write operations (`commit`, `push`, `checkout`) were incorrectly blocked unless `DEBUG=true`; now correctly available in single-user desktop mode.

---

## [0.7.x] and earlier

See git history for prior changes.
