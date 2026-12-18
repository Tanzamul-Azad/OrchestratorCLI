# Architecture

Orchestrator is one project chat in front of the AI CLIs you are already signed in to: Claude Code, Codex and Antigravity. For each message it decides who should handle it, runs that CLI and shows the result.

This page describes how the code works today. For the target design, read [ORCHESTRATION_PLAN.md](ORCHESTRATION_PLAN.md). For where files live, read [PROJECT_STRUCTURE.md](PROJECT_STRUCTURE.md).

## The pieces

```text
Electron shell                desktop/
  starts the backend, serves the UI
                │
React UI                      frontend/
                │  HTTP, SSE, WebSocket
FastAPI backend               backend/
  ├─ chat endpoint            api/routes/orchestrator.py
  ├─ router and planner       services/orchestrator/core.py
  ├─ task_queue workers       services/orchestrator/workflow.py
  ├─ CLI runner               services/providers/cli_llm.py
  └─ SQLite                   chats, messages, queued tasks, accounts
                │  subprocess
claude  ·  codex  ·  agy      the user's own CLIs
```

You don't need Electron to develop. `python run.py` starts the backend and a Vite dev server, and you use the UI in a browser.

## The three CLIs

By default, every model call is a headless run of one of these, started by [`cli_llm.py`](../backend/services/providers/cli_llm.py).

| Product | Name in the code | Command |
| --- | --- | --- |
| Claude Code | `claude`, `claude-cli` | `claude -p --output-format stream-json` |
| Codex | `codex`, `codex-cli` | `codex exec --json` |
| Antigravity | `gemini`, `gemini-cli` | `agy --input-format stream-json --output-format stream-json` |

Note the last row: **Antigravity is called `gemini`** in the code, the database and the API.

The CLI uses the user's subscription login. API-key variables such as `ANTHROPIC_API_KEY` are removed from its environment first. What it can touch depends on the job:

- **Planner and general answers** run in a temporary folder, away from the project.
- **Ask project** runs in the project folder, read-only.
- **Workers** run in the project folder and can edit files, unless their task is read-only. In a git project, parallel workers edit in their own git worktree instead; outside git they can use a temporary single-file copy if the project allows it (see [Parallel edits](#parallel-edits)).

There are also API-key adapters for Grok, DeepSeek and the Gemini API. They are opt-in, used only when the user selects one, and none of them is a default planner.

## How a message is handled

Every message goes to `POST /api/orchestrator/chat`, in [`routes/orchestrator.py`](../backend/api/routes/orchestrator.py).

1. `_prepare_chat_context` saves the message and collects what a model will need: project folder, recent history, project instructions, attachments.
2. `_stream_chat_events` streams progress and answer text back over SSE.
3. `_plan_chat_request` picks a route, mostly with local rules (see below).
4. If the route produced worker tasks (the code calls them *divisions*), they are inserted into the `task_queue` table together with the reply. The request ends and the workers take over.

In **Auto** mode, the routes are tried in this order:

| Route | Example | What runs | Decided in |
| --- | --- | --- | --- |
| 1. Local reply | `hi`, `/status`, `repo link` | No model at all | [`intent.py`](../backend/services/orchestrator/intent.py), [`core.py`](../backend/services/orchestrator/core.py) |
| 2. Direct mention | `@codex fix the failing test` | That CLI as a worker, no planner | [`routes/orchestrator.py`](../backend/api/routes/orchestrator.py) |
| 3. Ask | `Where is login handled?` | One read-only CLI call in the project | [`intent.py`](../backend/services/orchestrator/intent.py) |
| 4. Answer | `What is a closure?` | One CLI call without project access | [`intent.py`](../backend/services/orchestrator/intent.py) |
| 5. Auto single worker | `Add a reset button to the timer widget` | One worker, no planner | [`auto.py`](../backend/services/orchestrator/auto.py) |
| 6. Planner | `Add user accounts with email invites` | One planning call, then the workers it asks for | [`core.py`](../backend/services/orchestrator/core.py), [`team.py`](../backend/services/orchestrator/team.py) |

Route 5 is for small, clearly scoped work with nothing risky in it. It can also start two or three parallel workers, but only when the message lists independent files and parallel edits are available. Anything it is unsure about goes to the planner.

The planner returns a list of tasks, each with a role, a CLI, its files and the tasks it depends on. `team.py` validates the plan, and a plan with more than one task gets a final reviewer. If there is no valid plan after one retry, nothing is queued and the user is told.

The other modes in the UI skip some of this:

- **Ask project** always takes route 3.
- **Plan only** returns a written plan. Nothing is queued.
- **Team workflow** always goes to the planner and always adds the reviewer.

## Workers

`work_loop` in [`workflow.py`](../backend/services/orchestrator/workflow.py) starts with the backend and works through the `task_queue` table.

- A task starts once the tasks it depends on are done. If one of them fails, it fails too.
- Up to three tasks run at once, at most one per CLI. Two tasks in the same project run together only if both are read-only, or both are isolated edits that don't touch each other's files.
- [`capacity.py`](../backend/services/orchestrator/capacity.py) decides whether a CLI has enough quota for the task. [`policy.py`](../backend/services/orchestrator/policy.py) holds the project's role preferences and token budget, and a task that would go over the budget waits for approval.
- A worker reports `done`, `blocked` or `needs_input`. `needs_input` pauses the task and shows its question in the chat.
- The UI polls `GET /api/orchestrator/sessions/{id}/runs` for progress.
- Only one backend works the queue at a time, using a lock file next to the database. Tasks that were running when it stopped are marked failed on the next start.

## Parallel edits

**Parallel edits** (Team & instructions → Limits) are automatic in git projects. Edit tasks that can run at the same time as another task, and don't touch each other's files, are isolated. They leave the project folder alone until they finish, and installed dependencies (`node_modules`, `.venv`) are linked into each worktree. Outside git, single-file copies are used only if the project allows them; the setting can also turn parallel edits off. [`worktrees.py`](../backend/services/orchestrator/worktrees.py) handles git projects, [`isolated.py`](../backend/services/orchestrator/isolated.py) everything else.

In a git project, each such task gets a detached git worktree in `%LOCALAPPDATA%\.orchestrator-cli\worktrees`, outside the project. It can own up to 10 text files.

1. **Start from the user's files.** `git stash create` records uncommitted tracked changes as a loose commit. It rewrites the index it reads, so it runs against a copy of the index. With nothing changed, the worktree starts from HEAD. Untracked files and the task's named files are copied in.
2. **Run.** The CLI works in the worktree. Its prompt says that only its own files are copied back.
3. **Merge back.** Under `isolated.publish_lock`, each owned file is merged three ways (`git merge-file`) with the project's current version. If any file overlaps with an edit the user made meanwhile, nothing is applied and the task is blocked. Changes to other files are discarded and listed in the report. A deleted or emptied file is applied only if git still has the user's version. When a task is blocked here, its owned changes are first saved as a git patch in `%LOCALAPPDATA%\.orchestrator-cli\patches` (never in the project; up to 4 MiB, the last 50 kept), and the blocked report gives its path. It is made against the files the worker started from, with paths from the repository top. `git apply --reject <patch>` run there applies the parts that still fit and leaves the rest in `.rej` files. (`--3way` refuses files with uncommitted edits, which is the usual case here.)
4. **Clean up.** The worktree is removed after success, failure and cancel (`git worktree remove`, then `git worktree prune` if its entry remains). Each backend process locks its own worktree folder, and the next start removes the folders of processes that have ended.

Orchestrator never creates branches or refs, never commits in the user's checkout, never touches the stash list and never writes the user's index. Worktree snapshots use a private index and object folder. If a worker creates a branch or stash entry anyway, the report says so. Ignored files such as `node_modules` or `.env` are not in the worktree.

In a folder that is not a git repository, a task that owns exactly one source file works in a temporary copy of its declared files (`StagedEdit`). Other tasks run in the project folder, one at a time.

## Context between turns

Each CLI stores its own conversations, so we resume them instead of sending the history again (`--resume` for Claude Code and Antigravity, `exec resume` for Codex). [`native_sessions.py`](../backend/services/orchestrator/native_sessions.py) keeps the CLI's session id per chat, CLI, account, project and mode.

- Resume is used for Ask project, and for a worker that is the only task in its plan.
- A resumed session only remembers its own turns. So `catch_up` puts the turns it missed in front of the new request, for example an answer another model gave. It is capped at 8 messages and 6,000 characters, and adds nothing if nothing was missed.
- If a resume fails, the call is retried once as a new session.

Everything else starts cold, with a bounded slice of the chat history: the planner, tasks in a team, and the first turn on a new CLI or account.

## Accounts and quota

A user can add more than one Claude or Codex login. [`accounts.py`](../backend/services/providers/accounts.py) points the CLI at the right one.

When a CLI reports a usage or rate limit:

1. That login gets a cooldown, until the reset time if the CLI gave one.
2. If the user has another login for the same CLI, the app asks before using it ([`switching.py`](../backend/services/orchestrator/switching.py)). Saying no stops the work.
3. If there is no other login, Auto moves to another CLI that has capacity, or a queued task waits for the limit to reset. Work sent to a CLI with `@` is never moved to a different CLI.

## Data

One SQLite database. The schema is [`schema.sql`](../backend/database/schema.sql) plus the files in [`migrations/`](../migrations/README.md), applied when the backend starts.

| How you run it | Database file |
| --- | --- |
| `python run.py` | `storage/data/orchestrator.db`, unless `DATABASE_PATH` says otherwise |
| `npm run desktop:dev` | `data/orchestrator.db` |
| Installed app | `data/orchestrator.db` in Electron's user-data folder |

The tables you will meet first are `sessions` (chats), `messages`, `task_queue` (worker tasks) and `cli_native_sessions` (resume ids).

## The desktop app

`desktop/` is an Electron shell around the same backend and UI. In the installed app:

- [`backend-manager.ts`](../desktop/src/backend-manager.ts) starts the backend on a free local port, using the Python bundled from `desktop/resources/python`.
- [`static-server.ts`](../desktop/src/static-server.ts) serves the built UI and proxies `/api`, `/health` and `/ws` to the backend.
- Requests carry a key created at launch, and the backend rejects any without it ([`desktop_session.py`](../backend/desktop_session.py)).

electron-builder makes the NSIS installer for Windows. [`afterPack.js`](../desktop/scripts/afterPack.js) fails the build if backend files or the bundled Python are missing. Build steps are in [packaging/README.md](../packaging/README.md).

## Not part of the chat flow

These live in the backend too, but the flow above doesn't use them:

- **Terminals.** Interactive shells in the UI: [`runtimes.py`](../backend/api/routes/runtimes.py), [`pty_service.py`](../backend/services/pty_service.py), [`terminals.py`](../backend/api/websockets/terminals.py).
- **Tool registry.** [`mcp.py`](../backend/services/tools/mcp.py), served at `/api/tools/mcp`. It has `echo`, `workspace.list_files` and six `cli.*` tools that drive a terminal. It is an in-process registry, not an MCP server.
- **A2A bus.** [`a2a.py`](../backend/services/agents/a2a.py), an in-memory message bus served at `/api/agents/a2a`.
