// Version previews (docs/template-releases.md, "Previews"): a store template version on Playground, as of its release.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { clientZip } from '../src/branding.ts';
import { createAjv } from '../src/openapi.ts';
import { setup, TEST_ADMIN_TOKEN, type TestContext } from './helpers.ts';

const adminSpec: any = parse(readFileSync(new URL('../openapi/admin/admin-api.yaml', import.meta.url), 'utf8'));
const contentSpec: any = parse(readFileSync(new URL('../openapi/template-content.yaml', import.meta.url), 'utf8'));
const ajv = createAjv();
ajv.addSchema({ components: contentSpec.components }, 'tc');
const validPreview = ajv.compile(JSON.parse(JSON.stringify(adminSpec.components.schemas.VersionPreview).replaceAll('../template-content.yaml#', 'tc#')));

const TAG = 'templates-v1.1.87';
const RAW = 'https://raw.githubusercontent.com/otaku-solutions/anypress-api';
/** The real website blueprint, as the release has it: template files from demo.anypress.site and the newest Client. */
const website = JSON.parse(readFileSync(new URL('../templates/anypress-store/playground/website.json', import.meta.url), 'utf8'));
/** An older release's blueprint, which read its template files from GitHub's main branch. */
const bookings = {
  meta: { title: 'AnyPress: Bookings' },
  steps: [
    { step: 'login' },
    { step: 'writeFile', path: '/wordpress/wp-content/mu-plugins/anypress-store.php', data: { resource: 'url', url: `${RAW}/main/templates/anypress-store/mu-plugins/anypress-store.php` } },
    { step: 'installPlugin', pluginData: { resource: 'url', url: 'https://api.anypress.io/branding/demo-files/anypress-client.zip' } },
    { step: 'mkdir', path: '/wordpress/anypress-sample' },
    { step: 'writeFile', path: '/wordpress/anypress-sample/run.php', data: 'sample' },
  ],
};

const read: string[] = [];
let githubDown = false;
const blueprintFetch = (async (url: string) => {
  read.push(String(url));
  if (githubDown) return new Response('busy', { status: 429 });
  const file = String(url).slice(`${RAW}/${TAG}/templates/anypress-store/`.length);
  if (!String(url).startsWith(`${RAW}/${TAG}/`)) return new Response('Not found', { status: 404 });
  if (file === 'playground/website.json') return Response.json(website);
  if (file === 'playground/bookings.json') return Response.json(bookings);
  if (file === 'CLIENT_VERSION') return new Response('2.64.0\n');
  if (file === 'mu-plugins/anypress-store.php') return new Response('<?php // store');
  return new Response('Not found', { status: 404 });
}) as typeof fetch;

let t: TestContext;
let app: ReturnType<typeof createApp>;
const admin = (method: string, path: string) => app.request(`/admin${path}`, { method, headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` } });
let released: string;
let byHand: string;
let copy: string;

async function version(productId: string, name: string, source?: string) {
  const id = (
    await t.pool.query(
      `INSERT INTO versions (product_id, name, domain, wordpress_version, php_version, status) VALUES ($1, $2, $3, '7.1', '8.3', 1) RETURNING id`,
      [productId, name, `${name.replaceAll('.', '-')}-${productId.slice(0, 8)}.versions.example`],
    )
  ).rows[0].id as string;
  await t.pool.query('INSERT INTO snapshots (product_id, version_id, name, source_snapshot_id, status) VALUES ($1, $2, $3, $4, 1)', [productId, id, `${name} snapshot`, source ?? null]);
  return id;
}
const snapshotOf = async (versionId: string) => (await t.pool.query('SELECT id FROM snapshots WHERE version_id = $1', [versionId])).rows[0].id as string;

beforeAll(async () => {
  t = await setup();
  app = createApp({ ...t.deps, blueprintFetch });
  released = await version(t.productId, 'v1.1.90');
  byHand = await version(t.productId, 'v1.1.10');
  await t.pool.query('INSERT INTO template_releases (tag, product_id, version_id, version_name, status) VALUES ($1, $2, $3, $4, 1)', [TAG, t.productId, released, 'v1.1.90']);
  // A storefront that follows the store template gets a copy of the version.
  const follower = (await t.pool.query("INSERT INTO products (name) VALUES ('Follower') RETURNING id")).rows[0].id as string;
  copy = await version(follower, 'v1.1.90', await snapshotOf(released));
  (t as any).follower = follower;
});
afterAll(async () => {
  await t.close();
});

describe('version previews', () => {
  it("opens a version as of its release: that release's blueprint, template files and AnyPress Client", async () => {
    const res = await admin('POST', `/products/${t.productId}/versions/${released}/preview/website`);
    expect(res.status).toBe(200);
    const preview = (await res.json()) as any;
    expect(validPreview(preview), JSON.stringify(validPreview.errors)).toBe(true);
    expect(preview).toMatchObject({ siteType: 'website', tag: TAG });
    expect(preview.blueprintUrl).toMatch(new RegExp(`/demos/template-versions/${TAG}/website$`));
    expect(preview.url).toBe(`https://demo.anypress.site/?mode=seamless&blueprint-url=${encodeURIComponent(preview.blueprintUrl)}`);

    const blueprint = (await (await app.request(new URL(preview.blueprintUrl).pathname)).json()) as any;
    const text = JSON.stringify(blueprint);
    expect(blueprint.meta.title).toBe('AnyPress: Website (v1.1.87)');
    expect(read).toContain(`${RAW}/${TAG}/templates/anypress-store/playground/website.json`);
    // Nothing of main: the template files come from this release, through the API.
    expect(text).not.toContain('demo.anypress.site/files');
    expect(text).not.toContain('raw.githubusercontent.com');
    expect(text).toContain(`/demos/template-versions/${TAG}/files/mu-plugins/anypress-store.php`);
    // The Client release the template pins, not the newest.
    expect(text).not.toContain('/anypress-client.zip');
    expect(text).toContain('/branding/demo-files/anypress-client-2.64.0.zip');
    // A new store of the type: no sample business, starter pages made as a store makes them.
    expect(blueprint.steps.some((s: any) => String(s.path ?? '').startsWith('/wordpress/anypress-sample'))).toBe(false);
    expect(blueprint.steps.at(-1).code).toContain('anypress_make_starter_pages');
    // The theme and Blocks stay the versions the release names.
    expect(text).toContain(website.steps.find((s: any) => s.step === 'installTheme').themeData.url);
  });

  it('rewrites an older release that read its files from GitHub main', async () => {
    const preview = (await (await admin('POST', `/products/${t.productId}/versions/${released}/preview/bookings`)).json()) as any;
    const blueprint = (await (await app.request(new URL(preview.blueprintUrl).pathname)).json()) as any;
    expect(blueprint.steps[1].data.url).toMatch(new RegExp(`/demos/template-versions/${TAG}/files/mu-plugins/anypress-store\\.php$`));
    expect(blueprint.steps[2].pluginData.url).toMatch(/\/branding\/demo-files\/anypress-client-2\.64\.0\.zip$/);
  });

  it("serves the release's template files, and nothing else", async () => {
    const res = await app.request(`/demos/template-versions/${TAG}/files/mu-plugins/anypress-store.php`);
    expect(res.status).toBe(200);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(res.headers.get('Cache-Control')).toContain('immutable');
    expect(await res.text()).toBe('<?php // store');
    const before = read.length;
    await app.request(`/demos/template-versions/${TAG}/files/mu-plugins/anypress-store.php`);
    expect(read.length).toBe(before);
    for (const path of [
      `/demos/template-versions/${TAG}/files/CLIENT_VERSION`,
      `/demos/template-versions/${TAG}/files/mu-plugins/../../../src/config.ts`,
      `/demos/template-versions/${TAG}/files/mu-plugins/%2e%2e/x.php`,
      `/demos/template-versions/${TAG}/files/plugins/missing.zip`,
      '/demos/template-versions/templates-v9.9.9/files/roles.json',
      '/demos/template-versions/templates-v9.9.9/website',
      `/demos/template-versions/${TAG}/back-office`,
    ]) {
      expect((await app.request(path)).status, path).toBe(404);
    }
  });

  it("previews a storefront's copy as the version it was copied from", async () => {
    const res = await admin('POST', `/products/${(t as any).follower}/versions/${copy}/preview/website`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).tag).toBe(TAG);
  });

  it('says why a version has no preview', async () => {
    const byHandRes = await admin('POST', `/products/${t.productId}/versions/${byHand}/preview/website`);
    expect(byHandRes.status).toBe(409);
    expect(((await byHandRes.json()) as any).message).toBe("v1.1.10 wasn't published from a template release, so it has no Playground preview.");
    const noBlueprint = await admin('POST', `/products/${t.productId}/versions/${released}/preview/community`);
    expect(noBlueprint.status).toBe(409);
    expect(((await noBlueprint.json()) as any).message).toBe('v1.1.90 has no Playground preview for community sites.');
    expect((await admin('POST', `/products/${t.productId}/versions/${released}/preview/back-office`)).status).toBe(400);
    // Another storefront's version, or none at all.
    expect((await admin('POST', `/products/${(t as any).follower}/versions/${released}/preview/website`)).status).toBe(404);
    expect((await admin('POST', `/products/${t.productId}/versions/not-a-uuid/preview/website`)).status).toBe(404);
  });

  it("answers 503 while GitHub can't be read, and reads again afterwards", async () => {
    githubDown = true;
    const res = await admin('POST', `/products/${t.productId}/versions/${released}/preview/highlevel`);
    expect(res.status).toBe(503);
    githubDown = false;
    expect((await admin('POST', `/products/${t.productId}/versions/${released}/preview/highlevel`)).status).toBe(409);
  });
});

describe('AnyPress Client release zips', () => {
  it('serves one release by version, checked against its manifest', async () => {
    const zip = Buffer.from('PK client 2.40.0');
    const sha256 = createHash('sha256').update(zip).digest('hex');
    const keys: string[] = [];
    const releases = {
      getJson: async (key: string) => (keys.push(key), key === 'releases/anypress-client/2.40.0/manifest.json' ? { slug: 'anypress-client', version: '2.40.0', zip: 'releases/anypress-client/2.40.0/anypress-client.zip', sha256, signature: `${'A'.repeat(86)}==` } : null),
      presignGet: async (key: string) => `https://r2.example/${key}`,
    };
    const download = (async () => new Response(zip)) as typeof fetch;
    expect((await clientZip(releases, 'anypress-client-2.40.0.zip', download))?.toString()).toBe('PK client 2.40.0');
    expect(keys).toEqual(['releases/anypress-client/2.40.0/manifest.json']);
    expect(await clientZip(releases, 'anypress-client-2.41.0.zip', download)).toBeNull();
    expect(await clientZip(releases, 'anypress-client.zip', download)).toBeNull();
    expect(await clientZip(releases, 'anypress-client-2.40.0-beta.1.zip', download)).toBeNull();
    const tampered = (async () => new Response('something else')) as typeof fetch;
    expect(await clientZip({ ...releases, getJson: async () => ({ slug: 'anypress-client', version: '2.39.0', zip: 'releases/anypress-client/2.39.0/anypress-client.zip', sha256, signature: `${'A'.repeat(86)}==` }) }, 'anypress-client-2.39.0.zip', tampered)).toBeNull();
  });
});
