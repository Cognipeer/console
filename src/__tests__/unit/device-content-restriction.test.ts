/**
 * Content from a person's own device (rag/access/exposure.ts `DEVICE_CONTENT_TAG`) and what depends on it:
 *
 *   - the mark travels with the knowledge base marks but names no knowledge base;
 *   - a stored copy that carries it is read only by the person it was made for: no administrator exception opens it,
 *     not even next to a knowledge base the viewer administers;
 *   - work that carries it keeps what it learns in the session (memory);
 *   - the egress gate (agentDeviceContentEgress.ts): once the session holds device content, the tools that send data
 *     out of it are off (isolated) or ask every time (isolation off), and refused where nobody can be asked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  serviceActionAllowed: vi.fn(),
  findRagModuleByKey: vi.fn(),
}));

// TRAP: factories must be synchronous (an async vi.mock factory silently fails to intercept).
vi.mock('@/server/api/fastify-utils', () => ({ serviceActionAllowedForRequest: h.serviceActionAllowed }));
vi.mock('@/lib/database', () => ({
  getDatabase: vi.fn(),
  runWithTenantScope: async (_tenantDbName: string, fn: (db: unknown) => unknown) => fn({ findRagModuleByKey: h.findRagModuleByKey }),
}));
vi.mock('@/lib/services/memory/memoryService', () => ({
  addMemory: vi.fn(),
  listMemoryItems: vi.fn(),
  getMemoryStore: vi.fn(),
  searchMemories: vi.fn(),
  updateMemoryItem: vi.fn(),
}));

import type { FastifyRequest } from 'fastify';
import {
  DEVICE_CONTENT_TAG,
  KnowledgeExposure,
  hasDeviceContent,
  noteRestrictedKnowledge,
  parseRestrictedKnowledgeTag,
  restrictedKnowledgeTagsOf,
  runWithKnowledgeExposure,
} from '@/lib/services/rag/access/exposure';
import { restrictedKnowledgeReaderFor } from '@/server/api/restrictedKnowledgeRequest';
import { memoryWriteWithheld } from '@/lib/services/agents/agentMemoryAdapter';
import {
  DEVICE_EGRESS_CHANGED_SINCE_APPROVAL,
  DEVICE_EGRESS_NO_APPROVER,
  DEVICE_EGRESS_UNCHECKED,
  buildDeviceEgressGate,
  coworkIsolation,
  deviceEgressApprovalPrompt,
  deviceEgressDestinations,
  isolatedRefusal,
  sandboxReachesOut,
  type DeviceEgressGate,
  type DeviceEgressInput,
} from '@/lib/services/agents/agentDeviceContentEgress';

const KB_TAG = 'p1:handbook';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('the device mark', () => {
  it('is kept with the knowledge base marks but names no knowledge base', () => {
    expect(parseRestrictedKnowledgeTag(DEVICE_CONTENT_TAG)).toBeNull();
    expect(restrictedKnowledgeTagsOf([KB_TAG, DEVICE_CONTENT_TAG, 'junk', DEVICE_CONTENT_TAG])).toEqual([DEVICE_CONTENT_TAG, KB_TAG].sort());
    expect(hasDeviceContent([KB_TAG, DEVICE_CONTENT_TAG])).toBe(true);
    expect(hasDeviceContent([KB_TAG])).toBe(false);
    expect(hasDeviceContent(undefined)).toBe(false);
  });

  it('is stored on the record through the exposure, once', async () => {
    const stored: string[][] = [];
    const exposure = new KnowledgeExposure({ parent: null, onRestricted: async (added) => { stored.push(added); } });
    await runWithKnowledgeExposure(exposure, async () => {
      await noteRestrictedKnowledge([DEVICE_CONTENT_TAG]);
      await noteRestrictedKnowledge([DEVICE_CONTENT_TAG]);
    });
    expect(stored).toEqual([[DEVICE_CONTENT_TAG]]);
    expect(exposure.restricted).toBe(true);
  });
});

describe('who reads a copy that holds device content', () => {
  const session = () => ({}) as FastifyRequest;
  const viewer = (id: string | null) => ({ tenantDbName: 't', viewerUserId: id });

  beforeEach(() => {
    h.findRagModuleByKey.mockResolvedValue({ key: 'handbook', projectId: 'p1', access: { enabled: true } });
    // The viewer administers every knowledge base there is.
    h.serviceActionAllowed.mockResolvedValue(true);
  });

  it('the person it was made for', async () => {
    expect(await restrictedKnowledgeReaderFor(session(), viewer('u1')).mayRead([DEVICE_CONTENT_TAG], ['u1'])).toBe(true);
  });

  it('nobody else: no administrator exception, and the engine is not asked about the device', async () => {
    const reader = restrictedKnowledgeReaderFor(session(), viewer('admin'));
    expect(await reader.mayRead([DEVICE_CONTENT_TAG], ['u1'])).toBe(false);
    expect(h.serviceActionAllowed).not.toHaveBeenCalled();
    expect(h.findRagModuleByKey).not.toHaveBeenCalled();
    // A knowledge base the viewer administers does not open the device content next to it.
    expect(await reader.mayRead([KB_TAG], ['u1'])).toBe(true);
    expect(await reader.mayRead([KB_TAG, DEVICE_CONTENT_TAG], ['u1'])).toBe(false);
  });
});

describe('memory of work that holds device content', () => {
  it('stays in the session', async () => {
    const exposure = new KnowledgeExposure({ parent: null });
    await runWithKnowledgeExposure(exposure, async () => {
      expect(memoryWriteWithheld('workspace')).toBe(false);
      await noteRestrictedKnowledge([DEVICE_CONTENT_TAG]);
      expect(memoryWriteWithheld('workspace')).toBe(true);
      expect(memoryWriteWithheld('tenant')).toBe(true);
      expect(memoryWriteWithheld('session')).toBe(false);
    });
  });
});

describe('the isolation of a run', () => {
  it('is isolated unless the Cowork tools say otherwise', () => {
    expect(coworkIsolation(null)).toBe(true);
    expect(coworkIsolation(undefined)).toBe(true);
    // Tools withheld: the flag means nothing.
    expect(coworkIsolation({ tools: [], isolated: false })).toBe(true);
    expect(coworkIsolation({ tools: [{}] })).toBe(true);
    expect(coworkIsolation({ tools: [{}], isolated: true })).toBe(true);
    expect(coworkIsolation({ tools: [{}], isolated: false })).toBe(false);
  });
});

describe('the tools that send data out', () => {
  it('a sandbox passes data on unless it is cut off from the network and serves no preview', () => {
    expect(sandboxReachesOut(undefined)).toBe(true);
    expect(sandboxReachesOut({})).toBe(true);
    expect(sandboxReachesOut({ blockNetwork: true })).toBe(false);
    expect(sandboxReachesOut({ blockNetwork: true, preview: { enabled: true } })).toBe(true);
    expect(sandboxReachesOut({ blockNetwork: false, preview: { enabled: false } })).toBe(true);
  });

  it('names each of them with where it may send the data', () => {
    const egress = deviceEgressDestinations({
      bound: [{ name: 'crm_search' }, { name: 'web_search' }],
      client: [{ name: 'open_ticket' }, { name: 'crm_search' }],
      sandbox: { tools: [{ name: 'sandbox_exec' }], reachesOut: true },
      reminderSet: 'reminder_set',
      delegation: ['delegate'],
    });
    expect(Object.fromEntries(egress)).toEqual({
      crm_search: 'the tool "crm_search"',
      web_search: 'the tool "web_search"',
      open_ticket: 'the app that runs "open_ticket"',
      sandbox_exec: 'the sandbox, which can reach the network',
      reminder_set: 'a reminder that runs later',
      delegate: 'a sub-agent, which can pass them on with its own tools',
    });
    const quiet = deviceEgressDestinations({
      bound: [],
      client: [],
      sandbox: { tools: [{ name: 'sandbox_exec' }], reachesOut: false },
      delegation: [],
    });
    expect(quiet.size).toBe(0);
  });
});

describe('the egress gate', () => {
  const EGRESS = new Map([['web_search', 'the tool "web_search"'], ['subagent_start', 'a background sub-agent']]);

  const gateOf = (input: Partial<DeviceEgressInput>): DeviceEgressGate | null => buildDeviceEgressGate({
    egress: EGRESS,
    isolated: true,
    canAsk: true,
    coworkOffered: true,
    ...input,
  });
  type Hook = (input: unknown, ctx: unknown) => unknown;
  const useTool = (gate: DeviceEgressGate, toolName: string) => (gate.plugin.hooks!.preToolUse as unknown as Hook)(
    { toolName, toolCallId: 'call-1', args: {}, tool: { name: toolName }, executionCount: 0 },
    {},
  );
  const menu = (gate: DeviceEgressGate, names: string[]) => (gate.plugin.hooks!.preModelCall as unknown as Hook)(
    { messages: [], tools: names.map((name) => ({ name })), params: {}, model: null, iteration: 1 },
    {},
  ) as { tools?: Array<{ name: string }> } | undefined;

  it('is not built for a run that can hold no device content, or has nothing that sends data out', () => {
    expect(gateOf({ coworkOffered: false })).toBeNull();
    expect(gateOf({ coworkOffered: false, sessionMarks: [KB_TAG] })).toBeNull();
    expect(gateOf({ egress: new Map() })).toBeNull();
    expect(gateOf({ coworkOffered: false, sessionMarks: [DEVICE_CONTENT_TAG] })).not.toBeNull();
  });

  it('refuses nothing until device content enters, then hides and refuses those tools (isolated)', async () => {
    const exposure = new KnowledgeExposure({ parent: null });
    const gate = gateOf({ exposure })!;
    expect(gate.plugin.failureMode).toBe('closed');
    expect(gate.plugin.inheritToSubagents).toBe(false);
    expect(gate.plugin.mayRequireApproval).toBe(false);
    expect(gate.promptNote).toMatch(/^Once you read anything from the user's device/);
    expect(useTool(gate, 'web_search')).toBeUndefined();
    expect(menu(gate, ['web_search', 'cowork_read_file'])).toBeUndefined();

    // A knowledge base mark is not device content.
    await exposure.note([KB_TAG]);
    expect(useTool(gate, 'web_search')).toBeUndefined();

    await exposure.note([DEVICE_CONTENT_TAG]);
    expect(gate.holdsDeviceContent()).toBe(true);
    expect(useTool(gate, 'web_search')).toEqual({ decision: 'deny', reason: isolatedRefusal('the tool "web_search"') });
    expect(useTool(gate, 'subagent_start')).toEqual({ decision: 'deny', reason: isolatedRefusal('a background sub-agent') });
    // The device's own tools and everything that keeps data in the conversation go on.
    expect(useTool(gate, 'cowork_read_file')).toBeUndefined();
    expect(menu(gate, ['web_search', 'cowork_read_file', 'subagent_start', 'session_files_create'])?.tools?.map((tool) => tool.name))
      .toEqual(['cowork_read_file', 'session_files_create']);
    expect(menu(gate, ['cowork_read_file'])).toBeUndefined();
  });

  it('a run that can get device content only from a canvas stands by, tells the model nothing, and closes once it holds some', async () => {
    const exposure = new KnowledgeExposure({ parent: null });
    // No Cowork, nothing held, no canvas to read: no gate.
    expect(gateOf({ exposure, coworkOffered: false, deviceContentMayEnter: false })).toBeNull();
    const gate = gateOf({ exposure, coworkOffered: false, deviceContentMayEnter: true })!;
    expect(gate.promptNote).toBeNull();
    expect(gate.plugin.mayRequireApproval).toBe(false);
    expect(useTool(gate, 'web_search')).toBeUndefined();
    expect(menu(gate, ['web_search', 'canvas_read'])).toBeUndefined();

    // A canvas read marks the session (the canvas module): the same rule as after a Cowork tool.
    await exposure.note([DEVICE_CONTENT_TAG]);
    expect(useTool(gate, 'web_search')).toEqual({ decision: 'deny', reason: isolatedRefusal('the tool "web_search"') });
    expect(menu(gate, ['web_search', 'canvas_read'])?.tools?.map((tool) => tool.name)).toEqual(['canvas_read']);
  });

  it('a session that already holds device content starts closed and says so', () => {
    const gate = gateOf({ sessionMarks: [DEVICE_CONTENT_TAG], coworkOffered: false })!;
    expect(gate.holdsDeviceContent()).toBe(true);
    expect(gate.promptNote).toMatch(/^This conversation holds files or results from the user's own device\. To keep them here/);
    expect(useTool(gate, 'web_search')).toMatchObject({ decision: 'deny' });
  });

  it('asks the person for every call when isolation is off, naming where the data may go', () => {
    const gate = gateOf({ isolated: false, sessionMarks: [DEVICE_CONTENT_TAG] })!;
    expect(gate.plugin.mayRequireApproval).toBe(true);
    expect(gate.promptNote).toMatch(/Every call of a tool that sends data out of the conversation asks the user first/);
    expect(useTool(gate, 'web_search')).toEqual({ decision: 'ask', approvalPrompt: deviceEgressApprovalPrompt('the tool "web_search"') });
    expect(useTool(gate, 'web_search')).toMatchObject({ decision: 'ask' });
    // Nothing is hidden: the person decides each call.
    expect(menu(gate, ['web_search', 'cowork_read_file'])).toBeUndefined();
  });

  it('refuses where nobody can be asked, even with isolation off', () => {
    const gate = gateOf({ isolated: false, canAsk: false, sessionMarks: [DEVICE_CONTENT_TAG] })!;
    expect(gate.plugin.mayRequireApproval).toBe(false);
    expect(useTool(gate, 'web_search')).toEqual({ decision: 'deny', reason: DEVICE_EGRESS_NO_APPROVER });
  });

  describe('a tool that sends data out in some calls only (a change to a canvas others can open)', () => {
    const SHARED = 'the canvas "Plan", which other people can open';
    // The count of changes to who can open the canvas that the answer is read at.
    let revision = 7;
    const judge = vi.fn(async (_toolName: string, args: unknown) => ({
      destination: (args as { canvas_id?: string }).canvas_id === 'shared' ? SHARED : null,
      revision,
    }));
    const conditional = { tools: ['canvas_edit', 'canvas_rewrite'], judge, bindingArg: 'reach_check', description: 'changing a canvas other people can open' };
    const useCall = (gate: DeviceEgressGate, toolName: string, args: unknown, state: unknown = {}) => (gate.plugin.hooks!.preToolUse as unknown as Hook)(
      { toolName, toolCallId: 'call-1', args, tool: { name: toolName }, executionCount: 0 },
      { state },
    );
    beforeEach(() => {
      revision = 7;
      judge.mockClear();
    });

    it('is looked at call by call once device content entered, and stays on the menu', async () => {
      const exposure = new KnowledgeExposure({ parent: null });
      // Built for it alone (no other tool sends data out).
      const gate = gateOf({ egress: new Map(), conditional, exposure })!;
      expect(gate).not.toBeNull();
      expect(gate.promptNote).toBe('Once you read anything from the user\'s device, changing a canvas other people can open is turned off for the rest of this conversation.');
      expect(useCall(gate, 'canvas_rewrite', { canvas_id: 'shared' })).toBeUndefined();
      expect(judge).not.toHaveBeenCalled();

      await exposure.note([DEVICE_CONTENT_TAG]);
      expect(await useCall(gate, 'canvas_rewrite', { canvas_id: 'shared' })).toMatchObject({ decision: 'deny', reason: isolatedRefusal(SHARED) });
      expect(judge).toHaveBeenCalledWith('canvas_rewrite', { canvas_id: 'shared' });
      // Let through, tied to the count it was judged at: its write lands only while the canvas is still at it.
      expect(await useCall(gate, 'canvas_edit', { canvas_id: 'mine' })).toEqual({ args: { canvas_id: 'mine', reach_check: 7 } });
      // Not one of them: not looked at.
      expect(useCall(gate, 'canvas_create', { title: 'x' })).toBeUndefined();
      expect(judge).toHaveBeenCalledTimes(2);
      expect(menu(gate, ['canvas_create', 'canvas_edit', 'canvas_rewrite'])).toBeUndefined();
    });

    it('writes the binding itself: what the model put there is replaced, or dropped while nothing is judged', async () => {
      const exposure = new KnowledgeExposure({ parent: null });
      const gate = gateOf({ egress: new Map(), conditional, exposure })!;
      expect(useCall(gate, 'canvas_edit', { canvas_id: 'mine', reach_check: 3 })).toEqual({ args: { canvas_id: 'mine' } });
      expect(useCall(gate, 'canvas_edit', { canvas_id: 'mine' })).toBeUndefined();
      await exposure.note([DEVICE_CONTENT_TAG]);
      expect(await useCall(gate, 'canvas_edit', { canvas_id: 'mine', reach_check: 3 })).toEqual({ args: { canvas_id: 'mine', reach_check: 7 } });
    });

    it('follows isolation like the other tools, and its note follows theirs', async () => {
      const closed = gateOf({ sessionMarks: [DEVICE_CONTENT_TAG], conditional })!;
      expect(closed.promptNote).toMatch(/say so briefly\. Changing a canvas other people can open is off too\.$/);
      expect(await useCall(closed, 'canvas_edit', { canvas_id: 'shared' })).toMatchObject({ decision: 'deny' });

      const asking = gateOf({ isolated: false, sessionMarks: [DEVICE_CONTENT_TAG], conditional })!;
      expect(asking.promptNote).toMatch(/asks the user first\. Changing a canvas other people can open asks the user first too\.$/);
      // The approval is asked for the call as judged: the stored arguments carry the count.
      expect(await useCall(asking, 'canvas_rewrite', { canvas_id: 'shared' })).toEqual({
        decision: 'ask',
        approvalPrompt: deviceEgressApprovalPrompt(SHARED),
        args: { canvas_id: 'shared', reach_check: 7 },
      });

      const nobody = gateOf({ isolated: false, canAsk: false, sessionMarks: [DEVICE_CONTENT_TAG], conditional })!;
      expect(await useCall(nobody, 'canvas_rewrite', { canvas_id: 'shared' })).toMatchObject({ decision: 'deny', reason: DEVICE_EGRESS_NO_APPROVER });
    });

    it('an approved call runs only at the count the person approved it at', async () => {
      const gate = gateOf({ isolated: false, sessionMarks: [DEVICE_CONTENT_TAG], conditional })!;
      const approvedArgs = { canvas_id: 'shared', reach_check: 7 };
      const resumed = { pendingApprovals: [{ id: 'a1', toolCallId: 'call-1', toolName: 'canvas_rewrite', args: approvedArgs, status: 'approved', approvedArgs }] };
      // The SDK first runs the model's call past the gate, then the approved arguments when they differ.
      expect(await useCall(gate, 'canvas_rewrite', { canvas_id: 'shared' }, resumed)).toMatchObject({ args: approvedArgs });
      expect(await useCall(gate, 'canvas_rewrite', approvedArgs, resumed)).toBeUndefined();

      // Somebody was given the canvas while the person was asked: the approval does not cover them.
      revision = 8;
      expect(await useCall(gate, 'canvas_rewrite', { canvas_id: 'shared' }, resumed)).toMatchObject({ args: { canvas_id: 'shared', reach_check: 8 } });
      expect(await useCall(gate, 'canvas_rewrite', approvedArgs, resumed)).toEqual({ decision: 'deny', reason: DEVICE_EGRESS_CHANGED_SINCE_APPROVAL });
      // (an approval of another call, or one not decided yet, counts for nothing here)
      const other = { pendingApprovals: [{ ...resumed.pendingApprovals[0], toolCallId: 'call-2' }] };
      expect(await useCall(gate, 'canvas_rewrite', approvedArgs, other)).toMatchObject({ decision: 'ask', args: { reach_check: 8 } });
    });

    it.each(['canvas_edit', 'canvas_rewrite'])('an approved %s follows the isolation of the run it resumes in', async (toolName) => {
      const approvedArgs = { canvas_id: 'shared', reach_check: 7 };
      const resumed = { pendingApprovals: [{ id: 'a1', toolCallId: 'call-1', toolName, args: approvedArgs, status: 'approved' }] };
      const isolated = gateOf({ isolated: true, sessionMarks: [DEVICE_CONTENT_TAG], conditional })!;

      expect(await useCall(isolated, toolName, { canvas_id: 'shared' }, resumed)).toMatchObject({ decision: 'deny', reason: isolatedRefusal(SHARED) });
      expect(await useCall(isolated, toolName, approvedArgs, resumed)).toMatchObject({ decision: 'deny', reason: isolatedRefusal(SHARED) });
    });

    it('a lookup that cannot read the canvas is refused, and is not offered for approval', async () => {
      const unread = { ...conditional, judge: async () => ({ destination: 'a canvas that other people may be able to open' }) };
      const isolated = gateOf({ sessionMarks: [DEVICE_CONTENT_TAG], conditional: unread })!;
      expect(await useCall(isolated, 'canvas_rewrite', { canvas_id: 'x' })).toEqual({
        decision: 'deny',
        reason: isolatedRefusal('a canvas that other people may be able to open'),
        args: { canvas_id: 'x' },
      });
      const asking = gateOf({ isolated: false, sessionMarks: [DEVICE_CONTENT_TAG], conditional: unread })!;
      expect(await useCall(asking, 'canvas_rewrite', { canvas_id: 'x' })).toEqual({ decision: 'deny', reason: DEVICE_EGRESS_UNCHECKED });
    });

    it('a lookup that throws fails the gate, which refuses the call (failure mode closed)', async () => {
      const gate = gateOf({
        sessionMarks: [DEVICE_CONTENT_TAG],
        conditional: { ...conditional, judge: async () => { throw new Error('database unavailable'); } },
      })!;
      expect(gate.plugin.failureMode).toBe('closed');
      await expect(useCall(gate, 'canvas_rewrite', { canvas_id: 'shared' })).rejects.toThrow('database unavailable');
    });
  });
});
