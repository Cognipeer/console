import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryQueueProvider } from '@/lib/core/queue/memoryQueueProvider';
import { gateSuspendedTenants, SUSPENDED_JOB_DELAY_MS } from '@/lib/core/queue/suspensionGate';
import { isNonRetryableJobError } from '@/lib/core/queue/queueProvider.interface';
import { TenantSuspendedError, registerTenantSuspensionCheck } from '@/enterprise/tenant-access';

const waitFor = async (cond: () => boolean, ms = 1500) => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe('queue suspension gate', () => {
  let provider: MemoryQueueProvider;

  beforeEach(async () => {
    registerTenantSuspensionCheck((id) => id === 'tenant-x', (db) => db === 'tenant_x');
    provider = new MemoryQueueProvider({ attempts: 3, backoffMs: 10 });
    await provider.init();
    gateSuspendedTenants(provider);
  });

  afterEach(async () => {
    registerTenantSuspensionCheck(null);
    await provider.destroy();
  });

  it('re-publishes a suspended tenant job with a delay and does not run it', async () => {
    const handler = vi.fn();
    const publish = vi.spyOn(provider, 'publish');
    provider.consume('work', handler);
    await provider.publish('work', 'job1', { tenantId: 'tenant-x', n: 1 }, { attempts: 5 });
    await waitFor(() => publish.mock.calls.length >= 2);
    expect(handler).not.toHaveBeenCalled();
    expect(publish).toHaveBeenNthCalledWith(2, 'work', 'job1', { tenantId: 'tenant-x', n: 1 }, {
      delayMs: SUSPENDED_JOB_DELAY_MS,
      attempts: 5,
    });
  });

  it('treats a payload with only tenantDbName as suspended', async () => {
    const handler = vi.fn();
    const publish = vi.spyOn(provider, 'publish');
    provider.consume('work', handler);
    await provider.publish('work', 'job2', { tenantDbName: 'tenant_x' }, { attempts: 2 });
    await waitFor(() => publish.mock.calls.length >= 2);
    expect(handler).not.toHaveBeenCalled();
    expect(publish.mock.calls[1][3]).toEqual({ delayMs: SUSPENDED_JOB_DELAY_MS, attempts: 2 });
  });

  it('runs the exempt retention queue for a suspended tenant', async () => {
    const handler = vi.fn().mockResolvedValue(undefined);
    provider.consume('retention', handler);
    await provider.publish('retention', 'purge', { tenantId: 'tenant-x' });
    await waitFor(() => handler.mock.calls.length === 1);
  });

  it('refuses a cluster RPC job non-retryably instead of re-publishing', async () => {
    const handler = vi.fn();
    const publish = vi.spyOn(provider, 'publish');
    provider.consume('cluster.node1', handler);
    const call = provider.invoke('cluster.node1', 'rpc', { tenantId: 'tenant-x' }, { attempts: 3, timeoutMs: 2000 });
    const err = await call.catch((e) => e);
    expect(err).toBeInstanceOf(TenantSuspendedError);
    expect(isNonRetryableJobError(err)).toBe(true);
    expect(handler).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it('runs a job of a tenant that is not suspended', async () => {
    const handler = vi.fn().mockResolvedValue(undefined);
    provider.consume('work', handler);
    await provider.publish('work', 'ok', { tenantId: 'tenant-y', tenantDbName: 'tenant_y' });
    await waitFor(() => handler.mock.calls.length === 1);
    expect(handler.mock.calls[0][0].data).toEqual({ tenantId: 'tenant-y', tenantDbName: 'tenant_y' });
    expect(handler.mock.calls[0][0].attempts).toBe(3);
  });
});
