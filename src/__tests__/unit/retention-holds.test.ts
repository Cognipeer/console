/**
 * Legal holds: input validation, the store (place / release / list, who may
 * release what), the check for deleters outside the engine, and how a hold
 * changes the engine's plan (dropped items, narrowed scopes, the clamp, the
 * watermark).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockDb, type MockDb } from '../helpers/db.mock';
import type { DatabaseProvider } from '@/lib/database';
import { planWork, runWork, type RetentionWorkItem } from '@/lib/retention/engine';
import {
  MAX_ACTIVE_HOLDS,
  RELEASE_LEASE_MS,
  RetentionHoldError,
  activeHolds,
  holdReleaseAuditId,
  isHeld,
  listHolds,
  parseHoldInput,
  placeHold,
  releaseHold,
  type RetentionHold,
} from '@/lib/retention/holds';
import { emptyPolicy } from '@/lib/retention/policy';

const NOW = new Date('2026-11-15T12:00:00.000Z');
const TENANT = 'tenant-1';

function hold(over: Partial<RetentionHold> = {}): RetentionHold {
  return {
    id: over.id ?? 'h1',
    name: 'Case',
    scope: { kind: 'tenant' },
    classes: 'all',
    reason: null,
    ref: null,
    origin: 'tenant',
    placedBy: 'owner@acme.test',
    placedAt: NOW.toISOString(),
    releasedBy: null,
    releasedAt: null,
    ...over,
  };
}

const plan = (holds: RetentionHold[], extra: Partial<Parameters<typeof planWork>[1]> = {}, policy = emptyPolicy()) =>
  planWork(policy, { mode: { kind: 'policy' }, now: NOW, holds, ...extra });
const byKey = (items: RetentionWorkItem[]) => new Map(items.map((item) => [item.key, item]));

/** The IAM doc store of the mock DB, backed by a map. */
function withDocStore(db: MockDb): Map<string, Record<string, unknown>> {
  const docs = new Map<string, Record<string, unknown>>();
  db.iamDocPut.mockImplementation(async (_c: string, id: string, data: Record<string, unknown>) => {
    docs.set(id, JSON.parse(JSON.stringify(data)));
    return { id, data, updatedAt: NOW };
  });
  // Insert-if-absent in one step, as the providers do it atomically.
  db.iamDocCreate.mockImplementation(async (_c: string, id: string, data: Record<string, unknown>) => {
    if (docs.has(id)) return null;
    docs.set(id, JSON.parse(JSON.stringify(data)));
    return { id, data, updatedAt: NOW };
  });
  db.iamDocGet.mockImplementation(async (_c: string, id: string) => (docs.has(id) ? { id, data: docs.get(id)!, updatedAt: NOW } : null));
  db.iamDocList.mockImplementation(async (_c: string, opts: { idPrefix?: string } = {}) =>
    [...docs.entries()].filter(([id]) => !opts.idPrefix || id.startsWith(opts.idPrefix)).map(([id, data]) => ({ id, data, updatedAt: NOW })));
  db.iamDocDelete.mockImplementation(async (_c: string, id: string) => docs.delete(id));
  return docs;
}

/** The audit log of the mock DB: the rows stored, counted as the providers count them (requestId, service, from). */
function withAuditStore(db: MockDb): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  db.createAuditLog.mockImplementation(async (log: Record<string, unknown>) => {
    const row = { ...log, _id: `audit-${rows.length}`, createdAt: new Date() };
    rows.push(row);
    return row as never;
  });
  db.countAuditLogs.mockImplementation(async (f: { requestId?: string; service?: string; from?: Date } = {}) => rows.filter((row) =>
    (!f.requestId || row.requestId === f.requestId)
    && (!f.service || row.service === f.service)
    && (!f.from || (row.createdAt as Date) >= f.from)).length);
  return rows;
}

describe('parseHoldInput', () => {
  it('accepts a project hold on some classes and keeps them in class order without duplicates', () => {
    expect(parseHoldInput({ name: ' Case 42 ', scope: { kind: 'project', projectId: 'p-1' }, classes: ['trace', 'content', 'trace'], ref: 'CASE-42' }))
      .toEqual({ name: 'Case 42', scope: { kind: 'project', projectId: 'p-1' }, classes: ['content', 'trace'], reason: null, ref: 'CASE-42' });
  });

  it('defaults to all classes', () => {
    expect(parseHoldInput({ name: 'x', scope: { kind: 'tenant' } }).classes).toBe('all');
  });

  it.each([
    [{ scope: { kind: 'tenant' } }, 'name is required'],
    [{ name: 'x', scope: { kind: 'user' } }, 'scope.kind'],
    [{ name: 'x', scope: { kind: 'project', projectId: 'bad id' } }, 'scope.projectId'],
    [{ name: 'x', scope: { kind: 'tenant' }, classes: [] }, 'classes'],
    [{ name: 'x', scope: { kind: 'tenant' }, classes: ['nope'] }, 'classes'],
    [{ name: 'x'.repeat(121), scope: { kind: 'tenant' } }, 'name must be'],
    [{ name: 'x', scope: { kind: 'tenant' }, reason: 5 }, 'reason must be'],
  ])('rejects %j', (body, message) => {
    expect(() => parseHoldInput(body)).toThrow(message);
  });
});

describe('isHeld (deleters outside the engine)', () => {
  const holds = [hold({ id: 'p', scope: { kind: 'project', projectId: 'p1' }, classes: ['content'] })];

  it('holds the project rows of a project-scoped collection, not other projects or rows without a project', () => {
    expect(isHeld(holds, 'content', { projectId: 'p1', projectScoped: true })).toBe(true);
    expect(isHeld(holds, 'content', { projectId: 'p2', projectScoped: true })).toBe(false);
    expect(isHeld(holds, 'content', { projectId: null, projectScoped: true })).toBe(false);
  });

  it('holds every row of a collection without projects', () => {
    expect(isHeld(holds, 'content', { projectScoped: false })).toBe(true);
  });

  it('checks every class a delete destroys, and ignores released holds', () => {
    expect(isHeld(holds, 'telemetry', { projectId: 'p1', projectScoped: true })).toBe(false);
    expect(isHeld(holds, ['telemetry', 'content'], { projectId: 'p1', projectScoped: true })).toBe(true);
    expect(isHeld([hold({ releasedAt: NOW.toISOString() })], 'trace', { projectScoped: false })).toBe(false);
  });
});

describe('holds in the plan', () => {
  it('a tenant hold on every class leaves nothing to do', () => {
    expect(plan([hold()])).toEqual([]);
  });

  it('a released hold changes nothing', () => {
    expect(plan([hold({ releasedAt: NOW.toISOString() })])).toEqual(plan([]));
  });

  it('a tenant hold on telemetry keeps the rows but lets their content go, past the delete cut-off too', () => {
    const items = byKey(plan([hold({ classes: ['telemetry'] })]));
    expect(items.has('tool_request_logs:0:all')).toBe(false);
    const redact = items.get('tool_request_logs:1:all')!;
    expect(redact).toMatchObject({ action: 'redact', class: 'content' });
    // No delete acts on these rows: the redaction is not clamped to its cut-off.
    expect(redact.filter.after).toBeUndefined();
    expect(byKey(plan([])).get('tool_request_logs:1:all')!.filter.after).toBeInstanceOf(Date);
  });

  it('a tenant hold on content also keeps the rows that carry content', () => {
    const items = byKey(plan([hold({ classes: ['content'] })]));
    expect(items.has('tool_request_logs:0:all')).toBe(false);
    expect(items.has('tool_request_logs:1:all')).toBe(false);
    // Telemetry without content still goes.
    expect(items.get('vector_query_logs:0:all')).toMatchObject({ action: 'delete', class: 'telemetry' });
  });

  it('a project hold takes the project out of project-scoped items and waits on collections without projects', () => {
    const items = plan([hold({ id: 'h-p1', scope: { kind: 'project', projectId: 'p1' } })]);
    const tool = byKey(items).get('tool_request_logs:0:all')!;
    expect(tool.filter).toMatchObject({ projectField: 'projectId', projectNotIn: ['p1'] });
    expect(tool.holdIds).toEqual(['h-p1']);
    // The audit log has projects: narrowed. Batch items and the destruction records have none: held as a whole.
    expect(byKey(items).get('audit_logs:0:all')!.filter.projectNotIn).toEqual(['p1']);
    expect(items.some((item) => item.targetId === 'batch_job_items')).toBe(false);
    expect(items.some((item) => item.targetId === 'retention_records')).toBe(false);
  });

  it('a project hold on every class narrows the delete and the redaction alike: the clamp stays', () => {
    const redact = byKey(plan([hold({ scope: { kind: 'project', projectId: 'p1' } })])).get('tool_request_logs:1:all')!;
    expect(redact.filter.projectNotIn).toEqual(['p1']);
    expect(redact.filter.after).toBeInstanceOf(Date);
    // The redaction's watermark (named after its definition: redactionWatermarkKey) is kept under a hold.
    expect(redact.watermarkKey).toMatch(/^tool_request_logs:1:all:[0-9a-f]{12}$/);
    expect(redact.holdIds).toEqual(['h1']);
  });

  it('a project hold on telemetry narrows only the delete: the redaction is not clamped', () => {
    const items = byKey(plan([hold({ scope: { kind: 'project', projectId: 'p1' }, classes: ['telemetry'] })]));
    expect(items.get('tool_request_logs:0:all')!.filter.projectNotIn).toEqual(['p1']);
    const redact = items.get('tool_request_logs:1:all')!;
    expect(redact.filter.projectNotIn).toBeUndefined();
    expect(redact.filter.after).toBeUndefined();
    expect(redact.holdIds).toBeUndefined();
  });

  it('a project with its own duration: its item is dropped and the rest already leaves it out', () => {
    const policy = { ...emptyPolicy(), projects: { p1: { telemetry: 200 } } };
    const items = byKey(plan([hold({ scope: { kind: 'project', projectId: 'p1' }, classes: ['telemetry'] })], {}, policy));
    expect(items.has('tool_request_logs:0:p-p1')).toBe(false);
    const rest = [...items.values()].find((item) => item.key.startsWith('tool_request_logs:0:rest-'))!;
    expect(rest.filter.projectNotIn).toEqual(['p1']);
    expect(rest.holdIds).toBeUndefined();
  });

  it('a purge of a held project removes nothing', () => {
    const items = plan([hold({ scope: { kind: 'project', projectId: 'p1' } })], { mode: { kind: 'olderThan', days: 0 }, projectId: 'p1' });
    expect(items).toEqual([]);
    expect(plan([], { mode: { kind: 'olderThan', days: 0 }, projectId: 'p1' }).length).toBeGreaterThan(0);
  });
});

describe('runWork with a narrowed redaction', () => {
  it('reads the watermark but never moves it', async () => {
    const [item] = plan([hold({ scope: { kind: 'project', projectId: 'p1' } })]).filter((i) => i.key === 'tool_request_logs:1:all');
    const mark = new Date(NOW.getTime() - 60 * 86_400_000).toISOString();
    const watermarks = { get: vi.fn(async () => ({ before: mark, after: null })), set: vi.fn(async () => undefined) };
    const db = { retentionRedactBatch: vi.fn(async () => 0) } as unknown as DatabaseProvider;

    await runWork(db, [item], { dryRun: false, batchSize: 10, deadline: Date.now() + 10_000, watermarks });

    expect(watermarks.get).toHaveBeenCalledWith(item.watermarkKey);
    expect(db.retentionRedactBatch).toHaveBeenCalledWith('tool_request_logs', expect.objectContaining({ after: new Date(mark), projectNotIn: ['p1'] }), expect.any(Array), 10, expect.any(Object));
    expect(watermarks.set).not.toHaveBeenCalled();

    const [free] = plan([]).filter((i) => i.key === 'tool_request_logs:1:all');
    await runWork(db, [free], { dryRun: false, batchSize: 10, deadline: Date.now() + 10_000, watermarks });
    expect(free.watermarkKey).toBe(item.watermarkKey);
    expect(watermarks.set).toHaveBeenCalledWith(free.watermarkKey, { before: free.filter.before.toISOString(), after: null });
  });
});

describe('the hold store', () => {
  let db: MockDb;
  let docs: Map<string, Record<string, unknown>>;
  const input = (over: Record<string, unknown> = {}) => parseHoldInput({ name: 'Case 42', scope: { kind: 'tenant' }, ...over });

  beforeEach(() => {
    db = createMockDb();
    docs = withDocStore(db);
  });

  it('places a hold, records it and lists it as active', async () => {
    const placed = await placeHold(db as unknown as DatabaseProvider, TENANT, input({ ref: 'CASE-42' }), 'owner@acme.test', 'tenant', NOW);

    expect(docs.has(`hold:${placed.id}`)).toBe(true);
    expect(docs.get(`hold:${placed.id}`)).not.toHaveProperty('id');
    expect(db.createAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: TENANT, service: 'retention', event: 'retention.hold.placed', actorType: 'user', actorEmail: 'owner@acme.test',
      resourceType: 'retention_hold', resourceId: placed.id,
      metadata: { hold: expect.objectContaining({ name: 'Case 42', ref: 'CASE-42', origin: 'tenant' }) },
    }));
    expect(await activeHolds(db as unknown as DatabaseProvider)).toEqual([placed]);
  });

  it('refuses a project of another workspace or none', async () => {
    db.findProjectById.mockResolvedValueOnce({ _id: 'p1', tenantId: 'other' } as never);
    await expect(placeHold(db as unknown as DatabaseProvider, TENANT, input({ scope: { kind: 'project', projectId: 'p1' } }), null, 'tenant'))
      .rejects.toMatchObject({ status: 400 });
    await expect(placeHold(db as unknown as DatabaseProvider, TENANT, input({ scope: { kind: 'project', projectId: 'p2' } }), null, 'tenant'))
      .rejects.toBeInstanceOf(RetentionHoldError);
    db.findProjectById.mockResolvedValueOnce({ _id: 'p3', tenantId: TENANT } as never);
    await expect(placeHold(db as unknown as DatabaseProvider, TENANT, input({ scope: { kind: 'project', projectId: 'p3' } }), null, 'tenant'))
      .resolves.toMatchObject({ scope: { kind: 'project', projectId: 'p3' } });
    expect(docs.size).toBe(1);
  });

  it(`refuses more than ${MAX_ACTIVE_HOLDS} active holds`, async () => {
    for (let i = 0; i < MAX_ACTIVE_HOLDS; i += 1) docs.set(`hold:h${i}`, { ...hold({ id: `h${i}` }), id: undefined });
    await expect(placeHold(db as unknown as DatabaseProvider, TENANT, input(), null, 'tenant')).rejects.toMatchObject({ status: 409 });
  });

  it('placements at once cannot take the active set over the cap', async () => {
    for (let i = 0; i < MAX_ACTIVE_HOLDS - 1; i += 1) docs.set(`hold:h${i}`, { ...hold({ id: `h${i}` }), id: undefined });
    // Both read the set (one place left) before either writes.
    const results = await Promise.allSettled([
      placeHold(db as unknown as DatabaseProvider, TENANT, input({ name: 'A' }), null, 'tenant'),
      placeHold(db as unknown as DatabaseProvider, TENANT, input({ name: 'B' }), null, 'tenant'),
    ]);

    expect((await activeHolds(db as unknown as DatabaseProvider)).length).toBeLessThanOrEqual(MAX_ACTIVE_HOLDS);
    for (const result of results.filter((r) => r.status === 'rejected')) {
      expect((result as PromiseRejectedResult).reason).toMatchObject({ status: 409 });
    }
    // A hold taken back left no "placed" record.
    const placed = db.createAuditLog.mock.calls.filter(([row]) => (row as { event: string }).event === 'retention.hold.placed');
    expect(placed).toHaveLength(results.filter((r) => r.status === 'fulfilled').length);
  });

  it('releases a tenant hold once, and keeps it listed as released', async () => {
    const placed = await placeHold(db as unknown as DatabaseProvider, TENANT, input(), 'owner@acme.test', 'tenant', NOW);
    const later = new Date(NOW.getTime() + 1000);

    const released = await releaseHold(db as unknown as DatabaseProvider, TENANT, placed.id, 'admin@acme.test', 'tenant', later);

    expect(released).toMatchObject({ releasedBy: 'admin@acme.test', releasedAt: later.toISOString() });
    // Moved out of the active set: the engine reads only that set.
    expect([...docs.keys()]).toEqual([`hold-released:${placed.id}`]);
    expect(await activeHolds(db as unknown as DatabaseProvider)).toEqual([]);
    expect(await listHolds(db as unknown as DatabaseProvider)).toEqual([released]);
    expect(db.createAuditLog).toHaveBeenLastCalledWith(expect.objectContaining({ event: 'retention.hold.released', actorEmail: 'admin@acme.test' }));
    await expect(releaseHold(db as unknown as DatabaseProvider, TENANT, placed.id, null, 'tenant')).rejects.toMatchObject({ status: 409 });
  });

  it('an operator hold is released only by the operator, and its records name the operator', async () => {
    const placed = await placeHold(db as unknown as DatabaseProvider, TENANT, input(), 'ops on-call', 'operator', NOW);
    expect(db.createAuditLog).toHaveBeenLastCalledWith(expect.objectContaining({
      actorType: 'system', metadata: expect.objectContaining({ operator: 'ops on-call' }),
    }));
    expect(db.createAuditLog.mock.lastCall?.[0]).not.toHaveProperty('actorEmail');

    await expect(releaseHold(db as unknown as DatabaseProvider, TENANT, placed.id, 'owner@acme.test', 'tenant')).rejects.toMatchObject({ status: 403 });
    await expect(releaseHold(db as unknown as DatabaseProvider, TENANT, placed.id, 'ops on-call', 'operator')).resolves.toMatchObject({ releasedBy: 'ops on-call' });
  });

  it('answers 404 for an unknown or malformed id', async () => {
    await expect(releaseHold(db as unknown as DatabaseProvider, TENANT, 'missing', null, 'tenant')).rejects.toMatchObject({ status: 404 });
    const reads = db.iamDocGet.mock.calls.length;
    await expect(releaseHold(db as unknown as DatabaseProvider, TENANT, '../tenant', null, 'tenant')).rejects.toMatchObject({ status: 404 });
    // A malformed id never reaches the store.
    expect(db.iamDocGet.mock.calls.length).toBe(reads);
  });

  it('a release that stopped half-way leaves the hold in force, and listed as in force', async () => {
    const placed = await placeHold(db as unknown as DatabaseProvider, TENANT, input(), 'owner@acme.test', 'tenant', NOW);
    // The released copy was written, the active one not yet removed.
    docs.set(`hold-released:${placed.id}`, { ...docs.get(`hold:${placed.id}`)!, releasedBy: 'x', releasedAt: NOW.toISOString() });

    expect(await activeHolds(db as unknown as DatabaseProvider)).toEqual([placed]);
    expect(await listHolds(db as unknown as DatabaseProvider)).toEqual([placed]);
    // Releasing again completes it.
    await releaseHold(db as unknown as DatabaseProvider, TENANT, placed.id, 'owner@acme.test', 'tenant');
    expect(await activeHolds(db as unknown as DatabaseProvider)).toEqual([]);
  });

  describe('a release that fails part-way (fault injected after each step)', () => {
    let audit: Array<Record<string, unknown>>;
    beforeEach(() => {
      audit = withAuditStore(db);
    });
    const releasedAudits = () => db.createAuditLog.mock.calls.filter(([row]) => (row as { event: string }).event === 'retention.hold.released');
    /** The release rows actually stored. */
    const storedReleases = () => audit.filter((row) => row.event === 'retention.hold.released');
    /** Fails the first write of a release document that marks it as audited (step 3). */
    const failMarking = () => {
      const put = db.iamDocPut.getMockImplementation()!;
      let failed = false;
      db.iamDocPut.mockImplementation(async (c: Parameters<DatabaseProvider['iamDocPut']>[0], id: string, data: Record<string, unknown>) => {
        if (!failed && id.startsWith('hold-released:') && typeof data.auditedAt === 'string') {
          failed = true;
          throw new Error('doc store down');
        }
        return put(c, id, data);
      });
    };

    it('the release document fails (step 1): the hold stays in force, nothing is recorded, retrying releases it once', async () => {
      const placed = await placeHold(db as unknown as DatabaseProvider, TENANT, input(), 'owner@acme.test', 'tenant', NOW);
      db.iamDocCreate.mockRejectedValueOnce(new Error('doc store down'));

      await expect(releaseHold(db as unknown as DatabaseProvider, TENANT, placed.id, 'admin@acme.test', 'tenant')).rejects.toThrow('doc store down');
      expect(await activeHolds(db as unknown as DatabaseProvider)).toEqual([placed]);
      expect(storedReleases()).toHaveLength(0);

      await releaseHold(db as unknown as DatabaseProvider, TENANT, placed.id, 'admin@acme.test', 'tenant');
      expect(await activeHolds(db as unknown as DatabaseProvider)).toEqual([]);
      expect(storedReleases()).toHaveLength(1);
    });

    it('the audit row fails (step 2): the hold stays in force, and a retry by someone else records the first release once', async () => {
      const placed = await placeHold(db as unknown as DatabaseProvider, TENANT, input(), 'owner@acme.test', 'tenant', NOW);
      const later = new Date(NOW.getTime() + 1000);
      db.createAuditLog.mockRejectedValueOnce(new Error('audit store down'));

      await expect(releaseHold(db as unknown as DatabaseProvider, TENANT, placed.id, 'admin@acme.test', 'tenant', later)).rejects.toThrow('audit store down');
      expect(await activeHolds(db as unknown as DatabaseProvider)).toEqual([placed]);

      // Retrying is not refused as "already released": it completes the release, under the first attempt's name.
      await expect(releaseHold(db as unknown as DatabaseProvider, TENANT, placed.id, 'other@acme.test', 'tenant', new Date(later.getTime() + 60_000)))
        .resolves.toMatchObject({ releasedBy: 'admin@acme.test', releasedAt: later.toISOString() });
      expect(await activeHolds(db as unknown as DatabaseProvider)).toEqual([]);
      // Two attempts at the release row: the one that failed, then the one that was stored.
      expect(releasedAudits()).toHaveLength(2);
      expect(storedReleases()).toEqual([expect.objectContaining({ requestId: holdReleaseAuditId(placed.id), actorEmail: 'admin@acme.test' })]);
    });

    it('marking the release as audited fails (step 3): a retry finds the stored row by its id and writes no second one', async () => {
      const placed = await placeHold(db as unknown as DatabaseProvider, TENANT, input(), 'owner@acme.test', 'tenant', NOW);
      const later = new Date(NOW.getTime() + 1000);
      failMarking();

      await expect(releaseHold(db as unknown as DatabaseProvider, TENANT, placed.id, 'admin@acme.test', 'tenant', later)).rejects.toThrow('doc store down');
      expect(await activeHolds(db as unknown as DatabaseProvider)).toEqual([placed]);
      expect(storedReleases()).toHaveLength(1);

      const retried = await releaseHold(db as unknown as DatabaseProvider, TENANT, placed.id, 'other@acme.test', 'tenant', new Date(later.getTime() + 60_000));
      expect(retried).toMatchObject({ releasedBy: 'admin@acme.test', releasedAt: later.toISOString() });
      expect(await activeHolds(db as unknown as DatabaseProvider)).toEqual([]);
      expect(await listHolds(db as unknown as DatabaseProvider)).toEqual([retried]);
      expect(storedReleases()).toEqual([expect.objectContaining({ requestId: holdReleaseAuditId(placed.id), actorEmail: 'admin@acme.test' })]);
      // The retry looked for the row by its stable id.
      expect(db.countAuditLogs).toHaveBeenCalledWith(expect.objectContaining({ requestId: holdReleaseAuditId(placed.id), service: 'retention' }));
    });

    it('the delete fails (step 4): the hold stays in force, and retrying only removes it (one release row)', async () => {
      const placed = await placeHold(db as unknown as DatabaseProvider, TENANT, input(), 'owner@acme.test', 'tenant', NOW);
      const later = new Date(NOW.getTime() + 1000);
      db.iamDocDelete.mockRejectedValueOnce(new Error('doc store down'));

      await expect(releaseHold(db as unknown as DatabaseProvider, TENANT, placed.id, 'admin@acme.test', 'tenant', later)).rejects.toThrow('doc store down');
      expect(await activeHolds(db as unknown as DatabaseProvider)).toEqual([placed]);
      expect(releasedAudits()).toHaveLength(1);

      const retried = await releaseHold(db as unknown as DatabaseProvider, TENANT, placed.id, 'someone-else@acme.test', 'tenant', new Date(later.getTime() + 60_000));
      // The release that was recorded is the one returned and listed.
      expect(retried).toMatchObject({ releasedBy: 'admin@acme.test', releasedAt: later.toISOString() });
      expect(await activeHolds(db as unknown as DatabaseProvider)).toEqual([]);
      expect(await listHolds(db as unknown as DatabaseProvider)).toEqual([retried]);
      expect(releasedAudits()).toHaveLength(1);
      await expect(releaseHold(db as unknown as DatabaseProvider, TENANT, placed.id, null, 'tenant')).rejects.toMatchObject({ status: 409 });
    });
  });

  describe('releases at the same time', () => {
    let audit: Array<Record<string, unknown>>;
    beforeEach(() => {
      audit = withAuditStore(db);
    });
    const storedReleases = () => audit.filter((row) => row.event === 'retention.hold.released');
    /** Holds every caller at its first read of the active hold until `count` callers have read it. */
    const barrierOnRead = (holdId: string, count: number) => {
      const get = db.iamDocGet.getMockImplementation()!;
      let arrived = 0;
      let open!: () => void;
      const all = new Promise<void>((resolve) => { open = resolve; });
      db.iamDocGet.mockImplementation(async (c: Parameters<DatabaseProvider['iamDocGet']>[0], id: string) => {
        const doc = await get(c, id);
        if (id === `hold:${holdId}` && arrived < count) {
          arrived += 1;
          if (arrived === count) open();
          await all;
        }
        return doc;
      });
    };

    it('two releases that both read the hold before either writes: one release, one audit row, the same actor and time', async () => {
      const placed = await placeHold(db as unknown as DatabaseProvider, TENANT, input(), 'owner@acme.test', 'tenant', NOW);
      barrierOnRead(placed.id, 2);

      const [a, b] = await Promise.all([
        releaseHold(db as unknown as DatabaseProvider, TENANT, placed.id, 'admin-a@acme.test', 'tenant', new Date(NOW.getTime() + 1000)),
        releaseHold(db as unknown as DatabaseProvider, TENANT, placed.id, 'admin-b@acme.test', 'tenant', new Date(NOW.getTime() + 2000)),
      ]);

      // Both answer the one release that was written down first.
      expect(b).toEqual(a);
      expect(storedReleases()).toEqual([expect.objectContaining({ actorEmail: a.releasedBy, requestId: holdReleaseAuditId(placed.id) })]);
      expect(docs.get(`hold-released:${placed.id}`)).toMatchObject({
        releasedBy: a.releasedBy, releasedAt: a.releasedAt, auditedAt: expect.any(String),
      });
      expect(await activeHolds(db as unknown as DatabaseProvider)).toEqual([]);
      expect(await listHolds(db as unknown as DatabaseProvider)).toEqual([a]);
    });

    it('inside the lease another request waits for the release in progress, then answers 409 and changes nothing', async () => {
      const placed = await placeHold(db as unknown as DatabaseProvider, TENANT, input(), 'owner@acme.test', 'tenant', NOW);
      // Written down by a request that has not recorded it yet.
      docs.set(`hold-released:${placed.id}`, { ...docs.get(`hold:${placed.id}`)!, releasedBy: 'first@acme.test', releasedAt: NOW.toISOString() });

      vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
      try {
        const pending = releaseHold(db as unknown as DatabaseProvider, TENANT, placed.id, 'second@acme.test', 'tenant', new Date(NOW.getTime() + 1000));
        const settled = expect(pending).rejects.toMatchObject({ status: 409 });
        await vi.advanceTimersByTimeAsync(3_500);
        await settled;
      } finally {
        vi.useRealTimers();
      }
      expect(storedReleases()).toEqual([]);
      expect(await activeHolds(db as unknown as DatabaseProvider)).toEqual([placed]);

      // Past the lease the release was left half-way: a retry records it once, under the first request's name.
      const done = await releaseHold(
        db as unknown as DatabaseProvider, TENANT, placed.id, 'second@acme.test', 'tenant', new Date(NOW.getTime() + RELEASE_LEASE_MS),
      );
      expect(done).toMatchObject({ releasedBy: 'first@acme.test', releasedAt: NOW.toISOString() });
      expect(storedReleases()).toEqual([expect.objectContaining({ actorEmail: 'first@acme.test', requestId: holdReleaseAuditId(placed.id) })]);
      expect(await activeHolds(db as unknown as DatabaseProvider)).toEqual([]);
    });

    it('retries past the lease at the same time record a release left half-way once', async () => {
      const placed = await placeHold(db as unknown as DatabaseProvider, TENANT, input(), 'owner@acme.test', 'tenant', NOW);
      docs.set(`hold-released:${placed.id}`, { ...docs.get(`hold:${placed.id}`)!, releasedBy: 'first@acme.test', releasedAt: NOW.toISOString() });
      barrierOnRead(placed.id, 3);
      const later = new Date(NOW.getTime() + 10 * RELEASE_LEASE_MS);

      const results = await Promise.allSettled(['a', 'b', 'c'].map((who) =>
        releaseHold(db as unknown as DatabaseProvider, TENANT, placed.id, `${who}@acme.test`, 'tenant', later)));

      expect(storedReleases()).toEqual([expect.objectContaining({ actorEmail: 'first@acme.test' })]);
      expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
      // One that found the recovery under way was told to try again; trying again completes nothing twice.
      for (const result of results.filter((r) => r.status === 'rejected')) {
        expect((result as PromiseRejectedResult).reason).toMatchObject({ status: 409 });
      }
      expect(await activeHolds(db as unknown as DatabaseProvider)).toEqual([]);
      expect(storedReleases()).toHaveLength(1);
    });
  });

  it('reads a stored hold whose classes are no longer known as holding everything', async () => {
    docs.set('hold:old', { ...hold({ id: 'old' }), id: undefined, classes: ['gone'] });
    expect((await listHolds(db as unknown as DatabaseProvider))[0].classes).toBe('all');
  });
});
