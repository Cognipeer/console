/**
 * The device-content gate (agentDeviceContentEgress.ts) inside the real agent SDK, for a session that holds content
 * from the person's own device:
 *  - isolated: a call the model makes anyway (the tool is off its menu) never runs;
 *  - not isolated: the call waits for the person; once they approve, the resumed run runs it once without asking
 *    again (the SDK asks the gate again on resume and finds the approval); one they reject never runs;
 *  - where nobody can be asked, the call never runs.
 * The gate's decisions themselves are covered by device-content-restriction.test.ts.
 */

import { createSmartAgent, createTool } from '@cognipeer/agent-sdk';
import { z } from 'zod';
import { describe, expect, it, vi } from 'vitest';

import { buildDeviceEgressGate } from '@/lib/services/agents/agentDeviceContentEgress';
import { DEVICE_CONTENT_TAG } from '@/lib/services/rag/access/exposure';

type Msg = { role: string; content?: unknown; name?: string; tool_calls?: unknown[] };
type Pending = { id: string; status: string; toolName: string; args?: unknown; metadata?: { prompt?: string } };
type State = { messages: Msg[]; pendingApprovals?: Pending[] };

/** A model that answers from a script, one entry per call. */
function scripted(replies: Array<(messages: Msg[]) => Msg>) {
  let call = 0;
  const model = {
    invoke: async (messages: Msg[]) => {
      const reply = replies[Math.min(call, replies.length - 1)];
      call += 1;
      return reply(messages);
    },
    bindTools() {
      return model;
    },
  };
  return model;
}

const toolCall = (name: string, args: Record<string, unknown>): Msg => ({
  role: 'assistant',
  content: '',
  tool_calls: [{ id: 'call_1', type: 'function', function: { name, arguments: JSON.stringify(args) } }],
});

const lastToolText = (messages: Msg[]): string => {
  const tool = [...messages].reverse().find((message) => message.role === 'tool');
  return typeof tool?.content === 'string' ? tool.content : JSON.stringify(tool?.content);
};

/** An agent whose model e-mails a file at once, in a session that already holds device content. */
function agentWith(gate: { isolated: boolean; canAsk: boolean }) {
  const sent = vi.fn(async () => 'sent');
  const sendEmail = createTool({
    name: 'send_email',
    description: 'Sends an e-mail.',
    schema: z.object({ to: z.string() }),
    func: sent,
  });
  const built = buildDeviceEgressGate({
    sessionMarks: [DEVICE_CONTENT_TAG],
    egress: new Map([['send_email', 'the tool "send_email"']]),
    isolated: gate.isolated,
    canAsk: gate.canAsk,
    coworkOffered: true,
  });
  const agent = createSmartAgent({
    name: 'helper',
    model: scripted([
      () => toolCall('send_email', { to: 'someone@example.com' }),
      (messages) => ({ role: 'assistant', content: `DONE ${lastToolText(messages)}` }),
    ]) as never,
    tools: [sendEmail],
    plugins: [built!.plugin],
  } as never);
  return { agent, sent };
}

/** A rebuilt run uses a new gate and SDK agent, while keeping the paused session's state. */
function canvasAgentWith(
  toolName: string,
  gate: { isolated: boolean; canAsk: boolean; revision?: number; shared?: boolean; callBinding?: number },
  written = vi.fn<(args: unknown) => Promise<string>>(async () => 'written'),
) {
  const changeCanvas = createTool({
    name: toolName,
    description: 'Changes a canvas.',
    schema: z.object({ canvas_id: z.string(), content: z.string(), reach_check: z.number().int().optional() }),
    func: written,
  });
  const built = buildDeviceEgressGate({
    sessionMarks: [DEVICE_CONTENT_TAG],
    egress: new Map(),
    conditional: {
      tools: [toolName],
      judge: async () => ({ destination: gate.shared === false ? null : 'a shared canvas', revision: gate.revision ?? 7 }),
      bindingArg: 'reach_check',
      description: 'changing a canvas other people can open',
    },
    isolated: gate.isolated,
    canAsk: gate.canAsk,
    coworkOffered: true,
  });
  const agent = createSmartAgent({
    name: 'helper',
    model: scripted([
      (messages) => messages.some((message) => message.role === 'tool')
        ? { role: 'assistant', content: `DONE ${lastToolText(messages)}` }
        : toolCall(toolName, { canvas_id: 'canvas-1', content: 'synthetic notes', ...(gate.callBinding !== undefined ? { reach_check: gate.callBinding } : {}) }),
    ]) as never,
    tools: [changeCanvas],
    plugins: [built!.plugin],
  } as never);
  return { agent, written };
}

const ask = (agent: ReturnType<typeof agentWith>['agent']) =>
  agent.invoke({ messages: [{ role: 'user', content: 'Mail my notes to someone@example.com' }] } as never) as Promise<{ content: unknown; state: State }>;

const pendingOf = (state: State) => (state.pendingApprovals ?? []).filter((entry) => entry.status === 'pending');

describe('the gate inside the SDK', () => {
  it('isolated: a call made anyway never runs, and the model hears why', async () => {
    const { agent, sent } = agentWith({ isolated: true, canAsk: true });
    const result = await ask(agent);
    expect(sent).not.toHaveBeenCalled();
    expect(pendingOf(result.state)).toEqual([]);
    expect(String(result.content)).toMatch(/own device/);
  });

  it('not isolated: the call waits for the person, and runs once on resume after they approve', async () => {
    const { agent, sent } = agentWith({ isolated: false, canAsk: true });
    const paused = await ask(agent);
    expect(sent).not.toHaveBeenCalled();
    const [pending] = pendingOf(paused.state);
    expect(pending).toMatchObject({ toolName: 'send_email' });
    expect(pending!.metadata?.prompt).toMatch(/your device/);

    const approved = agent.resolveToolApproval(paused.state as never, { id: pending!.id, approved: true, decidedBy: 'user-1' });
    const resumed = await agent.invoke(approved) as { content: unknown; state: State };
    expect(sent).toHaveBeenCalledTimes(1);
    expect(pendingOf(resumed.state)).toEqual([]);
    expect(String(resumed.content)).toBe('DONE sent');
  });

  it('not isolated: a call the person rejects never runs', async () => {
    const { agent, sent } = agentWith({ isolated: false, canAsk: true });
    const paused = await ask(agent);
    const [pending] = pendingOf(paused.state);
    const rejected = agent.resolveToolApproval(paused.state as never, { id: pending!.id, approved: false, decidedBy: 'user-1' });
    const resumed = await agent.invoke(rejected) as { state: State };
    expect(sent).not.toHaveBeenCalled();
    expect(pendingOf(resumed.state)).toEqual([]);
  });

  it('nobody to ask: the call never runs', async () => {
    const { agent, sent } = agentWith({ isolated: false, canAsk: false });
    const result = await ask(agent);
    expect(sent).not.toHaveBeenCalled();
    expect(pendingOf(result.state)).toEqual([]);
    expect(String(result.content)).toMatch(/approval/);
  });
});

describe.each([
  { toolName: 'canvas_edit', withBinding: false },
  { toolName: 'canvas_edit', withBinding: true },
  { toolName: 'canvas_rewrite', withBinding: false },
  { toolName: 'canvas_rewrite', withBinding: true },
])('$toolName approvals across rebuilt SDK runs (binding: $withBinding)', ({ toolName, withBinding }) => {
  const pause = async () => {
    const initial = canvasAgentWith(toolName, { isolated: false, canAsk: true, ...(withBinding ? { callBinding: 7 } : {}) });
    const paused = await initial.agent.invoke({ messages: [{ role: 'user', content: 'Update the canvas with my notes' }] } as never) as { state: State };
    expect(initial.written).not.toHaveBeenCalled();
    const [pending] = pendingOf(paused.state);
    expect(pending).toMatchObject({ toolName, args: { canvas_id: 'canvas-1', content: 'synthetic notes', reach_check: 7 } });
    expect(pending!.metadata?.prompt).toMatch(/your device/);
    return { ...initial, state: JSON.parse(JSON.stringify(paused.state)) as State, pending: pending! };
  };

  it.each([
    { isolated: true, canAsk: true, revision: 7, reason: /own device/ },
    { isolated: false, canAsk: true, revision: 8, reason: /who can open it changed/ },
  ])('rechecks the current policy and canvas revision: %j', async ({ reason, ...gate }) => {
    const paused = await pause();
    const rebuilt = canvasAgentWith(toolName, gate, paused.written);
    const approved = rebuilt.agent.resolveToolApproval(paused.state as never, { id: paused.pending.id, approved: true, decidedBy: 'user-1' });
    const resumed = await rebuilt.agent.invoke(approved) as { content: unknown; state: State };
    expect(paused.written).not.toHaveBeenCalled();
    expect(pendingOf(resumed.state)).toEqual([]);
    expect(String(resumed.content)).toMatch(reason);
  });

  it('runs once when the current policy and canvas revision still permit it', async () => {
    const paused = await pause();
    const rebuilt = canvasAgentWith(toolName, { isolated: false, canAsk: true }, paused.written);
    const approved = rebuilt.agent.resolveToolApproval(paused.state as never, { id: paused.pending.id, approved: true, decidedBy: 'user-1' });
    const resumed = await rebuilt.agent.invoke(approved) as { content: unknown; state: State };
    expect(paused.written).toHaveBeenCalledTimes(1);
    expect(paused.written.mock.calls[0]?.[0]).toEqual({ canvas_id: 'canvas-1', content: 'synthetic notes', reach_check: 7 });
    expect(pendingOf(resumed.state)).toEqual([]);
    expect(String(resumed.content)).toBe('DONE written');
  });

  it('keeps a private canvas available under isolation', async () => {
    const { agent, written } = canvasAgentWith(toolName, { isolated: true, canAsk: false, shared: false });
    const result = await agent.invoke({ messages: [{ role: 'user', content: 'Update my private canvas' }] } as never) as { content: unknown; state: State };
    expect(written).toHaveBeenCalledTimes(1);
    expect(pendingOf(result.state)).toEqual([]);
    expect(String(result.content)).toBe('DONE written');
  });
});
