// Firecrawl credits visitors' reads (src/prospectdemos.ts) and copies (src/visitorcopies.ts) may spend each month
// (VISITOR_CREDITS_PER_MONTH). A job reserves the most it may spend before it starts and settles to what it spent when
// it ends; the reserve and the month's total are taken under one lock, so jobs running at once never share credits.
import { withTransaction, type Pool } from './db.ts';

const LOCK = 'visitor_credits';

const monthOf = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

/** Credits visitors' reads and copies spent this calendar month, reservations of jobs under way included. */
export async function visitorCreditsUsed(pool: Pick<Pool, 'query'>, now = new Date()) {
  const { rows } = await pool.query<{ used: string | null }>('SELECT sum(credits) AS used FROM visitor_credits WHERE spent_at >= $1', [monthOf(now)]);
  return Number(rows[0]?.used ?? 0);
}

/** A job's hold on the month's credits: `credits` is the most it may spend. */
export interface CreditHold {
  id: string;
  credits: number;
}

/**
 * Holds up to `most` of the month's credits left for one job on demo `demoId`; none when fewer than `least` are left.
 * The hold counts toward the month at once.
 */
export function holdVisitorCredits(pool: Pool, demoId: string, { most, least, perMonth }: { most: number; least: number; perMonth: number }, now = new Date()) {
  return withTransaction(pool, async (client): Promise<CreditHold | null> => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [LOCK]);
    const credits = Math.max(0, Math.min(most, perMonth - (await visitorCreditsUsed(client, now))));
    if (credits < least) return null;
    const { rows } = await client.query<{ id: string }>(
      'INSERT INTO visitor_credits (demo_id, credits, spent_at) VALUES ($1, $2, $3) RETURNING id',
      [demoId, credits, now],
    );
    return { id: rows[0]!.id, credits };
  });
}

/** Ends a hold at what the job really spent, and adds it to the demo's own total. */
export async function settleVisitorCredits(pool: Pool, hold: CreditHold, spent: number) {
  const { rows } = await pool.query<{ demo_id: string | null }>(
    'UPDATE visitor_credits SET credits = $2, settled = true WHERE id = $1 AND NOT settled RETURNING demo_id',
    [hold.id, spent],
  );
  if (rows[0]?.demo_id) await pool.query('UPDATE prospect_demos SET credits_used = credits_used + $2 WHERE id = $1', [rows[0].demo_id, spent]);
}
