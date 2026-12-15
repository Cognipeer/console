/**
 * Legal holds: data under a hold is not deleted or redacted by retention,
 * whatever its age, until the hold is released.
 *
 * A hold covers a scope (the whole tenant, or one project) and a set of data
 * classes (or all of them). The engine leaves held rows out of every sweep,
 * manual purge and preview (engine.ts `planWork`): a project hold adds the
 * project to the exclusions of project-scoped collections and skips the
 * collections that have no project field (their rows cannot be told apart);
 * a tenant hold skips the class altogether. Deleting a row destroys its
 * content, so a hold on `content` also keeps the rows that carry it. A hold
 * placed while a sweep or purge runs applies from its next slice.
 *
 * Holds are placed by a tenant admin (`audit:admin`, origin `tenant`) or by
 * the platform operator (`npm run retention:hold`, origin `operator`). A
 * tenant sees operator holds but cannot release them through the API.
 * Placing and releasing write an audit row of service `retention`, kept with
 * the destruction records.
 *
 * Storage: one document per hold in the IAM document store's
 * `retention_policies` collection, next to the tenant policy: identical on
 * MongoDB, SQLite and Postgres, no schema of its own. An active hold is
 * `hold:<id>`; releasing it creates `hold-released:<id>` (who released it and
 * when) atomically, so concurrent releases make one; the request that created
 * it writes the audit row (stable id, once), marks the release as audited,
 * and only then removes the active one. So the engine reads only the active
 * set, which `MAX_ACTIVE_HOLDS` keeps small, however many holds were released
 * over the years; a release that stops half-way leaves the hold in force, and
 * retrying it completes it.
 *
 * Not covered yet: holds on one user, conversation or record (with DSAR), and
 * the deleters outside the engine (`isHeld` is for them; see the guide).
 */

import { randomUUID } from 'node:crypto';
import { getCache } from '@/lib/core/cache';
import type { DatabaseProvider } from '@/lib/database';
import { RETENTION_CLASS_IDS, isRetentionClassId, type RetentionClassId } from './classes';

const COLLECTION = 'retention_policies' as const;
const ACTIVE = 'hold:';
const RELEASED = 'hold-released:';
/** Read limit of each set: far above MAX_ACTIVE_HOLDS, so the active set is always read whole. */
const LIST_LIMIT = 1000;
/** More active holds than this is a mistake (a hold per conversation), not a legal matter. */
export const MAX_ACTIVE_HOLDS = 100;
const PROJECT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const HOLD_ID_RE = /^[A-Za-z0-9-]{1,64}$/;

export type HoldScope = { kind: 'tenant' } | { kind: 'project'; projectId: string };
export type HoldOrigin = 'tenant' | 'operator';

export interface RetentionHold {
  id: string;
  name: string;
  scope: HoldScope;
  classes: RetentionClassId[] | 'all';
  reason: string | null;
  /** A case or ticket reference. */
  ref: string | null;
  origin: HoldOrigin;
  placedBy: string | null;
  placedAt: string;
  releasedBy: string | null;
  releasedAt: string | null;
}

export interface HoldInput {
  name: string;
  scope: HoldScope;
  classes: RetentionClassId[] | 'all';
  reason: string | null;
  ref: string | null;
}

export class RetentionHoldError extends Error {
  constructor(message: string, readonly status: 400 | 403 | 404 | 409 = 400) {
    super(message);
    this.name = 'RetentionHoldError';
  }
}

function text(value: unknown, field: string, max: number, required: boolean): string | null {
  if (value === undefined || value === null || value === '') {
    if (required) throw new RetentionHoldError(`${field} is required`);
    return null;
  }
  if (typeof value !== 'string' || value.trim() === '' || value.length > max) {
    throw new RetentionHoldError(`${field} must be text of at most ${max} characters`);
  }
  return value.trim();
}

/** Validates a hold from a request or the operator script. */
export function parseHoldInput(body: unknown): HoldInput {
  const raw = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const name = text(raw.name, 'name', 120, true) as string;

  const scopeRaw = (raw.scope && typeof raw.scope === 'object' ? raw.scope : {}) as Record<string, unknown>;
  let scope: HoldScope;
  if (scopeRaw.kind === 'tenant') {
    scope = { kind: 'tenant' };
  } else if (scopeRaw.kind === 'project') {
    if (typeof scopeRaw.projectId !== 'string' || !PROJECT_ID_RE.test(scopeRaw.projectId)) {
      throw new RetentionHoldError('scope.projectId must be a project id');
    }
    scope = { kind: 'project', projectId: scopeRaw.projectId };
  } else {
    throw new RetentionHoldError('scope.kind must be "tenant" or "project"');
  }

  let classes: HoldInput['classes'];
  if (raw.classes === undefined || raw.classes === 'all') {
    classes = 'all';
  } else if (Array.isArray(raw.classes) && raw.classes.length > 0 && raw.classes.every(isRetentionClassId)) {
    classes = RETENTION_CLASS_IDS.filter((id) => (raw.classes as unknown[]).includes(id));
  } else {
    throw new RetentionHoldError('classes must be "all" or a non-empty list of retention classes');
  }

  return { name, scope, classes, reason: text(raw.reason, 'reason', 2000, false), ref: text(raw.ref, 'ref', 200, false) };
}

function fromStored(id: string, data: Record<string, unknown>): RetentionHold | null {
  const scope = data.scope as HoldScope | undefined;
  if (!scope || (scope.kind !== 'tenant' && scope.kind !== 'project')) return null;
  const classes = data.classes === 'all'
    ? 'all'
    : (Array.isArray(data.classes) ? data.classes.filter(isRetentionClassId) : []);
  return {
    id: id.slice(id.startsWith(RELEASED) ? RELEASED.length : ACTIVE.length),
    name: String(data.name ?? ''),
    scope: scope.kind === 'project' ? { kind: 'project', projectId: String(scope.projectId) } : { kind: 'tenant' },
    // A hold whose classes all became unknown still holds everything: never fail open.
    classes: classes === 'all' || classes.length === 0 ? 'all' : classes,
    reason: typeof data.reason === 'string' ? data.reason : null,
    ref: typeof data.ref === 'string' ? data.ref : null,
    origin: data.origin === 'operator' ? 'operator' : 'tenant',
    placedBy: typeof data.placedBy === 'string' ? data.placedBy : null,
    placedAt: String(data.placedAt ?? ''),
    releasedBy: typeof data.releasedBy === 'string' ? data.releasedBy : null,
    releasedAt: typeof data.releasedAt === 'string' ? data.releasedAt : null,
  };
}

/** The stored document: the hold without its id (the id is the document's). */
function toStored(hold: RetentionHold): Record<string, unknown> {
  const data: Record<string, unknown> = { ...hold };
  delete data.id;
  return data;
}

async function readSet(db: DatabaseProvider, prefix: string): Promise<RetentionHold[]> {
  const docs = await db.iamDocList(COLLECTION, { idPrefix: prefix, limit: LIST_LIMIT });
  return docs.map((doc) => fromStored(doc.id, doc.data)).filter((hold): hold is RetentionHold => hold !== null);
}

/** The holds in force: what the engine must leave alone. A document under `hold:` is in force, whatever it says. */
export async function activeHolds(db: DatabaseProvider): Promise<RetentionHold[]> {
  return (await readSet(db, ACTIVE)).map((hold) => ({ ...hold, releasedBy: null, releasedAt: null }));
}

/**
 * Every hold of the bound tenant, the newest first: the active ones and (up to the read limit) the released ones.
 * A hold found in both sets (a release that stopped half-way) is listed as in force, as the engine treats it.
 */
export async function listHolds(db: DatabaseProvider): Promise<RetentionHold[]> {
  const active = await activeHolds(db);
  const activeIds = new Set(active.map((hold) => hold.id));
  const released = (await readSet(db, RELEASED)).filter((hold) => !activeIds.has(hold.id));
  return [...active, ...released].sort((a, b) => b.placedAt.localeCompare(a.placedAt));
}

/** What a destruction record says about a hold in force. */
export type HoldRef = Pick<RetentionHold, 'id' | 'name' | 'scope' | 'classes' | 'origin'>;

export function holdRef(hold: RetentionHold): HoldRef {
  return { id: hold.id, name: hold.name, scope: hold.scope, classes: hold.classes, origin: hold.origin };
}

export function holdCovers(hold: RetentionHold, cls: RetentionClassId): boolean {
  return hold.releasedAt === null && (hold.classes === 'all' || hold.classes.includes(cls));
}

/**
 * Whether a deleter outside the engine must leave rows alone. `classes`: what the delete destroys (a row with
 * content destroys `content` too). In a project-scoped collection a project hold holds that project's rows only
 * (not the rows without a project); in a collection without projects (`projectScoped: false`) every project hold
 * counts, because its rows cannot be told apart.
 */
export function isHeld(
  holds: RetentionHold[],
  classes: RetentionClassId | RetentionClassId[],
  row: { projectId?: string | null; projectScoped: boolean },
): boolean {
  const list = Array.isArray(classes) ? classes : [classes];
  return holds.some((hold) => {
    if (!list.some((cls) => holdCovers(hold, cls))) return false;
    if (hold.scope.kind === 'tenant') return true;
    if (!row.projectScoped) return true;
    return Boolean(row.projectId) && row.projectId === hold.scope.projectId;
  });
}

/**
 * The id the audit row of a hold's release carries (`requestId`). A hold is released once, so the id is stable
 * across the retries of a release that failed part-way: a retry looks for it before writing the row.
 */
export function holdReleaseAuditId(id: string): string {
  return `retention-hold-release:${id}`;
}

/** How far before the release time a recovery looks for its audit row (clock differences between nodes). */
const RELEASE_AUDIT_LOOKBACK_MS = 86_400_000;
/**
 * How long the request that wrote a release down has to record it (the audit row, then the mark). A release still
 * unrecorded after this was left half-way (that request failed or died), and another request may finish it.
 */
export const RELEASE_LEASE_MS = 30_000;
/** How long a concurrent request waits for the release in progress to be recorded, and how often it looks. */
const RELEASE_WAIT_MS = 3_000;
const RELEASE_POLL_MS = 100;
const RELEASE_LOCK_TTL_SECONDS = 60;

const inProgress = () => new RetentionHoldError('The hold is being released: try again in a minute', 409);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function markAudited(db: DatabaseProvider, released: RetentionHold, now: Date): Promise<void> {
  await db.iamDocPut(COLLECTION, `${RELEASED}${released.id}`, { ...toStored(released), auditedAt: now.toISOString() });
}

/**
 * Records a written-down release: its audit row, then the mark. The request that wrote the release down records it at
 * once; another one only past RELEASE_LEASE_MS (that request failed or died). Recordings of one hold run one at a time
 * (the cluster lock), and each looks for the row by its stable id before writing it, so the row is stored once, even
 * when a slow first recording and a recovery meet.
 */
async function recordRelease(db: DatabaseProvider, tenantId: string, released: RetentionHold, now: Date): Promise<void> {
  const cache = await getCache();
  const key = `retention:hold-release:${tenantId}:${released.id}`;
  const token = await cache.acquireLock(key, RELEASE_LOCK_TTL_SECONDS);
  if (!token) throw inProgress();
  try {
    // Another recording may have finished while this one waited for the lock.
    const doc = await db.iamDocGet(COLLECTION, `${RELEASED}${released.id}`);
    if (typeof doc?.data.auditedAt === 'string') return;
    const auditId = holdReleaseAuditId(released.id);
    const stored = await db.countAuditLogs({
      requestId: auditId,
      service: 'retention',
      from: new Date(Date.parse(released.releasedAt as string) - RELEASE_AUDIT_LOOKBACK_MS),
    });
    if (!stored) await writeHoldAudit(db, tenantId, 'retention.hold.released', released, released.releasedBy, auditId);
    await markAudited(db, released, now);
  } finally {
    await cache.releaseLock(key, token).catch(() => undefined);
  }
}

async function writeHoldAudit(
  db: DatabaseProvider,
  tenantId: string,
  event: 'retention.hold.placed' | 'retention.hold.released',
  hold: RetentionHold,
  actor: string | null,
  requestId?: string,
): Promise<void> {
  await db.createAuditLog({
    tenantId,
    ...(requestId ? { requestId } : {}),
    actorType: hold.origin === 'operator' || !actor ? 'system' : 'user',
    ...(actor && hold.origin === 'tenant' ? { actorEmail: actor } : {}),
    service: 'retention',
    action: 'admin',
    event,
    outcome: 'success',
    resourceType: 'retention_hold',
    resourceId: hold.id,
    metadata: {
      hold: { ...holdRef(hold), ref: hold.ref },
      ...(hold.origin === 'operator' && actor ? { operator: actor } : {}),
    },
  });
}

export async function placeHold(
  db: DatabaseProvider,
  tenantId: string,
  input: HoldInput,
  actor: string | null,
  origin: HoldOrigin,
  now = new Date(),
): Promise<RetentionHold> {
  if (input.scope.kind === 'project') {
    // A hold on a mistyped project would hold nothing and look as if it held.
    const project = await db.findProjectById(input.scope.projectId);
    if (!project || String(project.tenantId) !== tenantId) {
      throw new RetentionHoldError('scope.projectId is not a project of this workspace');
    }
  }
  if ((await activeHolds(db)).length >= MAX_ACTIVE_HOLDS) {
    throw new RetentionHoldError(`At most ${MAX_ACTIVE_HOLDS} holds can be active at once`, 409);
  }
  const hold: RetentionHold = {
    id: randomUUID(),
    ...input,
    origin,
    placedBy: actor,
    placedAt: now.toISOString(),
    releasedBy: null,
    releasedAt: null,
  };
  await db.iamDocPut(COLLECTION, `${ACTIVE}${hold.id}`, toStored(hold));
  // Two placements at once can both pass the count above. The one that finds the set over the cap after its own
  // write takes its hold back, so the cap holds (both may be refused; a retry then succeeds).
  if ((await activeHolds(db)).length > MAX_ACTIVE_HOLDS) {
    await db.iamDocDelete(COLLECTION, `${ACTIVE}${hold.id}`);
    throw new RetentionHoldError(`At most ${MAX_ACTIVE_HOLDS} holds can be active at once`, 409);
  }
  await writeHoldAudit(db, tenantId, 'retention.hold.placed', hold, actor);
  return hold;
}

/** Releases an active hold. Through the API (`origin: 'tenant'`) an operator hold cannot be released. */
export async function releaseHold(
  db: DatabaseProvider,
  tenantId: string,
  id: string,
  actor: string | null,
  by: HoldOrigin,
  now = new Date(),
): Promise<RetentionHold> {
  if (!HOLD_ID_RE.test(id)) throw new RetentionHoldError('Hold not found', 404);
  const doc = await db.iamDocGet(COLLECTION, `${ACTIVE}${id}`);
  const hold = doc ? fromStored(doc.id, doc.data) : null;
  if (!hold) {
    if (await db.iamDocGet(COLLECTION, `${RELEASED}${id}`)) throw new RetentionHoldError('The hold is already released', 409);
    throw new RetentionHoldError('Hold not found', 404);
  }
  if (hold.origin === 'operator' && by !== 'operator') {
    throw new RetentionHoldError('The platform operator placed this hold; only the operator can release it', 403);
  }
  // A release happens once, whoever asks and however many ask at the same time. Protection goes last:
  //   1. the release is written down (who and when) by an atomic create: of concurrent requests exactly one writes
  //      it, and every other one, then or later, takes that one's actor and time;
  //   2. the request that wrote it records it (recordRelease): the audit row (stable id, holdReleaseAuditId), then
  //      the mark that it is audited;
  //   3. the active hold is removed, only once the release is recorded.
  // Another request meanwhile waits for the record (up to RELEASE_WAIT_MS) and answers the same release, or 409 while
  // it is still in progress. A release left half-way (failed, or its request died) keeps the hold in force; past
  // RELEASE_LEASE_MS a retry records it and completes it, with one audit row.
  const intent: RetentionHold = { ...hold, releasedBy: actor, releasedAt: now.toISOString() };
  if (await db.iamDocCreate(COLLECTION, `${RELEASED}${id}`, toStored(intent))) {
    await recordRelease(db, tenantId, intent, now);
    await db.iamDocDelete(COLLECTION, `${ACTIVE}${id}`);
    return intent;
  }

  const waitUntil = Date.now() + RELEASE_WAIT_MS;
  for (;;) {
    const doc = await db.iamDocGet(COLLECTION, `${RELEASED}${id}`);
    const first = doc ? fromStored(doc.id, doc.data) : null;
    if (!doc || !first?.releasedAt) throw inProgress();
    const released: RetentionHold = { ...hold, releasedBy: first.releasedBy, releasedAt: first.releasedAt };
    if (typeof doc.data.auditedAt !== 'string') {
      if (now.getTime() - Date.parse(first.releasedAt) >= RELEASE_LEASE_MS) {
        await recordRelease(db, tenantId, released, now);
      } else {
        if (Date.now() >= waitUntil) throw inProgress();
        await sleep(RELEASE_POLL_MS);
        continue;
      }
    }
    await db.iamDocDelete(COLLECTION, `${ACTIVE}${id}`);
    return released;
  }
}
