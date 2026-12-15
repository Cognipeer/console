/**
 * Retention jobs on the queue provider (BullMQ with Redis, in-process without).
 *
 *   tick    every RETENTION_INTERVAL_SECONDS, once per cluster: one `sweep` per tenant
 *   sweep   one tenant under its policy, for at most RETENTION_BUDGET_SECONDS;
 *           an unfinished sweep queues its own continuation
 *   purge   "Clean now" from the retention page: same engine, no dry run,
 *           its progress and cancel flag kept in the cache; never the audit
 *           class (only the platform operator purges audit by hand:
 *           runOperatorPurge, `npm run retention:purge`)
 *
 * Every real deletion of audit rows (sweep, purge, operator purge) writes a
 * destruction record of its own, `retention.audit.deleted`.
 *
 * Nothing here needs the database for coordination: the per-tenant lock, the
 * purge status and the redaction watermarks live in the cache. What must
 * outlive Redis (the policy, the destruction records) is in the tenant
 * database. With `RETENTION_DRY_RUN` (the default until an operator turns it
 * off) a sweep only counts, except for the classes in `RETENTION_ENFORCE_CLASSES`
 * and a pilot tenant's classes in `RETENTION_ENFORCE_TENANTS`; a purge always acts.
 */

import { randomUUID } from 'node:crypto';
import { getCache, type CacheProvider } from '@/lib/core/cache';
import { getConfig } from '@/lib/core/config';
import { createLogger } from '@/lib/core/logger';
import { getQueue } from '@/lib/core/queue';
import type { JobContext, QueuePayload } from '@/lib/core/queue';
import { getDatabase, runWithTenantScope, type DatabaseProvider } from '@/lib/database';
import { compactTracingDailySafely } from '@/lib/services/tracing/tracingDailyRollup';
import { RETENTION_CLASS_IDS, isRetentionClassId, type RetentionClassId } from './classes';
import {
  classActs,
  countWork,
  planWorkForTenant,
  recordTargets,
  runWork,
  totalsByClass,
  type ClassTotals,
  type PurgeOrigin,
  type RetentionItemResult,
  type RetentionMode,
  type FileCursorStore,
  type RetentionRunResult,
  type WatermarkStore,
} from './engine';
import { createRetentionFileRemover, writeFileDestructionRecord } from './files';
import { activeHolds, holdRef, type HoldRef } from './holds';
import { tenantPlanCaps } from './planCaps';
import { loadPolicy } from './policy';

const log = createLogger('retention');

export const RETENTION_QUEUE = 'retention';
const HOUR_MS = 3_600_000;
const hourOf = (ms: number) => Math.floor(ms / HOUR_MS);
const DAY_SECONDS = 86_400;
const CONTINUE_DELAY_MS = 60_000;
const LOCK_RETRY_DELAY_MS = 30_000;
const PURGE_STATUS_TTL_SECONDS = 7 * DAY_SECONDS;
const LAST_SWEEP_TTL_SECONDS = 30 * DAY_SECONDS;
const WATERMARK_TTL_SECONDS = 30 * DAY_SECONDS;
/** Longer than any watermark. When it expires, a new generation starts and every item scans its range once more. */
const WATERMARK_GENERATION_TTL_SECONDS = 400 * DAY_SECONDS;
/** A dry-run sweep leaves a record at most this often (it counts the same rows every hour). */
const DRY_RUN_RECORD_EVERY_SECONDS = DAY_SECONDS;
const BOOT_TICK_DELAY_MS = 2 * 60_000;

export interface TenantRef {
  tenantDbName: string;
  tenantId: string;
  tenantSlug: string;
}

export interface PurgeRequest {
  mode: RetentionMode;
  classes?: RetentionClassId[];
  projectId?: string;
  /** Who asked: a tenant purge (the default, also for a status stored before this field) never touches audit. */
  origin?: PurgeOrigin;
}

export type PurgeState = 'queued' | 'running' | 'waiting' | 'done' | 'cancelled' | 'failed';

export interface PurgeStatus {
  id: string;
  state: PurgeState;
  request: PurgeRequest;
  requestedBy: string | null;
  requestedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  /** Last write; an active purge not written for a while was lost with its process. */
  updatedAt: string;
  /** Rows the preview counted when the purge was started. */
  estimate: number | null;
  deleted: number;
  redacted: number;
  byClass: Partial<Record<RetentionClassId, { deleted: number; redacted: number }>>;
  /** Per item (target, phase, project scope), summed over the slices: what it touched and its cut-off. */
  items: RetentionItemResult[];
  errors: number;
  error: string | null;
  /** Legal holds in force during any slice: their rows were left alone. */
  holds?: HoldRef[];
}

export interface SweepSummary {
  at: string;
  /** Nothing acted: every class only counted. */
  dryRun: boolean;
  /** The classes this tenant's sweeps enforce (`all` outside a dry run). */
  enforced: RetentionClassId[] | 'all';
  done: boolean;
  deleted: number;
  redacted: number;
  /** Rows the classes not enforced would delete or redact now: the backlog enforcement would clear. */
  wouldDelete: number;
  wouldRedact: number;
  byClass: Partial<Record<RetentionClassId, ClassTotals>>;
  errors: number;
  /** Legal holds in force: their rows were left alone. */
  holds?: HoldRef[];
  /** How long the slice ran (absent in summaries written before it was recorded). */
  durationMs?: number;
}

const ACTIVE_STATES: ReadonlySet<PurgeState> = new Set(['queued', 'running', 'waiting']);

// ── cache-backed state ────────────────────────────────────────────────────
// `CACHE_PROVIDER=none` keeps nothing, so a single-node install without a
// cache keeps the state in this process (the in-process queue runs the purge
// here too).

const local = new Map<string, unknown>();

type StateStore = Pick<CacheProvider, 'get' | 'set' | 'del'>;

async function store(): Promise<StateStore> {
  const cache = await getCache();
  if (cache.name !== 'none') return cache;
  return {
    get: async <T>(key: string) => local.get(key) as T | undefined,
    set: async (key: string, value: unknown) => { local.set(key, value); },
    del: async (key: string) => { local.delete(key); },
  };
}

async function stateGet<T>(key: string): Promise<T | undefined> {
  return (await store()).get<T>(key);
}

async function stateSet<T>(key: string, value: T, ttlSeconds: number): Promise<void> {
  await (await store()).set(key, value, ttlSeconds);
}

async function stateDel(key: string): Promise<void> {
  await (await store()).del(key);
}

const lockKey = (db: string) => `retention:lock:${db}`;
const purgeKey = (db: string) => `retention:purge:${db}`;
const cancelKey = (db: string) => `retention:purge-cancel:${db}`;
const lastSweepKey = (db: string) => `retention:last-sweep:${db}`;
const dryRecordKey = (db: string) => `retention:dry-record:${db}`;

// Watermarks live under a per-tenant generation. A reset starts a new generation, which forgets every watermark at
// once, whatever scope it was written for (a project exception since removed, say), and a sweep that is still
// running writes into the generation it started with, which nobody reads any more.
const watermarkGenerationKey = (db: string) => `retention:wm-gen:${db}`;
const watermarkKey = (db: string, generation: string, key: string) => `retention:wm:${db}:${generation}:${key}`;

const newGeneration = () => randomUUID().slice(0, 8);

/** The tenant's watermark generation. A missing one (never set, or lost with the cache) starts a new one. */
async function watermarkGeneration(tenantDbName: string): Promise<string> {
  const current = await stateGet<string>(watermarkGenerationKey(tenantDbName));
  if (typeof current === 'string' && current) return current;
  const next = newGeneration();
  await stateSet(watermarkGenerationKey(tenantDbName), next, WATERMARK_GENERATION_TTL_SECONDS);
  return next;
}

function watermarks(tenantDbName: string, generation: string): WatermarkStore {
  return {
    get: (key) => stateGet<unknown>(watermarkKey(tenantDbName, generation, key)),
    set: (key, mark) => stateSet(watermarkKey(tenantDbName, generation, key), mark, WATERMARK_TTL_SECONDS),
  };
}

/** Where each item's walk over its rows that point at a file is, under `prefix` (engine.ts `fileCursors`). */
function fileCursors(prefix: string, ttlSeconds: number): FileCursorStore {
  return {
    get: (key) => stateGet<unknown>(`${prefix}${key}`),
    set: (key, walk) => stateSet(`${prefix}${key}`, walk, ttlSeconds),
  };
}

/** A sweep's cursors: in the watermark generation, so a reset starts every walk at the first row again. */
const sweepFileCursors = (tenantDbName: string, generation: string) =>
  fileCursors(watermarkKey(tenantDbName, generation, 'files-cursor:'), WATERMARK_TTL_SECONDS);

/** A purge's own cursors: its slices go on where the one before stopped. */
const purgeFileCursors = (tenantDbName: string, purgeId: string) =>
  fileCursors(`retention:purge-files-cursor:${tenantDbName}:${purgeId}:`, PURGE_STATUS_TTL_SECONDS);

/** An operator purge's own cursors, by the time it started (runOperatorPurge). */
const operatorPurgeFileCursors = (tenantDbName: string, startedAt: string) =>
  fileCursors(`retention:operator-purge-files-cursor:${tenantDbName}:${startedAt}:`, PURGE_STATUS_TTL_SECONDS);

/**
 * Forgets a tenant's redaction watermarks, so the next sweep looks at every row older than each redaction cut-off
 * again. Run it after rows arrived with old timestamps (a restore, a copy from another database): otherwise they
 * keep their content until their delete phase. It starts a new generation: a sweep already running when it is
 * called keeps writing into the old one, so it cannot bring a forgotten watermark back.
 */
export async function resetWatermarks(tenantDbName: string): Promise<void> {
  await stateSet(watermarkGenerationKey(tenantDbName), newGeneration(), WATERMARK_GENERATION_TTL_SECONDS);
}

/**
 * The classes a tenant's scheduled sweeps enforce: every class outside a dry run; otherwise
 * `RETENTION_ENFORCE_CLASSES` plus the tenant's own pilot classes (`RETENTION_ENFORCE_TENANTS`, by slug or database).
 */
export function enforcedClasses(tenant: Pick<TenantRef, 'tenantDbName' | 'tenantSlug'>): RetentionClassId[] | 'all' {
  const cfg = getConfig().retention;
  if (!cfg.dryRun) return 'all';
  // Own entries only: a tenant called `constructor` must not read Object.prototype.
  const own = (name: string) => (Object.hasOwn(cfg.enforceTenants, name) ? cfg.enforceTenants[name] : []);
  const pilot = [...own(tenant.tenantSlug), ...own(tenant.tenantDbName)];
  const enforced = new Set([...cfg.enforceClasses, ...pilot]);
  return RETENTION_CLASS_IDS.filter((id) => enforced.has(id));
}

async function withTenantLock<T>(tenantDbName: string, fn: () => Promise<T>): Promise<{ ran: true; value: T } | { ran: false }> {
  const cfg = getConfig().retention;
  const cache = await getCache();
  const key = lockKey(tenantDbName);
  const token = await cache.acquireLock(key, cfg.budgetSeconds + 300);
  if (!token) return { ran: false };
  try {
    return { ran: true, value: await fn() };
  } finally {
    await cache.releaseLock(key, token).catch(() => undefined);
  }
}

// ── records ───────────────────────────────────────────────────────────────

async function writeRecord(
  db: DatabaseProvider,
  tenant: TenantRef,
  event: 'retention.sweep' | 'retention.purge',
  result: Pick<RetentionRunResult, 'dryRun' | 'deleted' | 'redacted' | 'errors'> & {
    byClass: SweepSummary['byClass'];
    items: RetentionItemResult[];
  },
  extra: { actorEmail?: string | null; metadata?: Record<string, unknown>; outcome?: 'success' | 'failure' },
): Promise<void> {
  await db.createAuditLog({
    tenantId: tenant.tenantId,
    actorType: extra.actorEmail ? 'user' : 'system',
    ...(extra.actorEmail ? { actorEmail: extra.actorEmail } : {}),
    service: 'retention',
    action: 'admin',
    event,
    outcome: extra.outcome ?? (result.errors > 0 ? 'failure' : 'success'),
    resourceType: 'retention',
    metadata: {
      dryRun: result.dryRun,
      deleted: result.deleted,
      redacted: result.redacted,
      errors: result.errors,
      byClass: result.byClass,
      // Proof of what went: each target and project scope with its cut-off.
      targets: recordTargets(result.items),
      ...extra.metadata,
    },
  });
}

/** One line of an audit deletion record: what went from one audit collection, and up to when. */
export interface AuditDeletionLine {
  target: string;
  collection: string;
  days: number;
  /** Rows created before this went. */
  before: string;
  deleted: number;
}

/** The audit rows a run really deleted (none in a dry run), one line per collection and scope. */
export function auditDeletionLines(items: RetentionItemResult[], now: Date, dryRun: boolean): AuditDeletionLine[] {
  if (dryRun) return [];
  return items
    // An item that only counted (its class is not enforced yet) deleted nothing.
    .filter((item) => item.class === 'audit' && item.action === 'delete' && item.affected > 0 && !item.dryRun)
    .map((item) => ({
      target: item.targetId,
      collection: item.collection,
      days: item.days,
      before: item.before ?? new Date(now.getTime() - item.days * DAY_SECONDS * 1000).toISOString(),
      deleted: item.affected,
    }));
}

/**
 * The record of a deletion of the audit trail itself (`retention.audit.deleted`), next to the run's own record: an
 * auditor finds every removal of audit rows under one event, with what went and up to when. It is a destruction
 * record (service `retention`), so it is kept RETENTION_RECORDS_DAYS, longer than the audit floor. Never throws:
 * the rows are gone by then, and a lost record is logged as an error.
 */
async function writeAuditDeletionRecord(
  db: DatabaseProvider,
  tenant: TenantRef,
  lines: AuditDeletionLine[],
  by: { mechanism: 'sweep' | 'purge'; origin?: PurgeOrigin; purgeId?: string; actorEmail?: string | null; operator?: string; reason?: string },
): Promise<void> {
  if (lines.length === 0) return;
  try {
    await db.createAuditLog({
      tenantId: tenant.tenantId,
      actorType: by.actorEmail ? 'user' : 'system',
      ...(by.actorEmail ? { actorEmail: by.actorEmail } : {}),
      service: 'retention',
      action: 'admin',
      event: 'retention.audit.deleted',
      outcome: 'success',
      resourceType: 'retention',
      metadata: {
        mechanism: by.mechanism,
        ...(by.origin ? { origin: by.origin } : {}),
        ...(by.purgeId ? { purgeId: by.purgeId } : {}),
        ...(by.operator ? { operator: by.operator } : {}),
        ...(by.reason ? { reason: by.reason } : {}),
        deleted: lines.reduce((sum, line) => sum + line.deleted, 0),
        lines,
      },
    });
  } catch (err) {
    log.error('Audit deletion record could not be written', {
      tenant: tenant.tenantSlug,
      deleted: lines.reduce((sum, line) => sum + line.deleted, 0),
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// ── sweep ─────────────────────────────────────────────────────────────────

/**
 * One budget slice of a tenant's scheduled sweep. Returns false when it must continue. `sweep`: the hour the sweep
 * was queued in, which its continuations keep (engine.ts `RunOptions.sweep`).
 */
export async function sweepTenant(tenant: TenantRef, now = new Date(), sweep = hourOf(now.getTime())): Promise<boolean> {
  const cfg = getConfig().retention;
  const outcome = await withTenantLock(tenant.tenantDbName, () =>
    runWithTenantScope(tenant.tenantDbName, async (db) => {
      const enforced = enforcedClasses(tenant);
      const enforce = enforced === 'all' ? undefined : new Set(enforced);
      // Rollups first: their coverage bounds the deletes planned next (half the budget at most).
      await compactTracingDailySafely(db, {
        tenantId: tenant.tenantId,
        tenantSlug: tenant.tenantSlug,
        now,
        deadline: Date.now() + (cfg.budgetSeconds * 1000) / 2,
      });
      const policy = await loadPolicy(db, now);
      const holds = await activeHolds(db);
      // The plan caps in force: a lower cap applies once its grace is over (./caps.ts).
      const caps = await tenantPlanCaps(db, tenant.tenantId, { now });
      const items = await planWorkForTenant(db, policy, {
        mode: { kind: 'policy' }, holds, now, planCaps: caps.inForce, acts: classActs(cfg.dryRun, enforce),
      });
      // Read once: a reset during this slice must not see this slice's watermarks.
      const generation = await watermarkGeneration(tenant.tenantDbName);
      const started = Date.now();
      const result = await runWork(db, items, {
        dryRun: cfg.dryRun,
        enforce,
        batchSize: cfg.batchSize,
        deadline: started + cfg.budgetSeconds * 1000,
        watermarks: watermarks(tenant.tenantDbName, generation),
        fileCursors: sweepFileCursors(tenant.tenantDbName, generation),
        sweep,
        files: createRetentionFileRemover(db, tenant),
        tenant: { tenantDbName: tenant.tenantDbName, tenantId: tenant.tenantId },
      });
      const durationMs = Date.now() - started;
      // The receipt of deleted audit rows comes first: the rows are gone, and a failure of the summary or the run's
      // own record below must not keep it from being written.
      await writeAuditDeletionRecord(db, tenant, auditDeletionLines(result.items, now, result.dryRun), { mechanism: 'sweep' });
      await writeFileDestructionRecord(db, tenant.tenantId, items, result);
      const summary: SweepSummary = {
        at: now.toISOString(),
        dryRun: result.dryRun,
        enforced,
        done: result.done,
        deleted: result.deleted,
        redacted: result.redacted,
        wouldDelete: result.wouldDelete,
        wouldRedact: result.wouldRedact,
        byClass: totalsByClass(result.items),
        errors: result.errors,
        ...(holds.length > 0 ? { holds: holds.map(holdRef) } : {}),
        durationMs,
      };
      await stateSet(lastSweepKey(tenant.tenantDbName), summary, LAST_SWEEP_TTL_SECONDS);

      // A sweep that only counted (it finds the same rows every hour) leaves a record at most once a day.
      const acted = result.deleted + result.redacted > 0;
      let record = acted || result.errors > 0 || result.wouldDelete + result.wouldRedact > 0;
      if (record && !acted && (result.dryRun || result.errors === 0)) {
        record = !(await stateGet<string>(dryRecordKey(tenant.tenantDbName)));
        if (record) await stateSet(dryRecordKey(tenant.tenantDbName), summary.at, DRY_RUN_RECORD_EVERY_SECONDS);
      }
      if (record) {
        await writeRecord(db, tenant, 'retention.sweep', { ...result, byClass: summary.byClass }, {
          metadata: {
            done: result.done,
            policyVersion: policy.version,
            enforced,
            wouldDelete: result.wouldDelete,
            wouldRedact: result.wouldRedact,
            ...(summary.holds ? { holds: summary.holds } : {}),
            durationMs,
          },
        });
      }
      return result.done;
    }),
  );
  // Locked by a purge or another node's sweep: the next tick tries again.
  return outcome.ran ? outcome.value : true;
}

// ── purge ─────────────────────────────────────────────────────────────────

export class RetentionPurgeConflictError extends Error {
  constructor() {
    super('A purge is already running for this workspace');
    this.name = 'RetentionPurgeConflictError';
  }
}

/** An active purge that has not written its status for this long died with its process (memory queue, crash). */
function staleAfterMs(): number {
  return (getConfig().retention.budgetSeconds + 600) * 1000;
}

export async function getPurgeStatus(tenantDbName: string): Promise<PurgeStatus | null> {
  const status = await stateGet<PurgeStatus>(purgeKey(tenantDbName));
  if (!status) return null;
  if (ACTIVE_STATES.has(status.state) && Date.now() - Date.parse(status.updatedAt) > staleAfterMs()) {
    return { ...status, state: 'failed', error: 'Interrupted (the process running it stopped)' };
  }
  return status;
}

export async function getLastSweep(tenantDbName: string): Promise<SweepSummary | null> {
  const stored = await stateGet<Record<string, unknown>>(lastSweepKey(tenantDbName));
  return stored ? normalizeSweepSummary(stored) : null;
}

/**
 * A summary cached by an earlier version has no `enforced` and no `would*` counts: in a dry run its `deleted` and
 * `redacted` were counts, not rows removed. Read as today's shape, so the page and the metrics do not show a known
 * backlog as nothing, or counts as rows removed.
 */
export function normalizeSweepSummary(stored: Record<string, unknown>): SweepSummary {
  const summary = stored as unknown as SweepSummary;
  if (stored.enforced !== undefined) return summary;
  const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
  const byClass = (stored.byClass && typeof stored.byClass === 'object' ? stored.byClass : {}) as Record<string, Partial<ClassTotals>>;
  if (!stored.dryRun) {
    return { ...summary, enforced: 'all', wouldDelete: 0, wouldRedact: 0, deleted: num(stored.deleted), redacted: num(stored.redacted) };
  }
  const counted: SweepSummary['byClass'] = {};
  for (const [id, totals] of Object.entries(byClass)) {
    if (!isRetentionClassId(id) || !totals) continue;
    counted[id] = { deleted: 0, redacted: 0, wouldDelete: num(totals.deleted), wouldRedact: num(totals.redacted) };
  }
  return {
    ...summary,
    enforced: [],
    deleted: 0,
    redacted: 0,
    wouldDelete: num(stored.deleted),
    wouldRedact: num(stored.redacted),
    byClass: counted,
  };
}

export async function requestPurge(
  tenant: TenantRef,
  request: PurgeRequest,
  requestedBy: string | null,
  estimate: number | null,
): Promise<PurgeStatus> {
  const current = await getPurgeStatus(tenant.tenantDbName);
  if (current && ACTIVE_STATES.has(current.state)) throw new RetentionPurgeConflictError();
  const status: PurgeStatus = {
    id: randomUUID(),
    state: 'queued',
    request,
    requestedBy,
    requestedAt: new Date().toISOString(),
    startedAt: null,
    finishedAt: null,
    updatedAt: new Date().toISOString(),
    estimate,
    deleted: 0,
    redacted: 0,
    byClass: {},
    items: [],
    errors: 0,
    error: null,
  };
  await stateDel(cancelKey(tenant.tenantDbName));
  await stateSet(purgeKey(tenant.tenantDbName), status, PURGE_STATUS_TTL_SECONDS);
  const queue = await getQueue();
  await queue.publish(RETENTION_QUEUE, 'purge', { ...tenant, purgeId: status.id }, { attempts: 1, dedupKey: `retention-purge-${status.id}-0` });
  return status;
}

/** Asks a queued or running purge to stop after its current batch. */
export async function cancelPurge(tenantDbName: string): Promise<PurgeStatus | null> {
  const current = await getPurgeStatus(tenantDbName);
  if (!current || !ACTIVE_STATES.has(current.state)) return current;
  await stateSet(cancelKey(tenantDbName), current.id, PURGE_STATUS_TTL_SECONDS);
  return current;
}

function mergeByClass(into: PurgeStatus['byClass'], add: PurgeStatus['byClass']): PurgeStatus['byClass'] {
  const out = { ...into };
  for (const [id, totals] of Object.entries(add)) {
    if (!isRetentionClassId(id) || !totals) continue;
    const prev = out[id] ?? { deleted: 0, redacted: 0 };
    out[id] = { deleted: prev.deleted + totals.deleted, redacted: prev.redacted + totals.redacted };
  }
  return out;
}

function mergeHolds(into: HoldRef[] | undefined, add: HoldRef[]): HoldRef[] {
  const out = [...(into ?? [])];
  for (const hold of add) if (!out.some((h) => h.id === hold.id)) out.push(hold);
  return out;
}

/**
 * Item results of the slices so far plus this slice's: rows summed per item and cut-off window, the latest error
 * kept. A slice re-reads the policy, so a policy changed between slices gives an item a new window: that is a line
 * of its own, never folded into the first window.
 */
function mergeItems(into: RetentionItemResult[], add: RetentionItemResult[]): RetentionItemResult[] {
  const windowOf = (item: RetentionItemResult) => [item.key, item.days, item.before, item.after ?? ''].join('|');
  const out = new Map(into.map((item) => [windowOf(item), { ...item }]));
  for (const item of add) {
    const prev = out.get(windowOf(item));
    out.set(windowOf(item), prev
      ? { ...prev, affected: prev.affected + item.affected, cascaded: prev.cascaded + item.cascaded, ...(item.error ? { error: item.error } : {}) }
      : { ...item });
  }
  return [...out.values()];
}

/** One budget slice of a purge; queues the next slice itself. */
export async function runPurgeSlice(tenant: TenantRef, purgeId: string, slice: number): Promise<void> {
  const cfg = getConfig().retention;
  const key = purgeKey(tenant.tenantDbName);
  const status = await getPurgeStatus(tenant.tenantDbName);
  if (!status || status.id !== purgeId || !ACTIVE_STATES.has(status.state)) return;

  const save = (next: PurgeStatus) => stateSet(key, { ...next, updatedAt: new Date().toISOString() }, PURGE_STATUS_TTL_SECONDS);
  const isCancelled = async () => (await stateGet<string>(cancelKey(tenant.tenantDbName))) === purgeId;
  const queue = await getQueue();
  const requeue = (delayMs: number) =>
    queue.publish(RETENTION_QUEUE, 'purge', { ...tenant, purgeId, slice: slice + 1 }, {
      attempts: 1,
      delayMs,
      dedupKey: `retention-purge-${purgeId}-${slice + 1}`,
    });

  if (await isCancelled()) {
    await finishPurge(tenant, { ...status, state: 'cancelled', finishedAt: new Date().toISOString() });
    return;
  }

  let current: PurgeStatus = { ...status, state: 'running', startedAt: status.startedAt ?? new Date().toISOString() };
  const outcome = await withTenantLock(tenant.tenantDbName, () =>
    runWithTenantScope(tenant.tenantDbName, async (db) => {
      await save(current);
      // Rollups first (with scheduled sweeps on, they are already caught up).
      await compactTracingDailySafely(db, {
        tenantId: tenant.tenantId,
        tenantSlug: tenant.tenantSlug,
        deadline: Date.now() + (cfg.budgetSeconds * 1000) / 2,
      });
      // The cut-off stays where it was when the purge was asked for; the rollups are seen as they are now.
      const now = new Date(status.requestedAt);
      const policy = await loadPolicy(db);
      const { mode, classes, projectId, origin } = status.request;
      // Read again in every slice: a hold placed while the purge runs applies from the next slice.
      const holds = await activeHolds(db);
      const caps = await tenantPlanCaps(db, tenant.tenantId);
      const items = await planWorkForTenant(db, policy, {
        mode, classes, projectId, purgeBy: origin ?? 'tenant', holds, now, planCaps: caps.inForce, coverageAt: new Date(),
      });
      const heldRefs = mergeHolds(current.holds, holds.map(holdRef));
      const base = {
        deleted: current.deleted,
        redacted: current.redacted,
        errors: current.errors,
        byClass: current.byClass,
        items: current.items ?? [],
      };
      const merge = (result: RetentionRunResult): PurgeStatus => ({
        ...current,
        deleted: base.deleted + result.deleted,
        redacted: base.redacted + result.redacted,
        errors: base.errors + result.errors,
        byClass: mergeByClass(base.byClass, totalsByClass(result.items)),
        items: mergeItems(base.items, result.items),
        ...(heldRefs.length > 0 ? { holds: heldRefs } : {}),
      });
      // Progress is written at most every 2 s: a batch takes milliseconds.
      let lastWrite = 0;
      const result = await runWork(db, items, {
        dryRun: false,
        batchSize: cfg.batchSize,
        deadline: Date.now() + cfg.budgetSeconds * 1000,
        isCancelled,
        tenant: { tenantDbName: tenant.tenantDbName, tenantId: tenant.tenantId },
        onProgress: async (partial) => {
          if (Date.now() - lastWrite < 2000) return;
          lastWrite = Date.now();
          await save(merge(partial));
        },
        fileCursors: purgeFileCursors(tenant.tenantDbName, purgeId),
        files: createRetentionFileRemover(db, tenant),
      });
      await writeFileDestructionRecord(db, tenant.tenantId, items, result, { purgeId });
      current = merge(result);
      await writeAuditDeletionRecord(db, tenant, auditDeletionLines(result.items, now, false), {
        mechanism: 'purge', origin: origin ?? 'tenant', purgeId: status.id, actorEmail: status.requestedBy,
      });
      return result;
    }),
  );

  if (!outcome.ran) {
    // A scheduled sweep holds the tenant: try again shortly.
    await save({ ...current, state: 'waiting' });
    await requeue(LOCK_RETRY_DELAY_MS);
    return;
  }
  const result = outcome.value;
  if (result.cancelled) {
    await finishPurge(tenant, { ...current, state: 'cancelled', finishedAt: new Date().toISOString() });
    return;
  }
  if (!result.done) {
    await save(current);
    await requeue(0);
    return;
  }
  await finishPurge(tenant, { ...current, state: 'done', finishedAt: new Date().toISOString() });
}

async function finishPurge(tenant: TenantRef, status: PurgeStatus): Promise<void> {
  await stateSet(purgeKey(tenant.tenantDbName), { ...status, updatedAt: new Date().toISOString() }, PURGE_STATUS_TTL_SECONDS);
  await stateDel(cancelKey(tenant.tenantDbName));
  await runWithTenantScope(tenant.tenantDbName, (db) =>
    writeRecord(db, tenant, 'retention.purge', { dryRun: false, ...status, items: status.items ?? [] }, {
      actorEmail: status.requestedBy,
      outcome: status.state === 'failed' || status.errors > 0 ? 'failure' : 'success',
      metadata: {
        purgeId: status.id,
        state: status.state,
        request: status.request,
        estimate: status.estimate,
        requestedAt: status.requestedAt,
        finishedAt: status.finishedAt,
        ...(status.holds?.length ? { holds: status.holds } : {}),
      },
    }),
  ).catch((err) => log.warn('Retention purge record failed', { tenant: tenant.tenantSlug, error: String(err) }));
}

async function failPurge(tenant: TenantRef, purgeId: string, err: unknown): Promise<void> {
  const status = await getPurgeStatus(tenant.tenantDbName);
  if (!status || status.id !== purgeId) return;
  await finishPurge(tenant, {
    ...status,
    state: 'failed',
    error: (err instanceof Error ? err.message : String(err)).slice(0, 300),
    finishedAt: new Date().toISOString(),
  });
}

// ── operator purge ────────────────────────────────────────────────────────

const OPERATOR_LOCK_POLL_MS = 5_000;

export interface OperatorPurgeInput {
  mode: RetentionMode;
  /** Named explicitly: an operator purge never defaults to every class. */
  classes: RetentionClassId[];
  projectId?: string;
  /** Who runs it (a name or an on-call handle), kept in the records. */
  by: string;
  reason?: string;
}

export interface OperatorPurgeResult {
  deleted: number;
  redacted: number;
  errors: number;
  byClass: SweepSummary['byClass'];
  /** Legal holds in force during any slice: their rows were left alone. */
  holds?: HoldRef[];
}

function operatorPlan(input: Pick<OperatorPurgeInput, 'mode' | 'classes' | 'projectId'>, now: Date) {
  if (input.classes.length === 0) throw new Error('an operator purge names its classes');
  return { mode: input.mode, classes: input.classes, projectId: input.projectId, purgeBy: 'operator' as const, now };
}

/**
 * The operator purge's work: the saved policy under the plan caps in force, as a tenant purge plans it, without the
 * data under a legal hold (the operator releases a hold first to purge what it keeps). `persist` brings the stored
 * caps up to date (the run does, the preview does not).
 */
async function planOperatorPurge(
  db: DatabaseProvider,
  tenant: TenantRef,
  input: Pick<OperatorPurgeInput, 'mode' | 'classes' | 'projectId'>,
  now: Date,
  persist: boolean,
) {
  const caps = await tenantPlanCaps(db, tenant.tenantId, { persist });
  const holds = await activeHolds(db);
  const items = await planWorkForTenant(db, await loadPolicy(db, now, false), {
    ...operatorPlan(input, now), holds, planCaps: caps.inForce,
  });
  return { items, holds: holds.map(holdRef) };
}

/** What an operator purge would delete or redact now, and the legal holds it would leave alone. Changes nothing. */
export async function previewOperatorPurge(
  tenant: TenantRef,
  input: Pick<OperatorPurgeInput, 'mode' | 'classes' | 'projectId'>,
  now = new Date(),
): Promise<{ items: RetentionItemResult[]; holds: HoldRef[] }> {
  return runWithTenantScope(tenant.tenantDbName, async (db) => {
    const { items, holds } = await planOperatorPurge(db, tenant, input, now, false);
    return { items: await countWork(db, items), holds };
  });
}

/**
 * A purge the platform operator runs by hand (`npm run retention:purge`): the only manual purge that may include the
 * audit class, which it still keeps above its floor (RETENTION_AUDIT_MIN_DAYS). It runs to the end, one
 * RETENTION_BUDGET_SECONDS slice at a time under the tenant lock (waiting up to `lockWaitMs` for a sweep or purge that
 * holds it), and leaves a `retention.purge` record (origin `operator`) plus `retention.audit.deleted` for audit rows.
 */
export async function runOperatorPurge(
  tenant: TenantRef,
  input: OperatorPurgeInput,
  options: { now?: Date; lockWaitMs?: number } = {},
): Promise<OperatorPurgeResult> {
  const by = input.by.trim();
  if (!by) throw new Error('an operator purge names who runs it');
  const cfg = getConfig().retention;
  const now = options.now ?? new Date();
  operatorPlan(input, now); // refuses a purge that names no class, before anything runs
  const startedAt = new Date().toISOString();
  const waitUntil = Date.now() + (options.lockWaitMs ?? 5 * 60_000);
  const totals: OperatorPurgeResult = { deleted: 0, redacted: 0, errors: 0, byClass: {} };
  // Every target and cut-off window across the slices, for the record's per-target lines.
  let items: RetentionItemResult[] = [];
  // Read again in every slice: a hold placed while the purge runs applies from the next slice.
  let holds: HoldRef[] = [];

  for (;;) {
    const outcome = await withTenantLock(tenant.tenantDbName, () =>
      runWithTenantScope(tenant.tenantDbName, async (db) => {
        const plan = await planOperatorPurge(db, tenant, input, now, true);
        holds = mergeHolds(holds, plan.holds);
        const result = await runWork(db, plan.items, {
          dryRun: false,
          batchSize: cfg.batchSize,
          deadline: Date.now() + cfg.budgetSeconds * 1000,
          fileCursors: operatorPurgeFileCursors(tenant.tenantDbName, startedAt),
          files: createRetentionFileRemover(db, tenant),
          tenant: { tenantDbName: tenant.tenantDbName, tenantId: tenant.tenantId },
        });
        await writeAuditDeletionRecord(db, tenant, auditDeletionLines(result.items, now, false), {
          mechanism: 'purge', origin: 'operator', operator: by, reason: input.reason,
        });
        await writeFileDestructionRecord(db, tenant.tenantId, plan.items, result, { purgeId: `operator-${startedAt}` });
        return result;
      }),
    );
    if (!outcome.ran) {
      if (Date.now() >= waitUntil) throw new RetentionPurgeConflictError();
      await new Promise((resolve) => setTimeout(resolve, OPERATOR_LOCK_POLL_MS));
      continue;
    }
    const result = outcome.value;
    totals.deleted += result.deleted;
    totals.redacted += result.redacted;
    totals.errors += result.errors;
    totals.byClass = mergeByClass(totals.byClass, totalsByClass(result.items));
    items = mergeItems(items, result.items);
    if (result.done) break;
  }
  if (holds.length > 0) totals.holds = holds;

  await runWithTenantScope(tenant.tenantDbName, (db) =>
    writeRecord(db, tenant, 'retention.purge', { dryRun: false, ...totals, items }, {
      metadata: {
        origin: 'operator',
        operator: by,
        ...(input.reason ? { reason: input.reason } : {}),
        request: { mode: input.mode, classes: input.classes, ...(input.projectId ? { projectId: input.projectId } : {}) },
        requestedAt: startedAt,
        finishedAt: new Date().toISOString(),
        ...(holds.length > 0 ? { holds } : {}),
      },
    }),
  );
  return totals;
}

// ── jobs ──────────────────────────────────────────────────────────────────

function tenantFrom(data: QueuePayload): TenantRef | null {
  const { tenantDbName, tenantId, tenantSlug } = data as Record<string, unknown>;
  if (typeof tenantDbName !== 'string' || !tenantDbName) return null;
  return { tenantDbName, tenantId: String(tenantId ?? ''), tenantSlug: String(tenantSlug ?? '') };
}

/** Queues one sweep per tenant (the hour bucket keeps a second tick in the same hour from doubling them). */
export async function enqueueSweeps(now = Date.now()): Promise<number> {
  const queue = await getQueue();
  const tenants = await (await getDatabase()).listTenants();
  const bucket = hourOf(now);
  let queued = 0;
  for (const tenant of tenants) {
    if (!tenant.dbName) continue;
    const ref: TenantRef = { tenantDbName: tenant.dbName, tenantId: String(tenant._id ?? ''), tenantSlug: tenant.slug };
    await queue.publish(RETENTION_QUEUE, 'sweep', { ...ref, sweep: bucket }, { attempts: 1, dedupKey: `retention-sweep-${tenant.dbName}-${bucket}` });
    queued += 1;
  }
  return queued;
}

export async function handleRetentionJob(ctx: JobContext<QueuePayload>): Promise<unknown> {
  if (ctx.name === 'tick') {
    if (!getConfig().retention.enabled) return { skipped: true };
    return { queued: await enqueueSweeps() };
  }
  const tenant = tenantFrom(ctx.data);
  if (!tenant) return { skipped: true };

  if (ctx.name === 'sweep') {
    if (!getConfig().retention.enabled) return { skipped: true };
    // A sweep queued without its hour (before it was passed along) counts from this one.
    const now = new Date();
    const sweep = Number.isSafeInteger(ctx.data.sweep) ? Number(ctx.data.sweep) : hourOf(now.getTime());
    const done = await sweepTenant(tenant, now, sweep);
    if (!done) {
      const queue = await getQueue();
      await queue.publish(RETENTION_QUEUE, 'sweep', { ...tenant, sweep }, {
        attempts: 1,
        delayMs: CONTINUE_DELAY_MS,
        dedupKey: `retention-sweep-${tenant.tenantDbName}-c-${Date.now()}`,
      });
    }
    return { done };
  }

  if (ctx.name === 'purge') {
    const purgeId = String(ctx.data.purgeId ?? '');
    const slice = Number(ctx.data.slice ?? 0) || 0;
    try {
      await runPurgeSlice(tenant, purgeId, slice);
    } catch (err) {
      log.warn('Retention purge failed', { tenant: tenant.tenantSlug, error: String(err) });
      await failPurge(tenant, purgeId, err);
    }
    return { ok: true };
  }
  throw new Error(`Unknown retention job: ${ctx.name}`);
}

let started = false;

/**
 * Registers the consumer on every node (a purge must run even when scheduled
 * sweeps are off) and, when the engine is enabled, the cluster-wide tick.
 */
export async function startRetentionScheduler(): Promise<void> {
  if (started) return;
  started = true;
  const cfg = getConfig().retention;
  const queue = await getQueue();
  queue.consume(RETENTION_QUEUE, handleRetentionJob, { concurrency: 2 });
  if (!cfg.enabled) {
    log.info('Retention engine disabled (RETENTION_ENGINE_ENABLED=false); manual purge only');
    return;
  }
  await queue.schedule('retention-tick', RETENTION_QUEUE, 'tick', {}, { everyMs: cfg.intervalSeconds * 1000 });
  // The first sweep a little after boot, not an interval later.
  await queue.publish(RETENTION_QUEUE, 'tick', {}, {
    attempts: 1,
    delayMs: BOOT_TICK_DELAY_MS,
    dedupKey: `retention-boot-${Math.floor(Date.now() / HOUR_MS)}`,
  });
  log.info('Retention engine started', {
    dryRun: cfg.dryRun,
    ...(cfg.dryRun ? { enforceClasses: cfg.enforceClasses, pilotTenants: Object.keys(cfg.enforceTenants).length } : {}),
    intervalSeconds: cfg.intervalSeconds,
  });
}
