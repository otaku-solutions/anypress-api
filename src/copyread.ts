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
  /** Browser time the read may take, in seconds: no page is started after it (the page under way finishes). */
  budgetSeconds?: number;
  /** Connects to the session's browser; tests pass their own. */
  connect?: (cdpUrl: string) => Promise<Browser>;
}

/** The key a page goes under: `home` for the home page, else its path with `/` as `__` (programs/ai: programs__ai). */
export function pageKey(url: string): string {
  const path = new URL(url).pathname.replace(/\/+$/, '').replace(/^\/+/, '');
  return path ? path.split('/').map((p) => decodeURIComponent(p).replace(/[^a-zA-Z0-9-]/g, '-')).join('__') : 'home';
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

/**
 * Reads `urls` (pages of one website, the home page first) in Firecrawl's browser. A page the website turns away stops
 * the read (rate limit or challenge: reading on would make it worse); any other failure is listed and the read goes on.
 */
export async function readForCopy(firecrawl: CopyFirecrawl, urls: string[], options: CopyReadOptions = {}): Promise<CopyRead> {
  const { paceMs = 1500, sessionSeconds = 3600 } = options;
  const connect = options.connect ?? ((cdpUrl: string) => chromium.connectOverCDP(cdpUrl));
  const out: CopyRead = { url: urls[0] ?? '', pages: {}, failed: [], requests: 0, credits: 0 };
  const counter = { asked: 0 };
  const pace = pacer(paceMs);
  const deadline = options.budgetSeconds === undefined ? Infinity : Date.now() + options.budgetSeconds * 1000;
  // In an object, so TypeScript follows the changes made inside the helpers.
  const live: { session: { id: string; browser: Browser; context: BrowserContext; ends: number } | null } = { session: null };

  const close = async () => {
    if (!live.session) return;
    const { id, browser } = live.session;
    live.session = null;
    await browser.close().catch(() => {});
    const done = await firecrawl.deleteBrowser(id).catch(() => null);
    out.credits += done?.creditsBilled ?? 0;
  };
  const open = async () => {
    const made = await firecrawl.browser({ ttl: sessionSeconds, activityTtl: 600 });
    if (!made.success || !made.id || !made.cdpUrl) throw new Error(`Firecrawl's browser did not start: ${made.error ?? 'no session'}`);
    const ends = made.expiresAt ? Date.parse(made.expiresAt) : Date.now() + sessionSeconds * 1000;
    try {
      const browser = await connect(made.cdpUrl);
      live.session = { id: made.id, browser, context: await browser.newContext({ viewport: { width: 1440, height: 900 } }), ends };
    } catch (err) {
      await firecrawl.deleteBrowser(made.id).catch(() => null);
      throw err;
    }
    return live.session;
  };

  try {
    for (const url of urls) {
      const key = pageKey(url);
      if (Date.now() >= deadline) {
        out.failed.push({ key, url, reason: 'not read: out of time' });
        continue;
      }
      if (live.session && live.session.ends - Date.now() < PAGE_ROOM_MS) await close();
      const { browser, context } = live.session ?? (await open());
      try {
        out.pages[key] = await readPage(context, url, { counter, pace });
      } catch (err) {
        if (err instanceof RefusedError) throw err;
        out.failed.push({ key, url, reason: err instanceof Error ? err.message.split('\n')[0]! : String(err) });
        // A browser that broke mid-page is not trusted with the next one.
        if (!browser.isConnected()) await close();
      }
    }
  } finally {
    await close();
    out.requests = counter.asked;
  }
  return out;
}
