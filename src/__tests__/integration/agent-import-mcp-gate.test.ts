/**
 * Importing an agent document that embeds MCP servers (`POST /api/agents/import/document`, and its preview), with the
 * REAL gates, the real policy engine and the real `createMcpServer`, on SQLite and MongoDB. Only discovery is stubbed
 * (nothing opens a socket or starts a process).
 *
 * Importing is no way around the MCP routes: a caller who may edit agents but not MCP cannot create a server through a
 * document, a stdio server started as a process of the host needs MCP admin, and one that runs in a sandbox needs
 * Sandbox write in the project. A refusal comes before anything is written (no server, skill or agent is left behind),
 * the engine failing to decide answers 503, and reusing or skipping an embedded server asks nothing of MCP.
 */
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  engineDown: { actions: new Set<string>() },
  /** Which door each MCP admin question came through: `quiet:mcp.admin` (authorize) or `gate:mcp.admin` (authorizeGate). */
  engineCalls: [] as string[],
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

vi.mock('@/lib/services/availability/serviceAvailability', async () => (await import('../helpers/serviceAvailabilityOpen')).openServiceAvailability());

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

// The engine is real; `engineDown` makes it fail to decide the listed actions only. The handler-level questions come
// through two doors: the quiet ones (`authorize`) and the enforced one (`authorizeGate`).
vi.mock('@/lib/iam/engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/iam/engine')>();
  const down = (): Awaited<ReturnType<typeof actual.authorize>> => ({
    allowed: false, reasons: [], errors: ['the engine is down'], obligations: {}, durationUs: 0, failed: true,
  } as unknown as Awaited<ReturnType<typeof actual.authorize>>);
  return {
    ...actual,
    authorize: (input: Parameters<typeof actual.authorize>[0]) => {
      if (String(input.action) === 'mcp.admin') hoisted.engineCalls.push('quiet:mcp.admin');
      return hoisted.engineDown.actions.has(String(input.action)) ? Promise.resolve(down()) : actual.authorize(input);
    },
    authorizeGate: (input: Parameters<typeof actual.authorizeGate>[0]) => {
      if (input.service === 'mcp' && input.level === 'admin') hoisted.engineCalls.push('gate:mcp.admin');
      return input.level && hoisted.engineDown.actions.has(`${input.service}.${input.level}`) ? Promise.resolve(down()) : actual.authorizeGate(input);
    },
  };
});

import type { FastifyInstance } from 'fastify';
import type { DatabaseProvider, IMcpServer, IUser } from '@/lib/database';
import { mcpSandboxRunner } from '@/enterprise/registry';
import { configureIamEngine, resetIamEngineForTests } from '@/lib/iam/engine';
import { compileSpec } from '@/lib/iam/policySpec';
import { resetPrincipalCacheForTests } from '@/lib/iam/principalCache';
import { resetProjectNarrowingCachesForTests } from '@/lib/iam/projectNarrowing';
import { createPolicy } from '@/lib/iam/store';
import { createMcpServer } from '@/lib/services/mcp';
import { hasMaskedOpenApiSpecServers, maskArgs, maskLocatorUrl, maskOpenApiSpecServers } from '@/lib/services/mcp/locatorSecrets';
import { agentsApiPlugin } from '@/server/api/plugins/agents';
import { createFastifyApiTestApp, parseJsonBody } from '../helpers/fastify-api';
import { ALL_MCP_OPTIONS } from '../helpers/mcp-capabilities';
import { describeForEachProvider } from './db-parity.helper';

/**
 * owner: every service. admin: MCP admin, no Sandbox. sbx: MCP write and Sandbox (an administrator-level service).
 * member: MCP write only. importer: may edit agents, only reads MCP.
 */
type Who = 'owner' | 'admin' | 'sbx' | 'member' | 'importer';

interface Tenant {
  dbName: string;
  id: string;
  pj1: string;
  users: Record<Who, IUser>;
}

const TOOL = { name: 'search', description: 'search', inputSchema: { type: 'object' as const, properties: {} } };

const REMOTE = { key: 'docs-remote', name: 'Docs remote', sourceType: 'remote', remoteConfig: { url: 'https://mcp.example.com/mcp', transport: 'streamable-http' }, auth: { type: 'none' } };
const SUBPROCESS = { key: 'files-proc', name: 'Files host process', sourceType: 'stdio', stdioConfig: { runtime: 'npx', packageName: '@acme/mcp@1.0.0', executionMode: 'subprocess' }, auth: { type: 'none' } };
const SANDBOXED = { key: 'files-sbx', name: 'Files in a sandbox', sourceType: 'stdio', stdioConfig: { runtime: 'npx', packageName: '@acme/mcp@1.0.0', args: ['--read-only'], executionMode: 'sandbox', sandbox: { templateKey: 'base' } }, auth: { type: 'none' } };

// What an export writes over the credential parts of an address and of launch arguments.
const MASKED_REMOTE = { ...REMOTE, key: 'docs-masked', remoteConfig: { url: maskLocatorUrl('https://mcp.example.com/mcp?api_key=a-secret-value'), transport: 'streamable-http' } };
const MASKED_STDIO = { ...SUBPROCESS, key: 'files-masked', stdioConfig: { ...SUBPROCESS.stdioConfig, args: maskArgs(['--read-only', '--api-key=a-secret-value']) } };
// A hand-written document whose OpenAPI text has a masked server address and no base URL next to it: the address a
// server created from it would take is the placeholder.
const MASKED_SPEC = maskOpenApiSpecServers(JSON.stringify({
  openapi: '3.0.0',
  info: { title: 'Orders', version: '1' },
  servers: [{ url: 'https://api.example.com/v1?api_key=a-secret-value' }],
  paths: { '/orders': { get: { operationId: 'listOrders', responses: { '200': { description: 'ok' } } } } },
}));
const MASKED_OPENAPI_SERVER = { key: 'orders-masked', name: 'Orders', sourceType: 'openapi', openApiSpec: MASKED_SPEC, auth: { type: 'none' } };
const MASKED_OPENAPI_TOOL = { key: 'crm-masked', name: 'CRM', type: 'openapi', openApiSpec: MASKED_SPEC, auth: { type: 'none' } };

const STDIO_REFUSAL = {
  error: 'Creating or editing a stdio MCP server with subprocess execution requires elevated "mcp" '
    + 'admin permission. Ask a tenant owner/admin, or have one grant your account admin-level MCP permission.',
};
const SANDBOX_REFUSAL = {
  error: 'Running an MCP server in a sandbox needs write access to Sandbox in this project.',
  type: 'sandbox_write_required',
  code: 'sandbox_write_required',
  field: 'stdioConfig',
};
// A document cannot carry an internal server (the import forwards no internal settings), but one that declares a
// browser server must still be asked about, so the check cannot be sidestepped by a crafted document.
const BROWSER = { key: 'a-browser', name: 'A browser', sourceType: 'internal', internalConfig: { provider: 'browser', instanceKey: 'b1' }, auth: { type: 'none' } };
const BROWSER_REFUSAL = {
  error: 'Serving a browser over MCP needs admin access to MCP.',
  type: 'mcp_admin_required',
  code: 'mcp_admin_required',
  field: 'internalConfig',
};
const MCP_WRITE_REFUSAL = {
  type: 'mcp_write_required',
  code: 'mcp_write_required',
  field: 'resources',
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = (res: { body: string }) => parseJsonBody<any>(res.body);

describeForEachProvider('Agent import and the MCP launch gate', (getDb) => {
  let db: DatabaseProvider;
  let app: FastifyInstance;
  let seq = 0;
  const previousRunner = mcpSandboxRunner.current;

  const inTenant = <T>(dbName: string, fn: () => Promise<T>) => db.runWithTenant!(dbName, fn);

  async function build(label: string): Promise<Tenant> {
    const slug = `impgate-${label}-${Date.now()}-${seq++}-${Math.random().toString(36).slice(2, 6)}`;
    const dbName = `tenant_${slug}`;
    const row = await db.createTenant({ companyName: `Import ${label}`, slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    const id = String(row._id);
    return inTenant(dbName, async () => {
      const mk = (name: string, role: 'owner' | 'admin' | 'user', servicePermissions?: Record<string, string>) => db.createUser({
        tenantId: id, email: `${name}@${slug}.example`, name, password: '$2b$10$x', role, licenseId: 'FREE', features: [],
        ...(servicePermissions ? { servicePermissions } : {}),
      } as never);
      const pj1 = String((await db.createProject({ tenantId: id, key: 'pj1', name: 'Project One', createdBy: 'x' }))._id);
      // The chat model the Claude documents below pick (an imported configuration must name one that exists).
      await db.createModel({
        tenantId: id, projectId: pj1, key: 'm', name: 'M', providerKey: 'llm', providerDriver: 'openai', category: 'llm', modelId: 'gpt-6-luna',
        isMultimodal: false, supportsToolCalls: true, settings: {}, pricing: { currency: 'USD', inputTokenPer1M: 0, outputTokenPer1M: 0, cachedTokenPer1M: 0 },
        metadata: {}, createdBy: 'seed',
      } as never);
      const users: Record<Who, IUser> = {
        owner: await mk('owner', 'owner'),
        admin: await mk('admin', 'user', { mcp: 'admin', sandbox: 'none', agents: 'write' }),
        sbx: await mk('sbx', 'user', { mcp: 'write', sandbox: 'admin', agents: 'write' }),
        member: await mk('member', 'user', { mcp: 'write', agents: 'write' }),
        importer: await mk('importer', 'user', { agents: 'write', mcp: 'read' }),
      };
      for (const user of Object.values(users)) {
        await db.upsertUserProject({ tenantId: id, userId: String(user._id), projectId: pj1, role: 'member' } as never);
      }
      return { dbName, id, pj1, users };
    });
  }

  const headers = (t: Tenant, who: Who) => ({
    'x-tenant-db-name': t.dbName,
    'x-tenant-id': t.id,
    'x-tenant-slug': 'impgate',
    'x-user-id': String(t.users[who]._id),
    'x-user-role': String(t.users[who].role),
    'x-user-email': String(t.users[who].email),
    'x-license-type': 'FREE',
    cookie: `active_project_id=${t.pj1}`,
  });

  /** A cognipeer manifest that embeds the given MCP servers (and a skill, to see that nothing is left behind). */
  const manifestFor = (agentKey: string, servers: Array<Record<string, unknown>>) => JSON.stringify({
    apiVersion: 'cognipeer.console/v1',
    kind: 'Agent',
    metadata: { key: agentKey, name: 'Imported agent', exportedAt: '2026-11-21T00:00:00Z' },
    spec: {
      modelKey: 'm',
      systemPrompt: 'Imported prompt',
      skills: ['helper'],
      toolBindings: servers.map((server) => ({ source: 'mcp', sourceKey: server.key, toolNames: ['search'] })),
    },
    dependencies: [],
    resources: {
      skills: [{ key: 'helper', title: 'Helper', header: 'Helps', body: 'Steps' }],
      mcpServers: servers,
    },
  });

  const importDocument = (t: Tenant, who: Who, agentKey: string, servers: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) => app.inject({
    method: 'POST',
    url: '/api/agents/import/document',
    headers: headers(t, who),
    payload: { content: manifestFor(agentKey, servers), ...extra },
  });

  const previewDocument = (t: Tenant, who: Who, agentKey: string, servers: Array<Record<string, unknown>>) => app.inject({
    method: 'POST',
    url: '/api/agents/import/document/preview',
    headers: headers(t, who),
    payload: { content: manifestFor(agentKey, servers) },
  });

  const mcpRows = (t: Tenant) => inTenant(t.dbName, () => db.listMcpServers({ projectId: t.pj1 }));
  const agentRows = (t: Tenant) => inTenant(t.dbName, () => db.listAgents({ projectId: t.pj1 }));
  const skillRows = (t: Tenant) => inTenant(t.dbName, () => db.listSkills({ projectId: t.pj1 }));

  /** Nothing of the import exists: no agent, no skill, no MCP server (beyond `servers` made beforehand). */
  async function expectNothingCreated(t: Tenant, servers = 0): Promise<void> {
    expect(await agentRows(t)).toHaveLength(0);
    expect(await skillRows(t)).toHaveLength(0);
    expect(await mcpRows(t)).toHaveLength(servers);
  }

  /** A custom rule in force (naming nobody here), so the engine is asked instead of the managed arithmetic. */
  async function customPolicyInForce(t: Tenant): Promise<void> {
    const compiled = await compileSpec({
      effect: 'forbid', principals: { users: ['nobody-here'] }, actions: ['webhooks.admin'], resources: { services: ['webhooks'] },
    });
    expect(compiled.errors).toEqual([]);
    await createPolicy(t.dbName, { policyId: 'unrelated', name: 'unrelated', cedar: compiled.cedar, spec: compiled.spec }, 'tester');
    resetIamEngineForTests();
    configureIamEngine({ validateRequests: false });
    resetPrincipalCacheForTests();
  }

  beforeAll(async () => {
    hoisted.getDatabase.mockImplementation(async () => getDb());
    db = getDb();
    mcpSandboxRunner.current = {} as never;
    app = await createFastifyApiTestApp(agentsApiPlugin);
    await app.ready();
  });

  afterAll(async () => {
    mcpSandboxRunner.current = previousRunner;
    await app?.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
  });

  beforeEach(() => {
    hoisted.engineDown.actions = new Set();
    hoisted.engineCalls = [];
    hoisted.remoteDiscover.mockReset().mockResolvedValue({ tools: [TOOL], instructions: undefined });
    hoisted.stdioDiscover.mockReset().mockResolvedValue({ tools: [TOOL], instructions: undefined });
    hoisted.discoverToolsForServer.mockReset().mockResolvedValue({ tools: [TOOL], instructions: undefined });
    resetPrincipalCacheForTests();
    resetIamEngineForTests();
    configureIamEngine({ validateRequests: false });
    resetProjectNarrowingCachesForTests();
  });

  // ── a caller who may only edit agents ────────────────────────────────────

  it('a caller with write access to agents only cannot create a stdio or sandbox MCP server through an import, and nothing is left behind', async () => {
    const t = await build('agents-only');
    for (const server of [SUBPROCESS, SANDBOXED]) {
      const res = await importDocument(t, 'importer', 'agent-a', [server]);
      expect(res.statusCode, res.body).toBe(403);
      expect(json(res)).toMatchObject(MCP_WRITE_REFUSAL);
    }
    expect(hoisted.stdioDiscover).not.toHaveBeenCalled();
    expect(hoisted.discoverToolsForServer).not.toHaveBeenCalled();
    await expectNothingCreated(t);
  });

  it('a remote server embedded in the document needs write access to MCP too; reusing or skipping it does not', async () => {
    const t = await build('remote');
    const refused = await importDocument(t, 'importer', 'agent-r', [REMOTE]);
    expect(refused.statusCode, refused.body).toBe(403);
    expect(json(refused)).toMatchObject(MCP_WRITE_REFUSAL);
    await expectNothingCreated(t);

    // skipping it asks nothing of MCP
    const skipped = await importDocument(t, 'importer', 'agent-r', [REMOTE], { resources: { 'mcpServers:docs-remote': { action: 'skip' } } });
    expect(skipped.statusCode, skipped.body).toBe(201);
    expect(await mcpRows(t)).toHaveLength(0);

    // someone with write access to MCP creates it, and the agents-only caller then reuses it
    const created = await importDocument(t, 'member', 'agent-m', [REMOTE]);
    expect(created.statusCode, created.body).toBe(201);
    expect(await mcpRows(t)).toHaveLength(1);
    const reused = await importDocument(t, 'importer', 'agent-r2', [REMOTE]);
    expect(reused.statusCode, reused.body).toBe(201);
    expect(await mcpRows(t)).toHaveLength(1);
  });

  // ── a caller with write access to MCP ────────────────────────────────────

  it('write access to MCP does not start a host process: a stdio subprocess server is refused with the MCP routes\' body, before anything is created', async () => {
    const t = await build('proc');
    for (const who of ['member', 'sbx'] as const) {
      const res = await importDocument(t, who, `agent-${who}`, [SUBPROCESS]);
      expect(res.statusCode, `${who}: ${res.body}`).toBe(403);
      expect(json(res)).toEqual(STDIO_REFUSAL);
    }
    expect(hoisted.stdioDiscover).not.toHaveBeenCalled();
    await expectNothingCreated(t);

    for (const who of ['admin', 'owner'] as const) {
      const res = await importDocument(t, who, `agent-${who}`, [{ ...SUBPROCESS, key: `proc-${who}` }]);
      expect(res.statusCode, `${who}: ${res.body}`).toBe(201);
    }
    expect(hoisted.stdioDiscover).toHaveBeenCalledTimes(2);
    expect(await mcpRows(t)).toHaveLength(2);
  });

  it('a document that declares a browser server asks for MCP admin like a stdio subprocess: MCP write (and Sandbox write) is refused before anything is created', async () => {
    const t = await build('browser');
    for (const who of ['member', 'sbx'] as const) {
      const res = await importDocument(t, who, `agent-${who}`, [BROWSER]);
      expect(res.statusCode, `${who}: ${res.body}`).toBe(403);
      expect(json(res)).toEqual(BROWSER_REFUSAL);
    }
    // together with servers the caller may create, the whole import is refused
    const batch = await importDocument(t, 'member', 'agent-batch', [REMOTE, BROWSER]);
    expect(batch.statusCode, batch.body).toBe(403);
    expect(json(batch)).toEqual(BROWSER_REFUSAL);
    await expectNothingCreated(t);

    // an MCP admin passes the check; the import itself never creates an internal server from a document (nothing is left behind)
    for (const who of ['admin', 'owner'] as const) {
      const res = await importDocument(t, who, `agent-${who}`, [BROWSER]);
      expect(res.statusCode, `${who}: ${res.body}`).not.toBe(403);
    }
    await expectNothingCreated(t);
    expect(hoisted.discoverToolsForServer).not.toHaveBeenCalled();

    // choosing to skip it asks nothing
    const skipped = await importDocument(t, 'importer', 'agent-skip', [BROWSER], { resources: { 'mcpServers:a-browser': { action: 'skip' } } });
    expect(skipped.statusCode, skipped.body).toBe(201);
    expect(await mcpRows(t)).toHaveLength(0);
  });

  it('a server that runs in a sandbox needs Sandbox write: refused without it (even for an MCP admin), created with it', async () => {
    const t = await build('sbx');
    for (const who of ['member', 'admin'] as const) {
      const res = await importDocument(t, who, `agent-${who}`, [SANDBOXED]);
      expect(res.statusCode, `${who}: ${res.body}`).toBe(403);
      expect(json(res)).toEqual(SANDBOX_REFUSAL);
    }
    expect(hoisted.discoverToolsForServer).not.toHaveBeenCalled();
    await expectNothingCreated(t);

    for (const who of ['sbx', 'owner'] as const) {
      const res = await importDocument(t, who, `agent-${who}`, [{ ...SANDBOXED, key: `sbx-${who}` }]);
      expect(res.statusCode, `${who}: ${res.body}`).toBe(201);
    }
    const rows = await mcpRows(t);
    expect(rows).toHaveLength(2);
    expect(rows.every((row: IMcpServer) => row.stdioConfig?.executionMode === 'sandbox')).toBe(true);
    expect(await agentRows(t)).toHaveLength(2);
  });

  it('one refused server refuses the whole import: the servers the caller may create are not created either', async () => {
    const t = await build('batch');
    const res = await importDocument(t, 'member', 'agent-batch', [REMOTE, SUBPROCESS]);
    expect(res.statusCode, res.body).toBe(403);
    expect(json(res)).toEqual(STDIO_REFUSAL);
    await expectNothingCreated(t);

    const ok = await importDocument(t, 'owner', 'agent-batch', [REMOTE, SUBPROCESS, SANDBOXED]);
    expect(ok.statusCode, ok.body).toBe(201);
    expect(await mcpRows(t)).toHaveLength(3);
  });

  it('an embedded server the project already has is reused: no MCP right is needed for it', async () => {
    const t = await build('reuse');
    // a server of the same key, made beforehand by someone who may
    await createMcpServer(t.dbName, t.id, 'seed', t.pj1, { name: 'Files host process', key: SUBPROCESS.key, sourceType: 'stdio', stdioConfig: SUBPROCESS.stdioConfig, upstreamAuth: { type: 'none' } } as never, undefined, ALL_MCP_OPTIONS);
    hoisted.stdioDiscover.mockClear();
    const res = await importDocument(t, 'importer', 'agent-reuse', [SUBPROCESS]);
    expect(res.statusCode, res.body).toBe(201);
    expect(hoisted.stdioDiscover).not.toHaveBeenCalled();
    expect(await mcpRows(t)).toHaveLength(1);
    expect(await agentRows(t)).toHaveLength(1);
  });

  // ── preview ──────────────────────────────────────────────────────────────

  it('the preview writes nothing and says which embedded servers this account could not create', async () => {
    const t = await build('preview');
    const warningsOf = async (who: Who, servers: Array<Record<string, unknown>>) => {
      const res = await previewDocument(t, who, 'agent-p', servers);
      expect(res.statusCode, `${who}: ${res.body}`).toBe(200);
      return (json(res).warnings as Array<{ code: string; message: string }> | undefined ?? []).map((w) => w.code);
    };
    expect(await warningsOf('importer', [REMOTE])).toContain('mcp_write_required');
    expect(await warningsOf('member', [REMOTE])).not.toContain('mcp_write_required');
    expect(await warningsOf('member', [SUBPROCESS])).toContain('mcp_stdio_subprocess_forbidden');
    expect(await warningsOf('admin', [SUBPROCESS])).not.toContain('mcp_stdio_subprocess_forbidden');
    expect(await warningsOf('admin', [SANDBOXED])).toContain('mcp_sandbox_write_required');
    expect(await warningsOf('sbx', [SANDBOXED])).not.toContain('mcp_sandbox_write_required');
    expect(await warningsOf('member', [BROWSER])).toContain('mcp_admin_required');
    expect(await warningsOf('admin', [BROWSER])).not.toContain('mcp_admin_required');
    await expectNothingCreated(t);
    expect(hoisted.stdioDiscover).not.toHaveBeenCalled();
    expect(hoisted.discoverToolsForServer).not.toHaveBeenCalled();
  });

  // ── the engine cannot decide ─────────────────────────────────────────────

  it('when the engine cannot decide MCP admin the import answers 503 authorization_unavailable and nothing is created', async () => {
    const t = await build('down');
    await customPolicyInForce(t);
    hoisted.engineDown.actions = new Set(['mcp.admin']);
    const res = await importDocument(t, 'owner', 'agent-down', [REMOTE, SUBPROCESS]);
    expect(res.statusCode, res.body).toBe(503);
    expect(res.body).toContain('authorization_unavailable');
    expect(hoisted.stdioDiscover).not.toHaveBeenCalled();
    await expectNothingCreated(t);

    // and once the engine decides again, the same import goes through
    hoisted.engineDown.actions = new Set();
    resetPrincipalCacheForTests();
    const ok = await importDocument(t, 'owner', 'agent-down', [REMOTE, SUBPROCESS]);
    expect(ok.statusCode, ok.body).toBe(201);
    expect(await mcpRows(t)).toHaveLength(2);
  });

  it('an import asks MCP admin through the quiet door (no decision is logged for it), as before the launch gate moved into the service', async () => {
    const t = await build('door');
    await customPolicyInForce(t);
    for (const [who, status] of [['member', 403], ['admin', 201]] as const) {
      hoisted.engineCalls = [];
      const res = await importDocument(t, who, `agent-${who}`, [SUBPROCESS]);
      expect(res.statusCode, `${who}: ${res.body}`).toBe(status);
      expect(hoisted.engineCalls, who).toEqual(['quiet:mcp.admin']);
    }
  });

  // ── a masked address or argument list ────────────────────────────────────

  it('a definition exported with a masked address or arguments is never created from it, whoever imports: nothing is left behind', async () => {
    const t = await build('masked');
    for (const server of [MASKED_REMOTE, MASKED_STDIO]) {
      for (const who of ['owner', 'admin'] as const) {
        const res = await importDocument(t, who, `agent-${who}`, [server]);
        expect(res.statusCode, `${who} ${server.key}: ${res.body}`).toBe(422);
        expect(json(res).error).toContain('was masked when the manifest was exported');
        expect(json(res).details).toEqual({ resource: `mcpServers:${server.key}` });
      }
    }
    expect(hoisted.remoteDiscover).not.toHaveBeenCalled();
    expect(hoisted.stdioDiscover).not.toHaveBeenCalled();
    await expectNothingCreated(t);

    // the same documents go through when the caller reuses or skips the masked definitions
    const skipped = await importDocument(t, 'owner', 'agent-skip', [MASKED_REMOTE, MASKED_STDIO], {
      resources: { 'mcpServers:docs-masked': { action: 'skip' }, 'mcpServers:files-masked': { action: 'skip' } },
    });
    expect(skipped.statusCode, skipped.body).toBe(201);
    expect(await mcpRows(t)).toHaveLength(0);
  });

  it('a masked OpenAPI document with no base URL next to it is no value to create a server or tool with: refused (422) before anything is created', async () => {
    const t = await build('masked-spec');
    expect(hasMaskedOpenApiSpecServers(MASKED_SPEC)).toBe(true);
    expect(MASKED_SPEC).not.toContain('a-secret-value');
    const withTool = JSON.stringify({
      apiVersion: 'cognipeer.console/v1',
      kind: 'Agent',
      metadata: { key: 'agent-tool', name: 'Imported agent', exportedAt: '2026-11-21T00:00:00Z' },
      spec: { modelKey: 'm', systemPrompt: 'Imported prompt', toolBindings: [{ source: 'tool', sourceKey: MASKED_OPENAPI_TOOL.key, toolNames: ['x'] }] },
      dependencies: [],
      resources: { tools: [MASKED_OPENAPI_TOOL] },
    });
    for (const who of ['owner', 'member'] as const) {
      const server = await importDocument(t, who, `agent-${who}`, [MASKED_OPENAPI_SERVER]);
      expect(server.statusCode, `${who} server: ${server.body}`).toBe(422);
      expect(json(server).error).toContain('was masked when the manifest was exported');
      expect(json(server).details).toEqual({ resource: `mcpServers:${MASKED_OPENAPI_SERVER.key}` });
      const tool = await app.inject({ method: 'POST', url: '/api/agents/import/document', headers: headers(t, who), payload: { content: withTool } });
      expect(tool.statusCode, `${who} tool: ${tool.body}`).toBe(422);
      // refused for the masked address by the up-front check, not later by whatever the creation of the tool says
      expect(json(tool).error).toContain('was masked when the manifest was exported');
      expect(json(tool).details).toEqual({ resource: `tools:${MASKED_OPENAPI_TOOL.key}` });
    }
    expect(hoisted.discoverToolsForServer).not.toHaveBeenCalled();
    expect(await inTenant(t.dbName, () => db.listTools({ projectId: t.pj1 }))).toHaveLength(0);
    await expectNothingCreated(t);

    // the preview flags it, and skipping it lets the rest through
    const preview = await previewDocument(t, 'owner', 'agent-p', [MASKED_OPENAPI_SERVER]);
    expect(preview.statusCode, preview.body).toBe(200);
    expect(json(preview).resources.filter((row: { maskedLocator?: boolean }) => row.maskedLocator).map((row: { key: string }) => row.key)).toEqual([MASKED_OPENAPI_SERVER.key]);
    const skipped = await importDocument(t, 'owner', 'agent-skip', [MASKED_OPENAPI_SERVER], { resources: { [`mcpServers:${MASKED_OPENAPI_SERVER.key}`]: { action: 'skip' } } });
    expect(skipped.statusCode, skipped.body).toBe(201);
    expect(await mcpRows(t)).toHaveLength(0);
  });

  it('a caller who may not create the server is refused for that first, and the preview flags the masked definitions', async () => {
    const t = await build('masked-deny');
    const res = await importDocument(t, 'member', 'agent-m', [MASKED_STDIO]);
    expect(res.statusCode, res.body).toBe(403);
    expect(json(res)).toEqual(STDIO_REFUSAL);

    const preview = await previewDocument(t, 'owner', 'agent-p', [MASKED_REMOTE, REMOTE]);
    expect(preview.statusCode, preview.body).toBe(200);
    expect(json(preview).resources.filter((row: { maskedLocator?: boolean }) => row.maskedLocator).map((row: { key: string }) => row.key)).toEqual(['docs-masked']);
    expect((json(preview).warnings as Array<{ code: string }>).filter((w) => w.code === 'locator_masked')).toHaveLength(1);
    await expectNothingCreated(t);
  });

  // ── a Claude document: the servers it names are created too ───────────────

  /** A Claude managed-agent document that names one remote MCP server (created by default). */
  const claudeDoc = (agentName: string, url = 'https://mcp.example.com/claude') => `---
name: ${agentName}
model: m
tools:
  - type: mcp_toolset
    mcp_server_name: docs
mcp_servers:
  - type: url
    name: docs
    url: ${url}
---
You help customers.`;

  const importClaude = (t: Tenant, who: Who, doc: string, extra: Record<string, unknown> = {}) => app.inject({
    method: 'POST',
    url: '/api/agents/import/document',
    headers: headers(t, who),
    payload: { content: doc, modelKey: 'm', ...extra },
  });

  it('a Claude document needs write access to MCP for the servers it creates: an agents-only caller is refused before anything is created', async () => {
    const t = await build('claude-deny');
    const res = await importClaude(t, 'importer', claudeDoc('Claude bot'));
    expect(res.statusCode, res.body).toBe(403);
    expect(json(res)).toMatchObject(MCP_WRITE_REFUSAL);
    expect(hoisted.remoteDiscover).not.toHaveBeenCalled();
    expect(await agentRows(t)).toHaveLength(0);
    expect(await mcpRows(t)).toHaveLength(0);

    // a caller with write access to MCP imports it, the server is created and the agent is written
    const ok = await importClaude(t, 'member', claudeDoc('Claude bot'));
    expect(ok.statusCode, ok.body).toBe(201);
    expect(json(ok).created.mcpServers).toHaveLength(1);
    expect(await mcpRows(t)).toHaveLength(1);
    expect(await agentRows(t)).toHaveLength(1);
  });

  it('reusing or skipping the servers of a Claude document asks nothing of MCP', async () => {
    const t = await build('claude-reuse');
    const skipped = await importClaude(t, 'importer', claudeDoc('Skip bot'), { mcp: { docs: { action: 'skip' } } });
    expect(skipped.statusCode, skipped.body).toBe(201);
    expect(await mcpRows(t)).toHaveLength(0);

    const made = await importClaude(t, 'member', claudeDoc('Member bot'));
    expect(made.statusCode, made.body).toBe(201);
    const [server] = await mcpRows(t);
    const reused = await importClaude(t, 'importer', claudeDoc('Reuse bot'), { mcp: { docs: { action: 'reuse', key: server.key } } });
    expect(reused.statusCode, reused.body).toBe(201);
    expect(await mcpRows(t)).toHaveLength(1);
  });

  it('the Claude preview warns an agents-only caller about a server it could not create, and not a caller with MCP write or a server the project has', async () => {
    const t = await build('claude-preview');
    const warningsOf = async (who: Who, doc: string) => {
      const res = await app.inject({ method: 'POST', url: '/api/agents/import/document/preview', headers: headers(t, who), payload: { content: doc } });
      expect(res.statusCode, `${who}: ${res.body}`).toBe(200);
      return (json(res).warnings as Array<{ code: string }>).map((w) => w.code);
    };
    expect(await warningsOf('importer', claudeDoc('Preview bot'))).toContain('mcp_write_required');
    expect(await warningsOf('member', claudeDoc('Preview bot'))).not.toContain('mcp_write_required');

    const made = await importClaude(t, 'member', claudeDoc('Made bot'));
    expect(made.statusCode, made.body).toBe(201);
    expect(await warningsOf('importer', claudeDoc('Preview bot'))).not.toContain('mcp_write_required');
    expect(await agentRows(t)).toHaveLength(1);
  });

  it('when the engine cannot decide write access to MCP the Claude import answers 503 and nothing is created', async () => {
    const t = await build('claude-down');
    await customPolicyInForce(t);
    hoisted.engineDown.actions = new Set(['mcp.write']);
    const res = await importClaude(t, 'owner', claudeDoc('Down bot'));
    expect(res.statusCode, res.body).toBe(503);
    expect(res.body).toContain('authorization_unavailable');
    expect(await agentRows(t)).toHaveLength(0);
    expect(await mcpRows(t)).toHaveLength(0);

    hoisted.engineDown.actions = new Set();
    resetPrincipalCacheForTests();
    const ok = await importClaude(t, 'owner', claudeDoc('Down bot'));
    expect(ok.statusCode, ok.body).toBe(201);
  });
  // ── what the request chooses: only the known actions count ─────────────────
  //
  // The import creates a server (or tool) only for an explicit "create", and the checks before it ask about exactly the
  // same ones: a choice the import does not know is refused up front, and a reference such as `constructor` is looked
  // up among the request's own choices only.

  /** A Claude document that names one remote MCP server by `serverName` (the reference its choice is keyed by). */
  const claudeDocNamed = (agentName: string, serverName: string) => `---
name: ${agentName}
model: m
tools:
  - type: mcp_toolset
    mcp_server_name: ${serverName}
mcp_servers:
  - type: url
    name: ${serverName}
    url: https://mcp.example.com/${agentName.replace(/\W+/g, '-')}
---
You help customers.`;

  const BAD_CHOICES: Array<[string, unknown]> = [
    ['an action nobody knows', { action: 'x' }],
    ['no action at all', {}],
    ['an action that is not text', { action: ['create'] }],
    ['text instead of an object', 'create'],
    ['a list', [{ action: 'create' }]],
    ['a number', 1],
  ];

  it('a manifest choice with an unknown action is refused up front (400) for every caller, and nothing is created', async () => {
    const t = await build('bad-choice');
    for (const [label, choice] of BAD_CHOICES) {
      for (const who of ['importer', 'member', 'owner'] as const) {
        const res = await importDocument(t, who, `agent-${who}`, [REMOTE, SUBPROCESS], { resources: { 'mcpServers:docs-remote': choice } });
        expect(res.statusCode, `${label} (${who}): ${res.body}`).toBe(400);
        expect(json(res).error).toContain('is not valid');
        expect(json(res).details).toEqual({ choice: 'mcpServers:docs-remote' });
      }
    }
    // an entry for another definition, or for a skill, is read the same way
    for (const key of ['mcpServers:files-proc', 'skills:helper', 'mcpServers:not-in-the-document']) {
      const res = await importDocument(t, 'owner', 'agent-other', [REMOTE], { resources: { [key]: { action: 'x' } } });
      expect(res.statusCode, `${key}: ${res.body}`).toBe(400);
    }
    expect(hoisted.remoteDiscover).not.toHaveBeenCalled();
    expect(hoisted.stdioDiscover).not.toHaveBeenCalled();
    await expectNothingCreated(t);
  });

  it('a manifest choice map that is not an object is refused (400), and the known actions still go through for the callers who may', async () => {
    const t = await build('bad-map');
    for (const resources of ['create', ['create'], 7]) {
      const res = await importDocument(t, 'importer', 'agent-map', [REMOTE], { resources });
      expect(res.statusCode, `${JSON.stringify(resources)}: ${res.body}`).toBe(400);
    }
    await expectNothingCreated(t);

    // explicit "create" for a caller who may, "skip" and an explicit "reuse" of an existing server for one who may only edit agents
    const created = await importDocument(t, 'member', 'agent-m', [REMOTE], { resources: { 'mcpServers:docs-remote': { action: 'create' } } });
    expect(created.statusCode, created.body).toBe(201);
    const [server] = await mcpRows(t);
    expect(server.key).toBe('docs-remote');
    const reused = await importDocument(t, 'importer', 'agent-i1', [{ ...REMOTE, key: 'renamed' }], { resources: { 'mcpServers:renamed': { action: 'reuse', key: server.key } } });
    expect(reused.statusCode, reused.body).toBe(201);
    const skipped = await importDocument(t, 'importer', 'agent-i2', [{ ...REMOTE, key: 'other' }, SUBPROCESS], {
      resources: { 'mcpServers:other': { action: 'skip' }, 'mcpServers:files-proc': { action: 'skip' } },
    });
    expect(skipped.statusCode, skipped.body).toBe(201);
    expect(await mcpRows(t)).toHaveLength(1);
    expect(await agentRows(t)).toHaveLength(3);
  });

  it('a Claude document choice with an unknown action, or one that does not belong to its kind, is refused up front (400) and nothing is created', async () => {
    const t = await build('claude-bad-choice');
    const choices: Array<Record<string, unknown>> = [
      { mcp: { docs: { action: 'x' } } },
      { mcp: { docs: { action: 'map', key: 'k' } } },
      { mcp: { docs: 'create' } },
      { mcp: ['create'] },
      { skills: { 'anthropic:pdf': { action: 'reuse', key: 'k' } } },
      { skills: { 'anthropic:pdf': { action: 'x' } } },
      { skills: 'skip' },
    ];
    for (const extra of choices) {
      for (const who of ['importer', 'member', 'owner'] as const) {
        const res = await importClaude(t, who, claudeDoc(`Bad ${who}`), extra);
        expect(res.statusCode, `${JSON.stringify(extra)} (${who}): ${res.body}`).toBe(400);
      }
    }
    expect(hoisted.remoteDiscover).not.toHaveBeenCalled();
    expect(await agentRows(t)).toHaveLength(0);
    expect(await mcpRows(t)).toHaveLength(0);
  });

  it('a server named like a member of every object (constructor, toString, ...) is checked like any other: an agents-only caller cannot create it', async () => {
    const t = await build('claude-object-names');
    for (const name of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
      // nothing chosen, and an empty set of choices: both mean "create", so both need write access to MCP
      for (const extra of [{}, { mcp: {} }]) {
        const res = await importClaude(t, 'importer', claudeDocNamed(`Bot ${name}`, name), extra);
        expect(res.statusCode, `${name} ${JSON.stringify(extra)}: ${res.body}`).toBe(403);
        expect(json(res)).toMatchObject(MCP_WRITE_REFUSAL);
      }
    }
    expect(hoisted.remoteDiscover).not.toHaveBeenCalled();
    expect(await agentRows(t)).toHaveLength(0);
    expect(await mcpRows(t)).toHaveLength(0);

    // a caller with write access to MCP creates it as usual; an own choice for such a name is honoured
    for (const name of ['constructor', 'toString']) {
      const ok = await importClaude(t, 'member', claudeDocNamed(`Member ${name}`, name));
      expect(ok.statusCode, `${name}: ${ok.body}`).toBe(201);
      expect(json(ok).created.mcpServers).toHaveLength(1);
    }
    expect(await mcpRows(t)).toHaveLength(2);
    const skipped = await importClaude(t, 'importer', claudeDocNamed('Skip constructor', 'constructor'), { mcp: { constructor: { action: 'skip' } } });
    expect(skipped.statusCode, skipped.body).toBe(201);
    const [made] = await mcpRows(t);
    const reused = await importClaude(t, 'importer', claudeDocNamed('Reuse toString', 'toString'), { mcp: { toString: { action: 'reuse', key: made.key } } });
    expect(reused.statusCode, reused.body).toBe(201);
    expect(await mcpRows(t)).toHaveLength(2);
  });

  it('a manifest server keyed like a member of every object is checked like any other: an agents-only caller cannot create it', async () => {
    const t = await build('manifest-object-names');
    for (const key of ['constructor', 'toString', '__proto__']) {
      const res = await importDocument(t, 'importer', `agent-${key}`, [{ ...REMOTE, key }]);
      expect(res.statusCode, `${key}: ${res.body}`).toBe(403);
      expect(json(res)).toMatchObject(MCP_WRITE_REFUSAL);
    }
    await expectNothingCreated(t);
    const ok = await importDocument(t, 'member', 'agent-ok', [{ ...REMOTE, key: 'constructor' }]);
    expect(ok.statusCode, ok.body).toBe(201);
    expect(await mcpRows(t)).toHaveLength(1);
  });

  // ── a malformed embedded definition is a bad request ──────────────────────

  it('launch arguments that are not a list of text values answer 400 on import and on preview (not a server error), and nothing is created', async () => {
    const t = await build('bad-args');
    for (const args of ['--read-only', {}, { 0: '--read-only' }, 5, ['--read-only', 1]]) {
      const server = { ...SUBPROCESS, stdioConfig: { ...SUBPROCESS.stdioConfig, args } };
      for (const who of ['owner', 'member'] as const) {
        const res = await importDocument(t, who, `agent-${who}`, [server]);
        expect(res.statusCode, `${JSON.stringify(args)} (${who}): ${res.body}`).toBe(400);
        expect(json(res).error).toContain('launch arguments must be a list of text values');
        expect(json(res).details).toEqual({ resource: `mcpServers:${SUBPROCESS.key}` });
      }
      const preview = await previewDocument(t, 'owner', 'agent-p', [server]);
      expect(preview.statusCode, `${JSON.stringify(args)} preview: ${preview.body}`).toBe(400);
    }
    expect(hoisted.stdioDiscover).not.toHaveBeenCalled();
    await expectNothingCreated(t);

    // a list of text values (and no list at all) is fine
    const listed = await importDocument(t, 'owner', 'agent-ok', [{ ...SUBPROCESS, stdioConfig: { ...SUBPROCESS.stdioConfig, args: ['--read-only'] } }]);
    expect(listed.statusCode, listed.body).toBe(201);
    const none = await previewDocument(t, 'owner', 'agent-ok2', [{ ...SUBPROCESS, key: 'no-args' }]);
    expect(none.statusCode, none.body).toBe(200);
  });
});
