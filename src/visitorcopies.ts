// "A copy of my website" on anypress.io/try: after a visitor's website is read (src/prospectdemos.ts), they may ask for
// a copy of it. A job reads the pages the first read found (up to 20, the home page first) in Firecrawl's browser
// (src/copyread.ts) and keeps the result as copy.json with the demo's other files; the demo on WordPress Playground
// gives it to AnyPress Client's copy import. A copy costs Firecrawl credits by the browser minute, so it counts toward
// the visitors' monthly credits (VISITOR_CREDITS_PER_MONTH) like the read before it, and needs enough of them left.
import { Hono, type Context } from 'hono';
import type { JobWithMetadata, PgBoss } from 'pg-boss';
import type { AppEnv } from './app.ts';
import { copyFiles, type CopyFilesOptions } from './copyfiles.ts';
import { readForCopy, RefusedError, type CopyFirecrawl, type CopyReadOptions } from './copyread.ts';
import type { Pool } from './db.ts';
import { HttpError } from './errors.ts';
import type { Provisioner } from './provisioner/provisioner.ts';
import { publicFetchUpTo } from './publicfetch.ts';
import { ensureQueue, NOTIFY_POLL_SECONDS } from './queue.ts';
import { Status } from './status.ts';

const QUEUE = 'visitor-copies';
const CODE = /^p_[A-Za-z0-9_-]{16}$/;
/** The most pages a copy reads: a site with more had only its main pages read, and those are copied. */
const COPY_MAX_PAGES = 20;
/** Credits a copy needs left this month to start: about 10 minutes of Firecrawl's browser (2 credits a minute). */
const COPY_MIN_CREDITS = 20;
/** The most a copy may spend: an hour of Firecrawl's browser. */
const COPY_MAX_CREDITS = 120;
/** A failed copy may be asked for again after this long. */
const RETRY_AFTER_MS = 60 * 60 * 1000;
export const COPY_FILE = 'copy.json';
const HEADERS = { 'Access-Control-Allow-Origin': '*', 'X-Robots-Tag': 'noindex, nofollow', 'Cache-Control': 'no-store' };

interface CopyRow {
  id: string;
  code: string;
  website: string | null;
  status: number;
  brand: { source?: string; read?: { pages?: string[] } } | null;
  files: string[];
  copy_status: number | null;
  copy_error: string | null;
  copy_requested: Date | null;
  copy_pages: number | null;
}

/** Credits visitors' reads and copies spent this calendar month. */
export async function visitorCreditsUsed(pool: Pool, now = new Date()) {
  const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const { rows } = await pool.query<{ used: string | null }>(
    "SELECT sum(credits_used) AS used FROM prospect_demos WHERE product_id IS NULL AND route = 'visitor' AND date_created >= $1",
    [month],
  );
  return Number(rows[0]?.used ?? 0);
}

/** The pages to copy: the home page, then the other pages the read found, up to COPY_MAX_PAGES. */
function pagesToCopy(brand: CopyRow['brand'], website: string): string[] {
  const home = brand?.source ?? website;
  const same = (u: string) => u.replace(/[#?].*$/, '').replace(/\/+$/, '');
  const out = [home];
  for (const page of brand?.read?.pages ?? []) {
    if (out.length >= COPY_MAX_PAGES) break;
    if (!out.some((u) => same(u) === same(page))) out.push(page);
  }
  return out;
}

const answer = (c: Context<AppEnv>, r: CopyRow, publicUrl: string, status: 200 | 202 = 200) =>
  c.json(
    {
      code: r.code,
      statusCode: r.copy_status,
      error: r.copy_error,
      pages: r.copy_pages,
      total: pagesToCopy(r.brand, r.website ?? '').length,
      file: r.copy_status === Status.Done ? `${publicUrl}/demos/prospects/${r.code}/files/${COPY_FILE}` : null,
    },
    status,
    HEADERS,
  );

/** POST and GET /demos/visitors/:code/copy: ask for a copy of a visitor's website once it is read, and follow it. */
export function visitorCopyRoutes(deps: { pool: Pool; boss: PgBoss }, base: (c: Context<AppEnv>) => string, creditsPerMonth: () => number) {
  const app = new Hono<AppEnv>();
  const find = async (code: string) =>
    CODE.test(code)
      ? (await deps.pool.query<CopyRow>("SELECT * FROM prospect_demos WHERE code = $1 AND product_id IS NULL AND route = 'visitor'", [code])).rows[0]
      : undefined;
  app.options('/:code/copy', (c) => c.body(null, 204, { ...HEADERS, 'Access-Control-Allow-Methods': 'GET, POST' }));
  app.post('/:code/copy', async (c) => {
    const row = await find(c.req.param('code'));
    if (!row) return c.json({ statusCode: 404, message: 'Not found' }, 404, HEADERS);
    if (row.status !== Status.Done) throw new HttpError(409, 'The website is still being read. Ask for the copy once it is read.');
    // Asked for already, or being made: the same answer, at no cost.
    const failedLately = row.copy_status === Status.Failed && Date.now() - (row.copy_requested?.getTime() ?? 0) < RETRY_AFTER_MS;
    if (row.copy_status === Status.Pending || row.copy_status === Status.Done || failedLately) return answer(c, row, base(c));
    if (creditsPerMonth() - (await visitorCreditsUsed(deps.pool)) < COPY_MIN_CREDITS) {
      throw new HttpError(429, 'Website copies are used up for this month. Try the new website made from yours instead.');
    }
    const { rows } = await deps.pool.query<CopyRow>(
      `UPDATE prospect_demos SET copy_status = $2, copy_error = NULL, copy_pages = 0, copy_requested = now()
        WHERE id = $1 AND (copy_status IS NULL OR copy_status = $3) RETURNING *`,
      [row.id, Status.Pending, Status.Failed],
    );
    // Another visitor asked a moment ago: theirs is the copy.
    if (!rows[0]) return answer(c, (await find(row.code))!, base(c));
    // The API's public address goes with the job: the copy names where its files are served.
    await deps.boss.send(QUEUE, { id: row.id, base: base(c) }, { retryLimit: 0, expireInSeconds: 2 * 3600 });
    return answer(c, rows[0], base(c), 202);
  });
  app.get('/:code/copy', async (c) => {
    const row = await find(c.req.param('code'));
    if (!row || row.copy_status === null) return c.json({ statusCode: 404, message: 'Not found' }, 404, HEADERS);
    return answer(c, row, base(c));
  });
  return app;
}

/** Works the queue: each job copies one visitor's website and keeps the result with the demo's files. */
export async function startVisitorCopies(
  boss: PgBoss,
  pool: Pool,
  provisioner: Provisioner,
  firecrawl: CopyFirecrawl | undefined,
  {
    creditsPerMonth = () => 0,
    read = readForCopy,
    readOptions = {},
    files = { get: publicFetchUpTo(50 * 1024 ** 2) },
    log = console,
    pollingIntervalSeconds = 2,
  }: {
    /** Firecrawl credits all visitors' reads and copies may spend each month (VISITOR_CREDITS_PER_MONTH). */
    creditsPerMonth?: () => number;
    /** The reader; tests pass the same one with their own browser. */
    read?: typeof readForCopy;
    readOptions?: CopyReadOptions;
    /** How the website's files are downloaded; tests pass a GET that may reach their own server. */
    files?: CopyFilesOptions;
    log?: Pick<Console, 'error'>;
    pollingIntervalSeconds?: number;
  } = {},
) {
  await ensureQueue(boss, QUEUE, { retryLimit: 0, expireInSeconds: 2 * 3600, deleteAfterSeconds: 7 * 24 * 3600 });
  await boss.work(QUEUE, { includeMetadata: true, pollingIntervalSeconds, notifyPollingIntervalSeconds: NOTIFY_POLL_SECONDS, localConcurrency: 2 }, async ([job]: JobWithMetadata<{ id: string; base: string }>[]) => {
    if (!job) return;
    const { rows } = await pool.query<CopyRow>('SELECT * FROM prospect_demos WHERE id = $1 AND copy_status = $2', [job.data.id, Status.Pending]);
    const row = rows[0];
    if (!row?.website) return;
    const fail = (message: string) => pool.query('UPDATE prospect_demos SET copy_status = $2, copy_error = $3 WHERE id = $1', [row.id, Status.Failed, message]);
    try {
      if (!firecrawl) throw new Error('Firecrawl is not set up (FIRECRAWL_API_KEY)');
      const left = Math.min(COPY_MAX_CREDITS, creditsPerMonth() - (await visitorCreditsUsed(pool)));
      if (left < COPY_MIN_CREDITS) return void (await fail('Website copies are used up for this month.'));
      // The browser time the credits left pay for (2 credits a minute), as the read's whole budget.
      // Pages read so far, for the visitor watching the copy.
      const onPage = (n: number) => pool.query('UPDATE prospect_demos SET copy_pages = $2 WHERE id = $1 AND copy_status = $3', [row.id, n, Status.Pending]);
      const copy = await read(firecrawl, pagesToCopy(row.brand, row.website), { ...readOptions, budgetSeconds: left * 30, onPage });
      // What the copy spent counts at once, so a failure to save it doesn't hand the credits back.
      await pool.query('UPDATE prospect_demos SET credits_used = credits_used + $2 WHERE id = $1', [row.id, copy.credits]);
      const pages = Object.keys(copy.pages).length;
      if (!pages) return void (await fail("The website's pages couldn't be read for a copy. Try again in an hour."));
      // The pages' files go with the copy: a demo in the visitor's browser may not download them from the website.
      const kept = await copyFiles(copy.pages, files);
      for (const f of kept.files) await provisioner.putProspectFile({ code: row.code, name: f.name, body: f.body, contentType: f.type });
      const body = new TextEncoder().encode(JSON.stringify({ url: copy.url, pages: copy.pages, files: { base: `${job.data.base}/demos/prospects/${row.code}/files/`, map: kept.map } }));
      await provisioner.putProspectFile({ code: row.code, name: COPY_FILE, body, contentType: 'application/json' });
      await pool.query(
        'UPDATE prospect_demos SET copy_status = $2, copy_error = NULL, copy_pages = $3, files = array(SELECT DISTINCT unnest(files || $4::text[])) WHERE id = $1',
        [row.id, Status.Done, pages, [COPY_FILE, ...kept.files.map((f) => f.name)]],
      );
    } catch (err) {
      if (!(err instanceof RefusedError)) log.error(`visitor copy ${row.id} failed:`, err);
      await fail(err instanceof RefusedError ? `${new URL(row.website).hostname} turned the copy away. Try again later.` : "The website couldn't be copied. Try again in an hour.");
    }
  });
}
