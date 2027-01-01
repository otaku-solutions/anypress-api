// The Sales Kit's prospects (src/prospectdemos.ts, docs/prospect-demos.md): a storefront's list, the job that reads
// each website once with Firecrawl, checks it and copies its images, the monthly read allowance, and the public routes
// the demo page reads. Firecrawl, the page timing and the downloads are fakes. Responses are validated against
// openapi/admin/admin-api.yaml.
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { createAjv } from '../src/openapi.ts';
import { claimPlatformProspects, siteTypeFor, startProspectDemos, type ProspectReaders } from '../src/prospectdemos.ts';
import { startVisitorCopies } from '../src/visitorcopies.ts';
import { holdVisitorCredits, settleVisitorCredits, startVisitorCredits, visitorCreditsUsed } from '../src/visitorcredits.ts';
import type { CopyFirecrawl, CopyReadOptions } from '../src/copyread.ts';
import { setup, TEST_ADMIN_TOKEN, waitFor, type TestContext } from './helpers.ts';

const adminSpec: any = parse(readFileSync(new URL('../openapi/admin/admin-api.yaml', import.meta.url), 'utf8'));
const ajv = createAjv();
ajv.addSchema({ components: adminSpec.components }, 'admin');
const valid = (name: string, value: unknown) => {
  const validate = ajv.compile({ $ref: `admin#/components/schemas/${name}` });
  expect(validate(value), ajv.errorsText(validate.errors)).toBe(true);
};

let t: TestContext;
/** What the read job calls out to; a test takes Firecrawl away to read on a server without it. */
let readers: ProspectReaders;
const ADMIN = `Bearer ${TEST_ADMIN_TOKEN}`;
const scraped: Array<{ url: string; options: any }> = [];
const downloads: string[] = [];
/** What each fake site shows; a site missing here fails to read. */
const sites: Record<string, { json: unknown; logo: string }> = {
  'https://boba.example/': {
    logo: 'https://cdn.example/boba-logo.png',
    json: {
      name: 'Boba Example',
      tagline: 'Tea, made fresh',
      about: 'A tea shop in San Francisco.',
      phone: '415-555-0100',
      city: 'San Francisco',
      hours: ['Mon-Sun 11am-9pm'],
      items: [
        { name: 'Classic Milk Tea', description: 'Black tea and milk', price: null, image: '/img/classic.jpg' },
        { name: 'Matcha Latte', description: null, price: '$6.50', image: 'https://cdn.example/not-an-image.txt' },
        { name: '' },
      ],
      photos: ['https://cdn.example/shop.jpg', 'javascript:alert(1)'],
      platform: null,
      features: ['shop', 'blog', 'made-up'],
    },
  },
  'https://loaves.example/': { logo: 'https://cdn.example/loaves-logo.png', json: { name: 'Loaves', about: 'Bread.', items: [] } },
  'https://chamber.example/': { logo: 'https://cdn.example/chamber.svg', json: { name: 'Example Chamber', items: [{ name: 'Leads Lunch', description: 'Second Wednesday, 11:30' }] } },
};
let version = 1;
/** loaves.example's other pages, for a visitor's whole-site read. */
const LOAVES_ABOUT = 'Loaves is a small bakery in Oakland. We bake sourdough and rye every morning with flour from local mills.';
const loavesPage = (url: string) => {
  const path = new URL(url).pathname;
  return {
    markdown: path === '/about' ? `# About\n\n${LOAVES_ABOUT}` : `# ${path}`,
    metadata: { title: path === '/news/new-rye' ? 'New rye on Fridays' : `Page ${path}`, sourceURL: url, statusCode: 200 },
    imageDetails: path === '/about' ? [{ url: 'https://cdn.example/oven.jpg', alt: 'The oven', width: 1600, height: 1000 }] : [],
  };
};
const LOAVES = ['/', '/about', '/contact', '/book', '/news/new-rye'];
let visitorCredits = 0;
/** The copies' reader stands in for Firecrawl's browser (its own tests: test/copyread.test.ts): what it was asked for. */
/** The copied website's own files, as its server answers them. */
const SITE_FILES: Record<string, [string, string]> = {
  'https://loaves.example/style.css': ['text/css; charset=utf-8', 'h1{background:url("/bg.png")}@font-face{src:url(fonts/b.woff2)}i{background:url(data:image/png;base64,AA==)}'],
  'https://loaves.example/bg.png': ['image/png', 'png-bg'],
  'https://loaves.example/fonts/b.woff2': ['font/woff2', 'woff2'],
  'https://loaves.example/hero.png': ['image/png', 'png-hero'],
};
const siteFiles = (async (input: string | URL | Request) => {
  const hit = SITE_FILES[String(input)];
  return hit ? new Response(hit[1], { headers: { 'content-type': hit[0] } }) : new Response('gone', { status: 404 });
}) as typeof fetch;
const copied: Array<{ urls: string[]; options: CopyReadOptions }> = [];
let copyFails = false;
/** While set, a copy's read waits for it: a test changes the request under a run that is under way. */
let copyGate: Promise<void> | null = null;

const firecrawl = {
  scrape: async (url: string, options: any) => {
    scraped.push({ url, options });
    const site = sites[url];
    if (!site) throw new Error('Request failed with status 500');
    return {
      json: site.json,
      links: url.includes('chamber') ? ['https://chamber.example/events/', 'https://chamber.example/join', 'https://chamber.example/about'] : [],
      branding: { brandName: 'From branding', logo: site.logo, colorScheme: 'light', colors: { primary: '#272727', accent: '#83B3BE' }, typography: { fontFamilies: { primary: 'Poppins' } } },
      rawHtml: url.includes('boba')
        ? '<html><head><title>Boba Example tea shop</title><meta name="viewport" content="width=device-width"><meta name="generator" content="Wix.com Website Builder"></head><body><h1>Tea</h1><a href="tel:4155550100">Call</a> Order online: add to cart <footer>&copy; 2026</footer></body></html>'
        : '<html><head><title>Chamber</title></head><body><p>&copy; 2019</p></body></html>',
      metadata: { sourceURL: url, statusCode: 200, creditsUsed: 5, ogImage: `https://cdn.example/og-${version}.jpg`, generator: url.includes('boba') ? 'Wix.com Website Builder' : undefined },
      linksWithText: url.includes('loaves') ? [{ url: 'https://loaves.example/book', text: 'Book a class' }] : [],
      emails: url.includes('loaves') ? ['hello@loaves.example'] : [],
    } as any;
  },
  // The whole-site reader's calls, for a visitor's read; only loaves.example has other pages.
  map: async (url: string) => ({ links: url.includes('loaves') ? LOAVES.map((p) => ({ url: `https://loaves.example${p}` })) : [] }),
  startCrawl: async (url: string, options: any) => ({ id: `crawl:${url}:${options.limit}`, url }),
  getCrawlStatus: async (id: string) => {
    const data = id.includes('loaves') ? LOAVES.map((p) => loavesPage(`https://loaves.example${p}`)) : [];
    return { id, status: 'completed', total: data.length, completed: data.length, creditsUsed: data.length, data };
  },
  getCrawlErrors: async () => ({ errors: [], robotsBlocked: [] }),
  cancelCrawl: async () => true,
  startBatchScrape: async () => ({ id: 'batch', url: '' }),
  getBatchScrapeStatus: async () => ({ status: 'completed', total: 0, completed: 0, creditsUsed: 0, data: [] }),
  getBatchScrapeErrors: async () => ({ errors: [], robotsBlocked: [] }),
  cancelBatchScrape: async () => true,
};
/** The sites' own answers to the whole-site reader (sitemap, platform): none, so pages come from Firecrawl. */
const site: typeof fetch = async () => new Response('not found', { status: 404, headers: { 'content-type': 'text/html' } });

const fetchImage: typeof fetch = async (input) => {
  const url = String(input);
  downloads.push(url);
  if (url === 'https://api.fontsource.org/v1/fonts/poppins') {
    const variant = (w: number) => ({ normal: { latin: { url: { woff2: `https://cdn.example/poppins-${w}.woff2` } } } });
    return Response.json({ family: 'Poppins', category: 'sans-serif', weights: [300, 600], variants: { 300: variant(300), 600: variant(600) } });
  }
  if (url.endsWith('.woff2')) return new Response(new Uint8Array([9, version]), { headers: { 'content-type': 'font/woff2' } });
  if (url.endsWith('.txt')) return new Response('text', { headers: { 'content-type': 'text/plain' } });
  if (url.endsWith('.svg')) return new Response('<svg xmlns="http://www.w3.org/2000/svg"/>', { headers: { 'content-type': 'image/svg+xml' } });
  return new Response(new Uint8Array([1, 2, 3, version]), { headers: { 'content-type': 'image/jpeg; charset=binary' } });
};

/** Our own timed request for the page: boba answers quickly and sends http to https; chamber turns us away. */
const page: typeof fetch = async (input) => {
  const url = String(input);
  if (url.startsWith('http://')) return new Response(null, { status: 301, headers: { location: url.replace('http://', 'https://') } });
  if (url.includes('chamber')) return new Response('no', { status: 403 });
  return new Response('<html></html>', { headers: { 'content-type': 'text/html' } });
};

const demos = () => `/admin/products/${t.productId}/prospects/demos`;
const add = (prospects: unknown[]) => t.call('POST', demos(), { auth: ADMIN, body: { prospects } });
const get = async (id: string) => (await t.call('GET', `${demos()}/${id}`, { auth: ADMIN })).json() as Promise<any>;
const settled = (id: string) => waitFor(async () => ((await get(id)).statusCode !== 0 ? get(id) : null));

beforeAll(async () => {
  t = await setup();
  readers = { firecrawl: firecrawl as unknown as NonNullable<ProspectReaders['firecrawl']>, download: fetchImage, page, site, pollMs: 1 };
  t.deps.config.prospects = { searchesPerMonth: 10, readsPerMonth: 4 };
  await startProspectDemos(t.boss, t.pool, t.provisioner, readers, { pollingIntervalSeconds: 0.5, notifyPollingIntervalSeconds: 0.5, log: { error: () => {} }, visitorCredits: () => visitorCredits });
  await startVisitorCopies(t.boss, t.pool, t.provisioner, {} as CopyFirecrawl, {
    pollingIntervalSeconds: 0.5,
    log: { error: () => {} },
    creditsPerMonth: () => visitorCredits,
    files: { get: siteFiles, paceMs: 0 },
    read: async (_firecrawl, urls, options = {}) => {
      copied.push({ urls, options });
      await copyGate;
      // As the reader does before it asks Firecrawl for a browser.
      await options.beforeSession?.();
      if (copyFails) throw Object.assign(new Error('browser gone'), { partial: { url: urls[0]!, pages: {}, failed: [], requests: 3, credits: 4 } });
      await options.onPage?.(1);
      return { url: urls[0]!, pages: { home: { url: urls[0]!, title: 'Loaves', css: ['https://loaves.example/style.css'], blocks: [{ name: 'core/heading', attrs: { level: 1, content: 'Loaves' } }], menus: {}, media: [{ url: 'https://loaves.example/_next/image?url=%2Fhero.png&w=1080', kind: 'image' }], left: [] } }, failed: [], requests: 40, credits: 12 };
    },
  });
});
afterAll(() => t.close());

describe('prospect demos', () => {
  let boba: any;
  let chamber: any;

  it("is the dashboard's, for the storefront's people", async () => {
    // A store API key is not a person: the Sales Kit is the dashboard's.
    expect((await t.call('GET', demos())).status).toBe(403);
    expect((await t.call('GET', `/admin/products/${t.productId}0/prospects/demos`, { auth: ADMIN })).status).toBe(404);
    expect((await add([{ company: 'X', route: 'nope', siteType: 'website' }])).status).toBe(400);
    expect((await add([{ website: 'x.example' }])).status).toBe(400);
    expect((await add([{ company: 'X', details: 'nope' }])).status).toBe(400);
    expect((await add([])).status).toBe(400);
  });

  it('adds businesses, skips a website already on the list and reads each website', async () => {
    const res = await add([
      { company: 'Boba Example', website: 'boba.example', route: 'affiliate', siteType: 'online-store', kit: 'parcel', label: 'Point of sale', city: 'San Francisco', priority: 2, notes: 'Our own note' },
      // From the prospect finder: no site type, so the read picks it from what their website has.
      { company: 'Example Chamber', website: 'https://chamber.example', placeId: 'place-chamber', details: { phone: '555-0100', email: 'Hello@Chamber.example', socials: [{ network: 'facebook', url: 'https://facebook.com/chamber' }], rating: 9 } },
      { company: 'No Site Co', route: 'owner', siteType: 'website' },
      { company: 'Boba again', website: 'https://BOBA.example/', route: 'seller', siteType: 'website' },
    ]);
    expect(res.status).toBe(201);
    const body: any = await res.json();
    expect(body.created.map((d: any) => d.company)).toEqual(['Boba Example', 'Example Chamber', 'No Site Co']);
    expect(body.skipped).toEqual([{ company: 'Boba again', reason: 'This website is on your list already' }]);
    expect(body.reads).toMatchObject({ used: 2, limit: 4 });
    expect(body.created[1]).toMatchObject({ route: 'owner', siteType: 'website', siteTypeAuto: true, placeId: 'place-chamber' });
    // What the finder found is kept, cleaned (a rating out of range is left out).
    expect(body.created[1].details).toMatchObject({ phone: '555-0100', email: 'hello@chamber.example', rating: null, socials: [{ network: 'facebook', url: 'https://facebook.com/chamber' }] });
    for (const d of body.created) valid('ProspectDemo', d);
    expect(body.created[2]).toMatchObject({ statusCode: 2, error: 'No website to read' });
    expect(body.created[0].code).toMatch(/^p_[A-Za-z0-9_-]{16}$/);

    boba = await settled(body.created[0].id);
    chamber = await settled(body.created[1].id);
    valid('ProspectDemo', boba);
    expect(boba.statusCode).toBe(1);
    expect(boba.creditsUsed).toBe(5);
    expect(scraped[0]!.options.formats[0]).toBe('branding');
    expect(scraped[0]!.options.formats[1]).toBe('links');
    expect(scraped[0]!.options.formats[2]).toBe('rawHtml');
    expect(scraped[0]!.options.formats[3]).toMatchObject({ type: 'json' });
    expect(boba.demoUrl).toBe(`https://app.anypress.io/demo/${t.productId}?for=${boba.code}`);
    // The website check ran on the same page: a quick, secure, phone-ready site with a way to order.
    expect(boba.report).toMatchObject({ host: 'boba.example', builder: 'Wix' });
    const check = (r: any, id: string) => r.report.checks.find((c: any) => c.id === id)?.status;
    expect([check(boba, 'secure'), check(boba, 'speed'), check(boba, 'mobile'), check(boba, 'contact'), check(boba, 'online'), check(boba, 'fresh')]).toEqual(['pass', 'pass', 'pass', 'pass', 'pass', 'pass']);
    const base = `http://localhost/demos/prospects/${boba.code}/files`;
    expect(boba.brand).toMatchObject({
      name: 'Boba Example',
      tagline: 'Tea, made fresh',
      colors: { primary: '#272727', accent: '#83B3BE' },
      site: { platform: 'Wix', features: ['shop', 'blog'] },
      fonts: { heading: 'Poppins', body: 'Poppins' },
      logo: `${base}/logo.jpg`,
      photos: [`${base}/photo-1.jpg`, `${base}/photo-2.jpg`],
      // Open-licence fonts are copied, regular and bold, at the nearest weights the font has.
      fontFaces: [
        { family: 'Poppins', category: 'sans-serif', weight: 400, file: `${base}/font-1-400.woff2` },
        { family: 'Poppins', category: 'sans-serif', weight: 700, file: `${base}/font-1-700.woff2` },
      ],
    });
    expect(downloads).toContain('https://cdn.example/poppins-300.woff2');
    expect(downloads).toContain('https://cdn.example/poppins-600.woff2');
    // Prices only where the site printed one; an item without a name is dropped; a picture that isn't an image is left out.
    expect(boba.brand.items).toEqual([
      { name: 'Classic Milk Tea', description: 'Black tea and milk', price: null, image: `${base}/item-1.jpg` },
      { name: 'Matcha Latte', description: null, price: '$6.50', image: null },
    ]);
    expect(downloads).toContain('https://boba.example/img/classic.jpg');
    expect(downloads.some((d) => d.startsWith('javascript:'))).toBe(false);
    expect([...t.provisioner.prospectFiles.keys()].filter((k) => k.startsWith(boba.code)).sort()).toEqual(
      ['logo.jpg', 'photo-1.jpg', 'photo-2.jpg', 'item-1.jpg', 'font-1-400.woff2', 'font-1-700.woff2'].map((n) => `${boba.code}/${n}`).sort(),
    );
    // What the site has, from where its links point when the reader didn't say; its demo shows a community site.
    expect(chamber.brand.site).toEqual({ platform: null, features: ['events', 'members'] });
    expect(chamber).toMatchObject({ siteType: 'community', siteTypeAuto: true });
    // A site that turns our own request away isn't scored on speed; an old footer and no viewport are.
    expect(chamber.report.checks.map((c: any) => c.id)).not.toContain('speed');
    expect([check(chamber, 'mobile'), check(chamber, 'fresh')]).toEqual(['fail', 'fail']);
    expect(chamber.brand.logo).toMatch(/\/logo\.svg$/);
    expect(chamber.brand.items[0]).toEqual({ name: 'Leads Lunch', description: 'Second Wednesday, 11:30', price: null, image: null });
  });

  it('answers the demo page with the settings and files only, by code', async () => {
    const res = await t.call('GET', `/demos/prospects/${boba.code}`, { auth: null });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('x-robots-tag')).toContain('noindex');
    const demo: any = await res.json();
    valid('PublicProspectDemo', demo);
    expect(demo).toMatchObject({ company: 'Boba Example', productId: t.productId, route: 'affiliate', siteType: 'online-store', kit: 'parcel' });
    expect(demo).not.toHaveProperty('report');
    expect(JSON.stringify(demo)).not.toContain('Our own note');
    expect(demo).not.toHaveProperty('priority');

    const file = await t.call('GET', `/demos/prospects/${boba.code}/files/logo.jpg`, { auth: null });
    expect(file.status).toBe(200);
    expect(file.headers.get('content-type')).toBe('image/jpeg');
    expect(file.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([1, 2, 3, 1]);
    const font = await t.call('GET', `/demos/prospects/${boba.code}/files/font-1-700.woff2`, { auth: null });
    expect(font.headers.get('content-type')).toBe('font/woff2');
    expect(font.headers.get('access-control-allow-origin')).toBe('*');
    const svg = await t.call('GET', `/demos/prospects/${chamber.code}/files/logo.svg`, { auth: null });
    expect(svg.headers.get('content-security-policy')).toContain("default-src 'none'");

    for (const path of ['/demos/prospects/p_nope', `/demos/prospects/${boba.code}/files/../logo.jpg`, `/demos/prospects/${boba.code}/files/item-9.jpg`]) {
      expect((await t.call('GET', path, { auth: null })).status).toBe(404);
    }
  });

  it('changes a route, refuses a new website, and reads a site again', async () => {
    const res = await t.call('PATCH', `${demos()}/${boba.id}`, { auth: ADMIN, body: { route: 'seller', kit: null } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ route: 'seller', kit: null, company: 'Boba Example' });
    expect((await t.call('PATCH', `${demos()}/${boba.id}`, { auth: ADMIN, body: { website: 'https://new.example' } })).status).toBe(400);
    // Picking a site type keeps it from then on.
    expect(await (await t.call('PATCH', `${demos()}/${chamber.id}`, { auth: ADMIN, body: { siteType: 'everything' } })).json()).toMatchObject({ siteType: 'everything', siteTypeAuto: false });

    version = 2;
    (sites['https://boba.example/']!.json as any).items = [];
    const again = await t.call('POST', `${demos()}/${boba.id}/read`, { auth: ADMIN });
    expect(again.status).toBe(202);
    const read = await settled(boba.id);
    expect(read.creditsUsed).toBe(10);
    expect(read.brand.items).toEqual([]);
    // The item picture no longer used is removed; the rest are replaced.
    expect(t.provisioner.prospectFiles.has(`${boba.code}/item-1.jpg`)).toBe(false);
    expect([...t.provisioner.prospectFiles.get(`${boba.code}/logo.jpg`)!]).toEqual([1, 2, 3, 2]);
  });

  it('stops reading when the month\'s reads are used, and says so', async () => {
    // Boba twice and chamber: the fourth read is the last this month.
    const fifth = await add([{ company: 'Fifth', website: 'https://fifth.example' }]);
    expect(((await fifth.json()) as any).reads).toMatchObject({ used: 4, limit: 4 });
    const sixth: any = await (await add([{ company: 'Sixth', website: 'https://sixth.example' }])).json();
    expect(sixth.created[0]).toMatchObject({ statusCode: 2, error: "This month's 4 website reads are used. They start again on the 1st." });
    expect((await t.call('POST', `${demos()}/${sixth.created[0].id}/read`, { auth: ADMIN })).status).toBe(429);
    const usage: any = await (await t.call('GET', `/admin/products/${t.productId}/prospects/usage`, { auth: ADMIN })).json();
    valid('ProspectUsage', usage);
    expect(usage.reads).toMatchObject({ used: 4, limit: 4 });
    await settled(((await (await t.call('GET', demos(), { auth: ADMIN })).json()) as any).prospects.find((p: any) => p.company === 'Fifth').id);
  });

  it('says why a website could not be read', async () => {
    t.deps.config.prospects = { searchesPerMonth: 10, readsPerMonth: 50 };
    const res = await add([{ company: 'Broken', website: 'https://broken.example', route: 'owner', siteType: 'website' }]);
    const broken = await settled(((await res.json()) as any).created[0].id);
    expect(broken).toMatchObject({ statusCode: 2, error: "broken.example couldn't be read: Request failed with status 500", brand: null });
    expect((await t.call('GET', `/demos/prospects/${broken.code}`, { auth: null })).status).toBe(404);
  });

  it("sends the demo link, website score and platform to the seller's HighLevel", async () => {
    const posted: any[] = [];
    t.deps.crmFetch = (async (_url: unknown, init?: RequestInit) => {
      posted.push(JSON.parse(String(init?.body)));
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    const crm = `/admin/products/${t.productId}/prospects/crm`;
    expect((await t.call('PUT', `${crm}/highlevel`, { auth: ADMIN, body: { webhook: 'https://services.leadconnectorhq.com/hooks/loc/webhook-trigger/abc' } })).status).toBe(200);
    // Matched by the finder's id, or by the website for a business added from a list.
    const res = await t.call('POST', crm, { auth: ADMIN, body: { targets: ['highlevel'], prospects: [{ id: 'place-chamber', name: 'Example Chamber' }, { id: 'list-1', name: 'Boba', website: 'https://www.boba.example/menu' }, { id: 'x', name: 'Unread' }] } });
    expect(res.status).toBe(200);
    const by = (id: string) => posted.find((p) => p.prospectId === id);
    expect(by('place-chamber')).toMatchObject({ demoLink: `https://app.anypress.io/demo/${t.productId}?for=${chamber.code}`, websitePlatform: '' });
    expect(by('place-chamber').websiteScore).toBe(chamber.report.score);
    expect(by('list-1')).toMatchObject({ demoLink: `https://app.anypress.io/demo/${t.productId}?for=${boba.code}`, websiteScore: boba.report.score, websitePlatform: 'Wix' });
    expect(by('x')).toMatchObject({ demoLink: '', websiteScore: '', websitePlatform: '' });
  });

  it("gives AnyPress's own list its old prospects, demos on anypress.io and no read allowance", async () => {
    await t.pool.query("INSERT INTO prospect_demos (code, company, website, route, site_type, status) VALUES ('p_oldoldoldoldoldo1', 'Old One', 'https://old.example/', 'chamber', 'everything', 1)");
    await claimPlatformProspects(t.pool, t.productId);
    t.deps.config.storeTemplateProductId = t.productId;
    try {
      const list: any = await (await t.call('GET', demos(), { auth: ADMIN })).json();
      expect(list.reads.limit).toBeNull();
      expect(list.prospects.find((p: any) => p.company === 'Old One').demoUrl).toBe('https://anypress.io/try?for=p_oldoldoldoldoldo1');
    } finally {
      t.deps.config.storeTemplateProductId = undefined;
    }
  });

  it('picks the closest site type to what their website has', () => {
    expect(siteTypeFor([])).toBe('website');
    expect(siteTypeFor(['blog', 'events'])).toBe('website');
    expect(siteTypeFor(['shop'])).toBe('online-store');
    expect(siteTypeFor(['bookings'])).toBe('bookings');
    expect(siteTypeFor(['events', 'members'])).toBe('community');
    expect(siteTypeFor(['shop', 'bookings'])).toBe('everything');
  });

  it('removes a prospect with its files', async () => {
    expect((await t.call('DELETE', `${demos()}/${chamber.id}`, { auth: ADMIN })).status).toBe(204);
    expect([...t.provisioner.prospectFiles.keys()].some((k) => k.startsWith(chamber.code))).toBe(false);
    expect((await t.call('GET', `/demos/prospects/${chamber.code}`, { auth: null })).status).toBe(404);
    expect((await t.call('GET', `${demos()}/${chamber.id}`, { auth: ADMIN })).status).toBe(404);
    const list: any = await (await t.call('GET', demos(), { auth: ADMIN })).json();
    expect(list.prospects.map((d: any) => d.company)).toEqual(['Boba Example', 'Old One', 'Broken', 'Sixth', 'Fifth', 'No Site Co']);
  });
});

describe("visitors' own websites on /try", () => {
  const visit = (website: unknown, ip = '203.0.113.7') => t.call('POST', '/demos/visitors', { auth: null, body: { website }, headers: { 'x-real-ip': ip } });
  const status = async (code: string) => (await t.call('GET', `/demos/visitors/${code}`, { auth: null })).json() as Promise<any>;
  const done = (code: string) => waitFor(async () => ((await status(code)).statusCode !== 0 ? status(code) : null));

  beforeAll(() => {
    t.deps.config.prospects = { searchesPerMonth: 10, readsPerMonth: 50, visitorReadsPerMonth: 5, visitorReadsPerDay: 2 };
  });

  it("reads a visitor's website once, for their demo, with no storefront", async () => {
    expect((await visit('not a site')).status).toBe(400);
    expect((await visit(42)).status).toBe(400);
    const res = await visit('boba.example');
    expect(res.status).toBe(202);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    const { code } = (await res.json()) as any;
    expect(await done(code)).toMatchObject({ code, statusCode: 1, error: null });
    const demo: any = await (await t.call('GET', `/demos/prospects/${code}`, { auth: null })).json();
    valid('PublicProspectDemo', demo);
    expect(demo).toMatchObject({ productId: null, route: 'visitor', siteType: 'online-store' });
    expect(demo.brand).toMatchObject({ name: 'Boba Example', tagline: 'Tea, made fresh', colors: { primary: '#272727' } });
    expect(demo.brand.logo).toContain(`/demos/prospects/${code}/files/logo.jpg`);

    // The same site again, from anyone: the first read, at no cost.
    const reads = scraped.length;
    const again = await visit('https://boba.example/', '198.51.100.9');
    expect(again.status).toBe(200);
    expect(((await again.json()) as any).code).toBe(code);
    expect(scraped.length).toBe(reads);
    // Not on AnyPress's own list.
    await claimPlatformProspects(t.pool, t.productId);
    const list: any = await (await t.call('GET', demos(), { auth: ADMIN })).json();
    expect(list.prospects.some((p: any) => p.route === 'visitor')).toBe(false);
  });

  it("says why a visitor's site couldn't be read", async () => {
    const { code } = (await (await visit('https://gone.example/')).json()) as any;
    expect(await done(code)).toMatchObject({ statusCode: 2, error: "gone.example couldn't be read: Request failed with status 500" });
    // Asked again soon after: the same answer, no new read.
    expect(((await (await visit('https://gone.example/')).json()) as any).code).toBe(code);
    expect((await t.call('GET', '/demos/visitors/p_nope', { auth: null })).status).toBe(404);
  });

  it('spends nothing from the month on a read that never reached Firecrawl', async () => {
    const saved = readers.firecrawl;
    readers.firecrawl = undefined;
    try {
      const { code } = (await (await visit('https://unset.example/', '192.0.2.30')).json()) as any;
      expect(await done(code)).toMatchObject({ statusCode: 2 });
      const { rows } = await t.pool.query('SELECT v.credits, v.settled, d.credits_used FROM visitor_credits v JOIN prospect_demos d ON d.id = v.demo_id WHERE d.code = $1', [code]);
      expect(rows).toEqual([{ credits: 0, settled: true, credits_used: 0 }]);
      await t.pool.query('DELETE FROM prospect_demos WHERE code = $1', [code]);
    } finally {
      readers.firecrawl = saved;
    }
  });

  it('caps reads per address a day and for everyone a month', async () => {
    // 203.0.113.7 read boba and gone today.
    const day = await visit('https://day.example/');
    expect(day.status).toBe(429);
    expect(((await day.json()) as any).message).toContain("today's website reads");
    expect((await visit('https://three.example/', '192.0.2.3')).status).toBe(202);
    expect((await visit('https://four.example/', '192.0.2.4')).status).toBe(202);
    expect((await visit('https://five.example/', '192.0.2.5')).status).toBe(202);
    const month = await visit('https://six.example/', '192.0.2.6');
    expect(month.status).toBe(429);
    expect(((await month.json()) as any).message).toContain('this month');
  });

  it("reads the rest of a visitor's website for their demo's parts, within the month's credits", async () => {
    t.deps.config.prospects = { searchesPerMonth: 10, readsPerMonth: 50, visitorReadsPerMonth: 100, visitorReadsPerDay: 5 };
    visitorCredits = 100;
    const { code } = (await (await visit('https://loaves.example/', '192.0.2.40')).json()) as any;
    expect(await done(code)).toMatchObject({ statusCode: 1 });
    const demo: any = await (await t.call('GET', `/demos/prospects/${code}`, { auth: null })).json();
    valid('PublicProspectDemo', demo);
    expect(demo.brand.about).toBe(LOAVES_ABOUT);
    expect(demo.brand.extras).toMatchObject({ bookingPage: 'https://loaves.example/book', emails: ['hello@loaves.example'], about: { from: 'https://loaves.example/about' } });
    expect(downloads).toContain('https://cdn.example/oven.jpg');
    expect(demo.brand.photos.filter((p: string) => p.includes('/files/photo-')).length).toBeGreaterThanOrEqual(2);
    expect(demo.brand.read).toMatchObject({ read: 5, mainPagesOnly: false });
    expect(demo.brand.parts).toMatchObject({ about: { status: 'found', from: ['https://loaves.example/about'] }, booking: { status: 'found' }, shop: { status: 'missing', from: [] }, logo: { status: 'found' } });
    const { rows } = await t.pool.query('SELECT credits_used FROM prospect_demos WHERE code = $1', [code]);
    expect(rows[0].credits_used).toBeGreaterThan(5);

    // What the home page's read leaves (6 - 5 credits) is too little for more pages: the rest isn't read.
    visitorCredits = rows[0].credits_used + 6;
    const short = (await (await visit('https://chamber.example/', '192.0.2.42')).json()) as any;
    expect(await done(short.code)).toMatchObject({ statusCode: 1 });
    expect(((await (await t.call('GET', `/demos/prospects/${short.code}`, { auth: null })).json()) as any).brand.read).toBeUndefined();
    await t.pool.query('DELETE FROM prospect_demos WHERE code = $1', [short.code]);

    // The month's visitor credits spent: the next visitor's site is read from its home page only.
    visitorCredits = rows[0].credits_used;
    const home = (await (await visit('https://chamber.example/', '192.0.2.41')).json()) as any;
    expect(await done(home.code)).toMatchObject({ statusCode: 1 });
    const only: any = await (await t.call('GET', `/demos/prospects/${home.code}`, { auth: null })).json();
    expect(only.brand.read).toBeUndefined();
    expect(only.brand.parts).toMatchObject({ name: { status: 'found', from: [only.brand.source] }, about: { status: 'missing' }, blog: { status: 'missing' } });
    visitorCredits = 0;
  });
});

describe("a copy of a visitor's website", () => {
  const visit = (website: string, ip: string) => t.call('POST', '/demos/visitors', { auth: null, body: { website }, headers: { 'x-real-ip': ip } });
  const ask = (code: string) => t.call('POST', `/demos/visitors/${code}/copy`, { auth: null });
  const copyOf = async (code: string) => (await t.call('GET', `/demos/visitors/${code}/copy`, { auth: null })).json() as Promise<any>;
  const made = (code: string) => waitFor(async () => ((await copyOf(code)).statusCode !== 0 ? copyOf(code) : null));

  it('copies the pages the read found, from the visitors\' credits, once', async () => {
    t.deps.config.prospects = { searchesPerMonth: 10, readsPerMonth: 50, visitorReadsPerMonth: 100, visitorReadsPerDay: 5, visitorCreditsPerMonth: 1000 };
    visitorCredits = 1000;
    const { code } = (await (await visit('https://loaves.example/', '192.0.2.40')).json()) as any;
    expect((await copyOf(code)).statusCode).toBe(404);
    expect((await t.call('POST', '/demos/visitors/p_nopenopenopenope/copy', { auth: null })).status).toBe(404);
    const { rows: before } = await t.pool.query('SELECT credits_used FROM prospect_demos WHERE code = $1', [code]);

    const res = await ask(code);
    expect(res.status).toBe(202);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    const done: any = await made(code);
    valid('VisitorCopy', done);
    expect(done).toMatchObject({ code, statusCode: 1, error: null, pages: 1, total: LOAVES.length });
    expect(done.file).toMatch(new RegExp(`/demos/prospects/${code}/files/copy-[0-9a-f]{12}\\.json$`));
    // The home page first, then the other pages the read found; the browser time the credits left pay for.
    expect(copied[0]!.urls[0]).toBe('https://loaves.example/');
    expect([...copied[0]!.urls].sort()).toEqual(LOAVES.map((p) => `https://loaves.example${p}`).sort());
    expect(copied[0]!.options.budgetSeconds).toBe(120 * 30);
    // The budget is strict: pages under way stop when the credits held for the copy run out.
    expect(copied[0]!.options.strictBudget).toBe(true);
    const { rows } = await t.pool.query('SELECT credits_used FROM prospect_demos WHERE code = $1', [code]);
    expect(rows[0].credits_used).toBe(before[0].credits_used + 12);
    const file = await t.call('GET', new URL(done.file).pathname, { auth: null });
    expect(file.headers.get('content-type')).toBe('application/json');
    const copy = (await file.json()) as any;
    expect(copy.pages.home.title).toBe('Loaves');
    // The pages' files are kept with the copy (the stylesheet, what it points at, the picture behind Next.js's resized
    // one), named in a map the import reads, and served like the demo's other files.
    expect(copy.files.base).toMatch(new RegExp(`/demos/prospects/${code}/files/$`));
    expect(Object.keys(copy.files.map).sort()).toEqual(Object.keys(SITE_FILES).sort());
    const css = await t.call('GET', `/demos/prospects/${code}/files/${copy.files.map['https://loaves.example/style.css']}`, { auth: null });
    expect(css.headers.get('content-type')).toBe('text/css');
    expect(await css.text()).toContain('fonts/b.woff2');
    const hero = await t.call('GET', `/demos/prospects/${code}/files/${copy.files.map['https://loaves.example/hero.png']}`, { auth: null });
    expect(await hero.text()).toBe('png-hero');

    // Asked again: the same copy, no new read.
    expect((await ask(code)).status).toBe(200);
    expect(copied).toHaveLength(1);
  });

  it('waits for the read, and needs credits left', async () => {
    visitorCredits = 0;
    const { code } = (await (await visit('https://gone.example/', '192.0.2.50')).json()) as any;
    await waitFor(async () => ((await (await t.call('GET', `/demos/visitors/${code}`, { auth: null })).json()) as any).statusCode !== 0 || null);
    const unread = await ask(code);
    expect(unread.status).toBe(409);
    expect(((await unread.json()) as any).message).toContain("couldn't be read");
    const boba = (await (await visit('https://boba.example/', '192.0.2.51')).json()) as any;
    const used = await t.pool.query('SELECT sum(credits)::int AS used FROM visitor_credits');
    t.deps.config.prospects!.visitorCreditsPerMonth = used.rows[0].used + 19;
    const refused = await ask(boba.code);
    expect(refused.status).toBe(429);
    expect(((await refused.json()) as any).message).toContain('this month');
  });

  it('says when a copy failed, and tries again only after an hour', async () => {
    const boba = (await (await visit('https://boba.example/', '192.0.2.51')).json()) as any;
    t.deps.config.prospects!.visitorCreditsPerMonth = 100_000;
    visitorCredits = 100_000;
    copyFails = true;
    // Counted before the copy is asked for, so what it spends can't land before the count.
    const before = await t.pool.query('SELECT credits_used FROM prospect_demos WHERE code = $1', [boba.code]);
    expect((await ask(boba.code)).status).toBe(202);
    expect(await made(boba.code)).toMatchObject({ statusCode: 2, error: "The website couldn't be copied. Try again in an hour.", file: null });
    // What the failed read spent before it stopped still counts.
    await waitFor(async () => (await t.pool.query('SELECT 1 FROM visitor_credits v JOIN prospect_demos d ON d.id = v.demo_id WHERE d.code = $1 AND v.settled AND v.credits = 4', [boba.code])).rows[0] ?? null);
    const after = await t.pool.query('SELECT credits_used FROM prospect_demos WHERE code = $1', [boba.code]);
    expect(after.rows[0].credits_used).toBe(before.rows[0].credits_used + 4);
    const calls = copied.length;
    expect((await ask(boba.code)).status).toBe(200);
    expect(copied).toHaveLength(calls);
    copyFails = false;
    await t.pool.query("UPDATE prospect_demos SET copy_requested = now() - interval '2 hours' WHERE code = $1", [boba.code]);
    expect((await ask(boba.code)).status).toBe(202);
    expect(await made(boba.code)).toMatchObject({ statusCode: 1 });
    expect(copied.at(-1)!.urls).toEqual(['https://boba.example/']);
    visitorCredits = 0;
  });

  it("keeps a late run's files out of a newer copy", async () => {
    const boba = (await (await visit('https://boba.example/', '192.0.2.51')).json()) as any;
    t.deps.config.prospects!.visitorCreditsPerMonth = 100_000;
    visitorCredits = 100_000;
    await t.pool.query("UPDATE prospect_demos SET copy_status = NULL, copy_requested = NULL, copy_file = NULL WHERE code = $1", [boba.code]);
    const files = () => [...t.provisioner.prospectFiles.keys()].filter((k) => k.startsWith(`${boba.code}/copy-`)).sort();
    const kept = files();
    const listed = async () => (await t.pool.query('SELECT files FROM prospect_demos WHERE code = $1', [boba.code])).rows[0].files.sort();
    const keptListed = await listed();
    // Resolves with what the run takes back out, once it does.
    const remove = t.provisioner.deleteProspectFiles.bind(t.provisioner);
    const cleanedUp = new Promise<string[]>((ok) => {
      t.provisioner.deleteProspectFiles = async (input) => {
        await remove(input);
        if (input.code === boba.code) ok(input.names);
      };
    });
    let open!: () => void;
    copyGate = new Promise((ok) => (open = ok));
    const calls = copied.length;
    expect((await ask(boba.code)).status).toBe(202);
    await waitFor(async () => (copied.length > calls ? true : null));
    // While the first run reads, the copy is asked for again (its job was lost): the first run is now the late one.
    await t.pool.query("UPDATE prospect_demos SET copy_requested = copy_requested + interval '1 second' WHERE code = $1", [boba.code]);
    open();
    copyGate = null;
    // It marks nothing made, and takes back out every file it wrote.
    const removed = await cleanedUp;
    expect(removed.some((n) => /^copy-[0-9a-f]{12}\.json$/.test(n))).toBe(true);
    expect(files()).toEqual(kept);
    expect((await copyOf(boba.code)).statusCode).toBe(0);
    expect((await t.pool.query('SELECT copy_file FROM prospect_demos WHERE code = $1', [boba.code])).rows[0].copy_file).toBeNull();
    expect(await listed()).toEqual(keptListed);
    t.provisioner.deleteProspectFiles = remove;
    visitorCredits = 0;
  });

  it('keeps a newer copy whole when a late run finishes after it', async () => {
    const boba = (await (await visit('https://boba.example/', '192.0.2.51')).json()) as any;
    t.deps.config.prospects!.visitorCreditsPerMonth = 100_000;
    visitorCredits = 100_000;
    await t.pool.query("UPDATE prospect_demos SET copy_status = NULL, copy_requested = NULL, copy_file = NULL WHERE code = $1", [boba.code]);
    const files = () => [...t.provisioner.prospectFiles.keys()].filter((k) => k.startsWith(`${boba.code}/copy-`)).sort();
    const bodies = () => Object.fromEntries(files().map((k) => [k, Buffer.from(t.provisioner.prospectFiles.get(k)!).toString('base64')]));
    const remove = t.provisioner.deleteProspectFiles.bind(t.provisioner);
    const removed: string[][] = [];
    t.provisioner.deleteProspectFiles = async (input) => {
      await remove(input);
      if (input.code === boba.code) removed.push(input.names);
    };
    // The first run reads slowly; its job is lost meanwhile (asked long ago), so the copy is asked for again.
    let open!: () => void;
    copyGate = new Promise((ok) => (open = ok));
    const calls = copied.length;
    expect((await ask(boba.code)).status).toBe(202);
    await waitFor(async () => (copied.length > calls ? true : null));
    copyGate = null;
    await t.pool.query("UPDATE prospect_demos SET copy_requested = copy_requested - interval '3 hours' WHERE code = $1", [boba.code]);
    expect((await ask(boba.code)).status).toBe(202);
    // The newer run finishes first and is served.
    const newer = await made(boba.code);
    expect(newer).toMatchObject({ statusCode: 1 });
    const served = async () => (await t.pool.query('SELECT copy_file, files FROM prospect_demos WHERE code = $1', [boba.code])).rows[0];
    const before = await served();
    const kept = bodies();
    // Then the late run finishes: the newer manifest and every file it names stay as they were, and the late run's go.
    const cleaned = removed.length;
    open();
    await waitFor(async () => (removed.length > cleaned ? true : null));
    const late = removed.at(-1)!;
    expect(late.some((n) => /^copy-[0-9a-f]{12}\.json$/.test(n) && n !== before.copy_file)).toBe(true);
    expect(late).not.toContain(before.copy_file);
    expect(await served()).toEqual(before);
    expect(bodies()).toEqual(kept);
    expect(await copyOf(boba.code)).toMatchObject({ statusCode: 1, file: newer.file });
    const manifest = (await (await t.call('GET', new URL(newer.file).pathname, { auth: null })).json()) as any;
    for (const name of Object.values(manifest.files.map) as string[]) expect(files()).toContain(`${boba.code}/${name}`);
    t.provisioner.deleteProspectFiles = remove;
    visitorCredits = 0;
  });

  it("takes a run's files back out when its manifest can't be kept, and keeps the copy made when it was served", async () => {
    const boba = (await (await visit('https://boba.example/', '192.0.2.51')).json()) as any;
    t.deps.config.prospects!.visitorCreditsPerMonth = 100_000;
    visitorCredits = 100_000;
    const reset = () => t.pool.query("UPDATE prospect_demos SET copy_status = NULL, copy_requested = NULL, copy_file = NULL WHERE code = $1", [boba.code]);
    const files = () => [...t.provisioner.prospectFiles.keys()].filter((k) => k.startsWith(`${boba.code}/copy-`)).sort();
    const copyFile = async () => (await t.pool.query('SELECT copy_file FROM prospect_demos WHERE code = $1', [boba.code])).rows[0].copy_file;
    const put = t.provisioner.putProspectFile.bind(t.provisioner);
    await reset();
    const kept = files();
    // The pictures and stylesheet are sent, then the manifest upload fails: nothing names them, so they go.
    t.provisioner.putProspectFile = async (input) => {
      if (input.code === boba.code && input.name.endsWith('.json')) throw new Error('storage gone');
      await put(input);
    };
    expect((await ask(boba.code)).status).toBe(202);
    expect(await made(boba.code)).toMatchObject({ statusCode: 2 });
    t.provisioner.putProspectFile = put;
    expect(files()).toEqual(kept);
    expect(await copyFile()).toBeNull();
    // The copy is marked made, but its answer is lost: the served copy names this run, so it stays made with its files.
    await reset();
    const query = t.pool.query.bind(t.pool);
    let lost = false;
    t.pool.query = (async (...args: Parameters<typeof query>) => {
      const result = await query(...args);
      if (String(args[0]).includes('copy_pages = $3, copy_file = $4')) {
        lost = true;
        throw new Error('connection lost');
      }
      return result;
    }) as typeof t.pool.query;
    const working = async () =>
      (await query("SELECT 1 FROM pgboss.job WHERE name = 'visitor-copies' AND data->>'id' = (SELECT id::text FROM prospect_demos WHERE code = $1) AND state IN ('created', 'retry', 'active')", [boba.code])).rowCount;
    try {
      expect((await ask(boba.code)).status).toBe(202);
      await waitFor(async () => (lost && !(await working()) ? true : null));
    } finally {
      t.pool.query = query;
    }
    const served = await copyFile();
    expect(served).toMatch(/^copy-[0-9a-f]{12}\.json$/);
    expect(files()).toContain(`${boba.code}/${served}`);
    const answer = await copyOf(boba.code);
    expect(answer).toMatchObject({ statusCode: 1 });
    expect(new URL(answer.file).pathname).toBe(`/demos/prospects/${boba.code}/files/${served}`);
    // Every file the served manifest names is kept; the copy it replaced is gone.
    const manifest = (await (await t.call('GET', new URL(answer.file).pathname, { auth: null })).json()) as any;
    for (const name of Object.values(manifest.files.map) as string[]) expect(files()).toContain(`${boba.code}/${name}`);
    expect(files().filter((k) => kept.includes(k))).toEqual([]);
    /** Runs one copy with the step that marks it made (and the check after it) failing as `fail` says. */
    const runFailing = async (fail: (sql: string) => 'before' | 'after' | null) => {
      await reset();
      let hit = false;
      t.pool.query = (async (...args: Parameters<typeof query>) => {
        const how = fail(String(args[0]));
        if (how === 'before') throw ((hit = true), new Error('connection lost'));
        const result = await query(...args);
        if (how === 'after') throw ((hit = true), new Error('connection lost'));
        return result;
      }) as typeof t.pool.query;
      try {
        expect((await ask(boba.code)).status).toBe(202);
        await waitFor(async () => (hit && !(await working()) ? true : null));
      } finally {
        t.pool.query = query;
      }
    };
    const marks = (sql: string) => sql.includes('copy_pages = $3, copy_file = $4');
    // The step that marks it made fails with its outcome unknown and the copy isn't served: it may still name the
    // run's files, so they stay; the copy fails.
    const before = files();
    await runFailing((sql) => (marks(sql) ? 'before' : null));
    expect(await copyOf(boba.code)).toMatchObject({ statusCode: 2 });
    expect(await copyFile()).toBeNull();
    expect(files().filter((k) => !before.includes(k)).length).toBeGreaterThan(1);
    // Marked made, its answer lost, and the check of what is served fails too: the failure never overwrites Done.
    await runFailing((sql) => (marks(sql) ? 'after' : sql.includes('AND copy_file = $2') ? 'before' : null));
    const still = await copyFile();
    expect(still).toMatch(/^copy-[0-9a-f]{12}\.json$/);
    expect(await copyOf(boba.code)).toMatchObject({ statusCode: 1 });
    expect(files()).toContain(`${boba.code}/${still}`);
    visitorCredits = 0;
  });

  it('asks for a new read of a website read before copies were offered', async () => {
    t.deps.config.prospects!.visitorCreditsPerMonth = 100_000;
    t.deps.config.prospects!.visitorReadsPerDay = 50;
    visitorCredits = 100_000;
    const { code } = (await (await visit('https://chamber.example/', '192.0.2.60')).json()) as any;
    await waitFor(async () => ((await t.call('GET', `/demos/visitors/${code}`, { auth: null }).then((r) => r.json() as Promise<any>)).statusCode === 1 ? true : null));
    // A read that went past the home page, kept with no list of its pages.
    await t.pool.query(`UPDATE prospect_demos SET brand = jsonb_set(brand, '{read}', '{"found":3,"read":3,"failed":0,"skipped":0,"creditsUsed":9,"mainPagesOnly":false}') WHERE code = $1`, [code]);
    const refused = await ask(code);
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as any).message).toContain('Read it again');
    // Given again, the website is read again instead of handing back the old read.
    const again = await visit('https://chamber.example/', '192.0.2.61');
    expect(again.status).toBe(202);
    expect(((await again.json()) as any).code).not.toBe(code);
    visitorCredits = 0;
  });

  it('makes a copy again whose job was lost', async () => {
    const boba = (await (await visit('https://boba.example/', '192.0.2.51')).json()) as any;
    t.deps.config.prospects!.visitorCreditsPerMonth = 100_000;
    visitorCredits = 100_000;
    // Still "being made" long after its job expired (the server stopped mid-copy): asked for again, it is made again.
    await t.pool.query("UPDATE prospect_demos SET copy_status = 0, copy_requested = now() - interval '3 hours' WHERE code = $1", [boba.code]);
    const calls = copied.length;
    expect((await ask(boba.code)).status).toBe(202);
    expect(await made(boba.code)).toMatchObject({ statusCode: 1 });
    expect(copied).toHaveLength(calls + 1);
    // One being made now is not asked for twice.
    await t.pool.query("UPDATE prospect_demos SET copy_status = 0, copy_requested = now() WHERE code = $1", [boba.code]);
    expect((await ask(boba.code)).status).toBe(200);
    expect(copied).toHaveLength(calls + 1);
    visitorCredits = 0;
  });
});

describe("visitors' monthly credits", () => {
  it('holds credits for jobs under way, so two at once never spend the month twice', async () => {
    const { rows } = await t.pool.query("SELECT id FROM prospect_demos WHERE product_id IS NULL AND route = 'visitor' LIMIT 1");
    const perMonth = (await visitorCreditsUsed(t.pool)) + 30;
    const holds = await Promise.all([1, 2, 3].map(() => holdVisitorCredits(t.pool, rows[0].id, { most: 20, least: 10, perMonth })));
    // 30 left: the first takes 20, the second the 10 left, the third none.
    expect(holds.map((h) => h?.credits ?? 0).sort()).toEqual([0, 10, 20]);
    expect(await visitorCreditsUsed(t.pool)).toBe(perMonth);
    // Settled to what the jobs spent, the rest is free again.
    for (const h of holds) if (h) await settleVisitorCredits(t.pool, h, 3);
    expect(await visitorCreditsUsed(t.pool)).toBe(perMonth - 30 + 6);
  });

  it("lets go of a copy's hold that expired before its job started", async () => {
    const { rows } = await t.pool.query("SELECT id FROM prospect_demos WHERE product_id IS NULL AND route = 'visitor' LIMIT 1");
    const used = await visitorCreditsUsed(t.pool);
    const lost = await holdVisitorCredits(t.pool, rows[0].id, { most: 120, least: 20, perMonth: used + 120, until: new Date(Date.now() - 1000) });
    // Its worker stopped before the browser opened: the month gets the credits back, and a late start spends nothing.
    expect(lost?.credits).toBe(120);
    expect(await visitorCreditsUsed(t.pool)).toBe(used);
    expect(await startVisitorCredits(t.pool, lost!)).toBe(false);
    // One that started keeps counting whole after its end, since the browser may have billed it.
    const live = (await holdVisitorCredits(t.pool, rows[0].id, { most: 20, least: 20, perMonth: used + 20, until: new Date(Date.now() + 60_000) }))!;
    expect(await startVisitorCredits(t.pool, live)).toBe(true);
    await t.pool.query("UPDATE visitor_credits SET held_until = now() - interval '1 second' WHERE id = $1", [live.id]);
    expect(await visitorCreditsUsed(t.pool)).toBe(used + 20);
    await settleVisitorCredits(t.pool, live, 0);
    await settleVisitorCredits(t.pool, lost!, 0);
  });

  it('starts a hold only under the reservations\' lock, at the time it really starts', async () => {
    const { rows } = await t.pool.query("SELECT id FROM prospect_demos WHERE product_id IS NULL AND route = 'visitor' LIMIT 1");
    const used = await visitorCreditsUsed(t.pool);
    const hold = (await holdVisitorCredits(t.pool, rows[0].id, { most: 20, least: 20, perMonth: used + 20, until: new Date(Date.now() + 300) }))!;
    // A reservation holds the lock while the hold's end passes: the start waits for it, then finds the hold expired.
    const reserving = await t.pool.connect();
    try {
      await reserving.query('BEGIN');
      await reserving.query("SELECT pg_advisory_xact_lock(hashtext('visitor_credits'))");
      const started = startVisitorCredits(t.pool, hold);
      await new Promise((r) => setTimeout(r, 600));
      await reserving.query('COMMIT');
      expect(await started).toBe(false);
    } finally {
      reserving.release();
    }
    expect(await visitorCreditsUsed(t.pool)).toBe(used);
    await settleVisitorCredits(t.pool, hold, 0);
  });

  it('settles a hold and the demo total together, or neither', async () => {
    const { rows } = await t.pool.query("SELECT id, credits_used FROM prospect_demos WHERE product_id IS NULL AND route = 'visitor' LIMIT 1");
    const hold = (await holdVisitorCredits(t.pool, rows[0].id, { most: 5, least: 0, perMonth: (await visitorCreditsUsed(t.pool)) + 5 }))!;
    // The demo's total can't take more: the hold stays unsettled, to be settled again.
    await t.pool.query('UPDATE prospect_demos SET credits_used = 2147483647 WHERE id = $1', [rows[0].id]);
    await expect(settleVisitorCredits(t.pool, hold, 1)).rejects.toThrow();
    expect((await t.pool.query('SELECT settled FROM visitor_credits WHERE id = $1', [hold.id])).rows[0].settled).toBe(false);
    await t.pool.query('UPDATE prospect_demos SET credits_used = $2 WHERE id = $1', [rows[0].id, rows[0].credits_used]);
    await settleVisitorCredits(t.pool, hold, 1);
    expect((await t.pool.query('SELECT credits_used FROM prospect_demos WHERE id = $1', [rows[0].id])).rows[0].credits_used).toBe(rows[0].credits_used + 1);
  });

  it('counts what a job spent in the month it ran', async () => {
    const now = new Date();
    const used = await visitorCreditsUsed(t.pool, now);
    await t.pool.query("INSERT INTO visitor_credits (credits, settled, spent_at) VALUES (50, true, date_trunc('month', now()) - interval '1 day')");
    expect(await visitorCreditsUsed(t.pool, now)).toBe(used);
  });
});
