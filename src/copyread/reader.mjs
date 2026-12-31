// Reads one page of a website as a browser draws it and returns it as a tree of blocks, for "A copy of my website".
// Each element becomes a block that keeps the site's own classes. A plugin on the site type takes a piece when one fits
// (Lottie animation: AM LottiePlayer, form: Fluent Forms); WordPress's own blocks take the rest. Media is listed so the
// store's import (AnyPress Client) can put every file in the Media Library. Motion, switches, answers that open, windows
// and the phone menu are read by trying them on fresh loads of the page.
//
// It drives any Playwright browser: Firecrawl's browser over CDP in the API (src/copyread.ts), a local Chromium in tests.
// The functions passed to page.evaluate run in the page, so this file is plain JavaScript (src/copyread/reader.d.mts).

/** The website turned the read away (an error answer, a rate limit or a challenge page): nothing is copied from it. */
export class RefusedError extends Error {}

export async function readPage(context, URL_, { counter = { asked: 0 }, pace = () => Promise.resolve() } = {}) {
  // Every page the reader opens is a tab in one browser profile (`context`, shared by every page of a read), so the
  // website's files (scripts, styles, pictures) are fetched once and every later load (each button, tab and lesson
  // tried, and the next page) takes them from the browser's cache. Loads are paced, so a whole read looks like one slow
  // visitor. Requests are counted as they leave the browser.
  const opened = [];
  const browser = {
    newPage: async ({ viewport, reducedMotion = 'no-preference', blocked = [] } = {}) => {
      const page = await context.newPage();
      opened.push(page);
      if (viewport) await page.setViewportSize(viewport);
      await page.emulateMedia({ reducedMotion });
      const cdp = await context.newCDPSession(page);
      await cdp.send('Network.enable');
      // Blocked by the browser itself, not by routing (routing turns the cache off and sends every request through us).
      await cdp.send('Network.setBlockedURLs', { urls: [...PREFETCHES, ...blocked] });
      const cached = new Set();
      cdp.on('Network.requestServedFromCache', ({ requestId }) => cached.add(requestId));
      cdp.on('Network.responseReceived', ({ requestId, response }) => {
        if (cached.has(requestId) || response.fromDiskCache || response.fromServiceWorker || response.fromPrefetchCache || !/^https?:/.test(response.url)) return;
        counter.asked++;
      });
      return page;
    },
  };
  try {
    return await makeReader(URL_, pace)(browser);
  } finally {
    await Promise.all(opened.map((page) => page.close().catch(() => {})));
  }
}

/**
 * Pages a site fetches ahead in case the visitor clicks a link (Next.js asks for every link in view, `?_rsc=`, on each
 * load): a read never follows them, and they were most of the requests a read sent.
 */
const PREFETCHES = ['*?_rsc=*', '*&_rsc=*'];

/** The reader for one address: every helper below loads that address. */
function makeReader(URL_, pace) {
  async function open(browser, block = [], reducedMotion = 'no-preference') {
    // Loads that hold animations back block those files in the browser, so the cache stays on.
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion, blocked: block });
    const lotties = [];
    page.on('response', async (r) => {
      const u = r.url();
      if (!/json|lottie/.test(r.headers()['content-type'] || '') && !/\.(json|lottie)(\?|$)/.test(u)) return;
      try { const t = await r.text(); if (/"layers"\s*:/.test(t) && /"fr"\s*:/.test(t)) lotties.push(u); } catch { /* gone */ }
    });
    await load(page);
    for (let y = 0; y < 30000; y += 500) { await page.evaluate((v) => window.scrollTo(0, v), y); await page.waitForTimeout(60); }
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(1200);
    return { page, lotties };
  }

  // A stable path to an element, to find the same element on another load.
  const PATH = () => {
    window.__path = (el) => { const p = []; while (el && el !== document.body) { p.unshift([...el.parentElement.children].indexOf(el)); el = el.parentElement; } return p.join('.'); };
    // The same path with GSAP's pin wrappers left out, so a piece has one name at every screen width.
    window.__kids = (x) => [...x.children].map((c) => (c.classList.contains('pin-spacer') ? c.firstElementChild : c));
    window.__cpath = (el) => { const p = []; while (el && el !== document.body) { if (el.classList.contains('pin-spacer')) { el = el.parentElement; continue; } let par = el.parentElement; if (par.classList.contains('pin-spacer')) par = par.parentElement; p.unshift(window.__kids(par).indexOf(el)); el = par; } return p.join('.'); };
    window.__cat = (k) => (k === '' ? document.body : k.split('.').reduce((e, i) => e && window.__kids(e)[+i], document.body));
    window.__at = (p) => (p === '' ? document.body : p.split('.').reduce((e, i) => e && e.children[+i], document.body));
  };

  // What each element looks like (tag, classes, own words, picture, pressed or chosen), to see what a click changed.
  const sig = (page, skip) => page.evaluate((skip) => {
    const m = {};
    const walk = (el) => {
      for (const c of el.children) {
        if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'LINK'].includes(c.tagName) || c.tagName.toLowerCase() === 'svg') continue;
        const p = window.__path(c);
        if (skip.some((x) => p === x || p.startsWith(x + '.'))) continue;
        const own = [...c.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim();
        m[p] = [c.tagName, c.getAttribute('class') || '', own, c.getAttribute('src') || '', c.getAttribute('aria-pressed') || '', c.getAttribute('aria-selected') || '', c.hidden ? 1 : 0].join('|');
        walk(c);
      }
    };
    walk(document.body);
    return m;
  }, skip);
  const diff = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]);
  const lca = (paths) => { const parts = paths.map((p) => p.split('.')); let i = 0; while (parts.every((x) => x.length > i && x[i] === parts[0][i])) i++; return parts[0].slice(0, i).join('.'); };
  const inside = (p, outer) => p !== outer && p.startsWith(outer + '.');
  // A step: click the element at a path, or open the window at a path ("showModal:<path>") as its own link does at another width.
  const click = async (page, path) => { await page.evaluate((p) => { if (p.startsWith('showModal:')) window.__at(p.slice(10))?.showModal(); else window.__at(p)?.click(); }, path); await page.waitForTimeout(500); };

  // Load the live page; stop the whole read if the site refuses (rate limit or challenge page) rather than copy that page.
  async function load(page) {
    await pace();
    const r = await page.goto(URL_, { waitUntil: 'load', timeout: 90000 });
    if (!r || r.status() >= 400 || /cloudflare|attention required|just a moment/i.test(await page.title())) {
      throw new RefusedError(`The website refused the read (${r ? r.status() : 'no answer'}: ${await page.title()}).`);
    }
  }

  // A page opened at one width, as it first shows (no scrolling), for trying its controls.
  async function plain(browser, width) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    await load(page);
    await page.waitForTimeout(800);
    await page.evaluate(PATH);
    return page;
  }

  // Answers that open and close (questions and answers): which open as the page loads, from what screen width they all
  // start open, and the arrow picture that swaps when one opens.
  async function readExpands(browser) {
    const page = await plain(browser, 1440);
    const found = await page.evaluate(() => {
      const out = { buttons: {}, panels: {}, icons: {} };
      for (const b of document.querySelectorAll('main button[aria-controls][aria-expanded]')) {
        const t = document.getElementById(b.getAttribute('aria-controls'));
        if (!t || b.closest('nav,[role=dialog],dialog')) continue;
        out.buttons[window.__path(b)] = { id: t.id };
        out.panels[window.__path(t)] = { id: t.id };
      }
      return out;
    });
    await page.close();
    const paths = Object.keys(found.buttons);
    if (!paths.length) return found;
    const openAt = async (w) => { const p = await plain(browser, w); const v = await p.evaluate((x) => window.__at(x)?.getAttribute('aria-expanded') === 'true', paths[0]); await p.close(); return v; };
    const wide = await openAt(1440); const narrow = await openAt(390);
    let from = 0;
    if (wide && !narrow) { let lo = 390, hi = 1440; while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (await openAt(mid)) hi = mid; else lo = mid; } from = hi; }
    // The arrow: the picture in the button whose address changes when it opens (on a phone, where it shows).
    const phone = await plain(browser, 390);
    const before = await phone.evaluate((x) => [...window.__at(x).querySelectorAll('img')].map((i) => i.src), paths[0]);
    await click(phone, paths[0]);
    const after = await phone.evaluate((x) => [...window.__at(x).querySelectorAll('img')].map((i) => i.src), paths[0]);
    await phone.close();
    const at = before.findIndex((src, i) => src !== after[i]);
    const shut = at >= 0 ? (narrow ? after[at] : before[at]) : ''; const open = at >= 0 ? (narrow ? before[at] : after[at]) : '';
    for (const p of paths) Object.assign(found.buttons[p], { from, first: narrow && wide, iconShut: shut, iconOpen: open });
    for (const p of Object.keys(found.panels)) Object.assign(found.panels[p], { from, first: narrow && wide });
    if (at >= 0) for (const p of paths) found.icons[`${p}#${at}`] = true;
    return found;
  }

  // What moves while the page scrolls (GSAP and the like), at one screen width: pieces that fade or slide in when they
  // come into view (from and to, where on the screen it starts, delay, length and easing), and pinned scenes whose
  // pieces change with the scroll (the look of each piece at points through the scene).
  async function readMotion(browser, width) {
    const page = await plain(browser, width);
    const looks = () => page.evaluate(() => {
      const m = {};
      for (const e of document.body.querySelectorAll('*')) {
        const st = e.style;
        if (!(st.opacity || st.transform || st.filter || st.clipPath || st.visibility)) continue;
        if (e.classList.contains('pin-spacer') || e.closest('svg')) continue;
        m[window.__cpath(e)] = { opacity: st.opacity, transform: st.transform, filter: st.filter, clipPath: st.clipPath, visibility: st.visibility };
      }
      return m;
    });
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const pins = await page.evaluate(() => [...document.querySelectorAll('.pin-spacer')].map((sp) => ({ key: window.__cpath(sp.firstElementChild), top: sp.getBoundingClientRect().top + scrollY, h: sp.getBoundingClientRect().height, child: sp.firstElementChild.getBoundingClientRect().height })));
    const inPin = (k) => pins.some((p) => k === p.key || k.startsWith(p.key + '.'));
    const first = await looks();
    const H = await page.evaluate(() => document.documentElement.scrollHeight);
    // Pieces outside the pinned scenes: their look at every 60 px of scroll, once the scroll settles, against where the
    // piece's top is on the screen (1 = bottom edge, 0 = top edge), so the copy can follow the same scroll.
    const reveal = {}; let lag = 0;
    const outside = Object.keys(first).filter((k) => !inPin(k));
    for (let y = 0; y <= H && outside.length; y += 60) {
      await page.evaluate((v) => window.scrollTo(0, v), y);
      // The site eases each piece toward its place for a moment after the scroll (GSAP's scrub): wait until it settles,
      // and keep how long that took.
      const t0 = Date.now(); let prev = await looks(); let again = prev;
      for (let n = 0; n < 30; n++) { await page.waitForTimeout(100); again = await looks(); if (same(prev, again)) break; prev = again; }
      const took = Date.now() - t0 - 100; if (took > lag && took < 3000) lag = took;
      const tops = await page.evaluate((ks) => Object.fromEntries(ks.map((k) => { const e = window.__cat(k); return [k, e ? e.getBoundingClientRect().top / innerHeight : null]; })), outside);
      for (const k of outside) {
        if (!again[k] || tops[k] === null) continue;
        (reveal[k] = reveal[k] || []).push([Math.round(tops[k] * 1000) / 1000, again[k]]);
      }
    }
    for (const [k, f] of Object.entries(reveal)) {
      // Kept only where the look changes, with the points just around each change.
      if (f.every(([, v]) => same(v, f[0][1]))) { delete reveal[k]; continue; }
      f.sort((x, y) => x[0] - y[0]);
      reveal[k] = f.filter((x, i) => i === 0 || i === f.length - 1 || !same(x[1], f[i - 1][1]) || !same(x[1], f[i + 1][1]));
    }
    for (const k of Object.keys(reveal)) reveal[k] = { lag, f: reveal[k] };
    // Pinned scenes: the look of every moving piece at 25 points through the pin, each read once the scroll settles.
    const scenes = {};
    for (const p of pins) {
      const extra = p.h - p.child; const frames = {};
      for (let i = 0; i <= 24; i++) {
        await page.evaluate((v) => window.scrollTo(0, v), p.top + (extra * i) / 24); await page.waitForTimeout(i ? 700 : 1200);
        const l = await looks();
        for (const [k, v] of Object.entries(l)) if (k.startsWith(p.key + '.')) (frames[k] = frames[k] || []).push([i / 24, v]);
      }
      for (const [k, f] of Object.entries(frames)) if (f.every(([, v]) => same(v, f[0][1]))) delete frames[k];
      scenes[p.key] = { extra, frames, lag };
    }
    await page.close();
    return { reveal, scenes };
  }

  // Windows (dialogs) the page opens, such as a course preview: what opens each one (a link to a page under this one, or a
  // button marked as opening a window, found in any state of the page's switches), and inside each window the list that
  // picks what it shows (lessons), every state of it, and the other buttons that move between them (Next, Back).
  async function readDialogs(browser, switches) {
    const out = [];
    const routes = [[]];
    for (const g of switches.filter((x) => x.kind !== 'more')) g.buttons.forEach((b, k) => { if (k !== g.first) routes.push([b]); });
    const seen = new Set();
    for (const before of routes) {
      const page = await plain(browser, 1440);
      for (const c of before) await click(page, c);
      const cands = await page.evaluate(() => {
        const here = location.pathname.replace(/\/$/, '');
        return [...document.querySelectorAll('main a[href], main button[aria-haspopup=dialog]')].filter((e) => e.getBoundingClientRect().height > 0 && !e.closest('dialog') && (e.tagName === 'BUTTON' || new URL(e.href).pathname.startsWith(here + '/'))).map((e) => ({ path: window.__path(e), href: e.href || '' }));
      });
      await page.close();
      for (const c of cands) {
        if (c.href && seen.has(c.href)) continue;
        const p = await plain(browser, 1440);
        for (const b of before) await click(p, b);
        await click(p, c.path); await p.waitForTimeout(800);
        const opened = await p.evaluate(() => { const d = [...document.querySelectorAll('dialog')].find((x) => x.open); return d ? window.__path(d) : null; });
        const cls = opened ? await p.evaluate((x) => window.__at(x).className, opened) : '';
        if (!opened) { await p.close(); continue; }
        if (c.href) seen.add(c.href);
        const d = { id: `anypress-window-${out.length + 1}`, cls, path: opened, cpath: await p.evaluate((x) => window.__cpath(window.__at(x)), opened), before, opener: c.path, href: c.href, inState: before.length ? before[0] : null };
        // The list inside: buttons sharing the list that holds the one marked as current.
        const list = await p.evaluate((dp) => {
          const dlg = window.__at(dp);
          const cur = dlg.querySelector('button[aria-current], [role=tab][aria-selected=true], button[aria-pressed=true]');
          if (!cur) return null;
          const box = cur.closest('nav, ul, ol, aside, [role=tablist]') || cur.parentElement;
          const bs = [...box.querySelectorAll('button')].filter((b) => b.getBoundingClientRect().height > 0);
          return { buttons: bs.map((b) => window.__path(b)), first: bs.indexOf(cur), titles: bs.map((b) => b.textContent.trim()) };
        }, opened);
        await p.close();
        if (list && list.buttons.length > 1) {
          // The part each lesson changes, and the states.
          const changed = [];
          const base = await (async () => { const q = await plain(browser, 1440); for (const b of before) await click(q, b); await click(q, c.path); await q.waitForTimeout(600); const r = await sig(q, []); await q.close(); return r; })();
          for (const k of [1, list.buttons.length - 1]) {
            const q = await plain(browser, 1440); for (const b of before) await click(q, b); await click(q, c.path); await q.waitForTimeout(600);
            await click(q, list.buttons[k]); changed.push(...diff(base, await sig(q, []))); await q.close();
          }
          const inDlg = changed.filter((x) => x === opened || x.startsWith(opened + '.'));
          if (inDlg.length) {
            const region = lca([...inDlg, ...list.buttons]);
            d.lessons = { id: `${d.id}-lessons`, kind: 'lesson', buttons: list.buttons, first: Math.max(0, list.first), region, states: list.buttons.length, titles: list.titles };
          }
        }
        out.push(d);
      }
    }
    // The same window drawn again for another screen width (a phone layout of the same section): opened the way its link
    // opens it there, it gets the same lessons and is tied to the same links.
    const page2 = await plain(browser, 1440);
    const others = await page2.evaluate((known) => [...document.querySelectorAll('dialog')].map((d) => ({ path: window.__path(d), cpath: window.__cpath(d), cls: d.className })).filter((d) => !known.includes(d.cpath)), out.map((d) => d.cpath));
    await page2.close();
    for (const o of others) {
      const twin = out.find((d) => d.cls === o.cls && !d.twinOf);
      if (!twin) continue;
      const d = { id: `anypress-window-${out.length + 1}`, path: o.path, cpath: o.cpath, before: [], opener: `showModal:${o.path}`, href: '', group: twin.href, twinOf: twin.id, inState: null };
      out.push(d);
    }
    for (const d of out) d.group = d.group || d.href;
    return out;
  }

  // Controls that switch what a part of the page shows: tabs, pressed-button switches (prices per period, filters) and
  // buttons that show more. Each is clicked on the live page; the part it changes is the smallest piece holding every change.
  async function readSwitches(browser, skip) {
    const page = await plain(browser, 1440);
    const groups = await page.evaluate(() => {
      const P = window.__path; const shown = (e) => e.getBoundingClientRect().height > 0;
      const out = []; const used = new Set();
      for (const list of document.querySelectorAll('main [role=tablist]')) {
        const b = [...list.querySelectorAll('[role=tab]')]; if (b.length < 2) continue;
        b.forEach((x) => used.add(x));
        out.push({ kind: 'tab', buttons: b.map(P), first: Math.max(0, b.findIndex((x) => x.getAttribute('aria-selected') === 'true')) });
      }
      const by = new Map();
      for (const x of document.querySelectorAll('main [aria-pressed]')) { if (used.has(x) || x.closest('nav,form,dialog,[role=dialog]')) continue; by.set(x.parentElement, [...(by.get(x.parentElement) || []), x]); }
      for (const b of by.values()) { if (b.length < 2) continue; b.forEach((x) => used.add(x)); out.push({ kind: 'pressed', buttons: b.map(P), first: Math.max(0, b.findIndex((x) => x.getAttribute('aria-pressed') === 'true')) }); }
      for (const x of document.querySelectorAll('main button')) {
        if (used.has(x) || !shown(x) || x.type === 'submit' || x.closest('nav,form,dialog,[role=dialog]') || ['aria-expanded', 'aria-controls', 'aria-pressed', 'role', 'aria-haspopup', 'aria-current'].some((a) => x.hasAttribute(a))) continue;
        out.push({ kind: 'more', buttons: [P(x)], first: 0 });
      }
      return out;
    });
    const found = [];
    for (const [i, g] of groups.entries()) {
      await pace(); await page.reload({ waitUntil: 'load' }); await page.waitForTimeout(800); await page.evaluate(PATH);
      const base = await sig(page, skip); const changed = [];
      // Each button's look when it is the chosen one and when another is.
      const cls = (await page.evaluate((bs) => bs.map((b) => window.__at(b)?.getAttribute('class') || ''), g.buttons));
      const on = g.buttons.map(() => ''); const off = cls.slice();
      on[g.first] = cls[g.first];
      for (const k of g.kind === 'more' ? [0] : g.buttons.map((_, n) => n).filter((n) => n !== g.first)) {
        await click(page, g.buttons[k]);
        changed.push(...diff(base, await sig(page, skip)));
        if (g.kind === 'more') break;
        const now = await page.evaluate((bs) => bs.map((b) => window.__at(b)?.getAttribute('class') || ''), g.buttons);
        on[k] = now[k]; if (k !== g.first) off[g.first] = now[g.first];
      }
      // The part that changes: the smallest piece holding every change but the buttons' own look.
      const isBtn = (p) => g.buttons.some((b) => p === b || p.startsWith(b + '.'));
      const content = changed.filter((p) => !isBtn(p));
      if (!content.length) continue;
      let region = g.kind === 'more' ? lca([...content, ...g.buttons]) : lca(content);
      const holds = g.buttons.every((b) => inside(b, region));
      // Buttons near the part (in the same section) go inside it, so each state carries its own buttons.
      if (!holds) { const both = lca([...content, ...g.buttons]); if (both.split('.').length >= region.split('.').length - 1 && both.split('.').length >= 2) region = both; }
      // A switch that changes the whole page is left out.
      if (region === '') continue;
      const outside = !g.buttons.every((b) => inside(b, region));
      found.push({ ...g, id: `${g.kind}${i}`, region, states: g.kind === 'more' ? 2 : g.buttons.length, outside, on, off });
    }
    await page.close();
    // A "show more" in the same part a switch changes (filters and their list): one switch with both, each filter with its
    // list short and long.
    for (const m of found.filter((x) => x.kind === 'more')) {
      const host = found.find((x) => x !== m && x.kind !== 'more' && !x.more && (x.region === m.region || inside(m.region, x.region) || inside(x.region, m.region)));
      if (host) { host.more = m; m.merged = true; if (inside(host.region, m.region)) host.region = m.region; host.outside = !host.buttons.every((b) => inside(b, host.region)); }
    }
    return found.filter((x) => !x.merged);
  }


  // The phone menu as it shows once its button is tapped: the panel, its top row (name and close button), the items with
  // every dropdown opened, and what comes after the list (a call-to-action button, a note).
  async function readPhoneMenu(browser, desk, path) {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await load(page);
    await page.waitForTimeout(800);
    await page.evaluate(PATH);
    const label = await desk.evaluate((p) => { const el = p.split('.').reduce((n, i) => n.children[+i], document.body); return el.getAttribute('aria-label'); }, path);
    await page.click(`button[aria-label="${label}"]`);
    await page.waitForSelector('[role=dialog]', { timeout: 10000 });
    // Dropdowns may close each other, so each is opened and read on its own.
    const regions = {};
    for (const b of await page.$$('[role=dialog] button[aria-controls]')) {
      const id = await b.getAttribute('aria-controls');
      if ((await b.getAttribute('aria-expanded')) !== 'true') { await b.click(); await page.waitForTimeout(300); }
      regions[id] = await page.evaluate((id) => { const r = document.getElementById(id); if (!r) return null;
        return { className: r.getAttribute('class') || '', links: [...r.querySelectorAll('a[href]')].map((x) => ({ type: 'link', label: x.textContent.trim(), url: new URL(x.getAttribute('href'), location.href).href, liClass: x.parentElement.tagName === 'LI' ? x.parentElement.getAttribute('class') || '' : '', aClass: x.getAttribute('class') || '', newTab: x.target === '_blank', rel: x.getAttribute('rel') || '' })) }; }, id);
      await b.click(); await page.waitForTimeout(200);
    }
    const menu = await page.evaluate((regions) => {
      const abs = (u) => { try { return new URL(u, location.href).href; } catch { return u; } };
      const d = document.querySelector('[role=dialog]');
      const nav = d.querySelector('nav'); const ul = nav.querySelector('ul');
      const close = d.querySelector('button[aria-label*="lose" i]');
      const row = close && close.parentElement !== d ? close.parentElement : null;
      const brand = row && row.querySelector('a[href]');
      const img = (i) => (i ? { src: abs(i.getAttribute('src')), className: i.getAttribute('class') || '', width: i.getAttribute('width') || '', height: i.getAttribute('height') || '', alt: i.getAttribute('alt') || '' } : null);
      const images = [];
      const items = [...ul.children].map((li) => {
        const a = li.querySelector(':scope > a[href]'); const b = li.querySelector(':scope > button[aria-controls]');
        if (a) return { type: 'link', label: a.textContent.trim(), url: abs(a.getAttribute('href')), liClass: li.getAttribute('class') || '', aClass: a.getAttribute('class') || '', newTab: a.target === '_blank', rel: a.getAttribute('rel') || '' };
        const region = regions[b.getAttribute('aria-controls')];
        const chevron = img(b.querySelector('img')); if (chevron) { chevron.src = chevron.src.replace(/chevron-up/, 'chevron-down'); images.push(chevron.src); }
        return { type: 'submenu', label: b.textContent.trim(), liClass: li.getAttribute('class') || '', buttonClass: b.getAttribute('class') || '', chevron, outerClass: region ? region.className : '', children: region ? region.links : [] };
      });
      const closeImg = img(close && close.querySelector('img')); if (closeImg) images.push(closeImg.src);
      // What follows the list in the panel, as HTML with full addresses.
      const after = []; let n = nav.nextElementSibling;
      while (n) { const c = n.cloneNode(true); c.querySelectorAll('[href]').forEach((x) => x.setAttribute('href', abs(x.getAttribute('href')))); if (c.hasAttribute('href')) c.setAttribute('href', abs(c.getAttribute('href'))); after.push(c.outerHTML); n = n.nextElementSibling; }
      return { dialogClass: d.getAttribute('class') || '', label: d.getAttribute('aria-label') || '', navClass: nav.getAttribute('class') || '', navLabel: nav.getAttribute('aria-label') || '', ulClass: ul.getAttribute('class') || '',
        row: row ? { className: row.getAttribute('class') || '', brand: brand ? { text: brand.textContent.trim(), url: abs(brand.getAttribute('href')), className: brand.getAttribute('class') || '' } : null } : null,
        close: close ? { className: close.getAttribute('class') || '', label: close.getAttribute('aria-label'), img: closeImg } : null,
        items, after: after.join(''), images };
    }, regions);
    await page.close();
    return menu;
  }

    return async function readTree(browser) {
    const first = await open(browser);
    const files = [...new Set(first.lotties)];
    // Which box each animation plays in: load the page with only that animation allowed, see which box fills.
    const lottieAt = {};
    for (const file of files) {
      const { page } = await open(browser, files.filter((f) => f !== file));
      await page.evaluate(PATH);
      const paths = await page.evaluate(() => [...document.querySelectorAll('svg')].filter((s) => s.innerHTML.includes('__lottie_element')).map((s) => window.__path(s.parentElement)));
      for (const p of paths) lottieAt[p] = file;
      await page.close();
    }
    // What the site shows in each animation's place to visitors who turn motion off (often a finished still picture).
    const stillAt = {};
    if (Object.keys(lottieAt).length) {
      const { page: calm } = await open(browser, [], 'reduce');
      await calm.evaluate(PATH);
      Object.assign(stillAt, await calm.evaluate((paths) => {
        const at = (p) => p.split('.').reduce((e, i) => e && e.children[+i], document.body);
        const out = {};
        for (const p of paths) {
          // The animation's box, or the nearest box above it that still exists, holding a picture.
          for (let q = p.split('.'); q.length; q = q.slice(0, -1)) {
            const box = at(q.join('.'));
            const img = box && (box.tagName === 'IMG' ? box : box.querySelector('img'));
            if (img && !box.querySelector('svg [id^=__lottie]')) { out[p] = { src: img.currentSrc || img.src, alt: img.alt, className: img.getAttribute('class') || '', width: img.getAttribute('width'), height: img.getAttribute('height') }; break; }
            if (box && box.querySelectorAll('img, svg').length > 1) break;
          }
        }
        return out;
      }, Object.keys(lottieAt)));
      await calm.close();
    }
    const { page } = first;
    await page.evaluate(PATH);
    // Words that take turns in one place (a rotating headline): watch the page for 14 seconds and keep every element
    // whose child is swapped for another with different words, in the site's order and at its pace.
    const rotateAt = await page.evaluate(() => new Promise((done) => {
      const seen = new Map(); const t0 = performance.now();
      const mo = new MutationObserver((list) => {
        for (const m of list) {
          if (m.type !== 'childList' || m.target.nodeType !== 1 || m.target.closest('script,nav,[role=dialog],form')) continue;
          // The words the page opened with are the first ones taken away.
          for (const n of m.removedNodes) {
            if (n.nodeType !== 1 || !n.textContent.trim() || n.textContent.length > 80) continue;
            const key = window.__path(m.target);
            if (!seen.has(key)) seen.set(key, { className: n.getAttribute('class') || '', words: [n.textContent], times: [] });
          }
          for (const n of m.addedNodes) {
            if (n.nodeType !== 1 || !n.textContent.trim() || n.textContent.length > 80) continue;
            const key = window.__path(m.target);
            const r = seen.get(key) || { className: n.getAttribute('class') || '', words: [], times: [] };
            r.times.push(performance.now() - t0);
            if (!r.words.includes(n.textContent)) r.words.push(n.textContent);
            seen.set(key, r);
          }
        }
      });
      mo.observe(document.body, { subtree: true, childList: true });
      setTimeout(() => {
        mo.disconnect();
        const out = {};
        for (const [key, r] of seen) {
          if (r.words.length < 2 || r.times.length < 2) continue;
          const gaps = r.times.slice(1).map((t, i) => t - r.times[i]);
          out[key] = { className: r.className, words: r.words, ms: Math.round(gaps.reduce((a, b) => a + b, 0) / gaps.length) };
        }
        done(out);
      }, 14000);
    }));
    // The page (or one part of it, "only") as blocks. Parts that switch come back as markers, filled in below with one
    // copy of the part for each of its states.
    const READ = ([lottieAt, stillAt, rotateAt, regions, picks, expands, only, motion]) => {
      const INLINE = new Set(['A', 'SPAN', 'STRONG', 'EM', 'B', 'I', 'BR', 'CODE', 'SMALL', 'SUP', 'SUB', 'S', 'MARK', 'KBD', 'U', 'ABBR', 'TIME', 'WBR']);
      const GROUP = new Set(['DIV', 'SECTION', 'HEADER', 'FOOTER', 'ARTICLE', 'ASIDE', 'MAIN', 'NAV']);
      const SKIP = new Set(['SCRIPT', 'NOSCRIPT', 'STYLE', 'LINK', 'META', 'TEMPLATE', 'NEXT-ROUTE-ANNOUNCER']);
      const media = new Map();
      const left = [];
      const abs = (u) => { try { return new URL(u, location.href).href; } catch { return u; } };
      const want = (u, kind) => { const a = abs(u); if (!media.has(a)) media.set(a, kind); return a; };
      // Comments React leaves in the page go first, so nothing carries them.
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_COMMENT);
      const comments = []; while (walker.nextNode()) comments.push(walker.currentNode); comments.forEach((c) => c.remove());
      const inlineOnly = (el) => [...el.querySelectorAll('*')].every((n) => INLINE.has(n.tagName));
      const hasText = (el) => [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
      // Inline styles the site's script set while animating (GSAP) are left out; the rest stays.
      // A pinned section's own style is all GSAP's (position, size while pinned), so it keeps none.
      const style = (el) => (el.parentElement && el.parentElement.classList.contains('pin-spacer') ? '' : (el.getAttribute('style') || '')).split(';').map((s) => s.trim()).filter((s) => s && !/^(transform|translate|rotate|scale|opacity|visibility|will-change)\s*:/i.test(s)).join(';');
      const innerHTML = (el) => { const c = el.cloneNode(true); c.querySelectorAll('[href]').forEach((a) => a.setAttribute('href', abs(a.getAttribute('href'))));
        // The editor keeps no classes on a line break, so a break shown only at some widths goes inside a span that has them.
        c.querySelectorAll('br[class]').forEach((br) => { const s = document.createElement('span'); s.className = br.className; br.removeAttribute('class'); br.replaceWith(s); s.append(br); });
        return c.innerHTML; };
      // Class, id and other attributes, as a block keeps them.
      const common = (el, attrs, drop = []) => {
        const cls = (el.getAttribute('class') || '').trim().replace(/\s+/g, ' ');
        if (cls) attrs.className = cls;
        if (el.id && !/^_R_|^:r/.test(el.id)) attrs.anchor = el.id;
        const extra = {};
        for (const a of el.attributes) {
          if (['class', 'id', 'style', ...drop].includes(a.name)) continue;
          extra[a.name] = a.name === 'href' ? abs(a.value) : a.value;
        }
        const st = style(el);
        if (st) extra.style = st;
        if (Object.keys(extra).length) attrs.anypressAttrs = extra;
        return attrs;
      };
      const withTag = (attrs, tag) => ({ ...attrs, anypressAttrs: { ...(attrs.anypressAttrs || {}), tag } });
      const named = (attrs, name) => ({ ...attrs, metadata: { name } });
      const sectionName = (el) => {
        const h = el.querySelector('h1,h2,h3');
        const t = h ? h.textContent.trim().replace(/\s+/g, ' ') : '';
        return t ? (t.length > 40 ? t.slice(0, 38).trim() + '…' : t) : el.tagName === 'FOOTER' ? 'Footer' : el.tagName === 'HEADER' ? 'Header' : 'Section';
      };

      const menus = {};
      // The items of a menu: links, and dropdowns (a button and the panel it opens, with its heading and links).
      function readMenu(nav) {
        const link = (a, li) => {
          const sp = a.querySelectorAll(':scope > span');
          return { type: 'link', label: (sp.length === 2 ? sp[0] : a).textContent.trim(), description: sp.length === 2 ? sp[1].textContent.trim() : '', url: abs(a.getAttribute('href')),
            liClass: li ? li.getAttribute('class') || '' : '', aClass: a.getAttribute('class') || '', labelClass: sp.length === 2 ? sp[0].getAttribute('class') || '' : '', descClass: sp.length === 2 ? sp[1].getAttribute('class') || '' : '',
            newTab: a.target === '_blank', rel: a.getAttribute('rel') || '' };
        };
        const items = [];
        for (const c of nav.children) {
          const btn = c.matches('button[aria-controls]') ? c : c.querySelector(':scope > button[aria-controls]');
          const panel = btn && document.getElementById(btn.getAttribute('aria-controls'));
          if (panel) {
            const box = panel.children.length === 1 && panel.firstElementChild.querySelector('a') ? panel.firstElementChild : panel;
            const heading = [...box.children].find((x) => x.tagName !== 'A' && !x.querySelector('a') && x.textContent.trim());
            const text = btn.textContent.trim(); const m = text.match(/^(.*?)(\s*[^\p{L}\p{N}\s]+)$/u);
            items.push({ type: 'submenu', label: m ? m[1] : text, after: m ? m[2] : '', liClass: c === btn ? '' : c.getAttribute('class') || '', buttonClass: btn.getAttribute('class') || '',
              outerClass: panel.getAttribute('class') || '', boxClass: box === panel ? '' : box.getAttribute('class') || '',
              heading: heading ? { tag: heading.tagName.toLowerCase(), className: heading.getAttribute('class') || '', text: heading.textContent.trim() } : null,
              children: [...box.querySelectorAll('a[href]')].map((a) => link(a)) });
          } else if (c.tagName === 'A') items.push(link(c));
          else if (c.querySelector('a[href]')) items.push(link(c.querySelector('a[href]'), c));
        }
        return { navClass: nav.getAttribute('class') || '', label: nav.getAttribute('aria-label') || '', items };
      }

      function form(el) {
        const fields = [...el.querySelectorAll('input,textarea,select')].filter((i) => !['hidden', 'submit'].includes(i.type) && !i.classList.contains('hidden') && i.getAttribute('aria-hidden') !== 'true')
          .map((i) => ({ type: i.tagName === 'TEXTAREA' ? 'textarea' : i.type || 'text', name: i.name, label: (i.id && el.querySelector(`label[for="${CSS.escape(i.id)}"]`)?.textContent.trim()) || i.placeholder || i.name, placeholder: i.placeholder || '', required: i.required, className: i.getAttribute('class') || '' }));
        const button = el.querySelector('button[type=submit],button:not([type]),input[type=submit]');
        return { name: 'fluentfom/guten-block', form: { fields, submit: button ? { text: (button.value || button.textContent).trim(), className: button.getAttribute('class') || '' } : null, className: el.getAttribute('class') || '', row: (button && button.parentElement !== el ? button.parentElement.getAttribute('class') : el.getAttribute('class')) || '', turnstile: !!el.querySelector('[name="cf-turnstile-response"]'),
          // Cloudflare's check box: its light or dark look, as the page loaded it.
          turnstileTheme: ((performance.getEntriesByType('resource').map((r) => r.name).find((n) => /challenge-platform.*turnstile/.test(n)) || '').match(/\/(dark|light)\//) || [])[1] || 'auto' }, attrs: named({}, 'Form') };
      }

      // What the page's controls need on their block: the state a button picks, an answer's button and panel, its arrow.
      const decorate = (el, b) => {
        const one = Array.isArray(b) ? b[0] : b; if (!one) return b;
        const p = window.__path(el);
        const add = (k, v) => { one.attrs = one.attrs || {}; one.attrs.anypressAttrs = { ...(one.attrs.anypressAttrs || {}), [k]: v }; };
        if (picks[p]) add('pick', picks[p]);
        const dl = expands.dialogs || { byPath: {}, byHref: {} };
        if (el.tagName === 'DIALOG' && dl.byPath[window.__cpath(el)]) add('dialog', dl.byPath[window.__cpath(el)]);
        if (el.tagName === 'A' && dl.byHref[el.href]) add('opens', { group: dl.byHref[el.href] });
        const cp = window.__cpath(el);
        if (motion.reveal[cp]) add('reveal', motion.reveal[cp]);
        if (motion.frames[cp]) add('frames', motion.frames[cp]);
        if (expands.buttons[p]) add('expand', expands.buttons[p]);
        if (expands.panels[p]) add('panel', expands.panels[p]);
        if (el.tagName === 'IMG') {
          const btn = el.closest('button'); const bp = btn && window.__path(btn);
          if (bp && expands.icons[`${bp}#${[...btn.querySelectorAll('img')].indexOf(el)}`]) add('icon', true);
        }
        return b;
      };
      const block = (el, top = false, self = false) => {
        if (!self && el.nodeType === 1 && regions[window.__path(el)]) return { name: 'anypress/states', path: window.__path(el) };
        // A window drawn a second time for another layout is left out: its links open the one copied window.
        if (el.tagName === 'DIALOG' && (expands.dialogs || { byPath: {} }).byPath[window.__cpath(el)]?.drop) return null;
        return decorate(el, block0(el, top));
      };

      function block0(el, top = false) {
        const tag = el.tagName;
        if (SKIP.has(tag)) return null;
        if (el.classList && el.classList.contains('pin-spacer')) {
          const inner = [...el.children].map((c) => block(c, top)).flat().filter(Boolean);
          const scene = motion.scenes[window.__cpath(el.firstElementChild)];
          // A pinned scene: a box as tall as the scroll it takes, the section held in place inside it while its pieces move.
          return scene ? { name: 'core/group', attrs: { className: 'anypress-copy-pin', metadata: { name: 'Pinned scene' }, anypressAttrs: { pin: scene } }, inner } : inner;
        }
        const path = window.__path(el);
        if (lottieAt[path]) {
          const file = want(lottieAt[path], 'lottie');
          const anim = { name: 'gb/lottieplayer', attrs: named(common(el, { src: file, autoplay: true, loop: true, controls: false, objectFit: 'cover', renderer: 'svg' }), 'Animation') };
          const still = stillAt[path];
          if (!still) return anim;
          // Both, as on the site: the animation for most visitors, the still picture for visitors who turn motion off.
          anim.attrs.className = ((anim.attrs.className || '') + ' anypress-copy-motion').trim();
          const src = want(still.src, 'image');
          return [anim, { name: 'core/image', attrs: named(withTag({ url: src, alt: still.alt || '', className: (still.className + ' anypress-copy-still').trim() }, 'img'), 'Still picture') }];
        }
        // A form that only closes a window (method=dialog) stays a plain form; any other form is a Fluent Forms form.
        if (tag === 'FORM' && (el.getAttribute('method') || '').toLowerCase() !== 'dialog') return form(el);
        // A menu of dropdowns (buttons that open a panel): WordPress's Navigation block, its items in a menu of their own.
        if (tag === 'NAV' && !menus.desktop && el.querySelector('button[aria-controls]')) {
          menus.desktop = readMenu(el);
          return { name: 'core/navigation', attrs: named({ ref: 'menu:desktop', overlayMenu: 'never', submenuVisibility: 'hover', anypressAttrs: { menu: 'desktop', navClass: el.getAttribute('class') || '', label: el.getAttribute('aria-label') || '' } }, 'Menu') };
        }
        // The phone menu's button (its menu is only on the page once tapped): a Navigation block shown as that button.
        if (tag === 'BUTTON' && !menus.phonePath && /menu/i.test(el.getAttribute('aria-label') || '') && !el.hasAttribute('aria-controls')) {
          menus.phonePath = path;
          return { name: 'core/navigation', attrs: named({ ref: 'menu:phone', overlayMenu: 'always', submenuVisibility: 'click', hasIcon: true, anypressAttrs: { menu: 'phone', openButton: { className: el.getAttribute('class') || '', html: el.innerHTML, label: el.getAttribute('aria-label') } } }, 'Phone menu') };
        }
        const firstSrc = (set) => (set || '').split(',')[0].trim().split(/\s+/)[0];
        if (tag === 'IMG' && el.getAttribute('src')) {
          const inPicture = el.parentElement && el.parentElement.tagName === 'PICTURE';
          const src = want(inPicture ? (firstSrc(el.getAttribute('srcset')) || el.src) : (el.currentSrc || el.src), 'image');
          const attrs = withTag(common(el, { url: src, alt: el.getAttribute('alt') || '' }, ['src', 'srcset', 'sizes', 'alt', 'width', 'height', 'loading', 'decoding', 'fetchpriority', 'data-nimg']), 'img');
          if (inPicture) attrs.anypressSources = [...el.parentElement.querySelectorAll('source')].map((s) => ({ media: s.media, url: want(firstSrc(s.srcset) || s.src, 'image') }));
          return { name: 'core/image', attrs };
        }
        if (tag === 'PICTURE' && el.querySelector('img')) return block(el.querySelector('img'));
        if (tag === 'VIDEO') {
          const desktop = [...el.querySelectorAll('source')].map((s) => s.src).find((s) => /desktop/.test(s)) || el.currentSrc || el.src || el.querySelector('source')?.src;
          const attrs = common(el, { src: want(desktop, 'video'), autoplay: el.hasAttribute('autoplay'), loop: el.hasAttribute('loop'), muted: el.hasAttribute('muted') || el.muted, playsInline: el.hasAttribute('playsinline'), controls: el.hasAttribute('controls'), preload: el.getAttribute('preload') || 'metadata' }, ['src', 'autoplay', 'loop', 'muted', 'playsinline', 'controls', 'preload', 'poster']);
          if (el.getAttribute('poster')) attrs.poster = want(el.getAttribute('poster'), 'image');
          attrs.anypressSources = [...el.querySelectorAll('source')].map((s) => ({ media: s.media, type: s.type, url: want(s.src, 'video') }));
          return { name: 'core/video', attrs: named(withTag(attrs, 'video'), 'Background video') };
        }
        if (tag === 'svg' || tag === 'SVG') {
          const svg = el.outerHTML.includes('xmlns=') ? el.outerHTML : el.outerHTML.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"');
          const key = 'inline-svg:' + media.size;
          media.set(key, { kind: 'svg', svg });
          return { name: 'core/image', attrs: named(withTag(common(el, { url: key, alt: el.getAttribute('aria-label') || '' }, ['xmlns', 'viewBox', 'viewbox', 'fill', 'width', 'height', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'preserveAspectRatio']), 'img'), 'Drawing') };
        }
        // An empty piece (a spacer, a coloured overlay, a menu icon's bar) is an empty Paragraph with its own tag, so it keeps
        // its place on the page and shows as a blank line in the editor.
        if (!el.children.length && !el.textContent.trim() && !['IMG', 'VIDEO', 'BR', 'HR', 'INPUT'].includes(tag)) {
          return { name: 'core/paragraph', attrs: withTag(common(el, { content: '' }), tag.toLowerCase()) };
        }
        if (/^H[1-6]$/.test(tag) && inlineOnly(el)) {
          const attrs = common(el, { level: +tag[1], content: innerHTML(el) });
          if (rotateAt[path]) {
            // The words the page opens with, whatever turn the live page was on when read.
            const r = rotateAt[path]; const c = el.cloneNode(true);
            const sp = [...c.children].find((x) => (x.getAttribute('class') || '') === r.className);
            if (sp) { sp.textContent = r.words[0]; attrs.content = innerHTML(c); }
            attrs.anypressAttrs = { ...(attrs.anypressAttrs || {}), rotate: r };
          }
          return { name: 'core/heading', attrs };
        }
        if ((tag === 'UL' || tag === 'OL') && el.children.length && !hasText(el) && [...el.children].every((li) => li.tagName === 'LI' && inlineOnly(li))) {
          return { name: 'core/list', attrs: common(el, tag === 'OL' ? { ordered: true } : {}), inner: [...el.children].map((li) => ({ name: 'core/list-item', attrs: common(li, { content: innerHTML(li) }) })) };
        }
        const summary = el.firstElementChild;
        if (tag === 'DETAILS' && summary?.tagName === 'SUMMARY' && inlineOnly(summary)) {
          return { name: 'core/details', attrs: common(el, { summary: summary.innerHTML, showContent: el.open }, ['open']), inner: [...el.children].slice(1).map((c) => block(c)).flat().filter(Boolean) };
        }
        // A link or label with words only: a Paragraph whose own tag on the page is the link's or label's, so the words and
        // the link are edited in the editor as usual.
        if (tag === 'P' || (INLINE.has(tag) || tag === 'DIV' || tag === 'LABEL' || tag === 'BUTTON') && inlineOnly(el) && (hasText(el) || !el.children.length)) {
          if (tag === 'BUTTON') left.push({ what: 'Button that needs the site\'s script', text: el.textContent.trim().slice(0, 40) });
          if (tag === 'A' && inlineOnly(el)) {
            // The link itself stays a link inside the paragraph, so the editor's link tool edits it; the paragraph has no tag.
            return { name: 'core/paragraph', attrs: { content: el.outerHTML.replace(/href="([^"]*)"/, (m, h) => `href="${abs(h).replace(/"/g, '&quot;')}"`), anypressAttrs: { tag: '' } } };
          }
          if (inlineOnly(el)) {
            const attrs = common(el, { content: innerHTML(el) });
            return { name: 'core/paragraph', attrs: tag === 'P' ? attrs : withTag(attrs, tag.toLowerCase()) };
          }
        }
        // Anything holding other things is a Group with the same tag and classes; words between pieces are Paragraphs.
        const attrs = common(el, {});
        const t = tag.toLowerCase();
        const g = GROUP.has(tag) ? (tag !== 'DIV' ? { ...attrs, tagName: t } : attrs) : withTag(attrs, t);
        if (top) g.metadata = { name: sectionName(el) };
        if (tag === 'BUTTON') left.push({ what: 'Button that needs the site\'s script', text: (el.getAttribute('aria-label') || el.textContent).trim().slice(0, 40) });
        const inner = [];
        let run = [];
        const flush = () => {
          const html = run.map((n) => (n.nodeType === 3 ? n.textContent.replace(/&/g, '&amp;').replace(/</g, '&lt;') : n.outerHTML)).join('');
          if (html.trim()) inner.push({ name: 'core/paragraph', attrs: { content: html, anypressAttrs: { tag: '' } } });
          run = [];
        };
        for (const n of el.childNodes) {
          // An empty inline piece (a spacer, a menu icon's bar) would be dropped by the editor's text box, so it is its own empty Group.
          const empty = n.nodeType === 1 && !n.children.length && !n.textContent.trim() && !['IMG', 'BR'].includes(n.tagName);
          if (n.nodeType === 3 || (n.nodeType === 1 && !empty && INLINE.has(n.tagName) && inlineOnly(n) && n.tagName !== 'A')) run.push(n);
          else if (n.nodeType === 1) { flush(); const b = block(n); if (Array.isArray(b)) inner.push(...b); else if (b) inner.push(b); }
        }
        flush();
        return { name: 'core/group', attrs: { ...g, layout: { type: 'default' } }, inner };
      }
      const mediaList = () => [...media.entries()].map(([k, v]) => (typeof v === 'string' ? { url: k, kind: v } : { url: k, ...v }));
      if (only !== undefined && only !== null) return { blocks: [block(window.__at(only), false, true)].flat().filter(Boolean), media: mediaList() };
      const blocks = [...document.body.children].map((c) => block(c, true)).flat().filter(Boolean);
      return {
        url: location.href, title: document.title,
        css: [...document.querySelectorAll('link[rel=stylesheet]')].map((l) => l.href),
        bodyClass: document.body.getAttribute('class') || '', htmlClass: document.documentElement.getAttribute('class') || '',
        htmlStyle: document.documentElement.getAttribute('style') || '', lang: document.documentElement.lang,
        // The page's own search and sharing details: its description, site name, sharing picture and browser icon.
        head: (() => {
          const meta = (k) => document.querySelector(`meta[name="${k}"],meta[property="${k}"]`)?.getAttribute('content') || '';
          const og = meta('og:image'), icon = document.querySelector('link[rel~="icon"]')?.href || '';
          if (og) want(og, 'image');
          if (icon) want(icon, 'image');
          return { description: meta('description'), siteName: meta('og:site_name'), ogImage: og ? abs(og) : '', ogTitle: meta('og:title'), icon: icon ? abs(icon) : '' };
        })(),
        // Visit counting the site runs (Matomo, Google, Plausible, Fathom, Umami...): its own snippet, as it is on the site.
        analytics: [...document.scripts].filter((x) => !x.src && /_paq\.push|gtag\(|googletagmanager|plausible|fathom|umami|dataLayer\.push/.test(x.textContent) && !/__next_f/.test(x.textContent)).map((x) => x.textContent.trim()),
        blocks, menus, media: [...media.entries()].map(([k, v]) => (typeof v === 'string' ? { url: k, kind: v } : { url: k, ...v })), left,
      };
    };

    // Rotating words start where the page starts them, read before the first turn.
    if (Object.keys(rotateAt).length) {
      const p0 = await plain(browser, 1440);
      const now = await p0.evaluate((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => { const el = window.__at(k); const c = el && [...el.children].find((x) => (x.getAttribute('class') || '') === v.className); return [k, c ? c.textContent : '']; })), rotateAt);
      await p0.close();
      for (const [k, w] of Object.entries(now)) { const r = rotateAt[k]; const i = r.words.indexOf(w); if (i > 0) r.words = r.words.slice(i).concat(r.words.slice(0, i)); }
    }
    // What moves while scrolling, on a computer screen (d) and a phone (m).
    const motion = { reveal: {}, frames: {}, scenes: {} };
    for (const [w, at] of [[1440, 'd'], [390, 'm']]) {
      const r = await readMotion(browser, w);
      for (const [k, v] of Object.entries(r.reveal)) (motion.reveal[k] = motion.reveal[k] || {})[at] = v;
      for (const [k, sc] of Object.entries(r.scenes)) {
        (motion.scenes[k] = motion.scenes[k] || {})[at] = { extra: sc.extra, lag: sc.lag };
        for (const [fk, f] of Object.entries(sc.frames)) (motion.frames[fk] = motion.frames[fk] || {})[at] = f;
      }
    }
    // Answers that open and close, and the parts that switch, read on fresh loads of the live page.
    const skip = Object.keys(rotateAt);
    const expands = await readExpands(browser);
    const switches = await readSwitches(browser, skip);
    // Windows the page opens, and the lessons inside each: a switch of their own, reached by the clicks that open the window.
    const dialogs = await readDialogs(browser, switches);
    expands.dialogs = { byPath: Object.fromEntries(dialogs.map((d) => [d.cpath, d.twinOf ? { drop: true } : { id: d.id, group: d.group }])), byHref: Object.fromEntries(dialogs.filter((d) => d.href).map((d) => [d.href, d.group])) };
    for (const d of dialogs) if (d.lessons && !d.twinOf) switches.push({ ...d.lessons, pre: [d.opener], inState: d.inState });
    const extraMedia = [];
    for (const b of Object.values(expands.buttons)) for (const u of [b.iconShut, b.iconOpen]) if (u) extraMedia.push({ url: u, kind: 'image' });
    // Each state of a part: a fresh load, the clicks that lead to it, then the part read as blocks; a part inside it that
    // switches too (show more inside a filter) gets its own states for that state.
    const capture = async (g, before) => {
      const out = [];
      const innerAll = switches.filter((x) => x !== g && inside(x.region, g.region) && !switches.some((y) => y !== g && y !== x && inside(x.region, y.region) && inside(y.region, g.region)));
      // With a "show more" inside, each state comes twice (short, then long): state number = k * 2 + long.
      const div = g.more ? 2 : 1;
      for (let k = 0; k < g.states; k++) {
        for (let m = 0; m < div; m++) {
          const clicks = [...before, ...(g.pre || []), ...(g.kind === 'more' ? (k ? [g.buttons[0]] : []) : [g.buttons[k]])];
          // A part that only exists in one state (a window opened from one tab) is read in that state only.
          const inner = innerAll.filter((x) => !x.inState || x.inState === g.buttons[k]);
          const filled = {};
          for (const x of inner) filled[x.region] = await capture(x, clicks);
          const p = await plain(browser, 1440);
          for (const c of clicks) await click(p, c);
          if (m) {
            if (!(await p.evaluate((b) => !!window.__at(b) && window.__at(b).getBoundingClientRect().height > 0, g.more.buttons[0]))) { await p.close(); continue; }
            await click(p, g.more.buttons[0]);
          }
          const picks = {};
          if (!g.outside) g.buttons.forEach((b, n) => { picks[b] = { pick: (g.kind === 'more' ? 1 : n) * div }; });
          if (g.more && !m) picks[g.more.buttons[0]] = { pick: k * div + 1 };
          // Other buttons in a lesson that move to another lesson (Next, Back to the overview): the lesson they name, or the
          // one that is current after clicking them.
          if (g.kind === 'lesson') {
            // A window drawn for another layout can't show at this width: its buttons count whether they show or not.
            const others = await p.evaluate(([reg, list, all]) => [...window.__at(reg).querySelectorAll('button')].filter((b) => (all || b.getBoundingClientRect().height > 0) && b.type !== 'submit' && !list.includes(window.__path(b))).map((b) => ({ path: window.__path(b), text: b.textContent.trim() })), [g.region, g.buttons, !!g.twin]);
            for (const o of others) {
              let n = g.titles.map((t, i) => [t, i]).filter(([t]) => t && o.text.includes(t)).sort((a, b) => b[0].length - a[0].length)[0]?.[1];
              if (n === undefined) {
                const q = await plain(browser, 1440); for (const c of clicks) await click(q, c); await click(q, o.path);
                n = await q.evaluate((list) => list.findIndex((x) => window.__at(x)?.hasAttribute('aria-current')), g.buttons); await q.close();
              }
              if (n >= 0) picks[o.path] = { pick: n * div };
            }
            // A dropdown that picks the lesson (the phone layout): its choice follows the lesson shown, and choosing moves to it.
            const sels = await p.evaluate((reg) => [...window.__at(reg).querySelectorAll('select')].map((x) => ({ path: window.__path(x), n: x.options.length })), g.region);
            for (const x of sels) if (x.n === g.states) picks[x.path] = { choose: true, div };
          }
          const regions = Object.fromEntries(inner.map((x) => [x.region, true]));
          const r = await p.evaluate(READ, [lottieAt, stillAt, rotateAt, regions, picks, expands, g.region, motion]);
          await p.close();
          extraMedia.push(...r.media);
          const blocks = fill(r.blocks, filled);
          if (blocks[0]) blocks[0].attrs.anypressAttrs = { ...(blocks[0].attrs.anypressAttrs || {}), state: { group: g.id, k: k * div + m, first: g.first * div } };
          out.push(...blocks.slice(0, 1));
        }
      }
      return out;
    };
    const fill = (blocks, filled) => blocks.flatMap((b) => (b && b.name === 'anypress/states' ? (filled[b.path] || []) : [b && b.inner ? { ...b, inner: fill(b.inner, filled) } : b])).filter(Boolean);
    const top = switches.filter((x) => !switches.some((y) => y !== x && inside(x.region, y.region)));
    const filledTop = {};
    for (const g of top) filledTop[g.region] = await capture(g, []);
    // Buttons that sit outside the part they change: one set, each showing whether it is the chosen one.
    const outerPicks = {};
    for (const g of switches.filter((x) => x.outside)) {
      const div = g.more ? 2 : 1;
      const attr = g.kind === 'tab' ? 'aria-selected' : g.kind === 'pressed' ? 'aria-pressed' : '';
      g.buttons.forEach((b, n) => { outerPicks[b] = { pick: n * div, look: { group: g.id, first: g.first * div, div, on: g.on[n], off: g.off[n], attr } }; });
    }
    const tree = await page.evaluate(READ, [lottieAt, stillAt, rotateAt, Object.fromEntries(top.map((g) => [g.region, true])), outerPicks, expands, null, motion]);
    tree.blocks = fill(tree.blocks, filledTop);
    for (const m of extraMedia) if (!tree.media.some((x) => x.url === m.url)) tree.media.push(m);
    tree.motion = { reveal: Object.keys(motion.reveal).length, scenes: Object.keys(motion.scenes).length, frames: Object.keys(motion.frames).length };
    tree.switches = switches.map(({ id, kind, region, states, first, outside, more }) => ({ id, kind, region, states, first, outside, more: !!more }));
    if (tree.menus.phonePath) {
      tree.menus.phone = await readPhoneMenu(browser, page, tree.menus.phonePath);
      for (const u of tree.menus.phone.images) if (!tree.media.some((m) => m.url === u)) tree.media.push({ url: u, kind: 'image' });
    }
    return tree;
  };
}
