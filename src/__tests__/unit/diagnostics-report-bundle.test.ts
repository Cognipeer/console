/**
 * The diagnostics report and its support bundle (src/lib/diagnostics/report.ts, bundle.ts, doctor.ts).
 *
 * - The bundle holds no secret and no customer data: the audit rows it lists lose the person, the address, the user
 *   agent and the metadata; free text (health messages, job failures, automation errors) is scrubbed.
 * - A workspace of a hosted deployment gets its module matrix and license only.
 * - The doctor CLI and the API build the same report: the CLI's report differs from the page's only where it says
 *   where it was made (origin, which process measured the health checks, the server-only queue/background jobs),
 *   and `--json` / `--bundle` print and write exactly the bundle bytes the API sends.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  deployment: { mode: 'onprem' as 'onprem' | 'saas', isOnPrem: true },
}));

vi.mock('@/lib/core/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/core/config')>();
  return {
    ...actual,
    getConfig: () => {
      const cfg = actual.getConfig();
      return {
        ...cfg,
        deployment: hoisted.deployment,
        auth: { ...cfg.auth, jwtSecret: 'SENTINEL_jwt_secret_value_123456789' },
        smtp: { ...cfg.smtp, pass: 'SENTINEL_smtp_pass' },
        database: { ...cfg.database, provider: 'mongodb', uri: 'mongodb://root:SENTINEL_mongo@mongo.internal:27017/cgate' },
      };
    },
  };
});

const AUDIT_ROWS = [
  {
    tenantId: 'tenant-1',
    requestId: 'req-111',
    actorType: 'user',
    actorUserId: 'user-SENTINEL_uid',
    actorEmail: 'jane.SENTINEL@customer.example',
    service: 'agents',
    action: 'write',
    event: 'agents.update',
    method: 'PUT',
    path: '/api/agents/abc?token=SENTINEL_query',
    statusCode: 500,
    outcome: 'failure',
    ipAddress: '203.0.113.77',
    userAgent: 'Mozilla/5.0 SENTINEL_ua',
    resourceId: 'SENTINEL_resource',
    metadata: { code: 'internal_error', prompt: 'SENTINEL_prompt text of a conversation' },
    createdAt: new Date('2026-11-18T08:00:00Z'),
  },
  {
    tenantId: 'tenant-1',
    requestId: '550e8400-e29b-41d4-a716-446655440000',
    service: 'portals',
    method: 'POST',
    // a token in the path itself (an invitation link), not in the query
    path: '/api/invitations/SENTINELaB3dE5fG7hI9jK1lM/accept',
    statusCode: 410,
    outcome: 'failure',
    metadata: { code: 'pwd=SENTINEL_code' },
    createdAt: new Date('2026-11-18T07:00:00Z'),
  },
];

const auditDb = {
  listAuditLogs: vi.fn(async () => AUDIT_ROWS),
  countAuditLogs: vi.fn(async ({ outcome }: { outcome: string }) => (outcome === 'failure' ? 4 : 2)),
};

vi.mock('@/lib/database', () => ({
  getDatabase: vi.fn(async () => ({
    findTenantById: async (id: string) => ({ _id: id, slug: 'acme-SENTINEL_slug', dbName: 'tenant_acme', name: 'SENTINEL Customer Inc' }),
    listTenants: async () => [{ _id: 'tenant-1' }, { _id: 'tenant-2' }],
  })),
  runWithTenantScope: async (_dbName: string, fn: (db: unknown) => unknown) => fn(auditDb),
}));

vi.mock('@/lib/diagnostics/moduleMatrix', () => ({
  buildModuleMatrix: vi.fn(async (tenantId: string) => ({
    tenant: { id: tenantId, slug: 'acme' },
    license: {
      licenseId: 'lic-1', licenseType: 'ENTERPRISE', status: 'active', source: 'offline', expiresAt: null, daysLeft: null,
      organization: 'Acme', plan: null, services: { allow: null, deny: [] }, keepsEveryPackageModule: true, error: null,
    },
    rows: [{ service: 'rag', label: 'RAG', kind: 'package', licensed: true, envOn: true, offered: true, enabled: true, reason: 'on' }],
    counts: { enabled: 1, disabled: 0 },
  })),
}));

const HEALTH = {
  status: 'degraded' as const,
  uptime: 100,
  timestamp: '2026-11-18T08:00:00.000Z',
  checks: {
    database: { status: 'ok' as const, latencyMs: 3 },
    cache: {
      status: 'down' as const,
      latencyMs: 2001,
      message: 'connect ECONNREFUSED redis://:SENTINEL_redis@cache.internal:6379',
      details: {
        host: 'cache.internal',
        password: 'SENTINEL_details',
        headers: { 'x-api-key': 'SENTINEL_details_header' },
        upstream: '{"auth":"SENTINEL_details_json"}',
      },
    },
    // PR #216 review: credential-bearing JSON in a dependency's message (every front-end: page, bundle, CLI).
    'review-header': { status: 'degraded' as const, latencyMs: 5, message: 'upstream 401 {"headers":{"x-api-key":"SENTINEL_review_header"}}' },
    'review-auth': { status: 'degraded' as const, latencyMs: 5, message: '{"auth":"SENTINEL_review_auth"}' },
    'review-pwd': { status: 'degraded' as const, latencyMs: 5, message: '{"pwd":"SENTINEL_review_pwd"}' },
    'review-quote': { status: 'degraded' as const, latencyMs: 5, message: '{"password":"ab\\"SENTINEL_review_suffix"}' },
    // Review round 3: delimiters inside a credential, the replacement marker as a prefix, JSON past the parse budget.
    'r3-comma': { status: 'degraded' as const, latencyMs: 5, message: 'login failed: password=prefix,SENTINEL_r3_comma' },
    'r3-semicolon': { status: 'degraded' as const, latencyMs: 5, message: 'X-Api-Key: prefix;SENTINEL_r3_header' },
    'r3-space': { status: 'degraded' as const, latencyMs: 5, message: 'token=prefix SENTINEL_r3_space' },
    'r3-quote': { status: 'degraded' as const, latencyMs: 5, message: 'password="prefix"SENTINEL_r3_quote' },
    'r3-urlencoded': { status: 'degraded' as const, latencyMs: 5, message: 'body password%3Dprefix%2CSENTINEL_r3_url' },
    'r3-marker': { status: 'degraded' as const, latencyMs: 5, message: 'password=[redacted]SENTINEL_r3_marker' },
    // Review round 4: uncontrolled message bodies are not exported at all; each of these carries the canary.
    'r4-escaped': { status: 'degraded' as const, latencyMs: 5, message: 'upstream said \\"password\\":\\"canaryLeak7\\"' },
    'r4-json': { status: 'degraded' as const, latencyMs: 5, message: '{"password":"canaryLeak7"}', details: { note: 'canaryLeak7', ok: true } },
    'r4-comma': { status: 'degraded' as const, latencyMs: 5, message: 'password=a,canaryLeak7' },
    'r4-semicolon': { status: 'degraded' as const, latencyMs: 5, message: 'X-Api-Key: a;canaryLeak7' },
    'r4-url': { status: 'degraded' as const, latencyMs: 5, message: 'GET https://user:canaryLeak7@host.example/x?token=canaryLeak7' },
    'r4-bearer': { status: 'degraded' as const, latencyMs: 5, message: 'Authorization: Bearer canaryLeak7' },
    'r4-pem': { status: 'degraded' as const, latencyMs: 5, message: '-----BEGIN PRIVATE KEY-----\ncanaryLeak7\n-----END PRIVATE KEY-----' },
    'r3-budget': { status: 'degraded' as const, latencyMs: 5, message: `${'[]'.repeat(70)}{"secret value":"SENTINEL_r3_budget"}` },
  },
};

vi.mock('@/lib/core/health', () => ({ checkHealth: vi.fn(async () => HEALTH) }));

// The edition flag only: loading the real registry loads every enterprise plugin.
vi.mock('@/enterprise/registry', () => ({ IS_ENTERPRISE_BUILD: true }));

vi.mock('@/lib/core/cluster', () => ({
  getThisNodeName: () => 'node-a',
  listClusterNodes: async () => [{
    name: 'node-a', role: 'main', status: 'online', version: '1.38.6', hostname: 'host-a',
    startedAt: new Date('2026-11-18T07:00:00Z'), lastHeartbeatAt: new Date('2026-11-18T08:00:00Z'),
  }],
}));

vi.mock('@/lib/core/queue', () => ({
  getQueue: async () => ({
    name: 'memory',
    describe: async () => ({
      provider: 'memory',
      queues: [{
        name: 'crawler',
        localConsumer: true,
        counts: { waiting: 0, active: 1, failed: 1 },
        recentFailures: [
          { jobName: 'crawl', failedAt: '2026-11-18T07:59:00.000Z', attemptsMade: 3, reason: 'Authorization: Bearer SENTINEL_bearer_token_abcdef' },
          { jobName: 'crawl', failedAt: '2026-11-18T07:58:00.000Z', attemptsMade: 3, reason: 'request failed: {"pwd":"SENTINEL_queue_pwd","retry":true}' },
        ],
      }],
    }),
  }),
}));

vi.mock('@/lib/services/automations/automationService', () => ({
  listAutomations: () => [{
    key: 'retention', name: 'Retention', state: 'degraded', lastStartedAt: null, lastCompletedAt: null, lastDurationMs: null,
    lastError: 'smtp://mailer:SENTINEL_smtp_url@mail.internal:587 rejected; body {"password":"x\\"SENTINEL_auto_suffix"}',
  }],
}));

import { buildDiagnosticsReport, bundleFileName, serializeBundle, type DiagnosticsReport } from '@/lib/diagnostics/report';
import { parseDoctorArgs, runDoctor, type DoctorIo } from '@/lib/diagnostics/doctor';

const NOW = new Date('2026-11-18T08:30:00.000Z');

beforeEach(() => {
  hoisted.deployment = { mode: 'onprem', isOnPrem: true };
});

describe('support bundle contents', () => {
  it('holds no secret and no customer data', async () => {
    const report = await buildDiagnosticsReport({ origin: 'console', tenantId: 'tenant-1', includeSystem: true, applicationReady: true, now: NOW });
    const json = serializeBundle(report);
    expect(json).not.toMatch(/SENTINEL/);
    expect(json).not.toContain('203.0.113.77');
    expect(json).not.toContain('customer.example');
    expect(json).not.toContain('Mozilla');
  });

  it('keeps what support needs: request ids, status, path without its query, counts', async () => {
    const report = await buildDiagnosticsReport({ origin: 'console', tenantId: 'tenant-1', includeSystem: true, applicationReady: true, now: NOW });
    expect(report.scope).toBe('installation');
    expect(report.recentErrors?.requests[0]).toEqual({
      at: '2026-11-18T08:00:00.000Z', method: 'PUT', path: '/api/agents/abc', status: 500, service: 'agents',
      code: 'internal_error', requestId: 'req-111',
    });
    // A token in a path loses its segment only; a request id (UUID) stays.
    expect(report.recentErrors?.requests[1]).toMatchObject({
      path: '/api/invitations/[redacted]/accept', requestId: '550e8400-e29b-41d4-a716-446655440000', code: 'other',
    });
    expect(report.recentErrors?.last24h).toEqual({ failed: 4, denied: 2 });
    expect(report.summary.database).toMatchObject({ provider: 'mongodb', tenants: 2 });
    expect(report.summary.database?.target).toContain('mongo.internal');
    expect(report.health?.[0].checks.find((check) => check.name === 'cache')).toMatchObject({ status: 'down', latencyMs: 2001 });
    expect(report.background?.queue?.queues[0].counts).toEqual({ waiting: 0, active: 1, failed: 1 });
    expect(report.summary.cluster?.nodes[0]).toMatchObject({ name: 'node-a', status: 'online' });
    expect(report.configuration?.entries.find((entry) => entry.path === 'auth.jwtSecret')).toMatchObject({ display: 'presence', set: true });
  });

  it('a workspace of a hosted deployment gets its module matrix and license only', async () => {
    hoisted.deployment = { mode: 'saas', isOnPrem: false };
    const report = await buildDiagnosticsReport({ origin: 'console', tenantId: 'tenant-1', includeSystem: false, now: NOW });
    expect(report.scope).toBe('tenant');
    expect(report.modules?.rows).toHaveLength(1);
    expect(report.summary.license?.licenseType).toBe('ENTERPRISE');
    for (const key of ['health', 'configuration', 'background'] as const) expect(report[key]).toBeUndefined();
    for (const key of ['product', 'process', 'database', 'storage', 'cluster'] as const) expect(report.summary[key]).toBeUndefined();
    expect(report.recentErrors).toBeNull();
  });

  it('names the file without the customer', async () => {
    const report = await buildDiagnosticsReport({ origin: 'console', tenantId: 'tenant-1', includeSystem: true, now: NOW });
    const name = bundleFileName(report);
    expect(name).toMatch(/^cognipeer-diagnostics-[A-Za-z0-9._-]+-onprem-2026-11-18T08-30-00Z\.json$/);
    expect(name).not.toContain('acme');
  });
});

function memoryIo(): DoctorIo & { stdout: string; stderr: string; files: Map<string, string> } {
  const io = {
    stdout: '',
    stderr: '',
    files: new Map<string, string>(),
    out(text: string) { io.stdout += text; },
    err(text: string) { io.stderr += text; },
    async writeFile(filePath: string, data: string) { io.files.set(filePath, data); },
    async isDirectory(filePath: string) { return filePath === '/out'; },
    async getJson() { return { status: 200, body: HEALTH }; },
  };
  return io;
}

/** The parts of a report that say where it was made, and the process figures that differ between two runs. */
function comparable(report: DiagnosticsReport) {
  const { health, background, summary, ...rest } = report;
  return {
    ...rest,
    origin: undefined,
    // Free disk space changes between two reports built moments apart.
    summary: { ...summary, process: undefined, storage: summary.storage && { ...summary.storage, freeBytes: undefined, totalBytes: undefined } },
    health: health?.map((view) => ({ ...view, source: undefined })),
    schema: background?.schema,
  };
}

describe('doctor CLI = API', () => {
  it('builds the same report as the page (except where it was made)', async () => {
    const page = await buildDiagnosticsReport({ origin: 'console', tenantId: 'tenant-1', includeSystem: true, applicationReady: true, now: NOW });
    const cli = await buildDiagnosticsReport({
      origin: 'cli', tenantId: 'tenant-1', includeSystem: true, applicationReady: true, now: NOW,
      serverHealth: { report: HEALTH },
    });
    expect(cli.origin).toBe('cli');
    expect(cli.health?.map((view) => view.source)).toEqual(['server']);
    expect(comparable(cli)).toEqual(comparable(page));
    // The queue and the scheduled jobs live in the server process: the CLI does not invent its own.
    expect(cli.background?.queue).toBeNull();
    expect(cli.background?.automations).toBeNull();
  });

  it('--json prints exactly the bundle bytes; --bundle writes them under the bundle name', async () => {
    const built: DiagnosticsReport[] = [];
    const deps = {
      buildReport: vi.fn(async (options: Parameters<typeof buildDiagnosticsReport>[0]) => {
        const report = await buildDiagnosticsReport({ ...options, now: NOW });
        built.push(report);
        return report;
      }),
      resolveTenant: vi.fn(async () => ({ tenantId: 'tenant-1' })),
      close: vi.fn(async () => undefined),
    };

    const io = memoryIo();
    const code = await runDoctor(parseDoctorArgs(['--json', '--bundle', '/out'], { port: 3000 }), io, deps);
    expect(code).toBe(0);
    expect(deps.buildReport).toHaveBeenCalledWith(expect.objectContaining({
      origin: 'cli', tenantId: 'tenant-1', includeSystem: true, applicationReady: true,
    }));
    expect(io.stdout).toBe(serializeBundle(built[0]));
    const [[filePath, data]] = [...io.files.entries()];
    expect(filePath).toBe(`/out/${bundleFileName(built[0])}`);
    expect(data).toBe(io.stdout);
    expect(io.stdout).not.toMatch(/SENTINEL/);
    expect(deps.close).toHaveBeenCalled();
  });

  it('the readable summary carries no secret either', async () => {
    const io = memoryIo();
    const deps = {
      buildReport: (options: Parameters<typeof buildDiagnosticsReport>[0]) => buildDiagnosticsReport({ ...options, now: NOW }),
      resolveTenant: async () => ({ tenantId: 'tenant-1' }),
      close: async () => undefined,
    };
    expect(await runDoctor(parseDoctorArgs([], { port: 3000 }), io, deps)).toBe(0);
    expect(io.stdout).toContain('Cognipeer diagnostics');
    expect(io.stdout).toContain('DOWN cache');
    expect(io.stdout).toContain('[req-111]');
    expect(`${io.stdout}${io.stderr}`).not.toMatch(/SENTINEL/);
  });

  it('a server that does not answer is a problem in the report, not a failure', async () => {
    const io = memoryIo();
    io.getJson = async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:3000'); };
    const deps = {
      buildReport: (options: Parameters<typeof buildDiagnosticsReport>[0]) => buildDiagnosticsReport({ ...options, now: NOW }),
      resolveTenant: async () => ({ tenantId: null, note: '2 workspaces: pass --tenant <slug>' }),
      close: async () => undefined,
    };
    expect(await runDoctor(parseDoctorArgs(['--json'], { port: 3000 }), io, deps)).toBe(0);
    const report = JSON.parse(io.stdout) as DiagnosticsReport;
    expect(report.problems.map((problem) => problem.section)).toContain('serverHealth');
    expect(report.summary.process?.applicationReady).toBe(false);
    expect(report.modules).toBeNull();
    expect(io.stderr).toContain('pass --tenant');
  });

  it("a server's error text is scrubbed like any other", async () => {
    const io = memoryIo();
    io.getJson = async () => ({
      status: 503,
      body: { message: 'starting; upstream said {"headers":{"x-api-key":"SENTINEL_server_header"}} then password=prefix,SENTINEL_server_comma' },
    });
    const deps = {
      buildReport: (options: Parameters<typeof buildDiagnosticsReport>[0]) => buildDiagnosticsReport({ ...options, now: NOW }),
      resolveTenant: async () => ({ tenantId: 'tenant-1' }),
      close: async () => undefined,
    };
    expect(await runDoctor(parseDoctorArgs([], { port: 3000 }), io, deps)).toBe(0);
    expect(io.stdout).toContain('serverHealth');
    expect(`${io.stdout}${io.stderr}`).not.toMatch(/SENTINEL/);
  });

  it('round 4: no uncontrolled message body appears in the report, bundle, doctor JSON or text', async () => {
    const io = memoryIo();
    io.getJson = async () => ({ status: 503, body: { message: 'x \\"password\\":\\"canaryLeak7\\"' } });
    const deps = {
      buildReport: (options: Parameters<typeof buildDiagnosticsReport>[0]) => buildDiagnosticsReport({ ...options, now: NOW }),
      resolveTenant: async () => ({ tenantId: 'tenant-1' }),
      close: async () => undefined,
    };
    const report = await buildDiagnosticsReport({ origin: 'console', tenantId: 'tenant-1', includeSystem: true, applicationReady: true, now: NOW });
    expect(JSON.stringify(report)).not.toContain('canaryLeak7');
    expect(serializeBundle(report)).not.toContain('canaryLeak7');
    expect(await runDoctor(parseDoctorArgs(['--json'], { port: 3000 }), io, deps)).toBe(0);
    expect(`${io.stdout}${io.stderr}`).not.toContain('canaryLeak7');
    const text = memoryIo();
    text.getJson = io.getJson;
    expect(await runDoctor(parseDoctorArgs([], { port: 3000 }), text, deps)).toBe(0);
    expect(`${text.stdout}${text.stderr}`).not.toContain('canaryLeak7');
    expect(text.stdout).toContain('answered HTTP 503');
  });

  it("the readable summary says where the reason is when the server's readiness answer has statuses only", async () => {
    const io = memoryIo();
    io.getJson = async () => ({
      status: 503,
      body: { status: 'down', uptime: 12, timestamp: '2026-11-18T08:30:00.000Z', checks: { cache: { status: 'down', latencyMs: 3 } } },
    });
    const deps = {
      buildReport: (options: Parameters<typeof buildDiagnosticsReport>[0]) => buildDiagnosticsReport({ ...options, now: NOW }),
      resolveTenant: async () => ({ tenantId: 'tenant-1' }),
      close: async () => undefined,
    };
    expect(await runDoctor(parseDoctorArgs([], { port: 3000 }), io, deps)).toBe(0);
    expect(io.stdout).toContain('Health (running server): DOWN');
    expect(io.stdout).toContain('the readiness answer carries no messages');
  });

  it('parses its options', () => {
    expect(parseDoctorArgs(['--bundle'], { port: 4000 })).toMatchObject({ bundle: '', serverUrl: 'http://127.0.0.1:4000' });
    expect(parseDoctorArgs(['--no-server', '--tenant', 'acme'], { port: 3000 })).toMatchObject({ serverUrl: null, tenant: 'acme' });
    expect(() => parseDoctorArgs(['--tenant'], { port: 3000 })).toThrow(/--tenant/);
    expect(() => parseDoctorArgs(['--nope'], { port: 3000 })).toThrow(/Unknown option/);
  });
});
