/**
 * usage rollup buffer → flush → usage_daily end-to-end (SQLite-backed).
 *
 * recordUsageEvent resolves attribution from the request-context ALS and
 * buffers increments; flushUsageRollup upserts them per tenant. This test
 * drives the real chain with a temp SQLite provider behind getDatabase().
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import type { SQLiteProvider } from '@/lib/database/sqlite.provider';
import { openTestDatabase, type TestDatabase } from '@/__tests__/helpers/testDatabase';

let provider: SQLiteProvider;
let databaseDown = false;

vi.mock('@/lib/database', async () => {
  const actual = await vi.importActual<typeof import('@/lib/database')>('@/lib/database');
  const getDb = async () => {
    if (databaseDown) throw new Error('database unavailable');
    return provider;
  };
  return {
    ...actual,
    getDatabase: getDb,
    runWithTenantScope: async (tenantDbName: string, fn: (db: SQLiteProvider) => unknown) => {
      const db = await getDb();
      return db.runWithTenant(tenantDbName, () => fn(db));
    },
  };
});

import { runWithRequestContext } from '@/lib/core/requestContext';
import { recordUsageEvent } from '@/lib/services/usage/usageEvents';
import { flushUsageRollup } from '@/lib/services/usage/usageRollup';

const TENANT_DB = 'tenant_rollup_test';
let testDb: TestDatabase<SQLiteProvider>;

beforeAll(async () => {
  testDb = await openTestDatabase<SQLiteProvider>();
  provider = testDb.db;
  await provider.createTenant({
    companyName: 'Rollup Co',
    slug: 'rollup',
    dbName: TENANT_DB,
    licenseType: 'FREE',
    ownerId: 'pending',
  });
  await provider.switchToTenant(TENANT_DB);
});

afterAll(async () => {
  await testDb.close();
});

describe('usage rollup end-to-end', () => {
  it('buffers events with ALS attribution and flushes them into usage_daily', async () => {
    runWithRequestContext(
      {
        requestId: 'req-1',
        tenantId: 't-1',
        userId: 'user-7',
        apiTokenId: 'tok-7',
        actorType: 'api_token',
        source: 'api',
        projectId: 'proj-7',
      },
      () => {
        for (let i = 0; i < 3; i++) {
          const attribution = recordUsageEvent({
            tenantDbName: TENANT_DB,
            tenantId: 't-1',
            service: 'models',
            refKey: 'gpt-4o',
            status: i === 2 ? 'error' : 'success',
            latencyMs: 100,
            inputTokens: 10,
            outputTokens: 5,
            cachedWriteTokens: 4,
            totalTokens: 15,
            costUsd: 0.01,
            units: { toolCalls: 1 },
          });
          expect(attribution.userId).toBe('user-7');
          expect(attribution.apiTokenId).toBe('tok-7');
          expect(attribution.actorType).toBe('api_token');
        }
      },
    );

    await flushUsageRollup();

    await provider.switchToTenant(TENANT_DB);
    const rows = await provider.listUsageDaily({ userId: 'user-7' });
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row.apiTokenId).toBe('tok-7');
    expect(row.projectId).toBe('proj-7');
    expect(row.source).toBe('api');
    expect(row.service).toBe('models');
    expect(row.refKey).toBe('gpt-4o');
    expect(row.requests).toBe(3);
    expect(row.errors).toBe(1);
    expect(row.cachedWriteTokens).toBe(12);
    expect(row.totalTokens).toBe(45);
    expect(row.costUsd).toBeCloseTo(0.03, 10);
    expect(row.latencyMsSum).toBe(300);
    expect(row.latencyCount).toBe(3);
    expect(row.units).toMatchObject({ toolCalls: 3 });
    expect(row.day).toBe(new Date().toISOString().slice(0, 10));
  });

  it('attributes system work when no request context is open', async () => {
    recordUsageEvent({
      tenantDbName: TENANT_DB,
      tenantId: 't-1',
      projectId: 'proj-7',
      service: 'sandbox',
      refKey: 'tmpl-1',
      status: 'success',
      units: { runtimeMinutes: 12 },
      attribution: { userId: 'owner-1', actorType: 'system' },
    });

    await flushUsageRollup();

    await provider.switchToTenant(TENANT_DB);
    const rows = await provider.listUsageDaily({ service: 'sandbox' });
    expect(rows).toHaveLength(1);
    expect(rows[0].userId).toBe('owner-1');
    expect(rows[0].apiTokenId).toBe('');
    expect(rows[0].source).toBe('system');
    expect(rows[0].units).toMatchObject({ runtimeMinutes: 12 });
  });

  it('counts an event on the UTC day it occurred, and on today when that instant is unusable', async () => {
    const base = { tenantDbName: TENANT_DB, tenantId: 't-1', service: 'occurred', status: 'success' as const };
    recordUsageEvent({ ...base, refKey: 'past', occurredAt: '2026-03-04T23:59:59.000Z' });
    recordUsageEvent({ ...base, refKey: 'past', occurredAt: new Date('2026-03-04T00:00:00.000Z') });
    recordUsageEvent({ ...base, refKey: 'bad', occurredAt: 'not a date' });

    await flushUsageRollup();

    await provider.switchToTenant(TENANT_DB);
    const rows = await provider.listUsageDaily({ service: 'occurred' });
    expect(rows.find((r) => r.refKey === 'past')).toMatchObject({ day: '2026-03-04', requests: 2 });
    expect(rows.find((r) => r.refKey === 'bad')?.day).toBe(new Date().toISOString().slice(0, 10));
  });

  it('keeps the rows buffered when the database is unavailable and writes them on the next flush', async () => {
    recordUsageEvent({
      tenantDbName: TENANT_DB,
      tenantId: 't-1',
      projectId: 'proj-7',
      service: 'crawler',
      refKey: 'crawl-1',
      status: 'success',
      attribution: { userId: 'owner-2', actorType: 'system' },
    });

    databaseDown = true;
    try {
      await expect(flushUsageRollup()).resolves.toBeUndefined();
    } finally {
      databaseDown = false;
    }

    await flushUsageRollup();

    await provider.switchToTenant(TENANT_DB);
    const rows = await provider.listUsageDaily({ service: 'crawler' });
    expect(rows).toHaveLength(1);
    expect(rows[0].requests).toBe(1);
  });
});
