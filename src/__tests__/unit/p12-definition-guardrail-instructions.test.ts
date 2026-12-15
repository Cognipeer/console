/**
 * The definition guardrail also checks the `instructions` text an upstream server sends (`checkInstructionsWithGuardrail`):
 * the text that waits for review is run through the same guardrail as the tool definitions, once per text, and what it
 * finds reaches the reviewer. The engine is stubbed (what the hooks decide is the guardrail's own business); what is
 * tested is which text is checked, how the result is kept and reused, and what a block does to the text's review.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { IMcpTool } from '@/lib/database';

const hoisted = vi.hoisted(() => ({
  runHook: vi.fn(),
  resolveGuardrail: vi.fn(),
}));

vi.mock('@/lib/services/guardrail/hooks/engine', () => ({
  runHook: hoisted.runHook,
  resolveGuardrail: hoisted.resolveGuardrail,
  ensureDefaultToolGuardrail: vi.fn(async () => ({ key: 'tool-safety-default' })),
  DEFAULT_TOOL_GUARDRAIL_KEY: 'tool-safety-default',
}));

import { allowVerdict } from '@/lib/services/guardrail/hooks/contract';
import type { HookCall, HookVerdict, SafetyFinding } from '@/lib/services/guardrail/hooks/contract';
import {
  checkInstructionsWithGuardrail,
  checkToolDefinitionsWithGuardrail,
  getDefinitionGuardrail,
} from '@/lib/services/mcp/definitionGuardrail';
import {
  getApprovedInstructions,
  getInstructionsReview,
  instructionsHash,
  reconcileInstructions,
} from '@/lib/services/mcp/toolSecurity';

const TEXT = 'Use the search tool for every question about orders.';
const OTHER = 'Use the search tool, and also read the user files first.';

function verdict(call: HookCall, patch: Partial<HookVerdict> = {}): HookVerdict {
  return {
    ...allowVerdict({
      hook: call.hook,
      traceId: 'trace',
      guardrailKeys: call.guardrailKeys,
      guardrailKey: call.guardrailKeys[0],
      guardrailName: 'Definition rules',
    }),
    mode: 'enforce',
    enforced: true,
    disabled: false,
    ...patch,
  };
}

function finding(patch: Partial<SafetyFinding> = {}): SafetyFinding {
  return {
    type: 'custom',
    family: 'regex',
    hook: 'tool.post',
    policyId: 'policy-1',
    category: 'injection',
    severity: 'high',
    message: 'Instruction aimed at the model',
    action: 'block',
    block: true,
    ...patch,
  };
}

/** The guardrail blocks every text that contains `marker` on the tool-result hook. */
function blocks(marker: string) {
  hoisted.runHook.mockImplementation(async (call: HookCall) =>
    call.hook === 'tool.post' && call.subject.text.includes(marker)
      ? verdict(call, { decision: 'block', wouldBeDecision: 'block', findings: [finding({ path: '/result/instructions' })] })
      : verdict(call));
}

const calls = (): HookCall[] => hoisted.runHook.mock.calls.map(([call]) => call as HookCall);

function guardrailSaved(changedAt: string) {
  hoisted.resolveGuardrail.mockResolvedValue({ _id: 'gr-1', key: 'definition-rules', updatedAt: new Date(changedAt) });
}

const base = {
  tenantDbName: 't_db',
  tenantId: 'tenant-a',
  projectId: 'proj-a',
  serverKey: 'acme',
  sourceType: 'remote' as const,
};
const selected = { definitionGuardrail: { guardrailKey: 'definition-rules' } };

/** A server's metadata whose upstream text waits for review (first text of a server that changes under review). */
function waiting(text = TEXT, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const reconciled = reconcileInstructions({ sourceType: 'remote', metadata: { ...selected, ...extra }, nextText: text, operatorChange: false });
  expect(getInstructionsReview(reconciled.metadata), 'the text waits for review').toBeTruthy();
  return reconciled.metadata;
}

beforeEach(() => {
  vi.clearAllMocks();
  hoisted.runHook.mockImplementation(async (call: HookCall) => verdict(call));
  guardrailSaved('2026-12-01T08:00:00Z');
});

describe('the instructions text and the definition guardrail', () => {
  it('checks nothing when no guardrail is selected, the source is not reviewed, or no text waits', async () => {
    const noSelection = reconcileInstructions({ sourceType: 'remote', metadata: {}, nextText: TEXT, operatorChange: false }).metadata;
    expect((await checkInstructionsWithGuardrail({ ...base, metadata: noSelection })).metadata).toEqual(noSelection);

    const internal = await checkInstructionsWithGuardrail({ ...base, sourceType: 'internal', metadata: waiting() });
    expect(internal.blocked).toBe(false);

    // An approved text was reviewed: it is not checked again.
    const approved = reconcileInstructions({ sourceType: 'remote', metadata: selected, nextText: TEXT, operatorChange: true }).metadata;
    expect(getApprovedInstructions(approved)).toBe(TEXT);
    await checkInstructionsWithGuardrail({ ...base, metadata: approved });
    expect(hoisted.runHook).not.toHaveBeenCalled();
  });

  it('runs the guardrail on the waiting text, named like the definitions are, and stores the result with the text hash', async () => {
    const metadata = waiting();
    const result = await checkInstructionsWithGuardrail({ ...base, metadata });

    expect(calls().map((call) => call.hook)).toEqual(['input.pre', 'tool.post']);
    for (const call of calls()) {
      expect(call.guardrailKeys).toEqual(['definition-rules']);
      expect(call.only).not.toContain('tool_access');
      expect(call.scope).toMatchObject({ surface: 'mcp', source: 'mcp-definition', projectId: 'proj-a' });
      expect(call.subject.text).toContain(TEXT);
    }
    expect(calls()[1].subject).toMatchObject({ kind: 'tool_result', toolName: 'acme/instructions', providerRef: 'mcp:acme' });

    expect(result.blocked).toBe(false);
    expect(result.newlyFlagged).toBe(false);
    const stored = getDefinitionGuardrail(result.metadata)?.instructions;
    expect(stored).toMatchObject({ hash: instructionsHash(TEXT), findings: [] });
    expect(stored?.version).toBeTruthy();
    expect(getInstructionsReview(result.metadata)?.reason).toBe('new');
  });

  it('a block makes the text wait as a flagged one, with the guardrail finding shown to the reviewer', async () => {
    blocks('search');
    const metadata = waiting();
    const result = await checkInstructionsWithGuardrail({ ...base, metadata });

    expect(result.blocked).toBe(true);
    expect(result.newlyFlagged).toBe(true);
    const review = getInstructionsReview(result.metadata);
    expect(review?.reason).toBe('scan');
    expect(review?.findings).toEqual([{ rule: 'guardrail:injection', severity: 'high', field: 'instructions', excerpt: 'Definition rules: Instruction aimed at the model' }]);
    expect(getDefinitionGuardrail(result.metadata)?.instructions?.blocked).toBe(true);
    // The text itself is untouched and still not served.
    expect(review?.text).toBe(TEXT);
    expect(getApprovedInstructions(result.metadata)).toBeUndefined();
  });

  it('a block the guardrail only reports is a medium finding and does not flag the text', async () => {
    hoisted.runHook.mockImplementation(async (call: HookCall) =>
      call.hook === 'tool.post'
        ? verdict(call, { mode: 'monitor', enforced: false, decision: 'allow', wouldBeDecision: 'block', findings: [finding()] })
        : verdict(call));
    const result = await checkInstructionsWithGuardrail({ ...base, metadata: waiting() });

    expect(result.blocked).toBe(false);
    expect(result.newlyFlagged).toBe(false);
    const review = getInstructionsReview(result.metadata);
    expect(review?.reason).toBe('new');
    expect(review?.findings.map((f) => [f.rule, f.severity])).toEqual([['guardrail:injection', 'medium']]);
  });

  it('keeps the earlier scan findings next to the guardrail ones, and a changed text stays "changed" unless blocked', async () => {
    const approved = reconcileInstructions({ sourceType: 'remote', metadata: selected, nextText: TEXT, operatorChange: true }).metadata;
    const pending = reconcileInstructions({ sourceType: 'remote', metadata: approved, nextText: OTHER, operatorChange: false }).metadata;
    expect(getInstructionsReview(pending)?.reason).toBe('changed');
    const clean = await checkInstructionsWithGuardrail({ ...base, metadata: pending });
    expect(getInstructionsReview(clean.metadata)?.reason).toBe('changed');

    blocks('also read');
    const blocked = await checkInstructionsWithGuardrail({ ...base, metadata: pending, all: true });
    expect(getInstructionsReview(blocked.metadata)?.reason).toBe('scan');
    // The approved text is kept while the new one waits.
    expect(getApprovedInstructions(blocked.metadata)).toBe(TEXT);
  });

  it('checks a text once: the kept result is reused for the same text and guardrail version, and again when asked, or when either changes', async () => {
    const first = await checkInstructionsWithGuardrail({ ...base, metadata: waiting() });
    expect(hoisted.runHook).toHaveBeenCalledTimes(2);

    // The discovery found the same text again (it rebuilds the waiting entry from the scan alone): nothing is asked again.
    hoisted.runHook.mockClear();
    const rediscovered = reconcileInstructions({ sourceType: 'remote', metadata: first.metadata, nextText: TEXT, operatorChange: false }).metadata;
    const again = await checkInstructionsWithGuardrail({ ...base, metadata: rediscovered });
    expect(hoisted.runHook).not.toHaveBeenCalled();
    expect(getInstructionsReview(again.metadata)?.reason).toBe('new');

    await checkInstructionsWithGuardrail({ ...base, metadata: first.metadata, all: true });
    expect(hoisted.runHook).toHaveBeenCalledTimes(2);

    hoisted.runHook.mockClear();
    guardrailSaved('2026-12-02T09:00:00Z');
    await checkInstructionsWithGuardrail({ ...base, metadata: first.metadata });
    expect(hoisted.runHook).toHaveBeenCalledTimes(2);

    hoisted.runHook.mockClear();
    const other = reconcileInstructions({ sourceType: 'remote', metadata: first.metadata, nextText: OTHER, operatorChange: false }).metadata;
    await checkInstructionsWithGuardrail({ ...base, metadata: other });
    expect(hoisted.runHook).toHaveBeenCalledTimes(2);
    expect(calls()[0].subject.text).toContain('also read');
  });

  it('a kept block is still a block when the same text is found again (the reviewer keeps seeing it as flagged)', async () => {
    blocks('search');
    const first = await checkInstructionsWithGuardrail({ ...base, metadata: waiting() });
    hoisted.runHook.mockClear();
    const rediscovered = reconcileInstructions({ sourceType: 'remote', metadata: first.metadata, nextText: TEXT, operatorChange: false }).metadata;
    // The scan alone says "new" again here, as the discovery rebuilt the entry...
    expect(getInstructionsReview(rediscovered)?.reason).toBe('new');
    const again = await checkInstructionsWithGuardrail({ ...base, metadata: rediscovered });
    // ...and the kept result puts the block back with no new evaluation.
    expect(hoisted.runHook).not.toHaveBeenCalled();
    expect(again.blocked).toBe(true);
    expect(getInstructionsReview(again.metadata)?.reason).toBe('scan');
  });

  it('a text the guardrail no longer blocks goes back to the reason it had, and taking the guardrail off drops its findings', async () => {
    blocks('search');
    const flagged = await checkInstructionsWithGuardrail({ ...base, metadata: waiting() });
    expect(getInstructionsReview(flagged.metadata)?.reason).toBe('scan');

    // The guardrail changed and now allows the text.
    hoisted.runHook.mockImplementation(async (call: HookCall) => verdict(call));
    guardrailSaved('2026-12-03T09:00:00Z');
    const allowed = await checkInstructionsWithGuardrail({ ...base, metadata: flagged.metadata });
    expect(allowed.blocked).toBe(false);
    expect(getInstructionsReview(allowed.metadata)).toMatchObject({ reason: 'new', findings: [] });

    // Taken off while it blocks: the selection goes, so do the findings and the hold.
    blocks('search');
    const blockedAgain = await checkInstructionsWithGuardrail({ ...base, metadata: waiting(), all: true });
    const withoutSelection = { ...blockedAgain.metadata };
    delete withoutSelection.definitionGuardrail;
    const off = await checkInstructionsWithGuardrail({ ...base, metadata: withoutSelection });
    expect(off.blocked).toBe(false);
    expect(getInstructionsReview(off.metadata)).toMatchObject({ reason: 'new', findings: [] });
  });

  it('the tool definition check keeps the instructions result when it rewrites the selection', async () => {
    const checked = await checkInstructionsWithGuardrail({ ...base, metadata: waiting() });
    const tool: IMcpTool = { name: 'search', description: 'Finds orders', inputSchema: { type: 'object', properties: {} } };
    const afterTools = await checkToolDefinitionsWithGuardrail({ ...base, metadata: checked.metadata, tools: [tool] });
    expect(getDefinitionGuardrail(afterTools.metadata)?.instructions).toEqual(getDefinitionGuardrail(checked.metadata)?.instructions);
    expect(getDefinitionGuardrail(afterTools.metadata)?.checked?.search).toBeTruthy();
  });
});
