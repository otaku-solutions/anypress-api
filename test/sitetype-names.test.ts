// Site types renamed since a version was built (Back Office, now Headless): the API keeps the current name, and a
// store on an older version gets the name its version's roles.json and AnyPress Client know.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Status } from '../src/status.ts';
import { siteTypesForRoles, withCurrentSiteTypes } from '../src/tenants.ts';
import { OWNER, setup, TEST_ADMIN_TOKEN, waitFor, type TestContext } from './helpers.ts';

let t: TestContext;
let versionId: string;

const OLD_ROLES = {
  website: { title: 'Website', plugins: ['fluent-crm/fluent-crm.php'] },
  'back-office': { title: 'Back Office', plugins: ['fluent-support/fluent-support.php'] },
};
const NEW_ROLES = {
  website: OLD_ROLES.website,
  headless: { title: 'Headless', plugins: ['fluent-support/fluent-support.php', 'fluent-cart/fluent-cart.php'] },
};

const getTenant = async (externalId: string) => ((await (await t.call('GET', `/v1/tenants?externalId=${externalId}`)).json()) as any[])[0];
const storeRoles = (id: string) => t.provisioner.stores.get(id)!.phpConstants.ANYPRESS_TENANT_ROLES?.value;
const savedRoles = async (id: string) =>
  (await t.pool.query(`SELECT php_constants -> 'ANYPRESS_TENANT_ROLES' ->> 'value' AS roles FROM tenants WHERE id = $1`, [id])).rows[0].roles;
const newTenant = async (name: string, roles: string) => {
  const tenant = (await (
    await t.call('POST', '/v1/tenants', { body: { ...OWNER, name, phpConstants: { ANYPRESS_TENANT_ROLES: { value: roles, isPrivate: false } } } })
  ).json()) as { id: string; externalId: string };
  await waitFor(async () => (await getTenant(tenant.externalId))?.statusCode === Status.Done);
  return tenant;
};

beforeAll(async () => {
  t = await setup();
  const res = await t.call('POST', '/v1/versions', { body: { name: 'v1', phpVersion: '8.3', wordPressVersion: '6.8', useCustomUpload: true } });
  versionId = ((await res.json()) as { id: string }).id;
  await waitFor(async () => ((await (await t.call('GET', `/v1/versions?versionId=${versionId}`)).json()) as any[])[0]?.statusCode === Status.Done);
  await t.call('PUT', '/v1/versions/production', { body: { versionId } });
});
afterAll(async () => t?.close());

describe('site type names', () => {
  it('renames only the site types that were renamed', () => {
    expect(withCurrentSiteTypes({ ANYPRESS_TENANT_ROLES: { value: 'website,back-office', isPrivate: false } }).ANYPRESS_TENANT_ROLES!.value).toBe('website,headless');
    for (const value of ['constructor', '__proto__', 'toString']) {
      expect(withCurrentSiteTypes({ ANYPRESS_TENANT_ROLES: { value, isPrivate: false } }).ANYPRESS_TENANT_ROLES!.value).toBe(value);
    }
    expect(siteTypesForRoles(OLD_ROLES, ['website', 'headless', 'constructor'])).toEqual(['website', 'back-office', 'constructor']);
    expect(siteTypesForRoles(NEW_ROLES, ['website', 'headless'])).toEqual(['website', 'headless']);
    expect(siteTypesForRoles(null, ['headless'])).toEqual(['headless']);
  });

  it('sends a store on a version built before the rename `back-office`, and keeps `headless` on record', async () => {
    t.provisioner.versionRoles.set(versionId, OLD_ROLES);
    await t.pool.query('UPDATE versions SET roles = NULL WHERE id = $1', [versionId]);
    const tenant = await newTenant('Old Version Studio', 'headless');
    expect(await savedRoles(tenant.id)).toBe('headless');
    expect(storeRoles(tenant.id)).toBe('back-office');

    // A later change sends the whole set again, still named for the version.
    expect((await t.call('PUT', `/v1/tenants?tenantId=${tenant.id}`, { body: { phpConstants: { ANYPRESS_TENANT_ROLES: { value: 'website,headless', isPrivate: false } } } })).status).toBe(200);
    await waitFor(async () => (await getTenant(tenant.externalId)).statusCode === Status.Done);
    expect(await savedRoles(tenant.id)).toBe('website,headless');
    expect(storeRoles(tenant.id)).toBe('website,back-office');

    // The plugins the owner sees come from the version's `back-office`.
    const res = await t.call('GET', `/admin/tenants/${tenant.id}/plugins`, { auth: `Bearer ${TEST_ADMIN_TOKEN}` });
    const plugins = (await res.json()) as { siteTypes: { key: string }[]; plugins: { file: string }[] };
    expect(plugins.siteTypes.map((s) => s.key)).toEqual(['website', 'back-office']);
    expect(plugins.plugins.map((p) => p.file)).toEqual(['fluent-crm/fluent-crm.php', 'fluent-support/fluent-support.php']);
  });

  it('sends `headless` as it is to a store on a version that knows it', async () => {
    await t.pool.query('UPDATE versions SET roles = $2 WHERE id = $1', [versionId, JSON.stringify(NEW_ROLES)]);
    const tenant = await newTenant('New Version Studio', 'back-office');
    expect(await savedRoles(tenant.id)).toBe('headless');
    expect(storeRoles(tenant.id)).toBe('headless');
  });
});
