import type { PgBoss } from 'pg-boss';
import { sendStorageFlags, type AuthMail } from './authmail.ts';
import type { Pool } from './db.ts';
import { recordNotification } from './notifications.ts';
import { isSize, SIZES, STORAGE_PACK_GB, DEFAULT_SIZE } from './plans.ts';
import type { Provisioner, StorageReading } from './provisioner/provisioner.ts';
import { Status } from './status.ts';

/**
 * The daily storage check (docs/store-storage.md): every live store is measured (Provisioner.measureStorage) and the
 * reading kept in store_storage. A store gets flags when something needs a look:
 * - measure_failed: the measurement itself failed.
 * - self_check_failed / self_check_stale: the store's own daily measurement (the plan mu-plugin, which decides
 *   whether uploads are refused) failed, or hasn't worked in two days. Its storage number then goes stale.
 * - near_limit: the store uses 90% of its storage or more; past 100% it refuses uploads.
 * - jumped: the store grew to three times its last reading, by 1 GB or more.
 * - dolt_disk: a store with History (Dolt) whose database takes more disk than its whole plan's storage: History's
 *   save points grow without limit on the server's disk.
 * When a store's flags change (new ones), the platform admins get a bell notice and an email (JOB_ALERT_EMAILS);
 * the same flags the next day send nothing. /health shows storage.ok false while any store has flags.
 */
export interface StorageCheckConfig {
  /** pg-boss cron (UTC). */
  schedule: string;
}

export interface StorageCheckAlerts {
  mail?: AuthMail;
  to?: string[];
}

const STORAGE_CHECK_QUEUE = 'storage-check';
export type StorageFlag = 'measure_failed' | 'self_check_failed' | 'self_check_stale' | 'near_limit' | 'jumped' | 'dolt_disk';

const FLAG_TEXT: Record<StorageFlag, string> = {
  measure_failed: 'its storage could not be measured',
  self_check_failed: 'its own daily storage check failed',
  self_check_stale: "its own daily storage check hasn't worked in two days",
  near_limit: 'it uses 90% or more of its storage',
  jumped: 'its storage grew to three times its last reading',
  dolt_disk: "History's database takes more disk than the plan's whole storage",
};

const GB = 1024 ** 3;
const STALE_HOURS = 48;
const NEAR_LIMIT = 0.9;
const JUMP_TIMES = 3;
const JUMP_MIN_BYTES = GB;
/** Stores measured at once: each measurement is one or two short tasks on the store's own containers. */
const AT_ONCE = 3;

/** On unless STORAGE_CHECK=off. Daily at 12:30 UTC, after the nightly backups (09:00) and store moves (11:00). */
export function loadStorageCheckConfig(env: NodeJS.ProcessEnv): StorageCheckConfig | undefined {
  if (env.STORAGE_CHECK === 'off') return undefined;
  return { schedule: env.STORAGE_CHECK_SCHEDULE ?? '30 12 * * *' };
}

interface Store {
  id: string;
  name: string;
  size: string;
  storage_packs: number;
  history: boolean;
  date_created: Date;
  last_bytes: string | null;
  /** When the check first saw the store; null before its first reading. */
  first_checked_at: Date | null;
  /** The flags an alert was delivered for. */
  alerted_flags: StorageFlag[] | null;
}

/** The flags a reading earns; `now` for tests. */
export function storageFlags(store: Store, reading: StorageReading, now = Date.now()): StorageFlag[] {
  const flags: StorageFlag[] = [];
  const limit = ((SIZES[isSize(store.size) ? store.size : DEFAULT_SIZE].storageGb) + store.storage_packs * STORAGE_PACK_GB) * GB;
  if (reading.selfMeasureError) flags.push('self_check_failed');
  // A store that never recorded a measurement gets two days from when it was made or the check first saw it,
  // whichever is later: stores made before the record existed only write it at their next daily measurement.
  const since = reading.selfMeasuredAt
    ? Date.parse(reading.selfMeasuredAt)
    : Math.max(store.date_created.getTime(), store.first_checked_at?.getTime() ?? now);
  if (now - since > STALE_HOURS * 3600_000) flags.push('self_check_stale');
  if (reading.bytes >= limit * NEAR_LIMIT) flags.push('near_limit');
  const last = store.last_bytes === null ? 0 : Number(store.last_bytes);
  if (last > 0 && reading.bytes >= last * JUMP_TIMES && reading.bytes - last >= JUMP_MIN_BYTES) flags.push('jumped');
  if (reading.doltBytes !== null && reading.doltBytes > limit) flags.push('dolt_disk');
  return flags;
}

export interface StorageCheckOutcome {
  measured: number;
  flagged: { tenantId: string; name: string; flags: StorageFlag[] }[];
}

/** Measures every live store once, saves each reading and alerts on stores whose flags gained a new one. */
export async function runStorageCheck(pool: Pool, provisioner: Provisioner, alerts: StorageCheckAlerts = {}, log: Pick<Console, 'error'> = console): Promise<StorageCheckOutcome> {
  const { rows: stores } = await pool.query<Store>(
    `SELECT t.id, COALESCE(t.name, t.id::text) AS name, t.size, t.storage_packs, t.history, t.date_created, s.bytes AS last_bytes,
            s.first_checked_at, s.alerted_flags
       FROM tenants t LEFT JOIN store_storage s ON s.tenant_id = t.id
      WHERE t.status = $1 AND NOT t.is_suspended ORDER BY t.date_created, t.id`,
    [Status.Done],
  );
  const outcome: StorageCheckOutcome = { measured: 0, flagged: [] };
  let next = 0;
  const worker = async () => {
    while (next < stores.length) {
      const store = stores[next++]!;
      const { reading, error } = await measure(provisioner, store);
      if (reading) outcome.measured++;
      const flags = reading ? storageFlags(store, reading) : ['measure_failed' as const];
      await saveReading(pool, store.id, reading, error, flags);
      // Flags an alert reached stay delivered while they last; a cleared flag alerts again when it comes back.
      const delivered = (store.alerted_flags ?? []).filter((f) => flags.includes(f));
      if (flags.length) outcome.flagged.push({ tenantId: store.id, name: store.name, flags });
      const added = flags.filter((f) => !delivered.includes(f));
      const sent = added.length ? await alert(pool, alerts, store, flags, alertDetails(reading, error), log) : true;
      await saveAlerted(pool, store.id, sent ? flags : delivered);
    }
  };
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, stores.length) }, worker));
  return outcome;
}

async function measure(provisioner: Provisioner, store: Store): Promise<{ reading?: StorageReading; error: string | null }> {
  try {
    return { reading: await provisioner.measureStorage({ storeId: store.id, history: store.history }), error: null };
  } catch (err) {
    return { error: (err instanceof Error ? err.message : String(err)).slice(0, 2000) };
  }
}

/** A good measurement is saved as it is, nulls included; a failed one keeps the last reading. */
async function saveReading(pool: Pool, tenantId: string, reading: StorageReading | undefined, error: string | null, flags: StorageFlag[]) {
  await pool.query(
    `INSERT INTO store_storage (tenant_id, bytes, dolt_bytes, self_measured_at, self_measure_error, error, flags, checked_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now())
     ON CONFLICT (tenant_id) DO UPDATE SET
       bytes = CASE WHEN EXCLUDED.error IS NULL THEN EXCLUDED.bytes ELSE store_storage.bytes END,
       dolt_bytes = CASE WHEN EXCLUDED.error IS NULL THEN EXCLUDED.dolt_bytes ELSE store_storage.dolt_bytes END,
       self_measured_at = CASE WHEN EXCLUDED.error IS NULL THEN EXCLUDED.self_measured_at ELSE store_storage.self_measured_at END,
       self_measure_error = EXCLUDED.self_measure_error, error = EXCLUDED.error, flags = EXCLUDED.flags, checked_at = now()`,
    [tenantId, reading?.bytes ?? null, reading?.doltBytes ?? null, reading?.selfMeasuredAt ?? null, reading?.selfMeasureError ?? null, error, flags],
  );
}

async function saveAlerted(pool: Pool, tenantId: string, flags: StorageFlag[]) {
  await pool.query('UPDATE store_storage SET alerted_flags = $2 WHERE tenant_id = $1', [tenantId, flags]);
}

function alertDetails(reading: StorageReading | undefined, error: string | null): string[] {
  const details: string[] = [];
  if (reading) details.push(`Storage: ${(reading.bytes / GB).toFixed(2)} GB`);
  if (reading?.doltBytes != null) details.push(`History's database on disk: ${(reading.doltBytes / GB).toFixed(2)} GB`);
  if (reading?.selfMeasureError) details.push(`The store's own check said: ${reading.selfMeasureError}`);
  if (error) details.push(`The measurement said: ${error}`);
  return details;
}

/** True when the bell notice and every email went out; otherwise the next day's check tries again. */
async function alert(pool: Pool, alerts: StorageCheckAlerts, store: Store, flags: StorageFlag[], details: string[], log: Pick<Console, 'error'>): Promise<boolean> {
  const reasons = flags.map((f) => FLAG_TEXT[f]);
  let ok = await recordNotification(pool, { productId: null, type: 'store_storage.flagged', title: `${store.name}: ${reasons.join('; ')}`, tenantId: store.id }).then(
    () => true,
    (err: Error) => (log.error(`storage check: notice for ${store.id} not saved: ${err.message}`), false),
  );
  const mail = alerts.mail;
  if (!mail) return ok;
  for (const address of alerts.to ?? []) {
    await sendStorageFlags(mail, address, { store: store.name, reasons, details }).catch((err: Error) => {
      ok = false;
      log.error(`storage check: alert for ${store.id} to ${address} not sent: ${err.message}`);
    });
  }
  return ok;
}

export interface StorageCheckStatus {
  /** False while any store has flags, or the check is on and hasn't run in two days while there are live stores. */
  ok: boolean;
  flagged: number;
  lastCheckedAt: string | null;
}

/** For /health. */
export async function storageCheckStatus(pool: Pool, enabled: boolean): Promise<StorageCheckStatus> {
  const { rows } = await pool.query<{ flagged: number; last: Date | null; live: boolean }>(
    `SELECT (SELECT count(*)::int FROM store_storage s JOIN tenants t ON t.id = s.tenant_id
              WHERE t.status = $1 AND NOT t.is_suspended AND cardinality(s.flags) > 0) AS flagged,
            (SELECT max(checked_at) FROM store_storage) AS last,
            EXISTS (SELECT 1 FROM tenants WHERE status = $1 AND NOT is_suspended) AS live`,
    [Status.Done],
  );
  const row = rows[0]!;
  const lastCheckedAt = row.last?.toISOString() ?? null;
  const stale = enabled && row.live && (!row.last || Date.now() - row.last.getTime() > STALE_HOURS * 3600_000);
  return { ok: row.flagged === 0 && !stale, flagged: row.flagged, lastCheckedAt };
}

/** Schedules the daily check and works its queue; unschedules it when STORAGE_CHECK=off. */
export async function startStorageChecks(
  boss: PgBoss,
  pool: Pool,
  provisioner: Provisioner,
  config: StorageCheckConfig | undefined,
  alerts: StorageCheckAlerts = {},
  { pollingIntervalSeconds = 60, log = console }: { pollingIntervalSeconds?: number; log?: Pick<Console, 'log' | 'error'> } = {},
): Promise<void> {
  if (!config) {
    if (await boss.getQueue(STORAGE_CHECK_QUEUE)) await boss.unschedule(STORAGE_CHECK_QUEUE);
    return;
  }
  if (!(await boss.getQueue(STORAGE_CHECK_QUEUE))) await boss.createQueue(STORAGE_CHECK_QUEUE, { retryLimit: 0, expireInSeconds: 3 * 3600, deleteAfterSeconds: 7 * 24 * 3600 });
  await boss.schedule(STORAGE_CHECK_QUEUE, config.schedule);
  await boss.work(STORAGE_CHECK_QUEUE, { pollingIntervalSeconds }, async () => {
    const outcome = await runStorageCheck(pool, provisioner, alerts, log);
    log.log(`storage check: measured ${outcome.measured} store(s), ${outcome.flagged.length} flagged`);
  });
}

/** A store's last reading, for its page (GET /admin/tenants/{id}); null until the check has measured it. */
export interface StoreStorage {
  /** Null when the check never managed to measure the store. */
  bytes: number | null;
  doltBytes: number | null;
  selfMeasuredAt: string | null;
  selfMeasureError: string | null;
  error: string | null;
  flags: { flag: StorageFlag; text: string }[];
  checkedAt: string;
}

export async function storageOf(pool: Pool, tenantId: string): Promise<StoreStorage | null> {
  const { rows } = await pool.query('SELECT * FROM store_storage WHERE tenant_id = $1', [tenantId]);
  const r = rows[0];
  if (!r) return null;
  return {
    bytes: r.bytes === null ? null : Number(r.bytes),
    doltBytes: r.dolt_bytes === null ? null : Number(r.dolt_bytes),
    selfMeasuredAt: r.self_measured_at ? new Date(r.self_measured_at).toISOString() : null,
    selfMeasureError: r.self_measure_error ?? null,
    error: r.error ?? null,
    flags: (r.flags as StorageFlag[]).map((flag) => ({ flag, text: FLAG_TEXT[flag] })),
    checkedAt: new Date(r.checked_at).toISOString(),
  };
}
