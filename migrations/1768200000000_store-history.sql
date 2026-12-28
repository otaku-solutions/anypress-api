-- Up Migration
-- History and Undo (PUT /v1/tenants/history): the store's database runs on Dolt, where AnyPress Client keeps a save
-- point for each edit that its owner can undo.
ALTER TABLE tenants ADD COLUMN history boolean NOT NULL DEFAULT false;

-- Down Migration
ALTER TABLE tenants DROP COLUMN history;
