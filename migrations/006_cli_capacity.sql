CREATE TABLE IF NOT EXISTS cli_quota_cooldowns (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    agent_slug TEXT NOT NULL,
    retry_at INTEGER NOT NULL,
    reset_known INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, agent_slug)
);
