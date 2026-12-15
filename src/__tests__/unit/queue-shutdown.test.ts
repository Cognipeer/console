/**
 * Queue shutdown: a node stops taking jobs on every consumer at once, closes
 * all its workers together (not one after another, each waiting for its own
 * job), and waits a bounded time for their jobs in progress, so the handlers
 * after it (database, usage flush) still run.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  workers: [] as Array<{ name: string; pause: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }>,
  close: { hang: false },
}));

vi.mock('bullmq', () => ({
  Queue: class {
    add = vi.fn();
    close = vi.fn().mockResolvedValue(undefined);
  },
  QueueEvents: class {
    close = vi.fn().mockResolvedValue(undefined);
  },
  Worker: class {
    name: string;
    pause = vi.fn().mockResolvedValue(undefined);
    close = vi.fn(() => (hoisted.close.hang ? new Promise(() => {}) : Promise.resolve()));
    on = vi.fn();
    constructor(name: string) {
      this.name = name;
      hoisted.workers.push(this as never);
    }
  },
  UnrecoverableError: class extends Error {},
}));
vi.mock('ioredis', () => ({
  Redis: class {
    disconnect = vi.fn();
  },
}));
vi.mock('@/lib/core/cluster/nodeRegistry', () => ({ getThisNodeName: () => 'node-a' }));

import { BullMQQueueProvider } from '@/lib/core/queue/bullmqQueueProvider';
import { MemoryQueueProvider } from '@/lib/core/queue/memoryQueueProvider';

describe('BullMQ shutdown', () => {
  let provider: BullMQQueueProvider;

  beforeEach(async () => {
    hoisted.workers.length = 0;
    hoisted.close.hang = false;
    provider = new BullMQQueueProvider({
      redisUrl: 'redis://x', prefix: 'console:q:', defaultAttempts: 3, defaultBackoffMs: 1000, drainTimeoutMs: 50,
    });
    await provider.init();
    provider.consume('crawler', vi.fn());
    provider.consume('agent-runs', vi.fn());
  });

  it('stops every worker taking jobs without waiting for the ones in progress', async () => {
    await provider.pauseConsumers();

    expect(hoisted.workers).toHaveLength(4);
    for (const worker of hoisted.workers) expect(worker.pause).toHaveBeenCalledWith(true);
    for (const worker of hoisted.workers) expect(worker.close).not.toHaveBeenCalled();
  });

  it('pauses, then closes every worker together', async () => {
    await provider.destroy();

    for (const worker of hoisted.workers) {
      expect(worker.pause).toHaveBeenCalledWith(true);
      expect(worker.close).toHaveBeenCalledTimes(1);
      expect(worker.pause.mock.invocationCallOrder[0]).toBeLessThan(worker.close.mock.invocationCallOrder[0]!);
    }
  });

  it('does not wait past its bound for a job that does not end', async () => {
    hoisted.close.hang = true;
    const started = Date.now();

    await provider.destroy();

    expect(Date.now() - started).toBeLessThan(1_000);
    // Every worker was asked to close, not only the first.
    for (const worker of hoisted.workers) expect(worker.close).toHaveBeenCalledTimes(1);
  });
});

describe('memory queue shutdown', () => {
  let provider: MemoryQueueProvider;

  afterEach(async () => {
    await provider.destroy();
  });

  it('runs no queued job once its consumers are paused', async () => {
    provider = new MemoryQueueProvider({ attempts: 1, backoffMs: 10 });
    await provider.init();
    const handler = vi.fn().mockResolvedValue(undefined);
    provider.consume('crawler', handler);

    await provider.pauseConsumers();
    await provider.publish('crawler', 'crawler.run', { jobId: 'j1' });
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(handler).not.toHaveBeenCalled();
  });
});
