/**
 * Paging through a list sorted by a date that several rows share. Without a tie-break PostgreSQL may order the tied
 * rows differently for each page when its plan sorts them (a top-N sort is not stable), so a row repeated on one page
 * went missing from another (QA saw it on the portal conversation list). The Postgres lists that page with OFFSET
 * break ties on `rowid` (insertion order, newest first), which makes the order a guarantee whatever the plan.
 *
 * This is the contract: every row once, and on Postgres newest first among the tied ones. On these small fixtures
 * Postgres reads the rows through an index, already in that order, so the test does not reproduce a sorting plan.
 *
 * The clock is frozen so every row gets the same timestamp. MongoDB is left out: it documents the order of tied
 * values as undefined (its pages repeat and drop tied rows here), so its pages carry no such promise.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DatabaseProvider } from '@/lib/database';
import { describeForEachProvider, parityKindOf } from './db-parity.helper';

const ROWS = 10;
const PAGE = 3;

/** The parity helper tags only its Postgres providers; MongoDB is told by its class. */
const isMongo = (db: DatabaseProvider) => db.constructor.name === 'MongoDBProvider';

async function tenantOf(db: DatabaseProvider): Promise<string> {
  const slug = `ties-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const dbName = `tenant_${slug.replace(/-/g, '_')}`;
  const tenant = await db.createTenant({ companyName: 'Ties', slug, dbName, licenseType: 'FREE', ownerId: 'owner-1' });
  await db.switchToTenant(dbName);
  return String(tenant._id);
}

async function pages<T>(read: (skip: number) => Promise<T[]>): Promise<T[]> {
  const all: T[] = [];
  for (let skip = 0; skip < ROWS + PAGE; skip += PAGE) all.push(...await read(skip));
  return all;
}

describeForEachProvider('Paging through rows that share a timestamp', (getDb) => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-14T12:00:00.000Z') });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('audit logs: every row once, newest first among the tied ones', async () => {
    const db: DatabaseProvider = getDb();
    if (isMongo(db)) return;
    const tenantId = await tenantOf(db);
    const created: string[] = [];
    for (let i = 0; i < ROWS; i += 1) {
      const log = await db.createAuditLog({
        tenantId, actorType: 'system', service: 'audit', action: 'read', event: `event-${i}`, outcome: 'success',
      } as never);
      created.push(String(log._id));
    }

    const seen = await pages(async (skip) => (await db.listAuditLogs({ limit: PAGE, skip })).map((log) => String(log._id)));
    expect([...seen].sort()).toEqual([...created].sort());
    if (parityKindOf(db) === 'postgres') expect(seen).toEqual([...created].reverse());
  });

  it('model usage logs: every row once', async () => {
    const db: DatabaseProvider = getDb();
    if (isMongo(db)) return;
    const tenantId = await tenantOf(db);
    const created: string[] = [];
    for (let i = 0; i < ROWS; i += 1) {
      const log = await db.createModelUsageLog({
        tenantId, projectId: 'p1', modelKey: 'm1', requestId: `r-${i}`, route: 'chat.completions', status: 'success',
        providerRequest: {}, providerResponse: {}, inputTokens: 1, outputTokens: 1, totalTokens: 2,
      } as never);
      created.push(String(log._id));
    }

    const seen = await pages(async (skip) => (await db.listModelUsageLogs('m1', { limit: PAGE, skip }, 'p1')).map((log) => String(log._id)));
    expect([...seen].sort()).toEqual([...created].sort());
    if (parityKindOf(db) === 'postgres') expect(seen).toEqual([...created].reverse());
  });
});
