/**
 * Readiness (src/server/readiness.ts, re-exported by bootstrap.ts): the process takes traffic once bootstrap finished
 * AND the tenant access check can answer. A hosted pod whose first read of the suspended tenants has not landed would
 * refuse every tenant, so `/api/health/ready` answers 503 and the load balancer keeps routing to the other pods; it
 * becomes ready when a later read lands.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/server/bootstrap', async () => ({ isApplicationReady: (await import('@/server/readiness')).isApplicationReady }));
vi.mock('@/lib/database', async () => {
  const { createMockDb } = await import('../helpers/db.mock');
  const db = createMockDb();
  return {
    getDatabase: vi.fn(async () => db),
    runWithTenantScope: async (_tenantDbName: string, fn: (d: unknown) => unknown) => fn(db),
  };
});

type Readiness = typeof import('@/server/readiness');
type Seam = typeof import('@/enterprise/tenant-access');

let readiness: Readiness;
let seam: Seam;

beforeEach(async () => {
  vi.resetModules();
  readiness = await import('@/server/readiness');
  seam = await import('@/enterprise/tenant-access');
});

afterEach(() => {
  seam.registerTenantSuspensionCheck(null);
});

describe('isApplicationReady', () => {
  it('is false until bootstrap finished; then true when no access check is registered (community, self-hosted)', () => {
    expect(readiness.isApplicationReady()).toBe(false);
    readiness.markApplicationReady();
    expect(seam.isTenantAccessReady()).toBe(true);
    expect(readiness.isApplicationReady()).toBe(true);
  });

  it('stays false while the registered access check cannot answer, and turns true when it can', () => {
    readiness.markApplicationReady();
    let loaded = false;
    seam.registerTenantSuspensionCheck(() => !loaded, () => !loaded, () => loaded);
    expect(seam.isTenantAccessReady()).toBe(false);
    expect(readiness.isApplicationReady()).toBe(false);
    loaded = true;
    expect(seam.isTenantAccessReady()).toBe(true);
    expect(readiness.isApplicationReady()).toBe(true);
  });

  it('a readiness probe that throws reads as not ready; a check without one is ready; unregistering clears it', () => {
    readiness.markApplicationReady();
    seam.registerTenantSuspensionCheck(() => false, null, () => { throw new Error('boom'); });
    expect(readiness.isApplicationReady()).toBe(false);
    seam.registerTenantSuspensionCheck(() => false);
    expect(readiness.isApplicationReady()).toBe(true);
    seam.registerTenantSuspensionCheck(() => false, null, () => false);
    seam.registerTenantSuspensionCheck(null);
    expect(readiness.isApplicationReady()).toBe(true);
  });
});

describe('GET /api/health/ready', () => {
  it('answers 503 while the access check cannot answer, 200 once it can', async () => {
    const { healthApiPlugin } = await import('@/server/api/plugins/health');
    const { createFastifyApiTestApp } = await import('../helpers/fastify-api');
    const app = await createFastifyApiTestApp(healthApiPlugin);
    try {
      readiness.markApplicationReady();
      let loaded = false;
      seam.registerTenantSuspensionCheck(() => !loaded, () => !loaded, () => loaded);

      const before = await app.inject({ method: 'GET', url: '/api/health/ready' });
      expect(before.statusCode).toBe(503);
      expect(before.json()).toMatchObject({ status: 'down', message: 'Server is still starting up' });
      // Liveness is not affected: the pod is not restarted while it waits.
      expect((await app.inject({ method: 'GET', url: '/api/health/live' })).statusCode).toBe(200);

      loaded = true;
      expect((await app.inject({ method: 'GET', url: '/api/health/ready' })).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });
});
