/**
 * The audit log list and a model's usage log list page by `createdAt`, newest first, and rows written in the same
 * millisecond tie. Without a second sort key a database may order the tied rows differently for each page, so paging
 * (the audit export and the usage snapshot scan read every page) repeats one row and skips another. Both lists sort
 * by (createdAt, id), both descending: with every timestamp tied, the pages follow the ids, on every provider.
 */

import { afterEach, expect, it, vi } from 'vitest';
import type { DatabaseProvider } from '@/lib/database';
import { describeForEachProvider } from './db-parity.helper';

const TIED = new Date('2026-11-01T10:00:00.000Z');
const COUNT = 10;
const PAGE = 3;

/** Every page of a list, `PAGE` rows at a time, as one list of ids. */
async function allPages(list: (skip: number) => Promise<Array<{ _id?: unknown }>>): Promise<string[]> {
  const ids: string[] = [];
  for (let skip = 0; skip < COUNT + PAGE; skip += PAGE) ids.push(...(await list(skip)).map((row) => String(row._id)));
  return ids;
}

const descending = (ids: string[]) => [...ids].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));

describeForEachProvider('audit and usage log lists: rows written in the same millisecond', (getDb) => {
  afterEach(() => vi.useRealTimers());

  /** A new tenant, bound; returns its id. */
  async function newTenant(db: DatabaseProvider): Promise<string> {
    const slug = `ties-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const dbName = `tenant_${slug.replace(/-/g, '_')}`;
    const tenant = await db.createTenant({ companyName: 'Ties', slug, dbName, licenseType: 'FREE', ownerId: 'o' });
    await db.switchToTenant(dbName);
    return String(tenant._id);
  }

  /** Runs `write` COUNT times at one fixed instant; returns the ids written. */
  async function atOneInstant(write: (index: number) => Promise<{ _id?: unknown }>): Promise<string[]> {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(TIED);
    const ids: string[] = [];
    try {
      for (let index = 0; index < COUNT; index += 1) ids.push(String((await write(index))._id));
    } finally {
      vi.useRealTimers();
    }
    return ids;
  }

  function auditLog(tenantId: string, service: string, index: number) {
    return {
      tenantId, actorType: 'user' as const, actorUserId: 'u1', service, action: 'write' as const,
      event: `${service}.event.${index}`, outcome: 'success' as const, method: 'POST', path: `/api/${service}`,
    };
  }

  it('the audit log list pages through tied rows once each, by id', async () => {
    const db = getDb();
    const tenantId = await newTenant(db);
    const ids = await atOneInstant((index) => db.createAuditLog(auditLog(tenantId, 'models', index)));
    const seen = await allPages((skip) => db.listAuditLogs({ limit: PAGE, skip }));
    expect(seen).toEqual(descending(ids));
  });

  it('a filtered audit log list (one service) pages through its tied rows once each, by id', async () => {
    const db = getDb();
    const tenantId = await newTenant(db);
    // Rows of another service at the same instant, between them: the filter must not change the order of the rest.
    const written = await atOneInstant(async (index) => {
      await db.createAuditLog(auditLog(tenantId, 'agents', index));
      return db.createAuditLog(auditLog(tenantId, 'retention', index));
    });
    const seen = await allPages((skip) => db.listAuditLogs({ service: 'retention', limit: PAGE, skip }));
    expect(seen).toEqual(descending(written));
  });

  it("a model's usage log list pages through tied rows once each, by id", async () => {
    const db = getDb();
    const tenantId = await newTenant(db);
    const ids = await atOneInstant((index) => db.createModelUsageLog({
      tenantId, projectId: 'proj-1', modelKey: 'gpt-4o', requestId: `req-${index}`, route: 'chat.completions',
      status: 'success', providerRequest: {}, providerResponse: {}, inputTokens: 1, outputTokens: 1, totalTokens: 2,
    }));
    const seen = await allPages((skip) => db.listModelUsageLogs('gpt-4o', { limit: PAGE, skip }, 'proj-1'));
    expect(seen).toEqual(descending(ids));
  });
});
