/**
 * A tool's stored upstream credential (bearer token, header value, basic password) stays with the server it was
 * entered for:
 * - an update that moves `upstreamBaseUrl` or `mcpEndpoint` to another origin keeps only secrets typed in that
 *   request; masked (kept) or omitted ones are dropped. Same-origin path changes and other edits keep them;
 * - secrets are sealed with the origin of the address they are used with. A typed secret is bound to the address
 *   as the request sees it; a kept one keeps its origin. A call to another origin is refused before anything is
 *   sent, and secrets sealed before the binding are bound on their next save.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IToolAuthConfig, ITool } from '@/lib/database';

const { getDatabaseMock, remoteListTools } = vi.hoisted(() => ({ getDatabaseMock: vi.fn(), remoteListTools: vi.fn() }));
vi.mock('@/lib/database', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/database')>()),
  getDatabase: getDatabaseMock,
  runWithTenantScope: async (_tenantDbName: string, fn: (db: unknown) => unknown) => fn(await getDatabaseMock()),
}));
vi.mock('@/lib/services/availability/serviceAvailability', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/services/availability/serviceAvailability')>()),
  assertServiceEnabled: async () => undefined,
}));
vi.mock('@/lib/services/mcp/remoteMcpClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/mcp/remoteMcpClient')>()),
  remoteListTools,
}));

import { syncToolActions, updateTool } from '@/lib/services/tools/toolService';
import {
  openAuthConfig,
  openAuthConfigFor,
  sealAuthConfig,
  ToolCredentialDestinationError,
  TOOL_SECRET_MASK,
} from '@/lib/services/tools/secretVault';

const STORED_URL = 'https://api.billing.example.com/v1';
const OTHER_URL = 'https://other.example.net';
const storedToken: IToolAuthConfig = { type: 'token', token: 'stored-token' };
const maskedToken: IToolAuthConfig = { type: 'token', token: TOOL_SECRET_MASK };

let stored: ITool;
const writes = vi.fn();

function openApiTool(fields: Partial<ITool> = {}): ITool {
  return {
    _id: 'tool-1',
    tenantId: 't1',
    projectId: 'p1',
    key: 'billing',
    name: 'Billing',
    type: 'openapi',
    status: 'active',
    upstreamBaseUrl: STORED_URL,
    upstreamAuth: sealAuthConfig(storedToken, STORED_URL),
    actions: [],
    createdBy: 'admin',
    ...fields,
  } as ITool;
}

const lastWrite = () => writes.mock.calls.at(-1)?.[1] as Partial<ITool>;

beforeEach(() => {
  vi.clearAllMocks();
  stored = openApiTool();
  getDatabaseMock.mockResolvedValue({
    switchToTenant: async () => undefined,
    findToolById: async () => stored,
    updateTool: async (id: string, data: Partial<ITool>) => { writes(id, data); return { ...stored, ...data }; },
  });
});

describe('a stored tool credential', () => {
  it('is dropped when the upstream address moves to another origin without the secret', async () => {
    await updateTool('tdb', 'tool-1', 'member', { upstreamBaseUrl: OTHER_URL });
    const auth = openAuthConfig(lastWrite().upstreamAuth);
    expect(auth.type).toBe('token');
    expect(auth.token).toBeUndefined();
  });

  it('a masked value sent with the move is dropped too; a typed one is kept, for the new address only', async () => {
    await updateTool('tdb', 'tool-1', 'member', { upstreamBaseUrl: OTHER_URL, upstreamAuth: maskedToken });
    expect(openAuthConfig(lastWrite().upstreamAuth).token).toBeUndefined();

    await updateTool('tdb', 'tool-1', 'member', { upstreamBaseUrl: OTHER_URL, upstreamAuth: { type: 'token', token: 'typed-token' } });
    const written = lastWrite().upstreamAuth;
    expect(openAuthConfigFor(written, `${OTHER_URL}/v2`).token).toBe('typed-token');
    expect(() => openAuthConfigFor(written, STORED_URL)).toThrow(ToolCredentialDestinationError);
  });

  it('is dropped when an MCP tool\'s endpoint moves to another origin', async () => {
    stored = openApiTool({
      type: 'mcp',
      upstreamBaseUrl: undefined,
      mcpEndpoint: 'https://mcp.example.com/mcp',
      upstreamAuth: sealAuthConfig(storedToken, 'https://mcp.example.com/mcp'),
    });
    await updateTool('tdb', 'tool-1', 'member', { mcpEndpoint: 'https://other.example.net/mcp' });
    expect(openAuthConfig(lastWrite().upstreamAuth).token).toBeUndefined();
  });

  it('is kept on a same-origin path change and on edits that leave the address alone', async () => {
    await updateTool('tdb', 'tool-1', 'member', { upstreamBaseUrl: 'https://api.billing.example.com/v2' });
    expect(lastWrite().upstreamAuth).toBeUndefined();
    await updateTool('tdb', 'tool-1', 'member', { name: 'Renamed', upstreamBaseUrl: STORED_URL });
    expect(lastWrite().upstreamAuth).toBeUndefined();
    await updateTool('tdb', 'tool-1', 'member', { upstreamAuth: maskedToken });
    expect(openAuthConfigFor(lastWrite().upstreamAuth, STORED_URL).token).toBe('stored-token');
  });
});

describe('the origin a stored credential is bound to', () => {
  it('a kept secret keeps its origin, even when the tool it was read from already points elsewhere', async () => {
    stored = openApiTool({ upstreamBaseUrl: OTHER_URL, upstreamAuth: sealAuthConfig(storedToken, STORED_URL) });
    await updateTool('tdb', 'tool-1', 'member', { name: 'Later edit', upstreamAuth: maskedToken });
    const written = lastWrite().upstreamAuth;
    expect(() => openAuthConfigFor(written, OTHER_URL)).toThrow(ToolCredentialDestinationError);
    expect(openAuthConfigFor(written, STORED_URL).token).toBe('stored-token');
  });

  it('a secret typed again is bound to the current address', async () => {
    stored = openApiTool({ upstreamBaseUrl: OTHER_URL, upstreamAuth: sealAuthConfig(storedToken, STORED_URL) });
    await updateTool('tdb', 'tool-1', 'member', { upstreamAuth: { type: 'token', token: 'new-token' } });
    expect(openAuthConfigFor(lastWrite().upstreamAuth, OTHER_URL).token).toBe('new-token');
  });

  it('a secret sealed before the binding is used as before and bound to the address on its next save', async () => {
    const unbound = sealAuthConfig(storedToken);
    expect(openAuthConfigFor(unbound, OTHER_URL).token).toBe('stored-token');

    stored = openApiTool({ upstreamAuth: unbound });
    await updateTool('tdb', 'tool-1', 'member', { upstreamAuth: maskedToken });
    const written = lastWrite().upstreamAuth;
    expect(openAuthConfigFor(written, STORED_URL).token).toBe('stored-token');
    expect(() => openAuthConfigFor(written, OTHER_URL)).toThrow(ToolCredentialDestinationError);
  });

  it('header and basic secrets are bound the same way; a tool without secrets has nothing to refuse', () => {
    const header = sealAuthConfig({ type: 'header', headerName: 'X-Api-Key', headerValue: 'hv' }, STORED_URL);
    const basic = sealAuthConfig({ type: 'basic', username: 'u', password: 'pw' }, STORED_URL);
    expect(openAuthConfigFor(header, STORED_URL).headerValue).toBe('hv');
    expect(openAuthConfigFor(basic, STORED_URL).password).toBe('pw');
    expect(() => openAuthConfigFor(header, OTHER_URL)).toThrow(ToolCredentialDestinationError);
    expect(() => openAuthConfigFor(basic, OTHER_URL)).toThrow(ToolCredentialDestinationError);
    expect(openAuthConfigFor(sealAuthConfig({ type: 'none' }, STORED_URL), OTHER_URL)).toEqual({ type: 'none' });
    expect(openAuthConfig(header)).not.toHaveProperty('origin');
  });

  it('an address that is not HTTP(S) matches only itself', () => {
    const fileBound = sealAuthConfig(storedToken, 'file:///srv/a');
    expect(() => openAuthConfigFor(fileBound, 'file:///srv/b')).toThrow(ToolCredentialDestinationError);
    expect(openAuthConfigFor(fileBound, 'file:///srv/a').token).toBe('stored-token');
  });

  it('an MCP tool does not discover its actions with a secret stored for another endpoint', async () => {
    stored = openApiTool({
      type: 'mcp',
      upstreamBaseUrl: undefined,
      mcpEndpoint: 'https://other.example.net/mcp',
      upstreamAuth: sealAuthConfig(storedToken, 'https://mcp.example.com/mcp'),
    });
    await expect(syncToolActions('tdb', 'tool-1', 'member')).rejects.toBeInstanceOf(ToolCredentialDestinationError);
    expect(remoteListTools).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
  });
});
