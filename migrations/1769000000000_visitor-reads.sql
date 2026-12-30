-- Up Migration
-- Websites visitors give on anypress.io/try for their own demo (src/prospectdemos.ts, docs/prospect-demos.md): read
-- like a prospect's, with no storefront (product_id NULL, route 'visitor'). visitor_ip is a hash of the address that
-- asked, so one address gets only a few reads a day.
ALTER TABLE prospect_demos ADD COLUMN visitor_ip text;
CREATE INDEX prospect_demos_visitor ON prospect_demos (visitor_ip, date_created) WHERE visitor_ip IS NOT NULL;

-- Down Migration
DELETE FROM prospect_demos WHERE route = 'visitor' AND product_id IS NULL;
DROP INDEX prospect_demos_visitor;
ALTER TABLE prospect_demos DROP COLUMN visitor_ip;
