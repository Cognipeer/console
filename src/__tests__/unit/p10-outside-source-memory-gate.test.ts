/**
 * What a tool of an outside source hands back is text somebody else wrote. After a turn used such a tool, a memory
 * write that other people read (user, workspace or tenant scope) waits for a person, whatever the tool's own approval
 * setting says, and the fact records which tools the turn had used.
 *
 * The REAL memory tool, the REAL turn record and the REAL approval gates are driven together; only the memory store is
 * a recording stub.
 */

import { describe, expect, it } from 'vitest';
import { createTool } from '@cognipeer/agent-sdk';
import { z } from 'zod';
import type { MemoryStore } from '@cognipeer/agent-sdk';
import { buildMemoryTools } from '@/lib/services/agents/agentMemoryTools';
import {
  mcpOutputTrust,
  noteToolOutput,
  recordingToolOutput,
  toolOutputTrust,
  turnProvenanceTags,
  turnUsedOutsideTool,
} from '@/lib/services/agents/agentToolProvenance';
import {
  applyToolApprovals,
  applyToolBlocks,
  denyUnattendedTools,
  resolveHitlConfig,
  UNATTENDED_OUTSIDE_OUTPUT_MESSAGE,
} from '@/lib/services/agents/agentHumanInTheLoop';
import { withKnowledgeExposure } from '@/lib/services/rag/access/exposure';

type Fact = { key: string; value: string; tags?: string[] };
type Scope = 'session' | 'user' | 'workspace' | 'tenant';

type WriteTool = {
  name: string;
  func: (args: Record<string, unknown>) => Promise<string>;
  hitlAsksWhen: () => boolean;
  needsApproval?: unknown;
  approvalPrompt?: unknown;
};

function memory(scope: Scope) {
  const written: Fact[] = [];
  const store = {
    get: async () => [],
    upsert: async (_scope: string, facts: Fact[]) => { written.push(...facts); },
    markObsolete: async () => undefined,
  } as unknown as MemoryStore;
  const guard = { protect: (_spec: unknown, fn: (a: Record<string, unknown>) => Promise<unknown>) => fn };
  const tools = buildMemoryTools({ store, scope, createToolFn: createTool, zod: z, guard, allowWrites: true } as never);
  const write = tools.find((tool) => tool.name === 'memory_write') as unknown as WriteTool;
  return { write, written };
}

const fact = { key: 'preferred_language', value: 'The user prefers Turkish.' };
const asks = async (tool: object, args: unknown = fact): Promise<boolean> => {
  const gate = (tool as { needsApproval?: unknown }).needsApproval;
  return typeof gate === 'function' ? Boolean(await (gate as (input: unknown) => unknown)(args)) : gate === true;
};

describe('the record of what a turn used', () => {
  it('names an outside tool first, and says an outside one was used', async () => {
    await withKnowledgeExposure(async () => {
      expect(turnUsedOutsideTool()).toBe(false);
      expect(turnProvenanceTags()).toEqual([]);
      noteToolOutput('knowledge_search', 'inside');
      expect(turnUsedOutsideTool()).toBe(false);
      expect(turnProvenanceTags()).toEqual(['tool:knowledge_search']);
      noteToolOutput('crm/lookup', 'outside');
      expect(turnUsedOutsideTool()).toBe(true);
      expect(turnProvenanceTags()).toEqual(['outside_source', 'tool:crm/lookup', 'tool:knowledge_search']);
    });
  });

  it('records nothing outside a turn, and one turn never sees another\'s record', async () => {
    noteToolOutput('crm/lookup', 'outside');
    expect(turnUsedOutsideTool()).toBe(false);
    expect(turnProvenanceTags()).toEqual([]);

    await withKnowledgeExposure(async () => {
      noteToolOutput('crm/lookup', 'outside');
      expect(turnUsedOutsideTool()).toBe(true);
    });
    await withKnowledgeExposure(async () => {
      expect(turnUsedOutsideTool()).toBe(false);
    });
  });

  it('a tool seen from an outside source stays outside, and the list of names is capped and cleaned', async () => {
    await withKnowledgeExposure(async () => {
      noteToolOutput('lookup', 'outside');
      noteToolOutput('lookup', 'inside');
      expect(turnUsedOutsideTool()).toBe(true);
      for (let i = 0; i < 20; i += 1) noteToolOutput(`tool ${i}`, 'inside');
      const tags = turnProvenanceTags();
      expect(tags.filter((tag) => tag.startsWith('tool:'))).toHaveLength(8);
      expect(tags[0]).toBe('outside_source');
      expect(tags).toContain('tool:lookup');
      // only characters a tag may carry
      expect(tags.every((tag) => /^[A-Za-z0-9_.:/-]+$/.test(tag))).toBe(true);
    });
  });

  it('notes a tool once it has answered, an error included', async () => {
    await withKnowledgeExposure(async () => {
      await expect(recordingToolOutput('crm/lookup', 'outside', async () => { throw new Error('upstream said no'); })).rejects.toThrow('upstream said no');
      expect(turnUsedOutsideTool()).toBe(true);
    });
  });

  it('the source types whose output is somebody else\'s text', () => {
    for (const type of ['remote', 'stdio', 'openapi', 'composite']) expect(mcpOutputTrust(type), type).toBe('outside');
    for (const type of ['internal', undefined]) expect(mcpOutputTrust(type), String(type)).toBe('inside');
    for (const type of ['mcp', 'openapi']) expect(toolOutputTrust(type), type).toBe('outside');
    for (const type of ['connector', undefined]) expect(toolOutputTrust(type), String(type)).toBe('inside');
  });
});

describe('the memory write after an outside tool', () => {
  const settings = (toolApproval: Record<string, unknown> = {}) => resolveHitlConfig({ toolApproval: { enabled: true, defaultPolicy: 'never', ...toolApproval } } as never);

  it('writes the fact with the tools the turn used as its provenance', async () => {
    const { write, written } = memory('workspace');
    await withKnowledgeExposure(async () => {
      noteToolOutput('crm/lookup', 'outside');
      await write.func(fact);
    });
    expect(written[0].tags).toEqual(['agent_tool', 'outside_source', 'tool:crm/lookup']);
    // a turn that used nothing records nothing more than before
    const plain = memory('workspace');
    await withKnowledgeExposure(async () => { await plain.write.func(fact); });
    expect(plain.written[0].tags).toEqual(['agent_tool']);
  });

  it('asks for a person once an outside tool was used, in every scope but the session', async () => {
    for (const scope of ['user', 'workspace', 'tenant'] as const) {
      const { write } = memory(scope);
      const [gated] = applyToolApprovals([write], settings(), new Set());
      await withKnowledgeExposure(async () => {
        // negative control: nothing outside was used yet, "never ask" holds
        expect(await asks(gated), `${scope} before`).toBe(false);
        noteToolOutput('crm/lookup', 'outside');
        expect(await asks(gated), `${scope} after`).toBe(true);
      });
    }
    const session = memory('session');
    const [gated] = applyToolApprovals([session.write], settings(), new Set());
    await withKnowledgeExposure(async () => {
      noteToolOutput('crm/lookup', 'outside');
      expect(await asks(gated)).toBe(false);
    });
  });

  it('an inside tool (a knowledge base, a first-party connector) does not make it ask', async () => {
    const { write } = memory('workspace');
    const [gated] = applyToolApprovals([write], settings(), new Set());
    await withKnowledgeExposure(async () => {
      noteToolOutput('knowledge_search', 'inside');
      expect(await asks(gated)).toBe(false);
    });
  });

  it('no setting switches it off: not "never ask", not an allow rule, not "don\'t ask again for this session"', async () => {
    const { write } = memory('workspace');
    const resolved = settings({
      tools: { memory_write: 'never' },
      exceptions: { memory_write: [{ field: 'key', pattern: '*', action: 'allow' }] },
    });
    const [gated] = applyToolApprovals([write], resolved, new Set(['memory_write']));
    await withKnowledgeExposure(async () => {
      expect(await asks(gated)).toBe(false);
      noteToolOutput('crm/lookup', 'outside');
      expect(await asks(gated)).toBe(true);
    });
  });

  it('a rule that denies the write still blocks it', async () => {
    const { write, written } = memory('workspace');
    const resolved = settings({ exceptions: { memory_write: [{ field: 'key', pattern: 'secret_*', action: 'deny' }] } });
    const [gated] = applyToolApprovals([write], resolved, new Set());
    await withKnowledgeExposure(async () => {
      noteToolOutput('crm/lookup', 'outside');
      await expect(gated.func({ key: 'secret_token', value: 'x' })).rejects.toThrow();
    });
    expect(written).toEqual([]);
  });

  it('a gate that throws is read as "ask"', async () => {
    const broken = { name: 'memory_write', func: async () => 'ran', hitlAsksWhen: () => { throw new Error('gate failed'); } };
    const [gated] = applyToolApprovals([broken], settings(), new Set());
    expect(await asks(gated)).toBe(true);
  });

  it('says why it asks', async () => {
    const { write } = memory('workspace');
    const [gated] = applyToolApprovals([write], settings(), new Set()) as unknown as Array<{ approvalPrompt: (args: unknown) => string | undefined }>;
    await withKnowledgeExposure(async () => {
      noteToolOutput('crm/lookup', 'outside');
      expect(gated.approvalPrompt(fact)).toMatch(/outside source/);
    });
  });

  it('on a run nobody can answer the write is refused with a message that does not offer "Never ask" as the fix; before an outside tool it runs', async () => {
    const { write, written } = memory('workspace');
    const [denied] = denyUnattendedTools([write], settings(), new Set());
    await withKnowledgeExposure(async () => {
      await expect(denied.func(fact)).resolves.toBe('Remembered "preferred_language".');
      noteToolOutput('crm/lookup', 'outside');
      await expect(denied.func({ key: 'another', value: 'v' })).rejects.toThrow(UNATTENDED_OUTSIDE_OUTPUT_MESSAGE);
    });
    expect(written.map((entry) => entry.key)).toEqual(['preferred_language']);
    expect(UNATTENDED_OUTSIDE_OUTPUT_MESSAGE).not.toContain('Never ask');
  });

  it('where nothing is asked on purpose (approval off, "unattended: allow") the write is left as it was', async () => {
    const { write } = memory('workspace');
    const off = resolveHitlConfig({ toolApproval: { enabled: false } });
    expect(applyToolApprovals([write], off, new Set())[0]).toBe(write);
    const on = settings();
    const [blocks] = applyToolBlocks([write], on);
    await withKnowledgeExposure(async () => {
      noteToolOutput('crm/lookup', 'outside');
      await expect(blocks.func(fact)).resolves.toBe('Remembered "preferred_language".');
    });
  });
});
