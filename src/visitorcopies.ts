// "A copy of my website" on anypress.io/try: after a visitor's website is read (src/prospectdemos.ts), they may ask for
// a copy of it. A job reads the pages the first read found (up to 20, the home page first) in Firecrawl's browser
// (src/copyread.ts) and keeps the result as copy-<run>.json with the demo's other files, each copy under its own name
// so a late run never changes a newer copy's files; the demo on WordPress Playground
// gives it to AnyPress Client's copy import. A copy costs Firecrawl credits by the browser minute, so it counts toward
// the visitors' monthly credits (VISITOR_CREDITS_PER_MONTH) like the read before it, and needs enough of them left.
import { Hono, type Context } from 'hono';
import type { JobWithMetadata, PgBoss } from 'pg-boss';
import type { AppEnv } from './app.ts';
import { createHash } from 'node:crypto';
import { copyFiles, COPY_FILE_NAME, type CopyFilesOptions } from './copyfiles.ts';
import { readForCopy, RefusedError, type CopyFirecrawl, type CopyRead, type CopyReadError, type CopyReadOptions } from './copyread.ts';
import type { Pool } from './db.ts';
import { HttpError } from './errors.ts';
import type { Provisioner } from './provisioner/provisioner.ts';
import { publicFetchUpTo } from './publicfetch.ts';
import { ensureQueue, NOTIFY_POLL_SECONDS } from './queue.ts';
import { Status } from './status.ts';
import { holdVisitorCredits, settleVisitorCredits, startVisitorCredits, visitorCreditsUsed, type CreditHold } from './visitorcredits.ts';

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
/** A job lives at most this long (pg-boss expires it); a copy still being made after it lost its job and is made again. */
const JOB_SECONDS = 2 * 3600;
const STALE_MS = JOB_SECONDS * 1000 + 15 * 60 * 1000;
/** The largest file a copy keeps; the download may run one byte over so a bigger file is told apart and left out. */
const MAX_FILE = 50 * 1024 ** 2;
/** One copy run's mark in its file names: from when the copy was asked for, which only that run carries. */
const runOf = (requested: string) => createHash('sha256').update(requested).digest('hex').slice(0, 12);
const HEADERS = { 'Access-Control-Allow-Origin': '*', 'X-Robots-Tag': 'noindex, nofollow', 'Cache-Control': 'no-store' };

interface CopyRow {
  id: string;
  code: string;
  website: string | null;
  status: number;
  brand: { source?: string; read?: { read?: number; pages?: string[] } } | null;
  files: string[];
  copy_status: number | null;
  copy_error: string | null;
  copy_requested: Date | null;
  copy_pages: number | null;
  /** The made copy's manifest (copy-<run>.json), set with the Done that made it. */
  copy_file: string | null;
}

/** A read that went past the home page but kept no list of its pages (read before copies were offered): it is read again. */
export function readBeforeCopies(brand: CopyRow['brand']): boolean {
  const read = brand?.read;
  return !!read && !read.pages && (read.read ?? 0) > 1;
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
      file: r.copy_status === Status.Done && r.copy_file ? `${publicUrl}/demos/prospects/${r.code}/files/${r.copy_file}` : null,
    },
    status,
    HEADERS,
  );

/** Why a copy can't be asked for yet, or null when it can. */
function notReadable(row: CopyRow) {
  if (row.status === Status.Failed) return new HttpError(409, "The website couldn't be read, so it can't be copied. Read it again, then ask for the copy.");
  if (row.status !== Status.Done) return new HttpError(409, 'The website is still being read. Ask for the copy once it is read.');
  if (readBeforeCopies(row.brand)) return new HttpError(409, 'This website was read before copies were offered. Read it again, then ask for the copy.');
  return null;
}

const stale = (row: CopyRow) => Date.now() - (row.copy_requested?.getTime() ?? 0) >= STALE_MS;

/** Asked for already, being made, or failed within the hour: the same answer, at no cost. */
function alreadyAsked(row: CopyRow) {
  if (row.copy_status === Status.Done) return true;
  if (row.copy_status === Status.Pending) return !stale(row);
  return row.copy_status === Status.Failed && Date.now() - (row.copy_requested?.getTime() ?? 0) < RETRY_AFTER_MS;
}

/**
 * Marks the copy as being made, unless another visitor just did: a copy never asked for, one that failed, or one whose
 * job was lost (still being made after its job expired). Answers the row, or undefined when it was taken.
 */
async function claim(pool: Pool, row: CopyRow) {
  const { rows } = await pool.query<CopyRow>(
    `UPDATE prospect_demos SET copy_status = $2, copy_error = NULL, copy_pages = 0, copy_requested = date_trunc('milliseconds', now())
      WHERE id = $1 AND (copy_status IS NULL OR copy_status = $3 OR (copy_status = $2 AND copy_requested < now() - make_interval(secs => $4)))
      RETURNING *`,
    [row.id, Status.Pending, Status.Failed, STALE_MS / 1000],
  );
  return rows[0];
}

/** POST and GET /demos/visitors/:code/copy: ask for a copy of a visitor's website once it is read, and follow it. */
export function visitorCopyRoutes(deps: { pool: Pool; boss: PgBoss }, base: (c: Context<AppEnv>) => string, creditsPerMonth: () => number) {
  const app = new Hono<AppEnv>();
  const find = async (code: string) =>
    CODE.test(code)
      ? (await deps.pool.query<CopyRow>("SELECT * FROM prospect_demos WHERE code = $1 AND product_id IS NULL AND route = 'visitor'", [code])).rows[0]
      : undefined;
  const ask = async (c: Context<AppEnv>, row: CopyRow) => {
    if (creditsPerMonth() - (await visitorCreditsUsed(deps.pool)) < COPY_MIN_CREDITS) {
      throw new HttpError(429, 'Website copies are used up for this month. Try the new website made from yours instead.');
    }
    const claimed = await claim(deps.pool, row);
    // Another visitor asked a moment ago: theirs is the copy.
    if (!claimed) return answer(c, (await find(row.code))!, base(c));
    // The API's public address goes with the job: the copy names where its files are served. The time it was asked
    // for marks the job as this copy's, so a lost job that wakes up late changes nothing.
    const data: CopyJob = { id: row.id, base: base(c), requested: claimed.copy_requested!.toISOString() };
    await deps.boss.send(QUEUE, data, { retryLimit: 0, expireInSeconds: JOB_SECONDS }).catch(async (err: unknown) => {
      await failCopy(deps.pool, data, "The copy couldn't be started. Try again in an hour.");
      throw err;
    });
    return answer(c, claimed, base(c), 202);
  };
  app.options('/:code/copy', (c) => c.body(null, 204, { ...HEADERS, 'Access-Control-Allow-Methods': 'GET, POST' }));
  app.post('/:code/copy', async (c) => {
    const row = await find(c.req.param('code'));
    if (!row) return c.json({ statusCode: 404, message: 'Not found' }, 404, HEADERS);
    const refused = notReadable(row);
    if (refused) throw refused;
    return alreadyAsked(row) ? answer(c, row, base(c)) : ask(c, row);
  });
  app.get('/:code/copy', async (c) => {
    const row = await find(c.req.param('code'));
    if (!row || row.copy_status === null) return c.json({ statusCode: 404, message: 'Not found' }, 404, HEADERS);
    return answer(c, row, base(c));
  });
  return app;
}

interface CopyJob {
  id: string;
  base: string;
  /** When the copy was asked for (copy_requested): the job only changes that copy. */
  requested: string;
}

function failCopy(pool: Pool, job: CopyJob, message: string) {
  // Only a copy still being made fails: one already marked made (its answer lost) stays made.
  return pool.query('UPDATE prospect_demos SET copy_status = $2, copy_error = $3 WHERE id = $1 AND copy_requested = $4 AND copy_status = $5', [job.id, Status.Failed, message, job.requested, Status.Pending]);
}

interface CopyDeps {
  pool: Pool;
  provisioner: Provisioner;
  read: typeof readForCopy;
  readOptions: CopyReadOptions;
  files: CopyFilesOptions;
}

/** The pages' files, named for this run (copy-<run>-<hash>.<ext>). */
async function runFiles(pages: CopyRead['pages'], options: CopyFilesOptions, run: string) {
  const kept = await copyFiles(pages, options);
  const named = (name: string) => name.replace(/^copy-/, `copy-${run}-`);
  return { files: kept.files.map((f) => ({ ...f, name: named(f.name) })), map: Object.fromEntries(Object.entries(kept.map).map(([url, name]) => [url, named(name)])) };
}

/** The run's files, put under its own names; `staged` lists each one as it is sent, so a failed run can take them out. */
async function putRun(provisioner: Provisioner, code: string, files: { name: string; body: Uint8Array; type: string }[], staged: string[]) {
  for (const f of files) {
    staged.push(f.name);
    await provisioner.putProspectFile({ code, name: f.name, body: f.body, contentType: f.type });
  }
}

/** Whether the copy served now is this run's manifest; null when it can't be told. */
async function serving(pool: Pool, id: string, manifest: string): Promise<boolean | null> {
  try {
    return (await pool.query('SELECT 1 FROM prospect_demos WHERE id = $1 AND copy_file = $2', [id, manifest])).rowCount === 1;
  } catch {
    return null;
  }
}

/**
 * After a failed keep. Before the copy was marked made, the files sent so far have nothing naming them, so they go. Once
 * that step was sent, its outcome is unknown: a run whose manifest is served was kept (only its answer was lost) and
 * counts as made; otherwise its files stay, since the step may still have named them.
 */
async function reconcile({ pool, provisioner }: CopyDeps, row: CopyRow, manifest: string, staged: string[], err: unknown, marking: boolean) {
  if (!marking) {
    if (staged.length) await provisioner.deleteProspectFiles({ code: row.code, names: staged }).catch(() => {});
    throw err;
  }
  if (await serving(pool, row.id, manifest)) return { rowCount: 1 };
  throw err;
}

/**
 * Keeps a finished read: its files and manifest under this run's own names, then the copy marked made with its manifest
 * in one guarded step, so only the run the copy was asked for is ever served. The files of the copy it replaces go,
 * and a run that lost to a newer one, or stopped before it was served, takes its own files back out.
 */
async function keepCopy(deps: CopyDeps, job: CopyJob, row: CopyRow, copy: CopyRead) {
  const { pool, provisioner, files } = deps;
  const pages = Object.keys(copy.pages).length;
  if (!pages) return void (await failCopy(pool, job, "The website's pages couldn't be read for a copy. Try again in an hour."));
  const run = runOf(job.requested);
  const manifest = `copy-${run}.json`;
  const staged: string[] = [];
  let marking = false;
  let done;
  try {
    // The pages' files go with the copy: a demo in the visitor's browser may not download them from the website.
    const kept = await runFiles(copy.pages, files, run);
    const body = new TextEncoder().encode(JSON.stringify({ url: copy.url, pages: copy.pages, files: { base: `${job.base}/demos/prospects/${row.code}/files/`, map: kept.map } }));
    await putRun(provisioner, row.code, [...kept.files, { name: manifest, body, type: 'application/json' }], staged);
    marking = true;
    done = await pool.query(
      `UPDATE prospect_demos SET copy_status = $2, copy_error = NULL, copy_pages = $3, copy_file = $4,
              files = array(SELECT DISTINCT f FROM unnest(files || $5::text[]) f WHERE f NOT LIKE 'copy-%' OR f = ANY($5::text[]))
        WHERE id = $1 AND copy_requested = $6`,
      [row.id, Status.Done, pages, manifest, staged, job.requested],
    );
  } catch (err) {
    done = await reconcile(deps, row, manifest, staged, err, marking);
  }
  const gone = done.rowCount ? row.files.filter((n) => COPY_FILE_NAME.test(n) && !staged.includes(n)) : staged;
  if (gone.length) await provisioner.deleteProspectFiles({ code: row.code, names: gone });
}

/**
 * Reads the website with the credits held for it: the browser time they pay for (2 credits a minute) is a strict
 * budget, so pages under way stop when it runs out. What the read spent is settled even when it fails.
 */
async function readWithin(deps: CopyDeps, firecrawl: CopyFirecrawl, job: CopyJob, row: CopyRow & { website: string }, hold: CreditHold) {
  // Pages read so far, for the visitor watching the copy.
  const onPage = (n: number) => deps.pool.query('UPDATE prospect_demos SET copy_pages = $2 WHERE id = $1 AND copy_requested = $3', [row.id, n, job.requested]);
  let spent = 0;
  try {
    // The hold is marked spending just before Firecrawl is first asked for a browser, so a job that stops before then
    // leaves it unstarted (it goes back to the month when it expires). One that expired first spends nothing.
    const beforeSession = async () => {
      if (!(await startVisitorCredits(deps.pool, hold))) throw new Error('the credits held for this copy expired before it started');
    };
    const copy = await deps.read(firecrawl, pagesToCopy(row.brand, row.website), { ...deps.readOptions, budgetSeconds: hold.credits * 30, strictBudget: true, onPage, beforeSession });
    spent = copy.credits;
    return copy;
  } catch (err) {
    spent = (err as CopyReadError).partial?.credits ?? 0;
    throw err;
  } finally {
    await settleVisitorCredits(deps.pool, hold, spent);
  }
}

/** Makes one copy: holds the month's credits for it, reads the website and keeps what was read. */
async function makeCopy(deps: CopyDeps, firecrawl: CopyFirecrawl | undefined, job: CopyJob, row: CopyRow & { website: string }, perMonth: number) {
  if (!firecrawl) throw new Error('Firecrawl is not set up (FIRECRAWL_API_KEY)');
  const until = new Date(Date.parse(job.requested) + JOB_SECONDS * 1000);
  const hold = await holdVisitorCredits(deps.pool, row.id, { most: COPY_MAX_CREDITS, least: COPY_MIN_CREDITS, perMonth, until });
  if (!hold) return void (await failCopy(deps.pool, job, 'Website copies are used up for this month.'));
  await keepCopy(deps, job, row, await readWithin(deps, firecrawl, job, row, hold));
}

const failureOf = (err: unknown, website: string) =>
  err instanceof RefusedError ? `${new URL(website).hostname} turned the copy away. Try again later.` : "The website couldn't be copied. Try again in an hour.";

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
    files = { get: publicFetchUpTo(MAX_FILE + 1), maxFile: MAX_FILE },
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
  const deps: CopyDeps = { pool, provisioner, read, readOptions, files };
  await ensureQueue(boss, QUEUE, { retryLimit: 0, expireInSeconds: JOB_SECONDS, deleteAfterSeconds: 7 * 24 * 3600 });
  await boss.work(QUEUE, { includeMetadata: true, pollingIntervalSeconds, notifyPollingIntervalSeconds: NOTIFY_POLL_SECONDS, localConcurrency: 2 }, async ([job]: JobWithMetadata<CopyJob>[]) => {
    const { rows } = job
      ? await pool.query<CopyRow>('SELECT * FROM prospect_demos WHERE id = $1 AND copy_status = $2 AND copy_requested = $3', [job.data.id, Status.Pending, job.data.requested])
      : { rows: [] };
    const row = rows[0];
    if (!job || !row?.website) return;
    const website = row.website;
    await makeCopy(deps, firecrawl, job.data, { ...row, website }, creditsPerMonth()).catch(async (err: unknown) => {
      if (!(err instanceof RefusedError)) log.error(`visitor copy ${row.id} failed:`, err);
      await failCopy(pool, job.data, failureOf(err, website));
    });
  });
}
