/**
 * The way back: an agent manifest exported with its definitions carries the server address of an OpenAPI document
 * masked (`servers[].url`), next to the masked base URL. Importing it must not create a server or a tool whose address
 * is the placeholder: the import is refused before anything is created, and reuse or skip still work.
 *
 * The manifest here is built by the real export (`collectManifestResources` + `buildAgentManifest`), not by hand.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = {
    switchToTenant: vi.fn(),
    listModels: vi.fn(),
    findAgentByKey: vi.fn(),
    deleteSkill: vi.fn(),
    updateAgent: vi.fn(),
    findSkillByKey: vi.fn(),
    findPromptByKey: vi.fn(),
    findToolByKey: vi.fn(),
    findMcpServerByKey: vi.fn(),
};
vi.mock('@/lib/database', () => ({
    getDatabase: vi.fn(async () => db),
    runWithTenantScope: vi.fn(async (_n: string, fn: (d: unknown) => unknown) => fn(db)),
}));
vi.mock('@/lib/services/mcp/mcpService', () => ({
    createMcpServer: vi.fn(),
    deleteMcpServer: vi.fn(),
    listMcpServers: vi.fn(),
}));
vi.mock('@/lib/services/agents/skillService', () => ({ createSkill: vi.fn(), listSkills: vi.fn() }));
vi.mock('@/lib/services/prompts/promptService', () => ({ createPrompt: vi.fn(), deletePrompt: vi.fn() }));
vi.mock('@/lib/services/tools/toolService', () => ({ createTool: vi.fn(), deleteTool: vi.fn() }));
vi.mock('@/lib/services/webSearch/webSearchService', () => ({ hasActiveWebSearch: vi.fn() }));
vi.mock('@/lib/services/agents/agentConfigValidation', () => ({ validateAgentConfig: vi.fn() }));
vi.mock('@/lib/services/agents/agentSandboxTools', () => ({ resolveSandboxAvailability: vi.fn() }));
vi.mock('@/lib/services/agents/agentManifest', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/services/agents/agentManifest')>();
    return { ...actual, applyAgentManifest: vi.fn(), previewAgentImport: vi.fn() };
});

import { createMcpServer, listMcpServers } from '@/lib/services/mcp/mcpService';
import { ALL_MCP_CAPABILITIES } from '../helpers/mcp-capabilities';
import { createSkill, listSkills } from '@/lib/services/agents/skillService';
import { createTool } from '@/lib/services/tools/toolService';
import { validateAgentConfig } from '@/lib/services/agents/agentConfigValidation';
import { resolveSandboxAvailability } from '@/lib/services/agents/agentSandboxTools';
import { applyAgentManifest, buildAgentManifest, previewAgentImport } from '@/lib/services/agents/agentManifest';
import { collectManifestResources, parseResourceInclude } from '@/lib/services/agents/manifestResources';
import { applyAgentDocumentImport, previewAgentDocumentImport } from '@/lib/services/agents/import/importService';
import { hasMaskedOpenApiSpecServers } from '@/lib/services/mcp/locatorSecrets';

const fn = (f: unknown) => f as ReturnType<typeof vi.fn>;
const CTX = { tenantDbName: 't_db', tenantId: 't1', projectId: 'p1', userId: 'u1', canNameBucket: async () => ({ allowed: true }), canWriteMcp: async () => true, mcpCapabilities: ALL_MCP_CAPABILITIES };

const SPEC = {
    modelKey: 'gpt',
    toolBindings: [
        { source: 'mcp' as const, sourceKey: 'orders', toolNames: ['list'] },
        { source: 'tool' as const, sourceKey: 'crm', toolNames: ['lookup'] },
    ],
};
const SERVER_SPEC = { openapi: '3.0.0', servers: [{ url: 'https://svc:SPECPASSWORD1@api.example.com/v1?key=SPECKEY2' }], paths: { '/orders': {} } };
const TOOL_SPEC = `openapi: 3.0.0\nservers:\n  - url: https://crm.example.com/api?secret=TOOLSPECSECRET3\npaths: {}\n`;

/** The text of a manifest the real export writes for a project with an OpenAPI server and an OpenAPI tool. */
async function exportedManifest(): Promise<string> {
    const { resources } = await collectManifestResources('t_db', 'p1', SPEC, parseResourceInclude('mcp,tools'));
    const manifest = JSON.stringify(buildAgentManifest({ key: 'support', name: 'Support', status: 'draft' as const }, SPEC, null, resources));
    // The project that imports it does not have the tool yet (the export and the import share one fake database here).
    fn(db.findToolByKey).mockResolvedValue(null);
    return manifest;
}

beforeEach(() => {
    vi.clearAllMocks();
    fn(db.listModels).mockResolvedValue([{ key: 'gpt', name: 'GPT', modelId: 'gpt-5.6-luna' }]);
    fn(db.findAgentByKey).mockResolvedValue(null);
    fn(db.findSkillByKey).mockResolvedValue(null);
    fn(db.findPromptByKey).mockResolvedValue(null);
    fn(db.findMcpServerByKey).mockResolvedValue({
        key: 'orders', name: 'Orders', sourceType: 'openapi', upstreamAuth: { type: 'none' },
        openApiSpec: JSON.stringify(SERVER_SPEC),
        upstreamBaseUrl: 'https://svc:SPECPASSWORD1@api.example.com/v1?key=SPECKEY2',
    });
    fn(db.findToolByKey).mockImplementation(async (key: string) => (key === 'crm'
        ? { key: 'crm', name: 'CRM', type: 'openapi', openApiSpec: TOOL_SPEC, upstreamBaseUrl: 'https://crm.example.com/api?secret=TOOLSPECSECRET3', upstreamAuth: { type: 'none' } }
        : null));
    fn(listMcpServers).mockResolvedValue([]);
    fn(listSkills).mockResolvedValue([]);
    fn(createSkill).mockResolvedValue({ _id: 's1', key: 'k', title: 't' });
    fn(createMcpServer).mockResolvedValue({ _id: 'm1', key: 'orders', name: 'Orders', tools: [] });
    fn(createTool).mockResolvedValue({ _id: 't1', key: 'crm', name: 'CRM' });
    fn(validateAgentConfig).mockResolvedValue({ errors: [], warnings: [] });
    fn(resolveSandboxAvailability).mockResolvedValue({ available: false });
    fn(previewAgentImport).mockResolvedValue({ exists: false, dependencies: [], missing: [] });
    fn(applyAgentManifest).mockResolvedValue({ agent: { _id: 'agent-1', key: 'support', metadata: {} }, action: 'created', missing: [] });
});

describe('importing a manifest whose OpenAPI document has a masked server address', () => {
    it('the export carries the masked document next to the masked base URL (the fixtures are not plain text)', async () => {
        const manifest = JSON.parse(await exportedManifest());
        const [server] = manifest.resources.mcpServers;
        const [tool] = manifest.resources.tools;
        expect(hasMaskedOpenApiSpecServers(server.openApiSpec)).toBe(true);
        expect(hasMaskedOpenApiSpecServers(tool.openApiSpec)).toBe(true);
        expect(JSON.stringify(manifest)).not.toMatch(/SPECPASSWORD1|SPECKEY2|TOOLSPECSECRET3/);
    });

    it('is refused before anything is created, for the server and for the tool', async () => {
        const content = await exportedManifest();
        expect(Object.keys(JSON.parse(content).resources)).toEqual(['mcpServers', 'tools']);
        await expect(applyAgentDocumentImport(CTX, { content })).rejects.toMatchObject({
            status: 422,
            message: expect.stringContaining('was masked when the manifest was exported'),
        });
        // Each one is refused on its own: skipping the tool leaves the server, skipping the server leaves the tool.
        for (const [resources, resource] of [
            [{ 'tools:crm': { action: 'skip' as const } }, 'mcpServers:orders'],
            [{ 'mcpServers:orders': { action: 'skip' as const } }, 'tools:crm'],
        ] as const) {
            await expect(applyAgentDocumentImport(CTX, { content, resources })).rejects.toMatchObject({ status: 422, details: { resource } });
        }
        expect(createMcpServer).not.toHaveBeenCalled();
        expect(createTool).not.toHaveBeenCalled();
        expect(applyAgentManifest).not.toHaveBeenCalled();
    });

    it('is flagged in the preview, so the screen does not offer to create it', async () => {
        const preview = await previewAgentDocumentImport(CTX, await exportedManifest());
        const byRef = Object.fromEntries(preview.resources.map((row) => [`${row.type}:${row.key}`, row]));
        expect(byRef['mcpServers:orders']).toMatchObject({ maskedLocator: true });
        expect(byRef['tools:crm']).toMatchObject({ maskedLocator: true });
        expect(preview.warnings.filter((warning) => warning.code === 'locator_masked')).toHaveLength(2);
    });

    it('can be skipped, and then nothing masked is written', async () => {
        await applyAgentDocumentImport(CTX, {
            content: await exportedManifest(),
            resources: { 'mcpServers:orders': { action: 'skip' }, 'tools:crm': { action: 'skip' } },
        });
        expect(createMcpServer).not.toHaveBeenCalled();
        expect(createTool).not.toHaveBeenCalled();
        expect(applyAgentManifest).toHaveBeenCalledTimes(1);
    });
});
