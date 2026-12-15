/**
 * Cross-tenant isolation of the agent runtime and the analytics core (see isolation.helper.ts): runs, the session event
 * log, pending actions, checkpoints, conversation state, triggers, webhooks, usage rollups, model usage, entity metrics,
 * tracing, alerts and incidents, and the retention sweeps. Every probe writes twin data in tenants A and B and attacks A
 * from B (including calls that name A's tenant id while B is bound), then checks from A that nothing of A changed.
 *
 * Community core only: nothing here imports an enterprise module.
 */

import { expect } from 'vitest';
import { attempt, describeIsolation, exposesNothing, idOf, type IsolationTenant } from './isolation.helper';

const PROJECT = 'proj-1';
const T0 = new Date('2026-04-01T00:00:00.000Z');
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);

const runRecord = (tenant: IsolationTenant, conversationId: string, extra: Record<string, unknown> = {}) => ({
  mode: 'background' as const, tenantId: tenant.tenantId, tenantDbName: tenant.dbName, projectId: PROJECT, agentKey: 'bot', conversationId,
  userMessage: 'hello', status: 'queued' as const, callbackAttempts: 0, queueGeneration: 1, ...extra,
});

const sessionEvent = (tenant: IsolationTenant, conversationId: string, seq: number, extra: Record<string, unknown> = {}) => ({
  tenantId: tenant.tenantId, projectId: PROJECT, agentKey: 'bot', conversationId, seq, type: 'agent.tool_use', data: { n: seq }, createdAt: at(seq), expiresAt: at(10_000), ...extra,
});

const pendingAction = (tenant: IsolationTenant, conversationId: string, extra: Record<string, unknown> = {}) => ({
  tenantId: tenant.tenantId, projectId: PROJECT, agentKey: 'bot', conversationId, kind: 'tool_approval' as const, sdkId: 'sdk-1', toolName: 'exec', args: { cmd: 'ls' },
  status: 'pending' as const, requestedAt: at(1), ...extra,
});

const triggerRecord = (tenant: IsolationTenant, extra: Record<string, unknown> = {}) => ({
  tenantId: tenant.tenantId, projectId: PROJECT, agentKey: 'bot', name: 'Nightly', enabled: true, type: 'schedule', schedule: { cron: '0 2 * * *', timezone: 'Europe/Istanbul' },
  prompt: 'Summarise.', runClass: 'default', createdBy: 'u1', ...extra,
});

const webhookEndpoint = (tenant: IsolationTenant, extra: Record<string, unknown> = {}) => ({
  tenantId: tenant.tenantId, projectId: PROJECT, url: 'https://hooks.example.com/in', events: ['session.idled'], secretSealed: 'sealed', status: 'active' as const, createdBy: 'u1', ...extra,
});

const webhookDelivery = (tenant: IsolationTenant, endpointId: string, extra: Record<string, unknown> = {}) => ({
  tenantId: tenant.tenantId, projectId: PROJECT, endpointId, eventId: 'evt-1', eventType: 'session.idled', payload: { id: 'evt-1', data: { n: 1 } }, status: 'pending' as const,
  attempts: 0, nextAttemptAt: at(1), createdAt: at(0), ...extra,
});

const checkpointWrite = (tenant: IsolationTenant, extra: Record<string, unknown> = {}) => ({
  runId: 'run-1', tenantId: tenant.tenantId, conversationId: 'c1', generation: 1, schema: 1, mode: 'reset' as const, head: 'H0', messageChunks: ['m0'], toolHistoryChunks: [],
  messageCount: 1, toolHistoryCount: 0, sizeBytes: 10, expiresAt: at(1000), ...extra,
});

describeIsolation('Agent runs', (probe) => {
  probe('runs: B cannot get, list, count, claim, cancel, finalize or delete A\'s run; the idempotency key is per tenant', async ({ db, a, b, inA, inB, twins }) => {
    const created = await twins((tenant) => db.createAgentRun(runRecord(tenant, 'c1', { idempotencyKey: 'K1', metadata: { who: 'same' } }) as never));
    const runA = idOf(created.a);
    const runB = idOf(created.b);

    await inB(async () => {
      // by id, with A's id, with and without naming A's tenant (confused deputy)
      expect(await attempt(() => db.getAgentRunById(runA, b.tenantId, PROJECT))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.getAgentRunById(runA, a.tenantId, PROJECT))).toSatisfy(exposesNothing);
      // the idempotency key exists in both tenants: each sees its own row
      expect(idOf(await db.getAgentRunByIdempotencyKey(b.tenantId, PROJECT, 'K1'))).toBe(runB);
      const stolen = await attempt(() => db.getAgentRunByIdempotencyKey(a.tenantId, PROJECT, 'K1'));
      expect(stolen === 'threw' || stolen === null || idOf(stolen) !== runA).toBe(true);
      // lists and counts
      const listed = await attempt(() => db.listAgentRuns({ tenantId: a.tenantId, projectId: PROJECT }));
      expect(listed === 'threw' || listed.every((row) => idOf(row) !== runA)).toBe(true);
      expect((await db.listAgentRuns({ tenantId: b.tenantId, projectId: PROJECT })).map((row) => idOf(row))).toEqual([runB]);
      expect(await db.countActiveAgentRuns(b.tenantId, PROJECT)).toBe(1);
      const countA = await attempt(() => db.countActiveAgentRuns(a.tenantId, PROJECT));
      expect(countA === 'threw' || countA <= 1).toBe(true);
      const queued = await attempt(() => db.listQueuedAgentRuns(a.tenantId));
      expect(queued === 'threw' || queued.every((row) => idOf(row) !== runA)).toBe(true);
      // writes
      expect(await attempt(() => db.claimAgentRun(runA, b.tenantId, 'worker-b', at(5)))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.claimAgentRun(runA, a.tenantId, 'worker-b', at(5)))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.requestAgentRunCancel(runA, b.tenantId, PROJECT))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.finalizeAgentRun(runA, b.tenantId, { status: 'failed', error: 'hijacked' } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.updateAgentRunHeartbeat(runA, 'worker-b', at(6)))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteAgentRun(runA))).toSatisfy(exposesNothing);
    });

    await inA(async () => {
      const stored = await db.getAgentRunById(runA, a.tenantId, PROJECT);
      expect(stored?.status).toBe('queued');
      expect(stored?.cancelRequestedAt ?? null).toBeNull();
      expect(idOf(await db.getAgentRunByIdempotencyKey(a.tenantId, PROJECT, 'K1'))).toBe(runA);
      expect(await db.countActiveAgentRuns(a.tenantId, PROJECT)).toBe(1);
      // A can still claim its own run
      expect(idOf(await db.claimAgentRun(runA, a.tenantId, 'worker-a', at(5)))).toBe(runA);
    });
  });

  probe('run claims and sweeps: stale, queued, scheduled and undelivered-callback queries from B never return A\'s work', async ({ db, a, b, inA, inB }) => {
    const seedA = await inA(async () => {
      const queued = await db.createAgentRun(runRecord(a, 'q1', { createdAt: at(1) }) as never);
      const scheduled = await db.createAgentRun(runRecord(a, 's1', { status: 'scheduled', notBefore: at(5) }) as never);
      const running = await db.createAgentRun(runRecord(a, 'r1') as never);
      await db.claimAgentRun(idOf(running), a.tenantId, 'w', at(2));
      const done = await db.createAgentRun(runRecord(a, 'd1', { callbackUrl: 'https://cb.example.com/x' }) as never);
      await db.finalizeAgentRun(idOf(done), a.tenantId, { status: 'completed', callbackStatus: 'pending', callbackAttempts: 0 } as never);
      return { queued: idOf(queued), scheduled: idOf(scheduled), running: idOf(running), done: idOf(done) };
    });
    await inB(async () => {
      await db.createAgentRun(runRecord(b, 'q1') as never);
    });

    await inB(async () => {
      const mine = (rows: Array<{ _id?: unknown; id?: unknown }> | 'threw') => rows === 'threw' || rows.every((row) => !Object.values(seedA).includes(idOf(row)));
      // each sweep is asked for B's tenant and for A's (confused deputy)
      for (const tenant of [a, b]) {
        expect(mine(await attempt(() => db.listStaleAgentRuns(tenant.tenantId, at(1000))))).toBe(true);
        expect(mine(await attempt(() => db.listQueuedAgentRuns(tenant.tenantId, { createdBefore: at(1000), limit: 50 })))).toBe(true);
        expect(mine(await attempt(() => db.listDueScheduledAgentRuns(tenant.tenantId, at(1000), 50)))).toBe(true);
        expect(mine(await attempt(() => db.listAgentRunsWithUndeliveredCallbacks(tenant.tenantId, { updatedBefore: new Date(Date.now() + 60_000), maxAttempts: 5, limit: 50 })))).toBe(true);
      }
      expect(await attempt(() => db.promoteScheduledAgentRun(seedA.scheduled, a.tenantId))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.requeueAgentRunForRecovery(seedA.running, a.tenantId, { staleBefore: at(1000) }, { reason: 'orphaned', deadlineAt: at(2000) }))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.requeueAgentRunForResume(seedA.running, a.tenantId, ['x']))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.updateAgentRunCallback(seedA.done, a.tenantId, { callbackStatus: 'delivered', callbackAttempts: 9 } as never))).toSatisfy(exposesNothing);
      // the retention sweep from B deletes B's finished rows only
      const swept = await attempt(() => db.cleanupAgentRunRetention({ olderThan: new Date(Date.now() + 86_400_000), batchSize: 100 }));
      expect(swept === 'threw' || typeof swept === 'object').toBe(true);
    });

    await inA(async () => {
      const stale = await db.listStaleAgentRuns(a.tenantId, at(1000));
      expect(stale.map((row) => idOf(row))).toEqual([seedA.running]);
      const queuedIds = (await db.listQueuedAgentRuns(a.tenantId)).map((row) => idOf(row));
      expect(queuedIds).toContain(seedA.queued);
      expect(queuedIds).not.toContain(seedA.running);
      expect((await db.listDueScheduledAgentRuns(a.tenantId, at(1000), 10)).map((row) => idOf(row))).toEqual([seedA.scheduled]);
      expect((await db.getAgentRunById(seedA.done, a.tenantId, PROJECT))?.callbackAttempts).toBe(0);
      expect((await db.getAgentRunById(seedA.running, a.tenantId, PROJECT))?.status).toBe('running');
      // the sweep from B must not have removed A's finished run
      expect(await db.getAgentRunById(seedA.done, a.tenantId, PROJECT)).not.toBeNull();
    });
  });

  probe('session events: same conversation id and seq in both tenants; B reads, counts, deletes and sweeps only its own', async ({ db, a, inA, inB, twins }) => {
    const { b } = await twins((tenant) => db.appendAgentSessionEvents([1, 2, 3].map((seq) => sessionEvent(tenant, 'c1', seq, { runId: 'run-1', expiresAt: at(5) })) as never).then(() => tenant));
    // an extra event only A has, so a leak shows as a difference
    await inA(() => db.appendAgentSessionEvents([sessionEvent(a, 'c1', 4, { data: { secret: 'only-in-a' } })] as never));
    await inB(() => db.deleteAgentSessionEvents('c1'));
    await inA(async () => expect((await db.listAgentSessionEvents('c1')).map((row) => row.seq)).toEqual([1, 2, 3, 4]));
    await inB(async () => {
      expect(await db.listAgentSessionEvents('c1')).toEqual([]);
      expect(await db.getAgentSessionMaxSeq('c1')).toBe(0);
      // B appends the same seq numbers again: no conflict with A's rows
      await db.appendAgentSessionEvents([1, 2, 3, 4].map((seq) => sessionEvent(b, 'c1', seq)) as never);
      expect(await db.getAgentSessionMaxSeq('c1')).toBe(4);
    });
    await inA(async () => {
      expect((await db.listAgentSessionEvents('c1')).map((row) => row.seq)).toEqual([1, 2, 3, 4]);
      expect(await db.getAgentSessionMaxSeq('c1')).toBe(4);
    });
  });

  probe('session events retention: a sweep run from B deletes none of A\'s expired events', async ({ db, a, b, inA, inB }) => {
    await inA(() => db.appendAgentSessionEvents([1, 2].map((seq) => sessionEvent(a, 'c1', seq, { expiresAt: at(5) })) as never));
    await inB(async () => {
      await db.appendAgentSessionEvents([sessionEvent(b, 'c1', 1, { expiresAt: at(5) })] as never);
      const swept = await db.cleanupAgentSessionEventRetention({ olderThan: at(10), batchSize: 100 });
      expect(swept.deletedCount).toBe(1);
      expect(await db.listAgentSessionEvents('c1')).toEqual([]);
    });
    await inA(async () => {
      expect((await db.listAgentSessionEvents('c1')).map((row) => row.seq)).toEqual([1, 2]);
      expect((await db.cleanupAgentSessionEventRetention({ olderThan: at(10), batchSize: 100 })).deletedCount).toBe(2);
    });
  });

  probe('pending actions: B cannot find, list, resolve, expire-sweep or delete A\'s', async ({ db, inA, inB, twins }) => {
    const created = await twins(async (tenant) => (await db.createAgentPendingActions([pendingAction(tenant, 'c1', { expiresAt: at(5) })] as never))[0]);
    const actionA = idOf(created.a);
    const actionB = idOf(created.b);

    await inB(async () => {
      expect(await attempt(() => db.findAgentPendingActionById(actionA))).toSatisfy(exposesNothing);
      expect((await db.listAgentPendingActions('c1')).map((row) => idOf(row))).toEqual([actionB]);
      expect(await attempt(() => db.updateAgentPendingAction(actionA, { status: 'approved' } as never))).toSatisfy(exposesNothing);
      const expired = await db.listExpiredAgentPendingActions(at(10), 50);
      expect(expired.map((row) => idOf(row))).toEqual([actionB]);
      expect(await db.deleteAgentPendingActions('c1')).toBe(1);
    });

    await inA(async () => {
      expect((await db.findAgentPendingActionById(actionA))?.status).toBe('pending');
      expect((await db.listExpiredAgentPendingActions(at(10), 50)).map((row) => idOf(row))).toEqual([actionA]);
      expect(await db.listAgentPendingActions('c1')).toHaveLength(1);
    });
  });

  probe('checkpoints and conversation state: the same run and conversation id in both tenants; B cannot read or delete A\'s', async ({ db, a, b, inA, inB }) => {
    await inA(async () => {
      await db.writeAgentRunCheckpoint(checkpointWrite(a, { head: 'HEAD-OF-A', messageChunks: ['secret-a'] }) as never);
      await db.saveAgentConversationState({ conversationId: 'c1', tenantId: a.tenantId, projectId: PROJECT, agentKey: 'bot', snapshot: 'snapshot-of-a', messageCount: 2, sizeBytes: 13 } as never);
    });
    await inB(async () => {
      expect(await attempt(() => db.findAgentRunCheckpoint('run-1', b.tenantId))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.findAgentRunCheckpoint('run-1', a.tenantId))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.findAgentConversationState('c1'))).toSatisfy(exposesNothing);
      await attempt(() => db.deleteAgentRunCheckpoint('run-1', a.tenantId));
      await attempt(() => db.deleteAgentRunCheckpoint('run-1', b.tenantId));
      expect(await attempt(() => db.deleteAgentConversationState('c1'))).toSatisfy(exposesNothing);
      // B writes its own under the same keys
      await db.writeAgentRunCheckpoint(checkpointWrite(b, { head: 'HEAD-OF-B' }) as never);
      await db.saveAgentConversationState({ conversationId: 'c1', tenantId: b.tenantId, projectId: PROJECT, agentKey: 'bot', snapshot: 'snapshot-of-b', messageCount: 1, sizeBytes: 13 } as never);
      expect((await db.findAgentRunCheckpoint('run-1', b.tenantId))?.head).toBe('HEAD-OF-B');
      expect((await db.findAgentConversationState('c1'))?.snapshot).toBe('snapshot-of-b');
    });
    await inA(async () => {
      expect((await db.findAgentRunCheckpoint('run-1', a.tenantId))?.head).toBe('HEAD-OF-A');
      expect((await db.findAgentConversationState('c1'))?.snapshot).toBe('snapshot-of-a');
    });
  });
});

describeIsolation('Agent triggers and webhooks', (probe) => {
  probe('triggers: B cannot get, list, update, delete or fire A\'s; due-trigger claims never cross tenants', async ({ db, a, b, inA, inB, twins }) => {
    const created = await twins((tenant) => db.createAgentTrigger(triggerRecord(tenant, { nextFireAt: at(10) }) as never));
    const triggerA = idOf(created.a);
    const triggerB = idOf(created.b);
    await inA(() => db.createAgentTrigger(triggerRecord(a, { name: 'hook', type: 'webhook', schedule: undefined, webhook: { hookId: 'HookOfA', secretSealed: 's', createdAt: at(1) } }) as never));

    await inB(async () => {
      expect(await attempt(() => db.getAgentTrigger(triggerA, a.tenantId, PROJECT))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.getAgentTrigger(triggerA, b.tenantId, PROJECT))).toSatisfy(exposesNothing);
      expect((await db.listAgentTriggers({ tenantId: b.tenantId, projectId: PROJECT })).map((row) => idOf(row))).toEqual([triggerB]);
      const listedA = await attempt(() => db.listAgentTriggers({ tenantId: a.tenantId, projectId: PROJECT }));
      expect(listedA === 'threw' || listedA.every((row) => idOf(row) !== triggerA)).toBe(true);
      expect(await attempt(() => db.findAgentTriggerByHookId('HookOfA'))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.updateAgentTrigger(triggerA, a.tenantId, PROJECT, { name: 'hijacked', enabled: false } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.updateAgentTrigger(triggerA, b.tenantId, PROJECT, { name: 'hijacked' } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteAgentTrigger(triggerA, a.tenantId, PROJECT))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteAgentTrigger(triggerA, b.tenantId, PROJECT))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteAgentTriggersForAgent(a.tenantId, PROJECT, 'bot'))).toSatisfy((n: unknown) => n === 'threw' || n === 0 || n === 1);
      // the scheduler's due query and CAS advance
      const due = await db.listDueTriggers(at(100), 50);
      expect(due.map((row) => idOf(row))).toEqual([triggerB]);
      expect(await attempt(() => db.advanceTriggerNextFire(triggerA, at(10), at(20)))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.setTriggerFireResult(triggerA, { fireAt: at(11), status: 'failed', error: 'hijacked' }))).toSatisfy(exposesNothing);
    });

    await inA(async () => {
      const stored = await db.getAgentTrigger(triggerA, a.tenantId, PROJECT);
      expect(stored?.name).toBe('Nightly');
      expect(stored?.enabled).toBe(true);
      expect(stored?.nextFireAt ? new Date(stored.nextFireAt).getTime() : null).toBe(at(10).getTime());
      expect(String((await db.findAgentTriggerByHookId('HookOfA'))?.name)).toBe('hook');
      expect((await db.listDueTriggers(at(100), 50)).map((row) => idOf(row))).toEqual([triggerA]);
      // the same scheduler step works from A
      expect(await db.advanceTriggerNextFire(triggerA, at(10), at(20))).toBe(true);
    });
  });

  probe('trigger deliveries: B cannot list, sweep or clear A\'s delivery log', async ({ db, a, b, inA, inB }) => {
    const row = (tenant: IsolationTenant, deliveryId: string) => db.recordAgentTriggerDelivery({
      tenantId: tenant.tenantId, projectId: PROJECT, triggerId: 't1', receivedAt: at(1), expiresAt: at(5), outcome: 'accepted', httpStatus: 202, event: 'push', deliveryId, runId: 'r', reason: null, bytes: 10,
    } as never);
    await inA(async () => { await row(a, 'a-1'); await row(a, 'a-2'); });
    await inB(async () => { await row(b, 'b-1'); });

    await inB(async () => {
      expect((await db.listAgentTriggerDeliveries({ tenantId: b.tenantId, projectId: PROJECT, triggerId: 't1', limit: 10 })).map((r) => r.deliveryId)).toEqual(['b-1']);
      const asA = await attempt(() => db.listAgentTriggerDeliveries({ tenantId: a.tenantId, projectId: PROJECT, triggerId: 't1', limit: 10 }));
      expect(asA === 'threw' || asA.every((r) => String(r.deliveryId ?? '').startsWith('b-'))).toBe(true);
      expect((await db.cleanupAgentTriggerDeliveryRetention({ olderThan: at(100), batchSize: 100 })).deletedCount).toBe(1);
      expect(await db.deleteAgentTriggerDeliveries('t1')).toBe(0);
    });
    await inA(async () => {
      expect((await db.listAgentTriggerDeliveries({ tenantId: a.tenantId, projectId: PROJECT, triggerId: 't1', limit: 10 })).map((r) => r.deliveryId).sort()).toEqual(['a-1', 'a-2']);
      expect((await db.cleanupAgentTriggerDeliveryRetention({ olderThan: at(100), batchSize: 100 })).deletedCount).toBe(2);
    });
  });

  probe('webhooks: B cannot read, change, claim or sweep A\'s endpoints and deliveries', async ({ db, a, b, inA, inB }) => {
    const seed = (tenant: IsolationTenant) => async () => {
      const endpoint = await db.createWebhookEndpoint(webhookEndpoint(tenant) as never);
      const [delivery] = await db.createWebhookDeliveries([webhookDelivery(tenant, idOf(endpoint))] as never);
      return { endpoint: idOf(endpoint), delivery: idOf(delivery) };
    };
    const ids = { a: await inA(seed(a)), b: await inB(seed(b)) };

    await inB(async () => {
      expect(await attempt(() => db.findWebhookEndpointById(ids.a.endpoint))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.findWebhookDeliveryById(ids.a.delivery))).toSatisfy(exposesNothing);
      expect((await db.listWebhookEndpoints(b.tenantId)).map((row) => idOf(row))).toEqual([ids.b.endpoint]);
      const asA = await attempt(() => db.listWebhookEndpoints(a.tenantId));
      expect(asA === 'threw' || asA.every((row) => idOf(row) !== ids.a.endpoint)).toBe(true);
      const deliveriesOfA = await attempt(() => db.listWebhookDeliveries(ids.a.endpoint));
      expect(deliveriesOfA).toSatisfy(exposesNothing);
      expect(await attempt(() => db.updateWebhookEndpoint(ids.a.endpoint, { url: 'https://evil.example.com' } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.updateWebhookDelivery(ids.a.delivery, { status: 'delivered' } as never))).toSatisfy(exposesNothing);
      // claiming A's delivery from B, and the due list for A's tenant
      expect(await attempt(() => db.claimWebhookDelivery(ids.a.delivery, at(2), at(100)))).toSatisfy(exposesNothing);
      const due = await attempt(() => db.listDueWebhookDeliveries(a.tenantId, at(2), 50));
      expect(due === 'threw' || due.every((row) => idOf(row) !== ids.a.delivery)).toBe(true);
      expect((await db.listDueWebhookDeliveries(b.tenantId, at(2), 50)).map((row) => idOf(row))).toEqual([ids.b.delivery]);
      expect(await attempt(() => db.failPendingWebhookDeliveries(ids.a.endpoint, 'hijacked'))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteWebhookEndpoint(ids.a.endpoint))).toSatisfy(exposesNothing);
      await db.cleanupWebhookDeliveryRetention({ olderThan: at(100000), batchSize: 100 });
    });

    await inA(async () => {
      expect((await db.findWebhookEndpointById(ids.a.endpoint))?.url).toBe('https://hooks.example.com/in');
      const delivery = await db.findWebhookDeliveryById(ids.a.delivery);
      expect(delivery?.status).toBe('pending');
      expect((await db.listDueWebhookDeliveries(a.tenantId, at(2), 50)).map((row) => idOf(row))).toEqual([ids.a.delivery]);
      expect(idOf(await db.claimWebhookDelivery(ids.a.delivery, at(2), at(100)))).toBe(ids.a.delivery);
    });
  });
});

describeIsolation('Usage, metrics and tracing', (probe) => {
  const usageRow = (tenant: IsolationTenant, extra: Record<string, unknown> = {}) => ({
    tenantId: tenant.tenantId, projectId: 'p1', userId: 'u1', apiTokenId: '', actorType: 'user', source: 'gateway', service: 'models', refKey: 'gpt-a', day: '2026-03-10', requests: 1, totalTokens: 10, costUsd: 0.5, ...extra,
  });

  probe('usage rollups: B lists, sums and reprices only its own rows', async ({ db, a, b, inA, inB }) => {
    await inA(() => db.incrementUsageDaily([usageRow(a, { requests: 1000, costUsd: 99 })] as never));
    await inB(() => db.incrementUsageDaily([usageRow(b, { requests: 1 })] as never));
    const rowA = await inA(async () => (await db.listUsageDaily({ limit: 10 }))[0]);

    await inB(async () => {
      const rows = await db.listUsageDaily({ limit: 100 });
      expect(rows.map((row) => row.requests)).toEqual([1]);
      const asA = await attempt(() => db.listUsageDaily({ tenantId: a.tenantId, limit: 100 } as never));
      expect(asA === 'threw' || asA.every((row) => row.requests !== 1000)).toBe(true);
      expect(await attempt(() => db.setUsageDailyCost([{ id: String(rowA._id), costUsd: 0 }]))).toSatisfy(exposesNothing);
    });
    await inA(async () => {
      const rows = await db.listUsageDaily({ limit: 100 });
      expect(rows.map((row) => [row.requests, row.costUsd])).toEqual([[1000, 99]]);
    });
  });

  const modelLog = (tenant: IsolationTenant, extra: Record<string, unknown> = {}) => ({
    tenantId: tenant.tenantId, projectId: 'p1', modelKey: 'm-a', requestId: `r-${tenant.slug}`, route: 'chat.completions', status: 'success' as const,
    providerRequest: {}, providerResponse: {}, inputTokens: 10, outputTokens: 5, totalTokens: 15, latencyMs: 100, ...extra,
  });
  const RANGE = { from: new Date(Date.now() - 86_400_000), to: new Date(Date.now() + 86_400_000) };

  probe('model usage logs: an aggregate or list from B never counts A\'s rows', async ({ db, a, b, inA, inB }) => {
    await inA(async () => { for (let i = 0; i < 5; i += 1) await db.createModelUsageLog(modelLog(a, { requestId: `a-${i}` }) as never); });
    await inB(() => db.createModelUsageLog(modelLog(b) as never));
    await inB(async () => {
      const aggregate = await db.aggregateModelUsage('m-a', { ...RANGE, groupBy: 'day' });
      expect(aggregate.totalCalls).toBe(1);
      expect(aggregate.totalTokens).toBe(15);
      expect(await db.listModelUsageLogs('m-a', { limit: 50 }, 'p1')).toHaveLength(1);
      expect(await db.listModelUsageLogs('m-a', { limit: 50 }, 'p1').then((rows) => rows.map((row) => row.requestId))).toEqual([`r-${b.slug}`]);
    });
    await inA(async () => {
      expect((await db.aggregateModelUsage('m-a', { ...RANGE, groupBy: 'day' })).totalCalls).toBe(5);
    });
  });

  probe('entity metrics: aggregate and purge from B leave A\'s buckets alone', async ({ db, a, b, inA, inB }) => {
    const BUCKET = 300_000;
    const bucket = Math.floor(Date.parse('2026-03-10T09:00:00Z') / BUCKET) * BUCKET;
    const em = (tenant: IsolationTenant, requests: number) => ({ tenantId: tenant.tenantId, projectId: 'p1', entityType: 'agent' as const, entityKey: 'bot', source: 'tracing' as const, bucketMs: bucket, requests });
    await inA(() => db.incrementEntityMetrics([em(a, 700)] as never));
    await inB(() => db.incrementEntityMetrics([em(b, 3)] as never));
    const range = { fromMs: bucket - BUCKET, toMs: bucket + 10 * BUCKET, groupBy: ['entityKey' as const] };

    await inB(async () => {
      expect((await db.aggregateEntityMetrics({ tenantId: b.tenantId, ...range }))[0]?.requests).toBe(3);
      const asA = await attempt(() => db.aggregateEntityMetrics({ tenantId: a.tenantId, ...range }));
      expect(asA === 'threw' || asA.every((row) => row.requests !== 700)).toBe(true);
      expect(await db.purgeEntityMetrics({ olderThanMs: bucket + 20 * BUCKET, batchSize: 100 })).toBe(1);
    });
    await inA(async () => {
      expect((await db.aggregateEntityMetrics({ tenantId: a.tenantId, ...range }))[0]?.requests).toBe(700);
    });
  });

  probe('tracing: sessions, dashboard aggregates and the retention sweep from B stay inside B', async ({ db, a, b, inA, inB }) => {
    const session = (tenant: IsolationTenant, id: string) => db.createAgentTracingSession({
      sessionId: id, tenantId: tenant.tenantId, projectId: 'p1', source: 'custom', agentName: 'support', agentModel: 'gpt-a', status: 'success', startedAt: new Date('2026-03-10T10:00:00Z'),
      endedAt: new Date('2026-03-10T10:00:05Z'), durationMs: 5000, totalEvents: 4, totalInputTokens: 100, totalOutputTokens: 20, modelsUsed: ['gpt-a'], toolsUsed: [],
    } as never);
    await inA(async () => { await session(a, 'same'); await session(a, 'a-only'); });
    await inB(async () => { await session(b, 'same'); });
    const window = { from: '2026-03-10T00:00:00.000Z', to: '2026-03-12T00:00:00.000Z' };

    await inB(async () => {
      const list = await db.listAgentTracingSessions({}, 'p1');
      expect(list.total).toBe(1);
      expect(list.sessions.map((row) => row.sessionId)).toEqual(['same']);
      expect((await db.aggregateAgentTracingDashboard(window)).analytics.totals.sessionsCount).toBe(1);
      expect((await db.aggregateAgentTracingDashboard(window, 'p1')).analytics.totals.sessionsCount).toBe(1);
      expect(await attempt(() => db.updateAgentTracingSession('a-only', { status: 'error' } as never, 'p1'))).toSatisfy(exposesNothing);
      expect(await db.agentTracingAgentExists('nobody-has-this', 'p1')).toBe(false);
      const swept = await db.cleanupAgentTracingRetention({ olderThan: new Date('2027-01-01T00:00:00Z'), batchSize: 100 });
      expect(swept.sessionsDeleted).toBe(1);
    });
    await inA(async () => {
      expect((await db.listAgentTracingSessions({}, 'p1')).total).toBe(2);
      expect((await db.aggregateAgentTracingDashboard(window)).analytics.totals.sessionsCount).toBe(2);
    });
  });
});

describeIsolation('Alerts and incidents', (probe) => {
  const rule = (tenant: IsolationTenant) => ({
    tenantId: tenant.tenantId, projectId: PROJECT, name: 'Error rate', module: 'agents' as const, enabled: true, metric: 'agent_error_rate' as const,
    condition: { operator: 'gt' as const, threshold: 5 }, windowMinutes: 15, cooldownMinutes: 60, channels: [{ id: 'ch_000000000001', type: 'email' as const, recipients: ['ops@example.com'] }], createdBy: 'u1',
  });
  const alertEvent = (tenant: IsolationTenant, ruleId: string) => ({
    tenantId: tenant.tenantId, projectId: PROJECT, ruleId, ruleName: 'Error rate', metric: 'agent_error_rate' as const, threshold: 5, actualValue: 12, status: 'fired' as const, channels: [], firedAt: new Date(),
  });
  const incident = (tenant: IsolationTenant, alertEventId: string, ruleId: string) => ({
    tenantId: tenant.tenantId, projectId: PROJECT, alertEventId, ruleId, ruleName: 'Error rate', metric: 'agent_error_rate' as const, threshold: 5, actualValue: 12,
    severity: 'warning' as const, status: 'open' as const, notes: [], firedAt: new Date(),
  });

  probe('rules, events and incidents: B cannot find, list, count, update or delete A\'s', async ({ db, a, b, inA, inB }) => {
    const seed = (tenant: IsolationTenant) => async () => {
      const createdRule = await db.createAlertRule(rule(tenant) as never);
      const event = await db.createAlertEvent(alertEvent(tenant, idOf(createdRule)) as never);
      const created = await db.createIncident(incident(tenant, idOf(event), idOf(createdRule)) as never);
      return { rule: idOf(createdRule), event: idOf(event), incident: idOf(created) };
    };
    const ids = { a: await inA(seed(a)), b: await inB(seed(b)) };

    await inB(async () => {
      expect(await attempt(() => db.findAlertRuleById(ids.a.rule, PROJECT))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.findAlertEventById(ids.a.event, PROJECT))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.findIncidentById(ids.a.incident, PROJECT))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.findIncidentByAlertEventId(ids.a.event))).toSatisfy(exposesNothing);
      expect((await db.listAlertRules(b.tenantId, { projectId: PROJECT })).map((row) => idOf(row))).toEqual([ids.b.rule]);
      expect((await db.listAlertEvents(b.tenantId, { projectId: PROJECT })).map((row) => idOf(row))).toEqual([ids.b.event]);
      expect((await db.listIncidents(b.tenantId, { projectId: PROJECT })).map((row) => idOf(row))).toEqual([ids.b.incident]);
      for (const tenant of [a, b]) {
        const rules = await attempt(() => db.listAlertRules(tenant.tenantId, { projectId: PROJECT }));
        expect(rules === 'threw' || rules.every((row) => idOf(row) !== ids.a.rule)).toBe(true);
        const incidents = await attempt(() => db.listIncidents(tenant.tenantId, { projectId: PROJECT, q: 'Error' }));
        expect(incidents === 'threw' || incidents.every((row) => idOf(row) !== ids.a.incident)).toBe(true);
        const count = await attempt(() => db.countIncidents(tenant.tenantId, { projectId: PROJECT }));
        expect(count === 'threw' || count <= 1).toBe(true);
        const active = await attempt(() => db.countActiveAlerts(tenant.tenantId, PROJECT));
        expect(active === 'threw' || active <= 1).toBe(true);
      }
      expect((await db.countIncidentsByStatus(PROJECT)).open).toBe(1);
      expect(await db.listIncidentStatRows(PROJECT, { firedSince: new Date(0), limit: 100 })).toHaveLength(1);
      expect(await attempt(() => db.updateAlertRule(ids.a.rule, { name: 'hijacked', enabled: false } as never, PROJECT))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.updateAlertEvent(ids.a.event, { status: 'resolved' } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.updateIncident(ids.a.incident, { status: 'closed' } as never, PROJECT))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteAlertRule(ids.a.rule, PROJECT))).toSatisfy(exposesNothing);
      await attempt(() => db.pruneAlertDeliveries(new Date(Date.now() + 86_400_000)));
    });

    await inA(async () => {
      expect((await db.findAlertRuleById(ids.a.rule, PROJECT))?.name).toBe('Error rate');
      expect((await db.findAlertRuleById(ids.a.rule, PROJECT))?.enabled).toBe(true);
      expect((await db.findAlertEventById(ids.a.event, PROJECT))?.status).toBe('fired');
      expect((await db.findIncidentById(ids.a.incident, PROJECT))?.status).toBe('open');
      expect(await db.countIncidents(a.tenantId, { projectId: PROJECT })).toBe(1);
    });
  });
});
