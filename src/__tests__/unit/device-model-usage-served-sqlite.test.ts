/**
 * Personal-device models: who answered a call (`served` / `servedFor`) on a REAL SQLite provider: migration 13 columns,
 * the round trip, and `includeServedFor` listing.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { SQLiteProvider } from '@/lib/database/sqlite.provider';
import type { ServedInfo } from '@/enterprise/device-models';

let tmpDir = '';
let db: SQLiteProvider;

const row = (requestId: string, modelKey: string, extra: Record<string, unknown> = {}) => ({
  tenantId: 't1',
  projectId: 'p1',
  modelKey,
  requestId,
  route: 'chat.completions',
  status: 'success' as const,
  providerRequest: {},
  providerResponse: {},
  inputTokens: 1,
  outputTokens: 1,
  totalTokens: 2,
  ...extra,
});

beforeAll(async () => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'cognipeer-served-'));
  db = new SQLiteProvider(tmpDir, 'served_main');
  await db.connect();
  await db.switchToTenant('served_tenant');
});

afterAll(async () => {
  await db.disconnect();
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

describe('model usage `served` (sqlite)', () => {
  it('tenant migration 13 adds the columns and the servedFor index', () => {
    const file = new Database(path.join(tmpDir, 'served_tenant.db'), { readonly: true });
    const columns = (file.prepare('PRAGMA table_info(model_usage_logs)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(columns).toEqual(expect.arrayContaining(['served', 'servedFor']));
    const indexes = (file.prepare('PRAGMA index_list(model_usage_logs)').all() as Array<{ name: string }>).map((i) => i.name);
    expect(indexes).toContain('idx_model_usage_servedFor');
    const versions = (file.prepare('SELECT version, name FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name: string }>);
    expect(versions).toContainEqual({ version: 13, name: 'model-usage-served' });
    file.close();
  });

  it('round-trips served and servedFor, and leaves them unset on rows without them', async () => {
    const served: ServedInfo = {
      route: 'fallback',
      forModelKey: 'mac-apple-fm',
      reason: 'offline',
      attempts: [{ deviceId: 'd1', outcome: 'unavailable', code: 'offline' }],
    };
    await db.createModelUsageLog(row('r-fallback', 'gpt-4o', { served, servedFor: 'mac-apple-fm' }));
    await db.createModelUsageLog(row('r-plain', 'gpt-4o'));

    const logs = await db.listModelUsageLogs('gpt-4o', {}, 'p1');
    const fallback = logs.find((l) => l.requestId === 'r-fallback');
    const plain = logs.find((l) => l.requestId === 'r-plain');
    expect(fallback?.served).toEqual(served);
    expect(fallback?.servedFor).toBe('mac-apple-fm');
    expect(plain?.served).toBeUndefined();
    expect(plain?.servedFor).toBeUndefined();
  });

  it('includeServedFor lists the device model\'s own rows and the rows a fallback wrote for it', async () => {
    await db.createModelUsageLog(row('r-device', 'mac-apple-fm', { served: { route: 'device', deviceId: 'd1', attempt: 1 } }));
    await db.createModelUsageLog(row('r-other', 'claude'));

    const own = await db.listModelUsageLogs('mac-apple-fm', {}, 'p1');
    expect(own.map((l) => l.requestId)).toEqual(['r-device']);

    const withFallback = await db.listModelUsageLogs('mac-apple-fm', { includeServedFor: true }, 'p1');
    expect(withFallback.map((l) => l.requestId).sort()).toEqual(['r-device', 'r-fallback']);
    expect(withFallback.find((l) => l.requestId === 'r-device')?.served).toMatchObject({ route: 'device', deviceId: 'd1' });
  });
});
