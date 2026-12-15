/**
 * Tenant offboarding: closing a workspace for good and destroying its data, with a destruction certificate.
 *
 * Lifecycle (`ITenant.lifecycleStatus`):
 * - active (no status) → `scheduled_for_deletion` by a deletion request: the CRM provisioning API or the operator CLI
 *   (`npm run tenant:offboard`). Nothing starts on its own: a lapsed licence only restricts the plan, as before.
 *   The export window lasts `windowDays` (TENANT_OFFBOARDING_WINDOW_DAYS, 30 by default): the workspace keeps working
 *   as its licence allows, and the request can be cancelled.
 * - At the first run after the window the tenant is closed (`purging`), unless a legal hold is in force: holds win,
 *   and the purge waits (`blockedBy: legal_hold`) until every hold is released. A closed tenant's database refuses
 *   every binding (../database/tenantClosure) and `listTenants()` leaves it out, so no request, job or sweep reaches
 *   it. The purge then runs its steps, each recorded on the tenant row, so a run resumes where the last one stopped:
 *     access   main-database rows that reach the workspace: API tokens, the login directory, routing indexes
 *     storage  files and vector indexes on storage the platform runs (./offboardingStorage.ts); a customer's own
 *              storage is listed as retained. Waits QUIET_MS after closing, so work already running drains.
 *     data     the access rows once more (a write authorized before the closure reached a node may land after the
 *              access step), then the tenant database, except the audit trail.
 *     verify   the same once more, VERIFY_AFTER_MS later, for anything written while the purge ran (expected: none).
 *   A legal hold is checked before every step, the first one included.
 * - `deleted`: the tombstone. The tenant row keeps its id, slug, company name and this record (the slug is never
 *   given out again), and the certificate. The audit trail stays, read by the operator only, until the audit floor
 *   has passed (`auditKeepUntil`), then goes. The billing records (credit ledger, monthly plan meters) stay
 *   `billingYears` (TENANT_OFFBOARDING_BILLING_YEARS, 10) and then go. Each of these updates the certificate.
 *
 * Runs: `runOffboardingPass` (the `tenant-offboarding` queue, hourly, ./offboardingJob.ts) works on every tenant with a
 * status; one tenant at a time under a cluster lock.
 *
 * Every state change (request, cancel, closing, each step's record, the tombstone) is a conditional write
 * (`DatabaseProvider.transitionTenantOffboarding`): it lands only if the tenant is still in the state it was read in,
 * the same lifecycle status and the same `offboarding.etag`, a random id every such write replaces (a tenant never
 * offboarded has none, and once it has one it never goes back to none). A request and a cancel also take the run's
 * lock, so they never interleave with a run's read and write; the conditional write keeps that true when a lock is
 * lost (it expired, or nodes share no cache). So a write prepared from an earlier read never lands: a cancel that
 * answered "cancelled" is never overwritten by a run or a request that read the tenant before it, and the database is
 * marked closed only once its closing is stored.
 *
 * What each step removed is counted through a journal on the tenant row (`offboarding.progress`): a unit of work (a
 * main table, a purge call on the tenant database, a page of files, a bucket, an index) is claimed with what it will
 * remove before it starts, and counted once it is done. A run that fails or dies part-way leaves its claim; the next
 * run settles it from what is gone, so the certificate counts what was removed, once, however many runs it took.
 */
import { createHash, randomUUID } from 'node:crypto';
import { getCache } from '@/lib/core/cache';
import { getConfig } from '@/lib/core/config';
import { createLogger } from '@/lib/core/logger';
import {
  getDatabase,
  runWithTenantScope,
  type DatabaseProvider,
  type ITenant,
  type ITenantOffboarding,
  type ITenantOffboardingCertificate,
  type ITenantOffboardingPending,
  type ITenantOffboardingStepResult,
  type TenantLifecycleStatus,
} from '@/lib/database';
import { markTenantDbClosed, runAsTenantPurge } from '@/lib/database/tenantClosure';
import { classMinDays } from '@/lib/retention/policy';
import { getRetentionTargets } from '@/lib/retention/targets';
import { offboardingMainTables, type OffboardingMainTable } from './offboardingRegistry';
import { purgeTenantStorage, type OffboardingJournal, type RetainedStore } from './offboardingStorage';

const log = createLogger('tenant-offboarding');

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** After closing, before anything is deleted: longer than every node's reload of the closed set (a minute). */
export const QUIET_MS = 15 * MINUTE_MS;
/** After the data step, before the verify step. */
export const VERIFY_AFTER_MS = 60 * MINUTE_MS;
/** Wall-clock budget of one tenant's run. */
const RUN_BUDGET_MS = 4 * MINUTE_MS;
const LOCK_TTL_SECONDS = 15 * 60;
/** A request or cancel holds the lock this long at most, and waits this long for a run to let go of it. */
const TRANSITION_LOCK_TTL_SECONDS = 60;
const TRANSITION_LOCK_WAIT_MS = 10_000;
const TRANSITION_LOCK_POLL_MS = 200;
const PURGE_BATCH = 1000;
const PURGE_MAX_BATCHES = 200;
/** The longest window a request may ask for. */
export const MAX_WINDOW_DAYS = 365;

export const OFFBOARDING_STEPS = ['access', 'storage', 'data', 'verify'] as const;
export type OffboardingStepId = typeof OFFBOARDING_STEPS[number];

export class OffboardingError extends Error {
  constructor(message: string, readonly status: number, readonly code: string) {
    super(message);
    this.name = 'OffboardingError';
  }
}

// ── what stays ──────────────────────────────────────────────────────────────

/** The tenant tables the purge keeps until the audit floor has passed: every collection of the `audit` class. */
export function auditCollections(): string[] {
  const names = new Set<string>();
  for (const target of getRetentionTargets()) {
    if (target.phases.some((phase) => phase.class === 'audit')) names.add(target.collection);
  }
  return [...names].sort();
}

// ── state ───────────────────────────────────────────────────────────────────

export type OffboardingState = 'active' | TenantLifecycleStatus;

export function lifecycleOf(tenant: Pick<ITenant, 'lifecycleStatus'>): OffboardingState {
  return tenant.lifecycleStatus ?? 'active';
}

export function isTenantClosed(tenant: Pick<ITenant, 'lifecycleStatus'>): boolean {
  return tenant.lifecycleStatus === 'purging' || tenant.lifecycleStatus === 'deleted';
}

function tenantIdOf(tenant: ITenant): string {
  return String(tenant._id ?? '');
}

const iso = (date: Date): string => date.toISOString();
const addDays = (date: Date | string, days: number): Date => new Date(new Date(date).getTime() + days * DAY_MS);

/** What a caller (the CRM, the CLI) is shown: never the stored record as such. */
export function describeOffboarding(tenant: ITenant) {
  const off = tenant.offboarding ?? null;
  const state = lifecycleOf(tenant);
  return {
    status: state,
    ...(off && state !== 'active' ? {
      requestedAt: off.requestedAt,
      requestedBy: off.requestedBy,
      origin: off.origin,
      ...(off.reason ? { reason: off.reason } : {}),
      windowDays: off.windowDays,
      purgeAfter: off.purgeAfter,
      ...(off.blockedBy ? { blockedBy: off.blockedBy, blockedAt: off.blockedAt } : {}),
      ...(off.purgeStartedAt ? { purgeStartedAt: off.purgeStartedAt } : {}),
      stepsDone: OFFBOARDING_STEPS.filter((id) => off.steps?.[id]),
      // Each finished step with what it removed (and, for storage, what it kept), then the one under way.
      steps: Object.fromEntries(OFFBOARDING_STEPS.filter((id) => off.steps?.[id]).map((id) => [id, off.steps![id]])),
      ...(state === 'purging' ? { currentStep: OFFBOARDING_STEPS.find((id) => !off.steps?.[id]) ?? null } : {}),
      // The step's counts so far; its journal's claim (record ids, row counts) stays internal.
      ...(off.progress ? {
        progress: {
          step: off.progress.step,
          counts: off.progress.counts,
          ...(off.progress.retained ? { retained: off.progress.retained } : {}),
        },
      } : {}),
      ...(off.lastError ? { lastError: off.lastError, attempts: off.attempts ?? 0 } : {}),
    } : {}),
    ...(off?.cancelledAt && state === 'active' ? { lastCancelledAt: off.cancelledAt, lastCancelledBy: off.cancelledBy } : {}),
    ...(off?.certificate ? { certificate: off.certificate } : {}),
  };
}

// ── requests ────────────────────────────────────────────────────────────────

async function requireTenant(tenantId: string): Promise<ITenant> {
  const tenant = await (await getDatabase()).findTenantById(tenantId).catch(() => null);
  if (!tenant) throw new OffboardingError('Tenant not found', 404, 'tenant_not_found');
  return tenant;
}

const lockKey = (tenantId: string) => `tenant-offboarding:${tenantId}`;

const busy = () => new OffboardingError(
  'The tenant\'s offboarding is being processed: try again in a minute', 409, 'offboarding_busy',
);

/**
 * Runs a request's or cancel's read and write under the tenant's offboarding lock, the one a run holds while it works:
 * so neither lands between a run's read of the tenant and its write. Busy past TRANSITION_LOCK_WAIT_MS: 409.
 */
async function underTenantLock<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
  const cache = await getCache();
  const key = lockKey(tenantId);
  const until = Date.now() + TRANSITION_LOCK_WAIT_MS;
  let token = await cache.acquireLock(key, TRANSITION_LOCK_TTL_SECONDS);
  while (!token && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, TRANSITION_LOCK_POLL_MS));
    token = await cache.acquireLock(key, TRANSITION_LOCK_TTL_SECONDS);
  }
  if (!token) throw busy();
  try {
    return await fn();
  } finally {
    await cache.releaseLock(key, token).catch(() => undefined);
  }
}

/** The state a write expects the tenant to be in: as it was read. */
function expectedStateOf(tenant: ITenant): { lifecycleStatus: TenantLifecycleStatus | null; etag: string | null } {
  return { lifecycleStatus: tenant.lifecycleStatus ?? null, etag: tenant.offboarding?.etag ?? null };
}

type TransitionPatch = Omit<Parameters<DatabaseProvider['transitionTenantOffboarding']>[2], 'offboarding'> & {
  offboarding: ITenantOffboarding;
};

/**
 * Writes `patch` if the tenant is still as read (its status and etag), with a new etag; null when another writer
 * moved it on first.
 */
async function transition(tenant: ITenant, patch: TransitionPatch): Promise<ITenant | null> {
  return (await getDatabase()).transitionTenantOffboarding(tenantIdOf(tenant), expectedStateOf(tenant), {
    ...patch,
    offboarding: { ...patch.offboarding, etag: randomUUID() },
  });
}

/** The answer when a request's or cancel's write found the tenant changed: what it is now. */
async function changedUnder(tenantId: string, wanted: OffboardingState): Promise<OffboardingError> {
  const now = lifecycleOf(await requireTenant(tenantId));
  if (now === wanted) return busy();
  if (now === 'active') return new OffboardingError('No deletion is scheduled', 409, 'not_scheduled');
  return new OffboardingError(`The tenant is already ${now.replace(/_/g, ' ')}`, 409, `already_${now}`);
}

/** A line in the tenant's own audit trail; never fails the request. */
async function tenantAudit(tenant: ITenant, event: string, actor: string, metadata: Record<string, unknown>): Promise<void> {
  try {
    await runWithTenantScope(tenant.dbName, (db) => db.createAuditLog({
      tenantId: tenantIdOf(tenant),
      actorType: 'system',
      service: 'retention',
      action: 'admin',
      event,
      outcome: 'success',
      resourceType: 'tenant',
      resourceId: tenantIdOf(tenant),
      metadata: { actor, ...metadata },
    }));
  } catch (error) {
    log.error('Could not write the offboarding audit row', { tenant: tenant.slug, event, error: String(error) });
  }
}

export interface OffboardingRequestInput {
  requestedBy: string;
  origin: 'crm' | 'operator';
  reason?: string;
  /** Days of export window; the deployment default when absent. */
  windowDays?: number;
  /**
   * A confirmed request (the CRM's): checks the preview's confirmation token against the tenant as read under the
   * lock, right before the write, and gives the window it confirmed (used instead of `windowDays`). A refusal throws
   * and schedules nothing.
   */
  confirm?: (tenant: ITenant) => Promise<number>;
}

/** A MongoDB single-database deployment holds one workspace: offboarding (and its preview) is refused (409). */
export function refuseSingleDatabase(): void {
  const cfg = getConfig();
  if (cfg.database.provider === 'mongodb' && cfg.database.singleDatabase) {
    throw new OffboardingError(
      'A single-database deployment holds one workspace: remove the deployment instead', 409, 'single_database',
    );
  }
}

/** An operator's window shorter than this needs the tenant's slug as confirmation (the CLI's `--confirm`). */
export const SHORT_WINDOW_DAYS = 7;

/**
 * The export window an operator's request gets: `windowDays`, else the deployment default
 * (TENANT_OFFBOARDING_WINDOW_DAYS). The same value is checked here and scheduled: under SHORT_WINDOW_DAYS days it
 * needs `confirm` equal to the tenant's slug, whichever of the two set it (400 `confirmation_required`).
 */
export function operatorWindow(tenant: Pick<ITenant, 'slug'>, input: { windowDays?: number; confirm?: string }): number {
  const days = input.windowDays ?? getConfig().offboarding.windowDays;
  if (days < SHORT_WINDOW_DAYS && input.confirm !== tenant.slug) {
    throw new OffboardingError(
      `A window under ${SHORT_WINDOW_DAYS} days (here ${days}) needs --confirm ${tenant.slug}`, 400, 'confirmation_required',
    );
  }
  return days;
}

/** Schedules the deletion. Only an active tenant can be scheduled; a second request is refused (409). */
export async function requestTenantOffboarding(
  tenantId: string,
  input: OffboardingRequestInput,
  now = new Date(),
): Promise<ITenant> {
  refuseSingleDatabase();
  const cfg = getConfig();
  const checkWindow = (days: number): number => {
    if (!Number.isInteger(days) || days < 0 || days > MAX_WINDOW_DAYS) {
      throw new OffboardingError(`windowDays must be a whole number from 0 to ${MAX_WINDOW_DAYS}`, 400, 'invalid_window');
    }
    return days;
  };
  const requestedWindow = checkWindow(input.windowDays ?? cfg.offboarding.windowDays);
  if (!input.requestedBy.trim()) throw new OffboardingError('requestedBy is required', 400, 'requested_by_required');

  const refuseUnlessActive = (tenant: ITenant) => {
    const state = lifecycleOf(tenant);
    if (state !== 'active') {
      throw new OffboardingError(`The tenant is already ${state.replace(/_/g, ' ')}`, 409, `already_${state}`);
    }
  };
  refuseUnlessActive(await requireTenant(tenantId));
  return underTenantLock(tenantId, async () => {
    // Read again under the lock: the write expects exactly this state.
    const tenant = await requireTenant(tenantId);
    refuseUnlessActive(tenant);
    // A confirmed request: its token is checked against the tenant as it is now, right before the write.
    const windowDays = input.confirm ? checkWindow(await input.confirm(tenant)) : requestedWindow;
    const offboarding: ITenantOffboarding = {
      requestId: randomUUID(),
      requestedAt: iso(now),
      requestedBy: input.requestedBy.trim(),
      origin: input.origin,
      ...(input.reason?.trim() ? { reason: input.reason.trim().slice(0, 500) } : {}),
      windowDays,
      purgeAfter: iso(addDays(now, windowDays)),
    };
    const updated = await transition(tenant, { lifecycleStatus: 'scheduled_for_deletion', offboarding });
    if (!updated) throw await changedUnder(tenantId, 'active');
    await tenantAudit(tenant, 'tenant.offboarding.requested', offboarding.requestedBy, {
      origin: offboarding.origin, windowDays, purgeAfter: offboarding.purgeAfter, ...(offboarding.reason ? { reason: offboarding.reason } : {}),
    });
    log.info('Tenant offboarding requested', { tenant: tenant.slug, purgeAfter: offboarding.purgeAfter, origin: input.origin });
    return updated;
  });
}

/** Cancels a scheduled deletion; refused once the purge has started (409). */
export async function cancelTenantOffboarding(
  tenantId: string,
  input: { cancelledBy: string },
  now = new Date(),
): Promise<ITenant> {
  if (!input.cancelledBy.trim()) throw new OffboardingError('cancelledBy is required', 400, 'cancelled_by_required');
  const refuseUnlessScheduled = (tenant: ITenant) => {
    const state = lifecycleOf(tenant);
    if (state === 'active') throw new OffboardingError('No deletion is scheduled', 409, 'not_scheduled');
    if (state !== 'scheduled_for_deletion') {
      throw new OffboardingError('The purge has started: it cannot be cancelled', 409, `already_${state}`);
    }
  };
  refuseUnlessScheduled(await requireTenant(tenantId));
  return underTenantLock(tenantId, async () => {
    // Read again under the lock: a run may have closed the tenant meanwhile; the write expects exactly this state.
    const tenant = await requireTenant(tenantId);
    refuseUnlessScheduled(tenant);
    const offboarding: ITenantOffboarding = {
      ...(tenant.offboarding as ITenantOffboarding),
      cancelledAt: iso(now),
      cancelledBy: input.cancelledBy.trim(),
    };
    // Lands only on the request it read, still scheduled: never after a run has closed the tenant.
    const updated = await transition(tenant, { lifecycleStatus: null, offboarding });
    if (!updated) throw await changedUnder(tenantId, 'scheduled_for_deletion');
    await tenantAudit(tenant, 'tenant.offboarding.cancelled', offboarding.cancelledBy!, { requestedAt: offboarding.requestedAt });
    log.info('Tenant offboarding cancelled', { tenant: tenant.slug });
    return updated;
  });
}

// ── certificate ─────────────────────────────────────────────────────────────

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** SHA-256 of the certificate's canonical JSON (sorted keys) without `digest`. */
export function certificateDigest(certificate: Omit<ITenantOffboardingCertificate, 'digest'> & { digest?: string }): string {
  const { digest: _omit, ...body } = certificate;
  void _omit;
  return createHash('sha256').update(canonical(body)).digest('hex');
}

function sealed(certificate: Omit<ITenantOffboardingCertificate, 'digest'> & { digest?: string }): ITenantOffboardingCertificate {
  return { ...certificate, digest: certificateDigest(certificate) } as ITenantOffboardingCertificate;
}

// ── the purge ───────────────────────────────────────────────────────────────

export type OffboardingRunOutcome =
  | 'idle'      // active, or nothing due yet
  | 'waiting'   // a quiet period runs
  | 'blocked'   // a legal hold is in force
  | 'progress'  // a step ran (or part of one); call again
  | 'deleted'   // the purge finished in this call
  | 'changed'   // the tenant changed under the run (a cancel, a new request): nothing was written; the next pass reads it again
  | 'locked';   // another node works on this tenant

/** Whether any legal hold is in force in the tenant (the documents of src/lib/retention holds). */
async function hasActiveHold(tenantDbName: string): Promise<boolean> {
  return runWithTenantScope(tenantDbName, async (db) => {
    const docs = await db.iamDocList('retention_policies', { idPrefix: 'hold:', limit: 1 });
    return docs.length > 0;
  });
}

/**
 * One step's journal on the tenant row (`offboarding.progress` of that step): its counts so far, the stores it keeps,
 * and the work it has claimed but not counted. Each claim and each settle is one conditional write, and the journal
 * follows the tenant as written, so the step's next write expects it.
 */
class StepJournal implements OffboardingJournal {
  private tenant: ITenant;
  private readonly counts: Record<string, number>;
  private readonly retained: RetainedStore[];
  pending: ITenantOffboardingPending | undefined;

  constructor(tenant: ITenant, readonly step: string) {
    this.tenant = tenant;
    const progress = tenant.offboarding?.progress;
    const mine = progress?.step === step ? progress : undefined;
    this.counts = { ...(mine?.counts ?? {}) };
    this.retained = [...(mine?.retained ?? [])] as RetainedStore[];
    this.pending = mine?.pending;
  }

  /** The tenant as last written. */
  get current(): ITenant {
    return this.tenant;
  }

  get totals(): Record<string, number> {
    return { ...this.counts };
  }

  get kept(): RetainedStore[] {
    return [...this.retained];
  }

  retain(store: RetainedStore): void {
    if (!this.retained.some((r) => r.store === store.store)) this.retained.push(store);
  }

  /** One claim at a time: a claim a stopped run left is settled first, never replaced (its work would go uncounted). */
  async claim(pending: ITenantOffboardingPending): Promise<void> {
    if (this.pending) throw new Error('The offboarding step still holds an unsettled claim');
    this.pending = pending;
    await this.write();
  }

  async settle(done: Record<string, number>): Promise<void> {
    const adds = Object.entries(done).filter(([, n]) => n > 0);
    if (adds.length === 0 && !this.pending) return;
    for (const [key, n] of adds) this.counts[key] = (this.counts[key] ?? 0) + n;
    this.pending = undefined;
    await this.write();
  }

  private async write(): Promise<void> {
    const { blockedBy: _b, blockedAt: _a, lastError: _e, ...rest } = this.tenant.offboarding!;
    void _b; void _a; void _e;
    this.tenant = await save(this.tenant, {
      offboarding: {
        ...rest,
        progress: {
          step: this.step,
          counts: { ...this.counts },
          ...(this.retained.length > 0 ? { retained: [...this.retained] } : {}),
          ...(this.pending ? { pending: this.pending } : {}),
        },
      },
    });
  }
}

/** Main-table rows claimed (by key) and deleted at a time. */
const MAIN_ROWS_BATCH = 500;

/**
 * The tenant's rows of the main tables of `phase`, a batch at a time. Each batch is claimed with the keys of its rows
 * before its delete, and counted after it as those rows. A batch a stopped run claimed, of whichever table, is deleted
 * again (nothing is left when its delete was done) and counted first, as the rows it names, before any table is
 * listed: the journal holds one claim at a time. Rows that arrived since are batches of their own.
 */
async function deleteMainTables(tenantId: string, phase: OffboardingMainTable['phase'], journal: StepJournal): Promise<void> {
  const db = await getDatabase();
  const left = journal.pending;
  if (left?.table && left.keys) {
    const entry = offboardingMainTables().find((t) => t.table === left.table);
    if (entry) await db.deleteTenantMainRowsByKeys(entry.table, entry.field, tenantId, left.keys);
    await journal.settle({ [left.table]: left.keys.length });
  }
  for (const entry of offboardingMainTables().filter((t) => t.phase === phase)) {
    for (;;) {
      const keys = await db.listTenantMainRowKeys(entry.table, entry.field, tenantId, MAIN_ROWS_BATCH);
      if (keys.length === 0) break;
      await journal.claim({ table: entry.table, keys });
      const deleted = await db.deleteTenantMainRowsByKeys(entry.table, entry.field, tenantId, keys);
      // Keys just listed that delete nothing would be listed again: stop rather than loop (the run records the error).
      if (deleted === 0) throw new Error(`No ${entry.table} row of the batch could be deleted`);
      await journal.settle({ [entry.table]: keys.length });
    }
  }
}

/**
 * One purge call on the tenant database, all of it but `keep`. Claimed with the rows per table before the call, and
 * counted after it as what the call left fewer of (a claim a stopped run left: what that run and this call removed
 * together). Returns whether the database is empty but `keep`.
 */
async function purgeDatabase(tenantDbName: string, keep: readonly string[], journal: StepJournal): Promise<boolean> {
  const db = await getDatabase();
  const kept = new Set(keep);
  const rowsLeft = async (): Promise<Record<string, number>> =>
    Object.fromEntries(Object.entries(await db.countTenantDatabase(tenantDbName)).filter(([table, n]) => !kept.has(table) && n > 0));
  const claimed = journal.pending?.rows;
  const before = claimed ?? await rowsLeft();
  if (!claimed && Object.keys(before).length > 0) await journal.claim({ rows: before });
  const result = await db.purgeTenantDatabase(tenantDbName, { keep, batchSize: PURGE_BATCH, maxBatches: PURGE_MAX_BATCHES });
  const after = result.done ? {} : await rowsLeft();
  const removed: Record<string, number> = {};
  for (const table of new Set([...Object.keys(before), ...Object.keys(result.removed)])) {
    removed[table] = Math.max((before[table] ?? 0) - (after[table] ?? 0), result.removed[table] ?? 0);
  }
  await journal.settle(removed);
  return result.done;
}

/** What a step's result always states, zero included: the storage counts, and every main table of its phase. */
function stepZeros(step: string): Record<string, number> {
  if (step === 'storage') return { files: 0, fileBuckets: 0, vectorIndexes: 0 };
  if (step === 'access' || step === 'billing') {
    return Object.fromEntries(offboardingMainTables().filter((t) => t.phase === step).map((t) => [t.table, 0]));
  }
  return {};
}

/** Runs (part of) a purge step through its journal; true once the step is done. */
async function runStep(id: OffboardingStepId, tenant: ITenant, journal: StepJournal, deadline: number): Promise<boolean> {
  switch (id) {
    case 'access':
      await deleteMainTables(tenantIdOf(tenant), 'access', journal);
      return true;
    case 'storage':
      return (await purgeTenantStorage({ tenantDbName: tenant.dbName, tenantId: tenantIdOf(tenant) }, deadline, journal)).done;
    case 'data':
    case 'verify':
      // A purge call a stopped run claimed is settled first (the journal holds one claim at a time).
      if (journal.pending?.rows && !await purgeDatabase(tenant.dbName, auditCollections(), journal)) return false;
      // The access tables once more, after the quiet period (data) and at the end (verify): a write a node authorized
      // before the closure reached it may land in a main table after the access step. Counted in this step.
      await deleteMainTables(tenantIdOf(tenant), 'access', journal);
      return purgeDatabase(tenant.dbName, auditCollections(), journal);
  }
}

/** When step `id` may run, given what is recorded. */
function dueAt(id: OffboardingStepId, off: ITenantOffboarding): number {
  if (id === 'storage') return new Date(off.purgeStartedAt!).getTime() + QUIET_MS;
  if (id === 'verify') return new Date(off.steps!.data!.doneAt).getTime() + VERIFY_AFTER_MS;
  return 0;
}

/** A run's write: lands only on the tenant as this run read it (see `transition`). */
class TenantChanged extends Error {
  constructor() {
    super('The tenant changed under the offboarding run');
    this.name = 'TenantChanged';
  }
}

async function save(tenant: ITenant, patch: TransitionPatch): Promise<ITenant> {
  const updated = await transition(tenant, patch);
  if (!updated) throw new TenantChanged();
  return updated;
}

function buildCertificate(tenant: ITenant, off: ITenantOffboarding, deletedAt: Date): ITenantOffboardingCertificate {
  return sealed({
    tenantId: tenantIdOf(tenant),
    tenantSlug: tenant.slug,
    companyName: tenant.companyName,
    requestedAt: off.requestedAt,
    requestedBy: off.requestedBy,
    ...(off.reason ? { reason: off.reason } : {}),
    purgeStartedAt: off.purgeStartedAt!,
    deletedAt: iso(deletedAt),
    steps: { ...(off.steps ?? {}) },
    auditKeepUntil: iso(addDays(deletedAt, classMinDays('audit'))),
    billingKeepUntil: iso(addDays(deletedAt, Math.round(getConfig().offboarding.billingYears * 365.25))),
  });
}

/** One unit of work on a tenant with a status. Call again while it answers `progress`. */
async function advance(tenant: ITenant, now: Date, deadline: number): Promise<OffboardingRunOutcome> {
  const state = lifecycleOf(tenant);
  const off = tenant.offboarding;
  if (state === 'active' || !off) return 'idle';

  if (state === 'scheduled_for_deletion') {
    if (now.getTime() < new Date(off.purgeAfter).getTime()) return 'idle';
    if (await hasActiveHold(tenant.dbName)) {
      if (off.blockedBy !== 'legal_hold') {
        await save(tenant, { offboarding: { ...off, blockedBy: 'legal_hold', blockedAt: iso(now) } });
        log.info('Tenant purge waits for a legal hold', { tenant: tenant.slug });
      }
      return 'blocked';
    }
    const { blockedBy: _b, blockedAt: _a, ...rest } = off;
    void _b; void _a;
    // Stored first, on the request this run read and only if it is still scheduled (a cancel wins). Then closed here,
    // and on every node within a minute (the closed set's reload); nothing is deleted before QUIET_MS.
    await save(tenant, { lifecycleStatus: 'purging', offboarding: { ...rest, purgeStartedAt: iso(now), steps: {} } });
    markTenantDbClosed(tenant.dbName);
    log.info('Tenant closed for purge', { tenant: tenant.slug });
    return 'progress';
  }

  markTenantDbClosed(tenant.dbName);

  if (state === 'purging') {
    const next = OFFBOARDING_STEPS.find((id) => !off.steps?.[id]);
    if (!next) {
      const { progress: _p, lastError: _e, attempts: _n, ...done } = off;
      void _p; void _e; void _n;
      const certificate = buildCertificate(tenant, done, now);
      // The tombstone keeps no licence material.
      await save(tenant, {
        lifecycleStatus: 'deleted',
        offboarding: { ...done, certificate },
        licenseKey: null,
        licensePayload: null,
      });
      log.info('Tenant deleted', { tenant: tenant.slug, digest: certificate.digest });
      return 'deleted';
    }
    if (now.getTime() < dueAt(next, off)) return 'waiting';
    // Before every step, the first included: a hold committed after the tenant was closed stops the purge there.
    if (await runAsTenantPurge(tenant.dbName, () => hasActiveHold(tenant.dbName))) {
      if (off.blockedBy !== 'legal_hold') {
        await save(tenant, { offboarding: { ...off, blockedBy: 'legal_hold', blockedAt: iso(now) } });
      }
      return 'blocked';
    }
    // The journal stores the step's counts (and claims) as it goes: a step that is not done yet has nothing left to write.
    const journal = new StepJournal(tenant, next);
    const done = await runAsTenantPurge(tenant.dbName, () => runStep(next, tenant, journal, deadline));
    if (!done) return 'progress';
    const counts = { ...stepZeros(next), ...journal.totals };
    const retained = journal.kept;
    const result: ITenantOffboardingStepResult = { doneAt: iso(now), counts, ...(retained.length > 0 ? { retained } : {}) };
    const current = journal.current;
    const { blockedBy: _b, blockedAt: _a, lastError: _e, progress: _p, ...clean } = current.offboarding!;
    void _b; void _a; void _e; void _p;
    await save(current, { offboarding: { ...clean, steps: { ...(clean.steps ?? {}), [next]: result }, lastStepAt: iso(now) } });
    log.info('Tenant purge step done', { tenant: tenant.slug, step: next, counts });
    return 'progress';
  }

  // deleted: the audit trail and the billing records, each at the end of its period.
  const certificate = off.certificate;
  if (!certificate) return 'idle';
  /** Seals step `id` into the certificate, with the counts its journal stored. */
  const sealStep = async (journal: StepJournal, id: 'audit' | 'billing') => {
    const current = journal.current;
    const { progress: _p, ...rest } = current.offboarding!;
    void _p;
    const held = rest.certificate!;
    const counts = { ...stepZeros(id), ...journal.totals };
    const stamp = id === 'audit' ? { auditDroppedAt: iso(now) } : { billingDeletedAt: iso(now) };
    const next = sealed({ ...held, ...stamp, steps: { ...held.steps, [id]: { doneAt: iso(now), counts } } });
    await save(current, { offboarding: { ...rest, certificate: next } });
  };
  if (!certificate.auditDroppedAt && now.getTime() >= new Date(certificate.auditKeepUntil).getTime()) {
    const journal = new StepJournal(tenant, 'audit');
    if (!await runAsTenantPurge(tenant.dbName, () => purgeDatabase(tenant.dbName, [], journal))) return 'progress';
    await sealStep(journal, 'audit');
    log.info('Tenant audit trail removed', { tenant: tenant.slug });
    return 'progress';
  }
  if (!certificate.billingDeletedAt && now.getTime() >= new Date(certificate.billingKeepUntil).getTime()) {
    const journal = new StepJournal(tenant, 'billing');
    await deleteMainTables(tenantIdOf(tenant), 'billing', journal);
    await sealStep(journal, 'billing');
    log.info('Tenant billing records removed', { tenant: tenant.slug });
    return 'progress';
  }
  return 'idle';
}

/**
 * Works on one tenant until nothing more is due now, or the run budget is spent. A failure is recorded on the
 * tenant (`lastError`, `attempts`) and retried by the next pass.
 */
export async function runTenantOffboarding(
  tenantId: string,
  now: () => Date = () => new Date(),
): Promise<OffboardingRunOutcome> {
  const cache = await getCache();
  const key = lockKey(tenantId);
  const token = await cache.acquireLock(key, LOCK_TTL_SECONDS);
  if (!token) return 'locked';
  const deadline = Date.now() + RUN_BUDGET_MS;
  let outcome: OffboardingRunOutcome = 'idle';
  try {
    for (;;) {
      const tenant = await requireTenant(tenantId);
      try {
        outcome = await advance(tenant, now(), deadline);
      } catch (error) {
        if (error instanceof TenantChanged) {
          log.info('Tenant changed under the offboarding run; nothing written', { tenant: tenant.slug });
          return 'changed';
        }
        const message = error instanceof Error ? error.message : String(error);
        log.error('Tenant offboarding step failed', { tenant: tenant.slug, error: message });
        // Read again: the step's journal may have written since (its counts and claim stay as stored).
        const current = await requireTenant(tenantId).catch(() => null);
        if (current?.offboarding) {
          await transition(current, {
            offboarding: { ...current.offboarding, lastError: message.slice(0, 500), attempts: (current.offboarding.attempts ?? 0) + 1 },
          }).catch(() => undefined);
        }
        throw error;
      }
      if (outcome !== 'progress' || Date.now() >= deadline) return outcome;
    }
  } finally {
    await cache.releaseLock(key, token).catch(() => undefined);
  }
}

/** Whether anything is left to do for the tenant: a tombstone with its audit and billing records gone has nothing. */
function hasWork(tenant: ITenant): boolean {
  if (!tenant.lifecycleStatus) return false;
  if (tenant.lifecycleStatus !== 'deleted') return true;
  const certificate = tenant.offboarding?.certificate;
  return Boolean(certificate && (!certificate.auditDroppedAt || !certificate.billingDeletedAt));
}

/** Every tenant with work left, once. Returns the outcome per tenant slug. */
export async function runOffboardingPass(now: () => Date = () => new Date()): Promise<Record<string, OffboardingRunOutcome | 'failed'>> {
  const tenants = (await (await getDatabase()).listTenants({ includeClosed: true })).filter(hasWork);
  const outcomes: Record<string, OffboardingRunOutcome | 'failed'> = {};
  for (const tenant of tenants) {
    try {
      outcomes[tenant.slug] = await runTenantOffboarding(tenantIdOf(tenant), now);
    } catch {
      outcomes[tenant.slug] = 'failed';
    }
  }
  return outcomes;
}

/** The database names of the closed tenants (for ../database/tenantClosure's reload). */
export async function listClosedTenantDbNames(): Promise<string[]> {
  const tenants = await (await getDatabase()).listTenants({ includeClosed: true });
  return tenants.filter(isTenantClosed).map((t) => t.dbName).filter(Boolean);
}
