/**
 * `/api/retention`: the settings payload, policy save / preview / pending cancel,
 * the "clean now" purge (preview, typed confirmation, conflict, status, cancel)
 * and legal holds (place, list, release, operator holds, previews).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockDb, type MockDb } from '../helpers/db.mock';

const h = vi.hoisted(() => ({
  db: null as unknown,
  requestPurge: vi.fn(),
  getPurgeStatus: vi.fn(),
  cancelPurge: vi.fn(),
  getLastSweep: vi.fn(),
  // Plan limits (hosted) off unless a test turns them on with retention caps.
  plansOn: false,
  planRetention: {} as Record<string, number>,
}));

vi.mock('@/lib/limits/mode', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/limits/mode')>()),
  planLimitsActive: () => h.plansOn,
}));
vi.mock('@/lib/limits/tenantLimits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/limits/tenantLimits')>()),
  resolveTenantPlan: async (tenantId: string) => ({ tenantId, mode: 'on', limits: { retention: h.planRetention } }),
}));

vi.mock('@/lib/database', () => ({
  getDatabase: vi.fn(async () => h.db),
  runWithTenantScope: vi.fn(async (_name: string, fn: (db: unknown) => unknown) => fn(h.db)),
}));
vi.mock('@/lib/core/lifecycle', () => ({ isShuttingDown: vi.fn().mockReturnValue(false) }));
vi.mock('@/lib/retention/scheduler', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/retention/scheduler')>();
  return {
    ...actual,
    requestPurge: h.requestPurge,
    getPurgeStatus: h.getPurgeStatus,
    cancelPurge: h.cancelPurge,
    getLastSweep: h.getLastSweep,
  };
});

import { reloadConfig } from '@/lib/core/config';
import { RetentionPurgeConflictError } from '@/lib/retention/scheduler';
import { retentionApiPlugin } from '@/server/api/plugins/retention';
import { createFastifyApiTestApp } from '../helpers/fastify-api';

const TENANT = 'tenant-1';
const headers = {
  'x-license-type': 'ENTERPRISE',
  'x-tenant-db-name': 'tenant_acme',
  'x-tenant-id': TENANT,
  'x-tenant-slug': 'acme',
  'x-user-email': 'owner@acme.test',
  'x-user-id': 'owner-1',
  'x-user-role': 'owner',
};

describe('/api/retention', () => {
  let app: Awaited<ReturnType<typeof createFastifyApiTestApp>>;
  let db: MockDb;

  beforeEach(async () => {
    vi.clearAllMocks();
    db = createMockDb();
    h.db = db;
    db.findUserById.mockResolvedValue({ _id: 'owner-1', role: 'owner', tenantId: TENANT } as never);
    h.plansOn = false;
    h.planRetention = {};
    h.getPurgeStatus.mockResolvedValue(null);
    h.getLastSweep.mockResolvedValue(null);
    // The production JSON parser: handlers get the raw string.
    app = await createFastifyApiTestApp(retentionApiPlugin, { rawJsonBody: true });
  });
  afterEach(async () => {
    await app.close();
  });

  it('GET /api/retention returns classes with their source, every target and legacy entry, and engine state', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/retention', headers });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.engine).toMatchObject({ dryRun: true, enabled: true });
    expect(body.workspace).toEqual({ slug: 'acme' });
    expect(body.policy.preset).toBe('standard');
    expect(body.classes.find((c: { id: string }) => c.id === 'content')).toMatchObject({ days: 30, source: 'default', editable: true, action: 'redact' });
    expect(body.classes.find((c: { id: string }) => c.id === 'delivery')).toMatchObject({ editable: false, purgeable: false });
    // The audit trail has its own retention; "Clean now" cannot pick it.
    expect(body.classes.find((c: { id: string }) => c.id === 'audit')).toMatchObject({ editable: true, purgeable: false, minDays: 365 });
    expect(body.classes.find((c: { id: string }) => c.id === 'telemetry')).toMatchObject({ purgeable: true });
    expect(body.targets.find((t: { id: string }) => t.id === 'model_usage_logs').phases).toEqual([
      { class: 'telemetry', action: 'delete', days: 90, fixed: false },
      { class: 'content', action: 'redact', days: 30, fixed: false },
    ]);
    expect(body.targets.find((t: { id: string }) => t.id === 'retention_records').phases[0]).toMatchObject({ days: 1095, fixed: true });
    // The session event log shows its floor (it never goes sooner, whatever the content days).
    expect(body.targets.find((t: { id: string }) => t.id === 'agent_session_events').phases).toEqual([
      { class: 'content', action: 'delete', days: 30, fixed: false, minDays: 30 },
    ]);
    for (const legacy of body.legacy) expect(legacy.days, legacy.id).toBeGreaterThan(0);
    expect(body.presets.standard.content).toBe(30);
    // Dry run with nothing enforced: every class only counts.
    expect(body.engine.enforced).toEqual([]);
    expect(body.classes.every((c: { enforced: boolean }) => c.enforced === false)).toBe(true);
  });

  it('GET /api/retention shows which classes this workspace enforces', async () => {
    vi.stubEnv('RETENTION_ENFORCE_CLASSES', 'content');
    vi.stubEnv('RETENTION_ENFORCE_TENANTS', 'acme:telemetry');
    reloadConfig();
    try {
      const body = (await app.inject({ method: 'GET', url: '/api/retention', headers })).json();
      expect(body.engine).toMatchObject({ dryRun: true, enforced: ['content', 'telemetry'] });
      const enforced = body.classes.filter((c: { enforced: boolean }) => c.enforced).map((c: { id: string }) => c.id);
      expect(enforced).toEqual(['content', 'telemetry']);
    } finally {
      vi.unstubAllEnvs();
      reloadConfig();
    }
  });

  it('PUT /api/retention/policy saves a valid policy and rejects an invalid one', async () => {
    const ok = await app.inject({ method: 'PUT', url: '/api/retention/policy', headers, payload: { preset: 'custom', classes: { telemetry: 180 } } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().policy.classes).toEqual({ telemetry: 180 });
    expect(db.iamDocPut).toHaveBeenCalledWith('retention_policies', 'tenant', expect.objectContaining({ updatedBy: 'owner@acme.test' }));

    // On-prem no class maximum applies: content may be kept a year; past the valid range (3650 days) it is refused.
    const onPrem = await app.inject({ method: 'PUT', url: '/api/retention/policy', headers, payload: { preset: 'custom', classes: { content: 365 } } });
    expect(onPrem.statusCode).toBe(200);
    const bad = await app.inject({ method: 'PUT', url: '/api/retention/policy', headers, payload: { classes: { content: 3651 } } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().details[0].field).toBe('classes.content');
    // A hosted deployment keeps the class maximum (content: 90 days).
    h.plansOn = true;
    const hosted = await app.inject({ method: 'PUT', url: '/api/retention/policy', headers, payload: { classes: { content: 365 } } });
    expect(hosted.statusCode).toBe(400);
    expect(hosted.json().details[0]).toMatchObject({ field: 'classes.content', message: 'must be between 1 and 90 days' });
    h.plansOn = false;

    const malformed = await app.inject({ method: 'PUT', url: '/api/retention/policy', headers: { ...headers, 'content-type': 'application/json' }, payload: '{"preset":' });
    expect(malformed.statusCode).toBe(400);
  });

  it('plan caps: GET shows the cap and a lower cap waiting out its grace; saves and previews above the cap are refused', async () => {
    h.plansOn = true;
    h.planRetention = { content: 7, trace: 60 };
    // In force: trace 90 (the old plan), content none yet; the license now carries content 7 and trace 60.
    const docs: Record<string, Record<string, unknown>> = {
      'plan-caps': { caps: { trace: 90 }, pending: { trace: { days: 60, effectiveAt: '2999-01-01T00:00:00.000Z' } } },
      tenant: { preset: 'custom', classes: { content: 30, trace: 120 }, projects: {}, version: 3 },
    };
    db.iamDocGet.mockImplementation(async (_c: string, id: string) => (docs[id] ? { id, data: docs[id], updatedAt: new Date() } : null));

    const res = await app.inject({ method: 'GET', url: '/api/retention', headers });
    expect(res.statusCode).toBe(200);
    const classes = new Map((res.json().classes as Array<{ id: string }>).map((c) => [c.id, c]));
    // Trace is kept 90 (the cap in force) until the grace ends; a save may ask for 60 at most.
    expect(classes.get('trace')).toMatchObject({
      days: 90, source: 'plan-cap', maxDays: 60, capSource: 'plan', planCapPending: { days: 60, effectiveAt: '2999-01-01T00:00:00.000Z' },
    });
    // Content: the plan's new cap is pending too (it had none), so the tenant's 30 stands for now.
    expect(classes.get('content')).toMatchObject({ days: 30, source: 'tenant', maxDays: 7, capSource: 'plan', planCapPending: { days: 7 } });
    expect(classes.get('telemetry')).toMatchObject({ capSource: 'class', maxDays: 400 });
    expect(classes.get('telemetry')).not.toHaveProperty('planCapPending');
    // Per-agent attachment days had no cap: the jobs cap is coming (the grace), nothing is cut yet.
    const sessionFiles = (res.json().legacy as Array<{ id: string }>).find((target) => target.id === 'session_files');
    expect(sessionFiles).toMatchObject({ entityCapped: true, capPending: { days: 365 } });
    expect(sessionFiles).not.toHaveProperty('capDays');
    // A GET never writes.
    expect(db.iamDocPut).not.toHaveBeenCalled();

    const refused = await app.inject({ method: 'PUT', url: '/api/retention/policy', headers, payload: { classes: { content: 14 } } });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().details).toEqual([{ message: 'your plan allows up to 7 days', field: 'classes.content' }]);
    const draft = await app.inject({ method: 'POST', url: '/api/retention/policy/preview', headers, payload: { classes: { trace: 61 } } });
    expect(draft.statusCode).toBe(400);
    expect(draft.json().details[0]).toEqual({ message: 'your plan allows up to 60 days', field: 'classes.trace' });

    const ok = await app.inject({ method: 'PUT', url: '/api/retention/policy', headers, payload: { classes: { content: 7, trace: 60 } } });
    expect(ok.statusCode).toBe(200);
  });

  it('a preset chosen in the editor under a lower cap or a higher floor saves as sent (editor-shaped payload)', async () => {
    h.plansOn = true;
    h.planRetention = { content: 7 };
    vi.stubEnv('RETENTION_AUDIT_MIN_DAYS', '730');
    reloadConfig();
    try {
      const view = (await app.inject({ method: 'GET', url: '/api/retention', headers })).json();
      // The presets come within this tenant's bounds: content cut to the plan's 7 days, audit raised to the floor.
      expect(view.presets.standard).toMatchObject({ content: 7, telemetry: 90, audit: 730 });
      expect(view.presets.minimal).toMatchObject({ content: 7, audit: 730 });

      // What the editor sends after choosing "Standard": every editable class, the preset's numbers over the current ones.
      const editable = view.classes.filter((c: { editable: boolean }) => c.editable);
      const classes = Object.fromEntries(editable.map((c: { id: string; days: number }) => [c.id, view.presets.standard[c.id] ?? c.days]));
      const saved = await app.inject({ method: 'PUT', url: '/api/retention/policy', headers, payload: { preset: 'standard', classes, projects: {} } });
      expect(saved.statusCode).toBe(200);
      // Content 30 → 7 is a shortening: it waits as pending, with the preset's numbers.
      expect(saved.json().policy.pending).toMatchObject({ preset: 'standard', classes: { content: 7, audit: 730 } });

      // A number typed past the cap is still refused.
      const typed = await app.inject({ method: 'PUT', url: '/api/retention/policy', headers, payload: { preset: 'custom', classes: { ...classes, content: 30 } } });
      expect(typed.statusCode).toBe(400);
      expect(typed.json().details).toEqual([{ message: 'your plan allows up to 7 days', field: 'classes.content' }]);
    } finally {
      vi.unstubAllEnvs();
      reloadConfig();
    }
  });

  it('DELETE /api/retention/policy/pending drops a waiting shortening', async () => {
    db.iamDocGet.mockResolvedValue({
      id: 'tenant',
      updatedAt: new Date(),
      data: {
        preset: 'custom', classes: { telemetry: 90 }, projects: {}, version: 1,
        pending: { preset: 'custom', classes: { telemetry: 30 }, projects: {}, effectiveAt: '2999-01-01T00:00:00.000Z', requestedBy: null },
      },
    });
    const res = await app.inject({ method: 'DELETE', url: '/api/retention/policy/pending', headers });
    expect(res.statusCode).toBe(200);
    expect(res.json().policy.pending).toBeNull();
  });

  it('POST /api/retention/policy/preview counts what a draft would touch', async () => {
    db.retentionCount.mockResolvedValue(3);
    db.retentionCountRedactable.mockResolvedValue(2);
    const res = await app.inject({ method: 'POST', url: '/api/retention/policy/preview', headers, payload: { preset: 'minimal' } });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.deleted).toBeGreaterThan(0);
    expect(body.byClass.content.redacted).toBeGreaterThan(0);
    expect(body.targets.length).toBeGreaterThan(10);
  });

  it('POST /api/retention/purge/preview validates the request and counts', async () => {
    db.retentionCount.mockResolvedValue(1);
    const res = await app.inject({ method: 'POST', url: '/api/retention/purge/preview', headers, payload: { mode: 'olderThan', days: 7, classes: ['telemetry'] } });
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json().byClass)).toEqual(['telemetry']);

    const bad = await app.inject({ method: 'POST', url: '/api/retention/purge/preview', headers, payload: { mode: 'olderThan', days: -1 } });
    expect(bad.statusCode).toBe(400);
    const badClass = await app.inject({ method: 'POST', url: '/api/retention/purge/preview', headers, payload: { mode: 'policy', classes: ['delivery'] } });
    expect(badClass.statusCode).toBe(400);
  });

  it('a tenant purge refuses the audit trail and leaves it out when no class is named', async () => {
    for (const url of ['/api/retention/purge/preview', '/api/retention/purge']) {
      const res = await app.inject({ method: 'POST', url, headers, payload: { mode: 'olderThan', days: 400, classes: ['audit', 'telemetry'], confirm: 'acme' } });
      expect(res.statusCode, url).toBe(400);
      expect(res.json().error).toContain('platform operator');
    }
    expect(h.requestPurge).not.toHaveBeenCalled();

    db.retentionCount.mockResolvedValue(2);
    for (const mode of [{ mode: 'policy' }, { mode: 'olderThan', days: 400 }]) {
      const res = await app.inject({ method: 'POST', url: '/api/retention/purge/preview', headers, payload: mode });
      expect(res.statusCode).toBe(200);
      expect(res.json().byClass.audit, JSON.stringify(mode)).toBeUndefined();
      expect(res.json().targets.some((t: { class: string }) => t.class === 'audit')).toBe(false);
    }
  });

  it('POST /api/retention/purge needs the workspace slug typed, starts with 202 and refuses a second one', async () => {
    const unconfirmed = await app.inject({ method: 'POST', url: '/api/retention/purge', headers, payload: { mode: 'policy' } });
    expect(unconfirmed.statusCode).toBe(400);
    expect(unconfirmed.json().code).toBe('confirmation_required');
    expect(h.requestPurge).not.toHaveBeenCalled();

    h.requestPurge.mockResolvedValueOnce({ id: 'p1', state: 'queued' });
    const started = await app.inject({ method: 'POST', url: '/api/retention/purge', headers, payload: { mode: 'olderThan', days: 30, confirm: 'acme' } });
    expect(started.statusCode).toBe(202);
    expect(h.requestPurge).toHaveBeenCalledWith(
      { tenantDbName: 'tenant_acme', tenantId: TENANT, tenantSlug: 'acme' },
      { mode: { kind: 'olderThan', days: 30 }, origin: 'tenant' },
      'owner@acme.test',
      expect.any(Number),
    );

    h.requestPurge.mockRejectedValueOnce(new RetentionPurgeConflictError());
    const again = await app.inject({ method: 'POST', url: '/api/retention/purge', headers, payload: { mode: 'policy', confirm: 'acme' } });
    expect(again.statusCode).toBe(409);
  });

  it('GET and DELETE /api/retention/purge report and cancel the running purge', async () => {
    h.getPurgeStatus.mockResolvedValue({ id: 'p1', state: 'running', deleted: 10 });
    const status = await app.inject({ method: 'GET', url: '/api/retention/purge', headers });
    expect(status.statusCode).toBe(200);
    expect(status.json().purge).toMatchObject({ id: 'p1', state: 'running' });

    h.cancelPurge.mockResolvedValue({ id: 'p1', state: 'running' });
    const cancel = await app.inject({ method: 'DELETE', url: '/api/retention/purge', headers });
    expect(cancel.statusCode).toBe(200);
    expect(h.cancelPurge).toHaveBeenCalledWith('tenant_acme');
  });

  describe('legal holds', () => {
    let docs: Map<string, Record<string, unknown>>;

    beforeEach(() => {
      docs = new Map();
      db.iamDocPut.mockImplementation(async (_c: string, id: string, data: Record<string, unknown>) => {
        docs.set(id, JSON.parse(JSON.stringify(data)));
        return { id, data, updatedAt: new Date() };
      });
      db.iamDocGet.mockImplementation(async (_c: string, id: string) => (docs.has(id) ? { id, data: docs.get(id)!, updatedAt: new Date() } : null));
      db.iamDocCreate.mockImplementation(async (_c: string, id: string, data: Record<string, unknown>) => {
        if (docs.has(id)) return null;
        docs.set(id, JSON.parse(JSON.stringify(data)));
        return { id, data, updatedAt: new Date() };
      });
      db.iamDocList.mockImplementation(async (_c: string, opts: { idPrefix?: string } = {}) =>
        [...docs.entries()].filter(([id]) => !opts.idPrefix || id.startsWith(opts.idPrefix)).map(([id, data]) => ({ id, data, updatedAt: new Date() })));
      db.iamDocDelete.mockImplementation(async (_c: string, id: string) => docs.delete(id));
      db.findProjectById.mockImplementation(async (id: string) => (id === 'p1' ? { _id: 'p1', tenantId: TENANT } as never : null));
    });

    it('POST, GET and DELETE /api/retention/holds place, list and release a hold', async () => {
      const placed = await app.inject({
        method: 'POST', url: '/api/retention/holds', headers,
        payload: { name: 'Case 42', ref: 'CASE-42', scope: { kind: 'project', projectId: 'p1' }, classes: ['content'] },
      });
      expect(placed.statusCode).toBe(201);
      const hold = placed.json().hold;
      expect(hold).toMatchObject({ name: 'Case 42', origin: 'tenant', placedBy: 'owner@acme.test', releasedAt: null, classes: ['content'] });
      expect(db.createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ service: 'retention', event: 'retention.hold.placed', resourceId: hold.id }));

      const list = await app.inject({ method: 'GET', url: '/api/retention/holds', headers });
      expect(list.statusCode).toBe(200);
      expect(list.json().holds).toEqual([hold]);

      const released = await app.inject({ method: 'DELETE', url: `/api/retention/holds/${hold.id}`, headers });
      expect(released.statusCode).toBe(200);
      expect(released.json().hold).toMatchObject({ id: hold.id, releasedBy: 'owner@acme.test' });
      const again = await app.inject({ method: 'DELETE', url: `/api/retention/holds/${hold.id}`, headers });
      expect(again.statusCode).toBe(409);
      const missing = await app.inject({ method: 'DELETE', url: '/api/retention/holds/nope', headers });
      expect(missing.statusCode).toBe(404);
    });

    it('POST /api/retention/holds rejects an invalid hold or a project of another workspace', async () => {
      const bad = await app.inject({ method: 'POST', url: '/api/retention/holds', headers, payload: { scope: { kind: 'tenant' } } });
      expect(bad.statusCode).toBe(400);
      const foreign = await app.inject({ method: 'POST', url: '/api/retention/holds', headers, payload: { name: 'x', scope: { kind: 'project', projectId: 'p9' } } });
      expect(foreign.statusCode).toBe(400);
      expect(docs.size).toBe(0);
    });

    it('DELETE /api/retention/holds/:id refuses to release a hold the platform operator placed', async () => {
      docs.set('hold:op1', {
        name: 'Regulator', scope: { kind: 'tenant' }, classes: 'all', reason: null, ref: null, origin: 'operator',
        placedBy: 'ops', placedAt: new Date().toISOString(), releasedBy: null, releasedAt: null,
      });
      const res = await app.inject({ method: 'DELETE', url: '/api/retention/holds/op1', headers });
      expect(res.statusCode).toBe(403);
      expect(docs.get('hold:op1')?.releasedAt).toBeNull();
    });

    it('the previews leave held data out and name the holds', async () => {
      db.retentionCount.mockResolvedValue(1);
      docs.set('hold:h1', {
        name: 'All telemetry', scope: { kind: 'tenant' }, classes: ['telemetry'], reason: null, ref: null, origin: 'tenant',
        placedBy: null, placedAt: new Date().toISOString(), releasedBy: null, releasedAt: null,
      });
      const res = await app.inject({ method: 'POST', url: '/api/retention/purge/preview', headers, payload: { mode: 'olderThan', days: 7, classes: ['telemetry'] } });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ deleted: 0, byClass: {}, holds: [{ id: 'h1', name: 'All telemetry', classes: ['telemetry'] }] });
      expect(db.retentionCount).not.toHaveBeenCalled();
    });
  });

  it('GET /api/retention/runs lists the destruction records', async () => {
    db.listAuditLogs.mockResolvedValue([{ _id: 'a1', service: 'retention', event: 'retention.sweep' } as never]);
    const res = await app.inject({ method: 'GET', url: '/api/retention/runs?limit=10', headers });
    expect(res.statusCode).toBe(200);
    expect(res.json().runs).toEqual([expect.objectContaining({ id: 'a1', event: 'retention.sweep' })]);
    expect(db.listAuditLogs).toHaveBeenCalledWith(expect.objectContaining({ service: 'retention', limit: 10 }));
  });
});
