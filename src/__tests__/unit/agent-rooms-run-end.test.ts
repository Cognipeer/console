/**
 * A room whose turn waited on a person (`requires_action`) is free again when that pause ends by cancel: the messages
 * written meanwhile are answered as after any turn end. A caller that goes on to start a turn itself leaves the
 * dispatch to that turn's end.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ dispatched: [] as Array<[string, string | null | undefined]>, db: null as unknown }));

vi.mock('@/enterprise/agent-rooms', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/enterprise/agent-rooms')>()),
  dispatchRoomInboxSoon: (tenantDbName: string, conversationId: string | null | undefined) => { h.dispatched.push([tenantDbName, conversationId]); },
}));
vi.mock('@/lib/database', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/database')>()),
  getDatabase: async () => h.db,
}));
vi.mock('@/lib/database/runInTenant', () => ({
  runInTenant: async (_db: unknown, _name: string, fn: (db: unknown) => unknown) => fn(h.db),
}));
vi.mock('@/lib/services/agents/agentService', () => ({
  executeAgentChat: vi.fn(),
  executeAgentChatLocal: vi.fn(),
}));
// A cancelled run is published to webhook subscribers; that path asks the service switches and the tenant database.
vi.mock('@/lib/services/webhooks/webhookService', () => ({
  publishWebhookEvent: vi.fn(async () => ({ eventId: null, deliveries: 0 })),
}));

import type { DatabaseProvider, IAgentRun } from '@/lib/database';
import { cancelAgentRun, cancelPausedAgentRuns } from '@/lib/services/agents/agentRunService';

const paused = (id: string): IAgentRun => ({
  _id: id, mode: 'background', status: 'requires_action', tenantId: 't1', tenantDbName: 'tenant_db', projectId: 'p1',
  agentKey: 'bot', conversationId: 'conv-1',
} as unknown as IAgentRun);

function fakeDb(runs: IAgentRun[], endable = true) {
  return {
    listAgentRuns: vi.fn(async () => runs),
    getAgentRunById: vi.fn(async (id: string) => runs.find((run) => String(run._id) === id) ?? null),
    finalizeAgentRun: vi.fn(async (id: string) => (endable ? { ...runs.find((run) => String(run._id) === id)!, status: 'canceled' } : null)),
    findAgentConversationById: vi.fn(async () => null),
  } as unknown as DatabaseProvider;
}

const scope = { tenantId: 't1', projectId: 'p1', conversationId: 'conv-1' };

beforeEach(() => {
  h.dispatched.length = 0;
});

describe('a paused room run that is cancelled', () => {
  it('dispatches the room inbox once the paused runs are ended', async () => {
    expect(await cancelPausedAgentRuns(fakeDb([paused('r1'), paused('r2')]), scope)).toBe(2);
    expect(h.dispatched).toEqual([['tenant_db', 'conv-1']]);
  });

  it('does not dispatch when no run was ended', async () => {
    expect(await cancelPausedAgentRuns(fakeDb([paused('r1')], false), scope)).toBe(0);
    expect(await cancelPausedAgentRuns(fakeDb([]), scope)).toBe(0);
    expect(h.dispatched).toEqual([]);
  });

  it('leaves the dispatch to the caller\'s own turn when asked to', async () => {
    expect(await cancelPausedAgentRuns(fakeDb([paused('r1')]), scope, { dispatchRoomInbox: false })).toBe(1);
    expect(h.dispatched).toEqual([]);
  });

  it('is dispatched for when a person cancels the run itself, after its requests are dropped', async () => {
    h.db = fakeDb([paused('507f1f77bcf86cd799439011')]);
    const outcome = await cancelAgentRun({ tenantDbName: 'tenant_db', tenantId: 't1', projectId: 'p1', runId: 'run_507f1f77bcf86cd799439011' });
    expect(outcome.kind).toBe('accepted');
    expect(h.dispatched).toEqual([['tenant_db', 'conv-1']]);
  });

  it('is not dispatched for when the run was no longer paused', async () => {
    h.db = fakeDb([paused('507f1f77bcf86cd799439011')], false);
    const outcome = await cancelAgentRun({ tenantDbName: 'tenant_db', tenantId: 't1', projectId: 'p1', runId: 'run_507f1f77bcf86cd799439011' });
    expect(outcome.kind).toBe('already_terminal');
    expect(h.dispatched).toEqual([]);
  });
});
