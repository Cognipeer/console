/**
 * The MCP monitor snapshot is a read view of every server of a project: the URLs and launch arguments in it are
 * always masked (OWASP MCP01), for whoever asks.
 */

import { describe, expect, it, vi } from 'vitest';

const servers = [
  {
    _id: 'srv-remote', tenantId: 't1', projectId: 'p1', key: 'remote', name: 'Remote', status: 'active', sourceType: 'remote',
    remoteConfig: { url: 'https://user:URLPASSWORD1@mcp.example.com/sse?token=URLTOKEN2&region=eu', transport: 'sse' },
    upstreamAuth: { type: 'none' }, endpointSlug: 'remote', createdBy: 'u1', tools: [],
  },
  {
    _id: 'srv-api', tenantId: 't1', projectId: 'p1', key: 'api', name: 'Api', status: 'active', sourceType: 'openapi',
    upstreamBaseUrl: 'https://api.example.com/v1?key=BASEKEY3', upstreamAuth: { type: 'none' }, endpointSlug: 'api', createdBy: 'u1', tools: [],
  },
  {
    _id: 'srv-stdio', tenantId: 't1', projectId: 'p1', key: 'stdio', name: 'Stdio', status: 'active', sourceType: 'stdio',
    stdioConfig: { runtime: 'npx', packageName: '@x/files@1.2.3', args: ['--api-key=ARGSECRET4', '--port=3000'], executionMode: 'subprocess' },
    upstreamAuth: { type: 'none' }, endpointSlug: 'stdio', createdBy: 'u1', tools: [],
  },
];

const db = {
  listMcpServers: vi.fn(async () => servers),
  aggregateMcpRequestLogs: vi.fn(async () => ({ totalRequests: 0, successCount: 0, errorCount: 0, avgLatencyMs: null, timeseries: [] })),
  summarizeMcpRequestLogsByTool: vi.fn(async () => []),
  findMcpServerById: vi.fn(),
  listRecentMcpRequestLogs: vi.fn(async () => []),
  listMcpAuditLogs: vi.fn(async () => []),
};

vi.mock('@/lib/database', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/database')>()),
  runWithTenantScope: vi.fn(async (_name: string, fn: (d: unknown) => unknown) => fn(db)),
}));
vi.mock('@/lib/services/mcp/stdioRunner', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/services/mcp/stdioRunner')>()),
  isStdioRunnerEnabled: () => true,
}));

import { getMcpMonitorSnapshot } from '@/lib/services/mcp/monitor';

const SECRETS = ['URLPASSWORD1', 'URLTOKEN2', 'BASEKEY3', 'ARGSECRET4'];
const M = '••••••';

describe('getMcpMonitorSnapshot', () => {
  it('masks every locator of every server it lists', async () => {
    const { servers: entries } = await getMcpMonitorSnapshot('tenant_db', 'p1');
    expect(entries).toHaveLength(3);
    for (const secret of SECRETS) expect(JSON.stringify(entries), secret).not.toContain(secret);

    const byKey = Object.fromEntries(entries.map((entry) => [entry.server.key, entry.server]));
    // The credential is hidden; an ordinary query value is not.
    expect(byKey.remote.remoteConfig?.url).toBe(`https://user:${M}@mcp.example.com/sse?token=${M}&region=eu`);
    expect(byKey.api.upstreamBaseUrl).toBe(`https://api.example.com/v1?key=${M}`);
    expect(byKey.stdio.stdioConfig?.args).toEqual([`--api-key=${M}`, '--port=3000']);
  });

  it('keeps the rest of the entry as it was', async () => {
    const { servers: entries } = await getMcpMonitorSnapshot('tenant_db', 'p1');
    expect(entries.map((entry) => ({ key: entry.server.key, kind: entry.runtime.kind, state: entry.runtime.state }))).toEqual([
      { key: 'remote', kind: 'remote', state: 'ready' },
      { key: 'api', kind: 'openapi', state: 'ready' },
      { key: 'stdio', kind: 'stdio-subprocess', state: 'ready' },
    ]);
  });
});
