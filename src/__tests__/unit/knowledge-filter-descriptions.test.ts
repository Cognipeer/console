/**
 * The description of a knowledge base's filters is shared by every caller of a tool list or an agent, so for a module
 * with document access control it names the keys, types and labels but no value taken from the records. A module
 * without access control keeps the values. A definition stored before access control was switched on is served as the
 * module is now.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getRagModule: vi.fn(),
  findMcpServerById: vi.fn(),
  resolveAgentKnowledgeModule: vi.fn(),
}));

vi.mock('@/lib/services/rag/ragService', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  getRagModule: h.getRagModule,
}));
vi.mock('@/lib/database', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  runWithTenantScope: async (_tenantDbName: string, fn: (db: unknown) => unknown) =>
    fn({ findMcpServerById: h.findMcpServerById }),
}));
vi.mock('@/lib/services/agents/bindingResolution', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  resolveAgentKnowledgeModule: h.resolveAgentKnowledgeModule,
}));

import type { IMcpServer } from '@/lib/database';
import { buildAgentKnowledgeTools } from '@/lib/services/agents/agentService';
import { knowledgeBaseProvider } from '@/lib/services/mcp/internal/knowledgeBaseProvider';
import { withCurrentKnowledgeFilters } from '@/lib/services/mcp/servedKnowledgeTools';
import { describableFieldGuide, describeFilterFields } from '@/lib/services/rag/table/fieldGuide';

const SECRET = 'Maaş-Bandı-Gizli';
const GUIDE = {
  kategori: { label: 'Kategori', type: 'enum' as const, values: ['Kablo', SECRET] },
  fiyat_tl: { label: 'Fiyat (TL)', type: 'number' as const },
};
const FILTERABLE = ['kategori', 'fiyat_tl'];
const CTX = { tenantDbName: 'tenant_db', tenantId: 'tenant-1', projectId: 'project-a' };
const PLAIN_MODULE = { key: 'docs', projectId: 'project-a', filterableFields: FILTERABLE, fieldGuide: GUIDE };
const GUARDED_MODULE = { ...PLAIN_MODULE, access: { enabled: true } };

const filterDescriptionOf = (tool: { inputSchema?: Record<string, unknown> }) =>
  ((tool.inputSchema?.properties as Record<string, { description?: string }>).filter).description as string;

async function builtSearchTool(ragModule: Record<string, unknown>) {
  h.getRagModule.mockResolvedValue(ragModule);
  const built = await knowledgeBaseProvider.buildTools(CTX, 'docs', {});
  return built.tools.find((tool) => tool.name === 'search')!;
}

function kbServer(tools: unknown[], overrides: Record<string, unknown> = {}): IMcpServer {
  return {
    _id: 'srv-kb',
    tenantId: 'tenant-1',
    projectId: 'project-a',
    key: 'kb',
    sourceType: 'internal',
    metadata: { internal: { provider: 'knowledge-base', instanceKey: 'docs', config: {} } },
    tools,
    ...overrides,
  } as unknown as IMcpServer;
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe('the guide a description is built from', () => {
  it('keeps the values of a module without access control, exactly', () => {
    expect(describableFieldGuide({ fieldGuide: GUIDE })).toBe(GUIDE);
    expect(describableFieldGuide({ access: { enabled: false }, fieldGuide: GUIDE })).toBe(GUIDE);
    expect(describeFilterFields(FILTERABLE, describableFieldGuide({ fieldGuide: GUIDE })))
      .toBe(`kategori (one of: Kablo, ${SECRET}; Kategori), fiyat_tl (number; Fiyat (TL))`);
  });

  it('keeps names, types and labels of a module with access control, and no value', () => {
    const guide = describableFieldGuide(GUARDED_MODULE);
    expect(guide?.kategori).toEqual({ label: 'Kategori', type: 'enum' });
    expect(describeFilterFields(FILTERABLE, guide)).toBe('kategori (text; Kategori), fiyat_tl (number; Fiyat (TL))');
    // The stored guide is not touched.
    expect(GUIDE.kategori.values).toEqual(['Kablo', SECRET]);
  });
});

describe('the search tool of a knowledge base server, when it is built', () => {
  it('lists the values of a module without access control', async () => {
    expect(filterDescriptionOf(await builtSearchTool(PLAIN_MODULE))).toContain(SECRET);
  });

  it('lists no value of a module with access control', async () => {
    const description = filterDescriptionOf(await builtSearchTool(GUARDED_MODULE));
    expect(description).not.toContain(SECRET);
    expect(description).not.toContain('Kablo');
    expect(description).toContain('kategori (text; Kategori), fiyat_tl (number; Fiyat (TL))');
  });
});

describe('a stored definition, when it is served', () => {
  it('is served as stored for a module without access control', async () => {
    const stored = await builtSearchTool(PLAIN_MODULE);
    const server = kbServer([stored]);

    expect(await withCurrentKnowledgeFilters('tenant_db', server)).toBe(server);
  });

  it('is written again from the module once access control is switched on after it was stored', async () => {
    const stored = await builtSearchTool(PLAIN_MODULE);
    expect(filterDescriptionOf(stored)).toContain(SECRET);

    h.getRagModule.mockResolvedValue(GUARDED_MODULE);
    const served = await withCurrentKnowledgeFilters('tenant_db', kbServer([stored]));

    expect(filterDescriptionOf(served.tools[0])).toBe(filterDescriptionOf(await builtSearchTool(GUARDED_MODULE)));
    expect(JSON.stringify(served.tools)).not.toContain(SECRET);
    expect(h.getRagModule).toHaveBeenCalledWith('tenant_db', 'docs', 'project-a');
  });

  it('is written again in a composite server, by the knowledge base of the member the tool comes from', async () => {
    const stored = { ...(await builtSearchTool(PLAIN_MODULE)), name: 'kb_search', origin: { serverId: 'srv-kb', serverKey: 'kb', realName: 'search' } };
    const other = { name: 'echo', description: 'Echo', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } };
    h.findMcpServerById.mockResolvedValue(kbServer([]));
    h.getRagModule.mockResolvedValue(GUARDED_MODULE);

    const composite = kbServer([stored, other], { _id: 'srv-composite', sourceType: 'composite', metadata: {} });
    const served = await withCurrentKnowledgeFilters('tenant_db', composite);

    expect(JSON.stringify(served.tools[0])).not.toContain(SECRET);
    expect(served.tools[1]).toBe(other);
    expect(h.findMcpServerById).toHaveBeenCalledWith('srv-kb');
  });

  it('leaves a server that is not a knowledge base alone, without asking for any module', async () => {
    const tool = { name: 'search', description: 'x', inputSchema: { type: 'object', properties: { filter: { type: 'object', description: `values: ${SECRET}` } } } };
    const server = kbServer([tool], { sourceType: 'remote', metadata: {} });

    expect(await withCurrentKnowledgeFilters('tenant_db', server)).toBe(server);
    expect(h.getRagModule).not.toHaveBeenCalled();
  });
});

describe('the knowledge search tool of an agent', () => {
  const guard = { protect: (_s: unknown, fn: unknown) => fn } as never;

  async function agentFilterDescription(ragModule: Record<string, unknown>) {
    h.resolveAgentKnowledgeModule.mockResolvedValue({ ...ragModule, status: 'active' });
    const built = await buildAgentKnowledgeTools('db', 't', 'project-a', { knowledgeEngineKey: 'docs' }, guard);
    const parameters = built.toolDefinitions[0].parameters as { properties: Record<string, { description?: string }> };
    return parameters.properties.filter.description as string;
  }

  it('lists the values of a module without access control', async () => {
    expect(await agentFilterDescription(PLAIN_MODULE)).toContain(SECRET);
  });

  it('lists no value of a module with access control', async () => {
    const description = await agentFilterDescription(GUARDED_MODULE);
    expect(description).not.toContain(SECRET);
    expect(description).toContain('kategori (text; Kategori)');
  });
});
