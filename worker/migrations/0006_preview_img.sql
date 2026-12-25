-- KV-stored preview image key (see worker/src/index.js image store).
-- The Worker also adds this column at startup via ensureSchema().
ALTER TABLE items ADD COLUMN preview_img TEXT NOT NULL DEFAULT '';
