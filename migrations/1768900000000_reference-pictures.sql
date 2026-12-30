-- Up Migration

-- References can be pictures (src/referenceimage.ts): a screenshot or a photo, read with Claude.
ALTER TABLE site_references DROP CONSTRAINT site_references_kind_check;
ALTER TABLE site_references ADD CONSTRAINT site_references_kind_check CHECK (kind IN ('website', 'figma', 'document', 'image'));

-- Down Migration

DELETE FROM site_references WHERE kind = 'image';
ALTER TABLE site_references DROP CONSTRAINT site_references_kind_check;
ALTER TABLE site_references ADD CONSTRAINT site_references_kind_check CHECK (kind IN ('website', 'figma', 'document'));
