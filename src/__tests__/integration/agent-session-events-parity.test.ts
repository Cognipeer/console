/**
 * Session event log, pending actions and conversation runtime fields — the
 * contract both database providers must keep (SQLite and MongoDB).
 */

import { it, expect, beforeEach } from 'vitest';
import { AgentSessionEventSeqConflictError } from '@/lib/database/provider/errors';
import type { IAgentPendingAction, IAgentSessionEvent } from '@/lib/database/provider.interface';
import { MongoDBProvider } from '@/lib/database/mongodb.provider';
import { createSessionEventBus, createSessionEventWriter, type SessionEventFrame } from '@/lib/services/agents/sessionEvents';
import { describeForEachProvider } from './db-parity.helper';

describeForEachProvider('Agent session events / pending actions', (getDb) => {
  let tenantId: string;
  const projectId = 'proj-1';
  const agentKey = 'support-bot';

  beforeEach(async () => {
    const slug = `sevt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const dbName = `tenant_${slug}`;
    const db = getDb();
    const tenant = await db.createTenant({ companyName: 'Acme', slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    tenantId = String(tenant._id);
    await db.switchToTenant(dbName);
  });

  const event = (conversationId: string, seq: number, type = 'agent.tool_use', data: Record<string, unknown> = {}): Omit<IAgentSessionEvent, '_id'> => ({
    tenantId,
    projectId,
    agentKey,
    conversationId,
    seq,
    type,
    data,
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 86_400_000),
  });

  const action = (conversationId: string, overrides: Partial<Omit<IAgentPendingAction, '_id'>> = {}): Omit<IAgentPendingAction, '_id'> => ({
    tenantId,
    projectId,
    agentKey,
    conversationId,
    kind: 'tool_approval',
    sdkId: 'sdk-1',
    toolName: 'sandbox_exec',
    args: { cmd: 'ls' },
    status: 'pending',
    requestedAt: new Date(),
    ...overrides,
  });

  it('appends events, lists them after a seq, filters by type and reports the max seq', async () => {
    const db = getDb();
    const conv = `c-${Math.random().toString(36).slice(2, 8)}`;
    expect(await db.getAgentSessionMaxSeq(conv)).toBe(0);

    await db.appendAgentSessionEvents([
      event(conv, 1, 'user.message', { content: 'hi' }),
      event(conv, 2, 'agent.tool_use', { name: 'a' }),
      event(conv, 3, 'agent.message', { content: 'done' }),
    ]);

    expect(await db.getAgentSessionMaxSeq(conv)).toBe(3);
    const after1 = await db.listAgentSessionEvents(conv, { afterSeq: 1 });
    expect(after1.map((e) => e.seq)).toEqual([2, 3]);
    expect(after1[0].data).toEqual({ name: 'a' });
    const onlyMessages = await db.listAgentSessionEvents(conv, { types: ['agent.message', 'user.message'] });
    expect(onlyMessages.map((e) => e.type)).toEqual(['user.message', 'agent.message']);
    expect((await db.listAgentSessionEvents(conv, { limit: 2 })).map((e) => e.seq)).toEqual([1, 2]);
  });

  it('lists only the events one run wrote', async () => {
    const db = getDb();
    const conv = `c-${Math.random().toString(36).slice(2, 8)}`;
    await db.appendAgentSessionEvents([
      { ...event(conv, 1, 'user.message'), runId: 'run-a' },
      { ...event(conv, 2, 'agent.message'), runId: 'run-a' },
      { ...event(conv, 3, 'user.message'), runId: 'run-b' },
      event(conv, 4, 'session.status_idle'),
      { ...event(conv, 5, 'agent.message'), runId: 'run-b' },
    ]);
    expect((await db.listAgentSessionEvents(conv, { runId: 'run-b' })).map((e) => e.seq)).toEqual([3, 5]);
    expect((await db.listAgentSessionEvents(conv, { runId: 'run-b', afterSeq: 3 })).map((e) => e.seq)).toEqual([5]);
    expect((await db.listAgentSessionEvents(conv, { runId: 'run-a', limit: 1 })).map((e) => e.seq)).toEqual([1]);
  });

  it('rejects a duplicate (conversationId, seq) with AgentSessionEventSeqConflictError', async () => {
    const db = getDb();
    const conv = `c-${Math.random().toString(36).slice(2, 8)}`;
    await db.appendAgentSessionEvents([event(conv, 1)]);
    await expect(db.appendAgentSessionEvents([event(conv, 1)])).rejects.toBeInstanceOf(AgentSessionEventSeqConflictError);
    // The same seq in another conversation is fine.
    await expect(db.appendAgentSessionEvents([event(`${conv}-b`, 1)])).resolves.toBeUndefined();
  });

  it('keeps a caller-supplied _id, and a conflict part-way through a batch names the events that were stored', async () => {
    const db = getDb();
    const conv = `c-${Math.random().toString(36).slice(2, 8)}`;
    await db.appendAgentSessionEvents([{ ...event(conv, 2, 'foreign'), _id: 'sevt_foreign' }]);

    // seq 1 is free, seq 2 is taken, seq 3 is free: an ordered insert stops at the second.
    const batch = [
      { ...event(conv, 1, 'a'), _id: 'sevt_a' },
      { ...event(conv, 2, 'b'), _id: 'sevt_b' },
      { ...event(conv, 3, 'c'), _id: 'sevt_c' },
    ];
    const error = await db.appendAgentSessionEvents(batch).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(AgentSessionEventSeqConflictError);

    const stored = (await db.listAgentSessionEvents(conv)).map((e) => String(e._id));
    const fromBatch = ['sevt_a', 'sevt_b', 'sevt_c'].filter((id) => stored.includes(id));
    // Whatever the provider kept of the batch is exactly what the error reports.
    expect([...(error as AgentSessionEventSeqConflictError).writtenIds].sort()).toEqual(fromBatch.sort());
    // The event that conflicted was never stored; nothing after it was either.
    expect(stored).not.toContain('sevt_b');
    expect(stored).not.toContain('sevt_c');
    // MongoDB keeps the prefix of an ordered insert; SQLite rolls the whole batch back.
    expect(fromBatch).toEqual(db instanceof MongoDBProvider ? ['sevt_a'] : []);
  });

  it('a writer whose batch conflicts part-way stores every event exactly once, none under a second seq', async () => {
    const db = getDb();
    const conv = `c-${Math.random().toString(36).slice(2, 8)}`;
    const frames: SessionEventFrame[] = [];
    const bus = createSessionEventBus(() => null);
    bus.subscribe(conv, (frame) => frames.push(frame));
    const writer = createSessionEventWriter({ db, tenantId, projectId, agentKey, conversationId: conv, bus, retentionDays: 1 });

    writer.emit('agent.tool_use', { n: 0 });
    await writer.flush(); // seq 1; the writer next expects seq 2
    // Another producer takes seq 3 behind the writer's back.
    await db.appendAgentSessionEvents([event(conv, 3, 'foreign')]);

    writer.emit('agent.tool_use', { n: 1 }); // seq 2: free
    writer.emit('agent.tool_use', { n: 2 }); // seq 3: taken — the insert stops here
    writer.emit('agent.tool_use', { n: 3 }); // seq 4
    await writer.close();

    const log = await db.listAgentSessionEvents(conv);
    const written = log.filter((e) => e.type === 'agent.tool_use');
    // Each of the four events is in the log exactly once.
    expect(written.map((e) => e.data.n)).toEqual([0, 1, 2, 3]);
    // Seqs are unique and strictly ascending across the whole log.
    const seqs = log.map((e) => e.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    // What followers were told is what is stored: same events, same seqs, once each.
    expect(frames.filter((f) => f.type === 'agent.tool_use').map((f) => [f.seq, f.data.n])).toEqual(written.map((e) => [e.seq, e.data.n]));
    // MongoDB kept the event written before the conflict where it was.
    if (db instanceof MongoDBProvider) {
      expect(written.map((e) => e.seq)).toEqual([1, 2, 4, 5]);
    }
    expect(writer.lastSeq()).toBe(Math.max(...written.map((e) => e.seq)));
  });

  it('retention deletes only events past their expiresAt; deleting a conversation drops its events and actions', async () => {
    const db = getDb();
    const conv = await db.createAgentConversation({ tenantId, projectId, agentKey, createdBy: 'u1' });
    const id = String(conv._id);
    await db.appendAgentSessionEvents([
      { ...event(id, 1), expiresAt: new Date(Date.now() - 1000) },
      event(id, 2),
    ]);
    await db.createAgentPendingActions([action(id)]);

    const { deletedCount } = await db.cleanupAgentSessionEventRetention({ olderThan: new Date() });
    expect(deletedCount).toBe(1);
    expect((await db.listAgentSessionEvents(id)).map((e) => e.seq)).toEqual([2]);

    await db.deleteAgentConversation(id);
    expect(await db.listAgentSessionEvents(id)).toEqual([]);
    expect(await db.listAgentPendingActions(id)).toEqual([]);
  });

  it('creates pending actions, resolves them with a compare-and-set and lists the expired ones', async () => {
    const db = getDb();
    const conv = `c-${Math.random().toString(36).slice(2, 8)}`;
    const [a, b] = await db.createAgentPendingActions([
      action(conv, { sdkId: 'sdk-1', expiresAt: new Date(Date.now() - 1000) }),
      action(conv, { sdkId: 'sdk-2', kind: 'user_question', toolName: undefined, args: undefined, questions: [{ question: 'Which?', options: [{ label: 'A' }] }], allowFreeText: true }),
    ]);
    expect(String(a._id)).toMatch(/^act_/);

    const found = await db.findAgentPendingActionById(String(b._id));
    expect(found?.kind).toBe('user_question');
    expect(found?.questions?.[0].question).toBe('Which?');
    expect(found?.allowFreeText).toBe(true);

    expect((await db.listAgentPendingActions(conv, { status: 'pending' })).length).toBe(2);
    expect((await db.listExpiredAgentPendingActions(new Date())).map((x) => String(x._id))).toEqual([String(a._id)]);

    const resolved = await db.updateAgentPendingAction(String(a._id), {
      status: 'resolved',
      resolvedAt: new Date(),
      resolvedBy: 'u1',
      resolution: { decision: 'allow', rememberForSession: true },
    });
    expect(resolved?.status).toBe('resolved');
    expect(resolved?.resolution).toEqual({ decision: 'allow', rememberForSession: true });

    // Second resolve loses: it is no longer pending.
    expect(await db.updateAgentPendingAction(String(a._id), { status: 'cancelled' })).toBeNull();
    expect((await db.listExpiredAgentPendingActions(new Date())).length).toBe(0);
  });

  it('stores the conversation runtime fields and the paused snapshot (cleared by a normal save)', async () => {
    const db = getDb();
    const conv = await db.createAgentConversation({ tenantId, projectId, agentKey, createdBy: 'u1' });
    const id = String(conv._id);

    await db.updateAgentConversationRuntime(id, {
      runtimeStatus: 'requires_action',
      stopReason: 'requires_action',
      pendingActionIds: ['act_1', 'act_2'],
      lastEventSeq: 7,
    });
    const reread = await db.findAgentConversationById(id);
    expect(reread?.runtimeStatus).toBe('requires_action');
    expect(reread?.stopReason).toBe('requires_action');
    expect(reread?.pendingActionIds).toEqual(['act_1', 'act_2']);
    expect(reread?.lastEventSeq).toBe(7);

    await db.updateAgentConversationRuntime(id, { runtimeStatus: 'idle', stopReason: 'end_turn', pendingActionIds: [] });
    const idle = await db.findAgentConversationById(id);
    expect(idle?.runtimeStatus).toBe('idle');
    expect(idle?.pendingActionIds ?? []).toEqual([]);

    await db.saveAgentConversationState({
      conversationId: id, tenantId, projectId, agentKey, snapshot: '{"a":1}', pausedSnapshot: '{"paused":true}', messageCount: 2, sizeBytes: 10,
    });
    expect((await db.findAgentConversationState(id))?.pausedSnapshot).toBe('{"paused":true}');
    await db.saveAgentConversationState({
      conversationId: id, tenantId, projectId, agentKey, snapshot: '{"a":2}', messageCount: 3, sizeBytes: 10,
    });
    const cleared = await db.findAgentConversationState(id);
    expect(cleared?.snapshot).toBe('{"a":2}');
    expect(cleared?.pausedSnapshot).toBeUndefined();
  });

  it('adds to the session spend atomically: from no total, up to a floor first, never lowering it, and concurrent adds all land', async () => {
    const db = getDb();
    const conv = await db.createAgentConversation({ tenantId, projectId, agentKey, createdBy: 'u1' });
    const id = String(conv._id);
    const spent = async () => (await db.findAgentConversationById(id))?.spentUsd;

    await db.addAgentConversationSpend(id, { addUsd: 0.25 }); // no total yet: it starts from 0
    expect(await spent()).toBeCloseTo(0.25, 8);

    await db.addAgentConversationSpend(id, { addUsd: 0.5, atLeastUsd: 1 }); // raised to the floor, then the spend added
    expect(await spent()).toBeCloseTo(1.5, 8);

    await db.addAgentConversationSpend(id, { atLeastUsd: 0.1 }); // a floor below the total changes nothing
    await db.addAgentConversationSpend(id, {}); // nothing to do
    await db.addAgentConversationSpend(id, { addUsd: -3 }); // a negative amount is not a refund
    expect(await spent()).toBeCloseTo(1.5, 8);

    // Two turns that planned from the same total (1): neither erases the other.
    await Promise.all(Array.from({ length: 10 }, () => db.addAgentConversationSpend(id, { addUsd: 0.1, atLeastUsd: 1 })));
    expect(await spent()).toBeCloseTo(2.5, 8);

    // It moves nothing but the spend total.
    await db.updateAgentConversationRuntime(id, { runtimeStatus: 'running' });
    await db.addAgentConversationSpend(id, { addUsd: 0.5 });
    expect(await db.findAgentConversationById(id)).toMatchObject({ runtimeStatus: 'running' });
    expect(await spent()).toBeCloseTo(3, 8);
  });

  it('writes the runtime fields conditionally on the owning turn, and says whether it did', async () => {
    const db = getDb();
    const conv = await db.createAgentConversation({ tenantId, projectId, agentKey, createdBy: 'u1' });
    const id = String(conv._id);

    // A session from before owners were recorded accepts a conditional write.
    expect(await db.updateAgentConversationRuntime(id, { runtimeStatus: 'idle', stopReason: 'error' }, { onlyIfTurn: 'any' })).toBe(true);

    // A turn takes the session; its own end lands.
    expect(await db.updateAgentConversationRuntime(id, { runtimeStatus: 'running', runtimeTurnId: 't1' })).toBe(true);
    expect(await db.updateAgentConversationRuntime(id, { runtimeStatus: 'idle', stopReason: 'end_turn' }, { onlyIfTurn: 't1' })).toBe(true);
    expect(await db.findAgentConversationById(id)).toMatchObject({ runtimeStatus: 'idle', stopReason: 'end_turn' });

    // A newer turn took it: the older one's end is refused and changes nothing.
    await db.updateAgentConversationRuntime(id, { runtimeStatus: 'running', runtimeTurnId: 't2' });
    expect(await db.updateAgentConversationRuntime(id, { runtimeStatus: 'idle', stopReason: 'cancelled', lastEventSeq: 99 }, { onlyIfTurn: 't1' })).toBe(false);
    const found = (await db.findAgentConversationById(id))!;
    expect(found).toMatchObject({ runtimeStatus: 'running', stopReason: 'end_turn' });
    expect(found.lastEventSeq).toBeUndefined();
    // The owner marker is internal: no read returns it.
    expect(found).not.toHaveProperty('runtimeTurnId');
    expect((await db.listAgentConversations(agentKey, { projectId }))[0]).not.toHaveProperty('runtimeTurnId');
    expect((await db.listAgentConversationPage({ projectId, limit: 5 }))[0]).not.toHaveProperty('runtimeTurnId');

    // The owner can still write, and a plain (unconditional) write is untouched by the condition.
    expect(await db.updateAgentConversationRuntime(id, { runtimeStatus: 'idle', stopReason: 'end_turn' }, { onlyIfTurn: 't2' })).toBe(true);
    expect(await db.updateAgentConversationRuntime(id, { stopReason: 'error' })).toBe(true);
  });

  it('reads the owning turn on its own: none recorded, then the latest turn; none for an unknown session', async () => {
    const db = getDb();
    const conv = await db.createAgentConversation({ tenantId, projectId, agentKey, createdBy: 'u1' });
    const id = String(conv._id);
    expect(await db.findAgentConversationTurnOwner(id)).toBeNull();

    await db.updateAgentConversationRuntime(id, { runtimeStatus: 'running', runtimeTurnId: 't1' });
    expect(await db.findAgentConversationTurnOwner(id)).toBe('t1');
    await db.updateAgentConversationRuntime(id, { runtimeStatus: 'running', runtimeTurnId: 't2' });
    expect(await db.findAgentConversationTurnOwner(id)).toBe('t2');
    // A write conditional on what was read lands; one conditional on an older read does not.
    expect(await db.updateAgentConversationRuntime(id, { pendingActionIds: ['a'] }, { onlyIfTurn: 't2' })).toBe(true);
    expect(await db.updateAgentConversationRuntime(id, { pendingActionIds: [] }, { onlyIfTurn: 't1' })).toBe(false);
    expect((await db.findAgentConversationById(id))!.pendingActionIds).toEqual(['a']);

    const other = await db.createAgentConversation({ tenantId, projectId, agentKey, createdBy: 'u1' });
    await db.deleteAgentConversation(String(other._id));
    expect(await db.findAgentConversationTurnOwner(String(other._id))).toBeNull();
  });

  it('persists stopReason on a finalized agent run', async () => {
    const db = getDb();
    const conv = `c-${Math.random().toString(36).slice(2, 8)}`;
    const run = await db.createAgentRun({
      mode: 'background', tenantId, tenantDbName: 'x', projectId, agentKey, conversationId: conv, userMessage: 'hi', status: 'queued',
    });
    await db.claimAgentRun(String(run._id), tenantId, 'w1', new Date());
    const done = await db.finalizeAgentRun(String(run._id), tenantId, { status: 'succeeded', stopReason: 'limit', completedAt: new Date() });
    expect(done?.stopReason).toBe('limit');
    expect((await db.getAgentRunById(String(run._id), tenantId, projectId))?.stopReason).toBe('limit');
  });

  it('notes metadata on a running run row without ending it (the portal settles its turn\'s message place there)', async () => {
    const db = getDb();
    const conv = `c-${Math.random().toString(36).slice(2, 8)}`;
    const run = await db.createAgentRun({
      mode: 'sync', tenantId, tenantDbName: 'x', projectId, agentKey, conversationId: conv, userMessage: 'hi', status: 'running', startedAt: new Date(),
    });
    const noted = await db.finalizeAgentRun(String(run._id), tenantId, { metadata: { userMessageIndex: '2', replacesStored: '1' } });
    expect(noted).toMatchObject({ status: 'running', metadata: { userMessageIndex: '2', replacesStored: '1' } });
    await db.finalizeAgentRun(String(run._id), tenantId, { metadata: { userMessageIndex: '2' } });
    const [row] = await db.listAgentRuns({ tenantId, projectId, conversationId: conv, status: ['running'], limit: 5 });
    expect(row?.metadata).toEqual({ userMessageIndex: '2' });
  });

  it('sets a title only while it is still the expected one, and says whether it did', async () => {
    const db = getDb();
    const untitled = await db.createAgentConversation({ tenantId, projectId, agentKey, createdBy: 'u1' });
    const id = String(untitled._id);
    // a title stored in between (a generated one, a rename) is never overwritten by a writer that read none
    expect(await db.setAgentConversationTitleIf(id, 'Trip planning', null)).toBe(true);
    expect(await db.setAgentConversationTitleIf(id, 'plan it', null)).toBe(false);
    expect((await db.findAgentConversationById(id))?.title).toBe('Trip planning');
    expect(await db.setAgentConversationTitleIf(id, 'Renamed', 'Trip planning')).toBe(true);
    expect((await db.findAgentConversationById(id))?.title).toBe('Renamed');

    const named = await db.createAgentConversation({ tenantId, projectId, agentKey, createdBy: 'u1', title: 'New conversation' });
    expect(await db.setAgentConversationTitleIf(String(named._id), 'plan it', null)).toBe(false);
    expect(await db.setAgentConversationTitleIf(String(named._id), 'plan it', 'New conversation')).toBe(true);
    expect((await db.findAgentConversationById(String(named._id)))?.title).toBe('plan it');
  });
});
