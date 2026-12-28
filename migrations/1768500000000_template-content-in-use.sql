-- Up Migration

-- Template content is a draft until the seller uses it (POST /v1/template-content/use): the preview shows what is
-- saved, and new stores get what was last used. Content saved before this keeps reaching new stores.
ALTER TABLE template_content ADD COLUMN live_content jsonb, ADD COLUMN live_kit text, ADD COLUMN date_used timestamptz;
UPDATE template_content SET live_content = content, live_kit = kit, date_used = date_changed;

-- Down Migration

ALTER TABLE template_content DROP COLUMN live_content, DROP COLUMN live_kit, DROP COLUMN date_used;
