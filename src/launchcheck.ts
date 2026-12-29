// The launch check (docs/launch-check.md): once a store's own domain points at the store server, one look at the
// website the way visitors and search engines see it, so a self-serve owner learns about a broken form or a page
// hidden from Google before their customers do. Every 10 minutes the API looks for stores whose main domain is their
// own and not yet checked; for each that points here it checks, from outside, that the website opens on https, that
// http:// and the old platform address send visitors there, and that no published page tells search engines to
// stay away. Then the store itself (AnyPress Client's POST /site/launch-check) test-submits every form, confirms the
// entry reached FluentCRM, takes the test entries out again, and emails the owner the whole list from its own
// sending address, which is the email check. When the store can't send it, the API sends the same list in the
// storefront's brand. The list stays on the store's row for the shop's My website card (GET /v1/tenants/launch-check),
// where "Check again" (POST) runs it once more, without the email.
import type { PgBoss } from 'pg-boss';
import { sendLaunchCheck, type AuthMail } from './authmail.ts';
import { brandedMail } from './branding.ts';
import type { Pool } from './db.ts';
import { defaultNet, domainPointsHere, type DomainConnectNet } from './domainconnect.ts';
import { publicFetch } from './publicfetch.ts';
import { ensureQueue } from './queue.ts';
import type { SiteRequest, SiteResponse } from './sitekeys.ts';
import { Status } from './status.ts';

const LAUNCH_CHECK_QUEUE = 'launch-checks';
/** How long a domain that points here may wait for its https certificate before https is reported as failed. */
const CERTIFICATE_WAIT_MS = 2 * 3600_000;
/** Published pages read for search engine settings, at most. */
const MAX_PAGES = 30;
/** Stores checked in one round, at most; the rest wait for the next. */
const MAX_STORES = 10;
const PAGE_TIMEOUT_MS = 15_000;

export type LaunchItemStatus = 'pass' | 'warn' | 'fail';

/** One line of the list: what was checked, how it went, and for anything not passed, what to fix. */
export interface LaunchItem {
  id: string;
  title: string;
  status: LaunchItemStatus;
  detail: string;
}

/** The store's launch check, for the shop's My website card. */
export interface LaunchCheck {
  domainName: string;
  /** waiting: the domain doesn't point here yet (or its https certificate is still being made); done: checked. */
  status: 'waiting' | 'done';
  checkedAt: string | null;
  items: LaunchItem[];
  /** Who the result was emailed to; null when no email went out (a check run again from the card sends none). */
  emailedTo: string | null;
}

export type StoreCall = (storeId: string, domain: string, request: SiteRequest) => Promise<SiteResponse>;

export interface LaunchCheckDeps {
  pool: Pool;
  storesDomain: string;
  ipv6?: string;
  /** Calls the store's AnyPress Client site routes (src/sitekeys.ts); without it only the outside checks run. */
  siteCall?: StoreCall;
  /** The platform's email, for the copy the API sends when the store can't send its own. */
  mail?: AuthMail;
  net?: DomainConnectNet;
  /** Reads the website from outside; publicFetch by default (GET only, never follows redirects). */
  fetch?: typeof fetch;
  now?: () => number;
  log?: Pick<Console, 'log' | 'error'>;
}

type Row = {
  id: string;
  name: string;
  product_id: string;
  wp_options: Record<string, unknown> | null;
  owner_notified_to: string | null;
  domain_name: string;
  base_domain: string | null;
  checked_domain: string | null;
  first_pointed_at: Date | null;
  email: boolean | null;
  request: number | null;
};

/** The store's owner email: its admin_email as the create set it (not the template's placeholder), else who was told it's ready. */
function ownerEmail(row: Pick<Row, 'wp_options' | 'owner_notified_to'>): string | null {
  const email = typeof row.wp_options?.admin_email === 'string' ? row.wp_options.admin_email.trim().toLowerCase() : '';
  if (email && !email.endsWith('.invalid')) return email;
  return row.owner_notified_to?.trim().toLowerCase() || null;
}

const reason = (err: unknown) => {
  const e = err as Error & { cause?: { code?: string; message?: string } };
  return e.cause?.code ?? e.cause?.message ?? e.message;
};

/** Where a redirect answer sends the visitor, as an absolute URL; null when the answer isn't a redirect. */
function redirectTarget(response: Response, from: string): string | null {
  if (![301, 302, 303, 307, 308].includes(response.status)) return null;
  const location = response.headers.get('location');
  if (!location) return null;
  try {
    return new URL(location, from).toString();
  } catch {
    return null;
  }
}

const sendsTo = (target: string | null, domain: string) => {
  if (!target) return false;
  const url = new URL(target);
  return url.protocol === 'https:' && url.hostname === domain;
};

/** Whether a page's answer tells search engines not to list it: its X-Robots-Tag header or a robots meta tag. */
export function hiddenFromSearch(headers: Headers, html: string): boolean {
  if (/noindex|\bnone\b/i.test(headers.get('x-robots-tag') ?? '')) return true;
  for (const tag of outsideComments(html).match(/<meta\b[^>]*>/gi) ?? []) {
    const attrs = metaAttributes(tag);
    if (/^(robots|googlebot)$/i.test(attrs.name ?? '') && /\b(noindex|none)\b/i.test(attrs.content ?? '')) return true;
  }
  return false;
}

/** The page's HTML without its comments, so a commented-out tag doesn't count. */
function outsideComments(html: string): string {
  const [first = '', ...rest] = html.split('<!--');
  return first + rest.map((part) => {
    const end = part.indexOf('-->');
    return end === -1 ? '' : part.slice(end + 3);
  }).join('');
}

/** A meta tag's attributes, quoted or not, by lowercase name. */
function metaAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const m of tag.matchAll(/([a-z-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi)) {
    attrs[m[1]!.toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
  }
  return attrs;
}

/**
 * The checks made from outside, as a visitor: https, http:// and the old address sending visitors on, and the
 * published pages' search engine settings. `httpsWorks` is false when the website didn't open on https at all.
 */
export async function outsideChecks(
  domain: string,
  baseDomain: string | null,
  pagePaths: string[],
  fetchImpl: typeof fetch,
): Promise<{ httpsWorks: boolean; items: LaunchItem[] }> {
  const get = (url: string) => fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(PAGE_TIMEOUT_MS) });
  const https = await httpsCheck(domain, get);
  const items: LaunchItem[] = [https.item];
  items.push(
    await redirectCheck(get, `http://${domain}/`, domain, {
      id: 'http-redirect',
      title: 'http:// sends visitors to https://',
      status: 'fail',
      pass: `Visitors who type http://${domain} are sent to the secure address.`,
      wrong: (target) => `Visitors who type http://${domain} are not sent to the secure address${target ? ` (they go to ${target})` : ''}. If a redirect plugin or rule sends them elsewhere, remove it; otherwise write to support.`,
      down: (why) => `http://${domain} did not answer (${why}). Check that the domain's A record is the only address it has, then write to support.`,
    }),
  );
  if (baseDomain) {
    items.push(
      await redirectCheck(get, `https://${baseDomain}/`, domain, {
        id: 'old-address',
        title: 'Old address sends visitors to the new one',
        status: 'warn',
        pass: `Links to ${baseDomain} still work: they lead to ${domain}.`,
        wrong: (target) => `${baseDomain} does not send visitors on to ${domain}${target ? ` (it goes to ${target})` : ''}. Links you shared with the old address may not reach the new one: write to support.`,
        down: (why) => `${baseDomain} did not answer (${why}). Links you shared with the old address may not reach your website: write to support.`,
      }),
    );
  }
  if (https.homePage) items.push(await searchCheck(domain, https.homePage, pagePaths, get));
  return { httpsWorks: https.works, items };
}

type Get = (url: string) => Promise<Response>;

/** Whether the home page opens on https, with the page itself for the search check. */
async function httpsCheck(domain: string, get: Get): Promise<{ works: boolean; item: LaunchItem; homePage: { response: Response; html: string } | null }> {
  const home = `https://${domain}/`;
  let homePage: { response: Response; html: string } | null = null;
  let error: string | null = null;
  try {
    const response = await get(home);
    homePage = { response, html: await response.text() };
    if (response.status >= 400) error = `the home page answered with an error (${response.status})`;
  } catch (err) {
    error = reason(err);
  }
  const item: LaunchItem =
    error === null
      ? { id: 'https', title: 'Secure address', status: 'pass', detail: `Your website opens securely at ${home}` }
      : {
          id: 'https',
          title: 'Secure address',
          status: 'fail',
          detail: `Your website does not open securely at ${home} yet (${error}). Check that the domain's A record is the only address it has, then write to support so we can look at the certificate.`,
        };
  return { works: error === null, item, homePage };
}

/** Whether `from` sends visitors on to `domain`; `status` is what a wrong answer counts as. */
async function redirectCheck(
  get: Get,
  from: string,
  domain: string,
  text: { id: string; title: string; status: 'warn' | 'fail'; pass: string; wrong: (target: string | null) => string; down: (why: string) => string },
): Promise<LaunchItem> {
  const { id, title, status } = text;
  try {
    const target = redirectTarget(await get(from), from);
    if (sendsTo(target, domain)) return { id, title, status: 'pass', detail: text.pass };
    return { id, title, status, detail: text.wrong(target) };
  } catch (err) {
    return { id, title, status, detail: text.down(reason(err)) };
  }
}

/** Whether search engines may list the home page and every published page the store named. */
async function searchCheck(
  domain: string,
  homePage: { response: Response; html: string },
  pagePaths: string[],
  get: Get,
): Promise<LaunchItem> {
  const title = 'Search engines can list your pages';
  if (homePage.response.ok && hiddenFromSearch(homePage.response.headers, homePage.html)) {
    return {
      id: 'search',
      title,
      status: 'fail',
      detail: 'Your home page tells search engines not to list it. In wp-admin, open Settings > Reading and untick "Discourage search engines from indexing this site", then check the home page\'s Robots Meta in its Rank Math box.',
    };
  }
  const paths = [...new Set(pagePaths.filter((p) => p.startsWith('/') && p !== '/'))].slice(0, MAX_PAGES);
  const found: Record<PageSetting, string[]> = { hidden: [], listed: [], unread: [] };
  for (let i = 0; i < paths.length; i += 5) {
    const read = await Promise.all(paths.slice(i, i + 5).map(async (path) => ({ path, setting: await pageSetting(get, `https://${domain}${path}`) })));
    for (const { path, setting } of read) found[setting].push(path);
  }
  return searchResult(title, found);
}

/** The search item from what the pages said. */
function searchResult(title: string, found: Record<PageSetting, string[]>): LaunchItem {
  if (found.hidden.length) {
    const one = found.hidden.length === 1;
    return {
      id: 'search',
      title,
      status: 'fail',
      detail: `${one ? 'This page tells' : 'These pages tell'} search engines not to list ${one ? 'it' : 'them'}: ${found.hidden.join(', ')}. Edit each page in wp-admin and set Robots Meta to Index in its Rank Math box, unless you meant to hide it.`,
    };
  }
  const listed = found.listed.length;
  const others = listed ? ` and the ${listed} other published ${listed === 1 ? 'page' : 'pages'}` : '';
  if (!found.unread.length) return { id: 'search', title, status: 'pass', detail: `Search engines may list your home page${others}.` };
  const one = found.unread.length === 1;
  return {
    id: 'search',
    title,
    status: 'warn',
    detail: `Search engines may list your home page${others}, but ${one ? 'this page' : 'these pages'} did not open, so we could not check: ${found.unread.join(', ')}. Open ${one ? 'it' : 'them'} on your website, then press Check again.`,
  };
}

type PageSetting = 'hidden' | 'listed' | 'unread';

/** Whether one published page tells search engines not to list it; unread when it doesn't open. */
async function pageSetting(get: Get, url: string): Promise<PageSetting> {
  try {
    const response = await get(url);
    if (!response.ok) return 'unread';
    return hiddenFromSearch(response.headers, await response.text()) ? 'hidden' : 'listed';
  } catch {
    return 'unread';
  }
}

/** What the store's own check answered: its items (forms and email), and whether it emailed the owner. */
type StoreAnswer = { items: LaunchItem[]; emailed: boolean };

const isItem = (v: any): v is LaunchItem =>
  v && typeof v.id === 'string' && typeof v.title === 'string' && ['pass', 'warn', 'fail'].includes(v.status) && typeof v.detail === 'string';

/** The published pages' paths, from the store; [] when it can't be asked. */
async function storePages(deps: LaunchCheckDeps, row: Row): Promise<string[]> {
  if (!deps.siteCall) return [];
  try {
    const answer = await deps.siteCall(row.id, row.domain_name, { method: 'GET', path: '/launch-check' });
    const pages = (answer.body as { pages?: unknown })?.pages;
    return answer.status === 200 && Array.isArray(pages) ? pages.filter((p): p is string => typeof p === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * The store's own checks, run with the outside checks' list so its email holds everything; 'old' when its AnyPress
 * Client has no launch check yet (404), null when it can't be asked.
 */
async function storeChecks(deps: LaunchCheckDeps, row: Row, items: LaunchItem[], to: string | null): Promise<StoreAnswer | 'old' | null> {
  if (!deps.siteCall) return null;
  try {
    const answer = await deps.siteCall(row.id, row.domain_name, { method: 'POST', path: '/launch-check', body: { domain: row.domain_name, to, items } });
    const body = answer.body as { items?: unknown; emailed?: unknown };
    if (answer.status === 404) return 'old';
    if (answer.status !== 200 || !Array.isArray(body?.items)) {
      deps.log?.error(`Launch check of ${row.domain_name}: the store answered ${answer.status}`);
      return null;
    }
    return { items: body.items.filter(isItem), emailed: body.emailed === true };
  } catch (err) {
    deps.log?.error(`Launch check of ${row.domain_name}: the store could not be asked: ${(err as Error).message}`);
    return null;
  }
}

/** Checks one store whose domain points here; false when it should wait for its certificate and be tried again. */
async function checkStore(deps: LaunchCheckDeps, row: Row, firstPointedAt: number): Promise<boolean> {
  const now = deps.now?.() ?? Date.now();
  const outside = await outsideChecks(row.domain_name, row.base_domain, await storePages(deps, row), deps.fetch ?? publicFetch);
  // The certificate is made once the domain points here: give it time before calling https broken.
  if (!outside.httpsWorks && now - firstPointedAt < CERTIFICATE_WAIT_MS) return false;

  const to = row.email !== false ? ownerEmail(row) : null;
  const store = outside.httpsWorks ? await storeChecks(deps, row, outside.items, to) : null;
  const { items, emailedTo } = await result(deps, row, to, outside.items, store);
  // A "Check again" pressed while this ran asked for a new round: leave the row waiting for it.
  await deps.pool.query(
    'UPDATE tenant_launch_checks SET checked_at = now(), items = $2, emailed_to = $3 WHERE tenant_id = $1 AND domain_name = $4 AND request = $5',
    [row.id, JSON.stringify(items), emailedTo, row.domain_name, row.request],
  );
  deps.log?.log(`Launch check of ${row.domain_name}: ${items.filter((i) => i.status !== 'pass').length} of ${items.length} need a look${emailedTo ? `, emailed ${emailedTo}` : ''}`);
  return true;
}

/** The list to keep, and who got it: the store's own answer, or the outside checks with why the forms weren't tested. */
async function result(
  deps: LaunchCheckDeps,
  row: Row,
  to: string | null,
  outside: LaunchItem[],
  store: StoreAnswer | 'old' | null,
): Promise<{ items: LaunchItem[]; emailedTo: string | null }> {
  if (store !== null && store !== 'old') {
    if (!to || store.emailed) return { items: store.items, emailedTo: store.emailed ? to : null };
    return { items: store.items, emailedTo: await emailInstead(deps, row, to, store.items, true) };
  }
  const items = [...outside, store === 'old' ? FORMS_NOT_YET : FORMS_UNTESTED];
  return { items, emailedTo: to ? await emailInstead(deps, row, to, items, false) : null };
}

const FORMS_UNTESTED: LaunchItem = {
  id: 'forms',
  title: 'Forms send their entries',
  status: 'fail',
  detail: 'Your forms could not be tested because the website did not answer. Once the secure address works, press Check again.',
};

const FORMS_NOT_YET: LaunchItem = {
  id: 'forms',
  title: 'Forms send their entries',
  status: 'warn',
  detail: 'Your website\'s AnyPress plugin can\'t test forms yet. It gets the form test with the next store update; press Check again after that, or send each form once yourself.',
};

/**
 * The owner's email when the store didn't send it, in the storefront's brand; the address it went to, or null.
 * The list says why it came from us: the store answered but couldn't send, or it wasn't asked.
 */
async function emailInstead(deps: LaunchCheckDeps, row: Row, to: string, items: LaunchItem[], storeAnswered: boolean): Promise<string | null> {
  const title = 'Email from your website';
  if (storeAnswered && !items.some((i) => i.id === 'email')) {
    items.push({
      id: 'email',
      title,
      status: 'fail',
      detail: 'Your website could not send this email, so it came from us instead. Check the sending domain on your My website card, or write to support.',
    });
  }
  if (!deps.mail) return null;
  const sent = storeAnswered
    ? items
    : [...items, { id: 'email', title, status: 'warn' as const, detail: 'Your website was not asked to send this email, so it came from us and its own email was not tested. Press Check again once the forms can be tested.' }];
  try {
    const mail = await brandedMail(deps.pool, deps.mail, row.product_id);
    await sendLaunchCheck({ ...mail, poweredBy: undefined }, to, { site: row.name, domain: row.domain_name, items: sent });
  } catch (err) {
    deps.log?.error(`Launch check of ${row.domain_name}: the email to ${to} failed: ${(err as Error).message}`);
    return null;
  }
  if (sent !== items) items.push(sent.at(-1)!);
  return to;
}

/**
 * One round: every live store whose main domain is its own and not checked yet. A domain that doesn't point here
 * yet waits for a later round; one that points here is checked once.
 */
export async function runLaunchChecks(deps: LaunchCheckDeps): Promise<number> {
  const { rows } = await deps.pool.query<Row>(
    `SELECT t.id, t.name, t.product_id, t.wp_options, t.owner_notified_to, d.domain_name,
            (SELECT b.domain_name FROM tenant_domains b WHERE b.tenant_id = t.id AND b.is_base LIMIT 1) AS base_domain,
            lc.domain_name AS checked_domain, lc.first_pointed_at, lc.email, lc.request
       FROM tenants t
       JOIN tenant_domains d ON d.tenant_id = t.id AND d.is_main AND NOT d.is_base
       LEFT JOIN tenant_launch_checks lc ON lc.tenant_id = t.id
      WHERE t.status = $1 AND NOT t.is_suspended AND NOT t.on_hold
        AND (lc.tenant_id IS NULL OR lc.domain_name <> d.domain_name OR lc.checked_at IS NULL)
      ORDER BY lc.tried_at NULLS FIRST, t.date_created
      LIMIT $2`,
    [Status.Done, MAX_STORES],
  );
  let checked = 0;
  for (const row of rows) {
    try {
      // A new main domain starts over: its check, and its email.
      if (row.checked_domain !== row.domain_name) {
        const { rows: reset } = await deps.pool.query<{ request: number }>(
          `INSERT INTO tenant_launch_checks (tenant_id, domain_name) VALUES ($1, $2)
           ON CONFLICT (tenant_id) DO UPDATE SET domain_name = $2, first_pointed_at = NULL, checked_at = NULL, items = NULL, emailed_to = NULL,
             email = true, request = tenant_launch_checks.request + 1
           RETURNING request`,
          [row.id, row.domain_name],
        );
        row.first_pointed_at = null;
        row.email = true;
        row.request = reset[0]!.request;
      }
      // Rounds take the stores tried longest ago first, so domains that never point here can't hold back the rest.
      await deps.pool.query('UPDATE tenant_launch_checks SET tried_at = now() WHERE tenant_id = $1', [row.id]);
      if (!(await domainPointsHere(deps.storesDomain, row.domain_name, deps.net ?? defaultNet, deps.ipv6))) continue;
      let firstPointedAt = row.first_pointed_at?.getTime();
      if (firstPointedAt === undefined) {
        firstPointedAt = deps.now?.() ?? Date.now();
        await deps.pool.query('UPDATE tenant_launch_checks SET first_pointed_at = $2 WHERE tenant_id = $1', [row.id, new Date(firstPointedAt)]);
      }
      if (await checkStore(deps, row, firstPointedAt)) checked++;
    } catch (err) {
      deps.log?.error(`Launch check of ${row.domain_name} failed: ${(err as Error).message}`);
    }
  }
  return checked;
}

/** The store's launch check for its main domain; null while the store's address is the platform's own. */
export async function getLaunchCheck(pool: Pool, tenantId: string): Promise<LaunchCheck | null> {
  const { rows } = await pool.query(
    `SELECT d.domain_name, lc.domain_name AS checked_domain, lc.checked_at, lc.items, lc.emailed_to
       FROM tenant_domains d LEFT JOIN tenant_launch_checks lc ON lc.tenant_id = d.tenant_id
      WHERE d.tenant_id = $1 AND d.is_main AND NOT d.is_base`,
    [tenantId],
  );
  const row = rows[0];
  if (!row) return null;
  const current = row.checked_domain === row.domain_name && row.checked_at;
  return {
    domainName: row.domain_name,
    status: current ? 'done' : 'waiting',
    checkedAt: current ? new Date(row.checked_at).toISOString() : null,
    items: current ? (row.items ?? []) : [],
    emailedTo: current ? row.emailed_to : null,
  };
}

/** "Check again" on the card: the next round checks the store's main domain once more, without the email. */
export async function recheckLaunch(pool: Pool, tenantId: string): Promise<LaunchCheck | null> {
  await pool.query(
    `INSERT INTO tenant_launch_checks (tenant_id, domain_name, email)
     SELECT d.tenant_id, d.domain_name, false FROM tenant_domains d WHERE d.tenant_id = $1 AND d.is_main AND NOT d.is_base
     ON CONFLICT (tenant_id) DO UPDATE SET domain_name = EXCLUDED.domain_name, checked_at = NULL, items = NULL, emailed_to = NULL, email = false,
       request = tenant_launch_checks.request + 1, tried_at = NULL,
       first_pointed_at = CASE WHEN tenant_launch_checks.domain_name = EXCLUDED.domain_name THEN tenant_launch_checks.first_pointed_at END`,
    [tenantId],
  );
  return getLaunchCheck(pool, tenantId);
}

/** Runs a round every 10 minutes. */
export async function startLaunchChecks(boss: PgBoss, deps: LaunchCheckDeps): Promise<void> {
  await ensureQueue(boss, LAUNCH_CHECK_QUEUE, { retryLimit: 0, expireInSeconds: 3600 });
  await boss.schedule(LAUNCH_CHECK_QUEUE, '*/10 * * * *');
  await boss.work(LAUNCH_CHECK_QUEUE, { pollingIntervalSeconds: 60 }, async () => {
    await runLaunchChecks(deps);
  });
}
