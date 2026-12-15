/**
 * The package allow-list (`MCP_STDIO_PACKAGE_ALLOWLIST`) and the exact-version rule inside the REAL `createMcpServer` /
 * `updateMcpServer`, on SQLite and MongoDB (PostgreSQL when PARITY_POSTGRES_URL is set): a stdio server whose package
 * is not on the list is refused when it is created or when its package is changed, in subprocess and in sandbox mode;
 * nothing is stored, discovered or started. Discovery and the sandbox are stubbed: nothing opens a socket or starts a
 * process. The run-time half is pinned in `unit/p2-mcp-stdio-package-policy.test.ts`.
 */
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  getDatabase: vi.fn(),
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

vi.mock('@/lib/services/mcp/stdioRunner', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/mcp/stdioRunner')>()),
  stdioDiscover: hoisted.stdioDiscover,
  isStdioRunnerEnabled: () => true,
}));

vi.mock('@/lib/services/mcp/serverDiscovery', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/mcp/serverDiscovery')>()),
  discoverToolsForServer: hoisted.discoverToolsForServer,
}));

import { reloadConfig } from '@/lib/core/config';
import type { DatabaseProvider, IMcpServer } from '@/lib/database';
import { createMcpServer, updateMcpServer } from '@/lib/services/mcp';
import { McpServerConfigError } from '@/lib/services/mcp/errors';
import { mcpSandboxRunner } from '@/enterprise/registry';
import { ALL_MCP_OPTIONS } from '../helpers/mcp-capabilities';
import { describeForEachProvider } from './db-parity.helper';

const USER = 'user-1';
const PROJECT = 'proj-1';
const TOOL = { name: 'search', description: 'search', inputSchema: { type: 'object' as const, properties: {} } };
const stdio = (packageName: string, executionMode: 'subprocess' | 'sandbox' = 'subprocess', runtime: 'npx' | 'uvx' = 'npx') => ({
  runtime,
  packageName,
  executionMode,
  ...(executionMode === 'sandbox' ? { sandbox: { templateKey: 'base' } } : {}),
});

type Input = Parameters<typeof createMcpServer>[4];

const savedAllowlist = process.env.MCP_STDIO_PACKAGE_ALLOWLIST;

function allowList(value: string | undefined) {
  if (value === undefined) delete process.env.MCP_STDIO_PACKAGE_ALLOWLIST;
  else process.env.MCP_STDIO_PACKAGE_ALLOWLIST = value;
  reloadConfig();
}

describeForEachProvider('stdio package allow-list in the service', (getDb) => {
  let db: DatabaseProvider;
  let dbName: string;
  let tenantId: string;
  let seq = 0;
  const previousRunner = mcpSandboxRunner.current;

  beforeEach(async () => {
    hoisted.getDatabase.mockImplementation(async () => getDb());
    db = getDb();
    const slug = `p2allow-${Date.now()}-${seq++}-${Math.random().toString(36).slice(2, 7)}`;
    dbName = `tenant_${slug}`;
    const tenant = await db.createTenant({ companyName: 'MCP Allow-list', slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    tenantId = String(tenant._id);
    mcpSandboxRunner.current = {} as never;
    hoisted.stdioDiscover.mockReset().mockResolvedValue({ tools: [TOOL], instructions: undefined });
    hoisted.discoverToolsForServer.mockReset().mockResolvedValue({ tools: [TOOL], instructions: undefined });
    allowList('@acme/*, mcp-server-fetch');
  });

  afterEach(() => {
    allowList(savedAllowlist);
  });

  afterAll(async () => {
    mcpSandboxRunner.current = previousRunner;
    await new Promise((resolve) => setTimeout(resolve, 100));
  });

  const create = (stdioConfig: ReturnType<typeof stdio>, name = 'Allow') =>
    createMcpServer(
      dbName, tenantId, USER, PROJECT,
      { name, upstreamAuth: { type: 'none' }, sourceType: 'stdio', stdioConfig } as Input,
      undefined, ALL_MCP_OPTIONS,
    );
  const update = (server: IMcpServer, input: Record<string, unknown>) =>
    updateMcpServer(dbName, String(server._id), USER, input as never, undefined, { ...ALL_MCP_OPTIONS, canMoveStoredSecrets: async () => true });
  const rows = () => db.runWithTenant!(dbName, () => db.listMcpServers({ projectId: PROJECT }));
  const stored = (id: string) => db.runWithTenant!(dbName, () => db.findMcpServerById(id));

  it('creates a server whose package is on the list, and discovers it', async () => {
    const server = await create(stdio('@acme/anything@1.0.0'));
    expect(server).toMatchObject({ sourceType: 'stdio', stdioConfig: { packageName: '@acme/anything@1.0.0' } });
    expect(hoisted.stdioDiscover).toHaveBeenCalledTimes(1);

    const python = await create(stdio('Mcp_Server.Fetch==2025.4.7', 'subprocess', 'uvx'), 'Python');
    expect(python).toMatchObject({ stdioConfig: { runtime: 'uvx' } });
    expect(await rows()).toHaveLength(2);
  });

  it('refuses a package that is not on the list: nothing is stored or started', async () => {
    const error = await create(stdio('@evil/anything@1.0.0')).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(McpServerConfigError);
    expect((error as Error).message).toMatch(/not on this installation's list of allowed stdio packages \(MCP_STDIO_PACKAGE_ALLOWLIST\)/);
    await expect(create(stdio('other==1.0.0', 'subprocess', 'uvx'))).rejects.toBeInstanceOf(McpServerConfigError);
    expect(await rows()).toHaveLength(0);
    expect(hoisted.stdioDiscover).not.toHaveBeenCalled();
    expect(hoisted.discoverToolsForServer).not.toHaveBeenCalled();
  });

  it('applies to a server that runs in a sandbox as well', async () => {
    await expect(create(stdio('@evil/anything@1.0.0', 'sandbox'))).rejects.toBeInstanceOf(McpServerConfigError);
    expect(await rows()).toHaveLength(0);
    expect(hoisted.discoverToolsForServer).not.toHaveBeenCalled();

    const server = await create(stdio('@acme/anything@1.0.0', 'sandbox'));
    expect(server).toMatchObject({ stdioConfig: { executionMode: 'sandbox' } });
    expect(hoisted.discoverToolsForServer).toHaveBeenCalledTimes(1);
  });

  it('refuses an update that changes the package to one that is not on the list, and keeps the stored package', async () => {
    const server = await create(stdio('@acme/anything@1.0.0'));
    hoisted.stdioDiscover.mockClear();

    await expect(update(server, { stdioConfig: stdio('@evil/anything@1.0.0') })).rejects.toBeInstanceOf(McpServerConfigError);
    await expect(update(server, { stdioConfig: stdio('evil-fetch==1.0.0', 'subprocess', 'uvx') })).rejects.toBeInstanceOf(McpServerConfigError);
    expect(hoisted.stdioDiscover).not.toHaveBeenCalled();
    expect(await stored(String(server._id))).toMatchObject({ stdioConfig: { packageName: '@acme/anything@1.0.0', runtime: 'npx' } });

    const moved = await update(server, { stdioConfig: stdio('@acme/other@2.0.0') });
    expect(moved).toMatchObject({ stdioConfig: { packageName: '@acme/other@2.0.0' } });
    expect(hoisted.stdioDiscover).toHaveBeenCalledTimes(1);
  });

  it('refuses an update that changes the package to one that is not an exact version, list or no list', async () => {
    const server = await create(stdio('@acme/anything@1.0.0'));
    await expect(update(server, { stdioConfig: stdio('@acme/other') })).rejects.toThrow(/must pin an exact version/);
    allowList(undefined);
    await expect(update(server, { stdioConfig: stdio('@acme/other@latest') })).rejects.toThrow(/must pin an exact version/);
    expect(await stored(String(server._id))).toMatchObject({ stdioConfig: { packageName: '@acme/anything@1.0.0' } });
  });

  it('lets any exact version through when the list is empty', async () => {
    allowList(undefined);
    const server = await create(stdio('@evil/anything@1.0.0'));
    expect(server).toMatchObject({ stdioConfig: { packageName: '@evil/anything@1.0.0' } });
    expect(await update(server, { stdioConfig: stdio('@other/thing@3.0.0') })).toMatchObject({ stdioConfig: { packageName: '@other/thing@3.0.0' } });
  });

  it('does not refuse an edit that leaves the package as it is, whatever the list says now (the run does)', async () => {
    allowList(undefined);
    const server = await create(stdio('@evil/anything@1.0.0'));
    allowList('@acme/*');
    const renamed = await update(server, { name: 'Renamed', stdioConfig: stdio('@evil/anything@1.0.0') });
    expect(renamed).toMatchObject({ name: 'Renamed', stdioConfig: { packageName: '@evil/anything@1.0.0' } });
  });
});
