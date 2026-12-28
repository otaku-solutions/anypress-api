-- Up Migration

-- A version a storefront builds to use its template (docs/template-content.md, POST /v1/template-content/use) takes
-- over once built like a follower's copy (promote_when_done), but its stores stay where they are unless the seller
-- asks for them to move.
ALTER TABLE versions ADD COLUMN promote_moves_stores boolean NOT NULL DEFAULT true;

-- Down Migration

ALTER TABLE versions DROP COLUMN promote_moves_stores;
