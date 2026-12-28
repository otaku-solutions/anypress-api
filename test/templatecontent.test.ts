// Template content (docs/template-content.md): /v1/template-content for a storefront and a reseller.
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { createApiKey } from '../src/keys.ts';
import { templateContentService } from '../src/templatecontent.ts';
import { createAjv } from '../src/openapi.ts';
import { basic, setup, type TestContext } from './helpers.ts';

const spec: any = parse(readFileSync(new URL('../openapi/template-content.yaml', import.meta.url), 'utf8'));
const ajv = createAjv();
ajv.addSchema({ components: spec.components }, 'tc');
const validContent = ajv.compile({ $ref: 'tc#/components/schemas/TemplateContent' });
const validSummary = ajv.compile({ $ref: 'tc#/components/schemas/TemplateContentSummary' });
const validBody = ajv.compile({ $ref: 'tc#/components/schemas/SetTemplateContent' });

const dental = {
  kit: 'harbor',
  content: {
    pages: [
      { title: 'Home', slug: 'home', content: '<!-- wp:heading --><h2 class="wp-block-heading">Gentle care</h2><!-- /wp:heading -->' },
      { title: 'Our Team', slug: 'our-team', content: '', status: 'draft' },
    ],
    styles: { styles: { color: { background: 'var:preset|color|base' } } },
    header: '<!-- wp:site-title /-->',
    menus: [{ title: 'Main', content: '<!-- wp:navigation-link {"label":"Home","url":"/"} /-->' }],
  },
};

let t: TestContext;
let app: ReturnType<typeof createApp>;
const call = (method: string, path: string, body?: unknown, auth: string = t.auth) =>
  app.request(path, { method, headers: { 'Content-Type': 'application/json', Authorization: auth }, body: body === undefined ? undefined : JSON.stringify(body) });

beforeAll(async () => {
  t = await setup();
  app = createApp(t.deps);
});
afterAll(async () => {
  await t.close();
});

describe('template content', () => {
  it('saves, lists, reads and removes one site type', async () => {
    expect(validBody(dental), JSON.stringify(validBody.errors)).toBe(true);
    const saved = await call('PUT', '/v1/template-content/bookings', dental);
    expect(saved.status).toBe(200);
    const body = (await saved.json()) as any;
    expect(validContent(body), JSON.stringify(validContent.errors)).toBe(true);
    expect(body).toMatchObject({ siteType: 'bookings', kit: 'harbor', shared: false, inUse: false });
    expect(body.content.pages[0]).toEqual({ ...dental.content.pages[0], status: 'publish' });

    const list = (await (await call('GET', '/v1/template-content')).json()) as any[];
    expect(list).toHaveLength(1);
    expect(validSummary(list[0]), JSON.stringify(validSummary.errors)).toBe(true);
    expect(list[0]).toMatchObject({
      siteType: 'bookings',
      pages: [
        { title: 'Home', slug: 'home', status: 'publish' },
        { title: 'Our Team', slug: 'our-team', status: 'draft' },
      ],
      hasStyles: true,
      hasHeader: true,
      hasFooter: false,
      menus: ['Main'],
    });

    // Saving again replaces it.
    const again = (await (await call('PUT', '/v1/template-content/bookings', { content: { pages: [{ title: 'Home', slug: 'home' }] } })).json()) as any;
    expect(again.kit).toBeNull();
    expect(again.content.pages).toHaveLength(1);
    expect(((await (await call('GET', '/v1/template-content/bookings')).json()) as any).content.header).toBeUndefined();

    expect((await call('DELETE', '/v1/template-content/bookings')).status).toBe(200);
    expect((await call('GET', '/v1/template-content/bookings')).status).toBe(404);
    expect((await call('DELETE', '/v1/template-content/bookings')).status).toBe(404);
  });

  it('turns away what a template does not take', async () => {
    const bad = async (siteType: string, body: unknown, message: RegExp) => {
      const res = await call('PUT', `/v1/template-content/${siteType}`, body);
      expect(res.status).toBe(400);
      expect(((await res.json()) as any).message).toMatch(message);
    };
    await bad('shop', dental, /site type must be one of/);
    await bad('bookings', { ...dental, plugins: ['x'] }, /takes only kit, content/);
    await bad('bookings', { content: { ...dental.content, business: { what: 'Dentist' } } }, /not business/);
    await bad('bookings', { content: { pages: [] } }, /must list the pages/);
    await bad('bookings', { content: { pages: [{ title: 'A', slug: 'a' }, { title: 'B', slug: 'a' }] } }, /its own slug/);
    await bad('bookings', { kit: 'Bad Kit', content: dental.content }, /kit can only hold/);
    const pages = Array.from({ length: 5 }, (_, i) => ({ title: `Page ${i}`, slug: `page-${i}`, content: 'x'.repeat(450_000) }));
    expect((await call('PUT', '/v1/template-content/website', { content: { pages } })).status).toBe(413);
  });

  it("shares a reseller's content with its storefronts, the storefront's own winning", async () => {
    const resellerId = (await t.pool.query("INSERT INTO resellers (name) VALUES ('Template partner') RETURNING id")).rows[0].id;
    const productId = (await t.pool.query("INSERT INTO products (name, reseller_id) VALUES ('Partner storefront', $1) RETURNING id", [resellerId])).rows[0].id;
    const partner = await createApiKey(t.pool, { resellerId });
    const auth = basic(partner.key, partner.secret);

    // Without a productId: the reseller's own, for all its storefronts.
    expect((await call('PUT', '/v1/template-content/bookings', dental, auth)).status).toBe(200);
    expect((await call('PUT', '/v1/template-content/website', dental, auth)).status).toBe(200);
    // The storefront's own website content wins over the reseller's.
    expect((await call('PUT', `/v1/template-content/website?productId=${productId}`, { content: { pages: [{ title: 'Own', slug: 'own' }] } }, auth)).status).toBe(200);

    const list = (await (await call('GET', `/v1/template-content?productId=${productId}`, undefined, auth)).json()) as any[];
    expect(list.map((c) => [c.siteType, c.shared, c.pages[0].slug])).toEqual([
      ['bookings', true, 'home'],
      ['website', false, 'own'],
    ]);
    const shared = (await (await call('GET', `/v1/template-content?productId=${productId}&shared=true`, undefined, auth)).json()) as any[];
    expect(shared.map((c) => c.siteType)).toEqual(['bookings', 'website']);

    // Another storefront's key sees none of the reseller's.
    expect(((await (await call('GET', '/v1/template-content')).json()) as any[]).some((c) => c.shared)).toBe(false);

    // What the storefront's new stores get: nothing until the template is used.
    const live = async () => (await templateContentService(t.deps).effective(productId, { live: true })).map((c) => [c.siteType, c.shared, c.content.pages[0].slug]);
    expect(await live()).toEqual([]);
    // Used for all the reseller's storefronts: its content reaches them, and the storefront's own website draft waits
    // for its own use, so until then its stores get the reseller's.
    expect((await call('POST', '/v1/template-content/use', {}, auth)).status).toBe(200);
    expect(await live()).toEqual([
      ['bookings', true, 'home'],
      ['website', true, 'home'],
    ]);
    expect((await call('POST', `/v1/template-content/use?productId=${productId}`, {}, auth)).status).toBe(200);
    expect(await live()).toEqual([
      ['bookings', true, 'home'],
      ['website', false, 'own'],
    ]);
  });
});
