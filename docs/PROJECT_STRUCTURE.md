# Project structure

Where things live in this repo. How they work together is in [ARCHITECTURE.md](ARCHITECTURE.md).

## Top level

| Path | What it is |
| --- | --- |
| `backend/` | FastAPI app: chat, routing, worker tasks, database |
| `frontend/` | React + Vite UI |
| `desktop/` | Electron shell and the electron-builder config for the installers |
| `packaging/` | Build scripts and the bundled-Python fetcher. See [packaging/README.md](../packaging/README.md) |
| `migrations/` | Numbered SQL migrations, applied when the backend starts |
| `docs/` | Documentation |
| `examples/` | Small projects for trying and benchmarking Auto routing |
| `downloader_page/` | The public download site. A separate Vite app |
| `run.py` | Starts the backend and the UI for development |
| `compile.py` | Builds the desktop installer from the repo root |
| `smoke_test.py` | Boots the backend and checks its main API endpoints |
| `central_ai.json` | Default order in which the CLIs are tried |

## Backend

```text
backend/
├── main.py               FastAPI app; starts the task_queue worker loop
├── config.py             settings and paths
├── desktop_session.py    checks the desktop app's per-launch key
├── api/
│   ├── routes/           REST endpoints under /api
│   └── websockets/       terminal WebSocket
├── services/
│   ├── orchestrator/     routing, planning, worker tasks
│   ├── providers/        runs claude, codex and agy; API-key adapters
│   ├── agents/           A2A message bus
│   └── tools/            tool registry, workspace skills
├── database/             schema.sql, init and migration runner
├── utils/
└── tests/
```

## Frontend

```text
frontend/src/
├── main.tsx              entry point
├── app/
│   ├── App.tsx           top-level state, sends chats and polls worker runs
│   ├── components/       screens and panels
│   └── lib/              API client and helpers
└── styles/
```

## Desktop

```text
desktop/
├── package.json          scripts and the electron-builder config
├── src/                  Electron main process: backend startup, UI server, updater
├── scripts/              afterPack check, beta and Store builds
├── build/                app icons and macOS entitlements
└── resources/python/     bundled Python, filled in by packaging/fetch_python.py
```

## Where to start for a change

Backend paths below are in `backend/services/orchestrator/` unless they say otherwise.

| You want to change | Start in |
| --- | --- |
| The chat endpoint or its stream events | [`backend/api/routes/orchestrator.py`](../backend/api/routes/orchestrator.py) |
| What counts as a greeting, a project question or a quick question | [`core.py`](../backend/services/orchestrator/core.py), [`intent.py`](../backend/services/orchestrator/intent.py) |
| When Auto uses one worker instead of the planner | [`auto.py`](../backend/services/orchestrator/auto.py) |
| The planner prompt or the plan format | [`decomposer.py`](../backend/services/orchestrator/decomposer.py) |
| How a plan is validated and assigned | [`team.py`](../backend/services/orchestrator/team.py) |
| How a worker task runs, retries or pauses | [`workflow.py`](../backend/services/orchestrator/workflow.py) |
| Which CLI gets a task | [`capacity.py`](../backend/services/orchestrator/capacity.py), [`policy.py`](../backend/services/orchestrator/policy.py) |
| Provider order, fallback and retries for chat and planning | [`router.py`](../backend/services/orchestrator/router.py) |
| Session resume and catch-up | [`native_sessions.py`](../backend/services/orchestrator/native_sessions.py) |
| Switching accounts after a limit | [`switching.py`](../backend/services/orchestrator/switching.py), [`backend/services/providers/accounts.py`](../backend/services/providers/accounts.py) |
| CLI flags or output parsing | [`backend/services/providers/cli_llm.py`](../backend/services/providers/cli_llm.py) |
| The chat screen | [`frontend/src/app/components/ChatView.tsx`](../frontend/src/app/components/ChatView.tsx) |
| How the installed app starts | [`desktop/src/main.ts`](../desktop/src/main.ts), [`desktop/src/backend-manager.ts`](../desktop/src/backend-manager.ts) |

## Running it

You need Python 3.12 and Node.js 22.12 or newer. From the repo root:

```sh
python run.py
```

This creates `backend/venv`, installs what is missing and starts the backend and the UI. Open the URL it prints.

Run the backend tests (Windows path shown):

```sh
backend/venv/Scripts/python -m unittest discover -s backend/tests -t .
```

Run the Electron app against the dev server, after `npm install` in `frontend/` and `desktop/`:

```sh
npm run desktop:dev
```

## Generated, not source

These appear locally while you work. Don't commit them.

| Path | Contents |
| --- | --- |
| `backend/venv/`, `node_modules/` | Installed dependencies |
| `storage/` | Database and uploads when running with `run.py` |
| `data/` | Database when running with `npm run desktop:dev` |
| `frontend/dist/`, `desktop/dist/`, `desktop/release/` | Build output |
| `desktop/resources/python/` | Downloaded Python runtime (only its README and `.gitkeep` are tracked) |

## Other docs

| Document | Read it for |
| --- | --- |
| [README.md](../README.md) | What the app does and how to install it |
| [QUICK_START.md](QUICK_START.md) | Running from source |
| [ARCHITECTURE.md](ARCHITECTURE.md) | How a message becomes work |
| [ORCHESTRATION_PLAN.md](ORCHESTRATION_PLAN.md) | The target design |
| [AUTO_ROUTING.md](AUTO_ROUTING.md) | How Auto chooses, with measurements |
| [TEAM_GUIDE.md](TEAM_GUIDE.md) | Roles, memory, budgets and handoffs |
| [API.md](API.md) | HTTP API |
