/**
 * Session event observers: the registry (register, replace by name, unregister,
 * order, error isolation) and the event writer's call of it (once per stored
 * batch, with the right scope; not without a tenantDbName or when nothing was
 * stored). The turn's idle events carry the `trigger` of the turn.
 */

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('@/lib/services/webhooks/webhookService', () => ({ publishWebhookEvent: vi.fn().mockResolvedValue({ eventId: null, deliveries: 0 }) }));
const logged = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('@/lib/core/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: logged.warn, error: vi.fn() }),
}));
vi.mock('@/lib/database', () => ({ getDatabase: vi.fn() }));

import {
  notifySessionEventObservers,
  OBSERVER_TIMEOUT_MS,
  registerSessionEventObserver,
  type SessionEventObserver,
  type SessionEventObserverRow,
  type SessionEventObserverScope,
} from '@/lib/services/agents/sessionEventObservers';
import { createSessionEventWriter } from '@/lib/services/agents/sessionEvents';
import { startSessionTurnEvents } from '@/lib/services/agents/sessionTurnEvents';

const scope: SessionEventObserverScope = {
  tenantDbName: 'tenant_acme', tenantId: 't-1', projectId: 'p-1', agentKey: 'bot', conversationId: 'conv-1',
};
const row = (seq: number, type = 'agent.message'): SessionEventObserverRow => ({ seq, type, data: {}, createdAt: new Date(0) });

const unregister: Array<() => void> = [];
const register = (name: string, observer: Parameters<typeof registerSessionEventObserver>[1]) => {
  const off = registerSessionEventObserver(name, observer);
  unregister.push(off);
  return off;
};

afterEach(() => {
  while (unregister.length) unregister.pop()!();
});

describe('session event observer registry', () => {
  it('gives observers frozen copies with only the declared fields, sharing data', async () => {
    const data = { big: 'payload' };
    const stored = { seq: 1, type: 'agent.message', data, createdAt: new Date(0), extra: 'internal' } as unknown as SessionEventObserverRow;
    let got: readonly SessionEventObserverRow[] = [];
    register('a', (rows) => { got = rows; });
    await notifySessionEventObservers([stored], scope);
    expect(got[0]).not.toBe(stored);
    expect(Object.keys(got[0]).sort()).toEqual(['createdAt', 'data', 'runId', 'seq', 'type']);
    expect(Object.isFrozen(got[0])).toBe(true);
    expect(Object.isFrozen(got)).toBe(true);
    expect(got[0].data).toBe(data);
  });

  it('keeps registration order when a name is replaced', async () => {
    const order: string[] = [];
    register('one', () => { order.push('one-old'); });
    register('two', () => { order.push('two'); });
    register('one', () => { order.push('one-new'); });
    await notifySessionEventObservers([row(1)], scope);
    expect(order).toEqual(['one-new', 'two']);
  });

  it('shares one registry across module instances', async () => {
    const seenA = vi.fn();
    register('shared', seenA);
    vi.resetModules();
    const fresh = await import('@/lib/services/agents/sessionEventObservers');
    await fresh.notifySessionEventObservers([row(1)], scope);
    expect(seenA).toHaveBeenCalledTimes(1);
    const seenB = vi.fn();
    const off = fresh.registerSessionEventObserver('from-fresh', seenB);
    unregister.push(off);
    await notifySessionEventObservers([row(1)], scope);
    expect(seenB).toHaveBeenCalledTimes(1);
  });

  it('logs a failure with only the observer, conversationId and error keys', async () => {
    logged.warn.mockClear();
    register('bad', () => { throw new Error('secret detail'); });
    await notifySessionEventObservers([row(1)], scope);
    const calls = logged.warn.mock.calls.filter((c) => String(c[0]).includes('observer'));
    expect(calls).toHaveLength(1);
    expect(Object.keys(calls[0][1] as object).sort()).toEqual(['conversationId', 'error', 'observer']);
  });

  it('calls a registered observer with the rows and the scope', async () => {
    const seen = vi.fn<SessionEventObserver>();
    register('a', seen);
    await notifySessionEventObservers([row(1)], scope);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(seen).toHaveBeenCalledWith([row(1)], scope);
  });

  it('calls observers in registration order, awaiting each', async () => {
    const order: string[] = [];
    register('first', async () => { await Promise.resolve(); order.push('first'); });
    register('second', () => { order.push('second'); });
    register('third', () => { order.push('third'); });
    await notifySessionEventObservers([row(1)], scope);
    expect(order).toEqual(['first', 'second', 'third']);
  });

  it('registering a name again replaces the earlier observer', async () => {
    const old = vi.fn();
    const next = vi.fn();
    register('dup', old);
    register('dup', next);
    await notifySessionEventObservers([row(1)], scope);
    expect(old).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('unregister removes the observer, and a stale unregister does not remove a newer one', async () => {
    const a = vi.fn();
    const offA = register('x', a);
    offA();
    await notifySessionEventObservers([row(1)], scope);
    expect(a).not.toHaveBeenCalled();

    const old = vi.fn();
    const newer = vi.fn();
    const offOld = register('y', old);
    register('y', newer);
    offOld();
    await notifySessionEventObservers([row(1)], scope);
    expect(newer).toHaveBeenCalledTimes(1);
  });

  it('a throwing or rejecting observer does not stop the next, and notify never throws', async () => {
    const after = vi.fn();
    register('sync-throw', () => { throw new Error('boom'); });
    register('async-reject', async () => { throw new Error('later'); });
    register('after', after);
    await expect(notifySessionEventObservers([row(1)], scope)).resolves.toBeUndefined();
    expect(after).toHaveBeenCalledTimes(1);
  });

  it('does nothing without observers or rows', async () => {
    const seen = vi.fn<SessionEventObserver>();
    register('a', seen);
    await notifySessionEventObservers([], scope);
    expect(seen).not.toHaveBeenCalled();
    unregister.pop()!();
    await expect(notifySessionEventObservers([row(1)], scope)).resolves.toBeUndefined();
  });
});

function fakeDb(opts: { failAppend?: boolean } = {}) {
  const appended: Array<{ seq: number; type: string; data: Record<string, unknown> }> = [];
  return {
    appended,
    appendAgentSessionEvents: vi.fn(async (events: Array<{ seq: number; type: string; data: Record<string, unknown> }>) => {
      if (opts.failAppend) throw new Error('events table gone');
      appended.push(...events);
    }),
    getAgentSessionMaxSeq: vi.fn(async () => 0),
    updateAgentConversationRuntime: vi.fn(async () => undefined),
  };
}

describe('session event writer and observers', () => {
  const ids = { tenantId: 't-1', projectId: 'p-1', agentKey: 'bot', conversationId: 'conv-1' };
  let seen: Mock<SessionEventObserver>;
  beforeEach(() => {
    seen = vi.fn<SessionEventObserver>();
    register('spy', seen);
  });

  it('notifies once per stored batch with the scope, after the rows are stored', async () => {
    const db = fakeDb();
    const storedWhenCalled: number[] = [];
    seen.mockImplementation(() => { storedWhenCalled.push(db.appended.length); });
    const writer = createSessionEventWriter({ db, ...ids, tenantDbName: 'tenant_acme', runId: 'run-9' });
    writer.emit('agent.message', { content: 'hi' });
    writer.emit('session.status_idle', { stopReason: 'end_turn' });
    await writer.close();

    expect(seen).toHaveBeenCalledTimes(1);
    expect(storedWhenCalled).toEqual([2]);
    const [rows, calledScope] = seen.mock.calls[0] as [SessionEventObserverRow[], SessionEventObserverScope];
    expect(rows.map((r) => [r.seq, r.type])).toEqual([[1, 'agent.message'], [2, 'session.status_idle']]);
    expect(rows[0].createdAt).toBeInstanceOf(Date);
    expect(calledScope).toEqual({ tenantDbName: 'tenant_acme', ...ids, runId: 'run-9' });
  });

  it('leaves runId out of the scope when the writer has none', async () => {
    const writer = createSessionEventWriter({ db: fakeDb(), ...ids, tenantDbName: 'tenant_acme' });
    writer.emit('agent.message', { content: 'hi' });
    await writer.close();
    expect(seen.mock.calls[0][1]).toEqual({ tenantDbName: 'tenant_acme', ...ids });
  });

  it('does not notify without a tenantDbName', async () => {
    const writer = createSessionEventWriter({ db: fakeDb(), ...ids });
    writer.emit('session.status_idle', { stopReason: 'end_turn' });
    await writer.close();
    expect(seen).not.toHaveBeenCalled();
  });

  it('does not notify when nothing was stored', async () => {
    const writer = createSessionEventWriter({ db: fakeDb({ failAppend: true }), ...ids, tenantDbName: 'tenant_acme' });
    writer.emit('session.status_idle', { stopReason: 'end_turn' });
    await expect(writer.close()).resolves.toBeUndefined();
    expect(seen).not.toHaveBeenCalled();
  });

  it('a failing observer does not fail the write', async () => {
    seen.mockRejectedValue(new Error('observer down'));
    const db = fakeDb();
    const writer = createSessionEventWriter({ db, ...ids, tenantDbName: 'tenant_acme' });
    writer.emit('session.status_idle', { stopReason: 'end_turn' });
    await expect(writer.close()).resolves.toBeUndefined();
    expect(db.appended).toHaveLength(1);
  });
});

describe('a never-settling observer', () => {
  const ids = { tenantId: 't-1', projectId: 'p-1', agentKey: 'bot', conversationId: 'conv-1' };
  afterEach(() => { vi.useRealTimers(); });

  it('is abandoned after the time limit: close() resolves, later batches are stored and observed', async () => {
    vi.useFakeTimers();
    const later = vi.fn<SessionEventObserver>();
    register('hang', () => new Promise<void>(() => undefined));
    register('later', later);
    const db = fakeDb();
    const writer = createSessionEventWriter({ db, ...ids, tenantDbName: 'tenant_acme' });
    writer.emit('agent.message', { content: 'one' });
    const first = writer.flush();
    await vi.advanceTimersByTimeAsync(OBSERVER_TIMEOUT_MS + 10);
    await first;
    writer.emit('session.status_idle', { stopReason: 'end_turn' });
    const closed = writer.close();
    await vi.advanceTimersByTimeAsync(OBSERVER_TIMEOUT_MS + 10);
    await expect(closed).resolves.toBeUndefined();
    expect(db.appended.map((e) => e.type)).toEqual(['agent.message', 'session.status_idle']);
    expect(later).toHaveBeenCalledTimes(2);
  });
});

describe('the idle event of a turn', () => {
  const ids = { tenantId: 't-1', projectId: 'p-1', agentKey: 'bot', conversationId: 'conv-1' };
  const idleOf = (db: ReturnType<typeof fakeDb>) => db.appended.find((e) => e.type === 'session.status_idle')?.data;

  it.each(['message', 'resume', 'timeout', 'reminder'] as const)('carries trigger %s when the turn finishes', async (trigger) => {
    const db = fakeDb();
    const events = startSessionTurnEvents({ db, ...ids, userMessage: 'hi', trigger });
    await events.finish({ stopReason: 'end_turn', content: 'done' });
    expect(idleOf(db)).toMatchObject({ stopReason: 'end_turn', trigger });
  });

  it('carries the trigger when the turn fails', async () => {
    const db = fakeDb();
    const events = startSessionTurnEvents({ db, ...ids, userMessage: 'hi', trigger: 'reminder' });
    await events.fail(new Error('boom'));
    expect(idleOf(db)).toMatchObject({ stopReason: 'error', trigger: 'reminder' });
  });
});
