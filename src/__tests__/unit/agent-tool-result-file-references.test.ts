/**
 * Which tools may name conversation files and images to the model:
 *  - only the built-in `read` tool (and the legacy view tool's own result) names conversation files; every other
 *    tool's result names only this run's own tool images (`tm_…`);
 *  - a tool named like a platform tool (`read`, `session_files_view_image`) is left out, in the main run and in a
 *    sub-agent;
 *  - only an output the platform built says a picture is saved in the conversation.
 */

import { describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({ buildBoundTools: vi.fn() }));

vi.mock('@/lib/services/agents/agentBoundTools', () => ({ buildBoundTools: hoisted.buildBoundTools }));
vi.mock('@/lib/services/agents/agentServiceAvailability', () => ({
  assertAgentsEnabled: vi.fn(async () => undefined),
  filterChildSources: vi.fn((knowledge: unknown, bindings: unknown) => ({ knowledge, toolBindings: bindings })),
}));
vi.mock('@/lib/services/availability/serviceAvailability', () => ({ getDisabledServices: vi.fn(async () => new Set()) }));
vi.mock('@/lib/services/agents/agentPrompt', () => ({
  resolveAgentPrompt: vi.fn(async () => 'prompt'),
  reportPromptVariables: vi.fn(),
}));

import { expandViewedImages } from '@/lib/services/agents/sessionImages';
import { buildAgentSubagents } from '@/lib/services/agents/agentSubagents';
import { RESERVED_TOOL_NAMES, withoutReservedToolNames } from '@/lib/services/agents/sessionFilesConfig';
import { adaptToolResult, createToolMediaStore, type ToolMediaContext } from '@/lib/services/agents/toolMedia';
import { connectorResultWithImages } from '@/lib/services/agents/connectorFileMedia';
import { toolOutput } from '@/lib/services/tools/toolOutput';

type Msg = { role: string; content: unknown };
type Part = { type: string; fileId?: string };
const imageFileIds = (out: unknown[]): string[] => out
  .filter((m) => (m as Msg).role === 'user' && Array.isArray((m as Msg).content))
  .flatMap((m) => ((m as Msg).content as Part[]).filter((p) => p.type === 'image_url').map((p) => p.fileId as string));

const result = (ids: string[]) => JSON.stringify({ ok: true, attachedImages: ids.map((fileId) => ({ fileId, name: `${fileId}.png` })) });

describe('only the built-in read tool names conversation files', () => {
  it('shows a read result\'s conversation file again, also from an earlier turn', () => {
    const out = expandViewedImages([
      { role: 'user', content: 'first turn' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', name: 'read' }] },
      { role: 'tool', name: 'read', tool_call_id: 'c1', content: result(['file1']) },
      { role: 'assistant', content: 'done' },
      { role: 'user', content: 'second turn' },
    ]);
    expect(imageFileIds(out)).toEqual(['file1']);
  });

  it('finds the tool by the call it answers when the stored message has no name', () => {
    const calls = [
      { id: 'a', name: 'read' },
      { id: 'b', function: { name: 'crm_lookup' } },
    ];
    const out = expandViewedImages([
      { role: 'assistant', content: '', tool_calls: calls },
      { role: 'tool', tool_call_id: 'a', content: result(['file1']) },
      { role: 'tool', tool_call_id: 'b', content: result(['file2', 'tm_1_abcdef']) },
    ]);
    expect(imageFileIds(out)).toEqual(['file1', 'tm_1_abcdef']);
  });

  it('a tool message of any other tool names only this run\'s tool images', () => {
    const out = expandViewedImages([
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1' }] },
      { role: 'tool', name: 'crm_lookup', tool_call_id: 'c1', content: result(['file1', 'tm_2_abcdef']) },
    ]);
    expect(imageFileIds(out)).toEqual(['tm_2_abcdef']);
  });

  it('adds nothing when a tool message names no tool at all and only a conversation file', () => {
    const messages = [{ role: 'tool', tool_call_id: 'x', content: result(['file1']) }];
    expect(expandViewedImages(messages)).toBe(messages);
  });

  it('still understands the legacy view tool\'s own result', () => {
    const out = expandViewedImages([
      { role: 'tool', name: 'session_files_view_image', tool_call_id: 'x', content: JSON.stringify({ ok: true, fileId: 'old', name: 'old.png' }) },
    ]);
    expect(imageFileIds(out)).toEqual(['old']);
  });
});

describe('names reserved for the platform\'s own tools', () => {
  const tool = (name: string) => ({ name });

  it('leaves out a tool with a reserved name, and keeps the built-in one and every other tool', () => {
    const builtIn = tool('read');
    const custom = [tool('read'), tool('session_files_view_image'), tool('crm_lookup')];
    const left: string[] = [];
    const kept = withoutReservedToolNames([builtIn, ...custom], [builtIn], (name) => left.push(name));
    expect(kept).toEqual([builtIn, custom[2]]);
    expect(kept[0]).toBe(builtIn);
    expect(left).toEqual(['read', 'session_files_view_image']);
    expect(RESERVED_TOOL_NAMES).toEqual(['read', 'session_files_view_image']);
  });

  it('a sub-agent\'s tools never include a tool with a reserved name', async () => {
    hoisted.buildBoundTools.mockResolvedValue({
      tools: [tool('read'), tool('session_files_view_image'), tool('crm_lookup')],
      cleanupTasks: [],
    });
    const { subagents } = await buildAgentSubagents({
      tenantDbName: 't_acme',
      tenantId: 'tenant-acme',
      projectId: 'proj-1',
      subagents: [{ kind: 'inline', name: 'helper', header: 'Helps', toolBindings: [{ source: 'tool', sourceKey: 'x' }] } as never],
      createToolFn: vi.fn() as never,
      zod: {} as never,
      guard: {} as never,
      prompt: { parent: { config: {} as never, variables: {} as never } },
    } as unknown as Parameters<typeof buildAgentSubagents>[0]);
    expect(subagents).toHaveLength(1);
    expect((subagents[0]!.tools as Array<{ name: string }>).map((t) => t.name)).toEqual(['crm_lookup']);
  });
});

describe('a saved-in-the-conversation picture is named only by an output the platform built', () => {
  const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
    'base64',
  );
  const ctx = (): ToolMediaContext => ({ store: createToolMediaStore(), modelTakesImages: true, maxImageBytes: 1024 * 1024 });
  const block = { type: 'image' as const, mimeType: 'image/png', name: 'photo.png', savedFileId: 'file1' };

  it('a package\'s own output with savedFileId is described as any picture, without naming a file', () => {
    const text = adaptToolResult(toolOutput([{ ...block, data: PNG.toString('base64') }]), ctx()) as string;
    expect(JSON.parse(text).attachedImages).toHaveLength(1);
    expect(text).not.toContain('file1');
    expect(text).not.toContain('saved');
  });

  it('a package\'s own output with no data is not described at all', () => {
    expect(adaptToolResult(toolOutput([{ ...block, size: 10 }]), ctx())).toBe('');
  });

  it('a copy of a platform-built output is not platform-built either', () => {
    const built = connectorResultWithImages({ ok: true }, [{ fileId: 'file1', name: 'photo.png', mimeType: 'image/png', size: PNG.length, data: PNG }])!;
    const copy = { ...built, content: [...built.content] };
    expect(adaptToolResult(copy, ctx()) as string).not.toContain('file1');
  });

  it('the platform-built output still names the file, and still describes a picture left out', () => {
    const shown = connectorResultWithImages({ ok: true }, [{ fileId: 'file1', name: 'photo.png', mimeType: 'image/png', size: PNG.length, data: PNG }])!;
    expect(adaptToolResult(shown, ctx()) as string).toContain('saved in this conversation as file file1');

    const leftOut = connectorResultWithImages({ ok: true }, [{ fileId: 'file2', name: 'big.heic', mimeType: 'image/heic', size: 4096 }])!;
    const parsed = JSON.parse(adaptToolResult(leftOut, ctx()) as string);
    expect(parsed.omitted[0]).toContain('it is saved as file file2 in this conversation');
  });
});
