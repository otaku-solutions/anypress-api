// The copy reader (src/copyread.ts) on a stand-in website in test/copyread/site, served here. A local Chromium stands in
// for Firecrawl's browser: the read connects to it over CDP, as it does to a Firecrawl session.
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { chromium, type Browser } from 'playwright-core';
import { pacer, pageKey, pageKeys, readForCopy, RefusedError, type CopyFirecrawl, type CopyReadError } from '../src/copyread.ts';

const SITE = new URL('./copyread/site/', import.meta.url);
const TYPES: Record<string, string> = { html: 'text/html', svg: 'image/svg+xml', css: 'text/css', txt: 'text/plain' };

let server: Server;
let base = '';
let chrome: Browser;
let cdpUrl = '';
/** Every request the stand-in website got. */
const asked: string[] = [];
/** The page /held waits for until the test lets it go; `heldAsked` is kept when the browser asks for it. */
let release: () => void = () => {};
let heldAsked: () => void = () => {};

beforeAll(async () => {
  server = createServer(async (req, res) => {
    asked.push(req.url ?? '/');
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    // A website that turns the read away: always, or (strict.html) only on a reload of the page.
    const reload = /max-age=0/.test(String(req.headers['cache-control'] ?? ''));
    // An address that never answers: the connection is dropped.
    if (path === '/edge/dropped') { res.destroy(); return; }
    // A page that answers only when the test lets it.
    if (path === '/held') {
      heldAsked();
      await new Promise<void>((ok) => (release = ok));
      if (!res.destroyed) res.writeHead(200, { 'content-type': 'text/html' }).end('<title>Held</title>');
      return;
    }
    // An address that has moved: a redirect, then the answer, neither kept by the browser.
    if (path === '/moved') { res.writeHead(302, { location: '/moved-to', 'cache-control': 'no-store' }).end(); return; }
    if (path === '/moved-to') { res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' }).end('here'); return; }
    if (path === '/busy' || (path === '/strict.html' && reload)) { res.writeHead(429, { 'content-type': 'text/html' }).end('<title>Too many requests</title>'); return; }
    const file = path.endsWith('/') ? `${path.slice(1)}index.html` : path.slice(1);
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
    // A stray % stays; letters of any language stay.
    expect(pageKey('https://example.com/100%')).toBe('100-');
    expect(pageKey('https://example.com/%E4%BC%9A%E7%A4%BE')).toBe('会社');
  });

  it('gives every page its own key, and the same page asked twice one', () => {
    expect(pageKeys(['https://e.com/', 'https://e.com/home', 'https://e.com/a_b', 'https://e.com/a-b', 'https://e.com/a-b?x', 'https://e.com/a-b/'])).toEqual(['home', 'home-2', 'a-b', 'a-b-2', null, null]);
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
    const err = (await readForCopy(firecrawl, [`${base}/about.html`, `${base}/busy`], { paceMs: 0, pagesAtOnce: 1 }).catch((e) => e)) as CopyReadError;
    expect(err).toBeInstanceOf(RefusedError);
    expect(deleted).toEqual(['s1']);
    // What it read and cost before the refusal comes with it, so the credits are counted.
    expect(err.partial?.credits).toBe(2);
    expect(Object.keys(err.partial?.pages ?? {})).toEqual(['about-html']);
  });

  it('stops at a challenge page that answers 200', { timeout: 60_000 }, async () => {
    const { firecrawl } = fakeFirecrawl();
    await expect(readForCopy(firecrawl, [`${base}/challenge.html`], { paceMs: 0 })).rejects.toBeInstanceOf(RefusedError);
  });

  it('stops when a reload of the page is turned away', { timeout: 120_000 }, async () => {
    // Trying each switch reloads the page; a rate limit there stops the read like one on any other load.
    const { firecrawl } = fakeFirecrawl();
    await expect(readForCopy(firecrawl, [`${base}/strict.html`], { paceMs: 0 })).rejects.toBeInstanceOf(RefusedError);
  });

  it('reads controls that share a part, start open, hide by style or open windows', { timeout: 300_000 }, async () => {
    const { firecrawl } = fakeFirecrawl();
    asked.length = 0;
    const before = asked.length;
    const read = await readForCopy(firecrawl, [`${base}/edge/`], { paceMs: 0 });
    // A request that got no answer counts too (Chrome tries a dropped one again on its own, unseen, so the website may
    // get more than are counted); the popup's own loads are not the read's.
    const hits = asked.slice(before);
    const answered = hits.filter((u) => u !== '/edge/dropped' && u !== '/about.html?popup' && u !== '/style.css').length;
    expect(hits).toContain('/edge/dropped');
    expect(read.requests).toBeGreaterThan(answered);
    expect(read.failed).toEqual([]);
    const page = read.pages.edge!;
    const blocks = page.blocks as any[];
    // "Cloudflare" in a normal page's title is not a challenge.
    expect(page.title).toBe('Configure Cloudflare DNS | Harbor Lane');
    // Each answer keeps its own state as the page loads.
    expect(find(blocks, (b) => b.attrs?.anypressAttrs?.expand).map((b) => b.attrs.anypressAttrs.expand.first)).toEqual([true, false]);
    // A "show more" that shows its list with an inline display style.
    const switches = page.switches as any[];
    expect(switches.map((s) => s.kind)).toContain('more');
    // A plan switch and a period switch over one price: one part, every state of both kept.
    // A plan switch and a period switch over one price: one part with a state for every combination of both.
    const [plans] = switches.filter((s) => s.states === 4);
    expect(switches.filter((s) => s.states === 4)).toHaveLength(1);
    const combos = find(blocks, (b) => b.attrs?.anypressAttrs?.state?.group === plans.id);
    expect(combos.map((b) => b.attrs.anypressAttrs.state.k)).toEqual([0, 1, 2, 3]);
    expect(combos.map((b) => ['Basic, monthly', 'Basic, yearly', 'Pro, monthly', 'Pro, yearly'].find((t) => JSON.stringify(b).includes(t)))).toEqual(['Basic, monthly', 'Basic, yearly', 'Pro, monthly', 'Pro, yearly']);
    // A part shown by visibility alone is a "show more" too, beside the one shown by display.
    expect(switches.filter((s) => s.kind === 'more')).toHaveLength(2);
    // A drawing in each tab: two drawings, each named by its own content.
    const svgs = (page.media as any[]).filter((m) => m.kind === 'svg');
    expect(new Set(svgs.map((m) => m.url)).size).toBe(2);
    expect(new Set(find(blocks, (b) => String(b.attrs?.url ?? '').startsWith('inline-svg:')).map((b) => b.attrs.url))).toEqual(new Set(svgs.map((m) => m.url)));
    // A faint decoration keeps its constant opacity.
    expect(find(blocks, (b) => b.attrs?.className === 'glow')[0].attrs.anypressAttrs.style).toBe('opacity:0.3');
    // The window a link opens through a `?_rsc=` request; the link's prefetch stays blocked.
    // A window that opens only under the Pro plan is found from that state, once.
    expect(find(blocks, (b) => b.attrs?.anypressAttrs?.dialog)).toHaveLength(2);
    expect(JSON.stringify(blocks)).toContain('Pro lesson');
    expect(asked).toContain('/edge/rsc.txt?_rsc=click');
    expect(asked).not.toContain('/edge/rsc.txt?_rsc=prefetch');
    // Prefetches fired while the click's own request goes through stay blocked: another link's, the clicked link's own,
    // and one for a link the page added during the click.
    expect(asked).not.toContain('/edge/plain?_rsc=late');
    expect(asked).not.toContain('/edge/lesson?_rsc=own');
    expect(asked).not.toContain('/edge/added?_rsc=new');
    // Links tried for windows never load another page: not a plain link, not another website, not a full-load fallback.
    expect(asked.filter((u) => ['/edge/plain', '/edge/far', '/edge/lesson', '/edge/lesson-two'].includes(u))).toEqual([]);
    // A menu button that opens no window: the page is read, the phone menu is noted as left out.
    expect((page.menus as any).phone).toBeUndefined();
    expect((page.left as any[]).map((l) => l.what)).toContain('Phone menu of a kind the copy can\'t read');
    // The window the Share button opened is closed.
    const targets = (await (await fetch(`${cdpUrl}/json/list`)).json()) as { url: string }[];
    expect(targets.filter((t) => t.url.includes('popup'))).toEqual([]);
  });

  it('reads three switches over one part, and two switches with a "show more" or two, each part once', { timeout: 300_000 }, async () => {
    const { firecrawl } = fakeFirecrawl();
    const read = await readForCopy(firecrawl, [`${base}/switches.html`], { paceMs: 0 });
    expect(read.failed).toEqual([]);
    const page = read.pages["switches-html"]!;
    const blocks = page.blocks as any[];
    const switches = page.switches as any[];
    const states = (g: any) => find(blocks, (b) => b.attrs?.anypressAttrs?.state?.group === g.id).map((b) => b.attrs.anypressAttrs.state.k);
    // 2 x 3 x 2 is more combinations than kept: one state per button (7), each a valid click.
    const shirt = switches.filter((s) => s.states === 7);
    expect(shirt).toHaveLength(1);
    expect(states(shirt[0])).toEqual([0, 1, 2, 3, 4, 5, 6]);
    const prices = find(blocks, (b) => b.attrs?.anypressAttrs?.state?.group === shirt[0].id).map((b) => JSON.stringify(b).match(/(Red|Blue), (small|medium|large), (monthly|yearly)/)?.[0]);
    expect(new Set(prices)).toEqual(new Set(['Red, small, monthly', 'Blue, small, monthly', 'Red, medium, monthly', 'Red, large, monthly', 'Red, small, yearly']));
    // A filter, an order and a "show more" over one list: one part, a state per combination, each short and long.
    const stateBlocks = (g: any) => find(blocks, (b) => b.attrs?.anypressAttrs?.state?.group === g.id);
    const [work, team] = switches.filter((s) => s.more && s.states === 4);
    expect(switches.filter((s) => s.more && s.states === 4)).toHaveLength(2);
    expect(states(work)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    const lists = stateBlocks(work).map((b) => JSON.stringify(b).match(/(All|New), (oldest|newest) first/)?.[0]);
    expect(new Set(lists)).toEqual(new Set(['All, oldest first', 'New, oldest first', 'All, newest first', 'New, newest first']));
    // Each button keeps the other switch's pick: New, then Newest first, is "New, newest first".
    const listAt = Object.fromEntries(stateBlocks(work).map((b) => [b.attrs.anypressAttrs.state.k, JSON.stringify(b).match(/(All|New), (oldest|newest) first/)?.[0]]));
    const pickIn = (b: any, words: string) => find(b.inner || [], (x) => x.attrs?.anypressAttrs?.pick && JSON.stringify(x).includes(words))[0]?.attrs.anypressAttrs.pick.pick;
    const newOldest = stateBlocks(work).find((b) => b.attrs.anypressAttrs.state.k % 2 === 0 && listAt[b.attrs.anypressAttrs.state.k] === 'New, oldest first');
    expect(listAt[pickIn(newOldest, 'Newest first')]).toBe('New, newest first');
    expect(listAt[pickIn(newOldest, 'All')]).toBe('All, oldest first');
    // Two switches, each with its own "show more", over one list: one part (neither read over the other), and each
    // "show more" opens only its own list, as on the live page: per state, short, staff, guests, then both.
    expect(switches.filter((s) => s.region === team.region)).toHaveLength(1);
    expect(states(team)).toEqual([...Array(16).keys()]);
    const people = stateBlocks(team).map((b) => JSON.stringify(b).match(/(Staff|Guests), (A to Z|Z to A)/)?.[0]);
    expect(new Set(people)).toEqual(new Set(['Staff, A to Z', 'Guests, A to Z', 'Staff, Z to A', 'Guests, Z to A']));
    const shown = (b: any, list: string) => find([b], (x) => x.attrs?.className === list)[0]?.attrs.anypressAttrs?.style !== 'display:none';
    for (const b of stateBlocks(team)) {
      const open = b.attrs.anypressAttrs.state.k % 4;
      expect([shown(b, 'staff-extra'), shown(b, 'guest-extra')]).toEqual([(open & 1) > 0, (open & 2) > 0]);
    }
    const teamAt = (k: number) => stateBlocks(team).find((b) => b.attrs.anypressAttrs.state.k === k);
    // Each "show more" clicked on its own shows its list only; the other, clicked after it, shows both.
    expect(pickIn(teamAt(0), 'Show all staff')).toBe(1);
    expect(pickIn(teamAt(0), 'Show all guests')).toBe(2);
    expect([shown(teamAt(1), 'staff-extra'), shown(teamAt(1), 'guest-extra')]).toEqual([true, false]);
    expect([shown(teamAt(2), 'staff-extra'), shown(teamAt(2), 'guest-extra')]).toEqual([false, true]);
    expect(pickIn(teamAt(1), 'Show all guests')).toBe(3);
    expect(pickIn(teamAt(2), 'Show all staff')).toBe(3);
  });

  it('counts each redirect on the way to an answer', { timeout: 120_000 }, async () => {
    const { firecrawl } = fakeFirecrawl();
    const before = asked.length;
    const read = await readForCopy(firecrawl, [`${base}/moved.html`], { paceMs: 0 });
    const hits = asked.slice(before).filter((u) => u !== '/favicon.ico');
    expect(hits).toContain('/moved');
    expect(hits.filter((u) => u === '/moved')).toHaveLength(hits.filter((u) => u === '/moved-to').length);
    // Every request the website got is counted: the redirect and the answer it led to are two.
    expect(read.requests).toBe(hits.length);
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
    const read = await readForCopy(firecrawl, [`${base}/about.html`, `${base}/`], { paceMs: 0, sessionSeconds: 600, pagesAtOnce: 1 });
    expect(made).toEqual(['s1', 's2']);
    expect(deleted).toEqual(['s1', 's2']);
    expect(read.credits).toBe(4);
  });

  it('reads pages at once in one session, and answers them in the order asked', { timeout: 120_000 }, async () => {
    const { firecrawl, made } = fakeFirecrawl();
    const urls = [`${base}/about.html`, `${base}/about.html?b`, `${base}/about.html?c`];
    const seen: number[] = [];
    // A failed progress update costs no page.
    const onPage = (n: number) => (seen.push(n), Promise.reject(new Error('database busy')));
    const read = await readForCopy(firecrawl, [`${base}/`, ...urls], { paceMs: 0, onPage });
    expect(made).toEqual(['s1']);
    // Told as each page is read, for the visitor watching; the same page asked again is read once.
    expect(seen.sort()).toEqual([1, 2]);
    expect(Object.keys(read.pages)).toEqual(['home', 'about-html']);
    expect(read.failed).toEqual([]);
  });

  it('counts a session it could not close until Firecrawl would end it by itself', { timeout: 120_000 }, async () => {
    const { firecrawl } = fakeFirecrawl();
    firecrawl.deleteBrowser = async () => {
      throw new Error('Firecrawl is down');
    };
    const read = await readForCopy(firecrawl, [`${base}/about.html`], { paceMs: 0 });
    // Left open, it bills until its close and 2 idle minutes pass: 3 minutes at least, 2 credits each.
    expect(read.credits).toBeGreaterThanOrEqual(6);
    expect(read.credits).toBeLessThanOrEqual(8);
    expect(read.failed.map((f) => f.key)).toEqual(['session']);
  });

  it('opens no session when the budget has no room left for its idle end', { timeout: 120_000 }, async () => {
    const { firecrawl, made } = fakeFirecrawl();
    // Each page gets its own session (10-minute sessions); the first bills a minute, and a new one needs 3 (its minute,
    // or its idle end if its close failed): 200 seconds leave no room for it.
    const read = await readForCopy(firecrawl, [`${base}/about.html`, `${base}/`], { paceMs: 0, sessionSeconds: 600, pagesAtOnce: 1, budgetSeconds: 200 });
    expect(made).toEqual(['s1']);
    expect(Object.keys(read.pages)).toEqual(['about-html']);
    expect(read.failed.map((f) => f.reason)).toEqual(['not read: out of time']);
    expect(read.credits).toBe(2);
  });

  it('keeps a session whose close is never answered in the budget, and opens none beside it', { timeout: 120_000 }, async () => {
    const { firecrawl, made } = fakeFirecrawl();
    // Firecrawl never answers: each try gives up after its deadline, and the session counts until its idle end, 2
    // minutes after its close began: 3 minutes in all, which leave no room for a second in 5.
    firecrawl.deleteBrowser = () => new Promise(() => {});
    const began = Date.now();
    const read = await readForCopy(firecrawl, [`${base}/about.html`, `${base}/`], { paceMs: 0, sessionSeconds: 600, pagesAtOnce: 1, budgetSeconds: 300 });
    expect(made).toEqual(['s1']);
    expect(read.credits).toBe(6);
    expect(read.failed.map((f) => f.reason)).toContain('not read: out of time');
    // The close gave up within the time the budget keeps for it.
    expect(Date.now() - began).toBeLessThan(120_000);
  });

  it('closes the sessions when a strict budget runs out, pages under way included', { timeout: 120_000 }, async () => {
    const { firecrawl, deleted } = fakeFirecrawl();
    const before = asked.length;
    const read = await readForCopy(firecrawl, [`${base}/`], { paceMs: 0, budgetSeconds: 180, strictBudget: true });
    expect(read.pages).toEqual({});
    expect(read.failed.map((f) => f.reason)).toEqual(['not read: out of time']);
    expect(deleted).toEqual(['s1']);
    // The minute the session bills is counted as soon as it opens, so no page started in it.
    expect(asked.length).toBe(before);
  });

  it('closes a session whose browser is still connecting when a strict budget runs out', { timeout: 120_000 }, async () => {
    const { firecrawl, deleted } = fakeFirecrawl();
    const remove = firecrawl.deleteBrowser;
    let deletedAt = 0;
    firecrawl.deleteBrowser = async (id) => ((deletedAt = Date.now()), remove(id));
    let connectedAt = 0;
    const connect = async (url: string) => {
      await new Promise((ok) => setTimeout(ok, 5000));
      connectedAt = Date.now();
      return chromium.connectOverCDP(url);
    };
    const read = await readForCopy(firecrawl, [`${base}/`], { paceMs: 0, budgetSeconds: 180, strictBudget: true, connect });
    expect(read.pages).toEqual({});
    // Closed once, at Firecrawl, before its browser finished connecting.
    expect(deleted).toEqual(['s1']);
    expect(deletedAt).toBeLessThan(connectedAt);
  });

  it('closes a session once when a strict budget runs out while its browser context is made', { timeout: 120_000 }, async () => {
    const { firecrawl, deleted } = fakeFirecrawl();
    let contextAt = 0;
    const connect = async (url: string) => {
      const browser = await chromium.connectOverCDP(url);
      const newContext = browser.newContext.bind(browser);
      browser.newContext = async (options) => {
        await new Promise((ok) => setTimeout(ok, 5000));
        contextAt = Date.now();
        return newContext(options);
      };
      return browser;
    };
    const read = await readForCopy(firecrawl, [`${base}/`], { paceMs: 0, budgetSeconds: 180, strictBudget: true, connect });
    expect(contextAt).toBeGreaterThan(0);
    expect(read.pages).toEqual({});
    // One close and one bill for the one session.
    expect(deleted).toEqual(['s1']);
    expect(read.credits).toBe(2);
  });

  it('counts a session it could not close inside the credits of its idle end', { timeout: 120_000 }, async () => {
    const { firecrawl } = fakeFirecrawl();
    firecrawl.deleteBrowser = async () => {
      throw new Error('Firecrawl is down');
    };
    const read = await readForCopy(firecrawl, [`${base}/`, `${base}/about.html`], { paceMs: 0, budgetSeconds: 180, strictBudget: true });
    // No page starts; the session counts until Firecrawl ends it, idle for 2 minutes after its close.
    expect(read.credits).toBe(6);
    expect(read.failed.filter((f) => f.key !== 'session').map((f) => f.reason)).toEqual(['not read: out of time', 'not read: out of time']);
  });

  it('opens no session beside one whose close is unanswered, with pages read at once', { timeout: 120_000 }, async () => {
    const { firecrawl, made } = fakeFirecrawl();
    firecrawl.deleteBrowser = async () => {
      throw new Error('Firecrawl is down');
    };
    // 10-minute sessions: each page wants a fresh one. The first, closing unconfirmed, may bill 3 minutes, so a second
    // would pass 5 minutes; neither worker opens it.
    const urls = [`${base}/`, `${base}/about.html`, `${base}/switches.html`, `${base}/moved.html`];
    const read = await readForCopy(firecrawl, urls, { paceMs: 0, sessionSeconds: 600, pagesAtOnce: 2, budgetSeconds: 300 });
    expect(made).toEqual(['s1']);
    expect(read.credits).toBeLessThanOrEqual(10);
    expect(read.failed.map((f) => f.reason)).toContain('not read: out of time');
  });

  it('stays inside the held credits when a strict budget runs out and the close fails', { timeout: 120_000 }, async () => {
    const { firecrawl, made } = fakeFirecrawl();
    let closeAsked = 0;
    firecrawl.deleteBrowser = async () => {
      closeAsked ||= Date.now();
      throw new Error('Firecrawl is down');
    };
    // The clock jumps 400 seconds once the page is under way (held by the website), so the strict budget runs out
    // while the page is still loading.
    const realNow = Date.now.bind(Date);
    let offset = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);
    const asked = new Promise<void>((ok) => (heldAsked = ok));
    let released = 0;
    void asked.then(() => {
      offset = 400_000;
      // Let the page go only after the read has started closing its session.
      const wait = setInterval(() => {
        if (!closeAsked) return;
        clearInterval(wait);
        released = Date.now();
        release();
      }, 100);
    });
    try {
      // A copy's least hold, 20 credits: 600 browser seconds. The session is closed while its idle end still fits.
      const read = await readForCopy(firecrawl, [`${base}/held`, `${base}/about.html`], { paceMs: 0, budgetSeconds: 600, strictBudget: true, pagesAtOnce: 1 });
      expect(made).toEqual(['s1']);
      // The budget's cutoff closed the session while the page was still held, not the read finishing.
      expect(closeAsked).toBeGreaterThan(0);
      expect(released === 0 || closeAsked <= released).toBe(true);
      expect(read.pages).toEqual({});
      expect(read.failed.filter((f) => f.key !== 'session').map((f) => f.reason)).toEqual(['not read: out of time', 'not read: out of time']);
      expect(read.credits).toBeGreaterThan(0);
      expect(read.credits).toBeLessThanOrEqual(20);
    } finally {
      clock.mockRestore();
      release();
    }
  });

  it('counts a session whose create answer was lost, never as free', { timeout: 60_000 }, async () => {
    const { firecrawl } = fakeFirecrawl();
    let asks = 0;
    firecrawl.browser = async () => {
      asks++;
      throw new Error('socket hang up');
    };
    const read = await readForCopy(firecrawl, [`${base}/`], { paceMs: 0, budgetSeconds: 600, strictBudget: true });
    expect(asks).toBe(1);
    // Firecrawl may have started it: it counts until its idle end, 3 minutes, 2 credits each.
    expect(read.credits).toBe(6);
    expect(read.failed.map((f) => f.key).sort()).toEqual(['home', 'session']);
    expect(read.pages).toEqual({});
  });

  it('counts nothing for a session Firecrawl refused with a status', { timeout: 60_000 }, async () => {
    const { firecrawl } = fakeFirecrawl();
    let asks = 0;
    firecrawl.browser = async () => {
      asks++;
      // What SDK 4.61.0 throws for a 4xx answer: an SdkError carrying the status.
      throw Object.assign(new Error('Unauthorized'), { status: 401 });
    };
    const read = await readForCopy(firecrawl, [`${base}/`, `${base}/about.html`], { paceMs: 0, budgetSeconds: 600, strictBudget: true, pagesAtOnce: 1 });
    expect(asks).toBe(2);
    expect(read.credits).toBe(0);
    expect(read.failed.map((f) => f.key)).toEqual(['home', 'about-html']);
    // A 5xx leaves it unknown whether a session started: it still counts until its idle end.
    firecrawl.browser = async () => {
      throw Object.assign(new Error('Bad gateway'), { status: 502 });
    };
    const unsure = await readForCopy(firecrawl, [`${base}/`], { paceMs: 0, budgetSeconds: 600, strictBudget: true });
    expect(unsure.credits).toBe(6);
  });

  it('asks for no session when a strict budget runs out while the check before it waits', { timeout: 60_000 }, async () => {
    const { firecrawl, made } = fakeFirecrawl();
    let checked = 0;
    const beforeSession = async () => {
      await new Promise((ok) => setTimeout(ok, 3000));
      checked = Date.now();
    };
    const read = await readForCopy(firecrawl, [`${base}/`], { paceMs: 0, budgetSeconds: 180, strictBudget: true, beforeSession });
    expect(checked).toBeGreaterThan(0);
    expect(made).toEqual([]);
    expect(read.credits).toBe(0);
    expect(read.failed.map((f) => f.reason)).toEqual(['not read: out of time']);
  });

  it('asks Firecrawl for nothing when the copy may not start', { timeout: 60_000 }, async () => {
    const { firecrawl, made } = fakeFirecrawl();
    let asks = 0;
    const beforeSession = async () => {
      asks++;
      throw new Error('the credits held for this copy expired before it started');
    };
    const read = await readForCopy(firecrawl, [`${base}/`, `${base}/about.html`], { paceMs: 0, beforeSession });
    expect(made).toEqual([]);
    expect(asks).toBe(1);
    expect(read.credits).toBe(0);
    expect(read.failed.map((f) => f.reason)).toEqual(['the credits held for this copy expired before it started', 'the credits held for this copy expired before it started']);
  });

  it('reads on when the progress note throws at once', { timeout: 120_000 }, async () => {
    const { firecrawl } = fakeFirecrawl();
    const onPage = () => {
      throw new Error('database busy');
    };
    const read = await readForCopy(firecrawl, [`${base}/`, `${base}/about.html`], { paceMs: 0, onPage });
    expect(Object.keys(read.pages)).toEqual(['home', 'about-html']);
  });

  it('starts no page once the time the credits pay for is used', async () => {
    const { firecrawl, made } = fakeFirecrawl();
    const read = await readForCopy(firecrawl, [`${base}/`, `${base}/about.html`], { budgetSeconds: 0 });
    expect(read.failed.map((f) => f.reason)).toEqual(['not read: out of time', 'not read: out of time']);
    expect(made).toEqual([]);
  });
});
