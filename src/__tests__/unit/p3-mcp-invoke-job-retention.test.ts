/**
 * Unit tests — how long the queue store keeps a forwarded MCP call, and when its payload is built.
 *
 * The real router (`routeInstanceCall`) and the real BullMQ provider run; only their collaborators are stand-ins
 * (placement, node registry, the Redis-backed queue and connection). ALLOW: a forwarded `mcp` call is kept 2 minutes
 * once completed and 1 hour once failed; a payload given as a function is built once, only when the call leaves the
 * node. DENY: no other entity type gets the short retention; a local call builds nothing.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  resolveInstancePlacement: vi.fn(),
  listClusterNodes: vi.fn(),
  getQueue: vi.fn(),
  add: vi.fn(),
}));

vi.mock('@/lib/core/cluster/instanceAssignmentStore', () => ({
  resolveInstancePlacement: hoisted.resolveInstancePlacement,
}));

vi.mock('@/lib/core/cluster/nodeRegistry', () => ({
  getThisNodeName: () => 'node-a',
  listClusterNodes: hoisted.listClusterNodes,
}));

vi.mock('@/lib/core/queue', () => ({
  getQueue: hoisted.getQueue,
}));

vi.mock('bullmq', () => ({
  Queue: class {
    add = hoisted.add;
    close = vi.fn();
  },
  QueueEvents: class {
    close = vi.fn();
  },
  UnrecoverableError: class extends Error {},
  Worker: class {},
}));
vi.mock('ioredis', () => ({
  Redis: class {
    disconnect = vi.fn();
  },
}));

import { routeInstanceCall } from '@/lib/core/cluster/serviceRouter';
import { BullMQQueueProvider } from '@/lib/core/queue/bullmqQueueProvider';
import type { InstanceEntityType } from '@/lib/core/cluster/types';

const ROUTE = (entityType: InstanceEntityType) => ({ entityType, entityId: 'tenant:key', jobName: 'invoke' });

interface Invocation {
  queueName: string;
  jobName: string;
  payload: Record<string, unknown>;
  opts: Record<string, unknown>;
}

let invocations: Invocation[];
let queueName: 'bullmq' | 'memory';

function fakeQueue() {
  return {
    get name() { return queueName; },
    invoke: vi.fn(async (name: string, jobName: string, payload: Record<string, unknown>, opts: Record<string, unknown>) => {
      invocations.push({ queueName: name, jobName, payload, opts });
      return 'remote-answer';
    }),
  };
}

function placeOn(nodeName: string, explicit = true, mode: 'strict' | 'preferred' = 'strict') {
  hoisted.resolveInstancePlacement.mockResolvedValue({ nodeName, mode, explicit });
}

beforeEach(() => {
  invocations = [];
  queueName = 'bullmq';
  hoisted.resolveInstancePlacement.mockReset();
  hoisted.listClusterNodes.mockReset();
  hoisted.listClusterNodes.mockResolvedValue([{ name: 'node-b', status: 'online' }]);
  hoisted.getQueue.mockReset();
  hoisted.getQueue.mockImplementation(async () => fakeQueue());
  placeOn('node-b');
});

describe('retention of a forwarded call', () => {
  it('an mcp call is kept 2 minutes once completed and 1 hour once failed', async () => {
    await expect(routeInstanceCall(ROUTE('mcp'), { a: 1 }, vi.fn())).resolves.toBe('remote-answer');
    expect(invocations).toHaveLength(1);
    expect(invocations[0].queueName).toBe('cluster.mcp');
    expect(invocations[0].opts.retention).toEqual({ completeAgeSeconds: 120, failAgeSeconds: 3_600 });
    expect(invocations[0].opts.targetNode).toBe('node-b');
  });

  it.each(['agent', 'browser', 'crawler', 'ocr'] as const)('a call of another entity type (%s) keeps the queue default', async (entityType) => {
    await routeInstanceCall(ROUTE(entityType as InstanceEntityType), { a: 1 }, vi.fn());
    expect(invocations).toHaveLength(1);
    expect(invocations[0].opts).not.toHaveProperty('retention');
  });

  it('a caller\'s own retention wins over the default', async () => {
    await routeInstanceCall(ROUTE('mcp'), { a: 1 }, vi.fn(), { retention: { completeAgeSeconds: 30 } });
    expect(invocations[0].opts.retention).toEqual({ completeAgeSeconds: 30 });
  });

  it('the short retention does not change how the call is retried or timed', async () => {
    await routeInstanceCall(ROUTE('mcp'), { a: 1 }, vi.fn(), { timeoutMs: 5_000, attempts: 2 });
    expect(invocations[0].opts).toMatchObject({ timeoutMs: 5_000, attempts: 2 });
  });
});

describe('the BullMQ provider applies it', () => {
  let provider: BullMQQueueProvider;

  beforeEach(async () => {
    hoisted.add.mockReset();
    hoisted.add.mockResolvedValue({ id: 'job-1', waitUntilFinished: vi.fn().mockResolvedValue('ok') });
    provider = new BullMQQueueProvider({ redisUrl: 'redis://x', prefix: 'console:q:', defaultAttempts: 3, defaultBackoffMs: 1000 });
    await provider.init();
  });

  it('invoke: a job with a retention is removed by the ages it names', async () => {
    await provider.invoke('cluster.mcp', 'invoke', { a: 1 }, { retention: { completeAgeSeconds: 120, failAgeSeconds: 3_600 } });
    const options = hoisted.add.mock.calls[0][2];
    expect(options.removeOnComplete).toEqual({ age: 120 });
    expect(options.removeOnFail).toEqual({ age: 3_600 });
  });

  it('publish: the same option applies', async () => {
    await provider.publish('cluster.mcp', 'invoke', { a: 1 }, { retention: { completeAgeSeconds: 60, failAgeSeconds: 600 } });
    const options = hoisted.add.mock.calls[0][2];
    expect(options.removeOnComplete).toEqual({ age: 60 });
    expect(options.removeOnFail).toEqual({ age: 600 });
  });

  it('a job without one keeps the defaults (1 hour completed, 24 hours failed)', async () => {
    await provider.invoke('cluster.agent', 'chat', { a: 1 });
    await provider.publish('agent-runs', 'run', { a: 1 });
    for (const call of hoisted.add.mock.calls) {
      expect(call[2].removeOnComplete).toEqual({ age: 3_600 });
      expect(call[2].removeOnFail).toEqual({ age: 86_400 });
    }
  });

  it('a retention with one part set changes that part only', async () => {
    await provider.invoke('cluster.mcp', 'invoke', { a: 1 }, { retention: { completeAgeSeconds: 120 } });
    const options = hoisted.add.mock.calls[0][2];
    expect(options.removeOnComplete).toEqual({ age: 120 });
    expect(options.removeOnFail).toEqual({ age: 86_400 });
  });

  it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY, undefined])('an age of %s falls back to the default instead of keeping nothing or everything', async (age) => {
    await provider.invoke('cluster.mcp', 'invoke', { a: 1 }, { retention: { completeAgeSeconds: age, failAgeSeconds: age } });
    const options = hoisted.add.mock.calls[0][2];
    expect(options.removeOnComplete).toEqual({ age: 3_600 });
    expect(options.removeOnFail).toEqual({ age: 86_400 });
  });

  it('a fractional age is rounded down to whole seconds', async () => {
    await provider.invoke('cluster.mcp', 'invoke', { a: 1 }, { retention: { completeAgeSeconds: 120.9, failAgeSeconds: 3_600.5 } });
    const options = hoisted.add.mock.calls[0][2];
    expect(options.removeOnComplete).toEqual({ age: 120 });
    expect(options.removeOnFail).toEqual({ age: 3_600 });
  });

  it('end to end: what the router asks for is what reaches the store for an mcp call, and only for it', async () => {
    const through = async (entityType: InstanceEntityType) => {
      hoisted.add.mockClear();
      hoisted.getQueue.mockImplementation(async () => ({
        name: 'bullmq',
        invoke: (name: string, jobName: string, payload: Record<string, unknown>, opts: Record<string, unknown>) =>
          provider.invoke(name, jobName, payload, opts),
      }));
      await routeInstanceCall(ROUTE(entityType), { a: 1 }, vi.fn());
      return hoisted.add.mock.calls[0][2];
    };
    const mcp = await through('mcp');
    expect(mcp.removeOnComplete).toEqual({ age: 120 });
    expect(mcp.removeOnFail).toEqual({ age: 3_600 });
    const agent = await through('agent');
    expect(agent.removeOnComplete).toEqual({ age: 3_600 });
    expect(agent.removeOnFail).toEqual({ age: 86_400 });
  });
});

describe('a payload given as a function', () => {
  it('is built once, when the call leaves the node, and is what the queue gets', async () => {
    const build = vi.fn(() => ({ sealed: 'x' }));
    await routeInstanceCall(ROUTE('mcp'), build, vi.fn());
    expect(build).toHaveBeenCalledTimes(1);
    expect(invocations[0].payload).toEqual({ sealed: 'x' });
  });

  it('may be async', async () => {
    await routeInstanceCall(ROUTE('mcp'), async () => ({ sealed: 'y' }), vi.fn());
    expect(invocations[0].payload).toEqual({ sealed: 'y' });
  });

  it('is built once when a preferred call falls back to the shared channel', async () => {
    placeOn('node-b', true, 'preferred');
    hoisted.listClusterNodes.mockResolvedValue([]);
    const build = vi.fn(() => ({ sealed: 'z' }));
    await routeInstanceCall(ROUTE('mcp'), build, vi.fn());
    expect(build).toHaveBeenCalledTimes(1);
    expect(invocations).toHaveLength(1);
    expect(invocations[0].opts.targetNode).toBeUndefined();
  });

  it.each([
    ['no assignment', () => placeOn('node-a', false, 'preferred')],
    ['an assignment to this node', () => placeOn('node-a')],
  ])('is not built for a call that stays on this node (%s): nothing is sealed, nothing is queued', async (_label, arrange) => {
    arrange();
    const build = vi.fn(() => ({ sealed: 'x' }));
    const local = vi.fn(async () => 'local-answer');
    await expect(routeInstanceCall(ROUTE('mcp'), build, local)).resolves.toBe('local-answer');
    expect(build).not.toHaveBeenCalled();
    expect(invocations).toHaveLength(0);
  });

  it('is not built when the memory queue collapses the call to this node', async () => {
    queueName = 'memory';
    const build = vi.fn(() => ({ sealed: 'x' }));
    const local = vi.fn(async () => 'local-answer');
    await expect(routeInstanceCall(ROUTE('mcp'), build, local)).resolves.toBe('local-answer');
    expect(build).not.toHaveBeenCalled();
  });

  it('is not built when the assigned node is offline and the assignment is strict', async () => {
    hoisted.listClusterNodes.mockResolvedValue([{ name: 'node-b', status: 'offline' }]);
    const build = vi.fn(() => ({ sealed: 'x' }));
    await expect(routeInstanceCall(ROUTE('mcp'), build, vi.fn())).rejects.toThrow(/offline/);
    expect(build).not.toHaveBeenCalled();
  });

  it('a plain object payload still goes through unchanged', async () => {
    await routeInstanceCall(ROUTE('agent'), { question: 'hi' }, vi.fn());
    expect(invocations[0].payload).toEqual({ question: 'hi' });
  });
});
