# Database migrations

## Layout

| File | Purpose |
|------|---------|
| `001_cli_pty.sql` | Placeholder; PTY tables are created by `backend/database/init_db.py` and `apply_migrations()` at startup. |
| `002_orchestrator_providers.sql` | Legacy migration that disables the old `bob` provider. Fresh installs never seed `bob`; this only applies when upgrading older databases. |
| `003_sessions_dispatch.sql` | Rebuilds `sessions` so dispatch sessions created by orchestrator reroutes are valid on upgraded databases. |
| `004_task_queue.sql` | Adds `task_queue`, the worker queue used for planned and handed-off work. |
| `005_custom_cli.sql` | Adds `custom_cli` for user-registered CLI commands. |
| `006_cli_capacity.sql` | Adds `cli_quota_cooldowns`, which records when a CLI's limit resets. |
| `007_project_chats.sql` | Files older chats under a project when their runs name a single folder. |
| `008_cli_profiles.sql` | Adds `cli_profiles`: local aliases and usage for extra CLI logins. Credentials stay in each CLI's own profile. |
| `009_cli_sessions.sql` | Adds `cli_native_sessions`, so a chat can resume the same CLI session per provider, login, project and mode. |
| `010_indexes_and_hardening.sql` | Keeps one active project per user and indexes chat history, queued tasks, credentials and attachment references. |

## Fresh install vs upgrade

- **Fresh install:** `python run.py` / FastAPI lifespan runs `init_database()` which applies the canonical schema from `backend/database/schema.sql`.
- **Upgrade:** SQL files in this folder are applied idempotently by `apply_migrations()` when present.

## SQLite note

The orchestrator app uses **SQLite** (not PostgreSQL). Installer `shared/skill.md` templates should match the runtime stack documented in `docs/ARCHITECTURE.md`.
