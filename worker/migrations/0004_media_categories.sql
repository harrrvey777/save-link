-- Multi-image media + custom categories.
-- The Worker also adds these automatically at startup (ensureSchema),
-- so running this file is optional but keeps the schema explicit.
ALTER TABLE items ADD COLUMN media_urls TEXT NOT NULL DEFAULT '[]';

CREATE TABLE IF NOT EXISTS custom_categories (
  name TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);
