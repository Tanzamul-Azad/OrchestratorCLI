-- OAuth credentials stay in the CLI's own profile. Only retain local aliases and usage.
CREATE TABLE IF NOT EXISTS cli_profiles (
    slug TEXT NOT NULL, profile TEXT NOT NULL, label TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(slug,profile)
);
CREATE UNIQUE INDEX IF NOT EXISTS cli_active_profile ON cli_profiles(slug) WHERE active=1;
INSERT OR IGNORE INTO cli_profiles(slug,profile,label,active) VALUES
    ('claude','default','System login',1), ('codex','default','System login',1), ('gemini','default','Google CLI',1);
CREATE TABLE IF NOT EXISTS cli_usage_receipts (
    id INTEGER PRIMARY KEY, slug TEXT NOT NULL, profile TEXT NOT NULL, account TEXT NOT NULL,
    model TEXT NOT NULL, tokens INTEGER, created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS cli_usage_profile ON cli_usage_receipts(slug,profile,account);
