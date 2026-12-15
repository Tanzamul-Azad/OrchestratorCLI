-- Persist native CLI session/thread IDs per chat, provider, account profile, workspace, and mode.
-- Enables same-provider --resume continuity without cross-contaminating accounts or projects.
CREATE TABLE IF NOT EXISTS cli_native_sessions (
    session_id INTEGER NOT NULL,
    provider_slug TEXT NOT NULL,
    profile TEXT NOT NULL DEFAULT 'default',
    workspace_path TEXT NOT NULL DEFAULT '',
    mode_kind TEXT NOT NULL DEFAULT 'ask',
    native_session_id TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (session_id, provider_slug, profile, workspace_path, mode_kind)
);
CREATE INDEX IF NOT EXISTS idx_cli_native_sessions_session ON cli_native_sessions(session_id);
