-- Up Migration
-- "A copy of my website" on anypress.io/try (src/visitorcopies.ts): a visitor whose website was read may ask for a
-- copy of it. copy_status follows Status (0 being made, 1 made, 2 failed); the made copy's manifest (copy_file,
-- copy-<run>.json) and its files join the demo's files.
ALTER TABLE prospect_demos
  ADD COLUMN copy_status smallint,
  ADD COLUMN copy_error text,
  ADD COLUMN copy_requested timestamptz,
  ADD COLUMN copy_pages integer,
  ADD COLUMN copy_file text;

-- Down Migration
ALTER TABLE prospect_demos
  DROP COLUMN copy_status,
  DROP COLUMN copy_error,
  DROP COLUMN copy_requested,
  DROP COLUMN copy_pages,
  DROP COLUMN copy_file;
