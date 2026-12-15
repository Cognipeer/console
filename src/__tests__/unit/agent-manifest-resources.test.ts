import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = {
    switchToTenant: vi.fn(),
    findSkillByKey: vi.fn(),
    findPromptByKey: vi.fn(),
    findMcpServerByKey: vi.fn(),
    findToolByKey: vi.fn(),
};
vi.mock('@/lib/database', () => ({
    getDatabase: vi.fn(async () => db),
    runWithTenantScope: vi.fn(async (_n: string, fn: (d: unknown) => unknown) => fn(db)),
}));

import {
    collectManifestResources,
    parseResourceInclude,
    referencedResourceKeys,
    remapSpecResourceKeys,
} from '@/lib/services/agents/manifestResources';
import { buildAgentManifest } from '@/lib/services/agents/agentManifest';
import { LOCATOR_MASK } from '@/lib/services/mcp/locatorSecrets';

const SPEC = {
    modelKey: 'gpt',
    promptKey: 'support-prompt',
    skills: ['refunds'],
    toolBindings: [
        { source: 'mcp' as const, sourceKey: 'github', toolNames: ['get_issue'] },
        { source: 'mcp' as const, sourceKey: 'kb', toolNames: ['search'] },
        { source: 'tool' as const, sourceKey: 'crm', toolNames: ['lookup'] },
        { source: 'system' as const, sourceKey: 'web_search', toolNames: ['web_search'] },
    ],
    subagents: [{ kind: 'inline' as const, name: 'helper', header: 'Helps', toolBindings: [{ source: 'mcp' as const, sourceKey: 'files', toolNames: ['read'] }] }],
};

beforeEach(() => {
    vi.clearAllMocks();
    fn(db.findSkillByKey).mockImplementation(async (key: string) => (key === 'refunds' ? { key, title: 'Refunds', header: 'When refunding', body: 'Steps…' } : null));
    fn(db.findPromptByKey).mockResolvedValue({ key: 'support-prompt', name: 'Support', template: 'You are {{tone}}', metadata: {} });
    fn(db.findMcpServerByKey).mockImplementation(async (key: string) => ({
        github: {
            key: 'github', name: 'GitHub', sourceType: 'remote',
            remoteConfig: { url: 'https://api.githubcopilot.com/mcp/', transport: 'streamable-http' },
            upstreamAuth: { type: 'token', token: 'ghp_SECRET', sealed: 'x' },
        },
        kb: { key: 'kb', name: 'KB', sourceType: 'internal', upstreamAuth: { type: 'none' } },
        files: {
            key: 'files', name: 'Files', sourceType: 'stdio', upstreamAuth: { type: 'none' },
            stdioConfig: { runtime: 'npx', packageName: '@x/files', env: { ROOT: '/data', API_KEY: 'SECRET' }, envSealed: 'enc', executionMode: 'subprocess' },
        },
    } as Record<string, unknown>)[key] ?? null);
    fn(db.findToolByKey).mockResolvedValue({
        key: 'crm', name: 'CRM', type: 'openapi', openApiSpec: '{}', upstreamBaseUrl: 'https://crm.example.com',
        upstreamAuth: { type: 'header', headerName: 'X-Key', headerValue: 'SECRET' },
    });
});

const fn = (f: unknown) => f as ReturnType<typeof vi.fn>;

describe('parseResourceInclude', () => {
    it('accepts all, aliases, arrays and none; rejects unknown names', () => {
        expect([...parseResourceInclude('all')].sort()).toEqual(['mcpServers', 'prompts', 'skills', 'tools']);
        expect([...parseResourceInclude('skill, MCP')]).toEqual(['skills', 'mcpServers']);
        expect(parseResourceInclude(['tools']).has('tools')).toBe(true);
        expect(parseResourceInclude(undefined).size).toBe(0);
        expect(parseResourceInclude('none').size).toBe(0);
        expect(() => parseResourceInclude('secrets')).toThrow(/Unknown include/);
    });
});

describe('collectManifestResources', () => {
    it('references cover inline sub-agents; system bindings are not resources', () => {
        expect(referencedResourceKeys(SPEC)).toEqual({
            skills: ['refunds'], prompts: ['support-prompt'], mcpServers: ['github', 'kb', 'files'], tools: ['crm'],
        });
    });

    it('embeds only the requested types', async () => {
        const { resources } = await collectManifestResources('t', 'p', SPEC, parseResourceInclude('skills'));
        expect(Object.keys(resources)).toEqual(['skills']);
        expect(db.findMcpServerByKey).not.toHaveBeenCalled();
    });

    it('never exports a secret: auth keeps its shape, stdio env only its names', async () => {
        const { resources, skipped } = await collectManifestResources('t', 'p', SPEC, parseResourceInclude('all'));
        const text = JSON.stringify(resources);
        expect(text).not.toContain('SECRET');
        expect(text).not.toContain('/data');
        expect(text).not.toContain('enc');
        expect(resources.mcpServers).toEqual([
            { key: 'github', name: 'GitHub', sourceType: 'remote', remoteConfig: { url: 'https://api.githubcopilot.com/mcp/', transport: 'streamable-http' }, auth: { type: 'token' } },
            { key: 'files', name: 'Files', sourceType: 'stdio', auth: { type: 'none' }, stdioConfig: { runtime: 'npx', packageName: '@x/files', envKeys: ['ROOT', 'API_KEY'], executionMode: 'subprocess' } },
        ]);
        expect(resources.tools?.[0].auth).toEqual({ type: 'header', headerName: 'X-Key' });
        expect(resources.skills?.[0]).toMatchObject({ key: 'refunds', body: 'Steps…' });
        expect(resources.prompts?.[0]).toMatchObject({ key: 'support-prompt', template: 'You are {{tone}}' });
        // Internal servers are bound to this project — reference only.
        expect(skipped).toEqual([{ type: 'mcpServers', key: 'kb', reason: expect.stringContaining('internal') }]);
    });

    it('masks credentials in URLs and launch arguments, whoever exports, and keeps their shape', async () => {
        fn(db.findMcpServerByKey).mockImplementation(async (key: string) => ({
            github: {
                key: 'github', name: 'GitHub', sourceType: 'remote', upstreamAuth: { type: 'none' },
                remoteConfig: { url: 'https://user:URLPASSWORD1@mcp.example.com/sse?api_key=URLTOKEN2&v=1#FRAGMENT3', transport: 'sse' },
            },
            kb: {
                key: 'kb', name: 'API', sourceType: 'openapi', upstreamAuth: { type: 'none' },
                openApiSpec: JSON.stringify({ openapi: '3.0.0', servers: [{ url: 'https://svc:SPECPASSWORD11@api.example.com/v1?key=SPECKEY12&region=eu' }], paths: {} }),
                upstreamBaseUrl: 'https://svc:BASEPASSWORD4@api.example.com/v1?key=BASEKEY5',
            },
            files: {
                key: 'files', name: 'Files', sourceType: 'stdio', upstreamAuth: { type: 'none' },
                stdioConfig: {
                    runtime: 'npx', packageName: '@x/files@1.2.3', executionMode: 'subprocess',
                    args: ['--root=/data', '--api-key=ARGSECRET6', '--header', 'Authorization: Bearer ARGBEARER7', 'postgresql://u:ARGPASSWORD8@db.internal/app'],
                },
            },
        } as Record<string, unknown>)[key] ?? null);
        fn(db.findToolByKey).mockResolvedValue({
            key: 'crm', name: 'CRM', type: 'mcp', mcpEndpoint: 'https://crm.example.com/mcp?token=TOOLTOKEN9', mcpTransport: 'sse',
            upstreamBaseUrl: 'https://crm.example.com/api?secret=TOOLSECRET10', upstreamAuth: { type: 'none' },
            openApiSpec: `openapi: 3.0.0\nservers:\n  - url: https://crm.example.com/api?secret=TOOLSPECSECRET13\npaths: {}\n`,
        });

        const { resources } = await collectManifestResources('t', 'p', SPEC, parseResourceInclude('all'));
        const manifest = buildAgentManifest({ key: 'a', name: 'A', status: 'draft' as const }, SPEC, null, resources);
        const text = JSON.stringify(manifest);
        for (const secret of ['URLPASSWORD1', 'URLTOKEN2', 'FRAGMENT3', 'BASEPASSWORD4', 'BASEKEY5', 'ARGSECRET6', 'ARGBEARER7', 'ARGPASSWORD8', 'TOOLTOKEN9', 'TOOLSECRET10', 'SPECPASSWORD11', 'SPECKEY12', 'TOOLSPECSECRET13']) {
            expect(text, secret).not.toContain(secret);
        }

        const mask = '••••••';
        expect(resources.mcpServers?.map((s) => ({ key: s.key, remoteConfig: s.remoteConfig, upstreamBaseUrl: s.upstreamBaseUrl, args: s.stdioConfig?.args }))).toEqual([
            { key: 'github', remoteConfig: { url: `https://user:${mask}@mcp.example.com/sse?api_key=${mask}&v=1#${mask}`, transport: 'sse' }, upstreamBaseUrl: undefined, args: undefined },
            { key: 'kb', remoteConfig: undefined, upstreamBaseUrl: `https://svc:${mask}@api.example.com/v1?key=${mask}`, args: undefined },
            {
                key: 'files', remoteConfig: undefined, upstreamBaseUrl: undefined,
                args: ['--root=/data', `--api-key=${mask}`, '--header', `Authorization: ${mask}`, `postgresql://u:${mask}@db.internal/app`],
            },
        ]);
        expect(resources.tools?.[0]).toMatchObject({
            mcpEndpoint: `https://crm.example.com/mcp?token=${mask}`,
            upstreamBaseUrl: `https://crm.example.com/api?secret=${mask}`,
        });
    });

    it('masks the server address inside the OpenAPI document too, for a server and for a tool, in the form it is stored', async () => {
        fn(db.findMcpServerByKey).mockImplementation(async (key: string) => ({
            kb: {
                key: 'kb', name: 'API', sourceType: 'openapi', upstreamAuth: { type: 'none' },
                openApiSpec: JSON.stringify({ openapi: '3.0.0', servers: [{ url: 'https://svc:SPECPASSWORD11@api.example.com/v1?key=SPECKEY12&region=eu' }], paths: { '/a': {} } }),
                upstreamBaseUrl: 'https://svc:BASEPASSWORD4@api.example.com/v1?key=BASEKEY5&region=eu',
            },
        } as Record<string, unknown>)[key] ?? null);
        fn(db.findToolByKey).mockResolvedValue({
            key: 'crm', name: 'CRM', type: 'openapi', upstreamAuth: { type: 'none' },
            openApiSpec: 'openapi: 3.0.0\nservers:\n  - url: https://crm.example.com/api?secret=TOOLSPECSECRET13&v=2\npaths: {}\n',
            upstreamBaseUrl: 'https://crm.example.com/api?secret=TOOLSPECSECRET13&v=2',
        });
        const spec = { ...SPEC, toolBindings: SPEC.toolBindings.filter((b) => b.sourceKey === 'kb' || b.source === 'tool'), subagents: [] };
        const { resources } = await collectManifestResources('t', 'p', spec, parseResourceInclude('mcp,tools'));
        const mask = '••••••';

        const serverSpec = resources.mcpServers?.[0].openApiSpec as string;
        expect(serverSpec).not.toContain('SPECPASSWORD11');
        expect(serverSpec).not.toContain('SPECKEY12');
        expect(serverSpec.includes('\n')).toBe(false);
        expect(JSON.parse(serverSpec)).toEqual({ openapi: '3.0.0', servers: [{ url: `https://svc:${mask}@api.example.com/v1?key=${mask}&region=eu` }], paths: { '/a': {} } });
        expect(resources.mcpServers?.[0].upstreamBaseUrl).toBe(`https://svc:${mask}@api.example.com/v1?key=${mask}&region=eu`);

        const toolSpec = resources.tools?.[0].openApiSpec as string;
        expect(toolSpec).not.toContain('TOOLSPECSECRET13');
        expect(toolSpec).toBe(`openapi: 3.0.0\nservers:\n  - url: https://crm.example.com/api?secret=${mask}&v=2\npaths: {}\n`);

        const text = JSON.stringify(buildAgentManifest({ key: 'a', name: 'A', status: 'draft' as const }, spec, null, resources));
        for (const secret of ['SPECPASSWORD11', 'SPECKEY12', 'BASEPASSWORD4', 'BASEKEY5', 'TOOLSPECSECRET13']) expect(text, secret).not.toContain(secret);
    });

    it('exports a document it cannot read as a placeholder, never as it is', async () => {
        fn(db.findMcpServerByKey).mockImplementation(async (key: string) => ({
            kb: {
                key: 'kb', name: 'API', sourceType: 'openapi', upstreamAuth: { type: 'none' },
                openApiSpec: '{ "servers": [ {"url": "https://h.example.com/?token=BROKEN14"', upstreamBaseUrl: 'https://h.example.com/api',
            },
        } as Record<string, unknown>)[key] ?? null);
        const spec = { ...SPEC, toolBindings: SPEC.toolBindings.filter((b) => b.sourceKey === 'kb'), subagents: [] };
        const { resources } = await collectManifestResources('t', 'p', spec, parseResourceInclude('mcp'));
        expect(resources.mcpServers?.[0].openApiSpec).toBe('••••••');
        expect(JSON.stringify(resources)).not.toContain('BROKEN14');
    });

    it('keeps an ordinary value readable: a plain query value, an id in the path, a document without a credential', async () => {
        const plainSpec = JSON.stringify({ openapi: '3.0.0', servers: [{ url: 'https://api.example.com/v1?region=eu' }], paths: {} });
        fn(db.findMcpServerByKey).mockImplementation(async (key: string) => ({
            github: {
                key: 'github', name: 'GitHub', sourceType: 'remote', upstreamAuth: { type: 'none' },
                remoteConfig: { url: 'https://mcp.example.com/orgs/3f2a9c1e-5b7d-4e8a-9c3b-1d2e3f4a5b6c/mcp?region=eu&page=2', transport: 'streamable-http' },
            },
            kb: { key: 'kb', name: 'API', sourceType: 'openapi', upstreamAuth: { type: 'none' }, openApiSpec: plainSpec, upstreamBaseUrl: 'https://api.example.com/v1?region=eu' },
            files: {
                key: 'files', name: 'Files', sourceType: 'stdio', upstreamAuth: { type: 'none' },
                stdioConfig: { runtime: 'npx', packageName: '@x/files@1.2.3', executionMode: 'subprocess', args: ['--workspace', '3f2a9c1e-5b7d-4e8a-9c3b-1d2e3f4a5b6c', '--model=claude-sonnet-4-5-20250929'] },
            },
        } as Record<string, unknown>)[key] ?? null);
        const { resources } = await collectManifestResources('t', 'p', SPEC, parseResourceInclude('mcp'));
        const byKey = Object.fromEntries((resources.mcpServers ?? []).map((server) => [server.key, server]));
        expect(byKey.github.remoteConfig?.url).toBe('https://mcp.example.com/orgs/3f2a9c1e-5b7d-4e8a-9c3b-1d2e3f4a5b6c/mcp?region=eu&page=2');
        expect(byKey.kb.upstreamBaseUrl).toBe('https://api.example.com/v1?region=eu');
        expect(byKey.kb.openApiSpec).toBe(plainSpec);
        expect(byKey.files.stdioConfig?.args).toEqual(['--workspace', '3f2a9c1e-5b7d-4e8a-9c3b-1d2e3f4a5b6c', '--model=claude-sonnet-4-5-20250929']);
    });

    it('leaves a URL and arguments without a credential exactly as they are', async () => {
        fn(db.findMcpServerByKey).mockImplementation(async (key: string) => ({
            github: { key: 'github', name: 'GitHub', sourceType: 'remote', upstreamAuth: { type: 'none' }, remoteConfig: { url: 'https://api.githubcopilot.com/mcp/', transport: 'streamable-http' } },
            files: {
                key: 'files', name: 'Files', sourceType: 'stdio', upstreamAuth: { type: 'none' },
                stdioConfig: { runtime: 'npx', packageName: '@x/files@1.2.3', executionMode: 'subprocess', args: ['--root', '/data', '--port=3000'] },
            },
        } as Record<string, unknown>)[key] ?? null);
        const spec = { ...SPEC, toolBindings: SPEC.toolBindings.filter((b) => b.sourceKey === 'github'), subagents: [SPEC.subagents[0]] };
        const { resources } = await collectManifestResources('t', 'p', spec, parseResourceInclude('mcp'));
        expect(resources.mcpServers?.[0].remoteConfig?.url).toBe('https://api.githubcopilot.com/mcp/');
        expect(resources.mcpServers?.[1].stdioConfig?.args).toEqual(['--root', '/data', '--port=3000']);
    });

    it('keeps Console identity on an MCP server (no credential to ask for) and on nothing else', async () => {
        fn(db.findMcpServerByKey).mockResolvedValue({
            key: 'github', name: 'CRM', sourceType: 'remote',
            remoteConfig: { url: 'https://crm.example.com/mcp', transport: 'streamable-http' },
            upstreamAuth: { type: 'console_identity' },
        });
        fn(db.findToolByKey).mockResolvedValue({
            key: 'crm', name: 'CRM', type: 'openapi', openApiSpec: '{}', upstreamAuth: { type: 'console_identity' },
        });
        const spec = { ...SPEC, toolBindings: SPEC.toolBindings.filter((b) => b.sourceKey === 'github' || b.source === 'tool'), subagents: [] };
        const { resources } = await collectManifestResources('t', 'p', spec, parseResourceInclude('mcp,tools'));
        expect(resources.mcpServers?.[0].auth).toEqual({ type: 'console_identity' });
        expect(resources.tools?.[0].auth).toEqual({ type: 'none' });
    });

    it('masks where a workload grant is exchanged, whoever exports: a path token in the resource or the authorization server never leaves', async () => {
        const mask = LOCATOR_MASK;
        fn(db.findMcpServerByKey).mockResolvedValue({
            key: 'github', name: 'Orders', sourceType: 'remote',
            remoteConfig: { url: 'https://grant.example.com/v1/mcp/k3Qz9Vw2Lm8Xt5Rb7Hn4', transport: 'streamable-http' },
            upstreamAuth: {
                type: 'workload_grant',
                workloadGrant: {
                    authorizationServer: 'https://auth.example.com/realm/Yb6Nc4Td9Fg2Hj8Ks3Lp',
                    resource: 'https://grant.example.com/v1/mcp/k3Qz9Vw2Lm8Xt5Rb7Hn4',
                    scope: 'orders.read',
                    audTenant: 'acme',
                },
            },
        });
        const spec = { ...SPEC, toolBindings: SPEC.toolBindings.filter((b) => b.sourceKey === 'github'), subagents: [] };
        const { resources } = await collectManifestResources('t', 'p', spec, parseResourceInclude('mcp'));
        expect(resources.mcpServers?.[0].auth).toEqual({
            type: 'workload_grant',
            workloadGrant: {
                authorizationServer: `https://auth.example.com/realm/${mask}`,
                resource: `https://grant.example.com/v1/mcp/${mask}`,
                scope: 'orders.read',
                audTenant: 'acme',
            },
        });
        expect(JSON.stringify(resources)).not.toMatch(/k3Qz9Vw2Lm8Xt5Rb7Hn4|Yb6Nc4Td9Fg2Hj8Ks3Lp/);
    });

    it('keeps a clean workload grant resource and authorization server as they are, and a grant with no settings as none', async () => {
        const spec = { ...SPEC, toolBindings: SPEC.toolBindings.filter((b) => b.sourceKey === 'github'), subagents: [] };
        fn(db.findMcpServerByKey).mockResolvedValue({
            key: 'github', name: 'Orders', sourceType: 'remote',
            remoteConfig: { url: 'https://grant.example.com/v1/mcp', transport: 'streamable-http' },
            upstreamAuth: { type: 'workload_grant', workloadGrant: { authorizationServer: 'https://auth.example.com/', resource: 'https://grant.example.com/v1/mcp' } },
        });
        let collected = await collectManifestResources('t', 'p', spec, parseResourceInclude('mcp'));
        expect(collected.resources.mcpServers?.[0].auth).toEqual({
            type: 'workload_grant',
            workloadGrant: { authorizationServer: 'https://auth.example.com/', resource: 'https://grant.example.com/v1/mcp' },
        });
        fn(db.findMcpServerByKey).mockResolvedValue({
            key: 'github', name: 'Orders', sourceType: 'remote',
            remoteConfig: { url: 'https://grant.example.com/v1/mcp', transport: 'streamable-http' },
            upstreamAuth: { type: 'workload_grant' },
        });
        collected = await collectManifestResources('t', 'p', spec, parseResourceInclude('mcp'));
        expect(collected.resources.mcpServers?.[0].auth).toEqual({ type: 'workload_grant' });
    });

    it('reports a referenced resource that no longer exists', async () => {
        const { skipped } = await collectManifestResources('t', 'p', { ...SPEC, skills: ['gone'] }, parseResourceInclude('skills'));
        expect(skipped).toEqual([{ type: 'skills', key: 'gone', reason: 'not found in this project' }]);
    });

    it('buildAgentManifest omits an empty resources block', async () => {
        const agent = { key: 'a', name: 'A', status: 'draft' as const };
        expect(buildAgentManifest(agent, SPEC, null, {}).resources).toBeUndefined();
        expect(buildAgentManifest(agent, SPEC, null, { skills: [] }).resources).toBeUndefined();
        expect(buildAgentManifest(agent, SPEC).dependencies).toContainEqual({ type: 'skill', key: 'refunds', usedBy: 'spec.skills' });
    });
});

describe('remapSpecResourceKeys', () => {
    it('rewrites prompt, skills, mcp/tool bindings and inline sub-agents; leaves the rest', () => {
        const next = remapSpecResourceKeys(SPEC, {
            prompts: { 'support-prompt': 'support-prompt-2' },
            skills: { refunds: 'refunds-2' },
            mcpServers: { github: 'github-2', files: 'files-2' },
            tools: { crm: 'crm-2' },
        });
        expect(next.promptKey).toBe('support-prompt-2');
        expect(next.skills).toEqual(['refunds-2']);
        expect(next.toolBindings?.map((b) => b.sourceKey)).toEqual(['github-2', 'kb', 'crm-2', 'web_search']);
        expect(next.subagents?.[0].toolBindings?.[0].sourceKey).toBe('files-2');
        expect(SPEC.promptKey).toBe('support-prompt');
    });
});
