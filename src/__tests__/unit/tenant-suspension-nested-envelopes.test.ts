/**
 * The queue suspension gate on the envelopes the consumers really receive, where the tenant sits one level down:
 * browser `{ ctx, sessionKey, action }` and OCR `{ ctx, itemId }` (cluster RPC: refused at once, non-retryable),
 * crawler `{ ctx, jobId }`, legacy MCP `{ server: { tenantId } }` (ordinary jobs: put back with a delay). The real
 * browser and OCR consumers run on a real memory queue behind the real gate.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MemoryQueueProvider as MemoryQueueProviderType } from '@/lib/core/queue/memoryQueueProvider';

const h = vi.hoisted(() => ({
  provider: null as unknown,
  browserAction: vi.fn(async (...args: unknown[]) => { void args; return { ok: true }; }),
  ocrItem: vi.fn(async (...args: unknown[]) => { void args; return null; }),
}));

vi.mock('@/lib/core/logger', () => ({ createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }) }));
vi.mock('@/lib/core/queue', () => ({ getQueue: async () => h.provider }));
vi.mock('@/lib/core/cluster', () => ({ queueNameFor: (entity: string) => `cluster.${entity}` }));
vi.mock('@/lib/core/config', () => ({ getConfig: () => ({ queues: { browserActionConcurrency: 1 } }) }));
vi.mock('@/lib/services/browser/browserSessionService', () => ({ runBrowserActionLocal: h.browserAction }));
vi.mock('@/lib/services/ocrJobs/ocrJobRunner', () => ({ processOcrItem: h.ocrItem }));
// The envelope is what is under test here; entering the tenant scope has its own test (tenant-suspension-scope-db).
vi.mock('@/lib/database', () => ({ runWithTenantScope: async (_db: string, fn: () => unknown) => fn() }));

import { MemoryQueueProvider } from '@/lib/core/queue/memoryQueueProvider';
import { gateSuspendedTenants, SUSPENDED_JOB_DELAY_MS } from '@/lib/core/queue/suspensionGate';
import { isNonRetryableJobError } from '@/lib/core/queue/queueProvider.interface';
import { registerTenantSuspensionCheck, TenantSuspendedError } from '@/enterprise/tenant-access';
import { startBrowserQueueConsumer } from '@/lib/services/browser/browserConsumer';
import { startOcrJobQueueConsumer } from '@/lib/services/ocrJobs/ocrJobConsumer';

const SUSPENDED = { tenantId: 'tenant-x', tenantDbName: 'tenant_x', projectId: 'p1' };
const ACTIVE = { tenantId: 'tenant-y', tenantDbName: 'tenant_y', projectId: 'p1' };

const waitFor = async (cond: () => boolean, ms = 1500) => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
};

let provider: MemoryQueueProviderType;

beforeAll(async () => {
  provider = new MemoryQueueProvider({ attempts: 1, backoffMs: 10 });
  await provider.init();
  gateSuspendedTenants(provider);
  h.provider = provider;
  await startBrowserQueueConsumer();
  await startOcrJobQueueConsumer();
});

afterAll(async () => {
  await provider.destroy();
});

beforeEach(() => {
  registerTenantSuspensionCheck((id) => id === 'tenant-x', (db) => db === 'tenant_x');
  h.browserAction.mockClear();
  h.ocrItem.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
  registerTenantSuspensionCheck(null);
});

const invoke = (queue: string, name: string, data: Record<string, unknown>) =>
  provider.invoke(queue, name, data, { attempts: 1, timeoutMs: 2000 });

describe('browser consumer (cluster RPC, tenant in ctx)', () => {
  it('refuses a suspended tenant\'s action at once, non-retryably, without running it', async () => {
    const err = await invoke('cluster.browser', 'runAction', { ctx: SUSPENDED, sessionKey: 's1', action: { type: 'goto' } }).catch((e) => e);
    expect(err).toBeInstanceOf(TenantSuspendedError);
    expect(isNonRetryableJobError(err)).toBe(true);
    expect(h.browserAction).not.toHaveBeenCalled();
  });

  it('refuses when ctx names only the database', async () => {
    const err = await invoke('cluster.browser', 'runAction', { ctx: { tenantDbName: 'tenant_x' }, sessionKey: 's1', action: { type: 'goto' } }).catch((e) => e);
    expect(err).toBeInstanceOf(TenantSuspendedError);
    expect(h.browserAction).not.toHaveBeenCalled();
  });

  it('runs the action of a tenant that is not suspended', async () => {
    await expect(invoke('cluster.browser', 'runAction', { ctx: ACTIVE, sessionKey: 's1', action: { type: 'goto' } })).resolves.toEqual({ ok: true });
    expect(h.browserAction).toHaveBeenCalledWith(ACTIVE, 's1', { type: 'goto' });
  });
});

describe('OCR consumer (cluster RPC, tenant in ctx)', () => {
  it('refuses a suspended tenant\'s item at once, non-retryably, without processing it', async () => {
    const err = await invoke('cluster.ocr', 'ocr.item', { ctx: { ...SUSPENDED, userId: 'u1' }, itemId: 'i1' }).catch((e) => e);
    expect(err).toBeInstanceOf(TenantSuspendedError);
    expect(isNonRetryableJobError(err)).toBe(true);
    expect(h.ocrItem).not.toHaveBeenCalled();
  });

  it('processes an item of a tenant that is not suspended', async () => {
    await expect(invoke('cluster.ocr', 'ocr.item', { ctx: { ...ACTIVE, userId: 'u1' }, itemId: 'i1' })).resolves.toEqual({ ok: true });
    expect(h.ocrItem).toHaveBeenCalledTimes(1);
  });
});

describe('ordinary queues: a nested tenant is put back with a delay', () => {
  it.each([
    ['crawler-style ctx', { ctx: SUSPENDED, jobId: 'j1' }],
    ['legacy MCP server', { server: { _id: 'srv1', tenantId: 'tenant-x' }, toolName: 't' }],
    ['database only, nested', { scope: { tenantDbName: 'tenant_x' }, n: 1 }],
  ])('%s', async (_label, data) => {
    const handler = vi.fn();
    const queue = `work-${String(_label).replace(/\W+/g, '-')}`;
    provider.consume(queue, handler);
    const publish = vi.spyOn(provider, 'publish');
    await provider.publish(queue, 'job', data, { attempts: 4 });
    await waitFor(() => publish.mock.calls.length >= 2);
    expect(handler).not.toHaveBeenCalled();
    expect(publish.mock.calls[1]).toEqual([queue, 'job', data, { delayMs: SUSPENDED_JOB_DELAY_MS, attempts: 4 }]);
  });
});
