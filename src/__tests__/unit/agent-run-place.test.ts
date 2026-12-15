/**
 * Where a run executes: the model call that produced the answer (kept as `producedBy`), the place told live
 * while the run goes (`onRunPlace`), and the person's device a Cowork call ran on (kept on its step, told with the call).
 */

import { describe, expect, it, vi } from 'vitest';

import type { AgentInvokeResult } from '@cognipeer/agent-sdk';

import {
  answerSourceOf,
  coworkDeviceLookup,
  coworkDispatchLookup,
  createRunPlaceTracker,
  runPlaceOf,
  type AgentRunPlace,
} from '@/lib/services/agents/agentRunPlace';
import { extractPlaygroundSteps } from '@/lib/services/agents/agentPlaygroundSteps';
import { __testables, type AgentToolCallEvent } from '@/lib/services/agents/agentService';
import { createTurnFlowTracker } from '@/lib/services/agents/turnFlowTracker';

const { createTurnFlowSink } = __testables;

const onDevice = { modelKey: 'on-device', providerKey: 'device', served: { route: 'device' as const, deviceId: 'dev-1', deviceName: 'Ayşe\'s MacBook', ownerUserId: 'u1', attempt: 1 } };
const fallback = { modelKey: 'cloud', providerKey: 'prov-cloud', served: { route: 'fallback' as const, forModelKey: 'on-device', reason: 'offline' } };
const plain = { modelKey: 'gpt', providerKey: 'prov-gpt' };

describe('answerSourceOf', () => {
  it('keeps the concrete model, and whose device answered (id and name, never the owner or the attempt)', () => {
    expect(answerSourceOf(onDevice)).toEqual({ modelKey: 'on-device', providerKey: 'device', route: 'device', device: { id: 'dev-1', name: 'Ayşe\'s MacBook' } });
  });

  it('a fallback names the model that answered and the device model it stood in for', () => {
    expect(answerSourceOf(fallback)).toEqual({ modelKey: 'cloud', providerKey: 'prov-cloud', route: 'fallback', forModelKey: 'on-device' });
  });

  it('any other model is just the model; no call is no source', () => {
    expect(answerSourceOf(plain)).toEqual({ modelKey: 'gpt', providerKey: 'prov-gpt', route: 'model' });
    expect(answerSourceOf(undefined)).toBeUndefined();
  });
});

describe('runPlaceOf', () => {
  it('only a personal-device model has a place to tell', () => {
    expect(runPlaceOf(onDevice)).toEqual({ onDevice: true, deviceName: 'Ayşe\'s MacBook' });
    expect(runPlaceOf(fallback)).toEqual({ onDevice: false });
    expect(runPlaceOf(plain)).toBeUndefined();
  });
});

describe('createRunPlaceTracker', () => {
  it('tells the place once per change (a device try, then its fallback), and the answer is the last call\'s', () => {
    const told: AgentRunPlace[] = [];
    const tracker = createRunPlaceTracker((place) => told.push(place));
    tracker.noteModelCall(onDevice);
    tracker.noteModelCall(onDevice); // the next step of the loop, same device
    tracker.noteModelCall(fallback);
    tracker.noteModelCall(fallback);
    expect(told).toEqual([{ onDevice: true, deviceName: 'Ayşe\'s MacBook' }, { onDevice: false }]);
    expect(tracker.answerSource()).toMatchObject({ route: 'fallback', modelKey: 'cloud' });
  });

  it('a Dynamic LLM that moves from a device child to a hosted one says the device no longer answers (once)', () => {
    const told: AgentRunPlace[] = [];
    const tracker = createRunPlaceTracker((place) => told.push(place));
    tracker.noteModelCall(onDevice);
    tracker.noteModelCall(plain); // the next main-loop call picked an ordinary hosted child
    tracker.noteModelCall(plain);
    expect(told).toEqual([{ onDevice: true, deviceName: 'Ayşe\'s MacBook' }, { onDevice: false }]);
    expect(tracker.answerSource()).toEqual({ modelKey: 'gpt', providerKey: 'prov-gpt', route: 'model' });
    // back on the device: said again
    tracker.noteModelCall(onDevice);
    expect(told.at(-1)).toEqual({ onDevice: true, deviceName: 'Ayşe\'s MacBook' });
    // after a fallback, an ordinary child adds nothing: the device was already said to be gone
    tracker.noteModelCall(fallback);
    tracker.noteModelCall(plain);
    expect(told).toHaveLength(4);
  });

  it('tells nothing for a model that never runs on a device, and still knows what answered', () => {
    const onRunPlace = vi.fn();
    const tracker = createRunPlaceTracker(onRunPlace);
    tracker.noteModelCall(plain);
    expect(onRunPlace).not.toHaveBeenCalled();
    expect(tracker.answerSource()).toEqual({ modelKey: 'gpt', providerKey: 'prov-gpt', route: 'model' });
  });

  it('a callback that throws never breaks the run: the error is handed over and the call is still recorded', () => {
    const onError = vi.fn();
    const tracker = createRunPlaceTracker(() => { throw new Error('caller bug'); }, onError);
    expect(() => tracker.noteModelCall(onDevice)).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(tracker.answerSource()).toMatchObject({ route: 'device' });
  });

  it('without a callback it only records; a run with no model call has no source', () => {
    expect(createRunPlaceTracker().answerSource()).toBeUndefined();
    const tracker = createRunPlaceTracker();
    tracker.noteModelCall(onDevice);
    expect(tracker.answerSource()).toMatchObject({ route: 'device', device: { id: 'dev-1' } });
  });
});

describe('coworkDeviceLookup / coworkDispatchLookup', () => {
  const cowork = { tools: [{ name: 'cowork_read_file' }, { name: 'cowork_run_command' }], device: { id: 'dev-1', name: 'MacBook' } };

  it('names the device for the run\'s Cowork tools only', () => {
    const deviceOf = coworkDeviceLookup(cowork)!;
    expect(deviceOf('cowork_read_file')).toEqual({ id: 'dev-1', name: 'MacBook' });
    expect(deviceOf('web_search')).toBeUndefined();
  });

  it('no Cowork tools (none offered, or the device withheld) names nothing', () => {
    expect(coworkDeviceLookup(null)).toBeUndefined();
    expect(coworkDeviceLookup({ tools: [], device: { id: 'dev-1', name: 'MacBook' } })).toBeUndefined();
    expect(coworkDeviceLookup({ tools: cowork.tools })).toBeUndefined();
  });

  it('a stored step names the device only for a call the run really sent there', () => {
    const sent = new Set(['c-sent']);
    const ranOn = coworkDispatchLookup({ ...cowork, wasDispatched: (callId) => sent.has(callId) })!;
    expect(ranOn('cowork_read_file', 'c-sent')).toEqual({ id: 'dev-1', name: 'MacBook' });
    expect(ranOn('cowork_read_file', 'c-refused')).toBeUndefined();
    expect(ranOn('cowork_read_file', undefined)).toBeUndefined();
    expect(ranOn('web_search', 'c-sent')).toBeUndefined();
    // without the dispatch record nothing is claimed
    expect(coworkDispatchLookup(cowork)).toBeUndefined();
    expect(coworkDispatchLookup(null)).toBeUndefined();
  });
});

describe('extractPlaygroundSteps: the device a Cowork call ran on', () => {
  const cowork = { tools: [{ name: 'cowork_read_file' }], device: { id: 'dev-1', name: 'MacBook' } };
  const entry = (id: string, status: string, output: unknown, extra: Record<string, unknown> = {}) =>
    ({ executionId: `x-${id}`, tool_call_id: id, toolName: 'cowork_read_file', args: { path: 'a.txt' }, output, status, ...extra });
  const run = (history: Array<Record<string, unknown>>, approvals: unknown[] = []) =>
    ({ content: '', state: { toolHistory: history, pendingApprovals: approvals } }) as unknown as AgentInvokeResult;

  it('approved and sent: the device; denied before it ran: none; failed after it was sent: the device', () => {
    // what the Cowork tools of the run sent to the device (`wasDispatched`)
    const sent = new Set(['approved', 'failed']);
    const ranOn = coworkDispatchLookup({ ...cowork, wasDispatched: (callId) => sent.has(callId) });
    const steps = extractPlaygroundSteps(run([
      entry('approved', 'success', 'hello'),
      entry('denied', 'rejected', 'Rejected: not this one', { rawOutput: null }),
      entry('failed', 'error', 'Error executing tool: the device went away'),
      // an approval rule or a call nobody could approve throws before the Cowork tool: an `error` that never reached it
      entry('ruled', 'error', 'Error executing tool: blocked by an approval rule'),
    ], [{ toolCallId: 'denied', metadata: { resolution: 'rejected' } }]), undefined, undefined, undefined, ranOn);

    const byId = new Map(steps.map((step) => [step.id, step]));
    expect(byId.get('approved')).toMatchObject({ status: 'success', device: { id: 'dev-1', name: 'MacBook' } });
    expect(byId.get('denied')).toMatchObject({ status: 'rejected', deniedByUser: true });
    expect(byId.get('denied')).not.toHaveProperty('device');
    expect(byId.get('failed')).toMatchObject({ status: 'error', device: { id: 'dev-1', name: 'MacBook' } });
    expect(byId.get('ruled')).not.toHaveProperty('device');
  });

  it('a run without Cowork stores no device', () => {
    const steps = extractPlaygroundSteps(run([entry('approved', 'success', 'hello')]));
    expect(steps[0]).not.toHaveProperty('device');
  });
});

describe('createTurnFlowSink: the device a call runs on', () => {
  function turn() {
    const handed: AgentToolCallEvent[] = [];
    const sink = createTurnFlowSink({
      tracker: createTurnFlowTracker(),
      turnEvents: undefined,
      agentKey: 'a1',
      onToolEvent: (event) => handed.push(event),
      toolDevice: coworkDeviceLookup({ tools: [{ name: 'cowork_read_file' }], device: { id: 'dev-1', name: 'MacBook' } }),
    });
    return { sink, handed };
  }

  it('a Cowork call of the agent\'s own loop is told with its device, on every phase; any other call without one', () => {
    const t = turn();
    t.sink({ type: 'tool_call', phase: 'start', name: 'cowork_read_file', id: 'c1', args: { path: 'a.txt' } } as never);
    t.sink({ type: 'tool_call', phase: 'success', name: 'cowork_read_file', id: 'c1', durationMs: 5 } as never);
    t.sink({ type: 'tool_call', phase: 'start', name: 'web_search', id: 'c2', args: {} } as never);
    expect(t.handed.map((event) => event.device)).toEqual([{ id: 'dev-1', name: 'MacBook' }, { id: 'dev-1', name: 'MacBook' }, undefined]);
  });

  it('a sub-agent\'s call never runs on the person\'s device, whatever its name', () => {
    const t = turn();
    t.sink({ type: 'tool_call', phase: 'start', name: 'cowork_read_file', id: 'c9', args: {}, subagentName: 'helper', subagentId: 'sa_1' } as never);
    expect(t.handed).toHaveLength(1);
    expect(t.handed[0].device).toBeUndefined();
    expect(t.handed[0].subagent).toBeDefined();
  });
});
