-- Up Migration

-- Template content (docs/template-content.md): the look and starter pages a storefront, or a reseller for all its
-- storefronts, gives every new store of one site type, on top of its template. Content only: pages, Site Editor
-- styles, header, footer and menus, in the shape demo drafts use; plugins are plugin choices. A storefront's own
-- content for a site type wins over its reseller's.
CREATE TABLE template_content (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id    uuid REFERENCES products(id) ON DELETE CASCADE,
  reseller_id   uuid REFERENCES resellers(id) ON DELETE CASCADE,
  site_type     text NOT NULL,
  -- The kit the look started from (theme style variation), when there is one.
  kit           text,
  content       jsonb NOT NULL,
  date_created  timestamptz NOT NULL DEFAULT now(),
  date_changed  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT template_content_one_owner CHECK ((product_id IS NULL) <> (reseller_id IS NULL))
);
CREATE UNIQUE INDEX template_content_product_type ON template_content (product_id, site_type) WHERE product_id IS NOT NULL;
CREATE UNIQUE INDEX template_content_reseller_type ON template_content (reseller_id, site_type) WHERE reseller_id IS NOT NULL;

-- Down Migration

DROP TABLE template_content;
