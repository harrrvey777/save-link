-- Track when background enrichment started so stuck fetching/analyzing
-- items can be detected and repaired. The Worker also adds this column
-- automatically at startup (ensureSchema), so running this is optional.
ALTER TABLE items ADD COLUMN enrich_started_at TEXT NOT NULL DEFAULT '';
