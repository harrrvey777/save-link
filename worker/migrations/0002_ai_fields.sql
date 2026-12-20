-- Additive migration for existing Saved Post Vault databases.
-- Safe for existing rows (all new columns have defaults). If a column
-- already exists SQLite reports an error for that statement; the Worker
-- also adds missing columns automatically at startup, so running this
-- file is optional but keeps the schema explicit.
ALTER TABLE items ADD COLUMN preview_url TEXT NOT NULL DEFAULT '';
ALTER TABLE items ADD COLUMN ai_summary TEXT NOT NULL DEFAULT '';
ALTER TABLE items ADD COLUMN key_points TEXT NOT NULL DEFAULT '[]';
ALTER TABLE items ADD COLUMN transcript TEXT NOT NULL DEFAULT '';
ALTER TABLE items ADD COLUMN caption TEXT NOT NULL DEFAULT '';
ALTER TABLE items ADD COLUMN fetch_status TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE items ADD COLUMN analysis_status TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE items ADD COLUMN media_type TEXT NOT NULL DEFAULT '';
ALTER TABLE items ADD COLUMN fetch_error TEXT NOT NULL DEFAULT '';
