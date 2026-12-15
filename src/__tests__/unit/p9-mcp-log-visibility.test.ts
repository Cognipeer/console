/**
 * `withoutPersonalMcpLogBodies` (server/api/mcpLogVisibility.ts) with stored servers and a stubbed answer to the MCP
 * admin question: which servers hold a person's own results, whose rows lose their content, how often the loader and
 * the engine are asked, and what happens when either cannot answer. The routes are tested end to end, on both
 * providers, in `api/p9-mcp-log-visibility-routes.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ adminAllowed: vi.fn() }));
vi.mock('@/server/api/fastify-utils', () => ({ serviceActionAllowedForRequest: h.adminAllowed }));

import type { FastifyRequest } from 'fastify';
import type { IMcpServer } from '@/lib/database';
import {
  createMcpLogServerLoader,
  isPerUserConnectionServer,
  withoutPersonalMcpLogBodies,
  type McpLogServerRef,
} from '@/server/api/mcpLogVisibility';

const request = {} as FastifyRequest;

const server = (id: string, over: Partial<IMcpServer> = {}): IMcpServer => ({
  _id: id, tenantId: 't1', projectId: 'p1', key: `key-${id}`, name: id, status: 'active', sourceType: 'remote',
  upstreamAuth: { type: 'oauth2', oauth: { connectionMode: 'user' } },
  ...over,
}) as unknown as IMcpServer;

const personal = server('personal');
const shared = server('shared', { upstreamAuth: { type: 'oauth2', oauth: { connectionMode: 'tenant' } } } as never);
const compositeOf = (id: string, members: string[]) => server(id, {
  sourceType: 'composite',
  upstreamAuth: undefined,
  metadata: { composite: { members: members.map((serverId) => ({ serverId, toolPrefix: '', alwaysPrefix: false })) } },
} as never);

interface Row {
  toolName: string;
  status: 'success' | 'error';
  serverId?: string;
  serverKey?: string;
  callerUserId?: string;
  requestPayload?: Record<string, unknown>;
  responsePayload?: Record<string, unknown>;
  errorMessage?: string;
  createdAt?: string;
}
const row = (over: Partial<Row> = {}): Row => ({
  toolName: 'search',
  status: 'error',
  serverId: 'personal',
  serverKey: 'key-personal',
  callerUserId: 'other',
  requestPayload: { tool: 'search', arguments: { q: 'ARGS' }, _meta: { progressToken: 1 } },
  responsePayload: { content: [{ text: 'RESULT' }] },
  errorMessage: 'ERROR',
  createdAt: '2026-12-09T10:00:00.000Z',
  ...over,
});

const NOBODY = { viewerUserId: 'viewer', projectId: 'p1' };

describe('withoutPersonalMcpLogBodies', () => {
  let servers: Record<string, IMcpServer | null | Error>;
  let loads: McpLogServerRef[];
  const loader = async (ref: McpLogServerRef) => {
    loads.push(ref);
    const found = servers[ref.serverId ?? `key:${ref.serverKey}`];
    if (found instanceof Error) throw found;
    return found;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    h.adminAllowed.mockResolvedValue(false);
    servers = { personal, shared, 'key:key-personal': personal };
    loads = [];
  });

  describe('which servers hold a person\'s own results', () => {
    it('are the OAuth servers whose connection is each person\'s own', () => {
      expect(isPerUserConnectionServer(personal)).toBe(true);
      expect(isPerUserConnectionServer(server('both', { upstreamAuth: { type: 'oauth2', oauth: { connectionMode: 'user_then_tenant' } } } as never))).toBe(true);
    });

    it('are not the shared connection, a client-credentials client, another kind of sign-in, or an OAuth setting left behind', () => {
      expect(isPerUserConnectionServer(shared)).toBe(false);
      expect(isPerUserConnectionServer(server('cc', { upstreamAuth: { type: 'oauth2', oauth: { connectionMode: 'user', grant: 'client_credentials' } } } as never))).toBe(false);
      expect(isPerUserConnectionServer(server('none', { upstreamAuth: { type: 'none' } } as never))).toBe(false);
      expect(isPerUserConnectionServer(server('left', { upstreamAuth: { type: 'none', oauth: { connectionMode: 'user' } } } as never))).toBe(false);
      expect(isPerUserConnectionServer(server('bare', { upstreamAuth: undefined } as never))).toBe(false);
    });
  });

  it('cuts down the row of another person\'s call on a per-user server, and keeps what the row is about', async () => {
    const [shown] = await withoutPersonalMcpLogBodies(request, NOBODY, [row()], loader);
    expect(shown).toEqual({
      toolName: 'search',
      status: 'error',
      serverId: 'personal',
      serverKey: 'key-personal',
      callerUserId: 'other',
      createdAt: '2026-12-09T10:00:00.000Z',
      requestPayload: { tool: 'search', arguments: { omitted: true, reason: 'personal' } },
      responsePayload: { omitted: true, reason: 'personal' },
      errorMessage: undefined,
      restricted: true,
      personal: true,
    });
    expect(JSON.stringify(shown)).not.toMatch(/ARGS|RESULT|ERROR|progressToken/);
  });

  it('returns the very list it got when nothing is withheld', async () => {
    const rows = [row({ serverId: 'shared', serverKey: 'key-shared' }), row({ callerUserId: 'viewer' })];
    expect(await withoutPersonalMcpLogBodies(request, NOBODY, rows, loader)).toBe(rows);
    h.adminAllowed.mockResolvedValue(true);
    const others = [row()];
    expect(await withoutPersonalMcpLogBodies(request, NOBODY, others, loader)).toBe(others);
  });

  it('judges the viewer\'s own row before it looks anything up, and a row of nobody\'s is not the viewer\'s', async () => {
    const own = row({ callerUserId: 'viewer' });
    await withoutPersonalMcpLogBodies(request, NOBODY, [own], loader);
    expect(loads).toEqual([]);
    expect(h.adminAllowed).not.toHaveBeenCalled();

    for (const viewerUserId of [undefined, null, '']) {
      const [shown] = await withoutPersonalMcpLogBodies(request, { viewerUserId, projectId: 'p1' }, [row({ callerUserId: undefined })], loader);
      expect(shown, String(viewerUserId)).toMatchObject({ personal: true });
    }
  });

  it('reads each server once per call, and asks the engine once, with the project, only when a row needs it', async () => {
    const rows = [row(), row(), row(), row({ serverId: 'shared', serverKey: 'key-shared' }), row({ serverId: 'shared', serverKey: 'key-shared' })];
    await withoutPersonalMcpLogBodies(request, NOBODY, rows, loader);
    expect(loads).toEqual([{ serverId: 'personal', serverKey: 'key-personal' }, { serverId: 'shared', serverKey: 'key-shared' }]);
    expect(h.adminAllowed).toHaveBeenCalledTimes(1);
    expect(h.adminAllowed).toHaveBeenCalledWith(request, 'mcp', 'admin', { projectId: 'p1' });

    h.adminAllowed.mockClear();
    await withoutPersonalMcpLogBodies(request, NOBODY, [row({ serverId: 'shared', serverKey: 'key-shared' })], loader);
    expect(h.adminAllowed).not.toHaveBeenCalled();
  });

  it('lets MCP admin read the content, and withholds it when the engine cannot answer, without failing the list', async () => {
    h.adminAllowed.mockResolvedValue(true);
    const [forAdmin] = await withoutPersonalMcpLogBodies(request, NOBODY, [row()], loader);
    expect(forAdmin).toEqual(row());

    h.adminAllowed.mockRejectedValue(new Error('engine down'));
    const [during] = await withoutPersonalMcpLogBodies(request, NOBODY, [row()], loader);
    expect(during).toMatchObject({ personal: true });
    expect(JSON.stringify(during)).not.toMatch(/ARGS|RESULT|ERROR/);
  });

  it('finds a row by its key when it has no server id, and reads a row that names neither as the strictest', async () => {
    const [byKey] = await withoutPersonalMcpLogBodies(request, NOBODY, [row({ serverId: undefined })], loader);
    expect(loads).toEqual([{ serverId: undefined, serverKey: 'key-personal' }]);
    expect(byKey).toMatchObject({ personal: true });

    loads = [];
    const [nameless] = await withoutPersonalMcpLogBodies(request, NOBODY, [row({ serverId: undefined, serverKey: undefined })], loader);
    expect(nameless).toMatchObject({ personal: true });
  });

  it('reads a server that is gone, or cannot be read, as the strictest', async () => {
    servers.gone = null;
    servers.broken = new Error('database unavailable');
    for (const serverId of ['gone', 'broken', 'never-heard-of']) {
      const [shown] = await withoutPersonalMcpLogBodies(request, NOBODY, [row({ serverId })], loader);
      expect(shown, serverId).toMatchObject({ personal: true });
      expect(JSON.stringify(shown), serverId).not.toMatch(/ARGS|RESULT|ERROR/);
    }
    h.adminAllowed.mockResolvedValue(true);
    const [forAdmin] = await withoutPersonalMcpLogBodies(request, NOBODY, [row({ serverId: 'broken' })], loader);
    expect(forAdmin).toEqual(row({ serverId: 'broken' }));
  });

  describe('a composite', () => {
    it('is held to the rule when any member fetches with a person\'s own connection', async () => {
      servers.c1 = compositeOf('c1', ['shared', 'personal']);
      const [shown] = await withoutPersonalMcpLogBodies(request, NOBODY, [row({ serverId: 'c1', serverKey: 'key-c1' })], loader);
      expect(shown).toMatchObject({ personal: true });
      expect(loads.map((ref) => ref.serverId)).toEqual(['c1', 'shared', 'personal']);
    });

    it('is not, when every member is a shared one', async () => {
      servers.c2 = compositeOf('c2', ['shared']);
      const rows = [row({ serverId: 'c2', serverKey: 'key-c2' })];
      expect(await withoutPersonalMcpLogBodies(request, NOBODY, rows, loader)).toBe(rows);
    });

    it('is read as the strictest when a member cannot be found', async () => {
      servers.c3 = compositeOf('c3', ['shared', 'missing']);
      const [shown] = await withoutPersonalMcpLogBodies(request, NOBODY, [row({ serverId: 'c3', serverKey: 'key-c3' })], loader);
      expect(shown).toMatchObject({ personal: true });
    });

    it('is not held to the rule for what is not a composite, whatever its metadata says', async () => {
      servers.s4 = server('s4', {
        upstreamAuth: { type: 'none' },
        metadata: { composite: { members: [{ serverId: 'personal' }] } },
      } as never);
      const rows = [row({ serverId: 's4', serverKey: 'key-s4' })];
      expect(await withoutPersonalMcpLogBodies(request, NOBODY, rows, loader)).toBe(rows);
    });
  });
});

describe('createMcpLogServerLoader', () => {
  const stubs = () => {
    const calls: string[] = [];
    const fetchers = {
      byId: vi.fn(async (id: string) => { calls.push(`id:${id}`); return id === 'gone' ? null : server(id); }),
      byKey: vi.fn(async (key: string) => { calls.push(`key:${key}`); return server(key.replace('key-', '')); }),
    };
    return { calls, fetchers };
  };

  it('answers a server the route already holds, by id and by key, without a second read', async () => {
    const { calls, fetchers } = stubs();
    const held = server('held');
    const load = createMcpLogServerLoader(fetchers, [held]);
    expect(await load({ serverId: 'held' })).toBe(held);
    expect(await load({ serverKey: 'key-held' })).toBe(held);
    expect(calls).toEqual([]);
  });

  it('reads a server it does not hold once, whoever asks and however often', async () => {
    const { calls, fetchers } = stubs();
    const load = createMcpLogServerLoader(fetchers, [server('held')]);
    const [a, b] = await Promise.all([load({ serverId: 'other' }), load({ serverId: 'other' })]);
    expect(a).toBe(b);
    await load({ serverId: 'other' });
    expect(calls).toEqual(['id:other']);
  });

  it('reads by key only when the row names no id, and remembers a server that is gone', async () => {
    const { calls, fetchers } = stubs();
    const load = createMcpLogServerLoader(fetchers);
    expect((await load({ serverKey: 'key-old' }))?.key).toBe('key-old');
    expect(await load({ serverId: 'gone', serverKey: 'key-gone' })).toBeNull();
    expect(await load({ serverId: 'gone' })).toBeNull();
    expect(calls).toEqual(['key:key-old', 'id:gone']);
  });

  it('answers nothing for a row that names no server, without reading', async () => {
    const { calls, fetchers } = stubs();
    expect(await createMcpLogServerLoader(fetchers)({})).toBeNull();
    expect(calls).toEqual([]);
  });
});
