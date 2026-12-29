import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkHealth, publicHealth } from '../src/health.ts';
import { loadStorageCheckConfig, runStorageCheck, storageCheckStatus, storageFlags } from '../src/storagechecks.ts';
import { Status } from '../src/status.ts';
import { setup, TEST_ADMIN_TOKEN, waitFor, type TestContext, OWNER } from './helpers.ts';

let t: TestContext;

type Tenant = { id: string; externalId: string };
const GB = 1024 ** 3;
const getTenant = async (externalId: string) => ((await (await t.call('GET', `/v1/tenants?externalId=${externalId}`)).json()) as any[])[0];

async function newTenant(name: string): Promise<Tenant> {
  const tenant = (await (await t.call('POST', '/v1/tenants', { body: { ...OWNER, name } })).json()) as Tenant;
  await waitFor(async () => (await getTenant(tenant.externalId))?.statusCode === Status.Done);
  return tenant;
}

const fresh = () => new Date().toISOString();
const reading = (over: Partial<{ bytes: number; selfMeasuredAt: string | null; selfMeasureError: string | null; doltBytes: number | null }> = {}) => ({
  bytes: GB,
  selfMeasuredAt: fresh(),
  selfMeasureError: null,
  doltBytes: null,
  ...over,
});
const row = async (tenantId: string) => (await t.pool.query('SELECT * FROM store_storage WHERE tenant_id = $1', [tenantId])).rows[0];
const quiet = { error: () => {} };
const storePage = async (id: string) => ((await (await t.call('GET', `/admin/tenants/${id}`, { auth: `Bearer ${TEST_ADMIN_TOKEN}` })).json()) as any);

/** Sends through a stand-in toSend that records each email. */
function mailbox() {
  const sent: { to: string; subject: string; text: string }[] = [];
  const box = { sent, down: false, mail: { key: 'key', from: 'no-reply@anypress.example', brand: 'AnyPress', apiUrl: 'https://tosend.example' } };
  vi.stubGlobal('fetch', (async (_url: string, init: RequestInit) => {
    if (box.down) return new Response(JSON.stringify({ message: 'down' }), { status: 503, headers: { 'Content-Type': 'application/json' } });
    const body = JSON.parse(String(init.body));
    sent.push({ to: body.to?.[0]?.email ?? body.to, subject: body.subject, text: body.text });
    return new Response(JSON.stringify({ id: 'msg' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch);
  return box;
}

beforeAll(async () => {
  t = await setup();
  const res = await t.call('POST', '/v1/versions', { body: { name: 'v1', phpVersion: '8.3', wordPressVersion: '6.8', useCustomUpload: true } });
  const versionId = ((await res.json()) as { id: string }).id;
  await waitFor(async () => ((await (await t.call('GET', `/v1/versions?versionId=${versionId}`)).json()) as any[])[0]?.statusCode === Status.Done);
  await t.call('PUT', '/v1/versions/production', { body: { versionId } });
});
beforeEach(async () => {
  await t.pool.query('DELETE FROM store_storage');
  await t.pool.query("DELETE FROM notifications WHERE type = 'store_storage.flagged'");
  // Every store from earlier tests starts healthy, so each test sees only its own flags.
  for (const store of t.provisioner.stores.values()) store.storage = reading();
});
afterEach(() => vi.unstubAllGlobals());
afterAll(async () => {
  await t.close();
});

describe('daily storage check', () => {
  it('is on by default and off with STORAGE_CHECK=off', () => {
    expect(loadStorageCheckConfig({})).toEqual({ schedule: '30 12 * * *' });
    expect(loadStorageCheckConfig({ STORAGE_CHECK: 'off' })).toBeUndefined();
  });

  describe('flags', () => {
    const now = Date.parse('2026-12-29T12:30:00Z');
    const store = { id: 'x', name: 'Shop', size: 'medium', storage_packs: 0, history: true, date_created: new Date('2026-01-01'), last_bytes: null, first_checked_at: new Date('2026-12-01'), alerted_flags: null };

    it('gives none to a healthy store', () => {
      expect(storageFlags(store, reading({ selfMeasuredAt: '2026-12-29T03:00:00Z', doltBytes: GB }), now)).toEqual([]);
    });

    it("flags the store's own daily check failing, or not working in two days", () => {
      // The shop's real failure: the reading kept, the error recorded.
      expect(storageFlags(store, reading({ selfMeasuredAt: '2026-12-29T03:00:00Z', selfMeasureError: "Packet buffer wasn't big enough" }), now)).toEqual(['self_check_failed']);
      expect(storageFlags(store, reading({ selfMeasuredAt: '2026-12-27T03:00:00Z' }), now)).toEqual(['self_check_stale']);
      expect(storageFlags(store, reading({ selfMeasuredAt: null }), now)).toEqual(['self_check_stale']);
      // A store made yesterday hasn't had its first daily check yet.
      expect(storageFlags({ ...store, date_created: new Date('2026-12-28T20:00:00Z') }, reading({ selfMeasuredAt: null }), now)).toEqual([]);
      // Nor has an older store the check first saw yesterday, or is seeing now: it writes the record at its next daily check.
      expect(storageFlags({ ...store, first_checked_at: new Date('2026-12-28T12:30:00Z') }, reading({ selfMeasuredAt: null }), now)).toEqual([]);
      expect(storageFlags({ ...store, first_checked_at: null }, reading({ selfMeasuredAt: null }), now)).toEqual([]);
    });

    it('flags a store at 90% of its storage, storage packs counted', () => {
      // Medium: 20 GB.
      expect(storageFlags(store, reading({ bytes: 18 * GB }), now)).toEqual(['near_limit']);
      expect(storageFlags(store, reading({ bytes: 17.9 * GB }), now)).toEqual([]);
      expect(storageFlags({ ...store, storage_packs: 1 }, reading({ bytes: 18 * GB }), now)).toEqual([]);
    });

    it('flags a jump to three times the last reading, by 1 GB or more', () => {
      expect(storageFlags({ ...store, last_bytes: String(GB) }, reading({ bytes: 3 * GB }), now)).toEqual(['jumped']);
      // Three times, but only a few MB: not worth a look.
      expect(storageFlags({ ...store, last_bytes: '1000000' }, reading({ bytes: 3_000_000 }), now)).toEqual([]);
    });

    it("flags History's database taking more disk than the plan's whole storage", () => {
      expect(storageFlags(store, reading({ doltBytes: 21 * GB }), now)).toEqual(['dolt_disk']);
      expect(storageFlags(store, reading({ doltBytes: 19 * GB }), now)).toEqual([]);
    });
  });

  it('measures every live store, saves the readings and alerts once on new flags', async () => {
    const ok = await newTenant('Storage Fine');
    const dolt = await newTenant('Storage Dolt');
    await t.pool.query('UPDATE tenants SET history = true WHERE id = $1', [dolt.id]);
    t.provisioner.stores.get(ok.id)!.storage = reading();
    t.provisioner.stores.get(dolt.id)!.storage = reading({ selfMeasureError: "Packet buffer wasn't big enough", doltBytes: 2 * GB });
    const { sent, mail } = mailbox();

    const first = await runStorageCheck(t.pool, t.provisioner, { mail, to: ['admin@anypress.example'] }, quiet);
    expect(first.flagged).toEqual([{ tenantId: dolt.id, name: 'Storage Dolt', flags: ['self_check_failed'] }]);
    expect(await row(ok.id)).toMatchObject({ bytes: String(GB), flags: [], error: null });
    expect(await row(dolt.id)).toMatchObject({ dolt_bytes: String(2 * GB), self_measure_error: "Packet buffer wasn't big enough", flags: ['self_check_failed'] });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: 'admin@anypress.example', subject: 'Storage: Storage Dolt' });
    expect(sent[0]!.text).toContain("Packet buffer wasn't big enough");
    const notices = (await t.pool.query("SELECT title, tenant_id FROM notifications WHERE type = 'store_storage.flagged'")).rows;
    expect(notices).toEqual([{ title: "Storage Dolt: its own daily storage check failed", tenant_id: dolt.id }]);
    // The store's page shows the reading, History's disk use and the flag.
    const page = await storePage(dolt.id);
    expect(page.storage).toMatchObject({
      bytes: GB,
      doltBytes: 2 * GB,
      selfMeasureError: "Packet buffer wasn't big enough",
      flags: [{ flag: 'self_check_failed', text: 'its own daily storage check failed' }],
    });
    expect(await storageCheckStatus(t.pool, true)).toMatchObject({ ok: false, flagged: 1 });

    // The same flags the next day: no new email or notice.
    await runStorageCheck(t.pool, t.provisioner, { mail, to: ['admin@anypress.example'] }, quiet);
    expect(sent).toHaveLength(1);

    // Fixed: the flags clear and /health is ok again.
    t.provisioner.stores.get(dolt.id)!.storage = reading({ doltBytes: 2 * GB });
    await runStorageCheck(t.pool, t.provisioner, { mail, to: ['admin@anypress.example'] }, quiet);
    expect(await row(dolt.id)).toMatchObject({ flags: [], self_measure_error: null });
    const health = await checkHealth(t.pool, t.boss, false, false, undefined, true);
    expect(health.storage).toMatchObject({ ok: true, flagged: 0 });
    expect(publicHealth(health).storage).toEqual({ ok: true });
  });

  it('sends an alert again the next day when it could not be sent', async () => {
    const store = await newTenant('Storage Retry');
    t.provisioner.stores.get(store.id)!.storage = reading({ selfMeasureError: 'query interrupted' });
    const box = mailbox();
    const to = { mail: box.mail, to: ['admin@anypress.example'] };
    box.down = true;
    await runStorageCheck(t.pool, t.provisioner, to, quiet);
    expect(box.sent).toHaveLength(0);
    expect(await row(store.id)).toMatchObject({ flags: ['self_check_failed'], alerted_flags: [] });
    box.down = false;
    await runStorageCheck(t.pool, t.provisioner, to, quiet);
    expect(box.sent.map((m) => m.subject)).toEqual(['Storage: Storage Retry']);
    expect(await row(store.id)).toMatchObject({ alerted_flags: ['self_check_failed'] });
    // Delivered: the same flag the day after sends nothing.
    await runStorageCheck(t.pool, t.provisioner, to, quiet);
    expect(box.sent).toHaveLength(1);
    // Cleared, then back: a new alert.
    t.provisioner.stores.get(store.id)!.storage = reading();
    await runStorageCheck(t.pool, t.provisioner, to, quiet);
    expect(await row(store.id)).toMatchObject({ flags: [], alerted_flags: [] });
    t.provisioner.stores.get(store.id)!.storage = reading({ selfMeasureError: 'query interrupted' });
    await runStorageCheck(t.pool, t.provisioner, to, quiet);
    expect(box.sent).toHaveLength(2);
  });

  it('leaves paused stores out', async () => {
    const store = await newTenant('Storage Paused');
    t.provisioner.stores.get(store.id)!.storage = reading({ selfMeasuredAt: '2026-01-01T00:00:00Z' });
    await runStorageCheck(t.pool, t.provisioner, {}, quiet);
    expect((await row(store.id)).flags).toEqual(['self_check_stale']);
    // Paused, its WordPress cron doesn't run: no new reading, and its saved flags don't make /health fail.
    await t.pool.query('UPDATE tenants SET is_suspended = true WHERE id = $1', [store.id]);
    await t.pool.query("UPDATE store_storage SET checked_at = now() - interval '1 hour' WHERE tenant_id = $1", [store.id]);
    const before = (await row(store.id)).checked_at;
    const outcome = await runStorageCheck(t.pool, t.provisioner, {}, quiet);
    expect(outcome.flagged.some((f) => f.tenantId === store.id)).toBe(false);
    expect((await row(store.id)).checked_at).toEqual(before);
    expect((await storageCheckStatus(t.pool, true)).flagged).toBe(0);
    await t.pool.query('UPDATE tenants SET is_suspended = false WHERE id = $1', [store.id]);
  });

  it('saves a good reading as it is, so History turned off clears its database size', async () => {
    const store = await newTenant('Storage History Off');
    t.provisioner.stores.get(store.id)!.storage = reading({ doltBytes: 2 * GB });
    await runStorageCheck(t.pool, t.provisioner, {}, quiet);
    t.provisioner.stores.get(store.id)!.storage = reading({ doltBytes: null, selfMeasuredAt: null });
    await runStorageCheck(t.pool, t.provisioner, {}, quiet);
    expect(await row(store.id)).toMatchObject({ dolt_bytes: null, self_measured_at: null });
  });

  it('reports storage not ok on /health when its status cannot be read', async () => {
    const pool = new Proxy(t.pool, {
      get: (target, key) =>
        key === 'query'
          ? (sql: unknown, ...rest: unknown[]) => (String(sql).includes('store_storage') ? Promise.reject(new Error('down')) : (target.query as any)(sql, ...rest))
          : Reflect.get(target, key),
    });
    const health = await checkHealth(pool, t.boss, false, false, undefined, true);
    expect(health.storage.ok).toBe(false);
    expect(health.ok).toBe(true);
    expect((await checkHealth(pool, t.boss, false, false, undefined, false)).storage.ok).toBe(true);
  });

  it('shows no reading on a store the check has not measured yet', async () => {
    const store = await newTenant('Storage New');
    expect((await storePage(store.id)).storage).toBeNull();
  });

  it('flags a store whose measurement fails and keeps its last reading', async () => {
    const store = await newTenant('Storage Broken');
    t.provisioner.stores.get(store.id)!.storage = reading({ bytes: 5 * GB });
    await runStorageCheck(t.pool, t.provisioner, {}, quiet);
    // Every store's measurement fails this run.
    t.provisioner.failNext('measureStorage', 100);
    const outcome = await runStorageCheck(t.pool, t.provisioner, {}, quiet);
    expect(outcome.flagged.find((f) => f.tenantId === store.id)?.flags).toEqual(['measure_failed']);
    expect(await row(store.id)).toMatchObject({ bytes: String(5 * GB), flags: ['measure_failed'] });
    expect((await row(store.id)).error).toBeTruthy();
    t.provisioner.failNext('measureStorage', 0);
  });

  it('reports itself stale on /health when it has not run in two days', async () => {
    const store = await newTenant('Storage Stale');
    t.provisioner.stores.get(store.id)!.storage = reading();
    await runStorageCheck(t.pool, t.provisioner, {}, quiet);
    expect((await storageCheckStatus(t.pool, true)).ok).toBe(true);
    await t.pool.query("UPDATE store_storage SET checked_at = now() - interval '3 days'");
    expect((await storageCheckStatus(t.pool, true)).ok).toBe(false);
    expect((await storageCheckStatus(t.pool, false)).ok).toBe(true);
  });
});
