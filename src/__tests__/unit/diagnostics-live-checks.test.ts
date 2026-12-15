/**
 * Diagnostics live checks (src/lib/diagnostics/liveChecks.ts).
 *
 * - Workspace scope: only the signed-in workspace's own providers and MCP servers, read and tested with its tenant
 *   database and tenant id; a provider the platform manages is never tested (no platform credential); a record of
 *   another tenant is never loaded or called.
 * - Installation scope: SMTP verifies (never sends), outbound reach and the clock from the answer's Date, the TLS
 *   certificate of the console URL.
 * - Every result's text is scrubbed; runs are limited per workspace and scope.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  config: {
    smtp: { host: 'mail.internal', port: 587, secure: false, user: 'mailer', pass: 'SENTINEL_smtp_pass', from: 'noreply@x.example' },
    docs: { baseUrl: 'https://docs.example.com' },
    app: { url: 'http://localhost:3000' },
  },
  providers: [] as Array<Record<string, unknown>>,
  servers: [] as Array<Record<string, unknown>>,
  listProviderConfigs: vi.fn(),
  loadProviderRuntimeData: vi.fn(),
  testProviderConnection: vi.fn(),
  isManagedProviderRecord: vi.fn((record: { managed?: boolean }) => record.managed === true),
  runWithTenantScope: vi.fn(),
  discoverToolsForServer: vi.fn(),
  verify: vi.fn(async () => true),
  sendMail: vi.fn(),
  createTransport: vi.fn(),
  safeFetch: vi.fn(),
  tlsConnect: vi.fn(),
}));

vi.mock('@/lib/core/config', () => ({ getConfig: () => hoisted.config }));
vi.mock('@/lib/core/proxyEnv', () => ({ readEgressProxyEnv: () => ({ proxy: { value: 'http://user:SENTINEL_proxy@proxy.internal:3128', variable: 'HTTPS_PROXY' } }) }));
vi.mock('@/lib/database', () => ({ runWithTenantScope: hoisted.runWithTenantScope }));
vi.mock('@/enterprise/managed-credits', () => ({ isManagedProviderRecord: hoisted.isManagedProviderRecord }));
vi.mock('@/lib/services/providers/providerService', () => ({
  listProviderConfigs: hoisted.listProviderConfigs,
  loadProviderRuntimeData: hoisted.loadProviderRuntimeData,
}));
vi.mock('@/lib/services/providers/providerConnectionTest', () => ({ testProviderConnection: hoisted.testProviderConnection }));
vi.mock('@/lib/services/mcp/serverDiscovery', () => ({ discoverToolsForServer: hoisted.discoverToolsForServer }));
vi.mock('@/lib/services/mcp/serverView', () => ({ resolveSourceType: (server: { sourceType?: string }) => server.sourceType ?? 'openapi' }));
vi.mock('@/lib/security/outboundFetch', () => ({ safeFetch: hoisted.safeFetch }));
vi.mock('nodemailer', () => ({ default: { createTransport: hoisted.createTransport } }));
vi.mock('node:tls', () => ({ default: { connect: hoisted.tlsConnect } }));

import {
  claimLiveCheckRun,
  LIVE_CHECK_MIN_INTERVAL_MS,
  resetLiveCheckRunsForTests,
  runInstallationChecks,
  runWorkspaceChecks,
} from '@/lib/diagnostics/liveChecks';

const CTX = { tenantDbName: 'tenant_a', tenantId: 'tenant-a', userId: 'user-a' };

beforeEach(() => {
  hoisted.providers = [
    { _id: 'p1', tenantId: 'tenant-a', key: 'openai', label: 'OpenAI', type: 'model', driver: 'openai', status: 'active' },
    { _id: 'p2', tenantId: 'tenant-a', key: 'credits', label: 'Hosted models', type: 'model', driver: 'openai', status: 'active', managed: true },
    { _id: 'p3', tenantId: 'tenant-a', key: 'old', label: 'Old', type: 'vector', driver: 'qdrant', status: 'disabled' },
    { _id: 'p4', tenantId: 'tenant-a', key: 's3', label: 'Files', type: 'file', driver: 's3', status: 'active' },
    { _id: 'p5', tenantId: 'tenant-a', key: 'deploy', label: 'Deployment models', type: 'model', driver: 'bedrock', status: 'active', platform: true },
    // A record of another tenant (never expected from the tenant's own listing): must not be loaded or tested.
    { _id: 'pB', tenantId: 'tenant-b', key: 'b', label: 'B', type: 'model', driver: 'openai', status: 'active' },
  ];
  hoisted.servers = [
    { _id: 'm1', tenantId: 'tenant-a', name: 'CRM', sourceType: 'remote', status: 'active', remoteConfig: { url: 'https://u:SENTINEL_mcp_pw@mcp.example.com/mcp?key=SENTINEL_mcp_key' } },
    { _id: 'm2', tenantId: 'tenant-a', name: 'Local', sourceType: 'stdio', status: 'active' },
    { _id: 'mB', tenantId: 'tenant-b', name: 'B server', sourceType: 'remote', status: 'active', remoteConfig: { url: 'https://b.example.com' } },
  ];
  hoisted.listProviderConfigs.mockReset().mockImplementation(async () => hoisted.providers);
  hoisted.loadProviderRuntimeData.mockReset().mockImplementation(async (_db: string, ref: { id: string }) => {
    const record = hoisted.providers.find((provider) => provider._id === ref.id)!;
    return { record: { ...record, settings: {} }, credentials: { apiKey: 'SENTINEL_api_key' } };
  });
  hoisted.testProviderConnection.mockReset().mockImplementation(async ({ providerKey }: { providerKey: string }) => (
    providerKey === 's3'
      ? { ok: false, latencyMs: 40, message: 'write failed: {"headers":{"x-api-key":"SENTINEL_s3_echo"}}' }
      : { ok: true, latencyMs: 25, message: 'Connected: 3 models' }
  ));
  hoisted.runWithTenantScope.mockReset().mockImplementation(async (dbName: string, fn: (db: unknown) => unknown) => {
    expect(dbName).toBe(CTX.tenantDbName);
    return fn({ listMcpServers: async () => hoisted.servers });
  });
  hoisted.discoverToolsForServer.mockReset().mockResolvedValue({ tools: [{ name: 'a' }, { name: 'b' }] });
  hoisted.verify.mockReset().mockResolvedValue(true);
  hoisted.sendMail.mockReset();
  hoisted.createTransport.mockReset().mockImplementation(() => ({ verify: hoisted.verify, sendMail: hoisted.sendMail, close: vi.fn() }));
  hoisted.safeFetch.mockReset().mockImplementation(async () => new Response(null, {
    status: 200, headers: { date: new Date().toUTCString() },
  }));
  hoisted.tlsConnect.mockReset();
  hoisted.config.smtp.host = 'mail.internal';
  hoisted.config.app.url = 'http://localhost:3000';
  resetLiveCheckRunsForTests();
});

describe('workspace checks', () => {
  it("tests the workspace's own providers with its own tenant, skips managed and disabled ones", async () => {
    const results = await runWorkspaceChecks(CTX);
    expect(hoisted.listProviderConfigs).toHaveBeenCalledWith('tenant_a', 'tenant-a');
    const loadedIds = hoisted.loadProviderRuntimeData.mock.calls.map(([dbName, ref]) => {
      expect(dbName).toBe('tenant_a');
      expect(ref).toMatchObject({ tenantId: 'tenant-a' });
      return (ref as { id: string }).id;
    });
    expect(loadedIds.sort()).toEqual(['p1', 'p4']);
    for (const [call] of hoisted.testProviderConnection.mock.calls) expect(call).toMatchObject({ tenantId: 'tenant-a' });

    const providers = results.filter((entry) => entry.kind === 'provider');
    expect(providers.map((entry) => [entry.label, entry.status])).toEqual([
      ['OpenAI', 'ok'], ['Hosted models', 'skipped'], ['Old', 'skipped'], ['Files', 'failed'], ['Deployment models', 'skipped'],
    ]);
    expect(providers.find((entry) => entry.label === 'Hosted models')?.message).toMatch(/platform/);
    expect(providers.find((entry) => entry.label === 'Deployment models')?.message).toMatch(/platform/);
  });

  it('checks remote MCP servers of the workspace only, as the person running the check', async () => {
    const results = await runWorkspaceChecks(CTX);
    expect(hoisted.discoverToolsForServer).toHaveBeenCalledTimes(1);
    expect(hoisted.discoverToolsForServer).toHaveBeenCalledWith(expect.objectContaining({ _id: 'm1' }), { userId: 'user-a' });
    const mcp = results.filter((entry) => entry.kind === 'mcp');
    expect(mcp.map((entry) => [entry.label, entry.status])).toEqual([['CRM', 'ok'], ['Local', 'skipped']]);
    expect(mcp[0]).toMatchObject({ detail: 'https://mcp.example.com', message: 'Answered with 2 tool(s).' });
  });

  it('a failure is reported, not thrown, and its text is scrubbed', async () => {
    hoisted.discoverToolsForServer.mockRejectedValue(new Error('401 from upstream: Authorization: Bearer SENTINEL_bearer_value'));
    const results = await runWorkspaceChecks(CTX);
    expect(results.find((entry) => entry.label === 'CRM')).toMatchObject({ status: 'failed' });
    const json = JSON.stringify(results);
    expect(json).not.toMatch(/SENTINEL/);
    expect(json).not.toContain('tenant-b');
    expect(json).not.toContain('B server');
  });

  it('a driver without a test is skipped', async () => {
    hoisted.testProviderConnection.mockResolvedValue({ ok: null, latencyMs: 0, message: '' });
    const results = await runWorkspaceChecks(CTX);
    expect(results.find((entry) => entry.label === 'OpenAI')).toMatchObject({ status: 'skipped', message: 'This driver has no connection test.' });
  });
});

describe('installation checks', () => {
  it('SMTP connects and authenticates; nothing is sent', async () => {
    const results = await runInstallationChecks();
    expect(hoisted.createTransport).toHaveBeenCalledWith(expect.objectContaining({ host: 'mail.internal', port: 587 }));
    expect(hoisted.verify).toHaveBeenCalledTimes(1);
    expect(hoisted.sendMail).not.toHaveBeenCalled();
    expect(results.find((entry) => entry.kind === 'smtp')).toMatchObject({ status: 'ok', detail: 'mail.internal:587' });
    expect(JSON.stringify(results)).not.toMatch(/SENTINEL/);
  });

  it('SMTP that is not configured is skipped; one that refuses fails with a scrubbed message', async () => {
    hoisted.config.smtp.host = '';
    expect((await runInstallationChecks()).find((entry) => entry.kind === 'smtp')).toMatchObject({ status: 'skipped' });
    hoisted.config.smtp.host = 'mail.internal';
    hoisted.verify.mockRejectedValue(new Error('535 auth failed for mailer password=SENTINEL_smtp_pass'));
    const smtp = (await runInstallationChecks()).find((entry) => entry.kind === 'smtp');
    expect(smtp).toMatchObject({ status: 'failed' });
    expect(smtp?.message).not.toMatch(/SENTINEL/);
  });

  it('outbound reach goes through the outbound guard; the proxy is named by host only', async () => {
    const results = await runInstallationChecks();
    expect(hoisted.safeFetch).toHaveBeenCalledWith('https://docs.example.com', expect.objectContaining({ method: 'HEAD' }), expect.anything());
    const outbound = results.find((entry) => entry.kind === 'outbound');
    expect(outbound).toMatchObject({ status: 'ok', detail: 'https://docs.example.com via proxy http://proxy.internal:3128' });
    expect(results.find((entry) => entry.kind === 'clock')).toMatchObject({ status: 'ok' });
  });

  it('a clock off by minutes fails; no reach means no clock verdict', async () => {
    hoisted.safeFetch.mockImplementation(async () => new Response(null, {
      status: 200, headers: { date: new Date(Date.now() - 5 * 60_000).toUTCString() },
    }));
    const clock = (await runInstallationChecks()).find((entry) => entry.kind === 'clock');
    expect(clock).toMatchObject({ status: 'failed' });
    expect(clock?.message).toMatch(/ahead of/);

    hoisted.safeFetch.mockRejectedValue(new Error('ENOTFOUND docs.example.com'));
    const results = await runInstallationChecks();
    expect(results.find((entry) => entry.kind === 'outbound')).toMatchObject({ status: 'failed' });
    expect(results.find((entry) => entry.kind === 'clock')).toMatchObject({ status: 'skipped' });
  });

  // PR #216 review round 3: a cached answer's Date is when the origin wrote it, so it says nothing about the clock.
  it('a cached answer (Age, cache hit) is inconclusive for the clock, not a skew; the request asks for a fresh one', async () => {
    const fiveMinutesOld = new Date(Date.now() - 5 * 60_000).toUTCString();
    const cached: Array<Record<string, string>> = [{ age: '300' }, { 'x-cache': 'Hit from cloudfront' }, { 'cf-cache-status': 'HIT' }];
    for (const cacheHeaders of cached) {
      hoisted.safeFetch.mockImplementation(async () => new Response(null, {
        status: 200, headers: { date: fiveMinutesOld, ...cacheHeaders },
      }));
      const clock = (await runInstallationChecks()).find((entry) => entry.kind === 'clock');
      expect(clock, JSON.stringify(cacheHeaders)).toMatchObject({ status: 'skipped' });
      expect(clock?.message).toMatch(/Inconclusive/);
    }
    expect(hoisted.safeFetch).toHaveBeenCalledWith('https://docs.example.com',
      expect.objectContaining({ headers: { 'cache-control': 'no-cache' } }), expect.anything());

    hoisted.safeFetch.mockImplementation(async () => new Response(null, {
      status: 200, headers: { date: fiveMinutesOld, age: '0', 'x-cache': 'MISS' },
    }));
    expect((await runInstallationChecks()).find((entry) => entry.kind === 'clock')).toMatchObject({ status: 'failed' });
  });

  it('TLS: skipped behind plain http; a certificate expiring soon or untrusted fails', async () => {
    expect((await runInstallationChecks()).find((entry) => entry.kind === 'tls')).toMatchObject({ status: 'skipped' });

    hoisted.config.app.url = 'https://console.example.com';
    const fakeSocket = (validTo: Date, authorized: boolean) => (_options: unknown, onConnect: () => void) => {
      const socket = {
        authorized,
        authorizationError: authorized ? null : 'SELF_SIGNED_CERT_IN_CHAIN',
        getPeerCertificate: () => ({ valid_to: validTo.toUTCString() }),
        end: vi.fn(),
        destroy: vi.fn(),
        setTimeout: vi.fn(),
        on: vi.fn(),
      };
      queueMicrotask(onConnect);
      return socket;
    };
    hoisted.tlsConnect.mockImplementation(fakeSocket(new Date(Date.now() + 90 * 86_400_000), true));
    expect((await runInstallationChecks()).find((entry) => entry.kind === 'tls')).toMatchObject({ status: 'ok', detail: 'console.example.com' });
    hoisted.tlsConnect.mockImplementation(fakeSocket(new Date(Date.now() + 5 * 86_400_000), true));
    expect((await runInstallationChecks()).find((entry) => entry.kind === 'tls')?.message).toMatch(/Expires in [45] day/);
    hoisted.tlsConnect.mockImplementation(fakeSocket(new Date(Date.now() + 90 * 86_400_000), false));
    expect((await runInstallationChecks()).find((entry) => entry.kind === 'tls')).toMatchObject({ status: 'failed' });
  });
});

describe('run limit', () => {
  it('one run per workspace and scope in the window', () => {
    const now = 1_000_000;
    expect(claimLiveCheckRun('tenant-a', 'workspace', now)).toBe(0);
    expect(claimLiveCheckRun('tenant-a', 'workspace', now + 1_000)).toBeGreaterThan(0);
    expect(claimLiveCheckRun('tenant-b', 'workspace', now + 1_000)).toBe(0);
    expect(claimLiveCheckRun('tenant-a', 'installation', now + 1_000)).toBe(0);
    expect(claimLiveCheckRun('tenant-a', 'workspace', now + LIVE_CHECK_MIN_INTERVAL_MS)).toBe(0);
  });
});
