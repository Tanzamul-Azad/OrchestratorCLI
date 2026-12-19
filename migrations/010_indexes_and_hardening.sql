-- Retain every project and chat. When upgrading a database with multiple
-- active folders, keep the same one the workspace picker would select.
BEGIN IMMEDIATE;
UPDATE workspaces SET is_active = 0
WHERE is_active = 1 AND id NOT IN (
    SELECT id FROM (
        SELECT id, ROW_NUMBER() OVER (
            PARTITION BY user_id ORDER BY updated_at DESC, id DESC
        ) AS priority
        FROM workspaces WHERE is_active = 1
    ) WHERE priority = 1
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_one_active_workspace
    ON workspaces(user_id) WHERE is_active = 1;
CREATE INDEX IF NOT EXISTS idx_messages_session_time
    ON messages(session_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_session_status
    ON task_queue(session_id, status, id);
CREATE INDEX IF NOT EXISTS idx_credentials_active_provider
    ON provider_credentials(user_id, provider_id, id DESC) WHERE is_active = 1;
CREATE INDEX IF NOT EXISTS idx_context_stored_path ON context_files(stored_path);
COMMIT;
