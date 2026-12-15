/**
 * How the agent runtime treats Cowork calls without the module (the seam `@/enterprise/cowork`):
 *  - only the person whose device runs the call may answer its approval, whatever the agent's "who can approve" says;
 *  - a Cowork approval is given for the call as it was asked: its arguments cannot be edited;
 *  - "remember for this chat" is stored for a Cowork read only, as its folder for a while (never the tool, never for
 *    a write, a transfer or the shell);
 *  - a Cowork approval waits at most its own time, however long the agent's approvals wait;
 *  - the approval floor a Cowork tool carries survives every agent setting (approvals off, "never ask", remembered);
 *  - the reads are read-only tools for the agent's own policy (the workspace preset decides about them);
 *  - every run that pauses binds the Cowork approvals of its pause (the portal chat included);
 *  - `config.cowork` is validated.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COWORK_APPROVAL_TIMEOUT_MINUTES,
  COWORK_EDITED_ARGS_MESSAGE,
  COWORK_OWNER_ONLY_MESSAGE,
  COWORK_READ_TOOL_NAMES,
  COWORK_REMEMBERED_MAX,
  COWORK_REMEMBER_MINUTES,
  COWORK_TOOL_NAMES,
  coworkToolMayBeRemembered,
  isCoworkToolName,
} from '@/enterprise/cowork';
import type { IAgentConfig, IAgentPendingAction } from '@/lib/database/provider/types.domain';
import { coworkApprovalProblem, hitlSettingsFor, parseResolution, rememberedMetadata } from '@/lib/services/agents/agentActionResolution';
import { validateAgentConfigShape } from '@/lib/services/agents/agentConfigValidation';
import { applyToolApprovals, isReadOnlyTool, resolveHitlConfig } from '@/lib/services/agents/agentHumanInTheLoop';
import { openPause } from '@/lib/services/agents/agentPendingActions';

const NOW = new Date('2026-11-21T10:00:00.000Z');
const minutesAfter = (minutes: number, from = NOW) => new Date(from.getTime() + minutes * 60_000);

function approval(toolName: string, createdBy = 'owner-1'): IAgentPendingAction {
  return {
    _id: 'act_1',
    tenantId: 'tenant-1',
    projectId: 'project-1',
    agentKey: 'helper',
    conversationId: 'conv-1',
    kind: 'tool_approval',
    status: 'pending',
    toolName,
    createdBy,
  } as unknown as IAgentPendingAction;
}

describe('the seam names the Cowork tools', () => {
  it('knows every tool and lets only the reads be remembered', () => {
    expect(COWORK_TOOL_NAMES).toHaveLength(8);
    for (const name of COWORK_TOOL_NAMES) expect(isCoworkToolName(name)).toBe(true);
    expect(isCoworkToolName('sandbox_exec')).toBe(false);
    expect(COWORK_TOOL_NAMES.filter(coworkToolMayBeRemembered)).toEqual([...COWORK_READ_TOOL_NAMES]);
  });
});

describe('only the device\'s owner answers a Cowork approval', () => {
  it('lets the person whose turn raised it answer', () => {
    expect(coworkApprovalProblem({ userId: 'owner-1' }, approval('cowork_exec'))).toBeNull();
  });

  it('refuses anyone else, an administrator included, and a caller with no person', () => {
    expect(coworkApprovalProblem({ userId: 'admin-1' }, approval('cowork_exec'))).toEqual({ kind: 'forbidden', message: COWORK_OWNER_ONLY_MESSAGE });
    expect(coworkApprovalProblem({ userId: '' }, approval('cowork_read_file'))).toEqual({ kind: 'forbidden', message: COWORK_OWNER_ONLY_MESSAGE });
  });

  it('leaves every other request to the agent\'s own rules', () => {
    expect(coworkApprovalProblem({ userId: 'admin-1' }, approval('crm_lookup'))).toBeNull();
    expect(coworkApprovalProblem({ userId: 'admin-1' }, { ...approval('cowork_exec'), kind: 'user_question' } as IAgentPendingAction)).toBeNull();
  });

  it('reads the approvers of a Cowork request as the owner, whatever the agent says', async () => {
    const config = { humanInTheLoop: { approvers: 'project_members' } } as IAgentConfig;
    const db = { findAgentByKey: async () => ({ _id: 'agent-1', config }), findAgentVersion: async () => null } as never;
    expect((await hitlSettingsFor(db, approval('cowork_write_file'))).approvers).toBe('owner');
    expect((await hitlSettingsFor(db, approval('crm_lookup'))).approvers).toBe('project_members');
  });
});

describe('"remember for this chat" on a Cowork approval', () => {
  const answer = (toolName: string) => parseResolution(approval(toolName), { decision: 'allow', rememberForSession: true });

  it('is kept for a read', () => {
    expect(answer('cowork_read_file')).toMatchObject({ ok: true, resolution: { decision: 'allow', rememberForSession: true } });
  });

  it.each(['cowork_send_file', 'cowork_save_file', 'cowork_write_file', 'cowork_exec', 'cowork_run_code'])(
    'is dropped for %s: the approval goes through, nothing is remembered',
    (toolName) => {
      const parsed = answer(toolName);
      expect(parsed).toMatchObject({ ok: true, resolution: { decision: 'allow' } });
      expect(parsed.ok && parsed.resolution.rememberForSession).toBeFalsy();
    },
  );

  it('is kept for any other tool, as before', () => {
    expect(answer('crm_lookup')).toMatchObject({ ok: true, resolution: { rememberForSession: true } });
  });
});

describe('a Cowork approval is for the call as it was asked', () => {
  const args = { path: 'notes.md', content: 'the plan' };
  const asked = (toolName: string) => ({ ...approval(toolName), args }) as IAgentPendingAction;

  it('refuses changed arguments', () => {
    expect(parseResolution(asked('cowork_write_file'), { decision: 'allow', approvedArgs: { ...args, content: 'something else' } }))
      .toEqual({ ok: false, message: COWORK_EDITED_ARGS_MESSAGE });
    expect(parseResolution(asked('cowork_exec'), { decision: 'allow', approvedArgs: {} })).toEqual({ ok: false, message: COWORK_EDITED_ARGS_MESSAGE });
  });

  it('takes the same arguments sent back, and runs the call as it was asked', () => {
    const parsed = parseResolution(asked('cowork_write_file'), { decision: 'allow', approvedArgs: { ...args } });
    expect(parsed).toMatchObject({ ok: true, resolution: { decision: 'allow' } });
    expect(parsed.ok && 'approvedArgs' in parsed.resolution).toBe(false);
  });

  it('leaves edited arguments to the agent\'s own rules for any other tool', () => {
    expect(parseResolution(asked('crm_lookup'), { decision: 'allow', approvedArgs: { id: 7 } }))
      .toMatchObject({ ok: true, resolution: { approvedArgs: { id: 7 } } });
  });
});

describe('what "remember for this chat" stores', () => {
  const folder = '/Users/ayse/Cowork/Reports';

  it('remembers the folder of a Cowork read for a while, never the tool', () => {
    const metadata = rememberedMetadata({ portalId: 'p1' }, 'cowork_list_files', { path: folder }, NOW);
    expect(metadata).toEqual({
      portalId: 'p1',
      coworkRemembered: [{ prefix: `${folder}/`, until: minutesAfter(COWORK_REMEMBER_MINUTES).toISOString() }],
    });
    // A file read remembers the folder it is in.
    expect(rememberedMetadata(undefined, 'cowork_read_file', { path: `${folder}/q3.pdf` }, NOW))
      .toEqual({ coworkRemembered: [{ prefix: `${folder}/`, until: minutesAfter(COWORK_REMEMBER_MINUTES).toISOString() }] });
  });

  it('remembers nothing for a content search, a folder too broad, a read without a folder, or a call that is not a read', () => {
    expect(rememberedMetadata({}, 'cowork_search_files', { path: folder, query: 'salary', content: true }, NOW)).toBeUndefined();
    expect(rememberedMetadata({}, 'cowork_list_files', { path: '/Users/ayse' }, NOW)).toBeUndefined();
    expect(rememberedMetadata({}, 'cowork_list_files', { path: '/' }, NOW)).toBeUndefined();
    expect(rememberedMetadata({}, 'cowork_list_files', {}, NOW)).toBeUndefined();
    expect(rememberedMetadata({}, 'cowork_write_file', { path: `${folder}/a.md`, content: 'x' }, NOW)).toBeUndefined();
    expect(rememberedMetadata({}, 'cowork_exec', { command: 'ls' }, NOW)).toBeUndefined();
  });

  it('renews a folder remembered again, drops the expired ones, and keeps the newest folders only', () => {
    const earlier = rememberedMetadata({}, 'cowork_list_files', { path: folder }, minutesAfter(-40));
    const stale = earlier!.coworkRemembered;
    const renewed = rememberedMetadata({ coworkRemembered: [...(stale as unknown[]), { prefix: `${folder}/`, until: minutesAfter(5).toISOString() }] }, 'cowork_list_files', { path: folder }, NOW);
    expect(renewed).toEqual({ coworkRemembered: [{ prefix: `${folder}/`, until: minutesAfter(COWORK_REMEMBER_MINUTES).toISOString() }] });

    const many = Array.from({ length: COWORK_REMEMBERED_MAX }, (_, i) => ({ prefix: `/Users/ayse/Cowork/f${i}/`, until: minutesAfter(10).toISOString() }));
    const full = rememberedMetadata({ coworkRemembered: many }, 'cowork_list_files', { path: folder }, NOW)!.coworkRemembered as Array<{ prefix: string }>;
    expect(full).toHaveLength(COWORK_REMEMBERED_MAX);
    expect(full[0]!.prefix).toBe('/Users/ayse/Cowork/f1/');
    expect(full.at(-1)!.prefix).toBe(`${folder}/`);
  });

  it('remembers the tool for any other tool, as before', () => {
    expect(rememberedMetadata({ hitlAllowedTools: ['crm_lookup'], portalId: 'p1' }, 'crm_update', {}, NOW))
      .toEqual({ hitlAllowedTools: ['crm_lookup', 'crm_update'], portalId: 'p1' });
    expect(rememberedMetadata({ hitlAllowedTools: ['crm_lookup'] }, 'crm_lookup', {}, NOW)).toEqual({ hitlAllowedTools: ['crm_lookup'] });
  });
});

describe('how long a Cowork approval waits', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Opens a pause with a Cowork approval and another one; answers when each expires. */
  const pause = async (timeoutMinutes: number) => {
    const created: Array<{ toolName?: string; expiresAt?: Date | null }> = [];
    const db = {
      createAgentPendingActions: vi.fn(async (rows: Array<Record<string, unknown>>) => {
        created.push(...rows);
        return rows.map((row, index) => ({ ...row, _id: `act_${index}` }));
      }),
    };
    await openPause(db as never, {
      state: {
        messages: [],
        pendingApprovals: [
          { id: 'ap1', status: 'pending', toolCallId: 'c1', toolName: 'cowork_write_file', args: { path: 'notes.md', content: 'x' } },
          { id: 'ap2', status: 'pending', toolCallId: 'c2', toolName: 'crm_update', args: { id: 7 } },
        ],
      } as never,
      source: 'agent',
      tenantId: 't', projectId: 'p', agentKey: 'a', conversationId: 'conv',
      hitl: { ...resolveHitlConfig({ toolApproval: { enabled: true } } as IAgentConfig['humanInTheLoop']), timeoutMinutes },
      agentVersion: null, usePublished: false, createdBy: 'u1',
    });
    return Object.fromEntries(created.map((row) => [row.toolName, row.expiresAt ?? null]));
  };

  it('waits its own ten minutes at most, however long the agent\'s approvals wait', async () => {
    expect(await pause(60)).toEqual({ cowork_write_file: minutesAfter(COWORK_APPROVAL_TIMEOUT_MINUTES), crm_update: minutesAfter(60) });
  });

  it('keeps a shorter wait of the agent, and ends even when the agent\'s approvals never expire', async () => {
    expect(await pause(5)).toEqual({ cowork_write_file: minutesAfter(5), crm_update: minutesAfter(5) });
    expect(await pause(0)).toEqual({ cowork_write_file: minutesAfter(COWORK_APPROVAL_TIMEOUT_MINUTES), crm_update: null });
  });
});

describe('the Cowork approval floor survives the agent\'s settings', () => {
  const floorTool = () => ({ name: 'cowork_exec', needsApproval: () => true });
  const asks = (tools: Array<{ name: string; needsApproval?: unknown }>) => {
    const gate = tools[0]!.needsApproval;
    return typeof gate === 'function' ? Boolean(gate({ command: 'ls' })) : gate === true;
  };

  it('still asks when the agent switched approvals off', () => {
    const resolved = resolveHitlConfig({ toolApproval: { enabled: false } } as IAgentConfig['humanInTheLoop']);
    expect(asks(applyToolApprovals([floorTool()], resolved, new Set()))).toBe(true);
  });

  it('still asks when the agent says "never ask" for the tool', () => {
    const resolved = resolveHitlConfig({ toolApproval: { enabled: true, tools: { cowork_exec: 'never' } } } as IAgentConfig['humanInTheLoop']);
    expect(asks(applyToolApprovals([floorTool()], resolved, new Set()))).toBe(true);
  });

  it('still asks when the person remembered the tool for the chat (only the floor may skip a remembered read)', () => {
    const resolved = resolveHitlConfig({ toolApproval: { enabled: true, tools: { cowork_exec: 'always' } } } as IAgentConfig['humanInTheLoop']);
    expect(asks(applyToolApprovals([floorTool()], resolved, new Set(['cowork_exec'])))).toBe(true);
  });

  it('lets the agent add a question the floor does not ask', () => {
    const quiet = { name: 'cowork_list_files', needsApproval: () => false };
    const resolved = resolveHitlConfig({ toolApproval: { enabled: true, tools: { cowork_list_files: 'always' } } } as IAgentConfig['humanInTheLoop']);
    expect(asks(applyToolApprovals([quiet], resolved, new Set()))).toBe(true);
  });

  it('treats the Cowork reads as read-only for the agent\'s own policy', () => {
    for (const name of COWORK_READ_TOOL_NAMES) expect(isReadOnlyTool(name)).toBe(true);
    expect(isReadOnlyTool('cowork_exec')).toBe(false);
    expect(isReadOnlyTool('cowork_send_file')).toBe(false);
  });
});

describe('every run that pauses binds the Cowork approvals of its pause', () => {
  // A turn runs live in three modules, each opening its own pause: the chat, the playground (the portal chat runs
  // here) and the continuation. An approved Cowork call runs only on the binding its pause stored; a run that opens a
  // pause without it leaves every chat-approved Cowork call refused as approval_needed, again and again.
  it.each(['agentChatRun', 'agentPlaygroundRun', 'agentResume'])('%s binds after each pause it opens', (name) => {
    const source = readFileSync(join(process.cwd(), `src/lib/services/agents/${name}.ts`), 'utf8');
    const pauses = source.match(/await openPause\(/g)?.length ?? 0;
    expect(pauses).toBeGreaterThan(0);
    expect(source).toMatch(/\bnotePausedActions \} = await buildLocalAgentRun\(/);
    expect(source.match(/await notePausedActions\(pause\.actions\);/g)?.length ?? 0).toBe(pauses);
  });
});

describe('config.cowork validation', () => {
  const errors = (cowork: unknown) => validateAgentConfigShape({ modelKey: 'm', cowork } as unknown as IAgentConfig).errors
    .filter((issue) => issue.field.startsWith('cowork'))
    .map((issue) => issue.field);

  it('accepts what the editor saves', () => {
    expect(errors(undefined)).toEqual([]);
    expect(errors({ enabled: true })).toEqual([]);
    expect(errors({ enabled: true, tools: { read: true, write: false, shell: true } })).toEqual([]);
  });

  it('refuses a malformed value', () => {
    expect(errors('on')).toEqual(['cowork']);
    expect(errors({ enabled: 'yes' })).toEqual(['cowork.enabled']);
    expect(errors({ tools: [] })).toEqual(['cowork.tools']);
    expect(errors({ tools: { browser: true } })).toEqual(['cowork.tools.browser']);
    expect(errors({ tools: { shell: 'on' } })).toEqual(['cowork.tools.shell']);
  });
});
