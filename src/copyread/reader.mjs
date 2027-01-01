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
      blocking.set(page, { cdp, urls: [...PREFETCHES, ...blocked], rest: blocked });
      // A window the site opens (window.open) is closed at once: the read never reads it, and its loads would go unpaced.
      page.on('popup', (pop) => { opened.push(pop); pop.close().catch(() => {}); });
      countRequests(cdp, counter);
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
 * Counts the requests that went to the website: every answer that didn't come from the browser's own cache, and every
 * request sent that got no answer (timed out or dropped), but not one the browser blocked before it left.
 */
function countRequests(cdp, counter) {
  const cached = new Set();
  const answered = new Set();
  const web = new Set();
  cdp.on('Network.requestWillBeSent', ({ requestId, request, redirectResponse }) => {
    if (/^https?:/.test(request.url)) web.add(requestId);
    // A redirect keeps the request's id and never gets responseReceived: each hop that went to the website counts here.
    if (redirectResponse && fromWebsite(redirectResponse)) counter.asked++;
  });
  cdp.on('Network.requestServedFromCache', ({ requestId }) => cached.add(requestId));
  cdp.on('Network.responseReceived', ({ requestId, response }) => {
    answered.add(requestId);
    if (!cached.has(requestId) && fromWebsite(response)) counter.asked++;
  });
  cdp.on('Network.loadingFailed', ({ requestId, blockedReason, errorText }) => {
    const turnedAway = blockedReason || errorText === 'net::ERR_BLOCKED_BY_CLIENT';
    if (web.has(requestId) && !answered.has(requestId) && !cached.has(requestId) && !turnedAway) counter.asked++;
  });
}

/** Whether an answer came from the website, not the browser's cache or a service worker. */
const fromWebsite = (r) => !r.fromDiskCache && !r.fromServiceWorker && !r.fromPrefetchCache && /^https?:/.test(r.url);

/**
 * Pages a site fetches ahead in case the visitor clicks a link (Next.js asks for every link in view, `?_rsc=`, on each
 * load): a read never follows them, and they were most of the requests a read sent.
 */
const PREFETCHES = ['*?_rsc=*', '*&_rsc=*'];

/** Each page's DevTools session and the addresses blocked on it, so a click on a link can let its own request through. */
const blocking = new WeakMap();

/** A challenge page (Cloudflare's "Just a moment...", "Attention Required!"), told by its title or its challenge form, not by the name Cloudflare alone. */
const CHALLENGE = /^(just a moment|attention required)|cloudflare to restrict access/i;

/** Whether a load was turned away: an error answer, a rate limit or a challenge page. */
async function refused(r, page) {
  if (!r || r.status() >= 400) return true;
  if (CHALLENGE.test(await page.title())) return true;
  return page.evaluate(() => !!document.querySelector('#challenge-form, #challenge-running, #challenge-stage'));
}

/** In the page: a link clicked while trying the page's controls goes nowhere (after the site's own handlers ran), so a try never loads another page unpaced. */
function stay() {
  if (window.__stay) return;
  window.__stay = true;
  window.addEventListener('click', (e) => { if (e.target instanceof Element && e.target.closest('a[href]')) e.preventDefault(); });
}

/** In the page: the inline look (opacity, transform...) of every piece the site's script moves. */
function movingLooks() {
  const m = {};
  const moved = (st) => st.opacity || st.transform || st.filter || st.clipPath || st.visibility;
  for (const e of document.body.querySelectorAll('*')) {
    const st = e.style;
    if (!moved(st) || e.classList.contains('pin-spacer') || e.closest('svg')) continue;
    m[window.__cpath(e)] = { opacity: st.opacity, transform: st.transform, filter: st.filter, clipPath: st.clipPath, visibility: st.visibility };
  }
  return m;
}

/** The pieces' looks once the scroll settles (the site eases each piece toward its place for a moment, GSAP's scrub), and how long that took. */
async function settle(page, looks) {
  const t0 = Date.now(); let prev = await looks(); let again = prev;
  for (let n = 0; n < 30; n++) { await page.waitForTimeout(100); again = await looks(); if (same(prev, again)) break; prev = again; }
  return { again, took: Date.now() - t0 - 100 };
}

/** Each piece's look at every 60 px of scroll, against where its top is on the screen, and the longest settle. */
async function scrollReveal(page, looks, outside, H) {
  const reveal = {}; let lag = 0;
  for (let y = 0; y <= H && outside.length; y += 60) {
    await page.evaluate((v) => window.scrollTo(0, v), y);
    const { again, took } = await settle(page, looks);
    if (took > lag && took < 3000) lag = took;
    const tops = await page.evaluate((ks) => Object.fromEntries(ks.map((k) => { const e = window.__cat(k); return [k, e ? e.getBoundingClientRect().top / innerHeight : null]; })), outside);
    addPoints(reveal, outside, again, tops);
  }
  return { reveal, lag };
}

function addPoints(reveal, outside, again, tops) {
  for (const k of outside) {
    if (!again[k] || tops[k] === null) continue;
    (reveal[k] = reveal[k] || []).push([Math.round(tops[k] * 1000) / 1000, again[k]]);
  }
}

/** Kept only where the look changes, with the points just around each change. */
function keepChanges(reveal, lag) {
  for (const [k, f] of Object.entries(reveal)) {
    if (f.every(([, v]) => same(v, f[0][1]))) { delete reveal[k]; continue; }
    f.sort((x, y) => x[0] - y[0]);
    reveal[k] = f.filter((x, i) => i === 0 || i === f.length - 1 || !same(x[1], f[i - 1][1]) || !same(x[1], f[i + 1][1]));
  }
  for (const k of Object.keys(reveal)) reveal[k] = { lag, f: reveal[k] };
}

/** A pinned scene: the look of its moving pieces at 25 points through the pin. */
async function readScene(page, looks, p, lag) {
  const extra = p.h - p.child; const frames = {};
  for (let i = 0; i <= 24; i++) {
    await page.evaluate((v) => window.scrollTo(0, v), p.top + (extra * i) / 24); await page.waitForTimeout(i ? 700 : 1200);
    const l = await looks();
    for (const [k, v] of Object.entries(l)) if (k.startsWith(p.key + '.')) (frames[k] = frames[k] || []).push([i / 24, v]);
  }
  for (const [k, f] of Object.entries(frames)) if (f.every(([, v]) => same(v, f[0][1]))) delete frames[k];
  return { extra, frames, lag };
}

/** The states of the page a window may be opened from: as it loads, and each other state of its tabs and switches. */
function dialogRoutes(switches) {
  const routes = [[]];
  for (const g of switches.filter((x) => x.kind !== 'more')) g.buttons.forEach((b, k) => { if (!loadsChosen(g, k)) routes.push([b]); });
  return routes;
}

/**
 * Which links to try for a window: a link that opened one is read once; one that opened none is tried again from
 * another state of the page, since a window may open only under one tab (a Pro lesson under the Pro plan).
 */
function dialogProbes() {
  const found = new Set();
  const tried = new Set();
  return {
    wanted(before, c) {
      if (!c.href) return true;
      const key = `${JSON.stringify(before)} ${c.href}`;
      if (found.has(c.href) || tried.has(key)) return false;
      tried.add(key);
      return true;
    },
    tried(c, dialog) {
      if (dialog && c.href) found.add(c.href);
    },
  };
}

/** In the page: the list inside a window that picks what it shows (lessons), from the button marked as current. */
function dialogList(dp) {
  const dlg = window.__at(dp);
  const cur = dlg.querySelector('button[aria-current], [role=tab][aria-selected=true], button[aria-pressed=true]');
  if (!cur) return null;
  const box = cur.closest('nav, ul, ol, aside, [role=tablist]') || cur.parentElement;
  const bs = [...box.querySelectorAll('button')].filter((b) => b.getBoundingClientRect().height > 0);
  return { buttons: bs.map((b) => window.__path(b)), first: bs.indexOf(cur), titles: bs.map((b) => b.textContent.trim()) };
}

/** The buttons of a switch to try: each one that isn't chosen as the page loads, or a "show more" once. */
const switchTries = (g) => (g.kind === 'more' ? [0] : g.buttons.map((_, n) => n).filter((n) => n !== g.first));

/** In the page: tabs, pressed-button switches and buttons that show more. */
function findSwitches() {
  const P = window.__path; const shown = (e) => e.getBoundingClientRect().height > 0;
  const out = []; const used = new Set();
  const add = (kind, b, attr) => { b.forEach((x) => used.add(x)); out.push({ kind, buttons: b.map(P), first: Math.max(0, b.findIndex((x) => x.getAttribute(attr) === 'true')) }); };
  const free = (x) => !used.has(x) && !x.closest('nav,form,dialog,[role=dialog]');
  const marked = (x) => ['aria-expanded', 'aria-controls', 'aria-pressed', 'role', 'aria-haspopup', 'aria-current'].some((a) => x.hasAttribute(a));
  const pressed = () => {
    const by = new Map();
    for (const x of document.querySelectorAll('main [aria-pressed]')) if (free(x)) by.set(x.parentElement, [...(by.get(x.parentElement) || []), x]);
    return [...by.values()].filter((b) => b.length >= 2);
  };
  for (const list of document.querySelectorAll('main [role=tablist]')) {
    const b = [...list.querySelectorAll('[role=tab]')];
    if (b.length >= 2) add('tab', b, 'aria-selected');
  }
  for (const b of pressed()) add('pressed', b, 'aria-pressed');
  for (const x of document.querySelectorAll('main button')) {
    if (free(x) && shown(x) && x.type !== 'submit' && !marked(x)) out.push({ kind: 'more', buttons: [P(x)], first: 0 });
  }
  return out;
}

/** In the page: the open phone menu, its top row, items (with the dropdowns read in `regions`) and what follows them. */
function phoneMenu(regions) {
  const abs = (u) => { try { return new URL(u, location.href).href; } catch { return u; } };
  const attr = (e, a) => e.getAttribute(a) || '';
  const images = [];
  const img = (i) => (i ? { src: abs(i.getAttribute('src')), className: attr(i, 'class'), width: attr(i, 'width'), height: attr(i, 'height'), alt: attr(i, 'alt') } : null);
  const linkItem = (li, a) => ({ type: 'link', label: a.textContent.trim(), url: abs(a.getAttribute('href')), liClass: attr(li, 'class'), aClass: attr(a, 'class'), newTab: a.target === '_blank', rel: attr(a, 'rel') });
  const submenu = (li, b) => {
    const region = regions[b.getAttribute('aria-controls')];
    const chevron = img(b.querySelector('img'));
    if (chevron) { chevron.src = chevron.src.replace(/chevron-up/, 'chevron-down'); images.push(chevron.src); }
    return { type: 'submenu', label: b.textContent.trim(), liClass: attr(li, 'class'), buttonClass: attr(b, 'class'), chevron, outerClass: region ? region.className : '', children: region ? region.links : [] };
  };
  const item = (li) => { const a = li.querySelector(':scope > a[href]'); return a ? linkItem(li, a) : submenu(li, li.querySelector(':scope > button[aria-controls]')); };
  const topRow = (row) => {
    if (!row) return null;
    const brand = row.querySelector('a[href]');
    return { className: attr(row, 'class'), brand: brand ? { text: brand.textContent.trim(), url: abs(brand.getAttribute('href')), className: attr(brand, 'class') } : null };
  };
  // What follows the list in the panel, as HTML with full addresses.
  const afterList = (nav) => {
    const after = [];
    for (let n = nav.nextElementSibling; n; n = n.nextElementSibling) {
      const c = n.cloneNode(true);
      c.querySelectorAll('[href]').forEach((x) => x.setAttribute('href', abs(x.getAttribute('href'))));
      if (c.hasAttribute('href')) c.setAttribute('href', abs(c.getAttribute('href')));
      after.push(c.outerHTML);
    }
    return after.join('');
  };
  const d = document.querySelector('[role=dialog]');
  const nav = d.querySelector('nav'); const ul = nav.querySelector('ul');
  const close = d.querySelector('button[aria-label*="lose" i]');
  const row = close && close.parentElement !== d ? close.parentElement : null;
  const items = [...ul.children].map(item);
  const closeImg = img(close && close.querySelector('img'));
  if (closeImg) images.push(closeImg.src);
  return { dialogClass: attr(d, 'class'), label: attr(d, 'aria-label'), navClass: attr(nav, 'class'), navLabel: attr(nav, 'aria-label'), ulClass: attr(ul, 'class'),
    row: topRow(row), close: close ? { className: attr(close, 'class'), label: close.getAttribute('aria-label'), img: closeImg } : null,
    items, after: afterList(nav), images };
}

/** In the page: for each animation's box, the picture shown there with motion off (the box, or the nearest box above it that still exists, holding a picture). */
function stillsAt(paths) {
  const at = (p) => p.split('.').reduce((e, i) => e && e.children[+i], document.body);
  const pic = (img) => ({ src: img.currentSrc || img.src, alt: img.alt, className: img.getAttribute('class') || '', width: img.getAttribute('width'), height: img.getAttribute('height') });
  const still = (p) => {
    for (let q = p.split('.'); q.length; q = q.slice(0, -1)) {
      const box = at(q.join('.'));
      const img = box && (box.tagName === 'IMG' ? box : box.querySelector('img'));
      if (img && !box.querySelector('svg [id^=__lottie]')) return pic(img);
      if (box && box.querySelectorAll('img, svg').length > 1) return null;
    }
    return null;
  };
  const out = {};
  for (const p of paths) { const s = still(p); if (s) out[p] = s; }
  return out;
}

/** In the page: elements whose words are swapped for others over 14 seconds (a rotating headline), with their words and pace. */
function watchRotate() {
  return new Promise((done) => {
    const seen = new Map(); const t0 = performance.now();
    const words = (n) => n.nodeType === 1 && n.textContent.trim() && n.textContent.length <= 80;
    const ignored = (m) => m.type !== 'childList' || m.target.nodeType !== 1 || m.target.closest('script,nav,[role=dialog],form');
    // The words the page opened with are the first ones taken away.
    const removed = (key, n) => { if (!seen.has(key)) seen.set(key, { className: n.getAttribute('class') || '', words: [n.textContent], times: [] }); };
    const added = (key, n) => {
      const r = seen.get(key) || { className: n.getAttribute('class') || '', words: [], times: [] };
      r.times.push(performance.now() - t0);
      if (!r.words.includes(n.textContent)) r.words.push(n.textContent);
      seen.set(key, r);
    };
    const mo = new MutationObserver((list) => {
      for (const m of list) {
        if (ignored(m)) continue;
        for (const n of m.removedNodes) if (words(n)) removed(window.__path(m.target), n);
        for (const n of m.addedNodes) if (words(n)) added(window.__path(m.target), n);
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
  });
}

/** One screen width's motion added to the page's, under its width's letter. */
function addMotion(motion, r, at) {
  for (const [k, v] of Object.entries(r.reveal)) (motion.reveal[k] = motion.reveal[k] || {})[at] = v;
  for (const [k, sc] of Object.entries(r.scenes)) {
    (motion.scenes[k] = motion.scenes[k] || {})[at] = { extra: sc.extra, lag: sc.lag };
    for (const [fk, f] of Object.entries(sc.frames)) (motion.frames[fk] = motion.frames[fk] || {})[at] = f;
  }
}

/** In the page: whether a click at a path is on a link. */
const onLink = (p) => !p.startsWith('showModal:') && !!window.__at(p)?.closest('a[href]');

/**
 * While a link is clicked: the page's own `?_rsc=` requests (Next.js asks for the next page that way) go through, and
 * a prefetch stays blocked whatever link it is for, one added during the click too. Next.js marks its prefetches with a
 * header (`Next-Router-Prefetch`, or `Next-Router-Segment-Prefetch`), so only `?_rsc=` requests are held to read it:
 * nothing else is intercepted, and the browser's cache stays on. Gives back the step that blocks them all again.
 */
async function letNavigationsThrough({ cdp, urls, rest }) {
  const paused = ({ requestId, request }) => {
    const prefetch = Object.keys(request.headers).some((h) => /^next-router-(segment-)?prefetch$/i.test(h));
    const answer = prefetch ? cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }) : cdp.send('Fetch.continueRequest', { requestId });
    answer.catch(() => {});
  };
  cdp.on('Fetch.requestPaused', paused);
  await cdp.send('Fetch.enable', { patterns: PREFETCHES.map((urlPattern) => ({ urlPattern, requestStage: 'Request' })) });
  await cdp.send('Network.setBlockedURLs', { urls: rest });
  return async () => {
    await cdp.send('Network.setBlockedURLs', { urls });
    await cdp.send('Fetch.disable');
    cdp.off('Fetch.requestPaused', paused);
  };
}

/** Whether a path lies inside another (and isn't it). */
const inside = (p, outer) => p !== outer && p.startsWith(outer + '.');

/** The windows by their place on the page (a second drawing of one is left out) and by the link that opens them. */
const dialogIndex = (dialogs) => ({ byPath: Object.fromEntries(dialogs.map((d) => [d.cpath, d.twinOf ? { drop: true } : { id: d.id, group: d.group }])), byHref: Object.fromEntries(dialogs.filter((d) => d.href).map((d) => [d.href, d.group])) });

/** Each window's lessons, as a switch reached by the click that opens the window. */
const dialogLessons = (dialogs) => dialogs.filter((d) => d.lessons && !d.twinOf).map((d) => ({ ...d.lessons, pre: [d.opener], inState: d.inState }));

/** The answers' arrow pictures, as media to bring in. */
function expandIcons(expands) {
  const out = [];
  for (const b of Object.values(expands.buttons)) for (const u of [b.iconShut, b.iconOpen]) if (u) out.push({ url: u, kind: 'image' });
  return out;
}

/** The parts that switch directly inside a part (not inside another part inside it). */
const innerParts = (switches, g) => switches.filter((x) => x !== g && inside(x.region, g.region) && !switches.some((y) => y !== g && y !== x && inside(x.region, y.region) && inside(y.region, g.region)));

/** The clicks that lead to state k of a part. */
function stateClicks(g, before, k) {
  return [...before, ...(g.pre || []), ...ownClicks(g, k)];
}

/** A part's own clicks to state k: one button, or for combinations each switch's button that isn't chosen as it loads. */
function ownClicks(g, k) {
  if (g.kind === 'more') return k ? [g.buttons[0]] : [];
  if (!g.dims) return [g.buttons[k]];
  const idx = comboAt(g.dims, k);
  return g.dims.flatMap((d, i) => (idx[i] === d.first ? [] : [g.buttons[d.from + idx[i]]]));
}

/** The state button n picks from state k: for combinations, state k with that button's switch set to it. */
function pickOf(g, k, n) {
  if (g.kind === 'more') return 1;
  if (!g.dims) return n;
  const idx = comboAt(g.dims, k);
  const d = g.dims.findIndex((x) => n >= x.from && n < x.from + x.n);
  idx[d] = n - g.dims[d].from;
  return comboState(g.dims, idx);
}

/**
 * A part's "show more" buttons, each with its own bit: a state's long part m has a bit set for each button clicked, so
 * every button opens only its own list. Past the third button they share the third bit (at most 8 long parts).
 */
const MORE_BITS = 3;
const moreBit = (i) => 1 << Math.min(i, MORE_BITS - 1);
const moreDiv = (g) => (g.more ? 1 << Math.min(g.more.buttons.length, MORE_BITS) : 1);

/** What each of a part's buttons picks in the copy, for one state: a "show more" not yet open adds its own list. */
function statePicks(g, k, m, div) {
  const picks = {};
  if (!g.outside) g.buttons.forEach((b, n) => { picks[b] = { pick: pickOf(g, k, n) * div }; });
  if (g.more) g.more.buttons.forEach((b, i) => { if (!(m & moreBit(i))) picks[b] = { pick: k * div + (m | moreBit(i)) }; });
  return picks;
}

/** Buttons that sit outside the part they change: one set, each showing whether it is the chosen one. */
function outerPicks(switches) {
  const picks = {};
  const attrs = { tab: 'aria-selected', pressed: 'aria-pressed' };
  for (const g of switches.filter((x) => x.outside)) {
    const div = moreDiv(g);
    const attr = attrs[g.kind] || '';
    g.buttons.forEach((b, n) => { picks[b] = { pick: n * div, look: { group: g.id, first: g.first * div, div, on: g.on[n], off: g.off[n], attr } }; });
  }
  return picks;
}

/** Media added to a list once each. */
function addMedia(list, more) {
  for (const m of more) if (!list.some((x) => x.url === m.url)) list.push(m);
}

/** In the page: a lesson's other buttons (Next, Back...), with their words. */
function lessonButtons([reg, list, all]) {
  return [...window.__at(reg).querySelectorAll('button')].filter((b) => (all || b.getBoundingClientRect().height > 0) && b.type !== 'submit' && !list.includes(window.__path(b))).map((b) => ({ path: window.__path(b), text: b.textContent.trim() }));
}

/** The lesson a button names in its words (the longest title it holds). */
const namedLesson = (titles, text) => titles.map((t, i) => [t, i]).filter(([t]) => t && text.includes(t)).sort((a, b) => b[0].length - a[0].length)[0]?.[1];

/** In the page: the answers' buttons and the panels they open. */
function findExpands() {
  const out = { buttons: {}, panels: {}, icons: {} };
  for (const b of document.querySelectorAll('main button[aria-controls][aria-expanded]')) {
    const t = document.getElementById(b.getAttribute('aria-controls'));
    if (!t || b.closest('nav,[role=dialog],dialog')) continue;
    out.buttons[window.__path(b)] = { id: t.id };
    out.panels[window.__path(t)] = { id: t.id };
  }
  return out;
}

/** The narrowest screen width at which the answers start open, found by halving the range between a phone and a computer. */
async function openFrom(openAt) {
  let lo = 390, hi = 1440;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (await openAt(mid)) hi = mid; else lo = mid; }
  return hi;
}

/** One answer's button and its panel: from what width it starts open, and its arrow pictures. */
function markExpand(found, p, when, icon) {
  const b = found.buttons[p];
  Object.assign(b, { ...when, iconShut: icon.shut, iconOpen: icon.open });
  for (const panel of Object.values(found.panels)) if (panel.id === b.id) Object.assign(panel, when);
  if (icon.at >= 0) found.icons[`${p}#${icon.at}`] = true;
}

/** An answer's arrow: the picture in its button whose address changed with the click, shut and open. */
function arrowOf(before, after) {
  const at = before.srcs.findIndex((src, i) => src !== after.srcs[i]);
  if (at < 0) return { at, shut: '', open: '' };
  return before.open ? { at, shut: after.srcs[at], open: before.srcs[at] } : { at, shut: before.srcs[at], open: after.srcs[at] };
}

/** In the page: whether an answer's button is open, and its pictures. */
function buttonLook(x) {
  const b = window.__at(x);
  return { open: b?.getAttribute('aria-expanded') === 'true', srcs: b ? [...b.querySelectorAll('img')].map((i) => i.src) : [] };
}

/**
 * Switches that change the same part (a plan switch and a period switch over one price) become one with a state for
 * every combination of their choices (Pro and yearly too), each button picking the combination with its own choice in
 * place. Up to COMBOS combinations: more than that, or buttons outside the part (one set of buttons can't know the other
 * switch's choice), and they become one switch with a state per button, each from a fresh load with the other switches
 * as the page loads them. Their "show more" buttons go with the one switch, each with its own long states. Either
 * way the part is read once, not once per switch.
 */
const COMBOS = 8;
function mergeShared(found) {
  const out = [];
  for (const g of found) {
    const host = out.find((x) => x.region === g.region && x.kind !== 'more' && g.kind !== 'more');
    if (!host) { out.push(g); continue; }
    const both = { buttons: [...host.buttons, ...g.buttons], on: [...host.on, ...g.on], off: [...host.off, ...g.off] };
    Object.assign(host, both, combinable(host, g) ? combined(host, g) : summed(host, g), { more: joinMore(host.more, g.more) });
  }
  return out;
}

/** A switch as one state per button: a combined one gives up its combinations, as the page loads it. */
const flat = (x) => (x.dims ? { states: x.buttons.length, first: x.dims[0].from + x.dims[0].first } : { states: x.states, first: x.first });

/** Two switches as one with a state per button (in button order), and the "show more" either had. */
function summed(host, g) {
  const a = flat(host);
  return { states: a.states + flat(g).states, first: a.first, outside: host.outside || g.outside, summed: true, dims: undefined };
}

/** A switch's choices: one run of buttons per switch merged into it, each with the one chosen as the page loads. */
const dimsOf = (g) => g.dims || [{ from: 0, n: g.buttons.length, first: g.first }];

/** Two switches' "show more" buttons as one part's, each still opening only its own list. */
const joinMore = (a, b) => (a && b ? { ...a, buttons: [...a.buttons, ...b.buttons] } : a || b);

const combinable = (a, b) => !a.outside && !b.outside && !a.summed && a.states * b.states <= COMBOS;

function combined(host, g) {
  const dims = [...dimsOf(host), { from: host.buttons.length, n: g.buttons.length, first: g.first }];
  return { dims, states: host.states * g.states, first: comboState(dims, dims.map((d) => d.first)) };
}

/** The state number of one choice per switch, and back. */
const comboState = (dims, idx) => idx.reduce((k, i, d) => k * dims[d].n + i, 0);
function comboAt(dims, k) {
  const idx = [];
  for (let d = dims.length - 1; d >= 0; d--) { idx[d] = k % dims[d].n; k = Math.floor(k / dims[d].n); }
  return idx;
}

/** Whether button n is chosen as the page loads. */
const loadsChosen = (g, n) => (g.dims ? g.dims.some((d) => n === d.from + d.first) : n === g.first);

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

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
    const unseen = (c) => ['SCRIPT', 'STYLE', 'NOSCRIPT', 'LINK'].includes(c.tagName) || c.tagName.toLowerCase() === 'svg';
    const muted = (p) => skip.some((x) => p === x || p.startsWith(x + '.'));
    const attr = (c, a) => c.getAttribute(a) || '';
    const own = (c) => [...c.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim();
    // Shown or not counts however it is done (the hidden attribute, a class, or an inline display:none or visibility:hidden).
    const gone = (c) => { const st = getComputedStyle(c); return c.hidden || st.display === 'none' || st.visibility === 'hidden'; };
    const look = (c) => [c.tagName, attr(c, 'class'), own(c), attr(c, 'src'), attr(c, 'aria-pressed'), attr(c, 'aria-selected'), gone(c) ? 1 : 0].join('|');
    const walk = (el) => {
      for (const c of el.children) {
        if (unseen(c)) continue;
        const p = window.__path(c);
        if (muted(p)) continue;
        m[p] = look(c);
        walk(c);
      }
    };
    walk(document.body);
    return m;
  }, skip);
  const diff = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]);
  const lca = (paths) => { const parts = paths.map((p) => p.split('.')); let i = 0; while (parts.every((x) => x.length > i && x[i] === parts[0][i])) i++; return parts[0].slice(0, i).join('.'); };
  // A step: click the element at a path, or open the window at a path ("showModal:<path>") as its own link does at another width.
  // A click on a link lets the page's own request for it through (Next.js asks for the next page with `?_rsc=` too, and
  // a window opened by a link to a page under this one needs it); prefetches stay blocked during the click, and before
  // and after it.
  const click = async (page, path) => {
    const b = (await page.evaluate(onLink, path)) ? blocking.get(page) : null;
    const reblock = b ? await letNavigationsThrough(b) : null;
    await page.evaluate((p) => { if (p.startsWith('showModal:')) window.__at(p.slice(10))?.showModal(); else window.__at(p)?.click(); }, path);
    await page.waitForTimeout(500);
    if (reblock) await reblock();
  };
  // A fresh load of the page at computer width, with the clicks that lead to one of its states done.
  async function stateAt(browser, clicks, wait = 0) {
    const p = await plain(browser, 1440);
    for (const c of clicks) await click(p, c);
    if (wait) await p.waitForTimeout(wait);
    return p;
  }

  // Load the live page; stop the whole read if the site refuses (rate limit or challenge page) rather than copy that page.
  async function load(page) {
    await pace();
    await check(await page.goto(URL_, { waitUntil: 'load', timeout: 90000 }), page);
  }

  async function check(r, page) {
    if (await refused(r, page)) throw new RefusedError(`The website refused the read (${r ? r.status() : 'no answer'}: ${await page.title()}).`);
  }

  // A page opened at one width, as it first shows (no scrolling), for trying its controls.
  async function plain(browser, width) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    await load(page);
    await page.waitForTimeout(800);
    await page.evaluate(PATH);
    await page.evaluate(stay);
    return page;
  }

  // Answers that open and close (questions and answers): which open as the page loads, from what screen width they all
  // start open, and the arrow picture that swaps when one opens.
  async function readExpands(browser) {
    const page = await plain(browser, 1440);
    const found = await page.evaluate(findExpands);
    await page.close();
    const paths = Object.keys(found.buttons);
    if (!paths.length) return found;
    // Each answer on its own: which are open at a width is read once per width, for every answer.
    const loads = new Map();
    const openAt = (w) => { if (!loads.has(w)) loads.set(w, openNow(browser, w, paths)); return loads.get(w); };
    const wide = await openAt(1440); const narrow = await openAt(390);
    const icons = await readArrows(browser, paths);
    for (const [i, p] of paths.entries()) {
      const from = wide[i] && !narrow[i] ? await openFrom(async (w) => (await openAt(w))[i]) : 0;
      markExpand(found, p, { from, first: narrow[i] && wide[i] }, icons[i]);
    }
    return found;
  }

  // Which answers are open as the page loads at one width.
  async function openNow(browser, w, paths) {
    const p = await plain(browser, w);
    const v = await p.evaluate((xs) => xs.map((x) => window.__at(x)?.getAttribute('aria-expanded') === 'true'), paths);
    await p.close();
    return v;
  }

  // Each answer's arrow: the picture in its button whose address changes when it opens or shuts (on a phone, where it shows).
  async function readArrows(browser, paths) {
    const phone = await plain(browser, 390);
    const out = [];
    for (const p of paths) {
      const before = await phone.evaluate(buttonLook, p);
      await click(phone, p);
      out.push(arrowOf(before, await phone.evaluate(buttonLook, p)));
    }
    await phone.close();
    return out;
  }

  // What moves while the page scrolls (GSAP and the like), at one screen width: pieces that fade or slide in when they
  // come into view (from and to, where on the screen it starts, delay, length and easing), and pinned scenes whose
  // pieces change with the scroll (the look of each piece at points through the scene).
  async function readMotion(browser, width) {
    const page = await plain(browser, width);
    const looks = () => page.evaluate(movingLooks);
    const pins = await page.evaluate(() => [...document.querySelectorAll('.pin-spacer')].map((sp) => ({ key: window.__cpath(sp.firstElementChild), top: sp.getBoundingClientRect().top + scrollY, h: sp.getBoundingClientRect().height, child: sp.firstElementChild.getBoundingClientRect().height })));
    const inPin = (k) => pins.some((p) => k === p.key || k.startsWith(p.key + '.'));
    const first = await looks();
    const H = await page.evaluate(() => document.documentElement.scrollHeight);
    // Pieces outside the pinned scenes: their look at every 60 px of scroll, once the scroll settles, against where the
    // piece's top is on the screen (1 = bottom edge, 0 = top edge), so the copy can follow the same scroll.
    const outside = Object.keys(first).filter((k) => !inPin(k));
    const { reveal, lag } = await scrollReveal(page, looks, outside, H);
    keepChanges(reveal, lag);
    // Pinned scenes: the look of every moving piece at 25 points through the pin, each read once the scroll settles.
    const scenes = {};
    for (const p of pins) scenes[p.key] = await readScene(page, looks, p, lag);
    await page.close();
    return { reveal, scenes };
  }

  // Windows (dialogs) the page opens, such as a course preview: what opens each one (a link to a page under this one, or a
  // button marked as opening a window, found in any state of the page's switches), and inside each window the list that
  // picks what it shows (lessons), every state of it, and the other buttons that move between them (Next, Back).
  async function readDialogs(browser, switches) {
    const out = [];
    const probes = dialogProbes();
    for (const before of dialogRoutes(switches)) {
      for (const c of await dialogOpeners(browser, before)) {
        if (!probes.wanted(before, c)) continue;
        const d = await readDialog(browser, before, c, out.length);
        if (d) out.push(d);
        probes.tried(c, d);
      }
    }
    await dialogTwins(browser, out);
    for (const d of out) d.group = d.group || d.href;
    return out;
  }

  // What may open a window in one state of the page: links to a page under this one, and buttons marked as opening one.
  async function dialogOpeners(browser, before) {
    const page = await stateAt(browser, before);
    const cands = await page.evaluate(() => {
      const here = location.pathname.replace(/\/$/, '');
      // A link on this website to a page under this one (on the home page, any page of the website).
      const under = (e) => { const u = new URL(e.href); return u.origin === location.origin && u.pathname.startsWith(here + '/'); };
      return [...document.querySelectorAll('main a[href], main button[aria-haspopup=dialog]')].filter((e) => e.getBoundingClientRect().height > 0 && !e.closest('dialog') && (e.tagName === 'BUTTON' || under(e))).map((e) => ({ path: window.__path(e), href: e.href || '' }));
    });
    await page.close();
    return cands;
  }

  // The window one opener opens, if any, with its lessons.
  async function readDialog(browser, before, c, n) {
    const p = await stateAt(browser, [...before, c.path], 800);
    const opened = await p.evaluate(() => { const d = [...document.querySelectorAll('dialog')].find((x) => x.open); return d ? window.__path(d) : null; });
    if (!opened) { await p.close(); return null; }
    const cls = await p.evaluate((x) => window.__at(x).className, opened);
    const d = { id: `anypress-window-${n + 1}`, cls, path: opened, cpath: await p.evaluate((x) => window.__cpath(window.__at(x)), opened), before, opener: c.path, href: c.href, inState: before.length ? before[0] : null };
    // The list inside: buttons sharing the list that holds the one marked as current.
    const list = await p.evaluate(dialogList, opened);
    await p.close();
    const lessons = list && list.buttons.length > 1 ? await readLessons(browser, [...before, c.path], opened, list, d.id) : null;
    if (lessons) d.lessons = lessons;
    return d;
  }

  // The part each lesson changes, and the states.
  async function readLessons(browser, clicks, opened, list, id) {
    const changed = [];
    const q0 = await stateAt(browser, clicks, 600); const base = await sig(q0, []); await q0.close();
    for (const k of [1, list.buttons.length - 1]) {
      const q = await stateAt(browser, clicks, 600);
      await click(q, list.buttons[k]); changed.push(...diff(base, await sig(q, []))); await q.close();
    }
    const inDlg = changed.filter((x) => x === opened || x.startsWith(opened + '.'));
    if (!inDlg.length) return null;
    const region = lca([...inDlg, ...list.buttons]);
    return { id: `${id}-lessons`, kind: 'lesson', buttons: list.buttons, first: Math.max(0, list.first), region, states: list.buttons.length, titles: list.titles };
  }

  // The same window drawn again for another screen width (a phone layout of the same section): opened the way its link
  // opens it there, it gets the same lessons and is tied to the same links.
  async function dialogTwins(browser, out) {
    const page2 = await plain(browser, 1440);
    const others = await page2.evaluate((known) => [...document.querySelectorAll('dialog')].map((d) => ({ path: window.__path(d), cpath: window.__cpath(d), cls: d.className })).filter((d) => !known.includes(d.cpath)), out.map((d) => d.cpath));
    await page2.close();
    for (const o of others) {
      const twin = out.find((d) => d.cls === o.cls && !d.twinOf);
      if (!twin) continue;
      out.push({ id: `anypress-window-${out.length + 1}`, path: o.path, cpath: o.cpath, before: [], opener: `showModal:${o.path}`, href: '', group: twin.href, twinOf: twin.id, inState: null });
    }
  }

  // Controls that switch what a part of the page shows: tabs, pressed-button switches (prices per period, filters) and
  // buttons that show more. Each is clicked on the live page; the part it changes is the smallest piece holding every change.
  async function readSwitches(browser, skip) {
    const page = await plain(browser, 1440);
    const groups = await page.evaluate(findSwitches);
    const found = [];
    for (const [i, g] of groups.entries()) {
      const one = await readSwitch(page, g, i, skip);
      if (one) found.push(one);
    }
    await page.close();
    return mergeShared(mergeMore(found));
  }

  // One switch, clicked through on a fresh load: each button's look when it is the chosen one and when another is, and
  // the part it changes.
  async function readSwitch(page, g, i, skip) {
    await pace(); await check(await page.reload({ waitUntil: 'load' }), page); await page.waitForTimeout(800); await page.evaluate(PATH); await page.evaluate(stay);
    const base = await sig(page, skip); const changed = [];
    const classes = () => page.evaluate((bs) => bs.map((b) => window.__at(b)?.getAttribute('class') || ''), g.buttons);
    const cls = await classes();
    const on = g.buttons.map(() => ''); const off = cls.slice();
    on[g.first] = cls[g.first];
    for (const k of switchTries(g)) {
      await click(page, g.buttons[k]);
      changed.push(...diff(base, await sig(page, skip)));
      if (g.kind === 'more') break;
      const now = await classes();
      on[k] = now[k]; if (k !== g.first) off[g.first] = now[g.first];
    }
    const region = switchRegion(g, changed);
    // A switch that changes nothing but its own buttons, or the whole page, is left out.
    if (!region) return null;
    const outside = !g.buttons.every((b) => inside(b, region));
    return { ...g, id: `${g.kind}${i}`, region, states: g.kind === 'more' ? 2 : g.buttons.length, outside, on, off };
  }

  // The part that changes: the smallest piece holding every change but the buttons' own look. Buttons near the part (in
  // the same section) go inside it, so each state carries its own buttons.
  function switchRegion(g, changed) {
    const isBtn = (p) => g.buttons.some((b) => p === b || p.startsWith(b + '.'));
    const content = changed.filter((p) => !isBtn(p));
    if (!content.length) return null;
    const region = g.kind === 'more' ? lca([...content, ...g.buttons]) : lca(content);
    if (g.buttons.every((b) => inside(b, region))) return region;
    const both = lca([...content, ...g.buttons]);
    const depth = (x) => x.split('.').length;
    return depth(both) >= depth(region) - 1 && depth(both) >= 2 ? both : region;
  }

  // A "show more" in the same part a switch changes (filters and their list): one switch with both, each filter with its
  // list short and long.
  function mergeMore(found) {
    const near = (x, m) => x.region === m.region || inside(m.region, x.region) || inside(x.region, m.region);
    for (const m of found.filter((x) => x.kind === 'more')) {
      const host = found.find((x) => x !== m && x.kind !== 'more' && !x.more && near(x, m));
      if (!host) continue;
      host.more = m; m.merged = true; if (inside(host.region, m.region)) host.region = m.region; host.outside = !host.buttons.every((b) => inside(b, host.region));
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
    // A menu this reader knows: a window (role=dialog) with a list in its nav. Any other kind is left out, not the page.
    const shown = await page.click(`button[aria-label="${label}"]`, { timeout: 10000 }).then(() => page.waitForSelector('[role=dialog] nav ul', { timeout: 10000 })).then(() => true, () => false);
    if (!shown) { await page.close(); return null; }
    // Dropdowns may close each other, so each is opened and read on its own.
    const regions = {};
    for (const b of await page.$$('[role=dialog] button[aria-controls]')) {
      const id = await b.getAttribute('aria-controls');
      if ((await b.getAttribute('aria-expanded')) !== 'true') { await b.click(); await page.waitForTimeout(300); }
      regions[id] = await page.evaluate((id) => { const r = document.getElementById(id); if (!r) return null;
        return { className: r.getAttribute('class') || '', links: [...r.querySelectorAll('a[href]')].map((x) => ({ type: 'link', label: x.textContent.trim(), url: new URL(x.getAttribute('href'), location.href).href, liClass: x.parentElement.tagName === 'LI' ? x.parentElement.getAttribute('class') || '' : '', aClass: x.getAttribute('class') || '', newTab: x.target === '_blank', rel: x.getAttribute('rel') || '' })) }; }, id);
      await b.click(); await page.waitForTimeout(200);
    }
    const menu = await page.evaluate(phoneMenu, regions);
    await page.close();
    return menu;
  }

  // The phone menu and its pictures, or a note that it was left out.
  async function addPhoneMenu(browser, page, tree) {
    const phone = await readPhoneMenu(browser, page, tree.menus.phonePath);
    if (!phone) { tree.left.push({ what: 'Phone menu of a kind the copy can\'t read', text: '' }); return; }
    tree.menus.phone = phone;
    addMedia(tree.media, phone.images.map((u) => ({ url: u, kind: 'image' })));
  }

  // Long part m of a state with "show more" buttons inside: the buttons whose bits m holds, clicked where they show. A
  // bit none of whose buttons shows in this state makes no state.
  async function showMore(p, g, m) {
    for (let bit = 1; bit <= m; bit <<= 1) {
      if ((m & bit) && !(await clickBit(p, g, bit))) return false;
    }
    return true;
  }

  // Clicks each of a part's "show more" buttons with this bit that shows: whether any did.
  async function clickBit(p, g, bit) {
    let any = false;
    for (const [i, b] of g.more.buttons.entries()) {
      if (moreBit(i) !== bit) continue;
      const there = await p.evaluate((x) => !!window.__at(x) && window.__at(x).getBoundingClientRect().height > 0, b);
      if (there) await click(p, b);
      any ||= there;
    }
    return any;
  }

  // Other buttons in a lesson that move to another lesson (Next, Back to the overview): the lesson they name, or the one
  // that is current after clicking them. A dropdown that picks the lesson (the phone layout): its choice follows the
  // lesson shown, and choosing moves to it.
  async function lessonPicks(browser, p, g, clicks, div, picks) {
    // A window drawn for another layout can't show at this width: its buttons count whether they show or not.
    const others = await p.evaluate(lessonButtons, [g.region, g.buttons, !!g.twin]);
    for (const o of others) {
      const n = await lessonOf(browser, g, clicks, o);
      if (n >= 0) picks[o.path] = { pick: n * div };
    }
    const sels = await p.evaluate((reg) => [...window.__at(reg).querySelectorAll('select')].map((x) => ({ path: window.__path(x), n: x.options.length })), g.region);
    for (const x of sels) if (x.n === g.states) picks[x.path] = { choose: true, div };
  }

  async function lessonOf(browser, g, clicks, o) {
    const n = namedLesson(g.titles, o.text);
    if (n !== undefined) return n;
    const q = await stateAt(browser, [...clicks, o.path]);
    const at = await q.evaluate((list) => list.findIndex((x) => window.__at(x)?.hasAttribute('aria-current')), g.buttons);
    await q.close();
    return at;
  }

  // Which box each animation plays in: load the page with only that animation allowed, see which box fills.
  async function lottiePlaces(browser, files) {
    const lottieAt = {};
    for (const file of files) {
      const { page } = await open(browser, files.filter((f) => f !== file));
      await page.evaluate(PATH);
      const paths = await page.evaluate(() => [...document.querySelectorAll('svg')].filter((s) => s.innerHTML.includes('__lottie_element')).map((s) => window.__path(s.parentElement)));
      for (const p of paths) lottieAt[p] = file;
      await page.close();
    }
    return lottieAt;
  }

  // What the site shows in each animation's place to visitors who turn motion off (often a finished still picture).
  async function stills(browser, lottieAt) {
    const { page: calm } = await open(browser, [], 'reduce');
    await calm.evaluate(PATH);
    const out = await calm.evaluate(stillsAt, Object.keys(lottieAt));
    await calm.close();
    return out;
  }

  // Rotating words start where the page starts them, read before the first turn.
  async function startRotate(browser, rotateAt) {
    const p0 = await plain(browser, 1440);
    const now = await p0.evaluate((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => { const el = window.__at(k); const c = el && [...el.children].find((x) => (x.getAttribute('class') || '') === v.className); return [k, c ? c.textContent : '']; })), rotateAt);
    await p0.close();
    for (const [k, w] of Object.entries(now)) { const r = rotateAt[k]; const i = r.words.indexOf(w); if (i > 0) r.words = r.words.slice(i).concat(r.words.slice(0, i)); }
  }

  // What moves while scrolling, on a computer screen (d) and a phone (m).
  async function allMotion(browser) {
    const motion = { reveal: {}, frames: {}, scenes: {} };
    for (const [w, at] of [[1440, 'd'], [390, 'm']]) addMotion(motion, await readMotion(browser, w), at);
    return motion;
  }

    return async function readTree(browser) {
    const first = await open(browser);
    const lottieAt = await lottiePlaces(browser, [...new Set(first.lotties)]);
    const stillAt = Object.keys(lottieAt).length ? await stills(browser, lottieAt) : {};
    const { page } = first;
    await page.evaluate(PATH);
    // Words that take turns in one place (a rotating headline): watch the page for 14 seconds and keep every element
    // whose child is swapped for another with different words, in the site's order and at its pace.
    const rotateAt = await page.evaluate(watchRotate);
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
      // Only pieces that move keep none of their moving look (the copy moves them itself); a constant look (a faint
      // decoration at opacity 0.3) stays, unless it hides the piece, as a script's starting point does.
      const MOVING = /^(transform|translate|rotate|scale|opacity|visibility|will-change)\s*:/i;
      const HIDING = /^(opacity\s*:\s*0(\.0*)?|visibility\s*:\s*hidden|will-change\s*:.*)$/i;
      const moves = (el) => !!(motion.reveal[window.__cpath(el)] || motion.frames[window.__cpath(el)]);
      const style = (el) => {
        if (el.parentElement && el.parentElement.classList.contains('pin-spacer')) return '';
        const drop = moves(el) ? MOVING : HIDING;
        return (el.getAttribute('style') || '').split(';').map((s) => s.trim()).filter((s) => s && !drop.test(s)).join(';');
      };
      const innerHTML = (el) => { const c = el.cloneNode(true); c.querySelectorAll('[href]').forEach((a) => a.setAttribute('href', abs(a.getAttribute('href'))));
        // The editor keeps no classes on a line break, so a break shown only at some widths goes inside a span that has them.
        c.querySelectorAll('br[class]').forEach((br) => { const s = document.createElement('span'); s.className = br.className; br.removeAttribute('class'); br.replaceWith(s); s.append(br); });
        return c.innerHTML; };
      // Class, id and other attributes, as a block keeps them.
      const classOf = (e) => (e ? e.getAttribute('class') || '' : '');
      // Attributes other than class, id, style and the dropped ones, with full link addresses.
      const otherAttrs = (el, drop) => {
        const skipped = ['class', 'id', 'style', ...drop];
        const extra = {};
        for (const a of el.attributes) if (!skipped.includes(a.name)) extra[a.name] = a.name === 'href' ? abs(a.value) : a.value;
        return extra;
      };
      const common = (el, attrs, drop = []) => {
        const cls = (el.getAttribute('class') || '').trim().replace(/\s+/g, ' ');
        if (cls) attrs.className = cls;
        if (el.id && !/^_R_|^:r/.test(el.id)) attrs.anchor = el.id;
        const extra = otherAttrs(el, drop);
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
      // A menu link: its words (and the line under them, when it has one), address and classes.
      const link = (a, li) => {
        const sp = a.querySelectorAll(':scope > span');
        const [lab, desc] = sp.length === 2 ? [sp[0], sp[1]] : [a, null];
        return { type: 'link', label: lab.textContent.trim(), description: desc ? desc.textContent.trim() : '', url: abs(a.getAttribute('href')),
          liClass: classOf(li), aClass: classOf(a), labelClass: desc ? classOf(lab) : '', descClass: classOf(desc),
          newTab: a.target === '_blank', rel: a.getAttribute('rel') || '' };
      };
      // A dropdown: its button and the panel it opens, with the panel's heading and links.
      const submenuItem = (c, btn, panel) => {
        const box = panel.children.length === 1 && panel.firstElementChild.querySelector('a') ? panel.firstElementChild : panel;
        const heading = [...box.children].find((x) => x.tagName !== 'A' && !x.querySelector('a') && x.textContent.trim());
        const text = btn.textContent.trim(); const m = text.match(/^(.*?)(\s*[^\p{L}\p{N}\s]+)$/u);
        return { type: 'submenu', label: m ? m[1] : text, after: m ? m[2] : '', liClass: c === btn ? '' : classOf(c), buttonClass: classOf(btn),
          outerClass: classOf(panel), boxClass: box === panel ? '' : classOf(box),
          heading: heading ? { tag: heading.tagName.toLowerCase(), className: classOf(heading), text: heading.textContent.trim() } : null,
          children: [...box.querySelectorAll('a[href]')].map((a) => link(a)) };
      };
      const menuItem = (c) => {
        const btn = c.matches('button[aria-controls]') ? c : c.querySelector(':scope > button[aria-controls]');
        const panel = btn && document.getElementById(btn.getAttribute('aria-controls'));
        if (panel) return submenuItem(c, btn, panel);
        if (c.tagName === 'A') return link(c);
        const a = c.querySelector('a[href]');
        return a ? link(a, c) : null;
      };
      // The items of a menu: links, and dropdowns (a button and the panel it opens, with its heading and links).
      function readMenu(nav) {
        return { navClass: nav.getAttribute('class') || '', label: nav.getAttribute('aria-label') || '', items: [...nav.children].map(menuItem).filter(Boolean) };
      }

      const visibleField = (i) => !['hidden', 'submit'].includes(i.type) && !i.classList.contains('hidden') && i.getAttribute('aria-hidden') !== 'true';
      const fieldLabel = (el, i) => (i.id && el.querySelector(`label[for="${CSS.escape(i.id)}"]`)?.textContent.trim()) || i.placeholder || i.name;
      const field = (el, i) => ({ type: i.tagName === 'TEXTAREA' ? 'textarea' : i.type || 'text', name: i.name, label: fieldLabel(el, i), placeholder: i.placeholder || '', required: i.required, className: classOf(i) });
      // Cloudflare's check box: its light or dark look, as the page loaded it.
      const turnstileTheme = () => ((performance.getEntriesByType('resource').map((r) => r.name).find((n) => /challenge-platform.*turnstile/.test(n)) || '').match(/\/(dark|light)\//) || [])[1] || 'auto';
      function form(el) {
        const fields = [...el.querySelectorAll('input,textarea,select')].filter((i) => visibleField(i)).map((i) => field(el, i));
        const button = el.querySelector('button[type=submit],button:not([type]),input[type=submit]');
        const submit = button ? { text: (button.value || button.textContent).trim(), className: classOf(button) } : null;
        const row = (button && button.parentElement !== el ? button.parentElement.getAttribute('class') : el.getAttribute('class')) || '';
        return { name: 'fluentfom/guten-block', form: { fields, submit, className: classOf(el), row, turnstile: !!el.querySelector('[name="cf-turnstile-response"]'), turnstileTheme: turnstileTheme() }, attrs: named({}, 'Form') };
      }

      // What the page's controls need on their block: the state a button picks, an answer's button and panel, its arrow.
      // An arrow picture in an answer's button.
      const iconOf = (el) => {
        if (el.tagName !== 'IMG') return undefined;
        const btn = el.closest('button'); const bp = btn && window.__path(btn);
        return bp && expands.icons[`${bp}#${[...btn.querySelectorAll('img')].indexOf(el)}`] ? true : undefined;
      };
      const decorations = (el) => {
        const p = window.__path(el); const cp = window.__cpath(el);
        const dl = expands.dialogs || { byPath: {}, byHref: {} };
        return [
          ['pick', picks[p]],
          ['dialog', el.tagName === 'DIALOG' && dl.byPath[cp]],
          ['opens', el.tagName === 'A' && dl.byHref[el.href] ? { group: dl.byHref[el.href] } : undefined],
          ['reveal', motion.reveal[cp]], ['frames', motion.frames[cp]],
          ['expand', expands.buttons[p]], ['panel', expands.panels[p]],
          ['icon', iconOf(el)],
        ].filter(([, v]) => v);
      };
      const decorate = (el, b) => {
        const one = Array.isArray(b) ? b[0] : b; if (!one) return b;
        const add = (k, v) => { one.attrs = one.attrs || {}; one.attrs.anypressAttrs = { ...(one.attrs.anypressAttrs || {}), [k]: v }; };
        for (const [k, v] of decorations(el)) add(k, v);
        return b;
      };
      const block = (el, top = false, self = false) => {
        if (!self && el.nodeType === 1 && regions[window.__path(el)]) return { name: 'anypress/states', path: window.__path(el) };
        // A window drawn a second time for another layout is left out: its links open the one copied window.
        if (el.tagName === 'DIALOG' && (expands.dialogs || { byPath: {} }).byPath[window.__cpath(el)]?.drop) return null;
        return decorate(el, block0(el, top));
      };

      // Each kind of piece, tried in turn: a handler answers undefined when the piece isn't its kind.
      const skipBlock = ({ tag }) => (SKIP.has(tag) ? null : undefined);
      const pinBlock = ({ el, top }) => {
        if (!(el.classList && el.classList.contains('pin-spacer'))) return undefined;
        const inner = [...el.children].map((c) => block(c, top)).flat().filter(Boolean);
        const scene = motion.scenes[window.__cpath(el.firstElementChild)];
        // A pinned scene: a box as tall as the scroll it takes, the section held in place inside it while its pieces move.
        return scene ? { name: 'core/group', attrs: { className: 'anypress-copy-pin', metadata: { name: 'Pinned scene' }, anypressAttrs: { pin: scene } }, inner } : inner;
      };
      const lottieBlock = ({ el, path }) => {
        if (!lottieAt[path]) return undefined;
        const file = want(lottieAt[path], 'lottie');
        const anim = { name: 'gb/lottieplayer', attrs: named(common(el, { src: file, autoplay: true, loop: true, controls: false, objectFit: 'cover', renderer: 'svg' }), 'Animation') };
        const still = stillAt[path];
        if (!still) return anim;
        // Both, as on the site: the animation for most visitors, the still picture for visitors who turn motion off.
        anim.attrs.className = ((anim.attrs.className || '') + ' anypress-copy-motion').trim();
        const src = want(still.src, 'image');
        return [anim, { name: 'core/image', attrs: named(withTag({ url: src, alt: still.alt || '', className: (still.className + ' anypress-copy-still').trim() }, 'img'), 'Still picture') }];
      };
      // A form that only closes a window (method=dialog) stays a plain form; any other form is a Fluent Forms form.
      const formBlock = ({ el, tag }) => (tag === 'FORM' && (el.getAttribute('method') || '').toLowerCase() !== 'dialog' ? form(el) : undefined);
      // A menu of dropdowns (buttons that open a panel): WordPress's Navigation block, its items in a menu of their own.
      const menuBlock = ({ el, tag }) => {
        if (tag !== 'NAV' || menus.desktop || !el.querySelector('button[aria-controls]')) return undefined;
        menus.desktop = readMenu(el);
        return { name: 'core/navigation', attrs: named({ ref: 'menu:desktop', overlayMenu: 'never', submenuVisibility: 'hover', anypressAttrs: { menu: 'desktop', navClass: el.getAttribute('class') || '', label: el.getAttribute('aria-label') || '' } }, 'Menu') };
      };
      // The phone menu's button (its menu is only on the page once tapped): a Navigation block shown as that button.
      const phoneMenuButton = (el, tag) => tag === 'BUTTON' && !menus.phonePath && /menu/i.test(el.getAttribute('aria-label') || '') && !el.hasAttribute('aria-controls');
      const phoneBlock = ({ el, tag, path }) => {
        if (!phoneMenuButton(el, tag)) return undefined;
        menus.phonePath = path;
        return { name: 'core/navigation', attrs: named({ ref: 'menu:phone', overlayMenu: 'always', submenuVisibility: 'click', hasIcon: true, anypressAttrs: { menu: 'phone', openButton: { className: el.getAttribute('class') || '', html: el.innerHTML, label: el.getAttribute('aria-label') } } }, 'Phone menu') };
      };
      const firstSrc = (set) => (set || '').split(',')[0].trim().split(/\s+/)[0];
      const imgBlock = ({ el, tag }) => {
        if (tag !== 'IMG' || !el.getAttribute('src')) return undefined;
        const inPicture = el.parentElement && el.parentElement.tagName === 'PICTURE';
        const src = want(inPicture ? (firstSrc(el.getAttribute('srcset')) || el.src) : (el.currentSrc || el.src), 'image');
        const attrs = withTag(common(el, { url: src, alt: el.getAttribute('alt') || '' }, ['src', 'srcset', 'sizes', 'alt', 'width', 'height', 'loading', 'decoding', 'fetchpriority', 'data-nimg']), 'img');
        if (inPicture) attrs.anypressSources = [...el.parentElement.querySelectorAll('source')].map((s) => ({ media: s.media, url: want(firstSrc(s.srcset) || s.src, 'image') }));
        return { name: 'core/image', attrs };
      };
      const pictureBlock = ({ el, tag }) => (tag === 'PICTURE' && el.querySelector('img') ? block(el.querySelector('img')) : undefined);
      const videoSrc = (el) => [...el.querySelectorAll('source')].map((s) => s.src).find((s) => /desktop/.test(s)) || el.currentSrc || el.src || el.querySelector('source')?.src;
      const videoBlock = ({ el, tag }) => {
        if (tag !== 'VIDEO') return undefined;
        const attrs = common(el, { src: want(videoSrc(el), 'video'), autoplay: el.hasAttribute('autoplay'), loop: el.hasAttribute('loop'), muted: el.hasAttribute('muted') || el.muted, playsInline: el.hasAttribute('playsinline'), controls: el.hasAttribute('controls'), preload: el.getAttribute('preload') || 'metadata' }, ['src', 'autoplay', 'loop', 'muted', 'playsinline', 'controls', 'preload', 'poster']);
        if (el.getAttribute('poster')) attrs.poster = want(el.getAttribute('poster'), 'image');
        attrs.anypressSources = [...el.querySelectorAll('source')].map((s) => ({ media: s.media, type: s.type, url: want(s.src, 'video') }));
        return { name: 'core/video', attrs: named(withTag(attrs, 'video'), 'Background video') };
      };
      const svgHash = (t) => { let h = 2166136261; for (let i = 0; i < t.length; i++) h = Math.imul(h ^ t.charCodeAt(i), 16777619); return (h >>> 0).toString(36); };
      const svgBlock = ({ el, tag }) => {
        if (tag !== 'svg' && tag !== 'SVG') return undefined;
        const svg = el.outerHTML.includes('xmlns=') ? el.outerHTML : el.outerHTML.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"');
        // Named by its drawing, so the same name means the same drawing in every state read.
        const key = 'inline-svg:' + svgHash(svg);
        media.set(key, { kind: 'svg', svg });
        return { name: 'core/image', attrs: named(withTag(common(el, { url: key, alt: el.getAttribute('aria-label') || '' }, ['xmlns', 'viewBox', 'viewbox', 'fill', 'width', 'height', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'preserveAspectRatio']), 'img'), 'Drawing') };
      };
      // An empty piece (a spacer, a coloured overlay, a menu icon's bar) is an empty Paragraph with its own tag, so it keeps
      // its place on the page and shows as a blank line in the editor.
      const emptyBlock = ({ el, tag }) => {
        if (el.children.length || el.textContent.trim() || ['IMG', 'VIDEO', 'BR', 'HR', 'INPUT'].includes(tag)) return undefined;
        return { name: 'core/paragraph', attrs: withTag(common(el, { content: '' }), tag.toLowerCase()) };
      };
      // The words the page opens with, whatever turn the live page was on when read.
      const rotating = (el, attrs, r) => {
        const c = el.cloneNode(true);
        const sp = [...c.children].find((x) => (x.getAttribute('class') || '') === r.className);
        if (sp) { sp.textContent = r.words[0]; attrs.content = innerHTML(c); }
        attrs.anypressAttrs = { ...(attrs.anypressAttrs || {}), rotate: r };
      };
      const headingBlock = ({ el, tag, path }) => {
        if (!/^H[1-6]$/.test(tag) || !inlineOnly(el)) return undefined;
        const attrs = common(el, { level: +tag[1], content: innerHTML(el) });
        if (rotateAt[path]) rotating(el, attrs, rotateAt[path]);
        return { name: 'core/heading', attrs };
      };
      const plainList = (el, tag) => (tag === 'UL' || tag === 'OL') && el.children.length && !hasText(el) && [...el.children].every((li) => li.tagName === 'LI' && inlineOnly(li));
      const listBlock = ({ el, tag }) => {
        if (!plainList(el, tag)) return undefined;
        return { name: 'core/list', attrs: common(el, tag === 'OL' ? { ordered: true } : {}), inner: [...el.children].map((li) => ({ name: 'core/list-item', attrs: common(li, { content: innerHTML(li) }) })) };
      };
      const detailsBlock = ({ el, tag }) => {
        const summary = el.firstElementChild;
        if (tag !== 'DETAILS' || summary?.tagName !== 'SUMMARY' || !inlineOnly(summary)) return undefined;
        return { name: 'core/details', attrs: common(el, { summary: summary.innerHTML, showContent: el.open }, ['open']), inner: [...el.children].slice(1).map((c) => block(c)).flat().filter(Boolean) };
      };
      const TEXTISH = new Set(['DIV', 'LABEL', 'BUTTON']);
      const textLike = (el, tag) => tag === 'P' || ((INLINE.has(tag) || TEXTISH.has(tag)) && inlineOnly(el) && (hasText(el) || !el.children.length));
      // A link or label with words only: a Paragraph whose own tag on the page is the link's or label's, so the words and
      // the link are edited in the editor as usual.
      const textBlock = ({ el, tag }) => {
        if (!textLike(el, tag)) return undefined;
        if (tag === 'BUTTON') left.push({ what: 'Button that needs the site\'s script', text: el.textContent.trim().slice(0, 40) });
        if (tag === 'A' && inlineOnly(el)) {
          // The link itself stays a link inside the paragraph, so the editor's link tool edits it; the paragraph has no tag.
          return { name: 'core/paragraph', attrs: { content: el.outerHTML.replace(/href="([^"]*)"/, (m, h) => `href="${abs(h).replace(/"/g, '&quot;')}"`), anypressAttrs: { tag: '' } } };
        }
        if (!inlineOnly(el)) return undefined;
        const attrs = common(el, { content: innerHTML(el) });
        return { name: 'core/paragraph', attrs: tag === 'P' ? attrs : withTag(attrs, tag.toLowerCase()) };
      };
      // Anything holding other things is a Group with the same tag and classes; words between pieces are Paragraphs.
      const groupAttrs = (el, tag, top) => {
        const attrs = common(el, {});
        const t = tag.toLowerCase();
        const g = GROUP.has(tag) ? (tag !== 'DIV' ? { ...attrs, tagName: t } : attrs) : withTag(attrs, t);
        if (top) g.metadata = { name: sectionName(el) };
        return g;
      };
      // An empty inline piece (a spacer, a menu icon's bar) would be dropped by the editor's text box, so it is its own empty Group.
      const emptyPiece = (n) => n.nodeType === 1 && !n.children.length && !n.textContent.trim() && !['IMG', 'BR'].includes(n.tagName);
      const inText = (n) => n.nodeType === 3 || (n.nodeType === 1 && !emptyPiece(n) && INLINE.has(n.tagName) && inlineOnly(n) && n.tagName !== 'A');
      const runHtml = (n) => (n.nodeType === 3 ? n.textContent.replace(/&/g, '&amp;').replace(/</g, '&lt;') : n.outerHTML);
      const pushBlock = (list, b) => { if (Array.isArray(b)) list.push(...b); else if (b) list.push(b); };
      const groupInner = (el) => {
        const inner = [];
        let run = [];
        const flush = () => {
          const html = run.map(runHtml).join('');
          if (html.trim()) inner.push({ name: 'core/paragraph', attrs: { content: html, anypressAttrs: { tag: '' } } });
          run = [];
        };
        for (const n of el.childNodes) {
          if (inText(n)) run.push(n);
          else if (n.nodeType === 1) { flush(); pushBlock(inner, block(n)); }
        }
        flush();
        return inner;
      };
      const groupBlock = ({ el, tag, top }) => {
        const g = groupAttrs(el, tag, top);
        if (tag === 'BUTTON') left.push({ what: 'Button that needs the site\'s script', text: (el.getAttribute('aria-label') || el.textContent).trim().slice(0, 40) });
        const inner = groupInner(el);
        return { name: 'core/group', attrs: { ...g, layout: { type: 'default' } }, inner };
      };
      const HANDLERS = [skipBlock, pinBlock, lottieBlock, formBlock, menuBlock, phoneBlock, imgBlock, pictureBlock, videoBlock, svgBlock, emptyBlock, headingBlock, listBlock, detailsBlock, textBlock];

      function block0(el, top = false) {
        const piece = { el, tag: el.tagName, top, path: window.__path(el) };
        for (const handler of HANDLERS) {
          const b = handler(piece);
          if (b !== undefined) return b;
        }
        return groupBlock(piece);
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

    if (Object.keys(rotateAt).length) await startRotate(browser, rotateAt);
    const motion = await allMotion(browser);
    // Answers that open and close, and the parts that switch, read on fresh loads of the live page.
    const skip = Object.keys(rotateAt);
    const expands = await readExpands(browser);
    const switches = await readSwitches(browser, skip);
    // Windows the page opens, and the lessons inside each: a switch of their own, reached by the clicks that open the window.
    const dialogs = await readDialogs(browser, switches);
    expands.dialogs = dialogIndex(dialogs);
    switches.push(...dialogLessons(dialogs));
    const extraMedia = expandIcons(expands);
    const fill = (blocks, filled) => blocks.flatMap((b) => (b && b.name === 'anypress/states' ? (filled[b.path] || []) : [b && b.inner ? { ...b, inner: fill(b.inner, filled) } : b])).filter(Boolean);
    // Each state of a part: a fresh load, the clicks that lead to it, then the part read as blocks; a part inside it that
    // switches too (show more inside a filter) gets its own states for that state.
    const capture = async (g, before) => {
      const out = [];
      const innerAll = innerParts(switches, g);
      // With "show more" buttons inside, each state comes once per set of them open: state number = k * div + open set.
      const div = moreDiv(g);
      for (let k = 0; k < g.states; k++) {
        for (let m = 0; m < div; m++) out.push(...await captureState(g, before, innerAll, { div, k, m }));
      }
      return out;
    };
    // One state of a part (number k, short or long), read as its first block.
    const captureState = async (g, before, innerAll, { div, k, m }) => {
      const clicks = stateClicks(g, before, k);
      // A part that only exists in one state (a window opened from one tab) is read in that state only.
      const inner = innerAll.filter((x) => !x.inState || clicks.includes(x.inState));
      const filled = {};
      for (const x of inner) filled[x.region] = await capture(x, clicks);
      const p = await stateAt(browser, clicks);
      if (m && !(await showMore(p, g, m))) { await p.close(); return []; }
      const picks = statePicks(g, k, m, div);
      if (g.kind === 'lesson') await lessonPicks(browser, p, g, clicks, div, picks);
      const regions = Object.fromEntries(inner.map((x) => [x.region, true]));
      const r = await p.evaluate(READ, [lottieAt, stillAt, rotateAt, regions, picks, expands, g.region, motion]);
      await p.close();
      extraMedia.push(...r.media);
      const blocks = fill(r.blocks, filled);
      if (blocks[0]) blocks[0].attrs.anypressAttrs = { ...(blocks[0].attrs.anypressAttrs || {}), state: { group: g.id, k: k * div + m, first: g.first * div } };
      return blocks.slice(0, 1);
    };
    const top = switches.filter((x) => !switches.some((y) => y !== x && inside(x.region, y.region)));
    const filledTop = {};
    for (const g of top) filledTop[g.region] = await capture(g, []);
    const tree = await page.evaluate(READ, [lottieAt, stillAt, rotateAt, Object.fromEntries(top.map((g) => [g.region, true])), outerPicks(switches), expands, null, motion]);
    tree.blocks = fill(tree.blocks, filledTop);
    addMedia(tree.media, extraMedia);
    tree.motion = { reveal: Object.keys(motion.reveal).length, scenes: Object.keys(motion.scenes).length, frames: Object.keys(motion.frames).length };
    tree.switches = switches.map(({ id, kind, region, states, first, outside, more }) => ({ id, kind, region, states, first, outside, more: !!more }));
    if (tree.menus.phonePath) await addPhoneMenu(browser, page, tree);
    return tree;
  };
}
