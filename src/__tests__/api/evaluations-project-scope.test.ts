/**
 * Id-addressed Evaluation routes look the record up within the caller's
 * project: a target, suite or run of another project answers exactly like a
 * missing one, and a record without a projectId stays visible. PATCH and
 * DELETE check before they change anything. The service layer is mocked.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getTarget: vi.fn(),
  updateTarget: vi.fn(),
  deleteTarget: vi.fn(),
  getSuite: vi.fn(),
  updateSuite: vi.fn(),
  deleteSuite: vi.fn(),
  getRun: vi.fn(),
  requireProjectContextForRequest: vi.fn(),
}));

vi.mock('@/server/api/fastify-utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/api/fastify-utils')>();
  return {
    ...actual,
    requireProjectContextForRequest: h.requireProjectContextForRequest,
    withClientApiRequestContext: (handler: (...args: unknown[]) => unknown) =>
      (request: unknown, reply: unknown) => handler(request, reply),
    getApiTokenContextForRequest: async () => ({
      tenantDbName: 'tenant_acme',
      tenantId: 'tenant-1',
      projectId: 'proj-1',
      tokenRecord: { userId: 'user-1' },
    }),
  };
});
vi.mock('@/lib/database', () => ({
  getDatabase: vi.fn(),
  runWithTenantScope: vi.fn(async (_name: string, fn: (db: unknown) => unknown) => fn({})),
}));
vi.mock('@/lib/core/lifecycle', () => ({ isShuttingDown: vi.fn().mockReturnValue(false) }));
vi.mock('@/lib/services/evaluation/service', () => ({
  getTarget: h.getTarget,
  updateTarget: h.updateTarget,
  deleteTarget: h.deleteTarget,
  getSuite: h.getSuite,
  updateSuite: h.updateSuite,
  deleteSuite: h.deleteSuite,
  getRun: h.getRun,
  listRuns: vi.fn(),
  listSuites: vi.fn(),
  runSuite: vi.fn(),
}));
vi.mock('@/lib/services/evaluation/evaluationRunJob', () => ({ enqueueSuiteRun: vi.fn() }));
// Items marked `kbRestricted` are withheld from the viewer; the rest pass through unchanged.
vi.mock('@/server/api/restrictedKnowledgeRequest', () => ({
  withoutRestrictedRunItems: async (
    _request: unknown,
    _viewer: unknown,
    run: { items?: Array<{ kbRestricted?: unknown }> },
  ) => ({ ...run, items: (run.items ?? []).filter((item) => !item.kbRestricted) }),
}));

import { evaluationsApiPlugin } from '@/server/api/plugins/evaluations';
import { clientEvaluationsApiPlugin } from '@/server/api/plugins/client-evaluations';
import { createFastifyApiTestApp } from '../helpers/fastify-api';

const headers = {
  'x-license-type': 'ENTERPRISE',
  'x-tenant-db-name': 'tenant_acme',
  'x-tenant-id': 'tenant-1',
  'x-user-id': 'user-1',
  'content-type': 'application/json',
};
const SESSION = { tenantDbName: 'tenant_acme', tenantId: 'tenant-1', userId: 'user-1' };

describe('evaluation routes look records up within the caller project', () => {
  let app: Awaited<ReturnType<typeof createFastifyApiTestApp>>;
  let clientApp: Awaited<ReturnType<typeof createFastifyApiTestApp>>;

  beforeEach(async () => {
    vi.clearAllMocks();
    h.requireProjectContextForRequest.mockResolvedValue({ projectId: 'proj-1', session: SESSION });
    h.updateTarget.mockImplementation(async (_db, id) => ({ id, name: 'updated' }));
    h.updateSuite.mockImplementation(async (_db, id) => ({ id, name: 'updated' }));
    h.deleteTarget.mockResolvedValue(true);
    h.deleteSuite.mockResolvedValue(true);
    app = await createFastifyApiTestApp(evaluationsApiPlugin, { rawJsonBody: true });
    clientApp = await createFastifyApiTestApp(clientEvaluationsApiPlugin, { rawJsonBody: true });
  });

  const call = (method: 'GET' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
    app.inject({ method, url, headers, ...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}) });

  const kinds = [
    { name: 'target', path: '/api/evaluation/targets/rec-1', get: h.getTarget, update: h.updateTarget, remove: h.deleteTarget, label: 'Target not found', patch: { name: 'New name' } },
    { name: 'suite', path: '/api/evaluation/suites/rec-1', get: h.getSuite, update: h.updateSuite, remove: h.deleteSuite, label: 'Suite not found', patch: { name: 'New name' } },
  ] as const;

  for (const kind of kinds) {
    describe(kind.name, () => {
      it('GET returns a record of the same project', async () => {
        kind.get.mockResolvedValue({ id: 'rec-1', kind: 'model', projectId: 'proj-1' });
        const res = await call('GET', kind.path);
        expect(res.statusCode).toBe(200);
      });

      it('GET returns a record without a projectId', async () => {
        kind.get.mockResolvedValue({ id: 'rec-1', kind: 'model' });
        const res = await call('GET', kind.path);
        expect(res.statusCode).toBe(200);
      });

      it('GET answers a record of another project like a missing one', async () => {
        kind.get.mockResolvedValue({ id: 'rec-1', kind: 'model', projectId: 'proj-2' });
        const other = await call('GET', kind.path);
        kind.get.mockResolvedValue(null);
        const missing = await call('GET', kind.path);
        expect(other.statusCode).toBe(404);
        expect(other.json()).toEqual({ error: kind.label });
        expect(other.body).toBe(missing.body);
      });

      it('PATCH updates a record of the same project', async () => {
        kind.get.mockResolvedValue({ id: 'rec-1', kind: 'model', projectId: 'proj-1' });
        const res = await call('PATCH', kind.path, kind.patch);
        expect(res.statusCode).toBe(200);
        expect(kind.update).toHaveBeenCalledTimes(1);
      });

      it('PATCH answers a record of another project like a missing one, before changing anything', async () => {
        kind.get.mockResolvedValue({ id: 'rec-1', kind: 'model', projectId: 'proj-2' });
        const res = await call('PATCH', kind.path, kind.patch);
        expect(res.statusCode).toBe(404);
        expect(res.json()).toEqual({ error: kind.label });
        expect(kind.update).not.toHaveBeenCalled();
      });

      it('DELETE removes a record of the same project', async () => {
        kind.get.mockResolvedValue({ id: 'rec-1', kind: 'model', projectId: 'proj-1' });
        const res = await call('DELETE', kind.path);
        expect(res.statusCode).toBe(200);
        expect(kind.remove).toHaveBeenCalledTimes(1);
      });

      it('DELETE answers a record of another project like a missing one, before changing anything', async () => {
        kind.get.mockResolvedValue({ id: 'rec-1', kind: 'model', projectId: 'proj-2' });
        const res = await call('DELETE', kind.path);
        expect(res.statusCode).toBe(404);
        expect(res.json()).toEqual({ error: kind.label });
        expect(kind.remove).not.toHaveBeenCalled();
      });
    });
  }

  describe('run', () => {
    it('GET returns a run of the same project', async () => {
      h.getRun.mockResolvedValue({ id: 'run-1', projectId: 'proj-1', items: [] });
      const res = await call('GET', '/api/evaluation/runs/run-1');
      expect(res.statusCode).toBe(200);
    });

    it('GET answers a run of another project like a missing one', async () => {
      h.getRun.mockResolvedValue({ id: 'run-1', projectId: 'proj-2', items: [] });
      const other = await call('GET', '/api/evaluation/runs/run-1');
      h.getRun.mockResolvedValue(null);
      const missing = await call('GET', '/api/evaluation/runs/run-1');
      expect(other.statusCode).toBe(404);
      expect(other.body).toBe(missing.body);
    });

    it('client GET answers a run of another project like a missing one', async () => {
      h.getRun.mockResolvedValue({ id: 'run-1', projectId: 'proj-2', items: [] });
      const res = await clientApp.inject({ method: 'GET', url: '/api/client/v1/evaluation/runs/run-1', headers });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: 'Run not found' });
    });
  });

  describe('compare', () => {
    const item = (itemId: string, passed: boolean, extra: Record<string, unknown> = {}) => ({
      itemId,
      passed,
      score: passed ? 1 : 0,
      scores: [],
      ...extra,
    });
    const run = (id: string, projectId: string | undefined, items: unknown[], extra: Record<string, unknown> = {}) => ({
      id,
      _id: id,
      ...(projectId ? { projectId } : {}),
      status: 'completed',
      datasetKey: 'ds',
      items,
      ...extra,
    });
    const byId = (runs: Record<string, unknown>) => async (_db: string, id: string) => runs[id] ?? null;

    it('compares two runs of the same project', async () => {
      h.getRun.mockImplementation(byId({
        'run-2': run('run-2', 'proj-1', [item('a', false)]),
        'run-1': run('run-1', 'proj-1', [item('a', true)]),
      }));
      const res = await call('GET', '/api/evaluation/runs/run-2/compare?baseline=run-1');
      expect(res.statusCode).toBe(200);
      expect(res.json().comparison.summary.regressed).toBe(1);
    });

    it('answers 404 when the run belongs to another project', async () => {
      h.getRun.mockImplementation(byId({
        'run-2': run('run-2', 'proj-2', [item('a', false)]),
        'run-1': run('run-1', 'proj-1', [item('a', true)]),
      }));
      const res = await call('GET', '/api/evaluation/runs/run-2/compare?baseline=run-1');
      expect(res.statusCode).toBe(404);
    });

    it('answers 404 when the baseline belongs to another project', async () => {
      h.getRun.mockImplementation(byId({
        'run-2': run('run-2', 'proj-1', [item('a', false)]),
        'run-1': run('run-1', 'proj-2', [item('a', true)]),
      }));
      const res = await call('GET', '/api/evaluation/runs/run-2/compare?baseline=run-1');
      expect(res.statusCode).toBe(404);
    });

    it('answers 404, not 409, for an unfinished run of another project', async () => {
      h.getRun.mockImplementation(byId({
        'run-2': run('run-2', 'proj-2', [], { status: 'running', datasetKey: 'other' }),
        'run-1': run('run-1', 'proj-1', [item('a', true)]),
      }));
      const res = await call('GET', '/api/evaluation/runs/run-2/compare?baseline=run-1');
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: 'Run or baseline not found' });
    });

    it('answers 404 when either run is missing', async () => {
      h.getRun.mockImplementation(byId({ 'run-2': run('run-2', 'proj-1', []) }));
      const res = await call('GET', '/api/evaluation/runs/run-2/compare?baseline=run-1');
      expect(res.statusCode).toBe(404);
    });

    it('compares the items as the viewer sees them: withheld items are not in the changes', async () => {
      h.getRun.mockImplementation(byId({
        'run-2': run('run-2', undefined, [item('a', false), item('hidden', false, { kbRestricted: ['kb-1'] })]),
        'run-1': run('run-1', undefined, [item('a', true), item('hidden', true, { kbRestricted: ['kb-1'] })]),
      }));
      const res = await call('GET', '/api/evaluation/runs/run-2/compare?baseline=run-1');
      expect(res.statusCode).toBe(200);
      const ids = (res.json().comparison.changes as Array<{ itemId: string }>).map((c) => c.itemId);
      expect(ids).toEqual(['a']);
    });
  });
});
