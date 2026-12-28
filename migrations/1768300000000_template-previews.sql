-- Up Migration

-- Playground previews of template content (docs/template-content.md): one private link per storefront, or reseller,
-- and site type. The code is the link's only key; the blueprint is made from the owner's template content and plugin
-- choices each time it is opened, so the link always shows what is saved now.
CREATE TABLE template_previews (
  code          text PRIMARY KEY,
  product_id    uuid REFERENCES products(id) ON DELETE CASCADE,
  reseller_id   uuid REFERENCES resellers(id) ON DELETE CASCADE,
  site_type     text NOT NULL,
  date_created  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT template_previews_one_owner CHECK ((product_id IS NULL) <> (reseller_id IS NULL))
);
CREATE UNIQUE INDEX template_previews_product_type ON template_previews (product_id, site_type) WHERE product_id IS NOT NULL;
CREATE UNIQUE INDEX template_previews_reseller_type ON template_previews (reseller_id, site_type) WHERE reseller_id IS NOT NULL;

-- Down Migration

DROP TABLE template_previews;
