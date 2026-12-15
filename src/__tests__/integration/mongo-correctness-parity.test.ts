/**
 * Lost races and malformed ids answer the same on SQLite and MongoDB.
 *
 * - Taking a conversation's slot for a run that another caller has just moved on (a scheduled run promoted by
 *   another replica, a paused run continued by the other half of a double resume) is "not in that state any more"
 *   (null), not a conflict: MongoDB used to throw AgentRunConflictError there, which made the reconciler drop a
 *   reminder set to skip a busy session and the losing resume answer 409.
 * - A malformed record id finds nothing (null / false / 0), as on SQLite: MongoDB used to throw a BSONError (a 500
 *   where a 404 belongs, and a whole repricing batch failing for one bad id).
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { AgentRunConflictError } from '@/lib/database/provider.interface';
import type { IAgentRun } from '@/lib/database/provider.interface';
import { describeForEachProvider } from './db-parity.helper';

const RACERS = 8;
const MALFORMED = ['nope', '', 'not-an-objectid-at-all', '0123456789abcdef0123456z'];

describeForEachProvider('lost races and malformed ids', (getDb) => {
  let tenantId: string;
  let dbName: string;
  const projectId = 'proj-1';
  let seq = 0;
  const conv = () => `conv-race-${Date.now()}-${seq++}`;

  beforeEach(async () => {
    const slug = `races-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    dbName = `tenant_${slug}`;
    const db = getDb();
    const tenant = await db.createTenant({ companyName: 'Races', slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    tenantId = String(tenant._id);
    await db.switchToTenant(dbName);
  });

  const record = (
    conversationId: string,
    overrides: Partial<Omit<IAgentRun, '_id' | 'createdAt' | 'updatedAt'>> = {},
  ): Omit<IAgentRun, '_id' | 'createdAt' | 'updatedAt'> => ({
    mode: 'background', tenantId, tenantDbName: dbName, projectId, agentKey: 'bot', conversationId,
    userMessage: 'hello', status: 'queued', ...overrides,
  });

  async function pausedRun(conversationId: string): Promise<string> {
    const db = getDb();
    const run = await db.createAgentRun(record(conversationId));
    await db.claimAgentRun(String(run._id), tenantId, 'w', new Date());
    await db.finalizeAgentRun(String(run._id), tenantId, { status: 'requires_action', stopReason: 'requires_action' });
    return String(run._id);
  }

  /** Every racer settles: one value, the rest null; none throws. */
  async function settleRace(calls: Array<() => Promise<IAgentRun | null>>) {
    const settled = await Promise.allSettled(calls.map((call) => call()));
    const rejected = settled.filter((s) => s.status === 'rejected').map((s) => (s as PromiseRejectedResult).reason);
    const won = settled.filter((s) => s.status === 'fulfilled' && s.value).map((s) => (s as PromiseFulfilledResult<IAgentRun>).value);
    return { rejected, won };
  }

  describe('taking the conversation slot', () => {
    it(`${RACERS} replicas promoting one scheduled run: one promotes it, the others find it moved on (null, no conflict)`, async () => {
      const db = getDb();
      const run = await db.createAgentRun(record(conv(), { status: 'scheduled', notBefore: new Date(Date.now() - 1000) }));
      const { rejected, won } = await settleRace(Array.from({ length: RACERS }, () => () => db.promoteScheduledAgentRun(String(run._id), tenantId)));
      expect(rejected).toEqual([]);
      expect(won).toHaveLength(1);
      expect(won[0].status).toBe('queued');
      expect((await db.getAgentRunById(String(run._id), tenantId, projectId))?.status).toBe('queued');
    });

    it(`${RACERS} resumes of one paused run: one continues it, the others find it moved on (null, no conflict)`, async () => {
      const db = getDb();
      const conversationId = conv();
      const runId = await pausedRun(conversationId);
      const { rejected, won } = await settleRace(Array.from({ length: RACERS }, () => () =>
        db.requeueAgentRunForResume(runId, tenantId, ['act_1'], { trigger: 'resume' })));
      expect(rejected).toEqual([]);
      expect(won).toHaveLength(1);
      expect(won[0]).toMatchObject({ status: 'queued', resumeActionIds: ['act_1'] });
      // The winner holds the slot.
      await expect(db.createAgentRun(record(conversationId))).rejects.toBeInstanceOf(AgentRunConflictError);
    });

    it('a promote and a resume that lost to another run of the conversation are still a conflict, and stay put', async () => {
      const db = getDb();
      const conversationId = conv();
      const scheduled = await db.createAgentRun(record(conversationId, { status: 'scheduled', notBefore: new Date(Date.now() - 1000) }));
      const pausedId = await pausedRun(conversationId);
      await db.createAgentRun(record(conversationId));
      await expect(db.promoteScheduledAgentRun(String(scheduled._id), tenantId)).rejects.toBeInstanceOf(AgentRunConflictError);
      await expect(db.requeueAgentRunForResume(pausedId, tenantId, ['a'])).rejects.toBeInstanceOf(AgentRunConflictError);
      expect((await db.getAgentRunById(String(scheduled._id), tenantId, projectId))?.status).toBe('scheduled');
      expect((await db.getAgentRunById(pausedId, tenantId, projectId))?.status).toBe('requires_action');
    });
  });

  describe('a malformed id finds nothing', () => {
    it('agents and agent conversations', async () => {
      const db = getDb();
      for (const id of MALFORMED) {
        expect(await db.findAgentById(id)).toBeNull();
        expect(await db.updateAgent(id, { name: 'x' })).toBeNull();
        expect(await db.deleteAgent(id)).toBe(false);
        expect(await db.findAgentConversationById(id)).toBeNull();
        expect(await db.updateAgentConversation(id, { title: 'x' })).toBeNull();
        expect(await db.deleteAgentConversation(id)).toBe(false);
      }
    });

    it('agent runs', async () => {
      const db = getDb();
      for (const id of MALFORMED) {
        expect(await db.getAgentRunById(id, tenantId, projectId)).toBeNull();
        expect(await db.claimAgentRun(id, tenantId, 'w', new Date())).toBeNull();
        expect(await db.deleteAgentRun(id)).toBe(false);
        expect(await db.promoteScheduledAgentRun(id, tenantId)).toBeNull();
        expect(await db.requeueAgentRunForResume(id, tenantId, ['a'])).toBeNull();
        expect(await db.finalizeAgentRun(id, tenantId, { status: 'succeeded', completedAt: new Date() })).toBeNull();
      }
    });

    it('a repricing batch skips a malformed row id and still updates the rest', async () => {
      const db = getDb();
      await db.incrementUsageDaily([{
        tenantId, projectId, userId: 'u1', apiTokenId: '', actorType: 'user', source: 'api', service: 'models',
        refKey: 'gpt-4o', day: '2026-07-15', requests: 1, costUsd: 0,
      }]);
      const [row] = await db.listUsageDaily({});
      expect(await db.setUsageDailyCost([{ id: 'not-an-id', costUsd: 1 }, { id: '', costUsd: 1 }])).toBe(0);
      expect(await db.setUsageDailyCost([{ id: 'not-an-id', costUsd: 1 }, { id: String(row._id), costUsd: 2.5 }])).toBe(1);
      expect((await db.listUsageDaily({}))[0].costUsd).toBeCloseTo(2.5, 10);
    });
  });
});
