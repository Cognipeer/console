/**
 * Legal holds on every backend: holds are stored in the IAM document store
 * (`retention_policies`, `hold:<id>`), a project hold keeps that project's
 * expired tool calls (rows and content) while every other row ages out as
 * usual, and once the hold is released the next sweep catches up, the held
 * rows below the old redaction watermark included.
 */
import { beforeEach, expect, it, vi } from 'vitest';

import type { DatabaseProvider } from '@/lib/database';
import { planWork, runWork, type WatermarkStore } from '@/lib/retention/engine';
import {
  RELEASE_LEASE_MS, activeHolds, holdReleaseAuditId, listHolds, parseHoldInput, placeHold, releaseHold,
} from '@/lib/retention/holds';
import { emptyPolicy } from '@/lib/retention/policy';
import { describeForEachProvider } from './db-parity.helper';

const DAY = 86_400_000;
const NOW = new Date();
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);

describeForEachProvider('retention: legal holds', (getDb) => {
  let db: DatabaseProvider;
  let dbName: string;
  let tenantId: string;
  let run = 0;

  const inTenant = <T>(fn: () => Promise<T>) => db.runWithTenant!(dbName, fn);

  beforeEach(async () => {
    run += 1;
    db = getDb();
    const slug = `rho-${Date.now()}-${run}-${Math.random().toString(36).slice(2, 6)}`;
    dbName = `tenant_${slug}`;
    const tenant = await db.createTenant({ companyName: 'T', slug, dbName, licenseType: 'ENTERPRISE', ownerId: 'pending' });
    tenantId = String(tenant._id);
  });

  async function logAt(when: Date, actionKey: string, projectId?: string): Promise<void> {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(when);
    try {
      await inTenant(() => db.createToolRequestLog({
        tenantId, toolKey: 'hold', actionKey, actionName: actionKey, status: 'success',
        ...(projectId ? { projectId } : {}),
        requestPayload: { q: 'SECRET request' }, responsePayload: { r: 'SECRET response' },
      } as never));
    } finally {
      vi.useRealTimers();
    }
  }

  const logs = async () => {
    const list = await inTenant(() => db.listToolRequestLogs('hold', { limit: 20 }));
    return Object.fromEntries(list.map((log) => [log.actionKey, log]));
  };
  const hasContent = (log: { requestPayload?: unknown; responsePayload?: unknown } | undefined) =>
    JSON.stringify([log?.requestPayload ?? null, log?.responsePayload ?? null]).includes('SECRET');

  function memoryWatermarks(): WatermarkStore {
    const map = new Map<string, unknown>();
    return { get: async (k) => map.get(k), set: async (k, v) => { map.set(k, v); } };
  }

  /** The scheduled sweep for the tool call target, every class acting, with the holds in force. */
  const sweep = (watermarks: WatermarkStore) => inTenant(async () => runWork(
    db,
    planWork(emptyPolicy(), { mode: { kind: 'policy' }, now: NOW, holds: await activeHolds(db) })
      .filter((item) => item.targetId === 'tool_request_logs'),
    { dryRun: false, batchSize: 1, deadline: Date.now() + 60_000, watermarks },
  ));

  it('a project hold keeps that project\'s expired rows until it is released', async () => {
    const project = await inTenant(() => db.createProject({ tenantId, key: 'held', name: 'Held', createdBy: 'u1' }));
    const held = String(project._id);
    await logAt(ago(100), 'held-old', held);
    await logAt(ago(40), 'held-mid', held);
    await logAt(ago(100), 'other-old', 'p-other');
    await logAt(ago(40), 'other-mid', 'p-other');
    await logAt(ago(40), 'none-mid');

    const hold = await inTenant(() => placeHold(db, tenantId, parseHoldInput({
      name: 'Case 42', ref: 'CASE-42', scope: { kind: 'project', projectId: held },
    }), 'owner@acme.test', 'tenant'));
    expect((await inTenant(() => listHolds(db))).map((h) => h.id)).toEqual([hold.id]);

    const marks = memoryWatermarks();
    const first = await sweep(marks);

    expect(first).toMatchObject({ errors: 0, deleted: 1, redacted: 2 });
    let after = await logs();
    expect(Object.keys(after).sort()).toEqual(['held-mid', 'held-old', 'none-mid', 'other-mid']);
    expect(hasContent(after['held-old'])).toBe(true);
    expect(hasContent(after['held-mid'])).toBe(true);
    expect(hasContent(after['other-mid'])).toBe(false);
    expect(hasContent(after['none-mid'])).toBe(false);

    // The operator did not place it, so the tenant releases it; the next sweep catches up.
    await inTenant(() => releaseHold(db, tenantId, hold.id, 'owner@acme.test', 'tenant'));
    expect(await inTenant(() => activeHolds(db))).toEqual([]);

    const second = await sweep(marks);

    expect(second).toMatchObject({ errors: 0, deleted: 1, redacted: 1 });
    after = await logs();
    expect(Object.keys(after).sort()).toEqual(['held-mid', 'none-mid', 'other-mid']);
    expect(hasContent(after['held-mid'])).toBe(false);

    const records = await inTenant(() => db.listAuditLogs({ service: 'retention', limit: 10 }));
    expect(records.map((r) => r.event).sort()).toEqual(['retention.hold.placed', 'retention.hold.released']);
  });

  it('a release retried after its audit row was stored is recorded once, found by its stable id', async () => {
    const hold = await inTenant(() => placeHold(db, tenantId, parseHoldInput({ name: 'Case 7', scope: { kind: 'tenant' } }), 'owner@acme.test', 'tenant'));
    // Marking the release as audited fails once, after the audit row is stored.
    const put = db.iamDocPut.bind(db);
    let failed = false;
    const spy = vi.spyOn(db, 'iamDocPut').mockImplementation(async (collection, id, data) => {
      if (!failed && id.startsWith('hold-released:') && typeof data.auditedAt === 'string') {
        failed = true;
        throw new Error('doc store down');
      }
      return put(collection, id, data);
    });
    try {
      await expect(inTenant(() => releaseHold(db, tenantId, hold.id, 'admin@acme.test', 'tenant'))).rejects.toThrow('doc store down');
    } finally {
      spy.mockRestore();
    }
    expect(await inTenant(() => activeHolds(db))).toHaveLength(1);

    // Inside the lease a retry answers 409 (unit tests); past it, the retry records the first release.
    const later = new Date(Date.now() + RELEASE_LEASE_MS);
    const retried = await inTenant(() => releaseHold(db, tenantId, hold.id, 'other@acme.test', 'tenant', later));

    expect(retried.releasedBy).toBe('admin@acme.test');
    expect(await inTenant(() => activeHolds(db))).toEqual([]);
    const auditId = holdReleaseAuditId(hold.id);
    expect(await inTenant(() => db.countAuditLogs({ requestId: auditId, service: 'retention' }))).toBe(1);
    expect(await inTenant(() => db.listAuditLogs({ requestId: auditId }))).toEqual([
      expect.objectContaining({ event: 'retention.hold.released', actorEmail: 'admin@acme.test', requestId: auditId }),
    ]);
    // The filter is exact: the "placed" row carries no such id.
    expect(await inTenant(() => db.countAuditLogs({ service: 'retention' }))).toBe(2);
  });

  it('the document store creates a document once: of creates at the same time one wins, a later one changes nothing', async () => {
    const id = `probe:${run}`;
    const results = await inTenant(() => Promise.all([1, 2, 3].map((n) => db.iamDocCreate('retention_policies', id, { n }))));

    const made = results.filter((doc) => doc !== null);
    expect(made).toHaveLength(1);
    expect((await inTenant(() => db.iamDocGet('retention_policies', id)))?.data).toEqual(made[0]!.data);
    expect(await inTenant(() => db.iamDocCreate('retention_policies', id, { n: 9 }))).toBeNull();
    expect((await inTenant(() => db.iamDocGet('retention_policies', id)))?.data).toEqual(made[0]!.data);
  });

  /** Holds every release at its read of the active hold until `parties` of them have read it, then lets them all go. */
  function barrierOnActiveRead(holdId: string, parties: number) {
    const get = db.iamDocGet.bind(db);
    let arrived = 0;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    return vi.spyOn(db, 'iamDocGet').mockImplementation(async (collection, id) => {
      const doc = await get(collection, id);
      if (id === `hold:${holdId}` && arrived < parties) {
        arrived += 1;
        if (arrived === parties) open();
        await gate;
      }
      return doc;
    });
  }

  it('releases at the same time make one release: one audit row, and every answer names the same actor and time', async () => {
    const hold = await inTenant(() => placeHold(db, tenantId, parseHoldInput({ name: 'Case 9', scope: { kind: 'tenant' } }), 'owner@acme.test', 'tenant'));
    const actors = ['a@acme.test', 'b@acme.test', 'c@acme.test'];
    // Every request has read the hold as active before any of them writes.
    const spy = barrierOnActiveRead(hold.id, actors.length);
    let answers: Awaited<ReturnType<typeof releaseHold>>[];
    try {
      answers = await inTenant(() => Promise.all(actors.map((actor) => releaseHold(db, tenantId, hold.id, actor, 'tenant'))));
    } finally {
      spy.mockRestore();
    }

    const { releasedBy, releasedAt } = answers[0];
    expect(actors).toContain(releasedBy);
    expect(answers.map((a) => [a.releasedBy, a.releasedAt])).toEqual(actors.map(() => [releasedBy, releasedAt]));
    expect(await inTenant(() => activeHolds(db))).toEqual([]);
    expect((await inTenant(() => listHolds(db))).find((h) => h.id === hold.id)).toMatchObject({ releasedBy, releasedAt });
    const auditId = holdReleaseAuditId(hold.id);
    expect(await inTenant(() => db.listAuditLogs({ requestId: auditId }))).toEqual([
      expect.objectContaining({ event: 'retention.hold.released', actorEmail: releasedBy, requestId: auditId }),
    ]);
    // The tenant's retention records: the placement and one release.
    expect(await inTenant(() => db.countAuditLogs({ service: 'retention' }))).toBe(2);
  });

  it('a tenant hold on content keeps every expired tool call whole', async () => {
    await logAt(ago(100), 'old', 'p1');
    await logAt(ago(40), 'mid');

    await inTenant(() => placeHold(db, tenantId, parseHoldInput({ name: 'All content', scope: { kind: 'tenant' }, classes: ['content'] }), null, 'operator'));

    const result = await sweep(memoryWatermarks());

    expect(result).toMatchObject({ errors: 0, deleted: 0, redacted: 0 });
    expect(result.items).toEqual([]);
    const after = await logs();
    expect(Object.values(after).every(hasContent)).toBe(true);
  });
});
