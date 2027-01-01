// "A copy of my website": a website's pages read as blocks in Firecrawl's browser, for AnyPress Client's copy import on
// a store (or a demo on anypress.io/try). Firecrawl starts a browser session and the reader (src/copyread/reader.mjs)
// drives it over CDP with Playwright, so pages are loaded and tried in Firecrawl's browser, never from this server.
// Firecrawl bills each browser minute (2 credits a minute for code-only sessions); the credits come back on each
// session's close and are counted on the read.
import type { Firecrawl } from '@mendable/firecrawl-js';
import { chromium, type Browser, type BrowserContext } from 'playwright-core';
import { readPage, RefusedError, type PageTree } from './copyread/reader.mjs';

export { RefusedError };

export type CopyFirecrawl = Pick<Firecrawl, 'browser' | 'deleteBrowser'>;

/** A read of several pages: `pages` is keyed as the copy import expects (home, about, programs__ai). */
export interface CopyRead {
  url: string;
  pages: Record<string, PageTree>;
  /** Pages that could not be read, with the reason. */
  failed: { key: string; url: string; reason: string }[];
  /** Requests that went to the website (files given again from the read's own store not counted). */
  requests: number;
  /** Firecrawl credits the browser sessions cost. */
  credits: number;
}

export interface CopyReadOptions {
  /** Least time between two page loads, in ms (default 1500): a read is one slow visitor, never a burst. */
  paceMs?: number;
  /** Longest browser session, in seconds (Firecrawl allows 30 to 3600); a new session starts before it ends. */
  sessionSeconds?: number;
  /**
   * Browser time the read may take, in seconds, counted over every session as Firecrawl bills it: no page starts once it
   * is used, and with `strictBudget` the sessions are closed when it runs out, pages under way included.
   */
  budgetSeconds?: number;
  /** Close every session when the budget runs out instead of letting pages under way finish. */
  strictBudget?: boolean;
  /** Called as each page is read, with how many are read so far. A failure here never costs a page. */
  onPage?: (read: number) => unknown;
  /** Pages read at once in one session (default 3), each in its own tabs; loads are still paced across all of them. */
  pagesAtOnce?: number;
  /** Connects to the session's browser; tests pass their own. */
  connect?: (cdpUrl: string) => Promise<Browser>;
}

/** An error from a read, with what the read did and cost up to it (credits are billed either way). */
export type CopyReadError = Error & { partial?: CopyRead };

/** The key a page goes under: `home` for the home page, else its path with `/` as `__` (programs/ai: programs__ai). */
export function pageKey(url: string): string {
  const path = new URL(url).pathname.replace(/\/+$/, '').replace(/^\/+/, '');
  const part = (p: string) => {
    let word = p;
    try {
      word = decodeURIComponent(p);
    } catch {
      /* a stray % stays as it is */
    }
    return word.replace(/[^\p{L}\p{N}-]/gu, '-');
  };
  return path ? path.split('/').map(part).join('__') : 'home';
}

/** Each address's key, in order: one per page (the same path again is the same page), a taken key gets -2, -3... */
export function pageKeys(urls: string[]): (string | null)[] {
  const byKey = new Map<string, string>();
  const paths = new Set<string>();
  return urls.map((url) => {
    let path: string;
    let key: string;
    try {
      path = new URL(url).pathname.replace(/\/+$/, '');
      key = pageKey(url);
    } catch {
      return `page-${urls.indexOf(url) + 1}`;
    }
    if (paths.has(path)) return null;
    paths.add(path);
    for (let n = 2; byKey.has(key) && byKey.get(key) !== path; n++) key = `${pageKey(url)}-${n}`;
    byKey.set(key, path);
    return key;
  });
}

/** One load at a time, at least `ms` apart. */
export function pacer(ms: number): () => Promise<void> {
  let chain = Promise.resolve();
  let last = 0;
  return () => (chain = chain.then(async () => {
    const wait = last + ms - Date.now();
    if (wait > 0) await new Promise((ok) => setTimeout(ok, wait));
    last = Date.now();
  }));
}

/** Time a page may take before the session is swapped for a fresh one, so no page runs into the session's end. */
const PAGE_ROOM_MS = 15 * 60 * 1000;
/** What Firecrawl bills a browser minute, for a session whose bill could not be read back. */
const CREDITS_PER_MINUTE = 2;
/** Time a session may still bill after it is told to close: the longest close (three tries) and one check of the budget. */
const CLOSE_RESERVE_MS = 32_000;

/** Seconds Firecrawl bills a session for, in whole minutes; one not yet closed counts its close too. */
const billedSeconds = (s: { started: number; ended: number | null }, now: number) =>
  Math.ceil((s.ended === null ? now - s.started + CLOSE_RESERVE_MS : s.ended - s.started) / 60_000) * 60;

const reason = (err: unknown) => (err instanceof Error ? err.message.split('\n')[0]! : String(err));

/** The browser sessions of one read: opened, swapped near their end, and closed with their credits counted. */
function sessionsFor(firecrawl: CopyFirecrawl, out: CopyRead, sessionSeconds: number, connect: (cdpUrl: string) => Promise<Browser>) {
  const sessions: Session[] = [];
  // Sessions closing or closed: each bills until Firecrawl confirms it is gone (ended stays null until then).
  const closed: { started: number; ended: number | null }[] = [];
  let opening: Promise<Session> | null = null;
  let openingSince: number | null = null;
  let shut = false;
  /** Closes Firecrawl's session, asking again if it fails; a bill never read back is counted by its minutes. */
  const remove = async (id: string, record: { started: number; ended: number | null }) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const done = await firecrawl.deleteBrowser(id).catch(() => null);
      if (done) {
        record.ended = Date.now();
        return void (out.credits += done.creditsBilled ?? 0);
      }
      await new Promise((ok) => setTimeout(ok, 500 * (attempt + 1)));
    }
    record.ended = Date.now();
    out.credits += Math.ceil((record.ended - record.started) / 60_000) * CREDITS_PER_MINUTE;
    out.failed.push({ key: 'session', url: id, reason: "Firecrawl's browser session could not be closed; its cost was counted by its minutes" });
  };
  const closing = (started: number) => {
    const record = { started, ended: null };
    closed.push(record);
    return record;
  };
  // Closes under way, so the read waits for every bill however its session ended.
  const ending = new Set<Promise<void>>();
  const end = async (session: Session) => {
    if (!sessions.includes(session)) return;
    sessions.splice(sessions.indexOf(session), 1);
    const record = closing(session.started);
    const done = session.browser.close().catch(() => {}).then(() => remove(session.id, record));
    ending.add(done);
    await done;
  };
  const open = async (): Promise<Session> => {
    const started = Date.now();
    openingSince = started;
    const made = await firecrawl.browser({ ttl: sessionSeconds, activityTtl: 600 });
    if (!made.success || !made.id || !made.cdpUrl) throw new Error(`Firecrawl's browser did not start: ${made.error ?? 'no session'}`);
    const ends = made.expiresAt ? Date.parse(made.expiresAt) : started + sessionSeconds * 1000;
    let session: Session;
    try {
      const browser = await connect(made.cdpUrl);
      session = { id: made.id, browser, context: await browser.newContext({ viewport: { width: 1440, height: 900 } }), ends, started, busy: 0, retired: false };
    } catch (err) {
      await remove(made.id, closing(started));
      throw err;
    }
    sessions.push(session);
    // Shut while it opened: it closes at once and no page starts in it.
    if (shut) {
      await end(session);
      throw new Error('not read: out of time');
    }
    return session;
  };
  return {
    end,
    /** The session new pages start in: a fresh one once the current is near its end or broke (it closes when its pages finish). */
    async current(): Promise<Session> {
      const session = sessions.find((s) => !s.retired);
      if (session && session.ends - Date.now() >= PAGE_ROOM_MS && session.browser.isConnected()) return session;
      if (session) {
        session.retired = true;
        if (!session.busy) await end(session);
      }
      if (shut) throw new Error('not read: out of time');
      opening ??= open().finally(() => {
        opening = null;
        openingSince = null;
      });
      return opening;
    },
    /** Browser seconds billed so far, in whole minutes per session: open, opening, closing and closed. */
    used: () => {
      const now = Date.now();
      const live = [...closed, ...sessions.map((s) => ({ started: s.started, ended: null })), ...(openingSince === null ? [] : [{ started: openingSince, ended: null }])];
      return live.reduce((sum, s) => sum + billedSeconds(s, now), 0);
    },
    /** Closes every session and opens no more. */
    endAll: async () => {
      shut = true;
      await opening?.catch(() => {});
      for (const session of [...sessions]) await end(session);
      await Promise.all(ending);
    },
  };
}

type Outcome = CopyRead['failed'][number] | { key: string; tree: PageTree };

/**
 * Reads `urls` (pages of one website, the home page first) in Firecrawl's browser. A page the website turns away stops
 * the read (rate limit or challenge: reading on would make it worse); any other failure is listed and the read goes on.
 * A read that stops throws, with what it read and cost so far as the error's `partial`.
 */
export async function readForCopy(firecrawl: CopyFirecrawl, urls: string[], options: CopyReadOptions = {}): Promise<CopyRead> {
  const { paceMs = 1500, sessionSeconds = 3600, pagesAtOnce = 3 } = options;
  const out: CopyRead = { url: urls[0] ?? '', pages: {}, failed: [], requests: 0, credits: 0 };
  const counter = { asked: 0 };
  const sessions = sessionsFor(firecrawl, out, sessionSeconds, options.connect ?? ((cdpUrl: string) => chromium.connectOverCDP(cdpUrl)));
  const keys = pageKeys(urls);
  const budget = options.budgetSeconds ?? Infinity;
  const outcomes: Outcome[] = [];
  let next = 0;
  let stop: unknown = null;
  // Shared by every page under way: loads start one at a time, `paceMs` apart; none starts once the read has stopped.
  const paced = pacer(paceMs);
  const pace = async () => {
    if (stop !== null) throw stop;
    await paced();
    if (stop !== null) throw stop;
  };
  const strict = options.strictBudget && Number.isFinite(budget)
    ? setInterval(() => void (sessions.used() >= budget && sessions.endAll()), 1000)
    : null;

  const outOfTime = () => sessions.used() >= budget;
  /** A page that failed: a refusal stops the read (reading on would make it worse); a broken browser gets no more pages. */
  const failed = (session: Session, url: string, key: string, err: unknown): Outcome => {
    if (err instanceof RefusedError) stop ??= err;
    if (!session.browser.isConnected()) session.retired = true;
    return { key, url, reason: outOfTime() ? 'not read: out of time' : reason(err) };
  };
  const readIn = async (session: Session, url: string, key: string): Promise<Outcome> => {
    session.busy++;
    try {
      return { key, tree: await readPage(session.context, url, { counter, pace }) };
    } catch (err) {
      return failed(session, url, key, err);
    } finally {
      session.busy--;
      if (session.retired && !session.busy) await sessions.end(session);
    }
  };
  const readOne = async (url: string, key: string): Promise<Outcome> => {
    if (outOfTime()) return { key, url, reason: 'not read: out of time' };
    const session = await sessions.current().catch((err: unknown) => reason(err));
    if (typeof session === 'string') return { key, url, reason: session };
    // Opening a session takes time the budget pays for: look again before the page starts.
    if (outOfTime()) return { key, url, reason: 'not read: out of time' };
    return readIn(session, url, key);
  };
  const worker = async () => {
    while (stop === null && next < urls.length) {
      const at = next++;
      const key = keys[at];
      if (key === null || key === undefined) continue;
      outcomes[at] = await readOne(urls[at]!, key);
      const done = outcomes.filter((r) => r && 'tree' in r).length;
      // A progress note that throws, at once or later, never stops the read.
      if ('tree' in outcomes[at]!) await Promise.resolve().then(() => options.onPage?.(done)).catch(() => {});
    }
  };

  try {
    await Promise.all(Array.from({ length: Math.max(1, Math.min(pagesAtOnce, urls.length)) }, worker));
  } finally {
    if (strict) clearInterval(strict);
    await sessions.endAll();
    out.requests = counter.asked;
    // In the order asked, the home page first.
    for (const r of outcomes) {
      if (r && 'tree' in r) out.pages[r.key] = r.tree;
      else if (r) out.failed.push(r);
    }
  }
  if (stop !== null) throw Object.assign(stop as CopyReadError, { partial: out });
  return out;
}

interface Session {
  id: string;
  browser: Browser;
  context: BrowserContext;
  ends: number;
  /** When it was asked for: Firecrawl bills from then. */
  started: number;
  /** Pages under way in it. */
  busy: number;
  /** No new page starts in it; it closes once its pages finish. */
  retired: boolean;
}
