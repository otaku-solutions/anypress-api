-- Up Migration
-- The daily storage check: when it first saw a store (a store that never measured itself gets two days from then),
-- and which flags an alert was delivered for (an alert that failed is sent again the next day).
ALTER TABLE store_storage
  ADD COLUMN first_checked_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN alerted_flags text[] NOT NULL DEFAULT '{}';

-- Down Migration
ALTER TABLE store_storage DROP COLUMN first_checked_at, DROP COLUMN alerted_flags;
