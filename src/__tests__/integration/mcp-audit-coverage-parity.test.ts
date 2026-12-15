/**
 * The MCP audit trail through the REAL `createMcpServer` / `updateMcpServer` / `deleteMcpServer` / `listMcpAuditLogs`
 * (SQLite and MongoDB; PostgreSQL when PARITY_POSTGRES_URL is set). Discovery and the internal providers are stubbed:
 * nothing opens a socket or starts a process.
 *
 *  - every setting an update may send leaves a trace (`UPDATE_INPUT_AUDIT` in `serverAudit.ts` names it; a table of
 *    scenarios below drives each audited field through the real service, so a field whose diff is dropped fails here);
 *  - an env-only stdio edit leaves a trace (the stored env is sealed, so both sides of the diff used to be empty): the
 *    entry names the variables, never a value;
 *  - what a create will run or call is in its row: package, runtime, mode, masked arguments, variable names, masked
 *    addresses;
 *  - a secret in a URL or in launch arguments never reaches an audit row (the raw rows are read, no service in
 *    between), and a row written before the masking existed is masked when it is listed;
 *  - every row says who acted (`apiTokenId`, `actorType`) in its metadata, with no key at all when unknown.
 */
import { afterAll, beforeEach, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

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

// The provider behind the internal servers and composite members: one tool per instance.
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
    execute: async () => ({}),
  };
  return { ...actual, requireInternalMcpProvider: (id: string) => (id === provider.id ? provider : actual.requireInternalMcpProvider(id)) };
});

import type { DatabaseProvider, IMcpAuditLog, IMcpServer } from '@/lib/database';
import { runWithRequestContext } from '@/lib/core/requestContext';
import { createGuardrail } from '@/lib/services/guardrail/guardrailService';
import { createMcpServer, deleteMcpServer, getMcpMonitorSnapshot, listMcpAuditLogs, logMcpAudit, refreshMcpServerTools, updateMcpServer } from '@/lib/services/mcp';
import { MCP_SECRET_MASK } from '@/lib/services/mcp/secretVault';
import { UPDATE_INPUT_AUDIT } from '@/lib/services/mcp/serverAudit';
import { ALL_MCP_OPTIONS } from '../helpers/mcp-capabilities';
import { describeForEachProvider, parityKindOf } from './db-parity.helper';

const USER = 'user-1';
const PROJECT = 'proj-1';
const TOOL = { name: 'search', description: 'search', inputSchema: { type: 'object' as const, properties: {} } };
const PACKAGE = '@acme/mcp@1.0.0';
const SPEC = JSON.stringify({
  openapi: '3.0.0',
  info: { title: 'Pets', version: '1' },
  paths: { '/ping': { get: { operationId: 'ping', summary: 'ping', responses: { 200: { description: 'ok' } } } } },
});
const DESCRIPTION = 'Finds records by their name.';
const SPEC_EDITED = SPEC.replace('"summary":"ping"', '"summary":"ping again"');

type CreateInput = Parameters<typeof createMcpServer>[4];
type UpdateInput = Parameters<typeof updateMcpServer>[3];
type Changes = Record<string, { from?: unknown; to?: unknown }>;

/** The fields of `UpdateMcpServerInput` that leave a trace in a `changes` diff or in a row of their own. */
type AuditedField = {
  [K in keyof typeof UPDATE_INPUT_AUDIT]: (typeof UPDATE_INPUT_AUDIT)[K] extends { changes: readonly string[] } ? K : never;
}[keyof typeof UPDATE_INPUT_AUDIT];

describeForEachProvider('MCP audit coverage', (getDb) => {
  let db: DatabaseProvider;
  let dbName: string;
  let tenantId: string;
  let seq = 0;

  beforeEach(async () => {
    hoisted.getDatabase.mockImplementation(async () => getDb());
    db = getDb();
    const slug = `mcpaudit-${Date.now()}-${seq++}-${Math.random().toString(36).slice(2, 7)}`;
    dbName = `tenant_${slug}`;
    const tenant = await db.createTenant({ companyName: 'MCP Audit', slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    tenantId = String(tenant._id);
    hoisted.remoteDiscover.mockReset().mockResolvedValue({ tools: [TOOL], instructions: undefined });
    hoisted.stdioDiscover.mockReset().mockResolvedValue({ tools: [TOOL], instructions: undefined });
    hoisted.discoverToolsForServer.mockReset().mockResolvedValue({ tools: [TOOL], instructions: undefined });
  });

  afterAll(async () => {
    // Audit rows are written without waiting: let the last ones land before the database goes.
    await new Promise((resolve) => setTimeout(resolve, 100));
  });

  const inTenant = <T>(fn: () => Promise<T>) => db.runWithTenant!(dbName, fn);

  const create = (input: Partial<CreateInput>) => createMcpServer(
    dbName, tenantId, USER, PROJECT,
    { name: 'Audited', upstreamAuth: { type: 'none' }, ...input } as CreateInput,
    undefined,
    ALL_MCP_OPTIONS,
  );

  const rowsOf = (serverKey: string) => inTenant(() => db.listMcpAuditLogs({ serverKey, limit: 200 }));

  /** The audit rows written after `known` (the services do not wait for the audit write: poll for it). */
  async function newRows(serverKey: string, known: Set<string>, count = 1): Promise<IMcpAuditLog[]> {
    let fresh: IMcpAuditLog[] = [];
    await vi.waitFor(async () => {
      fresh = (await rowsOf(serverKey)).filter((row) => !known.has(String(row._id)));
      expect(fresh.length).toBeGreaterThanOrEqual(count);
    }, { timeout: 5000, interval: 25 });
    return fresh;
  }

  const knownRows = async (serverKey: string) => new Set((await rowsOf(serverKey)).map((row) => String(row._id)));

  /** Waits for the audit rows of earlier operations on the server (the services do not wait for them). */
  const settled = (serverKey: string, ...actions: string[]) => vi.waitFor(async () => {
    const present = new Set((await rowsOf(serverKey)).map((row) => row.action));
    for (const action of actions) expect(present.has(action as IMcpAuditLog['action']), `the "${action}" row has not landed`).toBe(true);
  }, { timeout: 5000, interval: 25 });

  /**
   * One update through the real service, as an MCP administrator (the stored-secrets move is not what is tested
   * here); resolves with the audit rows it wrote.
   */
  async function edit(server: IMcpServer, input: Partial<UpdateInput>, rows = 1): Promise<IMcpAuditLog[]> {
    await settled(server.key, 'create');
    const known = await knownRows(server.key);
    const updated = await updateMcpServer(
      dbName, String(server._id), USER, input as UpdateInput, undefined,
      { ...ALL_MCP_OPTIONS, canMoveStoredSecrets: async () => true },
    );
    expect(updated).toBeTruthy();
    return newRows(server.key, known, rows);
  }

  /** The row of the update itself (an update may write a second row, such as a tool review). */
  const updateRow = (rows: IMcpAuditLog[]) => rows.find((row) => !['tools_review', 'create', 'tools_refresh'].includes(row.action))!;

  /** Every audit row of the tenant as the database holds it (no service in between). */
  async function rawAuditText(): Promise<string> {
    const kind = parityKindOf(db);
    if (kind === 'sqlite') {
      const sqlite = (db as unknown as { getTenantDb(): { prepare(sql: string): { all(): unknown[] } } });
      return inTenant(async () => JSON.stringify(sqlite.getTenantDb().prepare('SELECT * FROM mcp_audit_logs').all()));
    }
    if (kind === 'mongodb') {
      const mongo = (db as unknown as { getTenantDb(): { collection(name: string): { find(): { toArray(): Promise<unknown[]> } } } });
      return inTenant(async () => JSON.stringify(await mongo.getTenantDb().collection('mcp_audit_logs').find().toArray()));
    }
    return JSON.stringify(await inTenant(() => db.listMcpAuditLogs({ limit: 500 })));
  }

  const changesOf = (row: IMcpAuditLog): Changes => (row.changes ?? {}) as Changes;

  /** Writes nothing a secret could be in: the raw rows hold none of these values. */
  async function expectNoneInRows(...secrets: string[]): Promise<void> {
    const raw = await rawAuditText();
    for (const secret of secrets) expect(raw, `a row holds "${secret}"`).not.toContain(secret);
  }

  // ── servers ──────────────────────────────────────────────────────────────

  const stdioConfig = (env: Record<string, string>, extra: Record<string, unknown> = {}) =>
    ({ runtime: 'npx' as const, packageName: PACKAGE, executionMode: 'subprocess' as const, env, ...extra });
  const REMOTE = { url: 'https://mcp.example.com/mcp', transport: 'streamable-http' as const };

  const makeRemote = (extra: Partial<CreateInput> = {}) => create({ sourceType: 'remote', remoteConfig: REMOTE, ...extra });
  const makeStdio = (env: Record<string, string> = { API_KEY: 'env-secret-one' }) => create({ sourceType: 'stdio', stdioConfig: stdioConfig(env) });
  const makeOpenApi = () => create({ sourceType: 'openapi', openApiSpec: SPEC, upstreamBaseUrl: 'https://api.example.com/v1' });
  const makeInternal = (instanceKey = 'one', name = 'Internal') => create({
    name, sourceType: 'internal', internalConfig: { provider: 'agent-observability', instanceKey },
  });
  const makeComposite = async () => {
    const first = await makeInternal('first', 'First member');
    const second = await makeInternal('second', 'Second member');
    const composite = await create({ name: 'Composite', sourceType: 'composite', compositeConfig: { members: [{ serverId: String(first._id) }] } });
    return { composite, first, second };
  };

  // ── 1. the sealed-env gap ────────────────────────────────────────────────

  it('an env-only stdio edit leaves a trace in the audit row: the names of the variables, never a value', async () => {
    const server = await makeStdio({ API_KEY: 'env-secret-one' });
    const rows = await edit(server, { stdioConfig: stdioConfig({ API_KEY: 'env-secret-two', REGION: 'eu-secret' }) });

    const entry = changesOf(updateRow(rows)).stdioConfig as { from?: { envKeys?: string[] }; to?: { envKeys?: string[]; envValuesChanged?: string[] } } | undefined;
    expect(entry, 'the diff has an entry for a stdio change that only touches the environment').toBeTruthy();
    expect(entry?.from?.envKeys).toEqual(['API_KEY']);
    expect(entry?.to?.envKeys).toEqual(['API_KEY', 'REGION']);
    // The variable whose value changed is named, the value is not.
    expect(entry?.to?.envValuesChanged).toEqual(['API_KEY']);
    expect(updateRow(rows).action).toBe('secrets_change');
    await expectNoneInRows('env-secret-one', 'env-secret-two', 'eu-secret');
  });

  it('a change of one variable value alone is an entry, a removed variable shrinks the list, a masked re-save is none', async () => {
    const server = await makeStdio({ API_KEY: 'env-secret-one', REGION: 'eu' });

    const rotated = updateRow(await edit(server, { stdioConfig: stdioConfig({ API_KEY: 'env-secret-two', REGION: 'eu' }) }));
    expect(changesOf(rotated).stdioConfig).toMatchObject({
      from: { envKeys: ['API_KEY', 'REGION'] },
      to: { envKeys: ['API_KEY', 'REGION'], envValuesChanged: ['API_KEY'] },
    });

    const removed = updateRow(await edit(server, { stdioConfig: stdioConfig({ API_KEY: MCP_SECRET_MASK }) }));
    expect(changesOf(removed).stdioConfig).toMatchObject({ from: { envKeys: ['API_KEY', 'REGION'] }, to: { envKeys: ['API_KEY'] } });
    expect((changesOf(removed).stdioConfig.to as Record<string, unknown>).envValuesChanged).toBeUndefined();

    // The same list sent back with the stored values masked changes nothing.
    const resaved = updateRow(await edit(server, { stdioConfig: stdioConfig({ API_KEY: MCP_SECRET_MASK }) }));
    expect(changesOf(resaved).stdioConfig).toBeUndefined();
    await expectNoneInRows('env-secret-one', 'env-secret-two');
  });

  // ── 2. what a create says (A-11) ─────────────────────────────────────────

  it('a stdio create says what will run: package, runtime, mode, masked arguments and the variable names', async () => {
    const server = await create({
      sourceType: 'stdio',
      stdioConfig: stdioConfig({ API_KEY: 'env-secret-one', REGION: 'eu' }, { args: ['--api-key=arg-secret-one', '--verbose'] }),
    });
    const [row] = await newRows(server.key, new Set());
    expect(row.action).toBe('create');
    const changes = changesOf(row);
    expect(changes.name).toEqual({ to: 'Audited' });
    expect(changes.sourceType).toEqual({ to: 'stdio' });
    expect(changes.exposure.to).toMatchObject({ accessMode: 'token' });
    const stdio = changes.stdioConfig.to as { runtime: string; packageName: string; executionMode: string; args: string[]; envKeys: string[] };
    expect(stdio).toMatchObject({ runtime: 'npx', packageName: PACKAGE, executionMode: 'subprocess', envKeys: ['API_KEY', 'REGION'] });
    expect(stdio.args).toEqual([`--api-key=${MCP_SECRET_MASK}`, '--verbose']);
    expect(changes.stdioConfig.from).toBeUndefined();
    await expectNoneInRows('env-secret-one', 'arg-secret-one');
  });

  it('a stdio create without arguments writes no key for what it does not have (MongoDB would store a null)', async () => {
    const server = await create({ sourceType: 'stdio', stdioConfig: stdioConfig({ REGION: 'eu' }) });
    const [row] = await newRows(server.key, new Set());
    expect(Object.keys(changesOf(row).stdioConfig.to as object).sort()).toEqual(['envKeys', 'executionMode', 'packageName', 'runtime']);
    // The same on the way out of an update.
    const edited = updateRow(await edit(server, { stdioConfig: stdioConfig({ REGION: 'us' }) }));
    expect(Object.keys(changesOf(edited).stdioConfig.from as object).sort()).toEqual(['envKeys', 'executionMode', 'packageName', 'runtime']);
    expect(Object.keys(changesOf(edited).stdioConfig.to as object).sort()).toEqual(['envKeys', 'envValuesChanged', 'executionMode', 'packageName', 'runtime']);
  });

  it('a remote and an OpenAPI create show their addresses masked, the credential type and the chosen public path', async () => {
    const remote = await create({
      name: 'Remote',
      sourceType: 'remote',
      remoteConfig: { url: 'https://svc-user:url-password-one@mcp.example.com/mcp?token=url-secret-one&region=eu', transport: 'sse' },
      upstreamAuth: { type: 'token', token: 'upstream-secret-one' },
      endpointSlug: 'chosen-public-path-1',
      guardrail: { mode: 'monitor' },
    });
    const [remoteRow] = await newRows(remote.key, new Set());
    const remoteChanges = changesOf(remoteRow);
    const url = (remoteChanges.remoteConfig.to as { url: string; transport: string });
    expect(url.transport).toBe('sse');
    expect(url.url).toContain('mcp.example.com/mcp');
    expect(url.url).toContain('region=eu');
    expect(remoteChanges.upstreamAuth).toEqual({ to: 'token' });
    expect(remoteChanges.endpointSlug).toEqual({ to: 'chosen-public-path-1' });
    expect(remoteChanges.guardrail).toEqual({ to: { mode: 'monitor' } });

    const openapi = await create({
      name: 'Pets',
      sourceType: 'openapi',
      openApiSpec: SPEC,
      upstreamBaseUrl: 'https://api.example.com/v1?api_key=base-secret-one',
    });
    const [openapiRow] = await newRows(openapi.key, new Set());
    expect(changesOf(openapiRow).upstreamBaseUrl.to).toContain('api.example.com/v1');
    await expectNoneInRows('url-secret-one', 'url-password-one', 'upstream-secret-one', 'base-secret-one');
  });

  it('an internal and a composite create name the provider and the members, with the setting names only', async () => {
    const { composite, first } = await makeComposite();
    const [compositeRow] = await newRows(composite.key, new Set());
    expect(changesOf(compositeRow).compositeConfig.to).toEqual([{ serverId: String(first._id) }]);

    const internal = await create({
      name: 'Internal two',
      sourceType: 'internal',
      internalConfig: { provider: 'agent-observability', instanceKey: 'two', config: { region: 'eu-config-secret' } },
    });
    const [internalRow] = await newRows(internal.key, new Set());
    expect(changesOf(internalRow).internalConfig.to).toEqual({ provider: 'agent-observability', instanceKey: 'two', configKeys: ['region'] });
    await expectNoneInRows('eu-config-secret');
  });

  // ── 3. every audited setting leaves a diff entry ─────────────────────────

  interface Scenario {
    server: () => Promise<IMcpServer>;
    input: (server: IMcpServer) => Partial<UpdateInput> | Promise<Partial<UpdateInput>>;
    /** What the entry says (the row of the update, or the extra row). */
    check: (changes: Changes, rows: IMcpAuditLog[]) => void;
    /** Rows the update writes (a tool review writes a second one). */
    rows?: number;
    /** Values that must be in no row afterwards. */
    secrets?: string[];
  }

  const SCENARIOS: Record<AuditedField, Scenario> = {
    key: {
      server: makeRemote,
      input: () => ({ key: 'renamed-server' }),
      check: (changes) => expect(changes.key).toEqual({ from: 'audited', to: 'renamed-server' }),
    },
    name: {
      server: makeRemote,
      input: () => ({ name: 'Renamed' }),
      check: (changes) => expect(changes.name).toEqual({ from: 'Audited', to: 'Renamed' }),
    },
    description: {
      server: makeRemote,
      input: () => ({ description: 'A description' }),
      // No previous text: the side is left out (never a stored null).
      check: (changes) => expect(changes.description).toEqual({ to: 'A description' }),
    },
    openApiSpec: {
      server: makeOpenApi,
      input: () => ({ openApiSpec: SPEC_EDITED }),
      check: (changes) => expect(changes.openApiSpec).toEqual({ from: '(previous spec)', to: '(updated spec)' }),
    },
    upstreamBaseUrl: {
      server: makeOpenApi,
      input: () => ({ upstreamBaseUrl: 'https://api.example.org/v2?api_key=base-secret-two' }),
      check: (changes) => {
        expect(changes.upstreamBaseUrl.from).toBe('https://api.example.com/v1');
        expect(changes.upstreamBaseUrl.to).toContain('api.example.org/v2');
      },
      secrets: ['base-secret-two'],
    },
    upstreamAuth: {
      server: makeRemote,
      input: () => ({ upstreamAuth: { type: 'token', token: 'upstream-secret-two' } }),
      check: (changes) => expect(changes.upstreamAuth).toEqual({ from: 'none', to: 'token' }),
      secrets: ['upstream-secret-two'],
    },
    remoteConfig: {
      server: makeRemote,
      input: () => ({ remoteConfig: { url: 'https://other.example.net/mcp?token=url-secret-two', transport: 'sse' } }),
      check: (changes) => {
        expect(changes.remoteConfig.from).toEqual({ url: 'https://mcp.example.com/mcp', transport: 'streamable-http' });
        expect(changes.remoteConfig.to).toEqual({ url: `https://other.example.net/mcp?token=${MCP_SECRET_MASK}`, transport: 'sse' });
      },
      secrets: ['url-secret-two'],
    },
    stdioConfig: {
      server: () => makeStdio(),
      input: () => ({ stdioConfig: stdioConfig({ API_KEY: 'env-secret-one', EXTRA: 'env-secret-three' }, { args: ['--token', 'arg-secret-two'] }) }),
      check: (changes) => {
        expect(changes.stdioConfig.from).toMatchObject({ envKeys: ['API_KEY'] });
        expect(changes.stdioConfig.to).toMatchObject({ envKeys: ['API_KEY', 'EXTRA'], args: ['--token', MCP_SECRET_MASK] });
      },
      secrets: ['env-secret-one', 'env-secret-three', 'arg-secret-two'],
    },
    internalConfig: {
      server: () => makeInternal('one'),
      input: () => ({ internalConfig: { provider: 'agent-observability', instanceKey: 'two', config: { region: 'eu-config-secret' } } }),
      check: (changes) => {
        expect(changes.internalConfig.from).toEqual({ provider: 'agent-observability', instanceKey: 'one', configKeys: [] });
        expect(changes.internalConfig.to).toEqual({ provider: 'agent-observability', instanceKey: 'two', configKeys: ['region'] });
      },
      secrets: ['eu-config-secret'],
    },
    compositeConfig: {
      server: async () => (await makeComposite()).composite,
      input: async () => {
        const members = (await inTenant(() => db.listMcpServers({ projectId: PROJECT }))).filter((s) => s.sourceType === 'internal');
        expect(members.length).toBeGreaterThanOrEqual(2);
        return { compositeConfig: { members: members.map((member) => ({ serverId: String(member._id), toolPrefix: `${member.key}_` })) } };
      },
      check: (changes) => {
        expect(changes.compositeConfig.from).toHaveLength(1);
        expect(changes.compositeConfig.to).toHaveLength(2);
        expect((changes.compositeConfig.to as Array<{ toolPrefix?: string }>)[0].toolPrefix).toMatch(/_$/);
      },
    },
    exposure: {
      server: makeRemote,
      input: () => ({ exposure: { accessMode: 'public' } }),
      check: (changes) => {
        expect(changes.exposure.from).toMatchObject({ accessMode: 'token' });
        expect(changes.exposure.to).toMatchObject({ accessMode: 'public' });
      },
    },
    endpointSlug: {
      server: makeRemote,
      input: () => ({ endpointSlug: 'audited-public-path-2' }),
      check: (changes) => {
        expect(typeof changes.endpointSlug.from).toBe('string');
        expect(changes.endpointSlug.to).toBe('audited-public-path-2');
      },
    },
    guardrail: {
      server: makeRemote,
      input: () => ({ guardrail: { mode: 'monitor' } }),
      // A remote server starts with the default result check: the row shows what the edit replaced.
      check: (changes) => expect(changes.guardrail).toEqual({ from: { mode: 'monitor', guardrailKey: 'mcp-result-check-default' }, to: { mode: 'monitor' } }),
    },
    access: {
      server: makeRemote,
      input: () => ({ access: { mode: 'selected', userIds: ['user-9'], groupIds: [] } }),
      check: (changes) => {
        expect(changes.access.from).toMatchObject({ mode: 'all' });
        expect(changes.access.to).toEqual({ mode: 'selected', userIds: ['user-9'], groupIds: [] });
      },
    },
    status: {
      server: makeRemote,
      input: () => ({ status: 'disabled' }),
      check: (changes) => expect(changes.status).toEqual({ from: 'active', to: 'disabled' }),
    },
    runtimeHeaders: {
      server: makeRemote,
      input: () => ({ runtimeHeaders: { allow: true, allowedNames: ['X-Trace-Id'] } }),
      check: (changes) => expect(changes.runtimeHeaders).toEqual({ from: null, to: { allow: true, allowedNames: ['X-Trace-Id'] } }),
    },
    disabledTools: {
      server: makeRemote,
      input: () => ({ disabledTools: ['search'] }),
      check: (changes) => expect(changes.disabledTools).toEqual({ from: '0 disabled', to: '1 disabled' }),
    },
    toolAnnotations: {
      server: makeRemote,
      input: () => ({ toolAnnotations: { search: { readOnlyHint: true, title: 'Find it' } } }),
      check: (changes) => {
        expect(changes.toolAnnotations.from).toEqual([]);
        // The flags as set; the title only by its length.
        expect(changes.toolAnnotations.to).toEqual([{ tool: 'search', readOnlyHint: true, title: '7 chars' }]);
      },
    },
    toolDescriptions: {
      server: makeRemote,
      input: () => ({ toolDescriptions: { search: DESCRIPTION } }),
      // The text of a description can run to thousands of characters: its length is the trace.
      check: (changes) => expect(changes.toolDescriptions.to).toEqual([{ tool: 'search', chars: DESCRIPTION.length }]),
      secrets: [DESCRIPTION],
    },
    toolNames: {
      server: makeRemote,
      input: () => ({ toolNames: { search: 'find' } }),
      check: (changes) => expect(changes.toolNames).toEqual({ from: [], to: [{ tool: 'search', name: 'find' }] }),
    },
    rateLimits: {
      server: makeRemote,
      input: () => ({ rateLimits: { server: [{ max: 10, window: 'minute', per: 'all' }] } }),
      check: (changes) => {
        expect(changes.rateLimits.from).toBeNull();
        expect(changes.rateLimits.to).toHaveProperty('server');
      },
    },
    piiProtection: {
      server: makeRemote,
      input: () => ({ piiProtection: { policyKey: 'pii-policy-1' } }),
      check: (changes) => expect(changes.piiProtection).toEqual({ from: null, to: 'pii-policy-1' }),
    },
    trustServerHints: {
      server: makeRemote,
      input: () => ({ trustServerHints: true }),
      check: (changes) => expect(changes.trustServerHints).toEqual({ from: false, to: true }),
    },
    piiPassthroughTools: {
      server: makeRemote,
      input: () => ({ piiPassthroughTools: ['search'] }),
      check: (changes) => expect(changes.piiPassthroughTools).toEqual({ from: [], to: ['search'] }),
    },
    toolChangePolicy: {
      server: makeRemote,
      input: () => ({ toolChangePolicy: 'notify' }),
      check: (changes) => expect(changes.toolChangePolicy).toEqual({ from: 'approve', to: 'notify' }),
    },
    definitionGuardrail: {
      server: makeRemote,
      input: async () => {
        const rule = await createGuardrail(dbName, tenantId, USER, {
          name: 'Definition rule',
          type: 'preset',
          action: 'block',
          projectId: PROJECT,
          mode: 'monitor',
          hooks: {
            contractVersion: 2,
            policies: [{ id: 'p-words', family: 'word_filter', enabled: true, hooks: ['tool.post'], schedule: { timing: 'sync', onFail: 'block' }, words: ['falcon'], message: 'Names a project.' }],
            bindings: { 'tool.post': { enabled: true, schedule: { timing: 'sync', onFail: 'block' } } },
          },
        } as never);
        return { definitionGuardrail: { guardrailKey: rule.key } };
      },
      check: (changes) => expect(changes.definitionGuardrail.from).toBeNull(),
    },
    toolReview: {
      server: async () => {
        const server = await makeRemote();
        // The upstream changes the tool: its new definition waits for review.
        hoisted.discoverToolsForServer.mockResolvedValue({ tools: [{ ...TOOL, description: 'search, changed' }], instructions: undefined });
        await refreshMcpServerTools(dbName, String(server._id), USER);
        await settled(server.key, 'create', 'tools_refresh');
        return server;
      },
      input: async (server) => {
        const stored = await inTenant(() => db.findMcpServerById(String(server._id)));
        const pending = (stored?.metadata as { toolReview?: Record<string, { hash: string }> } | undefined)?.toolReview?.search;
        expect(pending?.hash, 'the changed definition waits for review').toBeTruthy();
        return { toolReview: { approve: [{ name: 'search', hash: pending!.hash }] } };
      },
      rows: 2,
      check: (_changes, rows) => {
        const review = rows.find((row) => row.action === 'tools_review');
        expect(review, 'a decision on a tool definition has its own row').toBeTruthy();
        expect(changesOf(review!).toolsApproved).toEqual({ to: ['search'] });
      },
    },
    instructions: {
      server: makeRemote,
      input: () => ({ instructions: 'Be careful.' }),
      check: (changes) => expect(changes.instructions).toEqual({ from: '0 chars', to: '11 chars' }),
    },
  };

  const auditedFields = Object.keys(SCENARIOS) as AuditedField[];

  for (const field of auditedFields) {
    it(`update field "${field}" leaves an entry in the audit row`, async () => {
      const scenario = SCENARIOS[field];
      const server = await scenario.server();
      const input = await scenario.input(server);
      // The scenario sends the field it is named for, so that field is what the entry is a trace of.
      expect(Object.keys(input), `the scenario sends "${field}"`).toContain(field);
      const rows = await edit(server, input, scenario.rows ?? 1);
      scenario.check(changesOf(updateRow(rows)), rows);
      if (scenario.secrets) await expectNoneInRows(...scenario.secrets);
    });
  }

  it('every field an update may send is covered by a scenario or is named as not audited, with its reason', () => {
    const audited = Object.entries(UPDATE_INPUT_AUDIT)
      .filter(([, entry]) => 'changes' in entry)
      .map(([name]) => name)
      .sort();
    expect(Object.keys(SCENARIOS).sort()).toEqual(audited);
    for (const [name, entry] of Object.entries(UPDATE_INPUT_AUDIT)) {
      if ('notAudited' in entry) expect(entry.notAudited.trim().length, `the reason for "${name}"`).toBeGreaterThan(20);
    }
  });

  // ── 4. secrets never reach a row ─────────────────────────────────────────

  it('a token rotated inside a URL or an argument is an entry whose two sides read the same once masked, and no value is stored', async () => {
    const server = await create({
      sourceType: 'stdio',
      stdioConfig: stdioConfig({}, { args: ['--api-key=arg-secret-one'] }),
    });
    const args = updateRow(await edit(server, { stdioConfig: stdioConfig({}, { args: ['--api-key=arg-secret-two'] }) }));
    const stdio = changesOf(args).stdioConfig as { from: { args: string[] }; to: { args: string[] } };
    // Decided on the real values: a rotation is a change. Shown masked: the sides are alike.
    expect(stdio.from.args).toEqual([`--api-key=${MCP_SECRET_MASK}`]);
    expect(stdio.to.args).toEqual(stdio.from.args);

    const remote = await makeRemote({ name: 'Remote one', remoteConfig: { url: 'https://mcp.example.com/mcp?token=url-secret-one', transport: 'streamable-http' } });
    const url = updateRow(await edit(remote, { remoteConfig: { url: 'https://mcp.example.com/mcp?token=url-secret-two', transport: 'streamable-http' } }));
    const remoteEntry = changesOf(url).remoteConfig as { from: { url: string }; to: { url: string } };
    expect(remoteEntry.from.url).toBe(`https://mcp.example.com/mcp?token=${MCP_SECRET_MASK}`);
    expect(remoteEntry.to.url).toBe(remoteEntry.from.url);
    await expectNoneInRows('arg-secret-one', 'arg-secret-two', 'url-secret-one', 'url-secret-two');
  });

  it('no secret value is in any row a server leaves behind: create, edits, the secrets rows and the delete', async () => {
    const server = await create({
      sourceType: 'stdio',
      stdioConfig: stdioConfig({ API_KEY: 'env-secret-one' }, { args: ['--api-key=arg-secret-one', 'Authorization: Bearer header-secret-one'] }),
    });
    await edit(server, { stdioConfig: stdioConfig({ API_KEY: 'env-secret-two' }, { args: ['--api-key=arg-secret-two'] }) });
    await edit(server, { description: 'one more edit', instructions: 'Be careful.' });
    const known = await knownRows(server.key);
    expect(await deleteMcpServer(dbName, String(server._id))).toBe(true);
    await newRows(server.key, known);
    await expectNoneInRows('env-secret-one', 'env-secret-two', 'arg-secret-one', 'arg-secret-two', 'header-secret-one');
  });

  it('a row written before the masking existed is masked when it is listed, and stays as it was in the database', async () => {
    const legacy = {
      tenantId,
      projectId: PROJECT,
      serverKey: 'legacy-server',
      action: 'update' as const,
      performedBy: USER,
      changes: {
        remoteConfig: {
          from: { url: 'https://mcp.example.com/mcp?token=legacy-secret-one', transport: 'streamable-http' },
          to: { url: 'https://svc-user:legacy-password@mcp.example.com/mcp?token=legacy-secret-two', transport: 'sse' },
        },
        upstreamBaseUrl: { from: 'https://api.example.com/v1?api_key=legacy-secret-three', to: 'https://api.example.com/v2' },
        stdioConfig: {
          from: { runtime: 'npx', packageName: PACKAGE, args: ['--api-key=legacy-secret-four'], executionMode: 'subprocess', envKeys: [] },
          to: { runtime: 'npx', packageName: PACKAGE, args: ['--verbose'], executionMode: 'subprocess', envKeys: [] },
        },
        name: { from: 'Old', to: 'New' },
      },
    };
    await inTenant(() => db.createMcpAuditLog(legacy));

    // The database still holds what was typed (no migration), the listing does not show it.
    const raw = await rawAuditText();
    for (const secret of ['legacy-secret-one', 'legacy-password', 'legacy-secret-two', 'legacy-secret-three', 'legacy-secret-four']) expect(raw).toContain(secret);

    const [row] = await inTenant(() => listMcpAuditLogs(dbName, { serverKey: 'legacy-server' }));
    const listed = JSON.stringify(row);
    for (const secret of ['legacy-secret-one', 'legacy-password', 'legacy-secret-two', 'legacy-secret-three', 'legacy-secret-four']) {
      expect(listed, `the listing shows "${secret}"`).not.toContain(secret);
    }
    const changes = changesOf(row);
    expect((changes.remoteConfig.from as { url: string }).url).toBe(`https://mcp.example.com/mcp?token=${MCP_SECRET_MASK}`);
    expect((changes.remoteConfig.to as { url: string }).url).toContain('mcp.example.com/mcp');
    expect(changes.upstreamBaseUrl.from).toContain('api.example.com/v1');
    expect((changes.stdioConfig.from as { args: string[] }).args).toEqual([`--api-key=${MCP_SECRET_MASK}`]);
    expect((changes.stdioConfig.to as { args: string[] }).args).toEqual(['--verbose']);
    // What is not a locator is untouched.
    expect(changes.name).toEqual({ from: 'Old', to: 'New' });
    expect((changes.remoteConfig.to as { transport: string }).transport).toBe('sse');

    // The monitor lists recent audit rows too: the same mask.
    const snapshot = await getMcpMonitorSnapshot(dbName, PROJECT);
    const monitored = JSON.stringify(snapshot.recentAudit);
    expect(monitored).toContain('legacy-server');
    for (const secret of ['legacy-secret-one', 'legacy-password', 'legacy-secret-two', 'legacy-secret-three', 'legacy-secret-four']) {
      expect(monitored, `the monitor shows "${secret}"`).not.toContain(secret);
    }
  });

  it('listing a row that is masked already changes nothing (masking is idempotent)', async () => {
    const server = await makeRemote({ remoteConfig: { url: 'https://mcp.example.com/mcp?token=url-secret-one', transport: 'streamable-http' } });
    const rows = await edit(server, { remoteConfig: { url: 'https://mcp.example.com/mcp?token=url-secret-two', transport: 'sse' } });
    const written = changesOf(updateRow(rows));
    const [listed] = await inTenant(() => listMcpAuditLogs(dbName, { serverKey: server.key, action: 'update', limit: 1 }));
    expect(changesOf(listed)).toEqual(written);
  });

  // ── 5. who acted ─────────────────────────────────────────────────────────

  it('a change made with an API token carries the token id and the actor type in its row metadata', async () => {
    await runWithRequestContext({ tenantId, userId: USER, apiTokenId: 'token-77', actorType: 'api_token', source: 'api' }, async () => {
      const server = await makeRemote();
      await edit(server, { description: 'by a token' });
      const known = await knownRows(server.key);
      await deleteMcpServer(dbName, String(server._id));
      await newRows(server.key, known);
    });
    const rows = await inTenant(() => db.listMcpAuditLogs({ limit: 50 }));
    const actions = rows.map((row) => row.action).sort();
    expect(actions).toEqual(['create', 'delete', 'update']);
    for (const row of rows) {
      expect(row.metadata, `the ${row.action} row`).toEqual({ apiTokenId: 'token-77', actorType: 'api_token', gate: 'mcp.write', requestId: expect.any(String) });
    }
  });

  it('a dashboard change carries the actor type "user" and no token key at all', async () => {
    await runWithRequestContext({ tenantId, userId: USER, actorType: 'user', source: 'dashboard' }, async () => {
      const server = await makeRemote();
      await edit(server, { description: 'by a person' });
    });
    const rows = await inTenant(() => db.listMcpAuditLogs({ limit: 50 }));
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row.metadata, `the ${row.action} row`).toEqual({ actorType: 'user', gate: 'mcp.write', requestId: expect.any(String) });
    // Not an `apiTokenId: null` (what MongoDB stores for `undefined`), not an empty string: no key.
    const raw = await rawAuditText();
    expect(raw).not.toContain('apiTokenId');
    expect(raw).not.toMatch(/"actorType":\s*null/);
  });

  it('a change made outside a request has neither key, and the metadata a caller gave is kept next to the actor', async () => {
    const server = await makeRemote();
    const [created] = await newRows(server.key, new Set());
    expect(created.metadata ?? {}).toEqual({});
    const raw = await rawAuditText();
    expect(raw).not.toContain('apiTokenId');
    expect(raw).not.toContain('actorType');

    await runWithRequestContext({ tenantId, apiTokenId: 'token-88', actorType: 'api_token' }, async () => {
      await logMcpAudit(dbName, { tenantId, serverKey: server.key, action: 'header_secret_revoke', performedBy: USER, metadata: { reason: 'admin' } });
    });
    const rows = await newRows(server.key, new Set([String(created._id)]));
    expect(rows[0].metadata).toEqual({ reason: 'admin', apiTokenId: 'token-88', actorType: 'api_token', gate: 'mcp.write', requestId: expect.any(String) });
  });
});
