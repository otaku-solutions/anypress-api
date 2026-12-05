// "Use it for my stores" (docs/template-content.md): a new version with the plugin choices, production once built,
// with the storefront's stores left where they are unless asked.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApiKey } from '../src/keys.ts';
import { Status } from '../src/status.ts';
import { basic, OWNER, setup, waitFor, type TestContext } from './helpers.ts';

let t: TestContext;
let firstVersion: string;

const versionDone = (id: string) =>
  waitFor(async () => ((await (await t.call('GET', `/v1/versions?versionId=${id}`)).json()) as { statusCode: number }[])[0]?.statusCode === Status.Done);
const production = async (productId = t.productId) =>
  (await t.pool.query('SELECT id, stores_move_tonight FROM versions WHERE product_id = $1 AND is_production', [productId])).rows[0];
const use = async (body?: unknown, auth?: string, query = '') => {
  const res = await t.call('POST', `/v1/template-content/use${query}`, { body, ...(auth ? { auth } : {}) });
  return { status: res.status, body: (await res.json()) as any };
};
const choose = (productId: string, slug: string) => {
  // The zip saved when the choice was made (src/pluginchoices.ts), here as the fake bucket has it.
  t.provisioner.pluginPackages.set(`${slug}@1.0.0`, 1);
  return t.pool.query("INSERT INTO plugin_choices (product_id, slug, name, action, version, sha256) VALUES ($1, $2, $2, 'add', '1.0.0', 'aa')", [productId, slug]);
};

beforeAll(async () => {
  t = await setup();
  const res = await t.call('POST', '/v1/versions', { body: { name: 'v1', phpVersion: '8.3', wordPressVersion: '6.8', useCustomUpload: true } });
  firstVersion = ((await res.json()) as { id: string }).id;
  await versionDone(firstVersion);
  await t.call('PUT', '/v1/versions/production', { body: { versionId: firstVersion } });
});
afterAll(async () => {
  await t.close();
});

describe('using a template for the stores', () => {
  it('builds nothing when production already has the plugin choices', async () => {
    const res = await use();
    expect(res.status).toBe(200);
    expect(res.body.storefronts).toEqual([{ productId: t.productId, versionId: firstVersion, building: false }]);
    expect(res.body.contentInUse).toEqual([]);
  });

  it('makes the saved content what new stores get', async () => {
    const pages = [{ title: 'Home', slug: 'home', content: '<!-- wp:paragraph --><p>Ours.</p><!-- /wp:paragraph -->' }];
    const saved = await t.call('PUT', '/v1/template-content/website', { body: { content: { pages } } });
    expect(((await saved.json()) as { inUse: boolean }).inUse).toBe(false);
    expect((await use()).body.contentInUse).toEqual(['website']);
    const list = (await (await t.call('GET', '/v1/template-content')).json()) as { siteType: string; inUse: boolean }[];
    expect(list).toEqual([expect.objectContaining({ siteType: 'website', inUse: true })]);
    expect((await t.call('DELETE', '/v1/template-content/website')).status).toBe(200);
  });

  it('builds a version with the choices that becomes production, leaving the stores where they are', async () => {
    const store = await t.call('POST', '/v1/tenants', { body: { name: 'Kept store', ...OWNER } });
    const storeId = ((await store.json()) as { id: string }).id;
    await choose(t.productId, 'simple-custom-post-order');

    const res = await use({});
    const { versionId, building } = res.body.storefronts[0];
    expect(building).toBe(true);
    expect(versionId).not.toBe(firstVersion);
    // Asking again while it builds answers the same version.
    expect((await use()).body.storefronts[0]).toMatchObject({ versionId, building: true });

    await versionDone(versionId);
    await waitFor(async () => (await production())?.id === versionId);
    expect((await production()).stores_move_tonight).toBe(false);
    const built = (await t.pool.query('SELECT plugin_choices FROM versions WHERE id = $1', [versionId])).rows[0].plugin_choices;
    expect(built.map((p: { slug: string }) => p.slug)).toEqual(['simple-custom-post-order']);
    expect((await t.pool.query('SELECT version_id FROM tenants WHERE id = $1', [storeId])).rows[0].version_id).toBe(firstVersion);
    expect((await use()).body.storefronts[0]).toEqual({ productId: t.productId, versionId, building: false });
  });

  it('moves the stores tonight when asked, and turns away what it does not take', async () => {
    await choose(t.productId, 'classic-widgets');
    const { versionId } = (await use({ moveStores: true })).body.storefronts[0];
    await versionDone(versionId);
    await waitFor(async () => (await production())?.id === versionId);
    expect((await production()).stores_move_tonight).toBe(true);

    // Asked again while it builds, false calls the move off.
    await choose(t.productId, 'disable-comments');
    const next = (await use({ moveStores: true })).body.storefronts[0].versionId;
    expect((await use({ moveStores: false })).body.storefronts[0]).toEqual({ productId: t.productId, versionId: next, building: true });
    expect((await t.pool.query('SELECT promote_moves_stores FROM versions WHERE id = $1', [next])).rows[0].promote_moves_stores).toBe(false);
    await versionDone(next);

    expect((await use({ moveStores: 'yes' })).status).toBe(400);
    expect((await use({ siteType: 'website' })).status).toBe(400);
  });

  it("does it for each of a reseller's storefronts", async () => {
    const resellerId = (await t.pool.query("INSERT INTO resellers (name) VALUES ('Use partner') RETURNING id")).rows[0].id;
    const a = (await t.pool.query("INSERT INTO products (name, reseller_id) VALUES ('Partner A', $1) RETURNING id", [resellerId])).rows[0].id;
    const b = (await t.pool.query("INSERT INTO products (name, reseller_id) VALUES ('Partner B', $1) RETURNING id", [resellerId])).rows[0].id;
    const partner = await createApiKey(t.pool, { resellerId });
    const res = await use(undefined, basic(partner.key, partner.secret));
    expect(res.status).toBe(200);
    expect(res.body.storefronts).toEqual([
      { productId: a, versionId: null, building: false, reason: expect.stringMatching(/no ready production version/) },
      { productId: b, versionId: null, building: false, reason: expect.stringMatching(/no ready production version/) },
    ]);
  });
});
