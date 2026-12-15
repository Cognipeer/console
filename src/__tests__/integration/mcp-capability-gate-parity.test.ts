/**
 * The launch capability gate inside the REAL `createMcpServer` / `updateMcpServer` (SQLite and MongoDB; PostgreSQL when
 * PARITY_POSTGRES_URL is set): a stdio server that starts a process of the gateway host needs the subprocess capability
 * (MCP admin), a stdio server that runs in a sandbox and an internal server on a sandbox provider need the sandbox one
 * (Sandbox write in the project), whichever entry point calls the service.
 *  - deny: no answer, a "no", an answer that cannot be given (the engine is unavailable): nothing is stored, nothing is
 *    discovered or started (the discovery spies are not called), the typed refusal names the capability and the field;
 *  - allow: a "yes" creates the server and discovers its tools; other source types are never asked;
 *  - update: only a request that sends the launch settings is asked; re-saving the same sandbox launch asks nothing.
 * Discovery and the internal providers are stubbed: nothing opens a socket or starts a process.
 */
import { afterAll, beforeEach, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  remoteDiscover: vi.fn(),
  stdioDiscover: vi.fn(),
  discoverToolsForServer: vi.fn(),
}));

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

vi.mock('@/lib/services/mcp/remoteMcpClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/mcp/remoteMcpClient')>()),
  remoteDiscover: hoisted.remoteDiscover,
}));

vi.mock('@/lib/services/mcp/stdioRunner', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/mcp/stdioRunner')>()),
  stdioDiscover: hoisted.stdioDiscover,
  isStdioRunnerEnabled: () => true,
}));

vi.mock('@/lib/services/mcp/serverDiscovery', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/mcp/serverDiscovery')>()),
  discoverToolsForServer: hoisted.discoverToolsForServer,
}));

// The internal providers: the sandbox ones need the enterprise module and a sandbox; the gate is what is tested.
vi.mock('@/lib/services/mcp/internal/registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/mcp/internal/registry')>();
  const stub = (id: string) => ({
    id,
    label: id,
    description: id,
    configFields: [],
    tokenOnly: id !== 'knowledge-base',
    listInstances: async () => [],
    validateInstance: async () => undefined,
    buildTools: async () => ({ tools: [{ name: `${id}_tool`, description: id, inputSchema: { type: 'object', properties: {} } }], suggestedName: id }),
    execute: async () => ({}),
  });
  const stubs = new Map(['sandbox', 'sandbox-instance', 'knowledge-base', 'browser'].map((id) => [id, stub(id)]));
  return {
    ...actual,
    requireInternalMcpProvider: (id: string) => stubs.get(id) ?? actual.requireInternalMcpProvider(id),
  };
});

import type { DatabaseProvider, IMcpServer } from '@/lib/database';
import { createMcpServer, updateMcpServer } from '@/lib/services/mcp';
import { McpCapabilityForbiddenError, type McpCapabilities } from '@/lib/services/mcp/capabilityGate';
import { MCP_SECRET_MASK } from '@/lib/services/mcp/secretVault';
import { mcpSandboxRunner } from '@/enterprise/registry';
import { capabilitiesAnswering } from '../helpers/mcp-capabilities';
import { describeForEachProvider } from './db-parity.helper';

const USER = 'user-1';
const PROJECT = 'proj-1';
const SUBPROCESS = { runtime: 'npx' as const, packageName: '@acme/mcp@1.0.0', executionMode: 'subprocess' as const };
const SANDBOX = { runtime: 'npx' as const, packageName: '@acme/mcp@1.0.0', args: ['--read-only'], env: { API_KEY: 'a-secret-value' }, executionMode: 'sandbox' as const, sandbox: { templateKey: 'base' } };
const TOOL = { name: 'search', description: 'search', inputSchema: { type: 'object' as const, properties: {} } };

type Input = Parameters<typeof createMcpServer>[4];

describeForEachProvider('MCP launch capability gate in the service', (getDb) => {
  let db: DatabaseProvider;
  let dbName: string;
  let tenantId: string;
  let seq = 0;
  const previousRunner = mcpSandboxRunner.current;

  beforeEach(async () => {
    hoisted.getDatabase.mockImplementation(async () => getDb());
    db = getDb();
    const slug = `mcpgate-${Date.now()}-${seq++}-${Math.random().toString(36).slice(2, 7)}`;
    dbName = `tenant_${slug}`;
    const tenant = await db.createTenant({ companyName: 'MCP Gate', slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    tenantId = String(tenant._id);
    // The sandbox mode needs the enterprise runner to exist; discovery is stubbed.
    mcpSandboxRunner.current = {} as never;
    hoisted.remoteDiscover.mockReset().mockResolvedValue({ tools: [TOOL], instructions: undefined });
    hoisted.stdioDiscover.mockReset().mockResolvedValue({ tools: [TOOL], instructions: undefined });
    hoisted.discoverToolsForServer.mockReset().mockResolvedValue({ tools: [TOOL], instructions: undefined });
  });

  afterAll(async () => {
    mcpSandboxRunner.current = previousRunner;
    // Audit rows of creates are written without waiting: let the last ones land.
    await new Promise((resolve) => setTimeout(resolve, 100));
  });

  const create = (input: Partial<Input>, options?: NonNullable<Parameters<typeof createMcpServer>[6]>) =>
    createMcpServer(dbName, tenantId, USER, PROJECT, { name: 'Gate', upstreamAuth: { type: 'none' }, ...input } as Input, undefined, options);

  const stdioInput = (stdioConfig: NonNullable<Input['stdioConfig']>): Partial<Input> => ({ sourceType: 'stdio', stdioConfig });
  const internalInput = (provider: string) => ({ sourceType: 'internal' as const, internalConfig: { provider, instanceKey: 'inst-1' } } as Partial<Input>);

  const rows = () => db.runWithTenant!(dbName, () => db.listMcpServers({ projectId: PROJECT }));
  const stored = (id: string) => db.runWithTenant!(dbName, () => db.findMcpServerById(id));

  /** Nothing was stored, discovered or started. */
  async function expectNothingHappened() {
    expect(await rows()).toHaveLength(0);
    expect(hoisted.stdioDiscover).not.toHaveBeenCalled();
    expect(hoisted.discoverToolsForServer).not.toHaveBeenCalled();
    expect(hoisted.remoteDiscover).not.toHaveBeenCalled();
  }

  // ── create ───────────────────────────────────────────────────────────────

  it('a stdio subprocess server is refused with no answer at all, and nothing is stored or started', async () => {
    const error = await create(stdioInput(SUBPROCESS)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(McpCapabilityForbiddenError);
    expect(error).toMatchObject({ code: 'stdio_subprocess', field: 'stdioConfig' });
    await expectNothingHappened();
  });

  it('a stdio subprocess server is refused on a "no" (asked once), and an allowed one is created and discovered', async () => {
    const no = capabilitiesAnswering({ stdioSubprocess: false, sandboxServing: true });
    await expect(create(stdioInput(SUBPROCESS), { capabilities: no.capabilities })).rejects.toMatchObject({ code: 'stdio_subprocess' });
    expect(no.stdioSubprocess).toHaveBeenCalledTimes(1);
    expect(no.sandboxServing).not.toHaveBeenCalled();
    await expectNothingHappened();

    const yes = capabilitiesAnswering({ stdioSubprocess: true });
    const server = await create(stdioInput(SUBPROCESS), { capabilities: yes.capabilities });
    expect(server).toMatchObject({ sourceType: 'stdio', stdioConfig: { executionMode: 'subprocess' } });
    expect(hoisted.stdioDiscover).toHaveBeenCalledTimes(1);
    expect(await rows()).toHaveLength(1);
    expect(await stored(String(server._id))).toMatchObject({ sourceType: 'stdio' });
  });

  it('a stdio server in a sandbox needs Sandbox write, not MCP admin', async () => {
    const adminOnly = capabilitiesAnswering({ stdioSubprocess: true, sandboxServing: false });
    await expect(create(stdioInput(SANDBOX), { capabilities: adminOnly.capabilities })).rejects.toMatchObject({ code: 'sandbox_serving', field: 'stdioConfig' });
    expect(adminOnly.stdioSubprocess).not.toHaveBeenCalled();
    await expect(create(stdioInput(SANDBOX))).rejects.toBeInstanceOf(McpCapabilityForbiddenError);
    await expectNothingHappened();

    const sandboxWriter = capabilitiesAnswering({ stdioSubprocess: false, sandboxServing: true });
    const server = await create(stdioInput(SANDBOX), { capabilities: sandboxWriter.capabilities });
    expect(server).toMatchObject({ sourceType: 'stdio', stdioConfig: { executionMode: 'sandbox' } });
    // provisioned after the record exists, never as a process of this host
    expect(hoisted.discoverToolsForServer).toHaveBeenCalledTimes(1);
    expect(hoisted.stdioDiscover).not.toHaveBeenCalled();
  });

  it('an internal server on a sandbox provider needs Sandbox write; another internal provider asks nothing', async () => {
    for (const provider of ['sandbox', 'sandbox-instance']) {
      await expect(create(internalInput(provider))).rejects.toMatchObject({ code: 'sandbox_serving', field: 'internalConfig' });
      const no = capabilitiesAnswering({ stdioSubprocess: true, sandboxServing: false });
      await expect(create(internalInput(provider), { capabilities: no.capabilities })).rejects.toMatchObject({ code: 'sandbox_serving' });
    }
    expect(await rows()).toHaveLength(0);

    const yes = capabilitiesAnswering({ sandboxServing: true });
    for (const provider of ['sandbox', 'sandbox-instance']) {
      const server = await create({ ...internalInput(provider), name: `On ${provider}` }, { capabilities: yes.capabilities });
      expect(server).toMatchObject({ sourceType: 'internal' });
    }
    const none = capabilitiesAnswering({});
    const kb = await create({ ...internalInput('knowledge-base'), name: 'Kb' }, { capabilities: none.capabilities });
    expect(kb).toMatchObject({ sourceType: 'internal' });
    expect(none.sandboxServing).not.toHaveBeenCalled();
    expect(await rows()).toHaveLength(3);
  });

  it('an internal server on the browser provider needs MCP admin (the subprocess answer), not Sandbox write; the callbacks are asked once and nothing is stored on a refusal', async () => {
    // no answer at all, and a "no" to the subprocess question, refuse; Sandbox write alone does not help
    await expect(create(internalInput('browser'))).rejects.toMatchObject({ code: 'stdio_subprocess', field: 'internalConfig' });
    const no = capabilitiesAnswering({ stdioSubprocess: false, sandboxServing: true });
    await expect(create(internalInput('browser'), { capabilities: no.capabilities })).rejects.toMatchObject({ code: 'stdio_subprocess', field: 'internalConfig' });
    expect(no.stdioSubprocess).toHaveBeenCalledTimes(1);
    expect(no.sandboxServing).not.toHaveBeenCalled();
    await expectNothingHappened();

    // MCP admin creates it, and no sandbox question is asked
    const yes = capabilitiesAnswering({ stdioSubprocess: true });
    const server = await create({ ...internalInput('browser'), name: 'Browser' }, { capabilities: yes.capabilities });
    expect(server).toMatchObject({ sourceType: 'internal' });
    expect(yes.stdioSubprocess).toHaveBeenCalledTimes(1);
    expect(yes.sandboxServing).not.toHaveBeenCalled();
    expect(await rows()).toHaveLength(1);
  });

  it('an engine that cannot decide MCP admin refuses a browser server too: nothing is stored', async () => {
    const unavailable = new Error('authorization_unavailable');
    const down = capabilitiesAnswering({ stdioSubprocess: unavailable });
    await expect(create(internalInput('browser'), { capabilities: down.capabilities })).rejects.toBe(unavailable);
    await expectNothingHappened();
  });

  it('remote and OpenAPI servers are created with no answers and never ask', async () => {
    const asked = capabilitiesAnswering({});
    const remote = await create({ name: 'Remote', sourceType: 'remote', remoteConfig: { url: 'https://mcp.example.com/mcp', transport: 'streamable-http' } }, { capabilities: asked.capabilities });
    const openapi = await create({
      name: 'Api',
      sourceType: 'openapi',
      openApiSpec: JSON.stringify({ openapi: '3.0.0', info: { title: 'T', version: '1' }, servers: [{ url: 'https://api.example.com' }], paths: { '/x': { get: { operationId: 'getX', responses: { 200: { description: 'ok' } } } } } }),
    });
    expect([remote.sourceType, openapi.sourceType]).toEqual(['remote', 'openapi']);
    expect(asked.stdioSubprocess).not.toHaveBeenCalled();
    expect(asked.sandboxServing).not.toHaveBeenCalled();
    expect(await rows()).toHaveLength(2);
  });

  it('a composite of existing servers is created with no launch answers (it needs the member-use answer instead)', async () => {
    const remote = await create({ name: 'Member', sourceType: 'remote', remoteConfig: { url: 'https://mcp.example.com/mcp', transport: 'streamable-http' } });
    const composite = await create(
      { name: 'Composite', sourceType: 'composite', compositeConfig: { members: [{ serverId: String(remote._id) }] } },
      { canUseCompositeMember: async () => true },
    );
    expect(composite).toMatchObject({ sourceType: 'composite' });
  });

  it('an answer that cannot be given (the policy engine is unavailable) propagates: nothing is stored or started', async () => {
    const unavailable = Object.assign(new Error('authorization_unavailable'), { status: 503 });
    const down = capabilitiesAnswering({ stdioSubprocess: unavailable, sandboxServing: unavailable });
    await expect(create(stdioInput(SUBPROCESS), { capabilities: down.capabilities })).rejects.toBe(unavailable);
    await expect(create(stdioInput(SANDBOX), { capabilities: down.capabilities })).rejects.toBe(unavailable);
    await expect(create(internalInput('sandbox'), { capabilities: down.capabilities })).rejects.toBe(unavailable);
    await expectNothingHappened();
  });

  it('a refusal leaves no half-written record: the key is free for the next, allowed, create', async () => {
    await expect(create({ ...stdioInput(SUBPROCESS), key: 'fs-tools' })).rejects.toBeInstanceOf(McpCapabilityForbiddenError);
    expect(await db.runWithTenant!(dbName, () => db.findMcpServerByKey('fs-tools', PROJECT))).toBeNull();
    const yes = capabilitiesAnswering({ stdioSubprocess: true });
    expect(await create({ ...stdioInput(SUBPROCESS), key: 'fs-tools' }, { capabilities: yes.capabilities })).toMatchObject({ key: 'fs-tools' });
  });

  // ── update ───────────────────────────────────────────────────────────────

  const allowAll = capabilitiesAnswering({ stdioSubprocess: true, sandboxServing: true }).capabilities;
  // The stored-credentials rule (MCP admin to move a server that keeps its secrets) is another test's subject: it is allowed here.
  const update = (server: IMcpServer, input: Record<string, unknown>, options: { capabilities?: McpCapabilities } = {}) =>
    updateMcpServer(dbName, String(server._id), USER, input as never, undefined, { canMoveStoredSecrets: async () => true, ...options });

  it('an update that sends the subprocess launch is asked for MCP admin; one that sends no launch settings asks nothing', async () => {
    const server = await create(stdioInput(SUBPROCESS), { capabilities: allowAll });
    hoisted.stdioDiscover.mockClear();

    await expect(update(server, { stdioConfig: SUBPROCESS })).rejects.toMatchObject({ code: 'stdio_subprocess' });
    const no = capabilitiesAnswering({ stdioSubprocess: false });
    await expect(update(server, { stdioConfig: { ...SUBPROCESS, args: ['--other'] } }, { capabilities: no.capabilities })).rejects.toBeInstanceOf(McpCapabilityForbiddenError);
    expect(hoisted.stdioDiscover).not.toHaveBeenCalled();
    expect(await stored(String(server._id))).toMatchObject({ name: 'Gate', stdioConfig: { executionMode: 'subprocess' } });

    // an edit that carries no launch settings needs no capability at all
    expect(await update(server, { name: 'Renamed', description: 'new text' })).toMatchObject({ name: 'Renamed' });

    const yes = capabilitiesAnswering({ stdioSubprocess: true });
    const changed = await update(server, { stdioConfig: { ...SUBPROCESS, args: ['--other'] } }, { capabilities: yes.capabilities });
    expect(changed).toMatchObject({ stdioConfig: { args: ['--other'] } });
    expect(hoisted.stdioDiscover).toHaveBeenCalledTimes(1);
  });

  it('switching a server to the subprocess mode needs MCP admin, to the sandbox mode needs Sandbox write', async () => {
    const sandboxServer = await create(stdioInput(SANDBOX), { capabilities: allowAll });
    const sandboxWriter = capabilitiesAnswering({ stdioSubprocess: false, sandboxServing: true });
    await expect(update(sandboxServer, { stdioConfig: SUBPROCESS }, { capabilities: sandboxWriter.capabilities })).rejects.toMatchObject({ code: 'stdio_subprocess' });
    expect(hoisted.stdioDiscover).not.toHaveBeenCalled();

    const subprocessServer = await create({ ...stdioInput(SUBPROCESS), name: 'Proc' }, { capabilities: allowAll });
    const adminOnly = capabilitiesAnswering({ stdioSubprocess: true, sandboxServing: false });
    await expect(update(subprocessServer, { stdioConfig: SANDBOX }, { capabilities: adminOnly.capabilities })).rejects.toMatchObject({ code: 'sandbox_serving', field: 'stdioConfig' });
    expect(await stored(String(subprocessServer._id))).toMatchObject({ stdioConfig: { executionMode: 'subprocess' } });
  });

  it('a sandbox server: changing how it launches needs Sandbox write; re-saving the same launch settings, or other settings, does not', async () => {
    const server = await create(stdioInput(SANDBOX), { capabilities: allowAll });
    const no = capabilitiesAnswering({ stdioSubprocess: true, sandboxServing: false });
    const masked = { ...SANDBOX, env: { API_KEY: MCP_SECRET_MASK } };

    // as the edit form sends it back: same launch, the environment masked
    expect(await update(server, { name: 'Resaved', stdioConfig: masked }, { capabilities: no.capabilities })).toMatchObject({ name: 'Resaved' });
    expect(no.sandboxServing).not.toHaveBeenCalled();

    for (const next of [
      { ...masked, args: ['--write'] },
      { ...masked, packageName: '@acme/other@2.0.0' },
      { ...masked, env: { API_KEY: 'a-different-value' } },
      { ...masked, sandbox: { templateKey: 'gpu' } },
    ]) {
      await expect(update(server, { stdioConfig: next }, { capabilities: no.capabilities })).rejects.toMatchObject({ code: 'sandbox_serving' });
    }
    expect(await stored(String(server._id))).toMatchObject({ stdioConfig: { args: ['--read-only'] } });

    const yes = capabilitiesAnswering({ sandboxServing: true });
    expect(await update(server, { stdioConfig: { ...masked, args: ['--write'] } }, { capabilities: yes.capabilities })).toMatchObject({ stdioConfig: { args: ['--write'] } });
  });

  it('an internal server: sending a sandbox provider needs Sandbox write; renaming it, or a server on another provider, does not', async () => {
    const onSandbox = await create(internalInput('sandbox'), { capabilities: allowAll });
    const no = capabilitiesAnswering({ stdioSubprocess: true, sandboxServing: false });
    await expect(update(onSandbox, { internalConfig: { provider: 'sandbox-instance', instanceKey: 'inst-2' } }, { capabilities: no.capabilities })).rejects.toMatchObject({ code: 'sandbox_serving', field: 'internalConfig' });
    await expect(update(onSandbox, { internalConfig: { provider: 'sandbox', instanceKey: 'inst-1' } })).rejects.toBeInstanceOf(McpCapabilityForbiddenError);
    expect(await update(onSandbox, { name: 'Renamed' })).toMatchObject({ name: 'Renamed' });

    const onKb = await create({ ...internalInput('knowledge-base'), name: 'Kb' });
    expect(await update(onKb, { internalConfig: { provider: 'knowledge-base', instanceKey: 'kb-2' } })).toMatchObject({ sourceType: 'internal' });

    const yes = capabilitiesAnswering({ sandboxServing: true });
    expect(await update(onSandbox, { internalConfig: { provider: 'sandbox', instanceKey: 'inst-3' } }, { capabilities: yes.capabilities })).toMatchObject({ sourceType: 'internal' });
  });

  it('an internal server: switching it to the browser provider needs MCP admin; a browser server that already exists keeps working and is renamed freely', async () => {
    const onKb = await create({ ...internalInput('knowledge-base'), name: 'Kb' });
    const no = capabilitiesAnswering({ stdioSubprocess: false, sandboxServing: true });
    await expect(update(onKb, { internalConfig: { provider: 'browser', instanceKey: 'b1' } }, { capabilities: no.capabilities })).rejects.toMatchObject({ code: 'stdio_subprocess', field: 'internalConfig' });
    await expect(update(onKb, { internalConfig: { provider: 'browser', instanceKey: 'b1' } })).rejects.toBeInstanceOf(McpCapabilityForbiddenError);
    // nothing changed
    expect(await stored(String(onKb._id))).toMatchObject({ metadata: { internal: { provider: 'knowledge-base' } } });

    const yes = capabilitiesAnswering({ stdioSubprocess: true });
    const switched = await update(onKb, { internalConfig: { provider: 'browser', instanceKey: 'b1' } }, { capabilities: yes.capabilities });
    expect(switched).toMatchObject({ sourceType: 'internal', metadata: { internal: { provider: 'browser' } } });
    if (!switched) throw new Error('the server was not found');

    // a browser server made by an admin stays usable: edits that send no internal config ask nothing, pointing it at another browser asks again
    expect(await update(switched, { name: 'Renamed browser' })).toMatchObject({ name: 'Renamed browser' });
    await expect(update(switched, { internalConfig: { provider: 'browser', instanceKey: 'b2' } }, { capabilities: no.capabilities })).rejects.toMatchObject({ code: 'stdio_subprocess' });
    // switching it away needs nothing from MCP admin
    expect(await update(switched, { internalConfig: { provider: 'knowledge-base', instanceKey: 'kb-3' } })).toMatchObject({ sourceType: 'internal' });
  });

  it('a remote server is edited with no answers, and an unknown server answers null before anything is asked', async () => {
    const remote = await create({ name: 'Remote', sourceType: 'remote', remoteConfig: { url: 'https://mcp.example.com/mcp', transport: 'streamable-http' } });
    expect(await update(remote, { name: 'Renamed remote' })).toMatchObject({ name: 'Renamed remote' });
    const asked = capabilitiesAnswering({});
    expect(await updateMcpServer(dbName, '0'.repeat(24), USER, { stdioConfig: SUBPROCESS } as never, undefined, { capabilities: asked.capabilities })).toBeNull();
    expect(asked.stdioSubprocess).not.toHaveBeenCalled();
  });
});
