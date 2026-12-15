/**
 * Background sub-agents (agentBackgroundSubagents.ts): the settings, the dispatch that starts a delegated task as a
 * background run (its caps, depth, cancel race and in-turn fallback), the result message and the write into the
 * parent session.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SubagentDispatchCall } from '@cognipeer/agent-sdk';

const hoisted = vi.hoisted(() => ({
  listAgentRuns: vi.fn(),
  getAgentRunStatus: vi.fn(),
  cancelAgentRun: vi.fn(),
  enqueue: vi.fn(),
  runWithTenantDb: vi.fn(),
  findConversation: vi.fn(),
  listMessages: vi.fn(),
  findRestricted: vi.fn(),
  addRestriction: vi.fn(),
  markRun: vi.fn(),
  createConversation: vi.fn(),
  startAgentRun: vi.fn(),
  resolveAgentRunLimits: vi.fn(),
}));

vi.mock('@/lib/services/agents/agentRunService', () => ({
  getAgentRunStatus: hoisted.getAgentRunStatus,
  listAgentRuns: hoisted.listAgentRuns,
  cancelAgentRun: hoisted.cancelAgentRun,
  runWithTenantDb: hoisted.runWithTenantDb,
  liftRunOutput: (result: { text?: string; error?: string } | null) => ({ text: result?.text ?? null, parsed: null, error: result?.error ?? null }),
  startAgentRun: hoisted.startAgentRun,
  resolveAgentRunLimits: hoisted.resolveAgentRunLimits,
}));
vi.mock('@/lib/services/agents/agentConversations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/agents/agentConversations')>()),
  createConversation: hoisted.createConversation,
}));
vi.mock('@/enterprise/agent-rooms', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/enterprise/agent-rooms')>()),
  enqueueSystemSessionInput: hoisted.enqueue,
}));

import {
  BACKGROUND_MESSAGE_MAX_CHARS,
  BG_META,
  backgroundGroupText,
  backgroundResultText,
  backgroundRunMetadata,
  readBackgroundSeal,
  inlineSubagentOfRun,
  withoutReservedRunMetadata,
  backgroundSubagentsNote,
  backgroundStartedText,
  buildBackgroundSubagentDispatch,
  cancelBackgroundChildren,
  notifyBackgroundSubagentEnd,
  setBackgroundDeliveryRetryBaseMs,
  reconcileBackgroundDeliveries,
  reconcileStuckBackgroundDeliveries,
  backgroundGroupsAfterTurn,
  deliverReadyBackgroundGroups,
  describeBackgroundTasks,
  pendingBackgroundChildren,
  type BackgroundSubagentDeps,
  type BackgroundSubagentEntry,
} from '@/lib/services/agents/agentBackgroundSubagents';
import { resolveBackgroundSubagentsConfig } from '@/lib/services/agents/agentBackgroundSubagentsConfig';
import { backgroundResultOrigin } from '@/lib/services/agents/agentBackgroundResults';
import { applyInlineSubagentTarget, inlineSubagentReachContext, type InlineSubagentTarget } from '@/lib/services/agents/agentInlineSubagentRun';
import { assertOwnedAgentReachable } from '@/lib/services/agents/agentSubagents';
import type { IAgentConfig } from '@/lib/database/provider/types.domain';
import { parseRunMetadata } from '@/server/api/plugins/agent-invocation';

const settings = (over: Record<string, unknown> = {}) => resolveBackgroundSubagentsConfig({ enabled: true, ...over });

const REF: BackgroundSubagentEntry = { name: 'researcher', title: 'Researcher', kind: 'ref', agentKey: 'research-agent' };
const INLINE: BackgroundSubagentEntry = { name: 'summarizer', title: 'Summarizer', kind: 'inline' };

/** The config of the parent's turn: the inline entry an inline child is derived from. */
const PARENT_CONFIG: IAgentConfig = {
  modelKey: 'gpt-main',
  systemPrompt: 'You lead.',
  subagents: [
    { kind: 'inline', name: 'summarizer', title: 'Summarizer', header: 'Summarises threads', systemPrompt: 'Summarise.' },
    { kind: 'ref', name: 'researcher', title: 'Researcher', header: 'Finds sources', agentKey: 'research-agent' },
  ],
};

const start = vi.fn();

function build(over: Partial<BackgroundSubagentDeps> = {}) {
  return buildBackgroundSubagentDispatch({
    scope: { tenantDbName: 'tenant_acme', tenantId: 'tenant-1', projectId: 'proj-1' },
    agentKey: 'lead',
    agentVersion: 4,
    parentConfig: PARENT_CONFIG,
    conversationId: 'conv-1',
    settings: settings(),
    runId: 'parent-run',
    depth: 0,
    userId: 'user-1',
    start,
    ...over,
  });
}

const call = (over: Partial<SubagentDispatchCall> = {}): SubagentDispatchCall => ({
  name: 'researcher', input: 'Find three sources.', parentToolCallId: 'call_1', spawnId: 'sa_1', parallel: false, depth: 1, ...over,
});

/** Dispatches one task to `entry` with the deps `over`. */
async function dispatch(entry: BackgroundSubagentEntry, over: Partial<BackgroundSubagentDeps> = {}, task: Partial<SubagentDispatchCall> = {}) {
  const fn = build(over)(entry);
  expect(fn).toBeTypeOf('function');
  return fn!(call({ name: entry.name, ...task }));
}

beforeEach(() => {
  vi.clearAllMocks();
  start.mockResolvedValue({ runId: 'child-1' });
  hoisted.listAgentRuns.mockResolvedValue([]);
  hoisted.getAgentRunStatus.mockResolvedValue({ _id: 'parent-run', status: 'running' });
  hoisted.cancelAgentRun.mockResolvedValue({ kind: 'canceled' });
  setBackgroundDeliveryRetryBaseMs(1);
  // (the inbox took it: what the real helper returns once a message is held)
  hoisted.enqueue.mockResolvedValue({ id: 'queued-1' });
  hoisted.findRestricted.mockResolvedValue([]);
  hoisted.runWithTenantDb.mockImplementation(async (_name: string, fn: (db: unknown) => unknown) => fn({
    findAgentConversationById: hoisted.findConversation,
    listAgentConversationMessages: hoisted.listMessages,
    findRestrictedAgentConversations: hoisted.findRestricted,
    addAgentConversationRestriction: hoisted.addRestriction,
    updateAgentRunMetadataIf: hoisted.markRun,
  }));
  hoisted.findConversation.mockResolvedValue({ _id: 'conv-1', tenantId: 'tenant-1', projectId: 'proj-1', agentKey: 'lead' });
  hoisted.listMessages.mockResolvedValue([]);
});

describe('resolveBackgroundSubagentsConfig', () => {
  it('is off by default and clamped by the platform', () => {
    expect(resolveBackgroundSubagentsConfig(undefined).available).toBe(false);
    expect(resolveBackgroundSubagentsConfig({ enabled: true }).available).toBe(true);
    expect(resolveBackgroundSubagentsConfig({ enabled: true }, { enabled: false, maxConcurrent: 1, maxPerSession: 1, maxDepth: 1 }).available).toBe(false);
    const big = resolveBackgroundSubagentsConfig({ enabled: true, maxConcurrent: 999, maxPerSession: 9999, maxDepth: 99 });
    expect(big).toMatchObject({ maxConcurrent: 10, maxPerSession: 100, maxDepth: 3 });
  });

  it('defaults to three at once, twenty a session, no nesting', () => {
    expect(settings()).toMatchObject({ maxConcurrent: 3, maxPerSession: 20, maxDepth: 1 });
  });
});

describe('what the model is told', () => {
  it('nothing but the author\'s own instructions, when there are some', () => {
    expect(backgroundSubagentsNote(settings())).toBe('');
    expect(backgroundSubagentsNote(settings({ instructions: 'Only for research.' }))).toBe('## Background sub-agents\nOnly for research.');
  });

  it('a started task says it runs in the background and that its result arrives here', () => {
    const text = backgroundStartedText('researcher', 'child-1');
    expect(text).toContain('"researcher"');
    expect(text).toContain('run_child-1');
    expect(text).toContain('in the background');
  });
});

describe('dispatch: a ref sub-agent', () => {
  it('starts the referenced agent (published, or its pinned version) and answers started at once', async () => {
    const out = await dispatch(REF);
    expect(out).toEqual({ status: 'started', content: backgroundStartedText('researcher', 'child-1') });
    expect(start).toHaveBeenCalledTimes(1);
    const input = start.mock.calls[0][0];
    expect(input).toMatchObject({ agentKey: 'research-agent', usePublished: true, task: 'Find three sources.', title: 'Researcher · background' });
    expect(input.version).toBeUndefined();
    // the link is the typed parent (startAgentRun stamps and seals it), never caller-shaped metadata
    expect(input.metadata).toBeUndefined();
    expect(input.parent).toEqual({
      conversationId: 'conv-1', runId: 'parent-run', rootRunId: 'run_parent-run', depth: 1, name: 'researcher', toolCallId: 'call_1',
      // the turn's group, and the agent version it ran (its result turn runs the same)
      group: expect.any(String), turnAgent: { agentKey: 'lead', version: 4 },
    });

    start.mockClear();
    await dispatch({ ...REF, agentVersion: 7 });
    expect(start.mock.calls[0][0]).toMatchObject({ agentKey: 'research-agent', usePublished: true, version: 7 });
  });

  it('keeps the tool call of a task inside a parallel call, so its card belongs to it', async () => {
    await dispatch(REF, {}, { parentToolCallId: 'call_9#2', parallel: true });
    expect(start.mock.calls[0][0].parent.toolCallId).toBe('call_9#2');
  });

  it('offers nothing for a ref entry without an agent', () => {
    expect(build()({ ...REF, agentKey: undefined })).toBeUndefined();
  });
});

describe('dispatch: an inline sub-agent (one runner)', () => {
  it('starts the parent\'s own agent with the entry\'s config, derived now and pinned', async () => {
    const out = await dispatch(INLINE, {}, { input: 'Summarise the thread.' });
    expect(out).toMatchObject({ status: 'started' });
    const input = start.mock.calls[0][0];
    expect(input).toMatchObject({ agentKey: 'lead', usePublished: true, version: 4, task: 'Summarise the thread.' });
    expect(input.parent).toMatchObject({ name: 'summarizer', depth: 1 });
    expect(input.parent.inline).toEqual({
      name: 'summarizer',
      agentKey: 'lead',
      config: expect.objectContaining({ modelKey: 'gpt-main', systemPrompt: 'Summarise.' }),
    });
    // nothing of the parent's roster rides along: the child starts no more work
    expect(input.parent.inline.config.subagents).toBeUndefined();
  });

  it('runs the draft when this turn runs the draft', async () => {
    await dispatch(INLINE, { agentVersion: null });
    const input = start.mock.calls[0][0];
    expect(input).toMatchObject({ agentKey: 'lead', usePublished: false });
    expect(input.version).toBeUndefined();
    expect(input.parent.inline.config.systemPrompt).toBe('Summarise.');
  });

  it('an entry this turn\'s config does not have runs in the turn', () => {
    expect(build({ parentConfig: { modelKey: 'gpt-main' } })(INLINE)).toBeUndefined();
  });

  it('carries the reach of an owned agent\'s turn: an inline child runs with it, every child\'s result turn reaches the agent with it', async () => {
    const reach = { source: 'portal' as const, userId: 'user-1', portalId: 'portal-1' };
    await dispatch(INLINE, { ownerReach: reach });
    expect(start.mock.calls[0][0].parent.inline.reach).toEqual(reach);
    expect(start.mock.calls[0][0].parent.ownerReach).toEqual({ agentKey: 'lead', reach });
    // the child's own context is still a sub-agent's
    expect(start.mock.calls[0][0].runtimeContext.source).toBe('subagent');
    start.mockClear();
    await dispatch(REF, { ownerReach: { source: 'flow' } });
    // a ref child's own run gets nothing; only the turn its result starts in the parent's session does
    expect(start.mock.calls[0][0].parent.inline).toBeUndefined();
    expect(start.mock.calls[0][0].parent.ownerReach).toEqual({ agentKey: 'lead', reach: { source: 'flow' } });
    expect(start.mock.calls[0][0].runtimeContext.source).toBe('subagent');
    start.mockClear();
    await dispatch(REF);
    expect(start.mock.calls[0][0].parent.ownerReach).toBeUndefined();
  });
});

/**
 * PR Master (#321): what the worker reads back from the run the dispatch started. The default starter stamps the parent
 * through startAgentRun (`backgroundRunMetadata`), the worker reads the inline target from the run's seal
 * (`inlineSubagentOfRun`), checks the owner with it and runs its config.
 */
describe('an inline child from the dispatch to the worker', () => {
  const owner = { tenantId: 'tenant-1', projectId: 'proj-1', userId: 'user-1' };

  async function childRunOf(over: Partial<BackgroundSubagentDeps>) {
    hoisted.createConversation.mockResolvedValue({ _id: 'child-conv' });
    hoisted.resolveAgentRunLimits.mockResolvedValue({});
    hoisted.startAgentRun.mockResolvedValue({ kind: 'accepted', run: { _id: 'child-run' } });
    await dispatch(INLINE, { start: undefined, ...over });
    const started = hoisted.startAgentRun.mock.calls[0][0];
    return { ...owner, agentKey: started.agentKey, metadata: backgroundRunMetadata(null, started.backgroundParent, { ...owner, runtimeContext: started.runtimeContext }) };
  }

  it('a flow-owned agent\'s inline child reaches its agent as the playground turn did', async () => {
    const run = await childRunOf({ agentVersion: null, ownerReach: { source: 'playground' } });
    const target = inlineSubagentOfRun(run);
    expect(target).toMatchObject({ name: 'summarizer', agentKey: 'lead', reach: { source: 'playground' } });
    const flowOwned = { key: 'lead', owner: { kind: 'flow', flowId: 'flow-1' } } as never;
    expect(() => assertOwnedAgentReachable(flowOwned, { source: 'subagent', userId: 'user-1' })).toThrow('not found');
    expect(() => assertOwnedAgentReachable(flowOwned, inlineSubagentReachContext('lead', target, { source: 'subagent', userId: 'user-1' }))).not.toThrow();
  });

  it('runs the config of the delegation after the draft lost the entry', async () => {
    const run = await childRunOf({ agentVersion: null });
    const target = inlineSubagentOfRun(run);
    const editedDraft: IAgentConfig = { ...PARENT_CONFIG, subagents: [{ kind: 'inline', name: 'renamed', header: 'x' }] };
    expect(applyInlineSubagentTarget(editedDraft, target).systemPrompt).toBe('Summarise.');
  });
});

/**
 * PR Master (#321, round 2): the turn a child's result starts in an owned parent's session. Dispatch (default starter) →
 * the run as startAgentRun stamps it → the child ends → the result is queued in the parent's inbox → the context the
 * parent's turn runs with passes (or fails) the parent agent's owner check.
 */
describe('an owned parent\'s result turn, from the dispatch to the parent\'s turn', () => {
  const owner = { tenantId: 'tenant-1', projectId: 'proj-1', userId: 'user-1' };
  const FLOW_LEAD = { key: 'lead', owner: { kind: 'flow', flowId: 'flow-1' } } as never;
  const PERSON_LEAD = { key: 'lead', owner: { kind: 'person', userId: 'user-1', portalId: 'portal-1' } } as never;
  const lift = () => ({ text: 'Found it.', parsed: null, error: null });

  /** The runtime context the parent's follow-up turn is queued with, after `entry`'s child of this turn ended. */
  async function resultTurnContext(entry: BackgroundSubagentEntry, over: Partial<BackgroundSubagentDeps>) {
    hoisted.createConversation.mockResolvedValue({ _id: 'child-conv' });
    hoisted.resolveAgentRunLimits.mockResolvedValue({});
    hoisted.startAgentRun.mockResolvedValue({ kind: 'accepted', run: { _id: 'child-run' } });
    await dispatch(entry, { start: undefined, agentVersion: null, ...over });
    const started = hoisted.startAgentRun.mock.calls[0][0];
    const metadata = backgroundRunMetadata(null, started.backgroundParent, { ...owner, runtimeContext: started.runtimeContext })!;
    const child = { _id: 'child-run', status: 'succeeded', tenantDbName: 'tenant_acme', ...owner, agentKey: started.agentKey, conversationId: 'child-conv', metadata, result: {}, createdAt: new Date() };
    // (the only child of its turn's group)
    hoisted.listAgentRuns.mockResolvedValue([child]);
    await notifyBackgroundSubagentEnd(child as never, 'succeeded', lift);
    expect(hoisted.enqueue).toHaveBeenCalledTimes(1);
    return hoisted.enqueue.mock.calls[0][1].runtimeContext;
  }

  for (const entry of [INLINE, REF]) {
    it(`a flow-owned parent takes its ${entry.kind} child's result, reached as its playground turn did`, async () => {
      const context = await resultTurnContext(entry, { ownerReach: { source: 'playground' } });
      expect(context).toMatchObject({ source: 'playground', userId: 'user-1' });
      expect(() => assertOwnedAgentReachable(FLOW_LEAD, context)).not.toThrow();
    });

    it(`a person's own parent takes its ${entry.kind} child's result in that person's portal`, async () => {
      const context = await resultTurnContext(entry, { ownerReach: { source: 'portal', userId: 'user-1', portalId: 'portal-1' } });
      expect(context).toMatchObject({ source: 'portal', userId: 'user-1', metadata: { portalId: 'portal-1' } });
      expect(() => assertOwnedAgentReachable(PERSON_LEAD, context)).not.toThrow();
      // and for nobody else
      const otherPerson = { key: 'lead', owner: { kind: 'person', userId: 'user-2', portalId: 'portal-1' } } as never;
      expect(() => assertOwnedAgentReachable(otherPerson, context)).toThrow('not found');
    });
  }

  it('reaches only the agent the delegating turn ran: a session of another agent keeps the child\'s caller', async () => {
    hoisted.findConversation.mockResolvedValue({ _id: 'conv-1', tenantId: 'tenant-1', projectId: 'proj-1', agentKey: 'other-agent' });
    const context = await resultTurnContext(REF, { ownerReach: { source: 'flow' } });
    expect(context.source).toBe('subagent');
    expect(() => assertOwnedAgentReachable({ key: 'other-agent', owner: { kind: 'flow', flowId: 'f' } } as never, context)).toThrow('not found');
  });

  it('a parent that is nobody\'s own keeps the child\'s caller, as before', async () => {
    const context = await resultTurnContext(REF, {});
    expect(context).toMatchObject({ source: 'subagent', userId: 'user-1' });
  });

  it('takes only a well-formed reach out of a seal', () => {
    const parent = { conversationId: 'conv-1', rootRunId: 'r', depth: 1, name: 'researcher' };
    const read = (ownerReach: unknown) => readBackgroundSeal({ ...owner, metadata: backgroundRunMetadata(null, { ...parent, ownerReach } as never, owner) } as never);
    expect(read({ agentKey: 'lead', reach: { source: 'flow' } })?.ownerReach).toEqual({ agentKey: 'lead', reach: { source: 'flow' } });
    expect(read({ agentKey: 'lead', reach: { source: 'api' } })?.ownerReach).toBeUndefined();
    expect(read({ agentKey: '', reach: { source: 'flow' } })?.ownerReach).toBeUndefined();
    expect(read({ agentKey: 'lead', reach: { source: 'portal', userId: 7 } })?.ownerReach).toBeUndefined();
  });
});

describe('dispatch: the caller of the turn', () => {
  it('hands the child the person, token, delegation and the anonymous reader limit', async () => {
    const cases: Array<[Partial<BackgroundSubagentDeps>, Record<string, unknown>]> = [
      [{}, { source: 'subagent', userId: 'user-1' }],
      [{ tokenId: 'tok-1' }, { tokenId: 'tok-1' }],
      [{ tokenId: 'tok-1', via: { actor: 'tok-1' } as never }, { tokenId: 'tok-1', via: { actor: 'tok-1' } }],
      [{ kbReader: 'anonymous' }, { kbReader: 'anonymous' }],
    ];
    for (const [over, expected] of cases) {
      start.mockClear();
      await dispatch(REF, over);
      const input = start.mock.calls[0][0];
      expect(input.runtimeContext).toMatchObject(expected);
      // never the caller's headers or connections
      expect(input.runtimeContext.headers).toBeUndefined();
      expect(input.runtimeContext.connections).toBeUndefined();
      expect(input.tokenId).toBe(over.tokenId);
    }
    // a person's turn must not become anonymous or gain a token it did not have
    start.mockClear();
    await dispatch(REF);
    expect(start.mock.calls[0][0].runtimeContext.kbReader).toBeUndefined();
    expect(start.mock.calls[0][0].runtimeContext.tokenId).toBeUndefined();
  });

  it('tells the starter when the session holds content from the person\'s device, so the child is marked too', async () => {
    await dispatch(REF, { holdsDeviceContent: () => true });
    expect(start.mock.calls[0][0].deviceContent).toBe(true);
    start.mockClear();
    await dispatch(REF, { holdsDeviceContent: () => false });
    expect(start.mock.calls[0][0].deviceContent).toBeUndefined();
  });
});

describe('dispatch: when the task runs in the turn instead (null)', () => {
  it('at the number running at once', async () => {
    hoisted.listAgentRuns.mockResolvedValue([{ _id: 'a', status: 'running' }, { _id: 'b', status: 'queued' }, { _id: 'c', status: 'running' }, { _id: 'd', status: 'succeeded' }]);
    expect(await dispatch(REF)).toBeNull();
    expect(start).not.toHaveBeenCalled();
  });

  it('at the number started in the session', async () => {
    hoisted.listAgentRuns.mockResolvedValue(Array.from({ length: 2 }, (_, i) => ({ _id: `r${i}`, status: 'succeeded' })));
    expect(await dispatch(REF, { settings: settings({ maxPerSession: 2 }) })).toBeNull();
    expect(start).not.toHaveBeenCalled();
  });

  it('for an empty or too long task', async () => {
    expect(await dispatch(REF, {}, { input: '   ' })).toBeNull();
    expect(await dispatch(REF, {}, { input: 'x'.repeat(8001) })).toBeNull();
    expect(start).not.toHaveBeenCalled();
  });

  it('when the child cannot be started at all', async () => {
    start.mockRejectedValue(new Error('quota exceeded'));
    expect(await dispatch(REF)).toBeNull();
  });

  it('a background child at the depth limit gets no dispatch: its sub-agents run in its turn', async () => {
    expect(build({ depth: 1, rootRunId: 'run_root' })(REF)).toBeUndefined();
    await dispatch(REF, { depth: 1, rootRunId: 'run_root', settings: settings({ maxDepth: 2 }) });
    expect(start.mock.calls[0][0].parent).toMatchObject({ depth: 2, rootRunId: 'run_root' });
  });

  it('counts the session\'s children by the parent session, one task at a time', async () => {
    let running = 0;
    hoisted.listAgentRuns.mockImplementation(async () => Array.from({ length: running }, (_, i) => ({ _id: `r${i}`, status: 'running' })));
    start.mockImplementation(async () => { running += 1; return { runId: `child-${running}` }; });
    const fn = build()(REF)!;
    const outcomes = await Promise.all([1, 2, 3, 4].map((i) => fn(call({ input: `task ${i}` }))));
    // three fit (maxConcurrent 3); the fourth runs in the turn
    expect(outcomes.map((o) => o?.status ?? null)).toEqual(['started', 'started', 'started', null]);
    expect(hoisted.listAgentRuns.mock.calls[0][1].metadata).toEqual({ [BG_META.parentConversation]: 'conv-1' });
  });
});

describe('dispatch: a stopped parent', () => {
  it('starts nothing, and stops a child registered while the parent was being stopped', async () => {
    expect(await dispatch(REF, { parentCanceled: async () => true })).toEqual({ status: 'cancelled', note: 'Not started: this run was stopped.' });
    expect(start).not.toHaveBeenCalled();

    // the cancel lands while the starter is pending: it scanned for children before this one existed
    let canceled = false;
    let release!: () => void;
    start.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve({ runId: 'late-child' }); }));
    const cancelChild = vi.fn(async () => undefined);
    const pending = dispatch(REF, { parentCanceled: async () => canceled, cancelChild });
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    canceled = true;
    release();
    expect(await pending).toEqual({ status: 'cancelled', note: 'Not started: this run was stopped.' });
    expect(cancelChild).toHaveBeenCalledWith('late-child');
  });

  it('never answers null once a child exists (it would run twice)', async () => {
    let calls = 0;
    const out = await dispatch(REF, { parentCanceled: async () => { calls += 1; if (calls > 1) throw new Error('db down'); return false; } });
    expect(out).toMatchObject({ status: 'started' });
  });
});

describe('the default starter', () => {
  beforeEach(() => {
    hoisted.createConversation.mockResolvedValue({ _id: 'child-conv' });
    hoisted.resolveAgentRunLimits.mockResolvedValue({});
    hoisted.startAgentRun.mockResolvedValue({ kind: 'accepted', run: { _id: 'child-run' } });
    hoisted.addRestriction.mockResolvedValue(undefined);
  });

  it('marks the child\'s session with device content before its run is queued', async () => {
    const out = await dispatch(REF, { start: undefined, holdsDeviceContent: () => true }, { input: 'Summarise the report.' });
    expect(out).toMatchObject({ status: 'started', content: expect.stringContaining('run_child-run') });
    expect(hoisted.addRestriction).toHaveBeenCalledWith('child-conv', ['device:cowork']);
    expect(hoisted.addRestriction.mock.invocationCallOrder[0]).toBeLessThan(hoisted.startAgentRun.mock.invocationCallOrder[0]!);
  });

  it('marks nothing when the session holds no device content', async () => {
    await dispatch(REF, { start: undefined, holdsDeviceContent: () => false });
    expect(hoisted.startAgentRun).toHaveBeenCalledTimes(1);
    expect(hoisted.addRestriction).not.toHaveBeenCalled();
  });

  it('starts nothing when the mark cannot be stored, and the task runs in the turn', async () => {
    hoisted.addRestriction.mockRejectedValueOnce(new Error('write failed'));
    expect(await dispatch(REF, { start: undefined, holdsDeviceContent: () => true })).toBeNull();
    expect(hoisted.startAgentRun).not.toHaveBeenCalled();
  });

  it('runs an inline child as the parent agent at its version, the link on its session', async () => {
    await dispatch(INLINE, { start: undefined });
    expect(hoisted.createConversation.mock.calls[0][4]).toBe('lead');
    expect(hoisted.createConversation.mock.calls[0][6].backgroundSubagent).toMatchObject({ name: 'summarizer', inline: 'summarizer', toolCallId: 'call_1' });
    expect(hoisted.startAgentRun.mock.calls[0][0]).toMatchObject({
      agentKey: 'lead', usePublished: true, version: 4, unattended: true,
      backgroundParent: expect.objectContaining({ inline: expect.objectContaining({ name: 'summarizer', agentKey: 'lead' }) }),
    });
  });
});

describe('the result message', () => {
  const run = (status: string, extra: Record<string, unknown> = {}) => ({ _id: 'c1', status, metadata: { [BG_META.name]: 'researcher' }, ...extra }) as never;

  it('says what the sub-agent returned, or why it did not', () => {
    expect(backgroundResultText(run('succeeded'), { text: 'Three sources.', error: null })).toBe('[Background sub-agent result] "researcher" (run_c1) finished.\n\nThree sources.');
    expect(backgroundResultText(run('failed', { errorMessage: 'model error' }), { text: null, error: null })).toContain('failed: model error.');
    expect(backgroundResultText(run('canceled'), { text: null, error: null })).toContain('was canceled');
  });
});

describe('notifyBackgroundSubagentEnd', () => {
  const OWNER = { tenantId: 'tenant-1', projectId: 'proj-1', userId: 'user-1' };
  const parent = { conversationId: 'conv-1', runId: 'parent-run', rootRunId: 'run_parent-run', depth: 1, name: 'researcher' };
  /** Metadata as `startAgentRun` writes it for a child the platform started. */
  const sealed = (over: Partial<typeof parent> = {}, owner = OWNER) => backgroundRunMetadata(null, { ...parent, ...over }, owner)!;
  const childRun = (metadata: Record<string, string> | undefined, over: Record<string, unknown> = {}) => ({
    _id: 'c1', status: 'succeeded', tenantDbName: 'tenant_acme', ...OWNER, conversationId: 'child-conv', metadata, result: {}, ...over,
  }) as never;
  const lift = () => ({ text: 'Done.', parsed: null, error: null });

  it('writes the result into the parent session once, keyed by run and event', async () => {
    await notifyBackgroundSubagentEnd(childRun(sealed()), 'succeeded', lift);
    expect(hoisted.enqueue).toHaveBeenCalledTimes(1);
    const input = hoisted.enqueue.mock.calls[0][1];
    expect(input.idempotencyKey).toBe('bg:c1:succeeded');
    expect(input.display).toBe('researcher');
    expect(input.text).toContain('Done.');
    expect(input.metadata.backgroundSubagent).toMatchObject({ runId: 'run_c1', status: 'succeeded', conversationId: 'child-conv' });
  });

  it('ignores a run that is nobody\'s child, and a pause', async () => {
    await notifyBackgroundSubagentEnd(childRun(undefined), 'succeeded', lift);
    await notifyBackgroundSubagentEnd(childRun(sealed()), 'requires_action', lift);
    expect(hoisted.enqueue).not.toHaveBeenCalled();
  });

  it('never throws when the session cannot be written', async () => {
    hoisted.enqueue.mockRejectedValue(new Error('inbox full'));
    await expect(notifyBackgroundSubagentEnd(childRun(sealed()), 'succeeded', lift)).resolves.toBeUndefined();
  });

  it('retries a full inbox and delivers once it has room; the same key every time', async () => {
    hoisted.enqueue.mockRejectedValueOnce(new Error('inbox full')).mockRejectedValueOnce(new Error('inbox full')).mockResolvedValue({ id: 'i1' });
    await notifyBackgroundSubagentEnd(childRun(sealed()), 'succeeded', lift);
    expect(hoisted.enqueue).toHaveBeenCalledTimes(3);
    expect(new Set(hoisted.enqueue.mock.calls.map((c) => c[1].idempotencyKey))).toEqual(new Set(['bg:c1:succeeded']));
  });

  it('gives up after its attempts without throwing', async () => {
    hoisted.enqueue.mockRejectedValue(new Error('inbox full'));
    await expect(notifyBackgroundSubagentEnd(childRun(sealed()), 'succeeded', lift)).resolves.toBeUndefined();
    expect(hoisted.enqueue).toHaveBeenCalledTimes(6);
  });

  it('keeps the caller of the turn that started the child: the person and the sealed runtime context', async () => {
    const owner = { ...OWNER, runtimeContext: { userId: 'user-1', tokenId: 'tok-1', via: 'api_token', kbReader: 'anonymous' } as never };
    await notifyBackgroundSubagentEnd(childRun(backgroundRunMetadata(null, parent, owner)!), 'succeeded', lift);
    const input = hoisted.enqueue.mock.calls[0][1];
    expect(input.userId).toBe('user-1');
    expect(input.runtimeContext).toMatchObject({ tokenId: 'tok-1', via: 'api_token', kbReader: 'anonymous' });
    // the seal is the only source: nothing in readable metadata carries it
    expect(JSON.stringify(backgroundRunMetadata(null, parent, owner))).not.toContain('tok-1');
  });

  it('a seal without a context (a plain person turn) queues none', async () => {
    await notifyBackgroundSubagentEnd(childRun(sealed()), 'succeeded', lift);
    expect(hoisted.enqueue.mock.calls[0][1].runtimeContext).toBeUndefined();
  });

  it('puts the child\'s restricted knowledge tags on the parent session before the result is queued', async () => {
    hoisted.findRestricted.mockResolvedValue([{ _id: 'child-conv', createdBy: 'user-1', kbRestricted: ['hr', 'legal'] }]);
    await notifyBackgroundSubagentEnd(childRun(sealed()), 'succeeded', lift);
    expect(hoisted.findRestricted).toHaveBeenCalledWith(['child-conv']);
    expect(hoisted.addRestriction).toHaveBeenCalledWith('conv-1', ['hr', 'legal']);
    expect(hoisted.addRestriction.mock.invocationCallOrder[0]).toBeLessThan(hoisted.enqueue.mock.invocationCallOrder[0]);
  });

  it('a session whose delivery gave up is written again when one of its turns ends', async () => {
    hoisted.enqueue.mockRejectedValue(new Error('inbox full'));
    await notifyBackgroundSubagentEnd(childRun(sealed()), 'succeeded', lift);
    expect(hoisted.enqueue).toHaveBeenCalledTimes(6);

    hoisted.enqueue.mockReset().mockResolvedValue({ id: 'i1' });
    const finished = childRun(sealed(), { completedAt: new Date() });
    hoisted.listAgentRuns.mockResolvedValue([finished]);
    const parentTurn = { tenantDbName: 'tenant_acme', tenantId: 'tenant-1', projectId: 'proj-1', conversationId: 'conv-1' } as never;
    await reconcileStuckBackgroundDeliveries(parentTurn, lift);
    expect(hoisted.enqueue).toHaveBeenCalledTimes(1);
    expect(hoisted.enqueue.mock.calls[0][1].idempotencyKey).toBe('bg:c1:succeeded');
    // forgotten once handled; another session's turn does nothing at all
    await reconcileStuckBackgroundDeliveries(parentTurn, lift);
    await reconcileStuckBackgroundDeliveries({ ...(parentTurn as object), conversationId: 'other' } as never, lift);
    expect(hoisted.enqueue).toHaveBeenCalledTimes(1);
  });

  it('reconcile writes only finished children that ended recently, once at a time', async () => {
    const recent = childRun(sealed(), { completedAt: new Date() });
    const old = childRun(sealed(), { _id: 'old', completedAt: new Date(Date.now() - 48 * 3_600_000) });
    const running = childRun(sealed(), { _id: 'busy', status: 'running', completedAt: null });
    await reconcileBackgroundDeliveries([recent, old, running], lift);
    expect(hoisted.enqueue).toHaveBeenCalledTimes(1);
    expect(hoisted.enqueue.mock.calls[0][1].idempotencyKey).toBe('bg:c1:succeeded');
  });

  it('adds no tags when the child read nothing restricted', async () => {
    await notifyBackgroundSubagentEnd(childRun(sealed()), 'succeeded', lift);
    expect(hoisted.addRestriction).not.toHaveBeenCalled();
  });

  // The link is authorized by the platform's seal, never by metadata a caller can write.
  it('writes nothing for a run whose metadata only names a session (a caller\'s, or any stored row)', async () => {
    await notifyBackgroundSubagentEnd(childRun({ [BG_META.parentConversation]: 'conv-1', [BG_META.name]: 'researcher' }), 'succeeded', lift);
    await notifyBackgroundSubagentEnd(childRun({ [BG_META.parentConversation]: 'conv-1', bg_seal: 'not-a-seal' }), 'succeeded', lift);
    expect(hoisted.enqueue).not.toHaveBeenCalled();
  });

  it('writes nothing when the seal names another project, another person, or another session than the run', async () => {
    // a seal made for a run of another project, copied onto this run
    await notifyBackgroundSubagentEnd(childRun(sealed({}, { ...OWNER, projectId: 'proj-other' })), 'succeeded', lift);
    // a seal made for another person's turn
    await notifyBackgroundSubagentEnd(childRun(sealed({}, { ...OWNER, userId: 'someone-else' })), 'succeeded', lift);
    // a valid seal, but the metadata was edited to point at another session
    await notifyBackgroundSubagentEnd(childRun({ ...sealed(), [BG_META.parentConversation]: 'conv-victim' }), 'succeeded', lift);
    expect(hoisted.enqueue).not.toHaveBeenCalled();
  });

  it('writes nothing when the session it names belongs to another project', async () => {
    hoisted.findConversation.mockResolvedValue({ _id: 'conv-1', tenantId: 'tenant-1', projectId: 'proj-other', agentKey: 'lead' });
    await notifyBackgroundSubagentEnd(childRun(sealed()), 'succeeded', lift);
    expect(hoisted.enqueue).not.toHaveBeenCalled();
  });
});

/**
 * The tasks one turn hands over report back together (user, 11-24): one message once all of them ended and the parent
 * session is idle, on the agent version of the delegating turn; the status tool and the screens show the rest.
 */
describe('a turn\'s background tasks report together', () => {
  const OWNER = { tenantId: 'tenant-1', projectId: 'proj-1', userId: 'user-1' };
  const lift = (result: Record<string, unknown> | null | undefined) => ({
    text: typeof result?.text === 'string' ? result.text : null,
    parsed: null,
    error: null,
  });

  /** Two children of one turn (dispatched through the default path), as `startAgentRun` stamps them. */
  async function turnWithTwoChildren(over: Partial<BackgroundSubagentDeps> = {}) {
    start.mockClear();
    const dispatchTwo = build(over)(REF)!;
    await dispatchTwo(call({ name: 'researcher' }));
    start.mockResolvedValueOnce({ runId: 'child-2' });
    await dispatchTwo(call({ name: 'researcher', parentToolCallId: 'call_2' }));
    const [first, second] = start.mock.calls.map((c) => c[0]);
    const child = (input: { parent: never }, id: string, extra: Record<string, unknown>) => ({
      _id: id, status: 'running', tenantDbName: 'tenant_acme', ...OWNER, agentKey: 'research-agent', conversationId: `${id}-conv`,
      metadata: backgroundRunMetadata(null, input.parent, OWNER)!, result: {}, createdAt: new Date(Date.now() - (id === 'child-1' ? 60_000 : 30_000)), ...extra,
    });
    return {
      group: first.parent.group as string,
      sameGroup: first.parent.group === second.parent.group,
      a: (extra: Record<string, unknown> = {}) => child(first, 'child-1', extra),
      b: (extra: Record<string, unknown> = {}) => child(second, 'child-2', extra),
    };
  }

  it('one turn is one group; the next turn starts another', async () => {
    const turn = await turnWithTwoChildren();
    expect(turn.sameGroup).toBe(true);
    start.mockClear();
    await dispatch(REF);
    expect(start.mock.calls[0][0].parent.group).not.toBe(turn.group);
  });

  it('waits for the last child, then writes one message with every result', async () => {
    const turn = await turnWithTwoChildren();
    const a = turn.a({ status: 'succeeded', result: { text: 'Three sources.' }, completedAt: new Date() });
    hoisted.listAgentRuns.mockResolvedValue([a, turn.b()]);
    await notifyBackgroundSubagentEnd(a as never, 'succeeded', lift);
    expect(hoisted.enqueue).not.toHaveBeenCalled();

    const b = turn.b({ status: 'failed', result: { error: 'model error' }, errorMessage: 'model error', completedAt: new Date() });
    hoisted.listAgentRuns.mockResolvedValue([b, a]);
    await notifyBackgroundSubagentEnd(b as never, 'failed', lift);
    expect(hoisted.enqueue).toHaveBeenCalledTimes(1);
    const input = hoisted.enqueue.mock.calls[0][1];
    expect(input.idempotencyKey).toBe(`bg-group:${turn.group}`);
    expect(input.text).toContain('The 2 tasks you handed over have all ended');
    expect(input.text).toContain('Three sources.');
    expect(input.text).toContain('failed: model error');
    // oldest first, both in the marker the clients read
    expect(input.metadata.backgroundSubagent.results.map((r: { runId: string }) => r.runId)).toEqual(['run_child-1', 'run_child-2']);
    expect(input.metadata.backgroundSubagent.group).toBe(turn.group);
    expect(input.display).toBe('researcher');
  });

  it('runs its turn on the version of the delegating turn: the draft too, and only in that agent\'s session', async () => {
    const turn = await turnWithTwoChildren({ agentVersion: null });
    const done = [turn.a({ status: 'succeeded', completedAt: new Date() }), turn.b({ status: 'succeeded', completedAt: new Date() })];
    hoisted.listAgentRuns.mockResolvedValue(done);
    await notifyBackgroundSubagentEnd(done[1] as never, 'succeeded', lift);
    expect(hoisted.enqueue.mock.calls[0][1].agentVersion).toBeNull();

    hoisted.enqueue.mockClear();
    const pinned = await turnWithTwoChildren({ agentVersion: 4 });
    const pinnedDone = [pinned.a({ status: 'succeeded', completedAt: new Date() }), pinned.b({ status: 'succeeded', completedAt: new Date() })];
    hoisted.listAgentRuns.mockResolvedValue(pinnedDone);
    await notifyBackgroundSubagentEnd(pinnedDone[0] as never, 'succeeded', lift);
    expect(hoisted.enqueue.mock.calls[0][1].agentVersion).toBe(4);

    hoisted.enqueue.mockClear();
    hoisted.findConversation.mockResolvedValue({ _id: 'conv-1', tenantId: 'tenant-1', projectId: 'proj-1', agentKey: 'other-agent' });
    await notifyBackgroundSubagentEnd(pinnedDone[0] as never, 'succeeded', lift);
    expect(hoisted.enqueue.mock.calls[0][1].agentVersion).toBeUndefined();
  });

  it('a busy session leaves it to the end of its turn, which reports it once', async () => {
    const turn = await turnWithTwoChildren();
    const done = [turn.a({ status: 'succeeded', completedAt: new Date() }), turn.b({ status: 'succeeded', completedAt: new Date() })];
    hoisted.listAgentRuns.mockResolvedValue(done);
    for (const runtimeStatus of ['running', 'requires_action']) {
      hoisted.findConversation.mockResolvedValue({ _id: 'conv-1', tenantId: 'tenant-1', projectId: 'proj-1', agentKey: 'lead', runtimeStatus });
      await notifyBackgroundSubagentEnd(done[1] as never, 'succeeded', lift);
    }
    expect(hoisted.enqueue).not.toHaveBeenCalled();

    hoisted.findConversation.mockResolvedValue({ _id: 'conv-1', tenantId: 'tenant-1', projectId: 'proj-1', agentKey: 'lead', runtimeStatus: 'idle' });
    const afterTurn = backgroundGroupsAfterTurn(settings(), { tenantDbName: 'tenant_acme', tenantId: 'tenant-1', projectId: 'proj-1' }, 'conv-1');
    expect(afterTurn).toBeTypeOf('function');
    await deliverReadyBackgroundGroups({ tenantDbName: 'tenant_acme', tenantId: 'tenant-1', projectId: 'proj-1' }, 'conv-1');
    // the group's two finished children are one report
    expect(hoisted.enqueue).toHaveBeenCalledTimes(1);
    expect(hoisted.enqueue.mock.calls[0][1].idempotencyKey).toBe(`bg-group:${turn.group}`);
    // an agent without the setting has no end-of-turn step
    expect(backgroundGroupsAfterTurn(resolveBackgroundSubagentsConfig(undefined), { tenantDbName: 't', tenantId: 't', projectId: 'p' }, 'c')).toBeUndefined();
  });

  it('writes nothing for a group stopped whole, nor for one a stored message already answers', async () => {
    const turn = await turnWithTwoChildren();
    const stopped = [turn.a({ status: 'canceled', completedAt: new Date() }), turn.b({ status: 'canceled', completedAt: new Date() })];
    hoisted.listAgentRuns.mockResolvedValue(stopped);
    await notifyBackgroundSubagentEnd(stopped[1] as never, 'canceled', lift);
    expect(hoisted.enqueue).not.toHaveBeenCalled();
    // nothing to write: marked, so that no later pass looks at it again
    expect(hoisted.markRun.mock.calls.map((c) => c[0])).toEqual(['child-1', 'child-2']);

    const done = [turn.a({ status: 'succeeded', completedAt: new Date() }), turn.b({ status: 'canceled', completedAt: new Date() })];
    hoisted.listAgentRuns.mockResolvedValue(done);
    hoisted.findConversation.mockResolvedValue({
      _id: 'conv-1', tenantId: 'tenant-1', projectId: 'proj-1', agentKey: 'lead',
    });
    hoisted.listMessages.mockResolvedValue([
      { id: 'm0', seq: 0, role: 'user', content: 'x', metadata: { origin: 'background_subagent', backgroundResults: [{ runId: 'run_child-1', name: 'researcher', status: 'succeeded' }] } },
    ]);
    await notifyBackgroundSubagentEnd(done[0] as never, 'succeeded', lift);
    expect(hoisted.enqueue).not.toHaveBeenCalled();
  });

  it('counts only the platform\'s own children of the group: a forged group key is not one', async () => {
    const turn = await turnWithTwoChildren();
    const a = turn.a({ status: 'succeeded', completedAt: new Date() });
    // b claims the group in its metadata, but its seal names none: it is not a member
    const forged = { ...turn.b({ status: 'running' }), metadata: { ...backgroundRunMetadata(null, { conversationId: 'conv-1', rootRunId: 'r', depth: 1, name: 'x' }, OWNER)!, [BG_META.group]: turn.group } };
    expect(readBackgroundSeal(forged as never)?.group).toBeUndefined();
    hoisted.listAgentRuns.mockResolvedValue([a, forged]);
    await notifyBackgroundSubagentEnd(a as never, 'succeeded', lift);
    expect(hoisted.enqueue).toHaveBeenCalledTimes(1);
    expect(hoisted.enqueue.mock.calls[0][1].metadata.backgroundSubagent.results).toHaveLength(1);
  });

  // PR Master round on b0bc95cf7, finding 1: the group ended while its session waited on an approval, and the
  // approval was answered after the retry window. It was never written, so no age cuts it off.
  it('a group that ended during a day-long approval is written when the resumed turn ends, once, and is then marked', async () => {
    const scope = { tenantDbName: 'tenant_acme', tenantId: 'tenant-1', projectId: 'proj-1' };
    const turn = await turnWithTwoChildren();
    const dayAgo = new Date(Date.now() - 21 * 3_600_000);
    const done = [turn.a({ status: 'succeeded', result: { text: 'Three sources.' }, completedAt: dayAgo }), turn.b({ status: 'succeeded', completedAt: dayAgo })];
    hoisted.listAgentRuns.mockResolvedValue(done);
    hoisted.findConversation.mockResolvedValue({ _id: 'conv-1', tenantId: 'tenant-1', projectId: 'proj-1', agentKey: 'lead', runtimeStatus: 'requires_action' });
    await notifyBackgroundSubagentEnd(done[1] as never, 'succeeded', lift);
    expect(hoisted.enqueue).not.toHaveBeenCalled();
    expect(hoisted.markRun).not.toHaveBeenCalled();
    // meanwhile the screens and the status tool still show it, however long ago it ended
    expect(pendingBackgroundChildren(done as never, { _id: 'conv-1', messages: [] } as never).map((run) => run._id)).toEqual(['child-1', 'child-2']);
    expect(await describeBackgroundTasks({ scope, conversationId: 'conv-1', answered: new Set() })).toContain('(run_child-1): finished');

    // 21 hours later the approval is answered and its turn ends; nothing of before is in memory (a restart)
    hoisted.findConversation.mockResolvedValue({ _id: 'conv-1', tenantId: 'tenant-1', projectId: 'proj-1', agentKey: 'lead', runtimeStatus: 'idle' });
    await deliverReadyBackgroundGroups(scope, 'conv-1');
    expect(hoisted.enqueue).toHaveBeenCalledTimes(1);
    expect(hoisted.enqueue.mock.calls[0][1].idempotencyKey).toBe(`bg-group:${turn.group}`);
    expect(hoisted.enqueue.mock.calls[0][1].text).toContain('Three sources.');
    // every member marked, durably, only once it ended
    expect(hoisted.markRun.mock.calls.map((c) => c[0])).toEqual(['child-1', 'child-2']);
    expect(hoisted.markRun.mock.calls[0].slice(1, 4)).toEqual(['tenant-1', 'proj-1', { status: ['succeeded', 'failed', 'canceled'] }]);
    expect(Object.keys(hoisted.markRun.mock.calls[0][4])).toEqual([BG_META.reported]);

    // marked: no later pass writes it again (the turn's end, a tasks read), and the screens let it go after the window
    const marked = done.map((run) => ({ ...run, metadata: { ...run.metadata, [BG_META.reported]: new Date().toISOString() } }));
    hoisted.listAgentRuns.mockResolvedValue(marked);
    await deliverReadyBackgroundGroups(scope, 'conv-1');
    await reconcileBackgroundDeliveries(marked as never, lift as never);
    expect(hoisted.enqueue).toHaveBeenCalledTimes(1);
    expect(pendingBackgroundChildren(marked as never, { _id: 'conv-1', messages: [] } as never)).toEqual([]);
    // and a group one member of which is marked (a mark write that failed for the other) is not written again
    hoisted.markRun.mockClear();
    hoisted.listAgentRuns.mockResolvedValue([marked[0], done[1]]);
    await notifyBackgroundSubagentEnd(done[1] as never, 'succeeded', lift);
    expect(hoisted.enqueue).toHaveBeenCalledTimes(1);
    expect(hoisted.markRun.mock.calls.map((c) => c[0])).toEqual(['child-2']);
  });

  // PR Master round on 646b75899: an inbox that takes nothing (no host, or not available right now) is not a delivery.
  it('a group no inbox took stays unmarked and owed, and is written and marked once an inbox takes it', async () => {
    const turn = await turnWithTwoChildren();
    const done = [turn.a({ status: 'succeeded', completedAt: new Date() }), turn.b({ status: 'succeeded', completedAt: new Date() })];
    hoisted.listAgentRuns.mockResolvedValue(done);
    hoisted.enqueue.mockResolvedValue(null);
    await notifyBackgroundSubagentEnd(done[1] as never, 'succeeded', lift);
    // tried as a failed delivery is (every attempt), never marked
    expect(hoisted.enqueue).toHaveBeenCalledTimes(6);
    expect(hoisted.markRun).not.toHaveBeenCalled();
    await reconcileBackgroundDeliveries(done as never, lift as never);
    expect(hoisted.markRun).not.toHaveBeenCalled();
    expect(pendingBackgroundChildren(done as never, { _id: 'conv-1', messages: [] } as never)).toHaveLength(2);

    // the inbox is back: the next pass writes it, once, and marks it
    hoisted.enqueue.mockClear();
    hoisted.enqueue.mockResolvedValue({ id: 'queued-1' });
    await reconcileBackgroundDeliveries(done as never, lift as never);
    expect(hoisted.enqueue).toHaveBeenCalledTimes(1);
    expect(hoisted.markRun.mock.calls.map((c) => c[0])).toEqual(['child-1', 'child-2']);
  });

  // PR Master round on b0bc95cf7, finding 2: the whole message, its words and notices included, fits one inbox message.
  it('one message holds a whole group within what the inbox takes: every result in it, a cut one saying so', () => {
    const CUT = '(cut here: the rest is in its own session)';
    const LEFT_OUT = '(left out here: it is in its own session)';
    const ends = (section: string) => [CUT, `${CUT}.`, LEFT_OUT, `${LEFT_OUT}.`].some((notice) => section.endsWith(notice));
    const member = (i: number, over: Record<string, unknown> = {}) => ({
      _id: `c${i}`, status: 'succeeded', errorMessage: null, result: { text: `${i}:`.padEnd(2_000, 'x') },
      metadata: { [BG_META.name]: `worker-${i}` }, ...over,
    });
    const check = (members: ReturnType<typeof member>[]) => {
      const text = backgroundGroupText(members as never, lift);
      expect(text.length).toBeLessThanOrEqual(BACKGROUND_MESSAGE_MAX_CHARS);
      const sections = text.split('\n\n---\n\n').slice(1);
      expect(sections).toHaveLength(members.length);
      members.forEach((run, i) => expect(sections[i]).toContain(`"worker-${i}" (run_${run._id})`));
      return sections;
    };
    // the review's case: 20 children with 2,000 characters each (33,136 characters before), every one cut and saying so
    expect(check(Array.from({ length: 20 }, (_, i) => member(i))).every(ends)).toBe(true);
    // the largest group a session can start (100), long answers and oversized errors: each result named and marked
    const hundred = Array.from({ length: 100 }, (_, i) => (i % 2
      ? member(i, { status: 'failed', result: {}, errorMessage: 'e'.repeat(50_000) })
      : member(i, { result: { text: 'y'.repeat(30_000) } })));
    expect(check(hundred).every(ends)).toBe(true);
    // a short group stays whole; a long name is cut to its first 80 characters
    const whole = check([member(0, { result: { text: 'Three sources.' } }), member(1, { result: { text: 'Two.' } })]);
    expect(whole.map((section) => section.split('\n\n')[1])).toEqual(['Three sources.', 'Two.']);
    expect(backgroundGroupText([member(0, { metadata: { [BG_META.name]: 'n'.repeat(500) } })] as never, lift)).toContain(`"${'n'.repeat(80)}" (run_c0)`);
    // a single failure with an oversized error is cut too, and says so
    const single = backgroundResultText({ _id: 'c1', status: 'failed', errorMessage: 'z'.repeat(50_000), metadata: {} } as never, { text: null, error: null });
    expect(single.length).toBeLessThan(2_200);
    expect(single.endsWith(`${CUT}.`)).toBe(true);
  });

  it('reconcile reports a group once, whatever number of its children it is handed', async () => {
    const turn = await turnWithTwoChildren();
    const done = [turn.a({ status: 'succeeded', completedAt: new Date() }), turn.b({ status: 'succeeded', completedAt: new Date() })];
    hoisted.listAgentRuns.mockResolvedValue(done);
    await reconcileBackgroundDeliveries(done as never, lift as never);
    expect(hoisted.enqueue).toHaveBeenCalledTimes(1);
  });

  it('the screens list the group\'s finished children until its results are answered', async () => {
    const turn = await turnWithTwoChildren();
    const legacyDone = { ...turn.a({ _id: 'old', status: 'succeeded', completedAt: new Date() }), metadata: backgroundRunMetadata(null, { conversationId: 'conv-1', rootRunId: 'r', depth: 1, name: 'old' }, OWNER)! };
    const a = turn.a({ status: 'succeeded', completedAt: new Date() });
    const b = turn.b({ status: 'running' });
    const conversation = { _id: 'conv-1', messages: [] };
    expect(pendingBackgroundChildren([b, a, legacyDone] as never, conversation as never).map((run) => run._id)).toEqual(['child-1', 'child-2']);
    // answered: gone, and a group stopped whole is not listed either
    const answered = { _id: 'conv-1', messages: [{ role: 'user', content: 'x', metadata: { backgroundResults: [{ runId: 'run_child-1' }] } }] };
    const bDone = turn.b({ status: 'succeeded', completedAt: new Date() });
    expect(pendingBackgroundChildren([a, bDone] as never, answered as never)).toEqual([]);
    const stopped = [turn.a({ status: 'canceled', completedAt: new Date() }), turn.b({ status: 'canceled', completedAt: new Date() })];
    expect(pendingBackgroundChildren(stopped as never, conversation as never)).toEqual([]);
  });

  it('the status tool tells what is at work and what the finished ones returned, after their tags reach the session', async () => {
    const turn = await turnWithTwoChildren();
    const a = turn.a({ status: 'succeeded', result: { text: 'Three sources.' }, startedAt: new Date(Date.now() - 50_000), completedAt: new Date(Date.now() - 10_000) });
    const b = turn.b({ status: 'running', startedAt: new Date(Date.now() - 20_000) });
    hoisted.listAgentRuns.mockResolvedValue([b, a]);
    hoisted.findRestricted.mockResolvedValue([{ _id: 'child-1-conv', createdBy: 'user-1', kbRestricted: ['hr'] }]);
    const text = await describeBackgroundTasks({ scope: { tenantDbName: 'tenant_acme', tenantId: 'tenant-1', projectId: 'proj-1' }, conversationId: 'conv-1', answered: new Set() });
    expect(text).toContain('"researcher" (run_child-1): finished after 40 s. What it returned:\nThree sources.');
    expect(text).toContain('"researcher" (run_child-2): working, for 20 s.');
    expect(text).toContain('1 of 2 background tasks are still at work');
    expect(hoisted.addRestriction).toHaveBeenCalledWith('conv-1', ['hr']);
    // what the session already answered is not told again
    hoisted.listAgentRuns.mockResolvedValue([a]);
    expect(await describeBackgroundTasks({ scope: { tenantDbName: 'tenant_acme', tenantId: 'tenant-1', projectId: 'proj-1' }, conversationId: 'conv-1', answered: new Set(['run_child-1']) }))
      .toBe('No background task of this conversation is at work or waiting to be reported.');
  });

  it('the turn\'s message marker carries every result of a group', () => {
    const item = (marker: unknown) => ({ from: { kind: 'agent' }, metadata: { backgroundSubagent: marker } });
    const group = { group: 'g1', results: [{ runId: 'run_a', name: 'a', status: 'succeeded' }, { runId: 'run_b', name: null, status: 'failed' }] };
    expect(backgroundResultOrigin([item(group)])?.backgroundResults).toEqual([
      { runId: 'run_a', name: 'a', status: 'succeeded' },
      { runId: 'run_b', name: null, status: 'failed' },
    ]);
    // a malformed entry spoils the marker: the message is shown as it is
    expect(backgroundResultOrigin([item({ group: 'g1', results: [{ runId: 'run_a', status: 'succeeded' }, { name: 'x' }] })])).toBeUndefined();
    expect(backgroundResultOrigin([item({ group: 'g1', results: [] })])).toBeUndefined();
  });

  it('a started task tells the model to end its turn and how to look at it meanwhile', () => {
    const text = backgroundStartedText('researcher', 'child-1');
    expect(text).toContain('all their results arrive in this conversation together');
    expect(text).toContain('end your turn');
    expect(text).toContain('check_background_tasks');
  });
});

describe('reserved run metadata', () => {
  const parent = { conversationId: 'conv-1', runId: 'p1', rootRunId: 'run_p1', depth: 1, name: 'researcher' };
  const owner = { tenantId: 'tenant-1', projectId: 'proj-1', userId: 'user-1' };

  it('drops a caller\'s bg_* keys, whatever the case, and keeps the rest', () => {
    expect(withoutReservedRunMetadata({ ticket: 'T-1', bg_parent_conversation: 'conv-victim', BG_Name: 'x' })).toEqual({ ticket: 'T-1' });
    expect(withoutReservedRunMetadata({ bg_seal: 'x' })).toBeNull();
    expect(withoutReservedRunMetadata({ bg_inline: 'summarizer' })).toBeNull();
    expect(backgroundRunMetadata({ ticket: 'T-1', bg_parent_conversation: 'conv-victim' }, undefined, owner)).toEqual({ ticket: 'T-1' });
  });

  it('stamps the link only from the platform\'s typed parent, and its own value wins over a forged key', () => {
    const metadata = backgroundRunMetadata({ bg_parent_conversation: 'conv-victim' }, parent, owner)!;
    expect(metadata[BG_META.parentConversation]).toBe('conv-1');
    expect(metadata[BG_META.depth]).toBe('1');
    expect(readBackgroundSeal({ ...owner, metadata })).toEqual({ conversationId: 'conv-1' });
  });

  it('a seal opens only for the run it was made for', () => {
    const metadata = backgroundRunMetadata(null, parent, owner)!;
    expect(readBackgroundSeal({ ...owner, metadata })).not.toBeNull();
    expect(readBackgroundSeal({ ...owner, projectId: 'proj-2', metadata })).toBeNull();
    expect(readBackgroundSeal({ ...owner, tenantId: 'tenant-2', metadata })).toBeNull();
    expect(readBackgroundSeal({ ...owner, userId: 'user-2', metadata })).toBeNull();
    const flipped = metadata.bg_seal.slice(0, 20) + (metadata.bg_seal[20] === 'A' ? 'B' : 'A') + metadata.bg_seal.slice(21);
    expect(readBackgroundSeal({ ...owner, metadata: { ...metadata, bg_seal: flipped } })).toBeNull();
    expect(readBackgroundSeal({ ...owner, metadata: null })).toBeNull();
  });

  it('carries the tool call and, for an inline child, what it runs: read from the seal only', () => {
    const target: InlineSubagentTarget = { name: 'summarizer', agentKey: 'lead', config: { systemPrompt: 'Summarise.' }, reach: { source: 'flow' } };
    const metadata = backgroundRunMetadata(null, { ...parent, toolCallId: 'call_1', inline: target }, owner)!;
    expect(metadata[BG_META.toolCall]).toBe('call_1');
    // the plain key holds the name only, for lists; the config and reach are sealed
    expect(metadata[BG_META.inline]).toBe('summarizer');
    expect(JSON.stringify(metadata)).not.toContain('Summarise.');
    expect(readBackgroundSeal({ ...owner, metadata })).toMatchObject({ inline: target });
    const run = { ...owner, agentKey: 'lead', metadata };
    expect(inlineSubagentOfRun(run)).toEqual(target);
    // the plain key edited to another entry: the seal's value wins
    expect(inlineSubagentOfRun({ ...run, metadata: { ...metadata, [BG_META.inline]: 'other' } })).toEqual(target);
    // a run of another agent never takes it
    expect(inlineSubagentOfRun({ ...run, agentKey: 'other-agent' })).toBeUndefined();
    // a ref child, and a plain key without a seal, run no inline entry
    expect(inlineSubagentOfRun({ ...run, metadata: backgroundRunMetadata(null, parent, owner) })).toBeUndefined();
    expect(inlineSubagentOfRun({ ...run, metadata: { [BG_META.inline]: 'summarizer', [BG_META.parentConversation]: 'conv-1' } })).toBeUndefined();
  });

  it('the invocation APIs refuse the keys', () => {
    expect(parseRunMetadata({ bg_parent_conversation: 'conv-victim' })).toEqual({ ok: false, message: expect.stringContaining('reserved') });
    expect(parseRunMetadata({ bg_inline: 'summarizer' })).toEqual({ ok: false, message: expect.stringContaining('reserved') });
    expect(parseRunMetadata({ ticket: 'T-1' })).toEqual({ ok: true, metadata: { ticket: 'T-1' } });
  });
});

describe('cancelBackgroundChildren', () => {
  it('cancels the children still running of a canceled parent', async () => {
    hoisted.listAgentRuns.mockResolvedValue([{ _id: 'k1' }, { _id: 'k2' }]);
    const count = await cancelBackgroundChildren({ _id: 'p1', tenantDbName: 'tenant_acme', tenantId: 'tenant-1', projectId: 'proj-1' } as never);
    expect(count).toBe(2);
    expect(hoisted.listAgentRuns.mock.calls[0][1].metadata).toEqual({ [BG_META.parentRun]: 'run_p1' });
    expect(hoisted.cancelAgentRun).toHaveBeenCalledTimes(2);
  });
});
