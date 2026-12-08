// Template previews (docs/template-content.md): a storefront's template as a Playground link on demo.anypress.site.
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { createApiKey } from '../src/keys.ts';
import { createAjv } from '../src/openapi.ts';
import { basic, setup, TEST_ADMIN_TOKEN, type TestContext } from './helpers.ts';

const spec: any = parse(readFileSync(new URL('../openapi/template-content.yaml', import.meta.url), 'utf8'));
const ajv = createAjv();
ajv.addSchema({ components: spec.components }, 'tc');
const validPreview = ajv.compile({ $ref: 'tc#/components/schemas/TemplatePreview' });

/** The real website blueprint, as GitHub serves it. */
const website = JSON.parse(readFileSync(new URL('../templates/anypress-store/playground/website.json', import.meta.url), 'utf8'));
const read: string[] = [];
const blueprintFetch = (async (url: string) => {
  read.push(String(url));
  if (String(url).endsWith('/community.json')) return Response.json(null);
  if (String(url).endsWith('/highlevel.json')) return Response.json({ steps: [null] });
  return String(url).endsWith('/website.json') ? Response.json(website) : new Response('Not found', { status: 404 });
}) as typeof fetch;

let t: TestContext;
let app: ReturnType<typeof createApp>;
const call = (method: string, path: string, body?: unknown, auth: string = t.auth) =>
  app.request(path, { method, headers: { 'Content-Type': 'application/json', Authorization: auth }, body: body === undefined ? undefined : JSON.stringify(body) });
const blueprintOf = async (preview: { blueprintUrl: string }) => {
  const res = await app.request(new URL(preview.blueprintUrl).pathname);
  expect(res.status).toBe(200);
  expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
  return (await res.json()) as any;
};
const template = (b: any) => JSON.parse(b.steps.find((s: any) => s.path === '/wordpress/anypress-template.json').data);

beforeAll(async () => {
  t = await setup();
  app = createApp({ ...t.deps, blueprintFetch });
});
afterAll(async () => {
  await t.close();
});

describe('template previews', () => {
  it("makes a Playground link from the storefront's template content and plugin choices", async () => {
    const content = { pages: [{ title: 'Home', slug: 'home', content: '<!-- wp:heading --><h2 class="wp-block-heading">Gentle care</h2><!-- /wp:heading -->' }], header: '<!-- wp:site-title /-->' };
    expect((await call('PUT', '/v1/template-content/website', { content })).status).toBe(200);
    await t.pool.query(
      `INSERT INTO plugin_choices (product_id, slug, name, action, version, sha256, site_types) VALUES
         ($1, 'seo-by-rank-math', 'Rank Math', 'off', NULL, NULL, '{}'),
         ($1, 'simple-custom-post-order', 'Simple Custom Post Order', 'add', '2.5.10', 'aa', '{}'),
         ($1, 'only-bookings', 'Only Bookings', 'add', '1.0.0', 'bb', '{bookings}')`,
      [t.productId],
    );
    const uploadId = (await t.pool.query("INSERT INTO plugin_uploads (product_id, status, slug) VALUES ($1, 'ready', 'premium-forms') RETURNING id", [t.productId])).rows[0].id;
    await t.pool.query("INSERT INTO plugin_choices (product_id, slug, name, action, version, sha256, source, upload_id) VALUES ($1, 'premium-forms', 'Premium Forms', 'add', '3.0.0', 'cc', 'upload', $2)", [t.productId, uploadId]);

    const res = await call('POST', '/v1/template-content/website/preview');
    expect(res.status).toBe(200);
    const preview = (await res.json()) as any;
    expect(validPreview(preview), JSON.stringify(validPreview.errors)).toBe(true);
    expect(preview).toMatchObject({ siteType: 'website', leftOut: ['premium-forms'] });
    expect(preview.url).toBe(`https://demo.anypress.site/?mode=seamless&blueprint-url=${encodeURIComponent(preview.blueprintUrl)}`);
    // The same link each time.
    expect(((await (await call('POST', '/v1/template-content/website/preview')).json()) as any).url).toBe(preview.url);

    const blueprint = await blueprintOf(preview);
    expect(read.at(-1)).toMatch(/templates\/anypress-store\/playground\/website\.json$/);
    // The site type as a new store starts, without the demo's sample business.
    const steps = blueprint.steps as any[];
    expect(steps.some((s) => String(s.path ?? '').startsWith('/wordpress/anypress-sample'))).toBe(false);
    expect(steps.slice(0, 5)).toEqual(website.steps.slice(0, 5));
    expect(steps.filter((s) => s.step === 'installPlugin').at(-1).pluginData.url).toBe('https://downloads.wordpress.org/plugin/simple-custom-post-order.2.5.10.zip');
    expect(template(blueprint)).toEqual({ type: 'website', add: ['simple-custom-post-order'], off: ['seo-by-rank-math'], content: { ...content, pages: [{ ...content.pages[0], status: 'publish' }] } });
    expect(steps.at(-1).code).toContain('AnyPressClient\\Api\\SiteController');

    // The dashboard's admin routes answer the same link and list.
    const admin = `Bearer ${TEST_ADMIN_TOKEN}`;
    expect(((await (await call('POST', `/admin/products/${t.productId}/template-content/website/preview`, undefined, admin)).json()) as any).url).toBe(preview.url);
    const listed = (await (await call('GET', `/admin/products/${t.productId}/template-content`, undefined, admin)).json()) as any[];
    expect(listed).toEqual([expect.objectContaining({ siteType: 'website', inUse: false, pages: [{ title: 'Home', slug: 'home', status: 'publish' }] })]);

    // Saved changes show the next time the link opens.
    await call('PUT', '/v1/template-content/website', { content: { pages: [{ title: 'About', slug: 'about' }] } });
    expect(template(await blueprintOf(preview)).content.pages[0].slug).toBe('about');
  });

  it('works with plugin choices alone, for a reseller too, and turns away what has no preview', async () => {
    const resellerId = (await t.pool.query("INSERT INTO resellers (name) VALUES ('Preview partner') RETURNING id")).rows[0].id;
    const partner = await createApiKey(t.pool, { resellerId });
    const auth = basic(partner.key, partner.secret);
    const preview = (await (await call('POST', '/v1/template-content/website/preview', undefined, auth)).json()) as any;
    expect(preview.leftOut).toEqual([]);
    expect(template(await blueprintOf(preview))).toMatchObject({ type: 'website', add: [], off: [], content: null });

    expect((await call('POST', '/v1/template-content/back-office/preview')).status).toBe(400);
    expect((await call('POST', '/v1/template-content/shop/preview')).status).toBe(400);
    // A site type whose blueprint can't be read.
    const bookings = (await (await call('POST', '/v1/template-content/bookings/preview')).json()) as any;
    expect((await app.request(new URL(bookings.blueprintUrl).pathname)).status).toBe(503);
    // Or one that isn't a blueprint.
    const community = (await (await call('POST', '/v1/template-content/community/preview')).json()) as any;
    expect((await app.request(new URL(community.blueprintUrl).pathname)).status).toBe(503);
    const highlevel = (await (await call('POST', '/v1/template-content/highlevel/preview')).json()) as any;
    for (const _ of [1, 2]) expect((await app.request(new URL(highlevel.blueprintUrl).pathname)).status).toBe(503);
    expect((await app.request('/demos/templates/t_AAAAAAAAAAAAAAAA')).status).toBe(404);
    expect((await app.request('/demos/templates/nope')).status).toBe(404);
  });
});
