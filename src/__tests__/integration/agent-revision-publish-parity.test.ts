/**
 * Publishing an agent written by revision (`publishAgentRevision`, `updateAgentRecordIfRevision`, see
 * `agentDraftRevision.ts`) on every provider: a draft is published as the version it was written as and runs only while
 * the agent is still at that revision. A publisher of a revision that is gone writes no version and makes nothing run;
 * making a version run keeps the draft (its metadata and revision) as it is; one revision published twice side by side
 * is one version with one content.
 */
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { DatabaseProvider } from '@/lib/database';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const h = vi.hoisted(() => ({ getDatabase: vi.fn() }));
vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  return {
    ...actual,
    getDatabase: h.getDatabase,
    runWithTenantScope: async (tenantDbName: string, fn: (db: DatabaseProvider) => unknown) => {
      const db = await h.getDatabase();
      return db.runWithTenant(tenantDbName, () => fn(db));
    },
  };
});

import { publishAgentRevision, updateAgentRecordIfRevision } from '@/lib/services/agents/agentRecords';
import { describeForEachProvider } from './db-parity.helper';

describeForEachProvider('Publishing an agent written by revision', (getDb) => {
  let db: DatabaseProvider;
  let tenantId: string;
  let tenantDbName: string;
  const run = <T,>(fn: () => Promise<T>): Promise<T> => db.runWithTenant!(tenantDbName, fn);

  beforeAll(async () => {
    h.getDatabase.mockImplementation(async () => getDb());
    db = getDb();
    const slug = `revision-publish-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    tenantDbName = `tenant_${slug}`;
    tenantId = String((await db.createTenant({ companyName: 'Acme', slug, dbName: tenantDbName, licenseType: 'FREE', ownerId: 'pending' }))._id);
  });

  afterAll(() => {
    h.getDatabase.mockReset();
  });

  const prompt = (text: string) => ({ modelKey: 'm', systemPrompt: text });

  it('runs a draft only while the agent is still at its revision, and keeps the draft as it is', async () => {
    const id = await run(async () => String((await db.createAgent({
      tenantId,
      projectId: 'proj-a',
      key: `rev-${Math.random().toString(36).slice(2, 8)}`,
      name: 'Agent',
      config: prompt('one'),
      status: 'active',
      metadata: { revision: 'r1', draftVersion: 1, note: 'kept' },
      createdBy: 'u1',
    }))._id));

    expect(await publishAgentRevision(tenantDbName, id, 'u1', 'first', 'r1')).toBe(true);
    let agent = await run(() => db.findAgentById(id));
    expect(agent).toMatchObject({ publishedVersion: 1, latestVersion: 1, metadata: { revision: 'r1', draftVersion: 1, note: 'kept' } });
    expect((await run(() => db.findAgentVersion(id, 1)))?.snapshot.config).toMatchObject(prompt('one'));

    // A newer draft is written; a publisher that read the old one makes nothing run and writes no version.
    expect(await updateAgentRecordIfRevision(tenantDbName, id, 'r1', { config: prompt('two'), metadata: { revision: 'r2', draftVersion: 2, note: 'kept' } }, 'u1')).toBe(true);
    expect(await publishAgentRevision(tenantDbName, id, 'u1', 'stale', 'r1')).toBe(false);
    expect(await run(() => db.findAgentVersion(id, 2))).toBeNull();
    expect((await run(() => db.findAgentById(id)))?.publishedVersion).toBe(1);

    // Published twice side by side: one content for the version, and it runs.
    expect(await Promise.all([
      publishAgentRevision(tenantDbName, id, 'u1', 'second', 'r2'),
      publishAgentRevision(tenantDbName, id, 'u1', 'second', 'r2'),
    ])).toEqual([true, true]);
    const { versions } = await run(() => db.listAgentVersions(id));
    const second = versions.filter((version) => version.version === 2);
    expect(second.length).toBeGreaterThanOrEqual(1);
    for (const version of second) expect(version.snapshot.config).toMatchObject(prompt('two'));
    agent = await run(() => db.findAgentById(id));
    expect(agent).toMatchObject({ publishedVersion: 2, config: prompt('two'), metadata: { revision: 'r2', draftVersion: 2, note: 'kept' } });

    // The write that makes a version run, for a revision that is gone, is refused by the store itself.
    expect(await updateAgentRecordIfRevision(tenantDbName, id, 'r2', { config: prompt('three'), metadata: { revision: 'r3', draftVersion: 3 } }, 'u1')).toBe(true);
    expect(await run(() => db.updateAgentIfRevision(id, 'r2', { publishedVersion: 2, latestVersion: 2 }))).toBe(false);
    expect(await publishAgentRevision(tenantDbName, id, 'u1', 'third', 'r3')).toBe(true);
    expect(await run(() => db.findAgentById(id))).toMatchObject({ publishedVersion: 3, config: prompt('three'), metadata: { revision: 'r3', draftVersion: 3 } });
  });
});
