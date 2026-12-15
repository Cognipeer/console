/**
 * Who answered a call of a personal-device model (`served` / `servedFor` on the model usage rows), on every provider:
 * the round trip, rows written without them read back without them (MongoDB must not turn them into null), and
 * `includeServedFor` adding the rows a fallback wrote for the device model.
 */

import { expect, it } from 'vitest';
import type { DatabaseProvider } from '@/lib/database';
import type { ServedInfo } from '@/enterprise/device-models';
import { describeForEachProvider } from './db-parity.helper';

const DEVICE_MODEL = 'mac-apple-fm';

const row = (tenantId: string, requestId: string, modelKey: string, extra: Record<string, unknown> = {}) => ({
  tenantId,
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

describeForEachProvider('model usage rows: who answered (served, servedFor)', (getDb) => {
  /** A new tenant, bound; returns its id. */
  async function newTenant(db: DatabaseProvider): Promise<string> {
    const slug = `served-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const dbName = `tenant_${slug.replace(/-/g, '_')}`;
    const tenant = await db.createTenant({ companyName: 'Served', slug, dbName, licenseType: 'FREE', ownerId: 'o' });
    await db.switchToTenant(dbName);
    return String(tenant._id);
  }

  it('round-trips served and servedFor, and reads rows without them back without them', async () => {
    const db = getDb();
    const tenantId = await newTenant(db);
    const served: ServedInfo = {
      route: 'fallback',
      forModelKey: DEVICE_MODEL,
      reason: 'offline',
      attempts: [{ deviceId: 'd1', outcome: 'unavailable', code: 'offline' }],
    };
    await db.createModelUsageLog(row(tenantId, 'r-fallback', 'gpt-4o', { served, servedFor: DEVICE_MODEL }));
    await db.createModelUsageLog(row(tenantId, 'r-plain', 'gpt-4o'));

    const logs = await db.listModelUsageLogs('gpt-4o', {}, 'p1');
    const fallback = logs.find((l) => l.requestId === 'r-fallback');
    const plain = logs.find((l) => l.requestId === 'r-plain');
    expect(fallback?.served).toEqual(served);
    expect(fallback?.servedFor).toBe(DEVICE_MODEL);
    expect(plain?.served).toBeUndefined();
    expect(plain?.servedFor).toBeUndefined();
  });

  it('includeServedFor lists the device model\'s own rows and the rows a fallback wrote for it', async () => {
    const db = getDb();
    const tenantId = await newTenant(db);
    await db.createModelUsageLog(row(tenantId, 'r-device', DEVICE_MODEL, { served: { route: 'device', deviceId: 'd1', attempt: 1 } }));
    await db.createModelUsageLog(row(tenantId, 'r-fallback', 'gpt-4o', {
      served: { route: 'fallback', forModelKey: DEVICE_MODEL, reason: 'busy' },
      servedFor: DEVICE_MODEL,
    }));
    await db.createModelUsageLog(row(tenantId, 'r-other', 'claude'));

    const own = await db.listModelUsageLogs(DEVICE_MODEL, {}, 'p1');
    expect(own.map((l) => l.requestId)).toEqual(['r-device']);

    const withFallback = await db.listModelUsageLogs(DEVICE_MODEL, { includeServedFor: true }, 'p1');
    expect(withFallback.map((l) => l.requestId).sort()).toEqual(['r-device', 'r-fallback']);
    expect(withFallback.find((l) => l.requestId === 'r-device')?.served).toMatchObject({ route: 'device', deviceId: 'd1' });
  });
});
