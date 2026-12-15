/**
 * Closed tenants (offboarding, src/lib/tenancy/offboarding): a tenant being purged or deleted is never read or written
 * again, by a request, a job or a schedule.
 *
 * Every provider calls `assertTenantOpen` before it binds a tenant database (`switchToTenant`, `runWithTenant`), so
 * nothing re-creates what the purge removed: MongoDB creates a database on its first write, SQLite a file on its first
 * open. The set of closed databases is process-local. The offboarding job adds a tenant on the node that closes it;
 * every node reloads the set from the main database at boot and every minute (`startClosedTenantRefresh`). The purge
 * waits a quiet period after closing the tenant, longer than that reload, before it deletes anything.
 *
 * Code that bound the tenant before it closed (a job, a long request) keeps its handle, so binding is not the only
 * gate: every write to a tenant database checks the set too (`isTenantWriteRefused`), when it runs. MongoDB and SQLite
 * hand out every tenant handle from `getTenantDb()` as a view whose writes check it (`tenantWriteGate`): a collection or
 * a statement taken while the tenant was open and written through after it closed is refused as well. PostgreSQL
 * checks each statement in `PgDatabase.query`, where every one runs. Reads go on. So once a node has the tenant in its
 * set (a minute at most), nothing it runs adds a row the purge would have to count, and the purge (`runAsTenantPurge`)
 * is the only writer left. The check is a lookup in this set.
 *
 * The server arms the guard before anything binds a tenant (`armTenantClosureGuard`): until the set has been read once,
 * every tenant binding is refused as unavailable, so a node that cannot read it does not serve a closed tenant. Closing
 * is final (a cancelled offboarding never reached `purging`), so the set only grows: a reload adds what it read, and a
 * slow reload that started before a local close cannot take that close back. Scripts and tests that never arm the guard
 * bind tenants as before.
 *
 * Leaf module: no imports from the providers, which import it.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const closed = new Set<string>();
/** The tenant database the offboarding purge works on: the one binding a closed tenant allows. */
const purgeScope = new AsyncLocalStorage<string>();
/** 'off': never armed (scripts, tests). 'loading': armed, the set not read yet. 'ready': read at least once. */
let guard: 'off' | 'loading' | 'ready' = 'off';

/**
 * Thrown when code binds, or writes to, a closed tenant's database. 410: the workspace is gone, and the answer will
 * not change.
 */
export class TenantClosedError extends Error {
  readonly statusCode = 410;
  readonly code = 'tenant_closed';

  constructor() {
    super('This workspace has been closed.');
    this.name = 'TenantClosedError';
  }
}

/** Thrown when code binds a tenant database before this node has read the closed tenants. 503: try again shortly. */
export class TenantClosureUnavailableError extends Error {
  readonly statusCode = 503;
  readonly code = 'tenant_closure_unavailable';

  constructor() {
    super('The workspace state could not be read yet; try again shortly.');
    this.name = 'TenantClosureUnavailableError';
  }
}

export function isTenantDbClosed(tenantDbName: string): boolean {
  return closed.has(tenantDbName);
}

/**
 * Throws `TenantClosedError` when the database is closed, and `TenantClosureUnavailableError` while an armed guard has
 * not read the closed tenants yet; that tenant's purge is always allowed.
 */
export function assertTenantOpen(tenantDbName: string): void {
  if (purgeScope.getStore() === tenantDbName) return;
  if (guard === 'loading') throw new TenantClosureUnavailableError();
  if (closed.has(tenantDbName)) throw new TenantClosedError();
}

/**
 * True when a write to this tenant database must be refused (`TenantClosedError`): the tenant is closed and the caller is
 * not its purge. A set lookup for an open tenant, so the providers ask it on every write.
 */
export function isTenantWriteRefused(tenantDbName: string): boolean {
  return closed.has(tenantDbName) && purgeScope.getStore() !== tenantDbName;
}

export function markTenantDbClosed(tenantDbName: string): void {
  if (tenantDbName) closed.add(tenantDbName);
}

/** Adds what the main database says to the set. Nothing is removed: closing is final. */
export function addClosedTenantDbs(names: Iterable<string>): void {
  for (const name of names) if (name) closed.add(name);
}

/** Runs `fn` as the purge of one closed tenant: binding that tenant's database is allowed inside it. */
export function runAsTenantPurge<T>(tenantDbName: string, fn: () => Promise<T>): Promise<T> {
  return purgeScope.run(tenantDbName, fn);
}

/** From now on, no tenant binding until the closed tenants have been read once (the server, before it binds any). */
export function armTenantClosureGuard(): void {
  if (guard === 'off') guard = 'loading';
}

const REFRESH_MS = 60_000;
/** How soon a node that could not read the set yet tries again (it refuses every tenant binding meanwhile). */
const FIRST_LOAD_RETRY_MS = 5_000;
let refreshTimer: ReturnType<typeof setInterval> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let reloading: Promise<void> | null = null;

/**
 * Arms the guard and loads the closed tenants now and every minute; until a first load succeeds, every few seconds.
 * `load` lists the closed tenants' database names (the offboarding module passes a main-database read). One reload at
 * a time; a failed one keeps the set it had.
 */
export async function startClosedTenantRefresh(
  load: () => Promise<string[]>,
  onError: (error: unknown) => void,
): Promise<void> {
  armTenantClosureGuard();
  const reload = (): Promise<void> => {
    reloading ??= (async () => {
      try {
        addClosedTenantDbs(await load());
        guard = 'ready';
      } catch (error) {
        onError(error);
      } finally {
        reloading = null;
      }
    })();
    return reloading;
  };
  const retryUntilReady = () => {
    if (guard === 'ready' || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void reload().then(retryUntilReady);
    }, FIRST_LOAD_RETRY_MS);
    retryTimer.unref?.();
  };
  await reload();
  retryUntilReady();
  if (refreshTimer) return;
  refreshTimer = setInterval(() => { void reload(); }, REFRESH_MS);
  refreshTimer.unref?.();
}

/** Tests only: an empty set, the guard off, no timers. */
export function resetClosedTenantsForTests(): void {
  closed.clear();
  guard = 'off';
  if (refreshTimer) clearInterval(refreshTimer);
  if (retryTimer) clearTimeout(retryTimer);
  refreshTimer = null;
  retryTimer = null;
  reloading = null;
}
