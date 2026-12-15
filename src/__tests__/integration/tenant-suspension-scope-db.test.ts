/**
 * The queue suspension gate where the tenant context is established, on every provider (SQLite, MongoDB and, with
 * PARITY_POSTGRES_URL, PostgreSQL). A queue job whose payload does not name the tenant (or names another one) and then
 * binds a suspended tenant's database (`runWithTenant`, `switchToTenant`, the `runInTenant` helper) is refused there:
 * its work does not run, and the gate puts an ordinary job back with a delay (a cluster RPC is refused at once), even
 * when the handler swallows the refusal. Outside a queue job (requests already gated at their entry, platform
 * obligations such as the CRM's report or the suspension audit entry) and in the exempt retention queue the scope opens.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryQueueProvider } from '@/lib/core/queue/memoryQueueProvider';
import { gateSuspendedTenants, SUSPENDED_JOB_DELAY_MS } from '@/lib/core/queue/suspensionGate';
import { isNonRetryableJobError } from '@/lib/core/queue/queueProvider.interface';
import { registerTenantSuspensionCheck, TenantSuspendedError } from '@/enterprise/tenant-access';
import { runInTenant } from '@/lib/database/runInTenant';
import { describeForEachProvider } from './db-parity.helper';

const waitFor = async (cond: () => boolean, ms = 2000) => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
};

describeForEachProvider('tenant scope inside a queue job', (getDb) => {
  let provider: MemoryQueueProvider;
  let queueSeq = 0;
  const nextQueue = () => `work-${(queueSeq += 1)}`;
  /** The provider's own runWithTenant (every real provider has it; the interface keeps it optional for test doubles). */
  const bind = <T>(tenantDbName: string, fn: () => Promise<T>): Promise<T> => {
    const db = getDb();
    if (typeof db.runWithTenant !== 'function') throw new Error('provider without runWithTenant');
    return db.runWithTenant(tenantDbName, fn);
  };

  beforeEach(async () => {
    registerTenantSuspensionCheck((id) => id === 'tenant-x', (db) => db === 'tenant_x');
    provider = new MemoryQueueProvider({ attempts: 1, backoffMs: 10 });
    await provider.init();
    gateSuspendedTenants(provider);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    registerTenantSuspensionCheck(null);
    await provider.destroy();
  });

  /** Publishes one job with no tenant in its payload and waits until the gate put it back. */
  async function expectHeldBack(queue: string, work: ReturnType<typeof vi.fn>): Promise<void> {
    const publish = vi.spyOn(provider, 'publish');
    publish.mockClear(); // a second spyOn of the same method returns the same spy
    await provider.publish(queue, 'job', { runId: 'r1' }, { attempts: 2 });
    await waitFor(() => publish.mock.calls.length >= 2);
    expect(work).not.toHaveBeenCalled();
    expect(publish.mock.calls[1]).toEqual([queue, 'job', { runId: 'r1' }, { delayMs: SUSPENDED_JOB_DELAY_MS, attempts: 2 }]);
  }

  it('runWithTenant into the suspended tenant: the work does not run and the job is put back with a delay', async () => {
    const work = vi.fn();
    const queue = nextQueue();
    provider.consume(queue, async () => { await bind('tenant_x', async () => { work(); }); });
    await expectHeldBack(queue, work);
  });

  it('switchToTenant and the runInTenant helper are refused the same way', async () => {
    const viaSwitch = vi.fn();
    const q1 = nextQueue();
    provider.consume(q1, async () => { await getDb().switchToTenant('tenant_x'); viaSwitch(); });
    await expectHeldBack(q1, viaSwitch);

    const viaHelper = vi.fn();
    const q2 = nextQueue();
    provider.consume(q2, async () => { await runInTenant(getDb(), 'tenant_x', async () => { viaHelper(); }); });
    await expectHeldBack(q2, viaHelper);
  });

  it('a handler that swallows the refusal is still put back', async () => {
    const work = vi.fn();
    const queue = nextQueue();
    provider.consume(queue, async () => {
      try {
        await bind('tenant_x', async () => { work(); });
      } catch {
        // a consumer that logs and carries on
      }
    });
    await expectHeldBack(queue, work);
  });

  it('a job of an active tenant that switches into the suspended tenant is refused there', async () => {
    const own = vi.fn();
    const other = vi.fn();
    const queue = nextQueue();
    provider.consume(queue, async () => {
      await bind('tenant_y', async () => { own(); });
      await bind('tenant_x', async () => { other(); });
    });
    const publish = vi.spyOn(provider, 'publish');
    await provider.publish(queue, 'job', { tenantId: 'tenant-y', tenantDbName: 'tenant_y' }, { attempts: 2 });
    await waitFor(() => publish.mock.calls.length >= 2);
    expect(own).toHaveBeenCalledTimes(1);
    expect(other).not.toHaveBeenCalled();
  });

  it('a cluster RPC entering the suspended tenant is refused at once, non-retryably', async () => {
    const work = vi.fn();
    provider.consume('cluster.test', async () => bind('tenant_x', async () => { work(); return 'done'; }));
    const publish = vi.spyOn(provider, 'publish');
    const err = await provider.invoke('cluster.test', 'rpc', { sessionKey: 's1' }, { attempts: 1, timeoutMs: 2000 }).catch((e) => e);
    expect(err).toBeInstanceOf(TenantSuspendedError);
    expect(isNonRetryableJobError(err)).toBe(true);
    expect(work).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it('opens: an active tenant\'s scope in a job, the exempt retention queue, and any scope outside a queue job', async () => {
    const active = vi.fn();
    const queue = nextQueue();
    provider.consume(queue, async () => { await bind('tenant_y', async () => { active(); }); });
    await provider.publish(queue, 'job', { runId: 'r2' });
    await waitFor(() => active.mock.calls.length === 1);

    const retention = vi.fn();
    provider.consume('retention', async () => { await bind('tenant_x', async () => { retention(); }); });
    await provider.publish('retention', 'purge', { runId: 'r3' });
    await waitFor(() => retention.mock.calls.length === 1);

    // A request or a platform obligation (gated at its own entry, or allowed on purpose): the scope opens.
    await expect(bind('tenant_x', async () => 'report')).resolves.toBe('report');
  });

  it('only while the job runs: work it left running afterwards is not refused', async () => {
    let later: Promise<unknown> | null = null;
    const release = { fn: (): void => undefined };
    const gate = new Promise<void>((r) => { release.fn = r; });
    const queue = nextQueue();
    let finished = false;
    provider.consume(queue, async () => {
      later = gate.then(() => bind('tenant_x', async () => 'after'));
      finished = true;
    });
    await provider.publish(queue, 'job', { runId: 'r4' });
    await waitFor(() => finished);
    await new Promise((r) => setTimeout(r, 20));
    release.fn();
    await expect(later).resolves.toBe('after');
  });
});
