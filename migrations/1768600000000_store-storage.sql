-- Up Migration
-- The daily storage check (src/storagechecks.ts): each live store's latest reading and the flags it earned.
CREATE TABLE store_storage (
  tenant_id uuid PRIMARY KEY REFERENCES tenants (id) ON DELETE CASCADE,
  bytes bigint,
  dolt_bytes bigint,
  self_measured_at timestamptz,
  self_measure_error text,
  error text,
  flags text[] NOT NULL DEFAULT '{}',
  checked_at timestamptz NOT NULL DEFAULT now()
);

-- Down Migration
DROP TABLE store_storage;
