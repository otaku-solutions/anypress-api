// The launch check (src/launchcheck.ts): from outside (https, http:// and the old address sending visitors on, pages
// hidden from search engines), then the store's own check (forms, email), the result for the shop's card (validated
// against openapi/store-mail.yaml) and Check again.
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { hiddenFromSearch, outsideChecks, runLaunchChecks, type LaunchCheckDeps, type LaunchItem } from '../src/launchcheck.ts';
import { createAjv } from '../src/openapi.ts';
import type { SiteRequest } from '../src/sitekeys.ts';
import { Status } from '../src/status.ts';
import { OWNER, setup, waitFor, type TestContext } from './helpers.ts';

const storeSpec: any = parse(readFileSync(new URL('../openapi/store-mail.yaml', import.meta.url), 'utf8'));
const ajv = createAjv();
ajv.addSchema({ components: storeSpec.components }, 'store');
const validateAnswer = ajv.compile(
  JSON.parse(JSON.stringify(storeSpec.paths['/v1/tenants/launch-check'].get.responses['200'].content['application/json'].schema).replaceAll('"#/components', '"store#/components')),
);

const SERVER = '203.0.113.7';

/** Answers by URL: a status, headers and a body, or an error as a failed connection. */
type Page = { status?: number; headers?: Record<string, string>; body?: string } | Error;
function fakeFetch(pages: Record<string, Page>): typeof fetch {
  return (async (input: string | URL | Request) => {
    const page = pages[String(input)];
    if (!page) throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } });
    if (page instanceof Error) throw page;
    return new Response(page.body ?? '<html><head></head></html>', { status: page.status ?? 200, headers: page.headers });
  }) as typeof fetch;
}

/** A website that does everything right at `domain`, moved from `base`. */
const goodSite = (domain: string, base: string): Record<string, Page> => ({
  [`https://${domain}/`]: { body: '<html><head><meta name="robots" content="index, follow"></head></html>' },
  [`http://${domain}/`]: { status: 301, headers: { location: `https://${domain}/` } },
  [`https://${base}/`]: { status: 301, headers: { location: `https://${domain}/` } },
});

describe('from outside', () => {
  it('passes a website that opens on https, sends http:// and the old address on, and hides no page', async () => {
    const pages = { ...goodSite('shop.example.com', 't-1.stores.example'), 'https://shop.example.com/about/': {} };
    const { httpsWorks, items } = await outsideChecks('shop.example.com', 't-1.stores.example', ['/about/', '/'], fakeFetch(pages));
    expect(httpsWorks).toBe(true);
    expect(items.map((i) => [i.id, i.status])).toEqual([['https', 'pass'], ['http-redirect', 'pass'], ['old-address', 'pass'], ['search', 'pass']]);
    expect(items.at(-1)!.detail).toContain('the 1 other published page');
  });

  it('names each thing to fix', async () => {
    const pages: Record<string, Page> = {
      'https://shop.example.com/': {},
      'http://shop.example.com/': { status: 200 },
      'https://t-1.stores.example/': { status: 302, headers: { location: 'https://elsewhere.example/' } },
      'https://shop.example.com/private/': { headers: { 'x-robots-tag': 'noindex, nofollow' } },
      'https://shop.example.com/thanks/': { body: '<meta content="noindex" name="robots">' },
      'https://shop.example.com/gone/': new TypeError('fetch failed'),
    };
    const { items } = await outsideChecks('shop.example.com', 't-1.stores.example', ['/private/', '/thanks/', '/gone/'], fakeFetch(pages));
    const byId = Object.fromEntries(items.map((i) => [i.id, i]));
    expect(byId['http-redirect']).toMatchObject({ status: 'fail' });
    expect(byId['old-address']).toMatchObject({ status: 'warn' });
    expect(byId['old-address']!.detail).toContain('https://elsewhere.example/');
    expect(byId.search).toMatchObject({ status: 'fail' });
    expect(byId.search!.detail).toContain('/private/, /thanks/');
    expect(byId.search!.detail).not.toContain('/gone/');
    expect(byId.search!.detail).toContain('Rank Math');
  });

  it('says how to let search engines in when the home page hides', async () => {
    const pages = { ...goodSite('shop.example.com', 'b.example'), 'https://shop.example.com/': { body: "<meta name='robots' content='noindex, nofollow' />" } };
    const { items } = await outsideChecks('shop.example.com', 'b.example', [], fakeFetch(pages));
    expect(items.find((i) => i.id === 'search')).toMatchObject({ status: 'fail' });
    expect(items.find((i) => i.id === 'search')!.detail).toContain('Discourage search engines');
  });

  it('fails https when the website does not open securely, and checks no pages then', async () => {
    const pages: Record<string, Page> = { 'https://shop.example.com/': new TypeError('fetch failed', { cause: { code: 'CERT_HAS_EXPIRED' } }) };
    const { httpsWorks, items } = await outsideChecks('shop.example.com', null, ['/a/'], fakeFetch(pages));
    expect(httpsWorks).toBe(false);
    expect(items[0]).toMatchObject({ id: 'https', status: 'fail' });
    expect(items[0]!.detail).toContain('CERT_HAS_EXPIRED');
    expect(items.map((i) => i.id)).toEqual(['https', 'http-redirect']);
  });

  it('reads noindex only from robots meta tags and the X-Robots-Tag header', () => {
    expect(hiddenFromSearch(new Headers(), '<meta name="description" content="noindex is a word">')).toBe(false);
    expect(hiddenFromSearch(new Headers(), '<meta name="googlebot" content="none">')).toBe(true);
    expect(hiddenFromSearch(new Headers({ 'x-robots-tag': 'none' }), '')).toBe(true);
    expect(hiddenFromSearch(new Headers({ 'x-robots-tag': 'index' }), '<meta name="robots" content="max-image-preview:large">')).toBe(false);
    // Minified pages drop the quotes; a commented-out tag doesn't count.
    expect(hiddenFromSearch(new Headers(), '<meta name=robots content=noindex>')).toBe(true);
    expect(hiddenFromSearch(new Headers(), '<!-- <meta name="robots" content="noindex"> -->')).toBe(false);
  });

  it('fails https when the home page answers with an error', async () => {
    const pages = { ...goodSite('shop.example.com', 'b.example'), 'https://shop.example.com/': { status: 404 } };
    const { items } = await outsideChecks('shop.example.com', 'b.example', [], fakeFetch(pages));
    expect(items[0]).toMatchObject({ id: 'https', status: 'fail' });
    expect(items[0]!.detail).toContain('404');
  });

  it('lists pages that did not open instead of passing them', async () => {
    const pages = { ...goodSite('shop.example.com', 'b.example'), 'https://shop.example.com/a/': {}, 'https://shop.example.com/b/': { status: 500 } };
    const { items } = await outsideChecks('shop.example.com', 'b.example', ['/a/', '/b/', '/c/'], fakeFetch(pages));
    const search = items.find((i) => i.id === 'search')!;
    expect(search.status).toBe('warn');
    expect(search.detail).toContain('the 1 other published page');
    expect(search.detail).toContain('/b/, /c/');
  });
});

describe('the round', () => {
  let t: TestContext;
  let tenant: { id: string; externalId: string };
  let base: string;
  const net = {
    a: {} as Record<string, string[]>,
    resolve4: async (name: string) => net.a[name] ?? [],
    resolve6: async () => [] as string[],
    resolveTxt: async () => [] as string[][],
    fetch,
  };
  let pages: Record<string, Page>;
  let calls: SiteRequest[];
  let storeAnswer: { status: number; body: unknown } | Error;
  let now: number;
  const deps = (): LaunchCheckDeps => ({
    pool: t.pool,
    storesDomain: 'stores.waas.example',
    net,
    fetch: fakeFetch(pages),
    now: () => now,
    siteCall: async (_storeId, _domain, request) => {
      calls.push(request);
      if (request.method === 'GET') return { status: 200, body: { pages: ['/about/', '/hidden/'] } };
      if (storeAnswer instanceof Error) throw storeAnswer;
      return storeAnswer;
    },
  });
  const card = async () => {
    const res = await t.call('GET', `/v1/tenants/launch-check?externalId=${tenant.externalId}`);
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(validateAnswer(body), ajv.errorsText(validateAnswer.errors)).toBe(true);
    return (body as { launchCheck: any }).launchCheck;
  };

  beforeAll(async () => {
    t = await setup();
    const res = await t.call('POST', '/v1/versions', { body: { name: 'v1', phpVersion: '8.3', wordPressVersion: '6.8', useCustomUpload: true } });
    const versionId = ((await res.json()) as { id: string }).id;
    await waitFor(async () => ((await (await t.call('GET', `/v1/versions?versionId=${versionId}`)).json()) as any[])[0]?.statusCode === Status.Done);
    await t.call('PUT', '/v1/versions/production', { body: { versionId } });
    tenant = (await (await t.call('POST', '/v1/tenants', { body: { ...OWNER, name: 'Launch Shop' } })).json()) as { id: string; externalId: string };
    await waitFor(async () => ((await (await t.call('GET', `/v1/tenants?externalId=${tenant.externalId}`)).json()) as any[])[0]?.statusCode === Status.Done);
    base = (await t.pool.query('SELECT domain_name FROM tenant_domains WHERE tenant_id = $1 AND is_base', [tenant.id])).rows[0].domain_name;
    net.a['www.stores.waas.example'] = [SERVER];
  });
  afterAll(async () => {
    await t.close();
  });
  /** Makes `domain` the store's own main domain, pointing here, with a site that does everything right. */
  const ownDomain = async (domain: string) => {
    await t.pool.query('UPDATE tenant_domains SET is_main = false WHERE tenant_id = $1', [tenant.id]);
    await t.pool.query('DELETE FROM tenant_domains WHERE tenant_id = $1 AND NOT is_base', [tenant.id]);
    await t.pool.query('INSERT INTO tenant_domains (tenant_id, domain_name, is_main) VALUES ($1, $2, true)', [tenant.id, domain]);
    net.a[domain] = [SERVER];
    pages = goodSite(domain, base);
  };
  beforeEach(() => {
    calls = [];
    now = Date.parse('2026-12-29T18:00:00Z');
    pages = { ...goodSite('launch.example.com', base), 'https://launch.example.com/about/': {}, 'https://launch.example.com/hidden/': { body: '<meta name="robots" content="noindex">' } };
    storeAnswer = { status: 200, body: { emailed: true, items: [] } };
  });

  it('has nothing to show while the store is on its platform address', async () => {
    expect(await card()).toBeNull();
    expect(await runLaunchChecks(deps())).toBe(0);
  });

  it('waits until the domain points here, then checks once and emails the owner from the store', async () => {
    await t.pool.query('UPDATE tenant_domains SET is_main = false WHERE tenant_id = $1', [tenant.id]);
    await t.pool.query('INSERT INTO tenant_domains (tenant_id, domain_name, is_main) VALUES ($1, $2, true)', [tenant.id, 'launch.example.com']);
    net.a['launch.example.com'] = ['198.51.100.9'];
    expect(await runLaunchChecks(deps())).toBe(0);
    expect(calls).toEqual([]);
    expect(await card()).toMatchObject({ domainName: 'launch.example.com', status: 'waiting', items: [], checkedAt: null });

    net.a['launch.example.com'] = [SERVER];
    const forms: LaunchItem = { id: 'form-3', title: 'Contact form', status: 'pass', detail: 'The test entry arrived and reached FluentCRM.' };
    const email: LaunchItem = { id: 'email', title: 'Email from your website', status: 'pass', detail: 'This email came from your website.' };
    storeAnswer = { status: 200, body: { emailed: true, items: 'set below' } };
    const d = deps();
    d.siteCall = async (_s, _d, request) => {
      calls.push(request);
      if (request.method === 'GET') return { status: 200, body: { pages: ['/about/', '/hidden/'] } };
      const sent = (request.body as { items: LaunchItem[] }).items;
      return { status: 200, body: { emailed: true, items: [...sent, forms, email] } };
    };
    expect(await runLaunchChecks(d)).toBe(1);
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post).toMatchObject({ path: '/launch-check', body: { domain: 'launch.example.com', to: OWNER.wordPressUserEmail } });
    expect((post.body as { items: LaunchItem[] }).items.find((i) => i.id === 'search')!.detail).toContain('/hidden/');

    const check = await card();
    expect(check).toMatchObject({ status: 'done', emailedTo: OWNER.wordPressUserEmail });
    expect(check.items.map((i: LaunchItem) => [i.id, i.status])).toEqual([
      ['https', 'pass'], ['http-redirect', 'pass'], ['old-address', 'pass'], ['search', 'fail'], ['form-3', 'pass'], ['email', 'pass'],
    ]);

    // Checked once: the next round leaves it alone.
    calls = [];
    expect(await runLaunchChecks(deps())).toBe(0);
    expect(calls).toEqual([]);
  });

  it('runs again from the card without the email', async () => {
    await ownDomain('again.example.com');
    expect(await runLaunchChecks(deps())).toBe(1);
    calls = [];
    const res = await t.call('POST', `/v1/tenants/launch-check?externalId=${tenant.externalId}`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).launchCheck).toMatchObject({ status: 'waiting', items: [] });
    storeAnswer = { status: 200, body: { emailed: false, items: [{ id: 'form-3', title: 'Form: Contact', status: 'pass', detail: 'A test entry arrived.' }] } };
    expect(await runLaunchChecks(deps())).toBe(1);
    expect(calls.find((c) => c.method === 'POST')!.body).toMatchObject({ to: null });
    expect(await card()).toMatchObject({ status: 'done', emailedTo: null });
  });

  it('gives a new certificate two hours, then reports https and the untested forms', async () => {
    await t.pool.query('UPDATE tenant_domains SET domain_name = $2 WHERE tenant_id = $1 AND is_main', [tenant.id, 'new.example.com']);
    net.a['new.example.com'] = [SERVER];
    pages = { 'https://new.example.com/': new TypeError('fetch failed', { cause: { code: 'ERR_TLS_CERT_ALTNAME_INVALID' } }) };
    expect(await runLaunchChecks(deps())).toBe(0);
    expect(await card()).toMatchObject({ domainName: 'new.example.com', status: 'waiting' });

    now += 2 * 3600_000 + 1;
    expect(await runLaunchChecks(deps())).toBe(1);
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
    const check = await card();
    // No platform email set up here, so nothing went out.
    expect(check).toMatchObject({ status: 'done', emailedTo: null });
    expect(check.items.map((i: LaunchItem) => [i.id, i.status])).toEqual([['https', 'fail'], ['http-redirect', 'fail'], ['old-address', 'warn'], ['forms', 'fail']]);
  });

  it('keeps a Check again pressed while a round ran', async () => {
    await ownDomain('race.example.com');
    const d = deps();
    d.siteCall = async (_s, _d, request) => {
      if (request.method === 'GET') return { status: 200, body: { pages: [] } };
      await t.call('POST', `/v1/tenants/launch-check?externalId=${tenant.externalId}`);
      return { status: 200, body: { emailed: true, items: [] } };
    };
    expect(await runLaunchChecks(d)).toBe(1);
    expect(await card()).toMatchObject({ status: 'waiting' });
    expect(await runLaunchChecks(deps())).toBe(1);
    expect(await card()).toMatchObject({ status: 'done' });
  });

  it('says the forms wait for the next store update when the store has no launch check yet', async () => {
    await ownDomain('old.example.com');
    storeAnswer = { status: 404, body: { code: 'rest_no_route' } };
    expect(await runLaunchChecks(deps())).toBe(1);
    const forms = (await card()).items.find((i: LaunchItem) => i.id === 'forms');
    expect(forms).toMatchObject({ status: 'warn' });
    expect(forms.detail).toContain('next store update');
  });

  it('waits while a DNS lookup fails', async () => {
    await ownDomain('flaky.example.com');
    const d = deps();
    d.net = { ...net, resolve6: async () => Promise.reject(Object.assign(new Error('queryAaaa ESERVFAIL'), { code: 'ESERVFAIL' })) };
    expect(await runLaunchChecks(d)).toBe(0);
    expect(await card()).toMatchObject({ status: 'waiting' });
    d.net = { ...net, resolve6: async () => Promise.reject(Object.assign(new Error('queryAaaa ENODATA'), { code: 'ENODATA' })) };
    expect(await runLaunchChecks(d)).toBe(1);
  });

  it('reaches a store behind ten whose domains never point here', async () => {
    for (let i = 0; i < 10; i++) {
      const other = (await (await t.call('POST', '/v1/tenants', { body: { ...OWNER, name: `Waiting ${i}` } })).json()) as { id: string; externalId: string };
      await waitFor(async () => ((await (await t.call('GET', `/v1/tenants?externalId=${other.externalId}`)).json()) as any[])[0]?.statusCode === Status.Done);
      await t.pool.query('UPDATE tenant_domains SET is_main = false WHERE tenant_id = $1', [other.id]);
      await t.pool.query('INSERT INTO tenant_domains (tenant_id, domain_name, is_main) VALUES ($1, $2, true)', [other.id, `waiting-${i}.example.com`]);
    }
    await ownDomain('behind.example.com');
    // The ten waiting stores are older, so the first round only looks at them; the next one gets here.
    await t.pool.query("UPDATE tenants SET date_created = now() WHERE id = $1", [tenant.id]);
    expect(await runLaunchChecks(deps())).toBe(0);
    expect(await runLaunchChecks(deps())).toBe(1);
    expect(await card()).toMatchObject({ domainName: 'behind.example.com', status: 'done' });
  });

  it('notes a store that could not send its email', async () => {
    await t.pool.query('UPDATE tenant_domains SET domain_name = $2 WHERE tenant_id = $1 AND is_main', [tenant.id, 'mail.example.com']);
    net.a['mail.example.com'] = [SERVER];
    pages = goodSite('mail.example.com', base);
    storeAnswer = { status: 200, body: { emailed: false, items: [{ id: 'forms', title: 'Forms', status: 'pass', detail: 'No forms.' }] } };
    expect(await runLaunchChecks(deps())).toBe(1);
    const check = await card();
    expect(check.items.at(-1)).toMatchObject({ id: 'email', status: 'fail' });
  });

  it('skips stores that are held, suspended or not done', async () => {
    await t.pool.query('UPDATE tenant_domains SET domain_name = $2 WHERE tenant_id = $1 AND is_main', [tenant.id, 'held.example.com']);
    net.a['held.example.com'] = [SERVER];
    await t.pool.query('UPDATE tenants SET on_hold = true WHERE id = $1', [tenant.id]);
    expect(await runLaunchChecks(deps())).toBe(0);
    await t.pool.query('UPDATE tenants SET on_hold = false, is_suspended = true WHERE id = $1', [tenant.id]);
    expect(await runLaunchChecks(deps())).toBe(0);
    await t.pool.query('UPDATE tenants SET is_suspended = false WHERE id = $1', [tenant.id]);
  });
});
