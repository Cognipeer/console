/**
 * The Redis relay transport's view of its two connections (publisher, subscriber): `isReady` says whether a command
 * sent now goes to Redis or waits in ioredis' offline queue, `onConnectionLost` tells callers that a connection that
 * was up went down, and `publish` answers with the number of subscribers Redis delivered to. ioredis is replaced by
 * an event emitter that plays its `status` and its `ready` / `close` events.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type FakeRedis = import('node:events').EventEmitter & {
  status: string;
  options: { connectionName?: string };
  publish: ReturnType<typeof vi.fn>;
};

const hoisted = vi.hoisted(() => ({
  clients: [] as FakeRedis[],
  shutdown: null as null | (() => Promise<void>),
}));

vi.mock('ioredis', async () => {
  const { EventEmitter } = await import('node:events');
  class Redis extends EventEmitter {
    status = 'connecting';
    publish = vi.fn(async () => 1);
    get = vi.fn(async () => null);
    set = vi.fn(async () => 'OK');
    del = vi.fn(async () => 1);
    subscribe = vi.fn(async () => 1);
    unsubscribe = vi.fn(async () => 1);
    disconnect = vi.fn();
    constructor(
      public url: string,
      public options: { connectionName?: string },
    ) {
      super();
      hoisted.clients.push(this as unknown as FakeRedis);
    }
  }
  return { Redis };
});
vi.mock('@/lib/core/config', () => ({
  getConfig: () => ({ queue: { redis: { url: 'redis://relay', prefix: 'p:' } }, cache: { redis: { url: '' } } }),
}));
vi.mock('@/lib/core/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('@/lib/core/lifecycle', () => ({
  registerShutdownHandler: (_name: string, handler: () => Promise<void>) => {
    hoisted.shutdown = handler;
  },
}));
vi.mock('@/lib/core/cluster/nodeRegistry', () => ({ getThisNodeName: () => 'node-a' }));

async function freshTransport() {
  vi.resetModules();
  const relay = await import('@/lib/core/cluster/streamRelay');
  relay.setRelayTransportForTests(undefined);
  return relay.getRelayTransport()!;
}

const up = (client: FakeRedis) => {
  client.status = 'ready';
  client.emit('ready');
};
const down = (client: FakeRedis) => {
  client.status = 'reconnecting';
  client.emit('close');
};

/** The transport after its first command made both connections. */
async function connected() {
  const transport = await freshTransport();
  await transport.setKey!('k', 'v', 5);
  const [publisher, subscriber] = hoisted.clients;
  expect(publisher.options.connectionName).toBe('console:node-a:relay-pub');
  expect(subscriber.options.connectionName).toBe('console:node-a:relay-sub');
  return { transport, publisher, subscriber };
}

beforeEach(() => {
  hoisted.clients.length = 0;
  hoisted.shutdown = null;
});

afterEach(() => {
  vi.resetModules();
});

describe('Redis relay transport: connection state', () => {
  it('is ready before its first connection and while that is made: the first commands wait for it, as before', async () => {
    const transport = await freshTransport();
    expect(transport.isReady!()).toBe(true);
    await transport.setKey!('k', 'v', 5);
    expect(hoisted.clients.map((c) => c.status)).toEqual(['connecting', 'connecting']);
    expect(transport.isReady!()).toBe(true);
  });

  it('is not ready while either connection that was up is lost, and ready again when it is back', async () => {
    const { transport, publisher, subscriber } = await connected();
    up(publisher);
    up(subscriber);
    expect(transport.isReady!()).toBe(true);

    down(subscriber);
    expect(transport.isReady!()).toBe(false);
    up(subscriber);
    expect(transport.isReady!()).toBe(true);

    down(publisher);
    expect(transport.isReady!()).toBe(false);
    up(publisher);
    expect(transport.isReady!()).toBe(true);
  });

  it('tells its listeners once per loss of either connection (not for each failed reconnect), until they stop', async () => {
    const { transport, publisher, subscriber } = await connected();
    up(publisher);
    up(subscriber);
    const lost = vi.fn();
    const stop = transport.onConnectionLost!(lost);

    down(subscriber);
    down(subscriber); // a reconnect attempt that failed
    expect(lost).toHaveBeenCalledTimes(1);
    up(subscriber);
    down(publisher);
    expect(lost).toHaveBeenCalledTimes(2);

    stop();
    up(publisher);
    down(publisher);
    expect(lost).toHaveBeenCalledTimes(2);
  });

  it('a connection that never came up is not reported lost', async () => {
    const { transport, subscriber } = await connected();
    const lost = vi.fn();
    transport.onConnectionLost!(lost);
    down(subscriber);
    expect(lost).not.toHaveBeenCalled();
  });

  it('a listener that throws does not keep the others from hearing it', async () => {
    const { transport, publisher } = await connected();
    up(publisher);
    const after = vi.fn();
    transport.onConnectionLost!(() => {
      throw new Error('listener failed');
    });
    transport.onConnectionLost!(after);
    down(publisher);
    expect(after).toHaveBeenCalledTimes(1);
  });

  it('shutting down is not a lost connection: nobody is told', async () => {
    const { transport, publisher } = await connected();
    up(publisher);
    const lost = vi.fn();
    transport.onConnectionLost!(lost);
    await hoisted.shutdown!();
    down(publisher);
    expect(lost).not.toHaveBeenCalled();
  });

  it('publish answers with the number of subscribers Redis delivered to', async () => {
    const { transport, publisher } = await connected();
    publisher.publish.mockResolvedValueOnce(0).mockResolvedValueOnce(2);
    expect(await transport.publish('gpu-term:x:to-browser', 'm')).toBe(0);
    expect(await transport.publish('gpu-term:x:to-browser', 'm')).toBe(2);
    expect(publisher.publish).toHaveBeenCalledWith('p:gpu-term:x:to-browser', 'm');
  });
});
