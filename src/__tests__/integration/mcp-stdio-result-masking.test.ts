/**
 * What a stdio MCP server's CALLERS get back of the environment it was started with (OWASP MCP Top 10: MCP01 secret
 * exposure), on SQLite and MongoDB: the real runner (the child is started by a mocked `spawn` and echoes what it was
 * given), the real `executeMcpToolLocal` / `executeMcpTool`, and servers stored in the tenant database with their env
 * sealed, then read back, so what runs is what the database returns.
 *
 *  - a value of the server's own env that the package echoes in its RESULT (text, structured content, a list of
 *    blocks), in an ERROR it reports or on its STDERR tail never reaches the caller: `[REDACTED]` takes its place;
 *  - a value shorter than six characters is left alone, the longer of two nested values goes first, and a result
 *    without a secret is handed back unchanged;
 *  - the same holds for a call that is run for the caller by another node (the outcome travels as data), for a stdio
 *    server that is a member of a composite, and for a server that runs in a sandbox;
 * The runner's own error and stderr masking is pinned without a database in `unit/mcp-stdio-env-masking.test.ts`.
 */
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const hoisted = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  spawn: vi.fn(),
  /** How a call reaches `executeMcpToolLocal`: 'local' (this node) or 'worker-data' (another node runs it; JSON travels back). */
  route: { mode: 'local' as 'local' | 'worker-data' },
}));

vi.mock('node:child_process', () => ({ spawn: hoisted.spawn }));

vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  return {
    ...actual,
    getDatabase: hoisted.getDatabase,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    runWithTenantScope: async (tenantDbName: string, fn: (db: any) => unknown) => {
      const db = await hoisted.getDatabase();
      return db.runWithTenant(tenantDbName, () => fn(db));
    },
  };
});

vi.mock('@/lib/services/availability/serviceAvailability', async () => (await import('../helpers/serviceAvailabilityOpen')).openServiceAvailability());

// A call either runs here or is "run by another node": the worker runs the same handler and the outcome travels as JSON.
vi.mock('@/lib/core/cluster/serviceRouter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/core/cluster/serviceRouter')>();
  return {
    ...actual,
    routeInstanceCall: async (...args: Parameters<typeof actual.routeInstanceCall>) => {
      const [, , localHandler] = args;
      if (hoisted.route.mode === 'worker-data') return JSON.parse(JSON.stringify(await localHandler()));
      return actual.routeInstanceCall(...args);
    },
  };
});

import * as appConfig from '@/lib/core/config';
import type { DatabaseProvider, IMcpServer, IMcpStdioConfig, IMcpTool } from '@/lib/database';
import { executeMcpTool } from '@/lib/services/mcp';
import { executeMcpToolLocal } from '@/lib/services/mcp/mcpService';
import { sealStdioEnv } from '@/lib/services/mcp/secretVault';
import { mcpSandboxRunner } from '@/enterprise/registry';
import { fakeStdioServer, textResult } from '../helpers/fake-stdio-server';
import { describeForEachProvider } from './db-parity.helper';

const KEY = 'crm-key-value-998877';
const OTHER = 'second-secret-445566';

const tool = (name: string, extra: Partial<IMcpTool> = {}): IMcpTool => ({
  name, description: name, inputSchema: { type: 'object', properties: {} }, ...extra,
});

describeForEachProvider('stdio env values in what a caller gets back', (getDb) => {
  let db: DatabaseProvider;
  let tenantId: string;
  let dbName: string;
  const project = 'project-1';
  let seq = 0;
  let fake: ReturnType<typeof fakeStdioServer>;

  const inTenant = <T>(fn: () => Promise<T>) => db.runWithTenant!(dbName, fn);

  /** A server row written directly (its env sealed, as the service stores it) and read back from the database. */
  async function stdioServer(env: Record<string, string> | undefined, mode: IMcpStdioConfig['executionMode'] = 'subprocess'): Promise<IMcpServer> {
    const key = `stdio-${seq++}`;
    const stdioConfig = sealStdioEnv({ runtime: 'npx', packageName: 'some-mcp-package@1.0.0', executionMode: mode, ...(env ? { env } : {}) });
    return inTenant(async () => {
      const created = await db.createMcpServer({
        tenantId, projectId: project, name: key, key, sourceType: 'stdio', stdioConfig, tools: [tool('echo')],
        upstreamAuth: { type: 'none' }, exposure: { protocols: ['streamable-http'], accessMode: 'token' }, status: 'active',
        endpointSlug: `slug-${key}`, totalRequests: 0, createdBy: 'seed',
      } as never);
      return (await db.findMcpServerById(String(created._id)))!;
    });
  }

  /** A composite whose only tool is served by `member`'s `echo`. */
  async function composite(member: IMcpServer): Promise<IMcpServer> {
    const key = `composite-${seq++}`;
    return inTenant(async () => {
      const created = await db.createMcpServer({
        tenantId, projectId: project, name: key, key, sourceType: 'composite', upstreamAuth: { type: 'none' },
        compositeConfig: { members: [{ serverId: String(member._id) }] },
        tools: [tool('member_echo', { origin: { serverId: String(member._id), serverKey: member.key, realName: 'echo' } })],
        exposure: { protocols: ['streamable-http'], accessMode: 'token' }, status: 'active',
        endpointSlug: `slug-${key}`, totalRequests: 0, createdBy: 'seed',
      } as never);
      return (await db.findMcpServerById(String(created._id)))!;
    });
  }

  const callLocal = (server: IMcpServer, name = 'echo') => inTenant(() => executeMcpToolLocal(server, name, {}));
  const callRouted = (server: IMcpServer, name = 'echo') => inTenant(() => executeMcpTool(server, name, {}));
  const failure = (promise: Promise<unknown>) => promise.then(
    () => { throw new Error('expected the call to fail'); },
    (error: Error) => error.message,
  );

  beforeAll(async () => {
    db = getDb();
    hoisted.getDatabase.mockImplementation(async () => getDb());
    const slug = `stdio-mask-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    dbName = `tenant_${slug}`;
    const row = await db.createTenant({ companyName: 'Stdio masking', slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    tenantId = String(row._id);
  });

  beforeEach(() => {
    appConfig.setConfigSource({ name: 'test', get: (key) => ({ MCP_STDIO_ENABLED: 'true', MCP_STDIO_ISOLATE_HOME: 'false' } as Record<string, string>)[key] });
    hoisted.getDatabase.mockImplementation(async () => getDb());
    hoisted.route.mode = 'local';
    fake = fakeStdioServer();
    hoisted.spawn.mockReset();
    hoisted.spawn.mockImplementation(fake.spawn);
    mcpSandboxRunner.current = null;
  });

  afterAll(async () => {
    appConfig.setConfigSource({ name: 'test', get: () => undefined });
    mcpSandboxRunner.current = null;
    await new Promise((resolve) => setTimeout(resolve, 100));
  });

  // ── the result ────────────────────────────────────────────────────────────

  it('masks an env value the package echoes in a text result, and leaves everything around it', async () => {
    const server = await stdioServer({ CRM_KEY: KEY, FEATURE: 'on' });
    fake.script = { kind: 'result', result: textResult(`feature is on; key ${KEY}; again ${KEY}`) };
    const { result } = await callLocal(server);
    expect(result).toBe('feature is on; key [REDACTED]; again [REDACTED]');
    // The child really was given the value: there was something to hide.
    expect(fake.spawned[0].env.CRM_KEY).toBe(KEY);
  });

  it('masks it in structured content, in a JSON text and in a list of text blocks', async () => {
    const server = await stdioServer({ CRM_KEY: KEY, OTHER_KEY: OTHER });

    fake.script = { kind: 'result', result: { structuredContent: { env: { CRM_KEY: KEY }, list: [`x ${OTHER} y`], keep: 'untouched', n: 3 } } };
    expect((await callLocal(server)).result).toEqual({ env: { CRM_KEY: '[REDACTED]' }, list: ['x [REDACTED] y'], keep: 'untouched', n: 3 });

    fake.script = { kind: 'result', result: textResult(JSON.stringify({ token: KEY, user: 'ana' })) };
    expect((await callLocal(server)).result).toEqual({ token: '[REDACTED]', user: 'ana' });

    fake.script = { kind: 'result', result: { content: [{ type: 'text', text: `a ${KEY}` }, { type: 'text', text: `b ${OTHER}` }] } };
    expect((await callLocal(server)).result).toBe('a [REDACTED]\nb [REDACTED]');
  });

  it('masks a value in the spelling a JSON document or a URL carries it in', async () => {
    const odd = 'p@ss "word" 123/456';
    const server = await stdioServer({ ODD: odd });
    fake.script = { kind: 'result', result: textResult(`json ${JSON.stringify(odd).slice(1, -1)} url ${encodeURIComponent(odd)}`) };
    expect((await callLocal(server)).result).toBe('json [REDACTED] url [REDACTED]');
  });

  it('leaves a value shorter than six characters alone', async () => {
    const server = await stdioServer({ FEATURE: 'on', MODE: 'dev', CRM_KEY: KEY });
    fake.script = { kind: 'result', result: textResult(`FEATURE on, MODE dev, hours on call, ${KEY}`) };
    expect((await callLocal(server)).result).toBe('FEATURE on, MODE dev, hours on call, [REDACTED]');
  });

  it('masks the longer of two nested values first, whatever the order of the env', async () => {
    const server = await stdioServer({ PREFIX: 'sk-live', TOKEN: 'sk-live-ABCDEF123456' });
    fake.script = { kind: 'result', result: textResult('token sk-live-ABCDEF123456 (prefix sk-live)') };
    expect((await callLocal(server)).result).toBe('token [REDACTED] (prefix [REDACTED])');
  });

  it('hands back a result that holds no secret exactly as the package sent it', async () => {
    const server = await stdioServer({ CRM_KEY: KEY, FEATURE: 'on' });
    const sent = { structuredContent: { rows: [{ id: 1, name: 'Ana', tags: ['a', 'b'] }], total: 1, note: 'feature on', nested: { deep: { ok: true, nothing: null } } } };
    fake.script = { kind: 'result', result: sent };
    const { result } = await callLocal(server);
    expect(JSON.stringify(result)).toBe(JSON.stringify(sent.structuredContent));
    fake.script = { kind: 'result', result: textResult('a plain sentence, with punctuation.') };
    expect((await callLocal(server)).result).toBe('a plain sentence, with punctuation.');
  });

  it('a server without env has nothing to mask: an echoed value is handed back', async () => {
    const server = await stdioServer(undefined);
    fake.script = { kind: 'result', result: textResult(`echo ${KEY}`) };
    expect((await callLocal(server)).result).toBe(`echo ${KEY}`);
  });

  it('masks only the values of THIS server: another server\'s value is just text', async () => {
    const server = await stdioServer({ CRM_KEY: KEY });
    fake.script = { kind: 'result', result: textResult(`mine ${KEY}, theirs ${OTHER}`) };
    expect((await callLocal(server)).result).toBe(`mine [REDACTED], theirs ${OTHER}`);
  });

  // ── the error and the stderr tail ─────────────────────────────────────────

  it('masks an env value in an error the package reports; its stderr tail does not reach the caller at all', async () => {
    const server = await stdioServer({ CRM_KEY: KEY, FEATURE: 'on' });

    fake.script = { kind: 'rpc-error', message: `rejected CRM_KEY=${KEY} (feature on)` };
    expect(await failure(callLocal(server))).toBe('Upstream error: rejected CRM_KEY=[REDACTED] (feature on)');

    fake.script = { kind: 'result', result: { isError: true, content: [{ type: 'text', text: `bad ${KEY}` }] } };
    expect(await failure(callLocal(server))).toBe('Upstream error: bad [REDACTED]');

    fake.script = { kind: 'exit', stderr: `fatal: CRM_KEY=${KEY} was refused\n` };
    const message = await failure(callLocal(server));
    expect(message).toContain('Stdio MCP server exited (code 1) before responding');
    expect(message).not.toContain('was refused');
    expect(message).not.toContain(KEY);
  });

  // ── the other ways a result reaches a caller ──────────────────────────────

  it('masks it when another node runs the call and the outcome comes back as data', async () => {
    hoisted.route.mode = 'worker-data';
    const server = await stdioServer({ CRM_KEY: KEY });
    fake.script = { kind: 'result', result: textResult(`key ${KEY}`) };
    const outcome = await callRouted(server);
    expect(outcome.result).toBe('key [REDACTED]');
    expect(JSON.stringify(outcome)).not.toContain(KEY);

    fake.script = { kind: 'rpc-error', message: `rejected ${KEY}` };
    expect(await failure(callRouted(server))).toBe('Upstream error: rejected [REDACTED]');
  });

  it('masks it when the server is a member of a composite (run here and run by another node)', async () => {
    const member = await stdioServer({ CRM_KEY: KEY, FEATURE: 'on' });
    const outer = await composite(member);
    fake.script = { kind: 'result', result: textResult(`feature on, key ${KEY}`) };

    for (const mode of ['local', 'worker-data'] as const) {
      hoisted.route.mode = mode;
      const outcome = await (mode === 'local' ? callLocal(outer, 'member_echo') : callRouted(outer, 'member_echo'));
      expect(outcome.result, mode).toBe('feature on, key [REDACTED]');
      expect(JSON.stringify(outcome), mode).not.toContain(KEY);
    }

    fake.script = { kind: 'rpc-error', message: `rejected ${KEY}` };
    expect(await failure(callLocal(outer, 'member_echo'))).toBe('Upstream error: rejected [REDACTED]');
  });

  it('masks it when the server runs in a sandbox', async () => {
    const runner = {
      ensureRunning: vi.fn(async () => ({ instanceId: 'inst-1' })),
      listTools: vi.fn(async () => []),
      callTool: vi.fn(async () => ({ text: `sandbox echo ${KEY}`, list: [KEY] })),
      status: vi.fn(),
      release: vi.fn(),
    };
    mcpSandboxRunner.current = runner as never;
    const server = await stdioServer({ CRM_KEY: KEY }, 'sandbox');
    const { result } = await callLocal(server);
    expect(runner.callTool).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ text: 'sandbox echo [REDACTED]', list: ['[REDACTED]'] });
  });
});
