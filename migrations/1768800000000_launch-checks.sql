-- Up Migration
-- The launch check (src/launchcheck.ts): one row per store, for its main domain once that is the owner's own.
-- first_pointed_at: when the domain was first seen pointing here (its https certificate gets time from then);
-- checked_at and items: the result, for the shop's My website card; email: whether the result is emailed (false
-- after "Check again"); emailed_to: who it went to; request: counts the times it was asked for (a round's result
-- is kept only if no newer request came in meanwhile); tried_at: when a round last looked at it (oldest first).
CREATE TABLE tenant_launch_checks (
  tenant_id        uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  domain_name      text NOT NULL,
  first_pointed_at timestamptz,
  checked_at       timestamptz,
  items            jsonb,
  email            boolean NOT NULL DEFAULT true,
  emailed_to       text,
  request          integer NOT NULL DEFAULT 1,
  tried_at         timestamptz,
  date_created     timestamptz NOT NULL DEFAULT now()
);
-- Stores already on their own domain launched before the check existed: they are not tested or emailed now.
INSERT INTO tenant_launch_checks (tenant_id, domain_name, checked_at, items, email)
SELECT tenant_id, domain_name, now(), '[]'::jsonb, false FROM tenant_domains WHERE is_main AND NOT is_base;

-- Down Migration
DROP TABLE tenant_launch_checks;
