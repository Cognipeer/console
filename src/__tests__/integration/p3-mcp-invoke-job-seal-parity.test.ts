/**
 * A cross-node MCP call, end to end through the REAL router, the REAL producer (`executeMcpTool`), the REAL seal, the
 * REAL consumer (`startMcpQueueConsumer`), the real policy engine and people stored in the tenant database, on SQLite
 * and MongoDB (PostgreSQL when PARITY_POSTGRES_URL is set). Only the things outside this code are stand-ins: the Redis
 * queue (a fake with the same contract: JSON in, JSON out, a failure comes back as text only, a job runs on the node it
 * is addressed to), the node registry, the placement lookup, DNS and the upstream's network, and the internal provider
 * behind the members (its `execute` is a spy: "the MCP runner was reached").
 *
 *  - allow: a call routed to another node runs there for the person behind it, with its arguments and headers; what
 *    waits in the queue holds no argument, header or person, and the answer that comes back is sealed; a composite's
 *    member hop and a call made for nobody still work across the queue; a call that stays on this node builds no job;
 *  - deny, at the worker: a job that is not sealed (the plain shapes older nodes sent, with a person of the attacker's
 *    choosing), changed ids, a changed byte, a seal made under another key, a job older than its window: all refused,
 *    the runner is never reached, the log names a reason and nothing of the job;
 *  - deny, at the producer: an answer nobody sealed for this call (plain, another call's, changed) is refused.
 */
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const h = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  /** What the internal provider behind the members was asked to run. */
  executed: [] as Array<{ instanceKey: string; tool: string; userId?: string; args: Record<string, unknown> }>,
  /** The node this code runs on right now: the fake queue moves it to the addressed node while a job runs. */
  node: { current: 'node-a' },
  /** `mcp:<tenantId>:<serverKey>` of the servers assigned to node-b. */
  remote: new Set<string>(),
  /** The consumer another node runs (registered by `startMcpQueueConsumer`). */
  handler: undefined as undefined | ((ctx: { name: string; data: unknown; id: string; attemptsMade: number }) => Promise<unknown>),
  invocations: [] as Array<{ queueName: string; jobName: string; payload: Record<string, unknown>; opts: Record<string, unknown>; answer?: unknown }>,
  /** What a party with write access to the queue does to a job before the worker takes it. */
  onJob: undefined as undefined | ((payload: Record<string, unknown>) => unknown),
  /** What such a party does to the answer before the producer reads it. */
  onAnswer: undefined as undefined | ((answer: unknown) => unknown),
  consumerLog: [] as Array<{ level: string; message: string; meta?: unknown }>,
  /** How many jobs were sealed (by anybody) so far. */
  seals: { count: 0 },
}));

vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async (host: string) => {
    if (host === 'api.example.com') return [{ address: '93.184.216.34', family: 4 }];
    throw new Error(`ENOTFOUND ${host}`);
  }),
}));

vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  return {
    ...actual,
    getDatabase: h.getDatabase,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    runWithTenantScope: async (tenantDbName: string, fn: (db: any) => unknown) => {
      const db = await h.getDatabase();
      return db.runWithTenant(tenantDbName, () => fn(db));
    },
  };
});

vi.mock('@/lib/services/availability/serviceAvailability', async () => (await import('../helpers/serviceAvailabilityOpen')).openServiceAvailability());

// What the consumer logs is read back by the tests (the rest of the logger is the real one).
vi.mock('@/lib/core/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/core/logger')>();
  const spy = (level: string) => (message: string, meta?: unknown) => { h.consumerLog.push({ level, message, meta }); };
  return {
    ...actual,
    createLogger: (scope: string) => (scope === 'mcp.consumer'
      ? { debug: spy('debug'), info: spy('info'), warn: spy('warn'), error: spy('error') }
      : actual.createLogger(scope)),
  };
});

// Counts the jobs that are sealed: a call that stays on this node must seal nothing.
vi.mock('@/lib/services/mcp/mcpJobSeal', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/mcp/mcpJobSeal')>();
  return {
    ...actual,
    sealMcpInvokeJob: (...args: Parameters<typeof actual.sealMcpInvokeJob>) => {
      h.seals.count += 1;
      return actual.sealMcpInvokeJob(...args);
    },
  };
});

// The provider behind the members: one tool per instance, and a spy on what runs.
vi.mock('@/lib/services/mcp/internal/registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/mcp/internal/registry')>();
  const provider = {
    id: 'agent-observability',
    label: 'stub',
    description: 'stub',
    configFields: [],
    tokenOnly: false,
    listInstances: async () => [],
    validateInstance: async () => undefined,
    buildTools: async (_ctx: unknown, instanceKey: string) => ({
      tools: [{ name: `read_${instanceKey}`, description: `read ${instanceKey}`, inputSchema: { type: 'object', properties: {} } }],
      suggestedName: instanceKey,
    }),
    execute: async (ctx: { identity?: { userId?: string } }, instanceKey: string, _config: unknown, toolName: string, args: Record<string, unknown>) => {
      h.executed.push({ instanceKey, tool: toolName, userId: ctx.identity?.userId, args });
      return { ok: true, instanceKey };
    },
  };
  return { ...actual, requireInternalMcpProvider: (id: string) => (id === provider.id ? provider : actual.requireInternalMcpProvider(id)) };
});

// This node's name, and who is online. Placement: the servers in `remote` live on node-b; the rest are not assigned.
vi.mock('@/lib/core/cluster/nodeRegistry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/core/cluster/nodeRegistry')>();
  return {
    ...actual,
    getThisNodeName: () => h.node.current,
    listClusterNodes: async () => [{ name: 'node-b', status: 'online' }],
  };
});
vi.mock('@/lib/core/cluster/instanceAssignmentStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/core/cluster/instanceAssignmentStore')>();
  return {
    ...actual,
    resolveInstancePlacement: async (entityType: string, entityId: string) => (h.remote.has(`${entityType}:${entityId}`)
      ? { nodeName: 'node-b', mode: 'strict', explicit: true }
      : { nodeName: h.node.current, mode: 'preferred', explicit: false }),
  };
});

// A Redis-backed queue that is not Redis: the job and its answer cross as JSON, a failure comes back as text only, and
// the job runs on the node it is addressed to (this process plays both).
vi.mock('@/lib/core/queue', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/core/queue')>();
  const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
  return {
    ...actual,
    getQueue: vi.fn(async () => ({
      name: 'bullmq',
      consume: (_queueName: string, handler: typeof h.handler) => {
        h.handler = handler;
      },
      invoke: async (queueName: string, jobName: string, payload: Record<string, unknown>, opts: Record<string, unknown> = {}) => {
        const record: (typeof h.invocations)[number] = { queueName, jobName, payload: clone(payload), opts };
        h.invocations.push(record);
        const sent = h.onJob ? await h.onJob(clone(payload)) : clone(payload);
        const previous = h.node.current;
        h.node.current = String(opts.targetNode ?? 'node-b');
        try {
          let answer: unknown;
          try {
            answer = await h.handler!({ name: jobName, data: clone(sent), id: 'job-1', attemptsMade: 0 });
          } catch (error) {
            throw new Error(error instanceof Error ? error.message : String(error));
          }
          record.answer = clone(answer ?? null);
          return h.onAnswer ? h.onAnswer(clone(record.answer)) : clone(record.answer);
        } finally {
          h.node.current = previous;
        }
      },
    })),
  };
});

import { reloadConfig } from '@/lib/core/config';
import type { DatabaseProvider, IMcpServer, IUser } from '@/lib/database';
import { configureIamEngine, resetIamEngineForTests } from '@/lib/iam/engine';
import type { ConsoleIdentityCaller } from '@/lib/iam/consoleIdentity';
import { resetPrincipalCacheForTests } from '@/lib/iam/principalCache';
import { createMcpServer, executeMcpTool, updateMcpServer } from '@/lib/services/mcp';
import { startMcpQueueConsumer } from '@/lib/services/mcp/mcpConsumer';
import { mcpEntityId } from '@/lib/services/mcp/mcpEntityId';
import { McpMemberAccessError } from '@/lib/services/mcp/serverAccess';
import {
  McpInvokeSealError,
  openMcpInvokeJob,
  sealMcpInvokeJob,
  type McpInvokeJob,
} from '@/lib/services/mcp/mcpJobSeal';
import { describeForEachProvider } from './db-parity.helper';

type Who = 'listed' | 'other';
const WHO: Who[] = ['listed', 'other'];
const PROJECT_USER = 'creator';
const UPSTREAM_TOKEN = 'P3-UPSTREAM-TOKEN-4711';
const PRIVATE_ARG = 'P3-PRIVATE-ARGUMENT-VALUE';
const PRIVATE_HEADER = 'P3-PRIVATE-END-USER-HEADER';

const SPEC = JSON.stringify({
  openapi: '3.0.0',
  info: { title: 'Upstream', version: '1.0.0' },
  servers: [{ url: 'https://api.example.com/v1' }],
  paths: {
    '/users/{id}': {
      get: {
        operationId: 'getUser',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
      },
    },
  },
});

interface World {
  dbName: string;
  tenantId: string;
  project: string;
  ids: Record<Who, string>;
  /** Open to everyone. Its tool is `read_open`. */
  open: IMcpServer;
  /** Restricted to `listed`. Its tool is `read_restricted`. */
  restricted: IMcpServer;
  /** An OpenAPI server with a stored credential. Its tool is `getUser`. */
  api: IMcpServer;
}

describeForEachProvider('a call routed to another node (sealed job)', (getDb) => {
  let db: DatabaseProvider;
  let seq = 0;
  let fetchMock: ReturnType<typeof vi.fn>;
  const secretEnv = { jwt: process.env.JWT_SECRET, provider: process.env.PROVIDER_ENCRYPTION_SECRET };

  const inTenant = <T,>(w: Pick<World, 'dbName'>, fn: () => Promise<T>) => db.runWithTenant!(w.dbName, fn);

  async function build(label: string): Promise<World> {
    db = getDb();
    const slug = `p3seal-${label}-${Date.now()}-${seq++}-${Math.random().toString(36).slice(2, 6)}`;
    const dbName = `tenant_${slug}`;
    const row = await db.createTenant({ companyName: `Seal ${label}`, slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    const tenantId = String(row._id);
    return db.runWithTenant!(dbName, async () => {
      const mk = (name: string) => db.createUser({
        tenantId, email: `${name}@${slug}.example`, name, password: '$2b$10$x', role: 'user', licenseId: 'FREE', features: [],
      } as never) as Promise<IUser>;
      const project = String((await db.createProject({ tenantId, key: 'pj1', name: 'Project One', createdBy: 'x' }))._id);
      const users: Record<Who, IUser> = { listed: await mk('listed'), other: await mk('other') };
      const ids = Object.fromEntries(WHO.map((who) => [who, String(users[who]._id)])) as Record<Who, string>;
      const member = (key: string, access?: { mode: 'all' | 'selected'; userIds: string[]; groupIds: string[] }) => createMcpServer(
        dbName, tenantId, PROJECT_USER, project,
        {
          name: key, key, sourceType: 'internal', upstreamAuth: { type: 'none' },
          internalConfig: { provider: 'agent-observability', instanceKey: key.replace('member-', '') },
          ...(access ? { access } : {}),
        } as never,
      );
      const open = await member('member-open');
      const restricted = await member('member-restricted', { mode: 'selected', userIds: [ids.listed], groupIds: [] });
      const api = await createMcpServer(
        dbName, tenantId, PROJECT_USER, project,
        { name: 'Sealed API', key: 'sealed-api', openApiSpec: SPEC, upstreamAuth: { type: 'token', token: UPSTREAM_TOKEN } } as never,
      );
      return { dbName, tenantId, project, ids, open, restricted, api };
    });
  }

  /** Puts a server on node-b: a call to it from node-a goes through the queue. */
  const placeRemote = (w: World, ...servers: IMcpServer[]) => {
    for (const server of servers) h.remote.add(`mcp:${mcpEntityId(w.tenantId, server.key)}`);
  };

  const compose = (w: World, servers: IMcpServer[]) => createMcpServer(
    w.dbName, w.tenantId, PROJECT_USER, w.project,
    { name: 'Composite', sourceType: 'composite', upstreamAuth: { type: 'none' }, compositeConfig: { members: servers.map((s) => ({ serverId: String(s._id) })) } } as never,
    undefined,
    { canUseCompositeMember: async () => true },
  );

  const person = (w: World, who: Who, extra: Partial<ConsoleIdentityCaller> = {}): ConsoleIdentityCaller =>
    ({ userId: w.ids[who], source: 'api', ...extra });

  const call = (
    w: World,
    server: IMcpServer,
    tool: string,
    args: Record<string, unknown> = {},
    identity?: ConsoleIdentityCaller,
    headers?: Record<string, string>,
    caller?: { clientIp?: string },
  ) => inTenant(w, () => executeMcpTool(server, tool, args, headers, identity, caller));

  /** What a worker does with a job it is handed (the consumer registered by the real bootstrap code). */
  const handOver = (data: unknown): Promise<unknown> => h.handler!({ name: 'invoke', data: JSON.parse(JSON.stringify(data)), id: 'job-x', attemptsMade: 0 }).catch((e: unknown) => e);

  /** A job as a producer seals it, but made by somebody who holds a different encryption secret. */
  function sealedUnderAnotherKey(job: McpInvokeJob) {
    process.env.PROVIDER_ENCRYPTION_SECRET = 'x'.repeat(40);
    process.env.JWT_SECRET = 'y'.repeat(40);
    reloadConfig();
    try {
      return sealMcpInvokeJob(job).envelope;
    } finally {
      restoreSecrets();
    }
  }

  function restoreSecrets() {
    process.env.JWT_SECRET = secretEnv.jwt;
    if (secretEnv.provider === undefined) delete process.env.PROVIDER_ENCRYPTION_SECRET;
    else process.env.PROVIDER_ENCRYPTION_SECRET = secretEnv.provider;
    reloadConfig();
  }

  beforeEach(async () => {
    h.getDatabase.mockImplementation(async () => getDb());
    h.executed.length = 0;
    h.invocations.length = 0;
    h.remote.clear();
    h.node.current = 'node-a';
    h.onJob = undefined;
    h.onAnswer = undefined;
    h.consumerLog.length = 0;
    fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: '7', email: 'person@example.com' }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    resetPrincipalCacheForTests();
    resetIamEngineForTests();
    configureIamEngine({ validateRequests: false });
    reloadConfig();
    // Registers the consumer once per process (the handler it hands the queue is kept across tests).
    await startMcpQueueConsumer();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    restoreSecrets();
  });

  afterAll(async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
  });

  // ── allow ────────────────────────────────────────────────────────────────

  it('a call routed to another node runs there for the person behind it, and what waits in the queue is sealed', async () => {
    const w = await build('allow-routed');
    placeRemote(w, w.open);

    const { result } = await call(w, w.open, 'read_open', { query: PRIVATE_ARG }, person(w, 'listed'));

    expect(result).toMatchObject({ ok: true, instanceKey: 'open' });
    // It ran on the worker, for the person, with the arguments.
    expect(h.executed).toEqual([{ instanceKey: 'open', tool: 'read_open', userId: w.ids.listed, args: { query: PRIVATE_ARG } }]);
    // One job, on the MCP queue, kept two minutes once done.
    expect(h.invocations).toHaveLength(1);
    const [job] = h.invocations;
    expect(job.queueName).toBe('cluster.mcp');
    expect(job.jobName).toBe('invoke');
    expect(job.opts.retention).toEqual({ completeAgeSeconds: 120, failAgeSeconds: 3_600 });
    // The ids are in the clear; the person and the arguments are not.
    expect(Object.keys(job.payload).sort()).toEqual(['nonce', 'sealed', 'serverId', 'tenantId', 'tool', 'v']);
    expect(job.payload).toMatchObject({ v: 2, tenantId: w.tenantId, serverId: String(w.open._id), tool: 'read_open' });
    for (const hidden of [PRIVATE_ARG, w.ids.listed, 'member-open', 'identity', 'args', 'runtimeHeaders']) {
      expect(JSON.stringify(job.payload), hidden).not.toContain(hidden);
    }
    // The answer that waited in the queue is sealed too.
    expect(Object.keys(job.answer as object).sort()).toEqual(['sealedResult', 'v']);
    expect(JSON.stringify(job.answer)).not.toContain('instanceKey');
    // The node that sent it is this one again.
    expect(h.node.current).toBe('node-a');
  });

  it('the arguments and the caller\'s headers reach the upstream of an OpenAPI server through the sealed job, and the stored credential stays on the worker', async () => {
    const w = await build('allow-headers');
    placeRemote(w, w.api);

    const { result } = await call(w, w.api, 'getUser', { id: '7' }, person(w, 'listed'), { 'x-caller': PRIVATE_HEADER }, { clientIp: '203.0.113.9' });

    expect(result).toMatchObject({ id: '7' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toBe('https://api.example.com/v1/users/7');
    const sent = new Headers((fetchMock.mock.calls[0][1] as RequestInit).headers);
    expect(sent.get('x-caller')).toBe(PRIVATE_HEADER);
    expect(sent.get('authorization')).toBe(`Bearer ${UPSTREAM_TOKEN}`);
    const text = JSON.stringify(h.invocations[0].payload);
    for (const hidden of [PRIVATE_HEADER, UPSTREAM_TOKEN, '203.0.113.9', w.ids.listed, 'email']) expect(text, hidden).not.toContain(hidden);
    expect(JSON.stringify(h.invocations[0].answer)).not.toContain('person@example.com');
    // What the worker opened is exactly what the producer sealed.
    expect(openMcpInvokeJob(h.invocations[0].payload)).toMatchObject({
      ok: true,
      job: { tenantId: w.tenantId, serverKey: 'sealed-api', toolName: 'getUser', args: { id: '7' }, runtimeHeaders: { 'x-caller': PRIVATE_HEADER }, clientIp: '203.0.113.9', identity: { userId: w.ids.listed } },
    });
  });

  it('a composite on another node: its member hop checks the person there, a person on the list runs, a person off it is refused as data and thrown again here', async () => {
    const w = await build('allow-composite');
    const composite = await compose(w, [w.open, w.restricted]);
    placeRemote(w, composite);

    expect((await call(w, composite, 'read_restricted', {}, person(w, 'listed'))).result).toMatchObject({ ok: true, instanceKey: 'restricted' });
    expect(h.executed.map((e) => e.userId)).toEqual([w.ids.listed]);

    h.executed.length = 0;
    const error = await call(w, composite, 'read_restricted', {}, person(w, 'other')).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(McpMemberAccessError);
    expect(error).toMatchObject({ failure: 'call_denied', memberKey: 'member-restricted' });
    expect(h.executed).toEqual([]);
    // Both calls went through the queue; the refusal travelled sealed, as data.
    expect(h.invocations).toHaveLength(2);
    expect(JSON.stringify(h.invocations[1].answer)).not.toContain('call_denied');
  });

  it('a composite here whose member lives on another node: the member hop carries the person through the queue', async () => {
    const w = await build('allow-member-hop');
    const composite = await compose(w, [w.open, w.restricted]);
    placeRemote(w, w.restricted);

    expect((await call(w, composite, 'read_restricted', {}, person(w, 'listed'))).result).toMatchObject({ ok: true });
    expect(h.invocations).toHaveLength(1);
    expect(h.invocations[0].payload.serverId).toBe(String(w.restricted._id));
    expect(h.executed.map((e) => e.userId)).toEqual([w.ids.listed]);

    h.executed.length = 0;
    const refused = await call(w, composite, 'read_restricted', {}, person(w, 'other')).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(McpMemberAccessError);
    expect(h.executed).toEqual([]);
  });

  it('a call made for nobody (the public endpoint, a connector, a system actor) still works across the queue, with no person in the job', async () => {
    const w = await build('allow-nobody');
    const composite = await compose(w, [w.open, w.restricted]);
    placeRemote(w, composite, w.api);

    // What the connector and public routes pass: no identity, only the caller's address.
    expect((await call(w, composite, 'read_restricted', {}, undefined, undefined, { clientIp: '203.0.113.9' })).result).toMatchObject({ ok: true, instanceKey: 'restricted' });
    expect((await call(w, composite, 'read_restricted', {}, { userId: 'system:scheduler', source: 'trigger' })).result).toMatchObject({ ok: true });
    expect((await call(w, w.api, 'getUser', { id: '7' })).result).toMatchObject({ id: '7' });
    expect(h.executed.map((e) => e.userId)).toEqual([undefined, 'system:scheduler']);
    const first = openMcpInvokeJob(h.invocations[0].payload);
    expect(first.ok && first.job).not.toHaveProperty('identity');
    expect(first).toMatchObject({ ok: true, job: { clientIp: '203.0.113.9' } });
    // Nobody to ask: the call to the API server carried no person either.
    const third = openMcpInvokeJob(h.invocations[2].payload);
    expect(third.ok && third.job).not.toHaveProperty('identity');
  });

  it('a call that stays on this node builds no job: nothing is sealed or queued', async () => {
    const w = await build('allow-local');
    const sealedBefore = h.seals.count;
    expect((await call(w, w.open, 'read_open', {}, person(w, 'listed'))).result).toMatchObject({ ok: true });
    expect(h.invocations).toEqual([]);
    expect(h.executed).toHaveLength(1);
    expect(h.seals.count).toBe(sealedBefore);
    // The same call, once its server lives on another node, seals exactly one job.
    placeRemote(w, w.open);
    await call(w, w.open, 'read_open', {}, person(w, 'listed'));
    expect(h.seals.count).toBe(sealedBefore + 1);
  });

  it('the caller\'s address travels sealed: a limit counted per caller tells two addresses apart on the worker, and counts the same address together', async () => {
    const w = await build('allow-address');
    await inTenant(w, () => updateMcpServer(
      w.dbName, String(w.open._id), PROJECT_USER,
      { rateLimits: { server: [{ max: 1, window: 'minute', per: 'caller' }] } } as never,
    ));
    placeRemote(w, w.open);
    const run = (clientIp: string) => call(w, w.open, 'read_open', {}, undefined, undefined, { clientIp });
    expect((await run('203.0.113.1')).result).toMatchObject({ ok: true });
    expect((await run('198.51.100.7')).result).toMatchObject({ ok: true });
    await expect(run('203.0.113.1')).rejects.toThrow(/Try again in \d+ seconds?\./);
    // Both calls that ran were counted on the worker; the refused one never reached the runner.
    expect(h.executed).toHaveLength(2);
  });

  it('a job opens within its window: one made nine minutes ago still runs (a retry, a busy worker)', async () => {
    const w = await build('allow-window');
    const aged = sealMcpInvokeJob({
      tenantId: w.tenantId, serverId: String(w.open._id), serverKey: w.open.key, toolName: 'read_open',
      args: { query: 'aged' }, identity: person(w, 'listed'),
    }, Date.now() - 9 * 60_000);
    const answer = await handOver(aged.envelope);
    expect(answer).toMatchObject({ v: 2 });
    expect(h.executed).toEqual([{ instanceKey: 'open', tool: 'read_open', userId: w.ids.listed, args: { query: 'aged' } }]);
  });

  // ── deny, at the worker ──────────────────────────────────────────────────

  /** A real call first, so that there is a valid sealed job to damage or replay; the runner has run once. */
  async function capture(w: World, args: Record<string, unknown> = { query: PRIVATE_ARG }) {
    placeRemote(w, w.open, w.restricted);
    await call(w, w.open, 'read_open', args, person(w, 'listed'), { 'x-caller': PRIVATE_HEADER });
    h.executed.length = 0;
    h.consumerLog.length = 0;
    return h.invocations[0].payload;
  }

  const rejections = () => h.consumerLog.filter((entry) => entry.message === 'mcp.invoke_job_rejected');

  /** The runner was not reached, the worker refused, and neither the refusal nor the log holds anything of the job. */
  function expectRefused(answer: unknown, reason: string) {
    expect(answer).toBeInstanceOf(McpInvokeSealError);
    expect(answer).toMatchObject({ retryable: false, reason, message: 'MCP invoke job was refused' });
    expect(h.executed).toEqual([]);
    expect(rejections()).toHaveLength(1);
    expect(rejections()[0]).toMatchObject({ level: 'warn', meta: { reason, jobId: 'job-x' } });
    expect(Object.keys(rejections()[0].meta as object).sort()).toEqual(['jobId', 'reason']);
    const everything = JSON.stringify(h.consumerLog) + String((answer as Error).message);
    for (const hidden of [PRIVATE_ARG, PRIVATE_HEADER, 'x-caller', 'admin-1']) expect(everything, hidden).not.toContain(hidden);
  }

  it('a job that is not sealed is refused and nothing runs: ids only, with a person and headers of the attacker\'s choosing', async () => {
    const w = await build('deny-plain');
    await capture(w);
    const forged = {
      tenantId: w.tenantId, serverId: String(w.open._id), serverKey: w.open.key, toolName: 'read_open',
      args: { query: PRIVATE_ARG }, runtimeHeaders: { 'x-caller': PRIVATE_HEADER }, identity: { userId: 'admin-1', source: 'api' }, clientIp: '198.51.100.1',
    };
    expectRefused(await handOver(forged), 'unsealed');
  });

  it('a job in the oldest shape (the whole server record) is refused and nothing runs', async () => {
    const w = await build('deny-legacy');
    await capture(w);
    expectRefused(await handOver({ server: w.open, toolName: 'read_open', args: { query: PRIVATE_ARG }, identity: { userId: 'admin-1' } }), 'unsealed');
  });

  it('a job with its version but no seal is refused', async () => {
    const w = await build('deny-noseal');
    const valid = await capture(w);
    const { sealed: _dropped, ...withoutSeal } = valid;
    void _dropped;
    expectRefused(await handOver(withoutSeal), 'unsealed');
  });

  it.each([
    ['another tenant', (valid: Record<string, unknown>) => ({ ...valid, tenantId: 'someone-elses-tenant' })],
    ['another server', (valid: Record<string, unknown>, w: World) => ({ ...valid, serverId: String(w.restricted._id) })],
    ['another tool', (valid: Record<string, unknown>) => ({ ...valid, tool: 'read_restricted' })],
    ['another nonce', (valid: Record<string, unknown>) => ({ ...valid, nonce: 'f'.repeat(32) })],
  ])('a sealed job whose ids were changed (%s) is refused and nothing runs', async (_label, change) => {
    const w = await build('deny-ids');
    const valid = await capture(w);
    expectRefused(await handOver(change(valid, w)), 'invalid_seal');
  });

  it('a sealed job with a changed byte (the person, the headers or the arguments inside it) is refused and nothing runs', async () => {
    const w = await build('deny-byte');
    const valid = await capture(w);
    const raw = Buffer.from(String(valid.sealed).slice('b1.'.length), 'base64');
    raw[raw.length - 1] ^= 0x01;
    expectRefused(await handOver({ ...valid, sealed: `b1.${raw.toString('base64')}` }), 'invalid_seal');
  });

  it('a job made by somebody who does not hold the encryption secret (the person of their choosing) is refused and nothing runs', async () => {
    const w = await build('deny-key');
    await capture(w);
    const forged = sealedUnderAnotherKey({
      tenantId: w.tenantId, serverId: String(w.open._id), serverKey: w.open.key, toolName: 'read_open',
      args: { query: PRIVATE_ARG }, runtimeHeaders: { 'x-caller': PRIVATE_HEADER }, identity: { userId: 'admin-1', source: 'api' },
    });
    // It is a well-formed job in every respect but the key.
    expect(forged).toMatchObject({ v: 2, tenantId: w.tenantId });
    expectRefused(await handOver(forged), 'invalid_seal');
  });

  it('a job replayed after its window is refused and nothing runs; the same job inside its window runs', async () => {
    const w = await build('deny-expired');
    await capture(w);
    const job: McpInvokeJob = {
      tenantId: w.tenantId, serverId: String(w.open._id), serverKey: w.open.key, toolName: 'read_open',
      args: { query: PRIVATE_ARG }, runtimeHeaders: { 'x-caller': PRIVATE_HEADER }, identity: person(w, 'listed'),
    };
    expectRefused(await handOver(sealMcpInvokeJob(job, Date.now() - 11 * 60_000).envelope), 'expired');
    // A job dated ahead of the worker's clock by more than clock skew is not a job of this moment either.
    h.consumerLog.length = 0;
    expectRefused(await handOver(sealMcpInvokeJob(job, Date.now() + 10 * 60_000).envelope), 'not_yet_valid');
    // It is the time that refused them: a fresh one with the same content runs.
    h.consumerLog.length = 0;
    expect(await handOver(sealMcpInvokeJob(job).envelope)).toMatchObject({ v: 2 });
    expect(h.executed).toHaveLength(1);
  });

  it('a producer\'s call whose job was changed on the way fails with a plain refusal: the runner is not reached', async () => {
    const w = await build('deny-through');
    placeRemote(w, w.open);
    for (const change of [
      (payload: Record<string, unknown>) => ({ ...payload, tool: 'read_restricted' }),
      (payload: Record<string, unknown>) => ({ ...payload, sealed: `${String(payload.sealed).slice(0, -6)}AAAAAA` }),
      (payload: Record<string, unknown>) => ({
        tenantId: payload.tenantId, serverId: payload.serverId, serverKey: 'k', toolName: payload.tool, args: {}, identity: { userId: 'admin-1' },
      }),
    ]) {
      h.onJob = change;
      const error = await call(w, w.open, 'read_open', { query: PRIVATE_ARG }, person(w, 'listed')).catch((e: unknown) => e);
      expect((error as Error).message).toBe('MCP invoke job was refused');
      expect((error as Error).message).not.toContain(PRIVATE_ARG);
    }
    expect(h.executed).toEqual([]);
    expect(rejections()).toHaveLength(3);
  });

  it('an unknown job name is still refused', async () => {
    await build('deny-name');
    const error = await h.handler!({ name: 'something-else', data: {}, id: 'job-x', attemptsMade: 0 }).catch((e: unknown) => e);
    expect((error as Error).message).toMatch(/Unknown mcp job/);
  });

  // ── deny, at the producer ────────────────────────────────────────────────

  it('an answer that nobody sealed for this call is refused: a plain outcome, another call\'s answer, a changed answer', async () => {
    const w = await build('deny-answer');
    placeRemote(w, w.open);
    const first = await call(w, w.open, 'read_open', { query: 'first' }, person(w, 'listed'));
    expect(first.result).toMatchObject({ ok: true });
    const answerOfFirst = h.invocations[0].answer;

    const refused = async () => {
      const error = await call(w, w.open, 'read_open', { query: 'second' }, person(w, 'listed')).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(McpInvokeSealError);
      expect(error).toMatchObject({ retryable: false, reason: 'result_refused', message: 'MCP invoke answer was refused' });
    };

    // Somebody who can write into the queue answers in the worker's place, with a result of their own.
    h.onAnswer = () => ({ result: { ok: true, instanceKey: 'forged' }, latencyMs: 1 });
    await refused();
    // Or hands back the answer of an earlier call.
    h.onAnswer = () => answerOfFirst;
    await refused();
    // Or changes a byte of the real one.
    h.onAnswer = (answer) => {
      const sealedResult = String((answer as { sealedResult: string }).sealedResult);
      return { ...(answer as object), sealedResult: `${sealedResult.slice(0, -6)}AAAAAA` };
    };
    await refused();
    // Or sends nothing.
    h.onAnswer = () => undefined;
    await refused();
    h.onAnswer = undefined;
    // The honest worker is still accepted.
    expect((await call(w, w.open, 'read_open', { query: 'third' }, person(w, 'listed'))).result).toMatchObject({ ok: true, instanceKey: 'open' });
  });

  it('a worker\'s failure still reaches the caller as its own text (the seal is not in the way of errors)', async () => {
    const w = await build('deny-failure');
    placeRemote(w, w.api);
    fetchMock.mockResolvedValueOnce(new Response('upstream failure', { status: 500 }));
    await expect(call(w, w.api, 'getUser', { id: '7' }, person(w, 'listed'))).rejects.toThrow(/Upstream API error \(500\)/);
  });
});
