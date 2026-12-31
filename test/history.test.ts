// History and Undo (PUT /v1/tenants/history): a website store's database on Dolt, a save point for each edit.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Status } from '../src/status.ts';
import { OWNER, setup, TEST_ADMIN_TOKEN, waitFor, type TestContext } from './helpers.ts';

let t: TestContext;

const getTenant = async (externalId: string) => ((await (await t.call('GET', `/v1/tenants?externalId=${externalId}`)).json()) as any[])[0];
const setHistory = (query: string, body: unknown) => t.call('PUT', `/v1/tenants/history?${query}`, { body });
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
  const versionId = ((await res.json()) as { id: string }).id;
  await waitFor(async () => ((await (await t.call('GET', `/v1/versions?versionId=${versionId}`)).json()) as any[])[0]?.statusCode === Status.Done);
  await t.call('PUT', '/v1/versions/production', { body: { versionId } });
});
afterAll(async () => t?.close());

describe('History', () => {
  it('turns History on for a website store, shows it on the tenant, and off again', async () => {
    const tenant = await newTenant('Corner Bakery', 'website');
    expect((await getTenant(tenant.externalId)).history).toBeUndefined();

    const res = await setHistory(`externalId=${tenant.externalId}`, { history: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ tenantId: tenant.id, externalId: tenant.externalId, history: true });
    await waitFor(async () => (await getTenant(tenant.externalId)).statusCode === Status.Done);
    expect(t.provisioner.stores.get(tenant.id)!.history).toBe(true);
    expect((await getTenant(tenant.externalId)).history).toBe(true);

    // The same again changes nothing; off moves it back.
    expect((await setHistory(`tenantId=${tenant.id}`, { history: true })).status).toBe(200);
    expect((await getTenant(tenant.externalId)).statusCode).toBe(Status.Done);
    expect((await setHistory(`tenantId=${tenant.id}`, { history: false })).status).toBe(200);
    await waitFor(async () => (await getTenant(tenant.externalId)).statusCode === Status.Done);
    expect(t.provisioner.stores.get(tenant.id)!.history).toBe(false);
    expect((await getTenant(tenant.externalId)).history).toBeUndefined();
  });

  it('turns History on from the dashboard, and shows it on the store', async () => {
    const tenant = await newTenant('Dashboard Dentist', 'website');
    const auth = `Bearer ${TEST_ADMIN_TOKEN}`;
    const detail = async () => (await (await t.call('GET', `/admin/tenants/${tenant.id}`, { auth })).json()) as { history: boolean; statusCode: number };
    expect((await detail()).history).toBe(false);
    expect((await t.call('PUT', `/admin/tenants/${tenant.id}/history`, { auth, body: { history: 'on' } })).status).toBe(400);
    const res = await t.call('PUT', `/admin/tenants/${tenant.id}/history`, { auth, body: { history: true } });
    expect(await res.json()).toEqual({ tenantId: tenant.id, externalId: tenant.externalId, history: true });
    await waitFor(async () => (await detail()).statusCode === Status.Done);
    expect((await detail()).history).toBe(true);
  });

  it('says History is off and the change failed when the store could not move', async () => {
    const tenant = await newTenant('Failing Florist', 'website');
    t.provisioner.failNext('setHistory', 10);
    expect((await setHistory(`tenantId=${tenant.id}`, { history: true })).status).toBe(200);
    await waitFor(async () => (await getTenant(tenant.externalId)).statusCode === Status.Failed);
    t.provisioner.failNext('setHistory', 0);
    expect((await getTenant(tenant.externalId)).history).toBeUndefined();
  });

  it('keeps a store with History a website store: its site type changes only once History is off', async () => {
    const tenant = await newTenant('Steady Studio', 'website');
    expect((await setHistory(`tenantId=${tenant.id}`, { history: true })).status).toBe(200);
    await waitFor(async () => (await getTenant(tenant.externalId)).statusCode === Status.Done);
    const retype = (value: string) => t.call('PUT', `/v1/tenants?tenantId=${tenant.id}`, { body: { phpConstants: { ANYPRESS_TENANT_ROLES: { value, isPrivate: false } } } });
    const refused = await retype('online-store');
    expect(refused.status).toBe(400);
    expect(await refused.text()).toMatch(/turn History off/);
    expect((await getTenant(tenant.externalId)).statusCode).toBe(Status.Done);
    // Other changes go ahead.
    expect((await t.call('PUT', `/v1/tenants?tenantId=${tenant.id}`, { body: { wpOptions: { blogname: 'Steady' } } })).status).toBe(200);
    await waitFor(async () => (await getTenant(tenant.externalId)).statusCode === Status.Done);

    expect((await setHistory(`tenantId=${tenant.id}`, { history: false })).status).toBe(200);
    await waitFor(async () => (await getTenant(tenant.externalId)).statusCode === Status.Done);
    expect((await retype('online-store')).status).toBe(200);
  });

  it('turns History on for a Headless store too', async () => {
    const tenant = await newTenant('Clip Studio', 'headless');
    expect((await setHistory(`tenantId=${tenant.id}`, { history: true })).status).toBe(200);
    await waitFor(async () => (await getTenant(tenant.externalId)).statusCode === Status.Done);
    expect(t.provisioner.stores.get(tenant.id)!.history).toBe(true);
  });

  it('saves a store sent as Back Office, the old name, as Headless and lets it have History', async () => {
    const tenant = await newTenant('Old Name Studio', 'back-office');
    const { rows } = await t.pool.query(`SELECT php_constants -> 'ANYPRESS_TENANT_ROLES' ->> 'value' AS roles FROM tenants WHERE id = $1`, [tenant.id]);
    expect(rows[0].roles).toBe('headless');
    expect((await t.call('PUT', `/v1/tenants?tenantId=${tenant.id}`, { body: { phpConstants: { ANYPRESS_TENANT_ROLES: { value: 'website, back-office', isPrivate: false } } } })).status).toBe(200);
    await waitFor(async () => (await getTenant(tenant.externalId)).statusCode === Status.Done);
    const after = await t.pool.query(`SELECT php_constants -> 'ANYPRESS_TENANT_ROLES' ->> 'value' AS roles FROM tenants WHERE id = $1`, [tenant.id]);
    expect(after.rows[0].roles).toBe('website,headless');
    expect((await setHistory(`tenantId=${tenant.id}`, { history: true })).status).toBe(200);
  });

  it('is for website stores only, and refuses a busy store and bad bodies', async () => {
    const shop = await newTenant('Gadget Shop', 'online-store');
    const res = await setHistory(`tenantId=${shop.id}`, { history: true });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toMatch(/website and Headless stores/);

    // A site moved in keeps its own plugins, and a store with no site type could be anything.
    const moved = await newTenant('Moved Bakery', 'website');
    await t.pool.query('UPDATE tenants SET own_code = true WHERE id = $1', [moved.id]);
    expect((await setHistory(`tenantId=${moved.id}`, { history: true })).status).toBe(400);
    const untyped = await newTenant('Plain Site', '');
    expect((await setHistory(`tenantId=${untyped.id}`, { history: true })).status).toBe(400);
    const hidden = await newTenant('Hidden Type', 'website');
    await t.pool.query(`UPDATE tenants SET php_constants = jsonb_set(php_constants, '{ANYPRESS_TENANT_ROLES,isPrivate}', 'true') WHERE id = $1`, [hidden.id]);
    expect((await setHistory(`tenantId=${hidden.id}`, { history: true })).status).toBe(400);

    const site = await newTenant('Busy Barber', 'website');
    await t.pool.query('UPDATE tenants SET status = $2 WHERE id = $1', [site.id, Status.Pending]);
    expect((await setHistory(`tenantId=${site.id}`, { history: true })).status).toBe(409);
    await t.pool.query('UPDATE tenants SET status = $2 WHERE id = $1', [site.id, Status.Done]);

    for (const bad of [{}, { history: 'yes' }, { history: null }]) expect((await setHistory(`tenantId=${site.id}`, bad)).status).toBe(400);
  });

  it("lets the platform's own admins turn History on for any store, such as one with no site type", async () => {
    const store = await newTenant('Own Shop', '');
    expect((await setHistory(`tenantId=${store.id}`, { history: true })).status).toBe(400);
    const auth = `Bearer ${TEST_ADMIN_TOKEN}`;
    const res = await t.call('PUT', `/admin/tenants/${store.id}/history`, { auth, body: { history: true } });
    expect(res.status).toBe(200);
    await waitFor(async () => (await getTenant(store.externalId)).statusCode === Status.Done);
    expect(t.provisioner.stores.get(store.id)!.history).toBe(true);
    // Sending what it has, or its (empty) site type again, still goes ahead.
    expect((await setHistory(`tenantId=${store.id}`, { history: true })).status).toBe(200);
    const same = await t.call('PUT', `/v1/tenants?tenantId=${store.id}`, { body: { phpConstants: { ANYPRESS_TENANT_ROLES: { value: '', isPrivate: false } }, wpOptions: { blogname: 'Own' } } });
    expect(same.status).toBe(200);
  });
});
