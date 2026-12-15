/**
 * Integration test — MCP calls routed to another node through the job queue.
 *
 * The producer sends ids and a sealed payload, not the server record; the consumer opens the seal, binds the
 * server's tenant database for the whole execution, loads the record itself
 * and runs against THAT. A job in a plain shape (the whole record, or ids only) is refused.
 * (The seal itself is covered by p3-mcp-invoke-job-seal*.test.ts.)
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const tmpRoot = mkdtempSync(path.join(tmpdir(), 'cognipeer-mcp-queue-consumer-'));
process.env.DB_PROVIDER = 'sqlite';
process.env.SQLITE_DATA_DIR = tmpRoot;
process.env.MAIN_DB_NAME = 'mcp_queue_consumer_main';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-mcp-queue-consumer-tests';

vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async (host: string) => {
    if (host === 'api.example.com') return [{ address: '93.184.216.34', family: 4 }];
    throw new Error(`ENOTFOUND ${host}`);
  }),
}));

const queue = vi.hoisted(() => ({
  handler: undefined as undefined | ((ctx: { name: string; data: unknown }) => Promise<unknown>),
  routed: [] as Array<{ ctx: unknown; payload: Record<string, unknown> }>,
  /** When set, the router answers with this instead of running the local handler (somebody answers in a worker's place). */
  forged: undefined as undefined | { buildPayload: boolean; answer: unknown },
}));

vi.mock('@/lib/core/queue', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/core/queue')>();
  return {
    ...actual,
    getQueue: vi.fn(async () => ({
      consume: (_queueName: string, handler: typeof queue.handler) => {
        queue.handler = handler;
      },
    })),
  };
});

// Route every call "to another node": record what would be enqueued (the payload is built only when a call leaves
// the node), then run the local handler as the producer's fallback.
vi.mock('@/lib/core/cluster', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/core/cluster')>();
  return {
    ...actual,
    routeInstanceCall: vi.fn(async (
      ctx: unknown,
      payload: Record<string, unknown> | (() => Record<string, unknown>),
      local: () => Promise<unknown>,
    ) => {
      if (queue.forged && !queue.forged.buildPayload) return queue.forged.answer;
      queue.routed.push({ ctx, payload: typeof payload === 'function' ? payload() : payload });
      if (queue.forged) return queue.forged.answer;
      return local();
    }),
  };
});

import { reloadConfig } from '@/lib/core/config';
import { disconnectDatabase, getDatabase } from '@/lib/database';
import type { IMcpServer } from '@/lib/database';
import { createMcpServer, executeMcpTool, updateMcpServer } from '@/lib/services/mcp';
import { startMcpQueueConsumer } from '@/lib/services/mcp/mcpConsumer';
import {
  McpInvokeSealError,
  openMcpInvokeJob,
  openMcpInvokeResult,
  sealMcpInvokeJob,
  type McpInvokeJob,
} from '@/lib/services/mcp/mcpJobSeal';
import type { McpToolOutcome } from '@/lib/services/mcp/mcpService';

const TENANT_A_DB = 'mcp_queue_tenant_a';
const TENANT_B_DB = 'mcp_queue_tenant_b';
const USER_ID = 'user-1';
const TOKEN = 'QUEUE-UPSTREAM-TOKEN-777';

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

let tenantAId: string;
let tenantBId: string;
let serverA: IMcpServer;
let fetchMock: ReturnType<typeof vi.fn>;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function job(data: Record<string, unknown>, name = 'invoke') {
  if (!queue.handler) throw new Error('consumer not started');
  return queue.handler({ name, data });
}

/** A job as a producing node writes it: sealed. Resolves with what the producer would read from the answer. */
async function sealedJob(content: Omit<McpInvokeJob, 'serverKey'> & { serverKey?: string }): Promise<McpToolOutcome> {
  const { envelope, ref } = sealMcpInvokeJob({ serverKey: serverA.key, ...content });
  const answer = await job(JSON.parse(JSON.stringify(envelope)));
  return openMcpInvokeResult<McpToolOutcome>(JSON.parse(JSON.stringify(answer)), ref);
}

/** The queue refuses (and does not run) a job that is not sealed. */
async function expectRefused(data: Record<string, unknown>) {
  const error = await job(data).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(McpInvokeSealError);
  expect(error).toMatchObject({ retryable: false, message: 'MCP invoke job was refused' });
  expect(fetchMock).not.toHaveBeenCalled();
}

async function lastErrorInTenantA(): Promise<IMcpServer['lastError']> {
  const db = await getDatabase();
  return db.runWithTenant!(TENANT_A_DB, async () => (await db.findMcpServerById(String(serverA._id)))?.lastError ?? null);
}

beforeAll(async () => {
  reloadConfig();
  const db = await getDatabase();
  const a = await db.createTenant({
    companyName: 'Queue A', slug: 'queue-a', dbName: TENANT_A_DB, licenseType: 'FREE', ownerId: 'owner-a',
  });
  const b = await db.createTenant({
    companyName: 'Queue B', slug: 'queue-b', dbName: TENANT_B_DB, licenseType: 'FREE', ownerId: 'owner-b',
  });
  tenantAId = String(a._id);
  tenantBId = String(b._id);

  serverA = await createMcpServer(TENANT_A_DB, tenantAId, USER_ID, undefined, {
    name: 'Queue Server',
    openApiSpec: SPEC,
    upstreamAuth: { type: 'token', token: TOKEN },
  });
  await startMcpQueueConsumer();
});

afterAll(async () => {
  await disconnectDatabase();
  rmSync(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  queue.routed.length = 0;
  queue.forged = undefined;
  fetchMock = vi.fn(async () => jsonResponse({ id: '7' }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.MCP_LAST_ERROR_THROTTLE_MS;
  reloadConfig();
});

describe('producer — the job carries ids and a sealed payload, not the server record', () => {
  it('enqueues the identifiers in the clear and everything else sealed', async () => {
    await executeMcpTool(serverA, 'getUser', { id: '7' }, { 'x-caller': 'caller-header-value' }, { userId: USER_ID, source: 'api' });

    expect(queue.routed).toHaveLength(1);
    const payload = queue.routed[0].payload;
    expect(Object.keys(payload).sort()).toEqual(['nonce', 'sealed', 'serverId', 'tenantId', 'tool', 'v']);
    expect(payload).toMatchObject({ v: 2, tenantId: tenantAId, serverId: String(serverA._id), tool: 'getUser' });
    const text = JSON.stringify(payload);
    for (const hidden of ['upstreamAuth', 'openApiSpec', 'caller-header-value', USER_ID, serverA.key, TOKEN, 'args', 'identity', 'runtimeHeaders']) {
      expect(text, hidden).not.toContain(hidden);
    }
    // The node that runs it opens exactly what was sent.
    const opened = openMcpInvokeJob(payload);
    expect(opened).toMatchObject({ ok: true, job: {
      tenantId: tenantAId,
      serverId: String(serverA._id),
      serverKey: serverA.key,
      toolName: 'getUser',
      args: { id: '7' },
      runtimeHeaders: { 'x-caller': 'caller-header-value' },
      identity: { userId: USER_ID, source: 'api' },
    } });
  });

  it('refuses an answer that nobody sealed for the call it sent: a plain outcome, with the call sent or with nothing sent', async () => {
    for (const buildPayload of [true, false]) {
      queue.forged = { buildPayload, answer: { result: { id: 'forged' }, latencyMs: 1 } };
      const error = await executeMcpTool(serverA, 'getUser', { id: '7' }).catch((e: unknown) => e);
      expect(error, `buildPayload=${buildPayload}`).toBeInstanceOf(McpInvokeSealError);
      expect(error).toMatchObject({ retryable: false, reason: 'result_refused' });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('runs a record that has no id locally instead of routing it', async () => {
    const unsaved: IMcpServer = { ...serverA };
    delete unsaved._id;
    await executeMcpTool(unsaved, 'getUser', { id: '7' });
    expect(queue.routed).toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('consumer — the worker loads the record and binds the tenant', () => {
  it('executes a sealed job against the stored server and answers sealed', async () => {
    const { envelope, ref } = sealMcpInvokeJob({
      tenantId: tenantAId, serverId: String(serverA._id), serverKey: serverA.key, toolName: 'getUser', args: { id: '7' },
    });
    const answer = await job(JSON.parse(JSON.stringify(envelope)));
    // What waits in the queue store is not the result.
    expect(JSON.stringify(answer)).not.toContain('"id"');
    const result = openMcpInvokeResult<McpToolOutcome>(JSON.parse(JSON.stringify(answer)), ref);

    expect(result.result).toEqual({ id: '7' });
    expect(String(fetchMock.mock.calls[0][0])).toBe('https://api.example.com/v1/users/7');
    expect(new Headers((fetchMock.mock.calls[0][1] as RequestInit).headers).get('authorization')).toBe(`Bearer ${TOKEN}`);
  });

  it('runs inside the job tenant even while the process-global tenant is another one', async () => {
    process.env.MCP_LAST_ERROR_THROTTLE_MS = '0';
    reloadConfig();
    fetchMock.mockResolvedValueOnce(new Response('upstream failure', { status: 500 }));
    const db = await getDatabase();
    // Another request moved the process-global binding to the other tenant.
    await db.switchToTenant(TENANT_B_DB);

    await expect(sealedJob({
      tenantId: tenantAId, serverId: String(serverA._id), toolName: 'getUser', args: { id: '7' },
    })).rejects.toThrow(/Upstream API error \(500\)/);

    // The failure was recorded on tenant A's server — the record lives there.
    await vi.waitFor(async () => expect(await lastErrorInTenantA()).not.toBeNull());
    expect((await lastErrorInTenantA())!.message).toContain('Upstream API error (500)');
  });

  it('refuses a job in a plain shape (the whole record, or ids only) and runs nothing', async () => {
    const shipped = {
      ...serverA,
      upstreamBaseUrl: 'https://other.example.com',
      upstreamAuth: { type: 'none' },
    };
    await expectRefused({ server: shipped, toolName: 'getUser', args: { id: '9' } });
    await expectRefused({
      tenantId: tenantAId, serverId: String(serverA._id), serverKey: serverA.key, toolName: 'getUser', args: { id: '7' },
    });
  });

  it('refuses a job for a server that is no longer active', async () => {
    const disabled = await createMcpServer(TENANT_A_DB, tenantAId, USER_ID, undefined, {
      name: 'Queue Disabled',
      openApiSpec: SPEC,
      upstreamAuth: { type: 'none' },
    });
    await updateMcpServer(TENANT_A_DB, String(disabled._id), USER_ID, { status: 'disabled' });

    await expect(sealedJob({
      tenantId: tenantAId, serverId: String(disabled._id), serverKey: disabled.key, toolName: 'getUser', args: { id: '1' },
    })).rejects.toThrow(/disabled/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not find a server through another tenant, or for an unknown tenant', async () => {
    await expect(sealedJob({
      tenantId: tenantBId, serverId: String(serverA._id), serverKey: serverA.key, toolName: 'getUser', args: { id: '1' },
    })).rejects.toThrow(/not found/i);

    await expect(sealedJob({
      tenantId: 'no-such-tenant', serverId: String(serverA._id), serverKey: serverA.key, toolName: 'getUser', args: { id: '1' },
    })).rejects.toThrow(/unknown tenant/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses jobs that do not identify a server, and unknown job names', async () => {
    await expectRefused({ toolName: 'getUser', args: {} });
    await expectRefused({ tenantId: tenantAId, toolName: 'getUser', args: {} });
    await expectRefused({ server: {}, toolName: 'getUser', args: {} });
    await expect(job({}, 'something-else')).rejects.toThrow(/Unknown mcp job/);
  });
});
