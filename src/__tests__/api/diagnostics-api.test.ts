/**
 * Settings › Diagnostics API (src/server/api/plugins/diagnostics.ts): who may read it, and where.
 *
 * - The `diagnostics` permission service is an admin service: owner and admin read it, a member does not (403) unless
 *   granted read on it.
 * - Self-hosted: report, bundle and module matrix answer; downloading the bundle is audited and the file is the
 *   shared bundle serialization.
 * - Hosted: the installation is the operator's. A workspace admin gets 404 for the report and the bundle, and its own
 *   module matrix only.
 *
 * The policy engine is the real one, on a real SQLite tenant; the report builder is stubbed (its content is covered
 * by diagnostics-report-bundle.test.ts).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  deployment: { mode: 'onprem' as 'onprem' | 'saas', isOnPrem: true },
  recordAuditLog: vi.fn(async () => undefined),
  buildDiagnosticsReport: vi.fn(),
  buildModuleMatrix: vi.fn(),
  runWorkspaceChecks: vi.fn(),
  runInstallationChecks: vi.fn(),
}));

vi.mock('@/lib/diagnostics/liveChecks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/diagnostics/liveChecks')>();
  return { ...actual, runWorkspaceChecks: hoisted.runWorkspaceChecks, runInstallationChecks: hoisted.runInstallationChecks };
});

vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  return {
    ...actual,
    getDatabase: hoisted.getDatabase,
    runWithTenantScope: async (tenantDbName: string, fn: (db: unknown) => unknown) => {
      const db = await hoisted.getDatabase() as { runWithTenant: (name: string, run: () => unknown) => unknown };
      return db.runWithTenant(tenantDbName, () => fn(db));
    },
  };
});

vi.mock('@/lib/core/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/core/config')>();
  return { ...actual, getConfig: () => ({ ...actual.getConfig(), deployment: hoisted.deployment }) };
});

vi.mock('@/lib/services/audit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/audit')>();
  return { ...actual, recordAuditLog: hoisted.recordAuditLog };
});

vi.mock('@/lib/diagnostics/report', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/diagnostics/report')>();
  return { ...actual, buildDiagnosticsReport: hoisted.buildDiagnosticsReport };
});

vi.mock('@/lib/diagnostics/moduleMatrix', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/diagnostics/moduleMatrix')>();
  return { ...actual, buildModuleMatrix: hoisted.buildModuleMatrix };
});

vi.mock('@/server/bootstrap', () => ({ isApplicationReady: () => true }));

import { configureIamEngine, resetIamEngineForTests } from '@/lib/iam/engine';
import { resetPrincipalCacheForTests } from '@/lib/iam/principalCache';
import { bundleFileName, serializeBundle } from '@/lib/diagnostics/bundle';
import { resetLiveCheckRunsForTests } from '@/lib/diagnostics/liveChecks';
import { diagnosticsApiPlugin } from '@/server/api/plugins/diagnostics';
import { createFastifyApiTestApp, parseJsonBody } from '../helpers/fastify-api';
import { createIamTestDb, type IamTestDb } from '../helpers/iamTestDb';

const REPORT = {
  schema: 'cognipeer.diagnostics/v1',
  generatedAt: '2026-11-18T08:30:00.000Z',
  origin: 'console',
  scope: 'installation',
  summary: { deployment: { mode: 'onprem' }, product: { version: '1.38.7', buildId: 'b1', edition: 'enterprise', nodeEnv: 'production' }, license: null, tenant: null },
  modules: null,
  recentErrors: null,
  problems: [],
};

const MATRIX = {
  tenant: { id: 'tenant', slug: 'acme' },
  license: null,
  rows: [{ service: 'rag', label: 'RAG', kind: 'package', licensed: true, envOn: true, offered: true, enabled: true, reason: 'on' }],
  counts: { enabled: 1, disabled: 0 },
};

const CHECK = { kind: 'provider', label: 'OpenAI', detail: 'model · openai', status: 'ok', latencyMs: 12, message: 'ok' };

describe('diagnostics API: permission and deployment gates', () => {
  let app: Awaited<ReturnType<typeof createFastifyApiTestApp>>;
  let env: IamTestDb;
  const headersFor: Record<'owner' | 'admin' | 'member' | 'granted', Record<string, string>> = {} as never;

  beforeAll(async () => {
    env = await createIamTestDb('tenant_diagnostics');
    hoisted.getDatabase.mockImplementation(async () => env.db);
    const make = async (key: keyof typeof headersFor, role: string, servicePermissions: Record<string, string> = {}) => {
      const user = await env.db.createUser({
        tenantId: env.tenantId, email: `${key}@acme.com`, name: key, password: '$2b$10$x', role: role as never,
        licenseId: 'FREE', features: [], servicePermissions: servicePermissions as never,
      });
      headersFor[key] = {
        'x-license-type': 'FREE',
        'x-tenant-db-name': env.tenantDbName,
        'x-tenant-id': env.tenantId,
        'x-tenant-slug': 'acme',
        'x-user-id': String(user._id),
        'x-user-role': role,
        'x-user-email': `${key}@acme.com`,
      };
    };
    await make('owner', 'owner');
    await make('admin', 'admin');
    await make('member', 'user');
    await make('granted', 'user', { diagnostics: 'read' });
    resetPrincipalCacheForTests();
    resetIamEngineForTests();
    configureIamEngine({ validateRequests: false });
    app = await createFastifyApiTestApp(diagnosticsApiPlugin);
    await app.ready();
    await new Promise((resolve) => setTimeout(resolve, 15));
  });

  afterAll(async () => {
    await app.close();
    resetIamEngineForTests();
    resetPrincipalCacheForTests();
    await env.cleanup();
  });

  beforeEach(() => {
    hoisted.deployment = { mode: 'onprem', isOnPrem: true };
    hoisted.recordAuditLog.mockClear();
    hoisted.buildDiagnosticsReport.mockReset().mockResolvedValue(REPORT);
    hoisted.buildModuleMatrix.mockReset().mockResolvedValue(MATRIX);
    hoisted.runWorkspaceChecks.mockReset().mockResolvedValue([CHECK]);
    hoisted.runInstallationChecks.mockReset().mockResolvedValue([{ ...CHECK, kind: 'smtp', label: 'SMTP' }]);
    resetLiveCheckRunsForTests();
  });

  it('a member without the permission gets 403 on every endpoint, and nothing is built', async () => {
    for (const url of ['/api/diagnostics/report', '/api/diagnostics/bundle', '/api/diagnostics/modules']) {
      const res = await app.inject({ method: 'GET', url, headers: headersFor.member });
      expect(res.statusCode, url).toBe(403);
    }
    expect(hoisted.buildDiagnosticsReport).not.toHaveBeenCalled();
    expect(hoisted.buildModuleMatrix).not.toHaveBeenCalled();
  });

  it('without a session: 401', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/diagnostics/report' });
    expect([401, 403]).toContain(res.statusCode);
    expect(hoisted.buildDiagnosticsReport).not.toHaveBeenCalled();
  });

  it('self-hosted: owner and admin read the installation report', async () => {
    for (const who of ['owner', 'admin'] as const) {
      const res = await app.inject({ method: 'GET', url: '/api/diagnostics/report', headers: headersFor[who] });
      expect(res.statusCode, who).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(parseJsonBody<typeof REPORT>(res.body).schema).toBe('cognipeer.diagnostics/v1');
    }
    expect(hoisted.buildDiagnosticsReport).toHaveBeenCalledWith(expect.objectContaining({
      origin: 'console', tenantId: env.tenantId, includeSystem: true,
    }));
  });

  it('a member granted read on diagnostics reads it too', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/diagnostics/report', headers: headersFor.granted });
    expect(res.statusCode).toBe(200);
  });

  it('self-hosted: the bundle is the shared serialization, as an attachment, and its download is audited', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/diagnostics/bundle', headers: headersFor.admin });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe(serializeBundle(REPORT));
    expect(res.headers['content-disposition']).toBe(`attachment; filename="${bundleFileName(REPORT)}"`);
    expect(hoisted.recordAuditLog).toHaveBeenCalledTimes(1);
    expect(hoisted.recordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: env.tenantId }),
      expect.objectContaining({ service: 'diagnostics', event: 'diagnostics.bundle.download', outcome: 'success' }),
    );
  });

  it('hosted: a workspace admin gets 404 for the installation report and bundle, and its own module matrix', async () => {
    hoisted.deployment = { mode: 'saas', isOnPrem: false };
    for (const url of ['/api/diagnostics/report', '/api/diagnostics/bundle']) {
      const res = await app.inject({ method: 'GET', url, headers: headersFor.owner });
      expect(res.statusCode, url).toBe(404);
    }
    expect(hoisted.buildDiagnosticsReport).not.toHaveBeenCalled();
    expect(hoisted.recordAuditLog).not.toHaveBeenCalled();

    const res = await app.inject({ method: 'GET', url: '/api/diagnostics/modules', headers: headersFor.owner });
    expect(res.statusCode).toBe(200);
    expect(parseJsonBody<{ deployment: { mode: string }; rows: unknown[] }>(res.body)).toMatchObject({ deployment: { mode: 'saas' }, rows: MATRIX.rows });
    expect(hoisted.buildModuleMatrix).toHaveBeenCalledWith(env.tenantId);
  });
});

describe('diagnostics API: live checks', () => {
  let app: Awaited<ReturnType<typeof createFastifyApiTestApp>>;
  let env: IamTestDb;
  const headersFor: Record<'owner' | 'admin' | 'member' | 'granted', Record<string, string>> = {} as never;

  const run = (who: keyof typeof headersFor, payload: unknown) =>
    app.inject({ method: 'POST', url: '/api/diagnostics/checks', headers: headersFor[who], payload: payload as object });

  beforeAll(async () => {
    env = await createIamTestDb('tenant_diagnostics_checks');
    hoisted.getDatabase.mockImplementation(async () => env.db);
    for (const [key, role, servicePermissions] of [
      ['owner', 'owner', {}], ['admin', 'admin', {}], ['member', 'user', {}], ['granted', 'user', { diagnostics: 'read' }],
    ] as const) {
      const user = await env.db.createUser({
        tenantId: env.tenantId, email: `${key}@checks.example`, name: key, password: '$2b$10$x', role: role as never,
        licenseId: 'FREE', features: [], servicePermissions: servicePermissions as never,
      });
      headersFor[key] = {
        'x-license-type': 'FREE',
        'x-tenant-db-name': env.tenantDbName,
        'x-tenant-id': env.tenantId,
        'x-tenant-slug': 'checks',
        'x-user-id': String(user._id),
        'x-user-role': role,
        'x-user-email': `${key}@checks.example`,
      };
    }
    resetPrincipalCacheForTests();
    resetIamEngineForTests();
    configureIamEngine({ validateRequests: false });
    // The production JSON parser leaves the body a string (registerBodyParsers). With Fastify's own parser a route
    // that read request.body.scope directly passed here, while the product answered 400 to every run.
    app = await createFastifyApiTestApp(diagnosticsApiPlugin, { rawJsonBody: true });
    await app.ready();
    await new Promise((resolve) => setTimeout(resolve, 15));
  });

  afterAll(async () => {
    await app.close();
    resetIamEngineForTests();
    resetPrincipalCacheForTests();
    await env.cleanup();
  });

  beforeEach(() => {
    hoisted.getDatabase.mockImplementation(async () => env.db);
    hoisted.deployment = { mode: 'onprem', isOnPrem: true };
    hoisted.recordAuditLog.mockClear();
    hoisted.runWorkspaceChecks.mockReset().mockResolvedValue([CHECK]);
    hoisted.runInstallationChecks.mockReset().mockResolvedValue([{ ...CHECK, kind: 'smtp', label: 'SMTP' }]);
    resetLiveCheckRunsForTests();
  });

  it('running checks needs admin: a member and a read-only grant get 403, and nothing runs', async () => {
    for (const who of ['member', 'granted'] as const) {
      const res = await run(who, { scope: 'workspace' });
      expect(res.statusCode, who).toBe(403);
    }
    expect(hoisted.runWorkspaceChecks).not.toHaveBeenCalled();
    expect(hoisted.recordAuditLog).not.toHaveBeenCalled();
  });

  it('checks only the signed-in workspace, whatever the body says, and audits the run (counts only)', async () => {
    const res = await run('admin', { scope: 'workspace', tenantId: 'other-tenant', tenantDbName: 'tenant_other' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(parseJsonBody<{ scope: string; counts: Record<string, number>; results: unknown[] }>(res.body)).toMatchObject({
      scope: 'workspace', counts: { ok: 1, failed: 0, skipped: 0 }, results: [CHECK],
    });
    expect(hoisted.runWorkspaceChecks).toHaveBeenCalledTimes(1);
    expect(hoisted.runWorkspaceChecks).toHaveBeenCalledWith({
      tenantDbName: env.tenantDbName, tenantId: env.tenantId, userId: headersFor.admin['x-user-id'],
    });
    expect(hoisted.runInstallationChecks).not.toHaveBeenCalled();
    expect(hoisted.recordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: env.tenantId, tenantDbName: env.tenantDbName }),
      expect.objectContaining({
        service: 'diagnostics', action: 'admin', event: 'diagnostics.checks.run', outcome: 'success',
        metadata: expect.objectContaining({ scope: 'workspace', ok: 1, failed: 0, skipped: 0 }),
      }),
    );
    const audited = JSON.stringify((hoisted.recordAuditLog.mock.calls as unknown[][])[0]?.[1]);
    expect(audited).not.toContain('OpenAI');
  });

  it('a scope runs once per window per workspace: the second run is 429 with Retry-After', async () => {
    expect((await run('owner', { scope: 'workspace' })).statusCode).toBe(200);
    const again = await run('admin', { scope: 'workspace' });
    expect(again.statusCode).toBe(429);
    expect(Number(again.headers['retry-after'])).toBeGreaterThan(0);
    expect(parseJsonBody<{ retryAfterSeconds: number }>(again.body).retryAfterSeconds).toBeGreaterThan(0);
    expect(hoisted.runWorkspaceChecks).toHaveBeenCalledTimes(1);
    // The other scope has its own window.
    expect((await run('owner', { scope: 'installation' })).statusCode).toBe(200);
    expect(hoisted.runInstallationChecks).toHaveBeenCalledTimes(1);
  });

  it('an unknown scope is 400', async () => {
    for (const payload of [{}, { scope: 'platform' }, { scope: ['workspace'] }]) {
      expect((await run('owner', payload)).statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect(hoisted.runWorkspaceChecks).not.toHaveBeenCalled();
  });

  it('a body that is not a JSON object is 400 as well, and nothing runs', async () => {
    for (const payload of ['{"scope":', 'null', '"workspace"', '']) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/diagnostics/checks',
        headers: { ...headersFor.owner, 'content-type': 'application/json' },
        payload,
      });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect(hoisted.runWorkspaceChecks).not.toHaveBeenCalled();
    expect(hoisted.runInstallationChecks).not.toHaveBeenCalled();
  });

  it('hosted: installation checks are 404 for a workspace; its own workspace checks run', async () => {
    hoisted.deployment = { mode: 'saas', isOnPrem: false };
    const installation = await run('owner', { scope: 'installation' });
    expect(installation.statusCode).toBe(404);
    expect(hoisted.runInstallationChecks).not.toHaveBeenCalled();
    const workspace = await run('owner', { scope: 'workspace' });
    expect(workspace.statusCode).toBe(200);
    expect(hoisted.runWorkspaceChecks).toHaveBeenCalledWith(expect.objectContaining({ tenantId: env.tenantId }));
  });
});
