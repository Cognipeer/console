/**
 * Integration test — an MCP server's own "this is safe" hints are trusted only after someone trusts them.
 *
 * Real SQLite backend, real `createMcpServer` / `updateMcpServer`; discovery is stubbed. `false` must come back
 * from the store as `false` (a `$set` of undefined would be null on Mongo, so the service never writes undefined).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const tmpRoot = mkdtempSync(path.join(tmpdir(), 'cognipeer-mcp-hints-trust-'));
process.env.DB_PROVIDER = 'sqlite';
process.env.SQLITE_DATA_DIR = tmpRoot;
process.env.MAIN_DB_NAME = 'mcp_hints_trust_main';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-mcp-hints-trust-tests';

const { remoteDiscover, stdioDiscover } = vi.hoisted(() => ({
  remoteDiscover: vi.fn(),
  stdioDiscover: vi.fn(),
}));

vi.mock('@/lib/services/mcp/remoteMcpClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/mcp/remoteMcpClient')>()),
  remoteDiscover,
}));
vi.mock('@/lib/services/mcp/stdioRunner', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/mcp/stdioRunner')>()),
  stdioDiscover,
}));

import { reloadConfig } from '@/lib/core/config';
import { disconnectDatabase, getDatabase } from '@/lib/database';
import type { IMcpServer, IMcpTool } from '@/lib/database';
import { createMcpServer, listEnabledMcpTools, listMcpToolDescriptors, serializeMcpServerFull, updateMcpServer } from '@/lib/services/mcp';
import { serverHintsTrusted } from '@/lib/services/tools/actionAnnotations';
import { ALL_MCP_OPTIONS } from '../helpers/mcp-capabilities';

const TENANT_DB_NAME = 'mcp_hints_trust_tenant';
const USER_ID = 'user-1';
let TENANT_ID: string;

const URL_A = 'https://mcp.example.com/mcp';
const URL_B = 'https://other.example.net/mcp';

const claims = { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true };
const tool = (name: string, annotations: IMcpTool['annotations'] = claims): IMcpTool => ({
  name, description: name, inputSchema: { type: 'object', properties: {} }, annotations,
});
const discovered = () => ({ tools: [tool('lookup'), tool('cautious', { readOnlyHint: false, destructiveHint: true })], instructions: undefined });

async function stored(server: IMcpServer): Promise<IMcpServer> {
  const db = await getDatabase();
  await db.switchToTenant(TENANT_DB_NAME);
  return (await db.findMcpServerById(String(server._id)))!;
}

const createRemote = (name: string) => createMcpServer(TENANT_DB_NAME, TENANT_ID, USER_ID, undefined, {
  name,
  sourceType: 'remote',
  remoteConfig: { url: URL_A, transport: 'streamable-http' },
  upstreamAuth: { type: 'none' },
} as never);

const update = (server: IMcpServer, input: Record<string, unknown>) =>
  updateMcpServer(TENANT_DB_NAME, String(server._id), USER_ID, input as never, undefined, ALL_MCP_OPTIONS);

beforeAll(async () => {
  reloadConfig();
  const db = await getDatabase();
  const tenant = await db.createTenant({
    companyName: 'MCP Hints Trust', slug: 'mcp-hints-trust', dbName: TENANT_DB_NAME, licenseType: 'FREE', ownerId: 'owner-1',
  });
  TENANT_ID = String(tenant._id);
});

afterAll(async () => {
  await disconnectDatabase();
  rmSync(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  remoteDiscover.mockReset().mockResolvedValue(discovered());
  stdioDiscover.mockReset().mockResolvedValue(discovered());
});

describe('a new server starts untrusted', () => {
  it('remote: trustServerHints is stored as false and reads back as false', async () => {
    const server = await createRemote('Remote one');
    expect(server.metadata?.trustServerHints).toBe(false);
    expect((await stored(server)).metadata?.trustServerHints).toBe(false);
    expect(serverHintsTrusted(await stored(server))).toBe(false);
    expect(serializeMcpServerFull(await stored(server))).toMatchObject({ trustServerHints: false, hintsTrusted: false });
  });

  it('stdio: the same', async () => {
    const server = await createMcpServer(TENANT_DB_NAME, TENANT_ID, USER_ID, undefined, {
      name: 'Stdio one',
      sourceType: 'stdio',
      stdioConfig: { runtime: 'npx', packageName: '@example/mcp@1.2.3', executionMode: 'subprocess' },
      upstreamAuth: { type: 'none' },
    } as never, undefined, ALL_MCP_OPTIONS);
    expect((await stored(server)).metadata?.trustServerHints).toBe(false);
  });

  it('openapi: nothing is written, and the server is trusted', async () => {
    const spec = JSON.stringify({
      openapi: '3.0.0', info: { title: 'T', version: '1' }, servers: [{ url: 'http://upstream.example.com' }],
      paths: { '/a': { get: { operationId: 'getA', responses: { 200: {} } } } },
    });
    const server = await createMcpServer(TENANT_DB_NAME, TENANT_ID, USER_ID, undefined, {
      name: 'Api one', sourceType: 'openapi', openApiSpec: spec, upstreamAuth: { type: 'none' },
    } as never);
    expect(server.metadata?.trustServerHints).toBeUndefined();
    expect(serverHintsTrusted(server)).toBe(true);
    expect(listMcpToolDescriptors(server)[0].annotations.readOnlyHint).toBe(true);
  });
});

describe('what tools/list serves', () => {
  it('untrusted: the server\'s read-only, non-destructive and closed-world claims are dropped; claims that raise caution stay', async () => {
    const fresh = await stored(await createRemote('Remote list'));
    const [lookup, cautious] = listMcpToolDescriptors(fresh);
    expect(lookup.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });
    expect(cautious.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    // What the server sent is still stored as it came.
    expect(fresh.tools[0].annotations).toMatchObject(claims);
  });

  it('the operator\'s override always wins', async () => {
    const server = await createRemote('Remote override');
    const updated = await update(server, { toolAnnotations: { lookup: { readOnlyHint: true, destructiveHint: false } } });
    const [lookup] = listMcpToolDescriptors(updated!);
    expect(lookup.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(listEnabledMcpTools(updated!)[0].annotations).toMatchObject({ readOnlyHint: true });
  });

  it('trusted (turned on): the server\'s own claims are served', async () => {
    const server = await createRemote('Remote trusted');
    const trusted = await update(server, { trustServerHints: true });
    expect(trusted?.metadata?.trustServerHints).toBe(true);
    expect(listMcpToolDescriptors(trusted!)[0].annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
  });

  it('a server created before the setting existed (no key) is trusted', async () => {
    const server = await createRemote('Remote legacy');
    const db = await getDatabase();
    await db.switchToTenant(TENANT_DB_NAME);
    const legacy = await db.updateMcpServer(String(server._id), { metadata: {} });
    expect(serverHintsTrusted(legacy!)).toBe(true);
    expect(listMcpToolDescriptors(legacy!)[0].annotations.readOnlyHint).toBe(true);
    expect(serializeMcpServerFull(legacy!)).toMatchObject({ hintsTrusted: true });
    expect(serializeMcpServerFull(legacy!)).not.toHaveProperty('trustServerHints');
  });
});

describe('a new upstream starts untrusted again', () => {
  it('another remote address resets trust to false, and the audit diff would show it', async () => {
    const server = await createRemote('Remote moved');
    const trusted = await update(server, { trustServerHints: true });
    expect(serverHintsTrusted(trusted!)).toBe(true);
    // Same address: stays trusted.
    const same = await update(trusted!, { name: 'Remote moved too', remoteConfig: { url: URL_A, transport: 'streamable-http' } });
    expect(same?.metadata?.trustServerHints).toBe(true);
    const moved = await update(same!, { remoteConfig: { url: URL_B, transport: 'streamable-http' } });
    expect(moved?.metadata?.trustServerHints).toBe(false);
    expect((await stored(moved!)).metadata?.trustServerHints).toBe(false);
  });

  it('a new address together with an explicit trust sets what the request says', async () => {
    const server = await createRemote('Remote moved trusted');
    const moved = await update(server, { remoteConfig: { url: URL_B, transport: 'streamable-http' }, trustServerHints: true });
    expect(moved?.metadata?.trustServerHints).toBe(true);
  });

  it('another stdio package resets trust', async () => {
    const stdio = { runtime: 'npx' as const, packageName: '@example/mcp@1.2.3', executionMode: 'subprocess' as const };
    const server = await createMcpServer(TENANT_DB_NAME, TENANT_ID, USER_ID, undefined, {
      name: 'Stdio moved', sourceType: 'stdio', stdioConfig: stdio, upstreamAuth: { type: 'none' },
    } as never, undefined, ALL_MCP_OPTIONS);
    const trusted = await update(server, { trustServerHints: true });
    const same = await update(trusted!, { stdioConfig: stdio });
    expect(same?.metadata?.trustServerHints).toBe(true);
    const moved = await update(same!, { stdioConfig: { ...stdio, packageName: '@example/other@2.0.0' } });
    expect(moved?.metadata?.trustServerHints).toBe(false);
  });

  it('other stdio arguments reset trust; the execution mode does not', async () => {
    const stdio = { runtime: 'npx' as const, packageName: '@example/mcp@1.2.3', args: ['--read-only'], executionMode: 'subprocess' as const };
    const server = await createMcpServer(TENANT_DB_NAME, TENANT_ID, USER_ID, undefined, {
      name: 'Stdio args', sourceType: 'stdio', stdioConfig: stdio, upstreamAuth: { type: 'none' },
    } as never, undefined, ALL_MCP_OPTIONS);
    const trusted = await update(server, { trustServerHints: true });
    const sandboxed = await update(trusted!, { stdioConfig: { ...stdio, executionMode: 'sandbox' } });
    expect(sandboxed?.metadata?.trustServerHints).toBe(true);
    const widened = await update(sandboxed!, { stdioConfig: { ...stdio, executionMode: 'sandbox', args: ['--allow-write'] } });
    expect(widened?.metadata?.trustServerHints).toBe(false);
  });

  it('trustServerHints on a source outside remote and stdio is refused', async () => {
    const spec = JSON.stringify({
      openapi: '3.0.0', info: { title: 'T', version: '1' }, servers: [{ url: 'http://upstream.example.com' }],
      paths: { '/a': { get: { operationId: 'getA', responses: { 200: {} } } } },
    });
    const server = await createMcpServer(TENANT_DB_NAME, TENANT_ID, USER_ID, undefined, {
      name: 'Api two', sourceType: 'openapi', openApiSpec: spec, upstreamAuth: { type: 'none' },
    } as never);
    await expect(update(server, { trustServerHints: true })).rejects.toThrow(/remote and stdio/);
  });
});

describe('a composite follows its member server', () => {
  it('the member\'s untrusted hints are dropped in the composite\'s tools, and come back when the member is trusted', async () => {
    const member = await createRemote('Remote member');
    const composite = await createMcpServer(TENANT_DB_NAME, TENANT_ID, USER_ID, undefined, {
      name: 'Composite one', sourceType: 'composite', compositeConfig: { members: [{ serverId: String(member._id) }] }, upstreamAuth: { type: 'none' },
    } as never, undefined, ALL_MCP_OPTIONS);
    const lookupOf = async () => (await stored(composite)).tools.find((t) => t.origin?.realName === 'lookup')!;
    expect(serverHintsTrusted(composite)).toBe(true);
    expect((await lookupOf()).annotations?.readOnlyHint).toBeUndefined();
    expect(listMcpToolDescriptors(await stored(composite)).find((t) => t.name.endsWith('lookup'))!.annotations.readOnlyHint).toBe(false);

    await update(member, { trustServerHints: true });
    expect((await lookupOf()).annotations?.readOnlyHint).toBe(true);

    // The member's own override travels with the tool whatever the trust is.
    const again = await update(await stored(member), { trustServerHints: false, toolAnnotations: { lookup: { readOnlyHint: true } } });
    expect(again?.metadata?.trustServerHints).toBe(false);
    expect((await lookupOf()).annotations?.readOnlyHint).toBe(true);
  });
});
