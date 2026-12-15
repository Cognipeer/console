/**
 * What a tool list from an upstream may bring in (the shared reader in discovery.ts): a description and a title are
 * cut at the window the definition scan reads, an input schema above `MCP_MAX_TOOL_SCHEMA_BYTES` is replaced by a
 * marked stand-in the scan rates high, a schema or annotations nested beyond reason are treated the same, and a list
 * keeps at most `MCP_MAX_TOOLS_PER_SERVER` tools and `MCP_MAX_DISCOVERY_BYTES` bytes. Pure: no socket, no database.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { getConfigSource, setConfigSource } from '@/lib/core/config';
import type { IMcpTool } from '@/lib/database';
import { DEFINITION_SCAN_WINDOW_CHARS, SCHEMA_OMITTED_KEY, scanToolDefinition } from '@/lib/services/mcp/definitionScan';
import {
  MAX_DEFINITION_NESTING,
  capDiscoveredTools,
  createDiscoveryBudget,
  limitDiscoveredTool,
  readToolListPage,
} from '@/lib/services/mcp/discovery';
import { toolDefinitionHash } from '@/lib/services/mcp/toolSecurity';

const originalSource = getConfigSource();

/** Run the code under test with these settings (and nothing else from the environment). */
function settings(values: Record<string, string>): void {
  setConfigSource({ name: 'test', get: (key) => values[key] });
}

afterEach(() => {
  setConfigSource(originalSource);
});

const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const simple = (name: string, description = `Does ${name}`): IMcpTool => ({ name, description, inputSchema: { type: 'object', properties: {} } });
const ruleOf = (tool: IMcpTool) => scanToolDefinition(tool).map((finding) => `${finding.rule}:${finding.severity}:${finding.field}`);

/** A schema whose JSON is exactly `bytes` bytes long. */
function schemaOfBytes(bytes: number): Record<string, unknown> {
  const empty = bytesOf({ type: 'string', description: '' });
  return { type: 'string', description: 'x'.repeat(bytes - empty) };
}

/** `levels` objects inside each other (`{ a: { a: ... } }`), the innermost empty. */
function nested(levels: number): Record<string, unknown> {
  let node: Record<string, unknown> = {};
  for (let i = 0; i < levels; i += 1) node = { a: node };
  return node;
}

const page = (...tools: Array<Record<string, unknown>>) => ({ tools });

describe('a description and a title', () => {
  it('are cut at the window the definition scan reads, so the text a model reads is the text that was scanned', () => {
    settings({});
    const [tool] = readToolListPage(page({
      name: 'long',
      title: `T${'t'.repeat(DEFINITION_SCAN_WINDOW_CHARS)}`,
      description: 'd'.repeat(DEFINITION_SCAN_WINDOW_CHARS + 1),
    })).tools;
    expect(tool.description).toHaveLength(DEFINITION_SCAN_WINDOW_CHARS);
    expect(tool.title).toHaveLength(DEFINITION_SCAN_WINDOW_CHARS);
    // Nothing is left for the scan to leave unread.
    expect(ruleOf(tool).filter((entry) => entry.startsWith('scan-truncated'))).toEqual([]);
  });

  it('are kept whole at the window and just under it', () => {
    settings({});
    const exact = readToolListPage(page({ name: 'a', description: 'd'.repeat(DEFINITION_SCAN_WINDOW_CHARS) })).tools[0];
    const under = readToolListPage(page({ name: 'b', description: 'd'.repeat(DEFINITION_SCAN_WINDOW_CHARS - 1) })).tools[0];
    expect(exact.description).toHaveLength(DEFINITION_SCAN_WINDOW_CHARS);
    expect(under.description).toHaveLength(DEFINITION_SCAN_WINDOW_CHARS - 1);
  });

  it('are never cut between the two halves of a character outside the basic plane', () => {
    settings({});
    const text = `${'a'.repeat(DEFINITION_SCAN_WINDOW_CHARS - 1)}\u{1F600}`;
    const [tool] = readToolListPage(page({ name: 'emoji', description: text })).tools;
    expect(tool.description).toBe('a'.repeat(DEFINITION_SCAN_WINDOW_CHARS - 1));
    const last = tool.description.charCodeAt(tool.description.length - 1);
    expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
  });

  it('keep an ordinary tool exactly as the upstream sent it', () => {
    settings({});
    const schema = { type: 'object', properties: { q: { type: 'string', description: 'Query' } }, required: ['q'] };
    const [tool] = readToolListPage(page({
      name: 'search',
      title: 'Search',
      description: 'Finds things.',
      inputSchema: schema,
      annotations: { readOnlyHint: true },
    })).tools;
    expect(tool).toEqual({ name: 'search', title: 'Search', description: 'Finds things.', inputSchema: schema, annotations: { readOnlyHint: true } });
  });

  it('change the hash only for a tool that had to be cut', () => {
    settings({});
    const ordinary = simple('plain');
    expect(toolDefinitionHash(limitDiscoveredTool(ordinary, 65_536))).toBe(toolDefinitionHash(ordinary));
    const long = { ...simple('long'), description: 'd'.repeat(DEFINITION_SCAN_WINDOW_CHARS + 1) };
    expect(toolDefinitionHash(limitDiscoveredTool(long, 65_536))).not.toBe(toolDefinitionHash(long));
  });
});

describe('an input schema above the limit', () => {
  it('is replaced by a stand-in that keeps the tool, marks the size, and is rated high by the scan', () => {
    settings({ MCP_MAX_TOOL_SCHEMA_BYTES: '1024' });
    const big = schemaOfBytes(5_000);
    const [tool] = readToolListPage(page({ name: 'big', description: 'Big one', inputSchema: big })).tools;
    expect(tool.name).toBe('big');
    expect(tool.description).toBe('Big one');
    expect(tool.inputSchema).toEqual({ type: 'object', properties: {}, [SCHEMA_OMITTED_KEY]: { bytes: 5_000 } });
    expect(bytesOf(tool.inputSchema)).toBeLessThan(1_024);
    expect(ruleOf(tool)).toEqual(['scan-truncated:high:inputSchema']);
  });

  it('is measured in bytes: 1024 whole, 1025 replaced; characters do not count', () => {
    settings({ MCP_MAX_TOOL_SCHEMA_BYTES: '1024' });
    const exact = readToolListPage(page({ name: 'a', inputSchema: schemaOfBytes(1_024) })).tools[0];
    const over = readToolListPage(page({ name: 'b', inputSchema: schemaOfBytes(1_025) })).tools[0];
    expect(exact.inputSchema).toEqual(schemaOfBytes(1_024));
    expect(over.inputSchema).toHaveProperty(SCHEMA_OMITTED_KEY);
    // 600 two-byte characters are 1,200+ bytes: over the limit though under it in characters.
    const wide = { type: 'string', description: 'é'.repeat(600) };
    expect(JSON.stringify(wide).length).toBeLessThan(1_024);
    expect(bytesOf(wide)).toBeGreaterThan(1_024);
    expect(readToolListPage(page({ name: 'c', inputSchema: wide })).tools[0].inputSchema).toHaveProperty(SCHEMA_OMITTED_KEY);
  });

  it('follows the setting: the same schema is stored whole once the limit is raised', () => {
    const big = schemaOfBytes(5_000);
    settings({ MCP_MAX_TOOL_SCHEMA_BYTES: '4096' });
    expect(readToolListPage(page({ name: 'big', inputSchema: big })).tools[0].inputSchema).toHaveProperty(SCHEMA_OMITTED_KEY);
    settings({ MCP_MAX_TOOL_SCHEMA_BYTES: '8192' });
    const stored = readToolListPage(page({ name: 'big', inputSchema: big })).tools[0];
    expect(stored.inputSchema).toEqual(big);
    expect(ruleOf(stored)).not.toContain('scan-truncated:high:inputSchema');
  });

  it('uses the default of 64 KiB when nothing is set', () => {
    settings({});
    expect(readToolListPage(page({ name: 'a', inputSchema: schemaOfBytes(65_536) })).tools[0].inputSchema).not.toHaveProperty(SCHEMA_OMITTED_KEY);
    expect(readToolListPage(page({ name: 'b', inputSchema: schemaOfBytes(65_537) })).tools[0].inputSchema).toHaveProperty(SCHEMA_OMITTED_KEY);
  });

  it('is the same stand-in again when it is limited a second time (idempotent), and the very tool when nothing needs cutting', () => {
    const once = limitDiscoveredTool({ name: 'big', description: 'd', inputSchema: schemaOfBytes(5_000) }, 1_024);
    expect(limitDiscoveredTool(once, 1_024)).toBe(once);
    const fine = simple('fine');
    expect(limitDiscoveredTool(fine, 1_024)).toBe(fine);
  });
});

describe('a schema or annotations nested beyond reason', () => {
  it('keeps a schema nested as deep as the limit and replaces one a level deeper, size not known', () => {
    settings({});
    expect(MAX_DEFINITION_NESTING).toBe(64);
    // `nested(n)` is n+1 levels of objects counting the empty innermost one.
    const atLimit = nested(MAX_DEFINITION_NESTING - 1);
    const past = nested(MAX_DEFINITION_NESTING);
    expect(readToolListPage(page({ name: 'a', inputSchema: atLimit })).tools[0].inputSchema).toEqual(atLimit);
    const [replaced] = readToolListPage(page({ name: 'b', inputSchema: past })).tools;
    expect(replaced.inputSchema).toEqual({ type: 'object', properties: {}, [SCHEMA_OMITTED_KEY]: {} });
    expect(ruleOf(replaced)).toEqual(['scan-truncated:high:inputSchema']);
  });

  it('can be hashed afterwards: a schema thousands of levels deep, small in bytes, does not reach the hash', () => {
    settings({});
    const deep = nested(4_000);
    expect(bytesOf(deep)).toBeLessThan(65_536);
    const [tool] = readToolListPage(page({ name: 'deep', inputSchema: deep })).tools;
    expect(tool.inputSchema).toHaveProperty(SCHEMA_OMITTED_KEY);
    expect(() => toolDefinitionHash(tool)).not.toThrow();
  });

  it('replaces a schema that cannot even be serialized, without throwing', () => {
    settings({});
    let arrays: unknown[] = [];
    for (let i = 0; i < 200_000; i += 1) arrays = [arrays];
    const [tool] = readToolListPage(page({ name: 'abyss', inputSchema: { type: 'object', items: arrays } })).tools;
    expect(tool.inputSchema).toHaveProperty(SCHEMA_OMITTED_KEY);
  });

  it('drops annotations nested beyond the limit and keeps ordinary ones', () => {
    settings({});
    const [deep] = readToolListPage(page({ name: 'a', annotations: nested(4_000) })).tools;
    expect(deep).not.toHaveProperty('annotations');
    expect(() => toolDefinitionHash(deep)).not.toThrow();
    const [fine] = readToolListPage(page({ name: 'b', annotations: { readOnlyHint: true, destructiveHint: false } })).tools;
    expect(fine.annotations).toEqual({ readOnlyHint: true, destructiveHint: false });
  });
});

describe('a tool list', () => {
  const tools = (count: number) => Array.from({ length: count }, (_, i) => simple(`tool_${i}`));

  it('keeps the first MCP_MAX_TOOLS_PER_SERVER tools and says it cut the rest: N tools pass, N+1 do not', () => {
    settings({ MCP_MAX_TOOLS_PER_SERVER: '5' });
    const whole = capDiscoveredTools(tools(5));
    expect(whole.tools).toHaveLength(5);
    expect(whole.truncation).toBeUndefined();

    const cut = capDiscoveredTools(tools(6));
    expect(cut.tools.map((t) => t.name)).toEqual(['tool_0', 'tool_1', 'tool_2', 'tool_3', 'tool_4']);
    expect(cut.truncation).toEqual({ reason: 'tools', limit: 5, kept: 5 });
  });

  it('defaults to 500 tools', () => {
    settings({});
    expect(capDiscoveredTools(tools(500)).truncation).toBeUndefined();
    const cut = capDiscoveredTools(tools(501));
    expect(cut.tools).toHaveLength(500);
    expect(cut.truncation).toEqual({ reason: 'tools', limit: 500, kept: 500 });
  });

  it('keeps tools only while the list fits MCP_MAX_DISCOVERY_BYTES (65,536 is the least it can be)', () => {
    settings({ MCP_MAX_DISCOVERY_BYTES: '65536' });
    const heavy = Array.from({ length: 5 }, (_, i) => ({ ...simple(`heavy_${i}`), description: 'd'.repeat(20_000) }));
    const cut = capDiscoveredTools(heavy);
    expect(cut.tools.map((t) => t.name)).toEqual(['heavy_0', 'heavy_1', 'heavy_2']);
    expect(cut.truncation).toEqual({ reason: 'bytes', limit: 65_536, kept: 3 });
    expect(bytesOf(cut.tools[0]) * 3).toBeLessThanOrEqual(65_536);
    expect(capDiscoveredTools(heavy.slice(0, 3)).truncation).toBeUndefined();
  });

  it('keeps a list that fills MCP_MAX_DISCOVERY_BYTES to the byte, and cuts the tool after it', () => {
    settings({ MCP_MAX_DISCOVERY_BYTES: '65536' });
    const named = (name: string, padding: number): IMcpTool => ({ name, description: 'd'.repeat(padding), inputSchema: { type: 'object' } });
    // Four tools of 16,384 bytes each, to the byte.
    const sized = (name: string) => {
      const empty = bytesOf(named(name, 0));
      return named(name, 16_384 - empty);
    };
    const four = ['t0', 't1', 't2', 't3'].map(sized);
    expect(four.map(bytesOf)).toEqual([16_384, 16_384, 16_384, 16_384]);
    expect(capDiscoveredTools(four).tools).toHaveLength(4);
    expect(capDiscoveredTools(four).truncation).toBeUndefined();
    const five = capDiscoveredTools([...four, named('t4', 0)]);
    expect(five.tools).toHaveLength(4);
    expect(five.truncation).toEqual({ reason: 'bytes', limit: 65_536, kept: 4 });
  });

  it('does not keep a smaller tool that comes after the one that did not fit the byte limit', () => {
    settings({ MCP_MAX_DISCOVERY_BYTES: '65536' });
    const sized = (name: string, padding: number): IMcpTool => ({ name, description: 'd'.repeat(padding), inputSchema: { type: 'object' } });
    const list = [sized('a', 20_000), sized('b', 20_000), sized('c', 20_000), sized('too_big', 20_000), sized('tiny', 0)];
    // Three fit, the fourth does not; the tiny one would, but the list stops where it was cut.
    const cut = capDiscoveredTools(list);
    expect(cut.tools.map((t) => t.name)).toEqual(['a', 'b', 'c']);
    expect(cut.truncation).toMatchObject({ reason: 'bytes', kept: 3 });

    // The same across pages: a page after the cut adds nothing, whatever its size.
    const budget = createDiscoveryBudget();
    budget.add(list.slice(0, 4));
    budget.add([sized('tiny', 0)]);
    expect(budget.tools.map((t) => t.name)).toEqual(['a', 'b', 'c']);
  });

  it('is held to the per-tool limits as well, so a list read at once ends up the same as one read page by page', () => {
    settings({ MCP_MAX_TOOL_SCHEMA_BYTES: '1024' });
    const raw = [{ name: 'big', description: 'd', inputSchema: schemaOfBytes(4_000) }, simple('small')];
    const atOnce = capDiscoveredTools(raw).tools;
    expect(atOnce[0].inputSchema).toHaveProperty(SCHEMA_OMITTED_KEY);
    expect(atOnce[1]).toEqual(simple('small'));

    const budget = createDiscoveryBudget();
    budget.add([raw[0]]);
    budget.add([raw[1]]);
    expect(budget.tools).toEqual(atOnce);
  });

  it('stops at the first limit across pages: later tools are not kept and the budget says why', () => {
    settings({ MCP_MAX_TOOLS_PER_SERVER: '3' });
    const budget = createDiscoveryBudget();
    budget.add(tools(2));
    expect(budget.truncation).toBeUndefined();
    budget.add([simple('third'), simple('fourth'), simple('fifth')]);
    expect(budget.tools.map((t) => t.name)).toEqual(['tool_0', 'tool_1', 'third']);
    expect(budget.truncation).toEqual({ reason: 'tools', limit: 3, kept: 3 });
    // The caller stops asking for pages; one that does not still cannot grow the list.
    budget.add([simple('sixth')]);
    expect(budget.tools).toHaveLength(3);
  });

  it('keeps an empty list empty and is not cut for it', () => {
    settings({});
    expect(capDiscoveredTools([])).toEqual({ tools: [] });
  });
});
