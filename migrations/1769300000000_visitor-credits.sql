-- Up Migration
-- Firecrawl credits visitors' reads and copies spend (src/visitorcredits.ts), one row per read or copy. A job reserves
-- its most before it starts, so jobs running at once can't spend the month's credits twice, and settles to what it
-- really spent when it ends. A row counts toward the month it was reserved in, the month the work ran. A copy's hold
-- lasts until its job expires (held_until) and counts for nothing once it expires unstarted (its worker stopped before
-- the browser opened, so nothing was spent); one that started keeps counting whole, since the browser may have billed it.
CREATE TABLE visitor_credits (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  demo_id   uuid REFERENCES prospect_demos (id) ON DELETE SET NULL,
  credits   integer NOT NULL,
  settled   boolean NOT NULL DEFAULT false,
  spent_at  timestamptz NOT NULL DEFAULT now(),
  held_until timestamptz,
  started   boolean NOT NULL DEFAULT true
);
CREATE INDEX visitor_credits_spent_at ON visitor_credits (spent_at);

-- What visitors' reads spent before, in the month each demo was made.
INSERT INTO visitor_credits (demo_id, credits, settled, spent_at)
  SELECT id, credits_used, true, date_created FROM prospect_demos
   WHERE product_id IS NULL AND route = 'visitor' AND credits_used > 0;

-- Down Migration
DROP TABLE visitor_credits;
