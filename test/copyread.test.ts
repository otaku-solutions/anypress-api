// The copy reader (src/copyread.ts) on a stand-in website in test/copyread/site, served here. A local Chromium stands in
// for Firecrawl's browser: the read connects to it over CDP, as it does to a Firecrawl session.
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser } from 'playwright-core';
import { pacer, pageKey, readForCopy, RefusedError, type CopyFirecrawl } from '../src/copyread.ts';

const SITE = new URL('./copyread/site/', import.meta.url);
const TYPES: Record<string, string> = { html: 'text/html', svg: 'image/svg+xml' };
// The site's stylesheet, served from here so the read lists it.
const STYLE = 'body { margin: 0; font-family: sans-serif; } .panel[hidden], .answer[hidden] { display: none; } .word { color: #b4235a; }';

let server: Server;
let base = '';
let chrome: Browser;
let cdpUrl = '';
/** Every request the stand-in website got. */
const asked: string[] = [];

beforeAll(async () => {
  server = createServer(async (req, res) => {
    asked.push(req.url ?? '/');
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    if (path === '/style.css') { res.writeHead(200, { 'content-type': 'text/css', 'cache-control': 'max-age=600' }).end(STYLE); return; }
    if (path === '/busy') { res.writeHead(429, { 'content-type': 'text/html' }).end('<title>Too many requests</title>'); return; }
    const file = path === '/' ? 'index.html' : path.slice(1);
    try {
      const body = await readFile(new URL(file, SITE));
      res.writeHead(200, { 'content-type': TYPES[file.split('.').pop() ?? ''] ?? 'application/octet-stream', 'cache-control': 'max-age=600' }).end(body);
    } catch {
      res.writeHead(404, { 'content-type': 'text/html' }).end('<title>Not found</title>');
    }
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const port = 9500 + Math.floor(Math.random() * 400);
  chrome = await chromium.launch({ args: [`--remote-debugging-port=${port}`] });
  cdpUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await chrome?.close();
  await new Promise((ok) => server?.close(ok));
});

/** Firecrawl's browser sessions, played by the local Chromium: each session costs 2 credits. */
function fakeFirecrawl() {
  const made: string[] = [];
  const deleted: string[] = [];
  const firecrawl: CopyFirecrawl = {
    browser: async (args) => {
      const id = `s${made.length + 1}`;
      made.push(id);
      return { success: true, id, cdpUrl, expiresAt: new Date(Date.now() + (args?.ttl ?? 600) * 1000).toISOString() };
    },
    deleteBrowser: async (id) => {
      deleted.push(id);
      return { success: true, creditsBilled: 2 };
    },
  };
  return { firecrawl, made, deleted };
}

const find = (blocks: any[], test: (b: any) => boolean): any[] =>
  blocks.flatMap((b) => (b ? [...(test(b) ? [b] : []), ...find(b.inner ?? [], test)] : []));

describe('page keys and pacing', () => {
  it('names pages as the copy import expects', () => {
    expect(pageKey('https://example.com/')).toBe('home');
    expect(pageKey('https://example.com/about/')).toBe('about');
    expect(pageKey('https://example.com/programs/ai')).toBe('programs__ai');
  });

  it('keeps page loads apart', async () => {
    const pace = pacer(120);
    const times: number[] = [];
    await Promise.all([1, 2, 3].map(() => pace().then(() => times.push(Date.now()))));
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(110);
    expect(times[2]! - times[1]!).toBeGreaterThanOrEqual(110);
  });
});

describe('reading a website for a copy', () => {
  it('reads each page as blocks in one browser session and closes it', { timeout: 240_000 }, async () => {
    const { firecrawl, made, deleted } = fakeFirecrawl();
    asked.length = 0;
    const read = await readForCopy(firecrawl, [`${base}/`, `${base}/about.html`], { paceMs: 50 });

    expect(read.failed).toEqual([]);
    expect(Object.keys(read.pages)).toEqual(['home', 'about-html']);
    expect(made).toEqual(['s1']);
    expect(deleted).toEqual(['s1']);
    expect(read.credits).toBe(2);
    expect(read.requests).toBeGreaterThan(0);
    // The page's link prefetches never reach the website, and its stylesheet comes from the browser's cache after the
    // first load, though the reader loads each page many times and reads two pages.
    expect(asked.filter((u) => u.includes('_rsc='))).toEqual([]);
    expect(asked.filter((u) => u === '/style.css')).toHaveLength(1);

    const home = read.pages.home!;
    expect(home.title).toBe('Harbor Lane Studio | Home');
    expect(home.css).toEqual([`${base}/style.css`]);
    expect((home.head as any).description).toBe('Design studio by the harbour.');
    // The menu with a dropdown, and the phone menu read once its button is tapped.
    const menus = home.menus as any;
    expect(menus.desktop.items.map((i: any) => i.type)).toEqual(['link', 'submenu']);
    expect(menus.desktop.items[1].children.map((c: any) => c.label)).toEqual(['Print', 'Web']);
    expect(menus.phone.items.map((i: any) => i.label)).toEqual(['About', 'Contact']);
    expect(find(home.blocks, (b) => b.name === 'core/navigation')).toHaveLength(2);
    // The rotating words, from the first one the page shows.
    const [h1] = find(home.blocks, (b) => b.name === 'core/heading' && b.attrs.level === 1);
    expect(h1.attrs.anypressAttrs.rotate.words).toEqual(['brands', 'websites', 'stories']);
    // Tabs: one copy of the part per tab, each picked by its button.
    expect((home.switches as any[]).map((s) => s.kind)).toContain('tab');
    const states = find(home.blocks, (b) => b.attrs?.anypressAttrs?.state);
    expect(states.map((b) => b.attrs.anypressAttrs.state.k)).toEqual([0, 1]);
    expect(JSON.stringify(states[1])).toContain('Websites and online shops.');
    // The answer that opens, and the course window its link opens.
    expect(find(home.blocks, (b) => b.attrs?.anypressAttrs?.expand)).toHaveLength(1);
    expect(find(home.blocks, (b) => b.attrs?.anypressAttrs?.dialog)).toHaveLength(1);
    expect(find(home.blocks, (b) => b.attrs?.anypressAttrs?.opens)).toHaveLength(1);
    // The sign-up form becomes a Fluent Forms form with its field; the window's close form stays a plain form.
    const forms = find(home.blocks, (b) => b.form);
    expect(forms).toHaveLength(1);
    expect(forms[0].form.fields).toEqual([expect.objectContaining({ type: 'email', name: 'email', label: 'Email', required: true })]);
    // Every picture is listed for the Media Library.
    expect(home.media).toContainEqual({ url: `${base}/hero.svg`, kind: 'image' });
    // No Custom HTML anywhere.
    expect(find(home.blocks, (b) => b.name === 'core/html')).toEqual([]);

    expect(find(read.pages['about-html']!.blocks, (b) => b.name === 'core/list')).toHaveLength(1);
  });

  it('stops at a page the website turns away, and still closes the session', { timeout: 60_000 }, async () => {
    const { firecrawl, deleted } = fakeFirecrawl();
    await expect(readForCopy(firecrawl, [`${base}/busy`, `${base}/about.html`], { paceMs: 0 })).rejects.toBeInstanceOf(RefusedError);
    expect(deleted).toEqual(['s1']);
  });

  it('lists a page that fails and reads on', { timeout: 120_000 }, async () => {
    const { firecrawl } = fakeFirecrawl();
    const read = await readForCopy(firecrawl, ['http://127.0.0.1:9/nothing', `${base}/about.html`], { paceMs: 0 });
    expect(read.failed.map((f) => f.key)).toEqual(['nothing']);
    expect(Object.keys(read.pages)).toEqual(['about-html']);
  });

  it('starts a fresh session when the current one is near its end', { timeout: 120_000 }, async () => {
    const { firecrawl, made, deleted } = fakeFirecrawl();
    // A 10-minute session leaves less room than a page may take, so each page (one at a time here) gets its own.
    const read = await readForCopy(firecrawl, [`${base}/about.html`, `${base}/about.html?again`], { paceMs: 0, sessionSeconds: 600, pagesAtOnce: 1 });
    expect(made).toEqual(['s1', 's2']);
    expect(deleted).toEqual(['s1', 's2']);
    expect(read.credits).toBe(4);
  });

  it('reads pages at once in one session, and answers them in the order asked', { timeout: 120_000 }, async () => {
    const { firecrawl, made } = fakeFirecrawl();
    const urls = [`${base}/about.html`, `${base}/about.html?b`, `${base}/about.html?c`];
    const seen: number[] = [];
    const read = await readForCopy(firecrawl, [`${base}/`, ...urls], { paceMs: 0, onPage: (n) => seen.push(n) });
    expect(made).toEqual(['s1']);
    // Told as each page is read, for the visitor watching.
    expect(seen.sort()).toEqual([1, 2, 3, 4]);
    expect(Object.keys(read.pages)).toEqual(['home', 'about-html']);
    expect(read.failed).toEqual([]);
  });

  it('starts no page once the time the credits pay for is used', async () => {
    const { firecrawl, made } = fakeFirecrawl();
    const read = await readForCopy(firecrawl, [`${base}/`, `${base}/about.html`], { budgetSeconds: 0 });
    expect(read.failed.map((f) => f.reason)).toEqual(['not read: out of time', 'not read: out of time']);
    expect(made).toEqual([]);
  });
});
