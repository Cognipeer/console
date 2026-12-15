/**
 * Import an agent from a definition document — the "New → Import" flow.
 *
 * Formats are adapters: each one `detect`s its own documents (0–100) and
 * turns them into something this service can preview and write. Today:
 *   - `cognipeer`             — the console's own manifest (export/import).
 *   - `claude-managed-agent`  — Claude Managed Agents (JSON body, YAML, or
 *                               the CLI's Markdown-with-front-matter file).
 *   - `copilot-studio`        — a Microsoft Copilot Studio agent snapshot; its
 *                               custom topics become flows bound as tools (published when fully converted)
 *                               (through the Flows seam, Enterprise).
 * A document no adapter recognises comes back with `format: null`; the UI
 * then asks which format it is, and the caller passes it explicitly.
 *
 * A Claude definition carries its MCP servers inline and references skills
 * by id, so importing one may create library records too (MCP servers,
 * placeholder skills). Those are created FIRST; if any fails (unreachable
 * server, wrong credentials) everything created so far is removed again and
 * no agent is written — never half an import.
 */

import { createLogger } from '@/lib/core/logger';
import { FlowsUnavailableError, getFlowsHost, type TopicFlowImportResult } from '@/enterprise/flows';
import { runWithTenantScope, type IAgent, type IAgentConfig, type IAgentToolBinding, type IMcpServer, type IAgentSkill } from '@/lib/database';
import { createMcpServer, deleteMcpServer, listMcpServers } from '@/lib/services/mcp/mcpService';
import { hasLocatorMask, hasMaskedOpenApiSpecServers } from '@/lib/services/mcp/locatorSecrets';
import {
    assertLaunchCapabilities,
    isMcpCapabilityForbiddenError,
    launchRequirementsForCreate,
    memoizedCapabilities,
    type McpCapabilities,
    type McpLaunchInput,
} from '@/lib/services/mcp/capabilityGate';
import { isMcpStoredSecretsMoveForbiddenError } from '@/lib/services/mcp/storedSecretsGuard';
import { createSkill, listSkills } from '@/lib/services/agents/skillService';
import { createPrompt, deletePrompt } from '@/lib/services/prompts/promptService';
import { createTool, deleteTool } from '@/lib/services/tools/toolService';
import { hasActiveWebSearch } from '@/lib/services/webSearch/webSearchService';
import {
    AGENT_MANIFEST_API_VERSION,
    AgentManifestError,
    applyAgentManifest,
    findImportTarget,
    previewAgentImport,
    validateAgentManifest,
    type AgentManifest,
} from '../agentManifest';
import { validateAgentConfig } from '../agentConfigValidation';
import { assertMayNameBucket, type CanNameBucket } from '../attachmentsBucketAccess';
import {
    remapSpecResourceKeys,
    type ManifestAuthShape,
    type ManifestMcpAuthShape,
    type ManifestResourceType,
    type ManifestResources,
} from '../manifestResources';
import { resolveSandboxAvailability } from '../agentSandboxTools';
import { listAttachmentBuckets } from '../sessionFilesBucket';
import { parseAgentDocument, type ParsedAgentDocument } from './document';
import {
    applyToolFilter,
    detectClaudeManagedAgent,
    planClaudeManagedAgent,
    type ClaudeAgentPlan,
} from './claudeManagedAgent';
import { detectCopilotStudio, planCopilotStudio, replaceTopicReferences, type CopilotStudioPlan } from './copilotStudio';

const logger = createLogger('agent-import');

export type AgentImportFormatId = 'cognipeer' | 'claude-managed-agent' | 'copilot-studio';

export const AGENT_IMPORT_FORMATS: Array<{ id: AgentImportFormatId; label: string; detect: (doc: ParsedAgentDocument) => number }> = [
    {
        id: 'cognipeer',
        label: 'Cognipeer agent manifest',
        detect: (doc) => (doc.data.apiVersion === AGENT_MANIFEST_API_VERSION && doc.data.kind === 'Agent' ? 100
            : typeof doc.data.apiVersion === 'string' && String(doc.data.apiVersion).startsWith('cognipeer') ? 70 : 0),
    },
    { id: 'claude-managed-agent', label: 'Claude Managed Agent', detect: detectClaudeManagedAgent },
    { id: 'copilot-studio', label: 'Microsoft Copilot Studio', detect: detectCopilotStudio },
];

/** Below this, a format is a candidate but not a decision — the UI asks. */
const DETECT_THRESHOLD = 50;

export class AgentImportError extends Error {
    constructor(message: string, readonly status = 400, readonly details?: unknown) {
        super(message);
        this.name = 'AgentImportError';
    }
}

/** Thrown when an import would create an MCP server for a caller without write access to MCP (the route answers 403). */
export class McpWriteRequiredForImportError extends Error {
    readonly field = 'resources';

    constructor() {
        super('Importing a document that creates MCP servers needs write access to MCP in this project. Reuse or skip those servers, or ask someone with MCP access to import it.');
        this.name = 'McpWriteRequiredForImportError';
    }
}

export interface ImportContext {
    tenantDbName: string;
    tenantId: string;
    projectId: string;
    userId: string;
    /** May the caller name this bucket? Asked by a preview too, so it shows the Files setting the import will save. */
    canNameBucket?: CanNameBucket;
    /** Copilot Studio topics become flows, which takes write access to Flows; without it (or this question) they are left out. */
    canWriteFlows?: () => Promise<boolean>;
    /** Publishing those flows takes admin access to Flows, as on the publish route; without it they stay drafts. */
    canPublishFlows?: () => Promise<boolean>;
    /**
     * An import that creates MCP servers (the servers a cognipeer manifest embeds, or those a Claude document names)
     * needs write access to MCP exactly as creating one does (`POST /mcp`). Asked by a preview too, so it warns about
     * a server that would be refused. Without it (or with a "no") no server is created: the caller reuses or skips them.
     */
    canWriteMcp?: () => Promise<boolean>;
    /**
     * What the caller may do beyond reaching another host (see `services/mcp/capabilityGate.ts`): an embedded stdio
     * server in the default execution mode needs `stdioSubprocess`, one that runs in a sandbox needs
     * `sandboxServing`. The same questions the MCP routes ask, so an import is no way around them. Asked by a preview
     * too. A missing answer is a refusal (fails closed).
     */
    mcpCapabilities?: McpCapabilities;
}

/**
 * Where an import WRITES: the context plus the Files question every config write asks. An import that
 * names `attachments.bucketKey` is choosing where an agent keeps its files, which needs the right to name
 * that bucket exactly like the create and update routes (see `attachmentsBucketAccess.ts`). Required, so a
 * caller that writes cannot leave it out; a preview, which writes nothing, takes the plain context.
 */
export interface ImportWriteContext extends ImportContext {
    canNameBucket: CanNameBucket;
    /** Same for Config: pointing the sandbox at a config item or group takes read access to Config (see `applyAgentManifest`). */
    canReferenceConfig?: () => Promise<boolean>;
    /** Same for provider credentials of a connected agent (see `applyAgentManifest`). */
    canUseProviderCredentials?: () => Promise<boolean>;
    /**
     * May the caller choose where Console's workload grants go: an MCP server (MCP admin) or a connected agent (Agents
     * admin) set to `workload_grant`? Absent = such a resource is refused (fails closed).
     */
    canUseWorkloadGrant?: (service: 'mcp' | 'agents') => Promise<boolean>;
}

/** The workload-grant question of an import, for one service. */
function workloadGrantQuestion(ctx: ImportWriteContext, service: 'mcp' | 'agents'): (() => Promise<boolean>) | undefined {
    const ask = ctx.canUseWorkloadGrant;
    return ask ? () => ask(service) : undefined;
}

// ── Preview ─────────────────────────────────────────────────────────────

export interface AgentImportPreview {
    format: {
        id: AgentImportFormatId | null;
        label?: string;
        detected: boolean;
        candidates: Array<{ id: AgentImportFormatId; label: string; confidence: number }>;
    };
    envelope: ParsedAgentDocument['envelope'];
    agent?: { name: string; key: string; description?: string; exists: boolean };
    model?: {
        requested?: string;
        suggestedKey?: string;
        options: Array<{ key: string; name: string; modelId: string }>;
    };
    mcpServers: Array<{
        ref: string;
        url: string;
        referenced: boolean;
        toolFilter: ClaudeAgentPlan['mcpServers'][number]['toolFilter'];
        existing?: { key: string; name: string };
    }>;
    skills: Array<{
        ref: string;
        label: string;
        kind: 'anthropic' | 'custom' | 'cognipeer';
        existing?: { key: string; title: string };
    }>;
    skillOptions: Array<{ key: string; title: string }>;
    capabilities: {
        sandbox: { requested: string[]; available: boolean; reason?: string };
        webSearch: { requested: boolean; available: boolean };
        webFetch: { requested: boolean };
    };
    /**
     * Cognipeer manifests exported with `include=…`: the embedded definitions.
     * Each is reused when the project has one with the same key (or, for a
     * remote MCP server, the same URL), created otherwise — or skipped.
     */
    resources: EmbeddedResourceRow[];
    /** Cognipeer manifests: dependencies the project does not have (and the manifest does not embed). */
    missing?: Array<{ type: string; key: string; usedBy: string }>;
    /**
     * Copilot Studio: what happens to each topic. `flow` = a new flow bound as a tool (`published` when every step was
     * converted, a draft otherwise), `existing` = the flow an
     * earlier import made from it (kept as it is), `skipped` = left out (`reason`). `unsupported` = steps to rebuild.
     */
    topics?: Array<{ name: string; status: 'flow' | 'existing' | 'skipped'; flowKey?: string; toolName?: string; reason?: string; unsupported?: number; published?: boolean }>;
    /** Copilot Studio: the agent settings the import switches on (Sandbox, Web Search, Files, sub-agents, …). */
    enables?: string[];
    warnings: Array<{ code: string; message: string }>;
}

export interface EmbeddedResourceRow {
    type: ManifestResourceType;
    key: string;
    name: string;
    /** One line: URL, package, source type… */
    detail?: string;
    existing?: { key: string; name: string };
    /** Credential the importer has to supply when creating (secrets are never exported). */
    auth?: ManifestAuthShape | ManifestMcpAuthShape;
    /** stdio MCP: env var names whose values have to be supplied. */
    envKeys?: string[];
    /** The address or launch arguments were masked when the manifest was exported: the definition cannot be created from it (reuse or skip). */
    maskedLocator?: true;
}

/** `resources` choice id — `type:key`, e.g. `mcpServers:github`. */
export const resourceRef = (type: ManifestResourceType, key: string) => `${type}:${key}`;

const DEPENDENCY_RESOURCE_TYPE: Record<string, ManifestResourceType | undefined> = {
    skill: 'skills',
    prompt: 'prompts',
    mcp: 'mcpServers',
    tool: 'tools',
};

async function embeddedResourceRows(ctx: ImportContext, resources: ManifestResources | undefined): Promise<EmbeddedResourceRow[]> {
    if (!resources) return [];
    return runWithTenantScope(ctx.tenantDbName, async (db) => {
        const rows: EmbeddedResourceRow[] = [];
        for (const skill of resources.skills ?? []) {
            const found = await db.findSkillByKey(skill.key, ctx.projectId);
            rows.push({ type: 'skills', key: skill.key, name: skill.title, detail: skill.header, ...(found ? { existing: { key: found.key, name: found.title } } : {}) });
        }
        for (const prompt of resources.prompts ?? []) {
            const found = await db.findPromptByKey(prompt.key, ctx.projectId);
            rows.push({ type: 'prompts', key: prompt.key, name: prompt.name, ...(prompt.description ? { detail: prompt.description } : {}), ...(found ? { existing: { key: found.key, name: found.name } } : {}) });
        }
        if (resources.mcpServers?.length) {
            const servers = await listMcpServers(ctx.tenantDbName, { projectId: ctx.projectId });
            for (const server of resources.mcpServers) {
                const found = servers.find((s: IMcpServer) => s.key === server.key)
                    ?? (server.remoteConfig ? servers.find((s: IMcpServer) => s.remoteConfig?.url === server.remoteConfig!.url && s.status !== 'disabled') : undefined);
                rows.push({
                    type: 'mcpServers',
                    key: server.key,
                    name: server.name,
                    detail: server.remoteConfig?.url ?? (server.stdioConfig ? `${server.stdioConfig.runtime} ${server.stdioConfig.packageName}` : server.upstreamBaseUrl ?? server.sourceType),
                    ...(found ? { existing: { key: found.key, name: found.name } } : {}),
                    // Console identity and workload grants ask for no credential: the importing workspace signs its own.
                    ...(server.auth.type !== 'none' && server.auth.type !== 'console_identity' && server.auth.type !== 'workload_grant'
                        ? { auth: server.auth }
                        : {}),
                    ...(server.stdioConfig?.envKeys?.length ? { envKeys: server.stdioConfig.envKeys } : {}),
                    ...(maskedServerLocator(server) ? { maskedLocator: true as const } : {}),
                });
            }
        }
        for (const tool of resources.tools ?? []) {
            const found = await db.findToolByKey(tool.key, ctx.projectId);
            rows.push({
                type: 'tools',
                key: tool.key,
                name: tool.name,
                detail: tool.mcpEndpoint ?? tool.upstreamBaseUrl ?? tool.type,
                ...(found ? { existing: { key: found.key, name: found.name } } : {}),
                ...(tool.auth.type !== 'none' ? { auth: tool.auth } : {}),
                ...(maskedToolLocator(tool) ? { maskedLocator: true as const } : {}),
            });
        }
        return rows;
    });
}

type EmbeddedMcpServer = NonNullable<ManifestResources['mcpServers']>[number];
type EmbeddedTool = NonNullable<ManifestResources['tools']>[number];

/**
 * What of an embedded definition still carries the placeholder a manifest export puts over the credential parts of
 * an address or of launch arguments. The placeholder is a display value: a server or tool created with it would
 * call (or start) something that cannot work, so such a definition is never created from the document.
 */
function maskedServerLocator(server: EmbeddedMcpServer): 'address' | 'launch arguments' | undefined {
    // The OpenAPI document counts too: a server created from one takes its base URL from the document's own `servers`.
    if (hasLocatorMask(server.remoteConfig?.url) || hasLocatorMask(server.upstreamBaseUrl) || hasMaskedOpenApiSpecServers(server.openApiSpec)) return 'address';
    return hasLocatorMask(server.stdioConfig?.args) ? 'launch arguments' : undefined;
}

function maskedToolLocator(tool: EmbeddedTool): 'address' | undefined {
    return hasLocatorMask(tool.mcpEndpoint) || hasLocatorMask(tool.upstreamBaseUrl) || hasMaskedOpenApiSpecServers(tool.openApiSpec) ? 'address' : undefined;
}

const maskedLocatorMessage = (kind: 'MCP server' | 'Tool', name: string, what: string) =>
    `${kind} "${name}" cannot be created from this document: its ${what} was masked when the manifest was exported. `
    + `Reuse an existing one or skip it, then add it with its full ${what}.`;

/** Before anything is created: no definition about to be created may carry a masked address or argument list. */
function assertNoMaskedLocators(servers: readonly EmbeddedMcpServer[], tools: readonly EmbeddedTool[]): void {
    for (const server of servers) {
        const what = maskedServerLocator(server);
        if (what) throw new AgentImportError(maskedLocatorMessage('MCP server', server.name, what), 422, { resource: resourceRef('mcpServers', server.key) });
    }
    for (const tool of tools) {
        const what = maskedToolLocator(tool);
        if (what) throw new AgentImportError(maskedLocatorMessage('Tool', tool.name, what), 422, { resource: resourceRef('tools', tool.key) });
    }
}

/** What a preview says about definitions that were exported with a masked address or argument list. */
function maskedLocatorWarnings(
    servers: readonly EmbeddedMcpServer[],
    tools: readonly EmbeddedTool[],
): Array<{ code: string; message: string }> {
    return [
        ...servers.flatMap((server) => {
            const what = maskedServerLocator(server);
            return what ? [{ code: 'locator_masked', message: maskedLocatorMessage('MCP server', server.name, what) }] : [];
        }),
        ...tools.flatMap((tool) => {
            const what = maskedToolLocator(tool);
            return what ? [{ code: 'locator_masked', message: maskedLocatorMessage('Tool', tool.name, what) }] : [];
        }),
    ];
}

/** An MCP server an import is about to create: its name for the messages, the settings that decide how it runs. */
type CreatableMcpServer = { name: string } & McpLaunchInput;

/**
 * Before anything is created: the caller must hold what creating each of these MCP servers takes (a manifest's
 * embedded servers, or the servers a Claude document names), exactly as the MCP routes ask it (write access to MCP,
 * then the capability of the server's launch: MCP admin for a stdio subprocess, Sandbox write for one that runs in a
 * sandbox). A refusal leaves no library record behind. Each question is asked of the caller once (`capabilities`).
 */
async function assertMayCreateEmbeddedMcpServers(
    ctx: ImportContext,
    capabilities: McpCapabilities,
    servers: readonly CreatableMcpServer[],
): Promise<void> {
    if (servers.length === 0) return;
    if (!ctx.canWriteMcp || !(await ctx.canWriteMcp())) throw new McpWriteRequiredForImportError();
    for (const server of servers) await assertLaunchCapabilities(launchRequirementsForCreate(server), capabilities);
}

/** What a preview says about the MCP servers the caller could not create (the import would refuse them). */
async function embeddedMcpServerWarnings(
    ctx: ImportContext,
    servers: readonly CreatableMcpServer[],
): Promise<Array<{ code: string; message: string }>> {
    if (servers.length === 0) return [];
    const capabilities = memoizedCapabilities(ctx.mcpCapabilities);
    const mayWrite = Boolean(ctx.canWriteMcp && await ctx.canWriteMcp());
    const warnings: Array<{ code: string; message: string }> = [];
    for (const server of servers) {
        const lead = `MCP server "${server.name}" cannot be created by this account:`;
        if (!mayWrite) {
            warnings.push({ code: 'mcp_write_required', message: `${lead} creating an MCP server needs write access to MCP in this project. Reuse an existing server or skip it.` });
            continue;
        }
        try {
            await assertLaunchCapabilities(launchRequirementsForCreate(server), capabilities);
        } catch (error) {
            if (!isMcpCapabilityForbiddenError(error)) throw error;
            warnings.push(error.code === 'sandbox_serving'
                ? { code: 'mcp_sandbox_write_required', message: `${lead} running a server in a sandbox needs write access to Sandbox in this project. Reuse an existing server or skip it.` }
                : error.field === 'internalConfig'
                    ? { code: 'mcp_admin_required', message: `${lead} serving a browser needs admin access to MCP. Reuse an existing server or skip it.` }
                    : { code: 'mcp_stdio_subprocess_forbidden', message: `${lead} starting a stdio server as a process of the gateway needs admin access to MCP. Reuse an existing server or skip it.` });
        }
    }
    return warnings;
}

function slugify(value: string): string {
    return value.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'imported-agent';
}

/** `claude-opus-5-5` ↔ `anthropic.claude-opus-5-5-v1:0` ↔ `claude-opus-5.5` — compare on letters+digits. */
function normalizeModelId(value: string): string {
    return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function detectFormat(doc: ParsedAgentDocument, explicit?: string) {
    const candidates = AGENT_IMPORT_FORMATS
        .map((f) => ({ id: f.id, label: f.label, confidence: f.detect(doc) }))
        .filter((c) => c.confidence > 0)
        .sort((a, b) => b.confidence - a.confidence);
    if (explicit && explicit !== 'auto') {
        const chosen = AGENT_IMPORT_FORMATS.find((f) => f.id === explicit);
        if (!chosen) throw new AgentImportError(`Unknown import format "${explicit}"`);
        return { id: chosen.id, label: chosen.label, detected: false, candidates };
    }
    const best = candidates[0];
    if (best && best.confidence >= DETECT_THRESHOLD) return { id: best.id, label: best.label, detected: true, candidates };
    return { id: null, detected: false, candidates };
}

async function projectModels(tenantDbName: string, projectId: string) {
    return runWithTenantScope(tenantDbName, async (db) => {
        const models = await db.listModels({ projectId, category: 'llm' });
        return models.map((m) => ({ key: m.key, name: m.name, modelId: m.modelId }));
    });
}

function suggestModel(requested: string | undefined, options: Array<{ key: string; modelId: string }>): string | undefined {
    if (!requested) return undefined;
    const wanted = normalizeModelId(requested);
    const exact = options.find((o) => o.key === requested || normalizeModelId(o.modelId) === wanted);
    if (exact) return exact.key;
    return options.find((o) => normalizeModelId(o.modelId).includes(wanted) || wanted.includes(normalizeModelId(o.modelId)))?.key;
}

/** The agent an import addresses by key, as the dashboard sees it (a person's own agent is none, its key is taken: `findImportTarget`). */
async function importTarget(tenantDbName: string, projectId: string, key: string): ReturnType<typeof findImportTarget> {
    return runWithTenantScope(tenantDbName, (db) => findImportTarget(db, key, projectId));
}

export async function previewAgentDocumentImport(
    ctx: ImportContext,
    content: string,
    formatHint?: string,
): Promise<AgentImportPreview> {
    const doc = parseAgentDocument(content);
    const format = detectFormat(doc, formatHint);
    const base: AgentImportPreview = {
        format,
        envelope: doc.envelope,
        mcpServers: [],
        skills: [],
        skillOptions: [],
        resources: [],
        capabilities: {
            sandbox: { requested: [], available: false },
            webSearch: { requested: false, available: false },
            webFetch: { requested: false },
        },
        warnings: [],
    };
    if (!format.id) return base;

    const [models, skills] = await Promise.all([
        projectModels(ctx.tenantDbName, ctx.projectId),
        listSkills(ctx.tenantDbName, ctx.projectId, { status: 'active' }),
    ]);
    base.skillOptions = skills.map((s) => ({ key: s.key, title: s.title }));

    if (format.id === 'cognipeer') {
        const manifest = doc.data as unknown as AgentManifest;
        const issues = validateAgentManifest(manifest);
        if (issues.length > 0) throw new AgentImportError('Manifest failed validation', 400, { issues });
        assertEmbeddedResourcesWellFormed(manifest.resources);
        const preview = await previewAgentImport(ctx.tenantDbName, ctx.projectId, manifest);
        const resources = await embeddedResourceRows(ctx, manifest.resources);
        const embedded = new Set(resources.map((r) => resourceRef(r.type, r.key)));
        // A server the project has already is reused by default; the others would be created.
        const newServers = (manifest.resources?.mcpServers ?? [])
            .filter((server) => !resources.find((r) => r.type === 'mcpServers' && r.key === server.key)?.existing);
        const newTools = (manifest.resources?.tools ?? [])
            .filter((tool) => !resources.find((r) => r.type === 'tools' && r.key === tool.key)?.existing);
        const mcpWarnings = [
            ...await embeddedMcpServerWarnings(ctx, newServers),
            ...maskedLocatorWarnings(newServers, newTools),
        ];
        // A dependency the manifest embeds is not "missing": the import creates it.
        const missing = preview.missing.filter((dep) => {
            const type = DEPENDENCY_RESOURCE_TYPE[dep.type];
            return !(type && embedded.has(resourceRef(type, dep.key)));
        });
        return {
            ...base,
            agent: {
                name: manifest.metadata.name,
                key: manifest.metadata.key,
                ...(manifest.metadata.description ? { description: manifest.metadata.description } : {}),
                exists: preview.exists,
            },
            model: {
                requested: manifest.spec.modelKey,
                suggestedKey: models.some((m) => m.key === manifest.spec.modelKey) ? manifest.spec.modelKey : undefined,
                options: models,
            },
            resources,
            missing,
            warnings: [
                ...missing.map((dep) => ({
                    code: 'missing_dependency',
                    message: `${dep.type} "${dep.key}" (used by ${dep.usedBy}) does not exist in this project.`,
                })),
                ...mcpWarnings,
            ],
        };
    }

    if (format.id === 'copilot-studio') return previewCopilotStudio(ctx, doc, base, models);

    // claude-managed-agent
    const plan = planClaudeManagedAgent(doc);
    const key = slugify(plan.name);
    const [servers, sandbox, webSearch] = await Promise.all([
        listMcpServers(ctx.tenantDbName, { projectId: ctx.projectId }),
        plan.builtins.sandbox.length > 0 ? resolveSandboxAvailability(ctx.tenantId) : Promise.resolve(null),
        plan.builtins.webSearch ? hasActiveWebSearch(ctx.tenantDbName, ctx.tenantId, ctx.projectId).catch(() => false) : Promise.resolve(false),
    ]);
    const warnings = [...plan.unsupported];
    const sandboxAvailable = Boolean(sandbox?.available);
    if (plan.builtins.sandbox.length > 0 && !sandboxAvailable) {
        warnings.push({
            code: 'sandbox_unavailable',
            message: `The agent uses ${plan.builtins.sandbox.join(', ')}, which need the Sandbox (Enterprise). It will be imported without them.`,
        });
    }
    const webSearchAvailable = webSearch;
    if (plan.builtins.webSearch && !webSearchAvailable) {
        warnings.push({ code: 'websearch_unavailable', message: 'web_search is bound, but this project has no active Web Search instance yet — add one before running the agent.' });
    }
    if (plan.builtins.webFetch) {
        warnings.push({ code: 'web_fetch', message: 'web_fetch maps to Browser Use, which needs a browser picked on the agent. It will be imported without it; add Browser Use on the agent afterwards.' });
    }
    for (const skill of plan.skills) {
        if (skill.kind === 'anthropic') {
            warnings.push({ code: 'anthropic_skill', message: `"${skill.skillId}" is an Anthropic pre-built skill; its content is not in the file. Map it to a Cognipeer skill or skip it.` });
        }
    }
    const modelSuggestion = suggestModel(plan.model, models);
    if (plan.model && !modelSuggestion) {
        warnings.push({ code: 'model_unmatched', message: `No model in this project matches "${plan.model}". Pick one before importing.` });
    }
    // A server the project already has is reused; the others would be created, which takes write access to MCP.
    warnings.push(...await embeddedMcpServerWarnings(ctx, plan.mcpServers
        .filter((server) => !servers.some((s: IMcpServer) => s.remoteConfig?.url === server.url && s.status !== 'disabled'))
        .map((server) => ({ name: server.ref, sourceType: 'remote' as const }))));

    return {
        ...base,
        agent: {
            name: plan.name,
            key,
            ...(plan.description ? { description: plan.description } : {}),
            exists: Boolean((await importTarget(ctx.tenantDbName, ctx.projectId, key)).agent),
        },
        model: { requested: plan.model, suggestedKey: modelSuggestion, options: models },
        mcpServers: plan.mcpServers.map((server) => {
            const existing = servers.find((s: IMcpServer) => s.remoteConfig?.url === server.url && s.status !== 'disabled');
            return {
                ref: server.ref,
                url: server.url,
                referenced: server.referenced,
                toolFilter: server.toolFilter,
                ...(existing ? { existing: { key: existing.key, name: existing.name } } : {}),
            };
        }),
        skills: plan.skills.map((skill) => {
            const match = skills.find((s: IAgentSkill) => s.key === skill.skillId || s.title.toLowerCase() === skill.skillId.toLowerCase());
            return {
                ref: skill.ref,
                label: `${skill.skillId}${skill.version ? ` @ ${skill.version}` : ''}`,
                kind: skill.kind,
                ...(match ? { existing: { key: match.key, title: match.title } } : {}),
            };
        }),
        capabilities: {
            sandbox: {
                requested: plan.builtins.sandbox,
                available: sandboxAvailable,
                ...(sandbox && !sandbox.available ? { reason: sandbox.reason } : {}),
            },
            webSearch: { requested: plan.builtins.webSearch, available: webSearchAvailable },
            webFetch: { requested: plan.builtins.webFetch },
        },
        warnings,
    };
}

// ── Apply ───────────────────────────────────────────────────────────────

export type McpImportChoice =
    | { action: 'reuse'; key: string }
    | {
        action: 'create';
        name?: string;
        transport?: 'streamable-http' | 'sse';
        auth?: { type: 'none' | 'token' | 'header'; token?: string; headerName?: string; headerValue?: string };
    }
    | { action: 'skip' };

export type SkillImportChoice =
    | { action: 'map'; key: string }
    | { action: 'create'; title: string; header: string; body: string }
    | { action: 'skip' };

export type ResourceImportChoice =
    | { action: 'reuse'; key?: string }
    | {
        action: 'create';
        auth?: { token?: string; headerName?: string; headerValue?: string; username?: string; password?: string };
        /** stdio MCP env values, by the names the manifest lists. */
        env?: Record<string, string>;
    }
    | { action: 'skip' };

export interface ApplyAgentDocumentImportInput {
    content: string;
    format?: string;
    key?: string;
    name?: string;
    modelKey?: string;
    mcp?: Record<string, McpImportChoice>;
    skills?: Record<string, SkillImportChoice>;
    /** Cognipeer manifests: what to do with each embedded definition, by `type:key`. */
    resources?: Record<string, ResourceImportChoice>;
    /** Overwrite the existing agent with this key (update-from-file) instead of refusing a key clash. */
    overwrite?: boolean;
}

// What the caller chose for each definition an import could create. The request body is not typed at run time, so the
// choices are checked once at the entry of an import, read from their own entries only, and ONE test (`choiceCreates`)
// decides whether a choice creates a record: the checks that run before anything is written and the loops that write
// use it alike, so they can never disagree about which servers (or tools) are about to be created.

const MCP_CHOICE_ACTIONS: readonly string[] = ['reuse', 'create', 'skip'];
const SKILL_CHOICE_ACTIONS: readonly string[] = ['map', 'create', 'skip'];
const RESOURCE_CHOICE_ACTIONS: readonly string[] = ['reuse', 'create', 'skip'];

/** The choice stored under `ref` in the caller's own entries: a reference such as `constructor` finds nothing. */
function ownChoice<T>(choices: Record<string, T> | undefined, ref: string): T | undefined {
    return choices && Object.hasOwn(choices, ref) ? choices[ref] : undefined;
}

/** Does this choice make the import create a record? Only an explicit "create" does (unknown actions are refused at the entry). */
function choiceCreates<C extends { action: string }>(choice: C): choice is Extract<C, { action: 'create' }> {
    return choice.action === 'create';
}

/** What a Claude document does with a server it names when the caller says nothing: create it. */
const mcpChoiceFor = (input: ApplyAgentDocumentImportInput, ref: string): McpImportChoice =>
    ownChoice(input.mcp, ref) ?? { action: 'create' };

/** Refuses (400) a choice map that is not an object of choices, or a choice whose action is not one this kind knows. */
function assertValidChoices(kind: string, choices: unknown, allowed: readonly string[]): void {
    if (choices === undefined || choices === null) return;
    if (typeof choices !== 'object' || Array.isArray(choices)) {
        throw new AgentImportError(`The ${kind} choices must be an object keyed by reference.`);
    }
    for (const [ref, choice] of Object.entries(choices)) {
        if (choice === undefined || choice === null) continue; // not chosen: the default applies
        // Text, numbers and lists carry no `action`, so they fail the same test as an unknown action.
        const action = (choice as { action?: unknown }).action;
        if (typeof action !== 'string' || !allowed.includes(action)) {
            throw new AgentImportError(`The ${kind} choice for "${ref}" is not valid: its action must be one of ${allowed.join(', ')}.`, 400, { choice: ref });
        }
    }
}

export interface AgentImportApplyResult {
    agent: IAgent;
    action: 'created' | 'updated';
    created: {
        mcpServers: Array<{ key: string; name: string }>;
        skills: Array<{ key: string; title: string }>;
        prompts?: Array<{ key: string; name: string }>;
        tools?: Array<{ key: string; name: string }>;
        flows?: Array<{ key: string; name: string }>;
    };
    warnings: Array<{ code: string; message: string }>;
}

/** Library records an import created, so a failure can remove them again. */
interface CreatedRecords {
    mcpServers: Array<{ key: string; name: string; id: string }>;
    skills: Array<{ key: string; title: string; id: string }>;
    prompts: Array<{ key: string; name: string; id: string }>;
    tools: Array<{ key: string; name: string; id: string }>;
    flows: Array<{ key: string; name: string; id: string }>;
}

const withoutIds = <T extends { id: string }>(list: T[]) => list.map(({ id: _id, ...rest }) => { void _id; return rest; });

type RollbackKind = 'MCP server' | 'tool' | 'prompt' | 'skill' | 'skills' | 'flows';
/** Logs a rollback delete that failed; `key` is absent when the skills DB switch itself failed. */
type RollbackReporter = (kind: RollbackKind, key: string | undefined, error: string) => void;

const reportManifestRollbackFailure: RollbackReporter = (kind, key, error) =>
    logger.warn(`Import rollback could not delete ${key === undefined ? kind : `${kind} ${key}`}`, { error });

// The Claude path keeps its own log events, and stays silent when the skills DB switch fails.
const reportClaudeRollbackFailure: RollbackReporter = (kind, key, error) => {
    if (kind === 'skills') return;
    logger.warn(kind === 'MCP server' ? 'Import rollback could not delete an MCP server' : 'Import rollback could not delete a skill', { key, error });
};

/**
 * Runs the writing part of an import; if it throws, deletes whatever
 * `created` has collected so far and rethrows (manifest errors as a 400).
 * Best effort, one by one: a failure here must never mask the error that
 * triggered the rollback.
 */
async function withImportRollback<T>(
    ctx: ImportContext,
    created: CreatedRecords,
    report: RollbackReporter,
    run: () => Promise<T>,
): Promise<T> {
    try {
        return await run();
    } catch (error) {
        const attempt = async (kind: RollbackKind, key: string | undefined, fn: () => Promise<unknown>) => {
            try {
                await fn();
            } catch (rollbackError) {
                report(kind, key, (rollbackError as Error).message);
            }
        };
        for (const server of created.mcpServers) await attempt('MCP server', server.key, () => deleteMcpServer(ctx.tenantDbName, server.id));
        for (const tool of created.tools) await attempt('tool', tool.key, () => deleteTool(ctx.tenantDbName, tool.id));
        for (const prompt of created.prompts) await attempt('prompt', prompt.key, () => deletePrompt(ctx.tenantDbName, ctx.projectId, prompt.id));
        if (created.flows.length > 0) {
            const scope = { tenantDbName: ctx.tenantDbName, tenantId: ctx.tenantId, projectId: ctx.projectId };
            await attempt('flows', created.flows.map((f) => f.key).join(', '), async () => getFlowsHost()?.deleteImportedFlows?.(scope, created.flows.map((f) => f.id)));
        }
        if (created.skills.length > 0) {
            await attempt('skills', undefined, async () => {
                await runWithTenantScope(ctx.tenantDbName, async (db) => {
                    for (const skill of created.skills) await attempt('skill', skill.key, () => db.deleteSkill(skill.id));
                });
            });
        }
        if (error instanceof AgentManifestError) throw new AgentImportError(error.message, 400, { issues: error.issues });
        throw error;
    }
}

export async function applyAgentDocumentImport(
    ctx: ImportWriteContext,
    input: ApplyAgentDocumentImportInput,
): Promise<AgentImportApplyResult> {
    const doc = parseAgentDocument(input.content);
    const format = detectFormat(doc, input.format);
    if (!format.id) {
        throw new AgentImportError('Could not tell which format this document is — choose one and import again.', 422, {
            candidates: format.candidates,
        });
    }

    if (format.id === 'cognipeer') return applyManifestDocument(ctx, doc.data as unknown as AgentManifest, input);
    if (format.id === 'copilot-studio') return applyCopilotStudio(ctx, doc, input);

    const plan = planClaudeManagedAgent(doc);
    assertValidChoices('MCP server', input.mcp, MCP_CHOICE_ACTIONS);
    assertValidChoices('skill', input.skills, SKILL_CHOICE_ACTIONS);
    const modelKey = input.modelKey;
    if (!modelKey) throw new AgentImportError('Choose a model for the agent.');

    const key = input.key?.trim() || slugify(plan.name);
    const target = await importTarget(ctx.tenantDbName, ctx.projectId, key);
    if (target.taken && !input.overwrite) {
        throw new AgentImportError(`An agent with key "${key}" already exists in this project. Choose another key.`, 409);
    }
    if (!target.agent && input.overwrite) {
        throw new AgentImportError(`Agent "${key}" does not exist, so there is nothing to update.`, 404);
    }

    // Before anything is created: a server this document would create (the default for each one it names) takes write
    // access to MCP, as it does in the MCP routes and for a manifest's embedded servers. Reuse and skip ask nothing.
    await assertMayCreateEmbeddedMcpServers(
        ctx,
        memoizedCapabilities(ctx.mcpCapabilities),
        plan.mcpServers
            .filter((server) => choiceCreates(mcpChoiceFor(input, server.ref)))
            .map((server) => ({ name: server.ref, sourceType: 'remote' as const })),
    );

    const created: CreatedRecords = { mcpServers: [], skills: [], prompts: [], tools: [], flows: [] };
    return withImportRollback(ctx, created, reportClaudeRollbackFailure, async () => {
        const toolBindings: IAgentToolBinding[] = [];
        const existingServers = await listMcpServers(ctx.tenantDbName, { projectId: ctx.projectId });

        for (const server of plan.mcpServers) {
            const choice = mcpChoiceFor(input, server.ref);
            let resolved: IMcpServer | undefined;
            if (!choiceCreates(choice)) {
                // Skipped (or an action nobody recognises, which the entry refuses): nothing is created.
                if (choice.action !== 'reuse') continue;
                resolved = existingServers.find((s) => s.key === choice.key);
                if (!resolved) throw new AgentImportError(`MCP server "${choice.key}" (for "${server.ref}") was not found.`);
            } else {
                try {
                    resolved = await createMcpServer(ctx.tenantDbName, ctx.tenantId, ctx.userId, ctx.projectId, {
                        name: choice.name?.trim() || server.ref,
                        description: `Imported with Claude agent "${plan.name}"`,
                        sourceType: 'remote',
                        remoteConfig: { url: server.url, transport: choice.transport ?? 'streamable-http' },
                        upstreamAuth: {
                            type: choice.auth?.type ?? 'none',
                            ...(choice.auth?.token ? { token: choice.auth.token } : {}),
                            ...(choice.auth?.headerName ? { headerName: choice.auth.headerName } : {}),
                            ...(choice.auth?.headerValue ? { headerValue: choice.auth.headerValue } : {}),
                        },
                    }, undefined, { canUseWorkloadGrant: workloadGrantQuestion(ctx, 'mcp') });
                } catch (error) {
                    // A refusal of the caller's rights is answered as one (403), not as a server that failed.
                    if (isMcpStoredSecretsMoveForbiddenError(error)) throw error;
                    throw new AgentImportError(
                        `MCP server "${server.ref}" (${server.url}) could not be connected: ${(error as Error).message}`,
                        422,
                        { mcpServer: server.ref },
                    );
                }
                created.mcpServers.push({ key: resolved.key, name: resolved.name, id: String(resolved._id) });
            }
            if (!server.referenced) continue;
            const toolNames = applyToolFilter((resolved.tools ?? []).map((t) => t.name), server.toolFilter);
            if (toolNames.length > 0) toolBindings.push({ source: 'mcp', sourceKey: resolved.key, toolNames });
        }

        const skillKeys: string[] = [];
        for (const skill of plan.skills) {
            const choice: SkillImportChoice = ownChoice(input.skills, skill.ref) ?? { action: 'skip' };
            if (!choiceCreates(choice)) {
                if (choice.action === 'map') skillKeys.push(choice.key);
                continue;
            }
            if (!choice.title?.trim() || !choice.header?.trim()) {
                throw new AgentImportError(`Skill "${skill.skillId}" needs a title and a one-line description.`);
            }
            const record = await createSkill(ctx.tenantDbName, ctx.tenantId, ctx.projectId, ctx.userId, {
                title: choice.title.trim(),
                header: choice.header.trim(),
                body: choice.body ?? '',
            });
            created.skills.push({ key: record.key, title: record.title, id: String(record._id) });
            skillKeys.push(record.key);
        }

        const sandboxAvailability = plan.builtins.sandbox.length > 0 ? await resolveSandboxAvailability(ctx.tenantId) : null;
        const warnings = [...plan.unsupported];
        if (plan.builtins.webSearch) toolBindings.push({ source: 'system', sourceKey: 'web_search', toolNames: ['web_search'] });
        if (plan.builtins.webFetch) {
            // Browser Use needs a browser chosen on the agent (`config.browserId`) and an import has no field to pick one,
            // so the binding would make the whole config invalid. Skip it and say so; the user adds it on the agent.
            warnings.push({
                code: 'web_fetch_skipped',
                message: 'web_fetch maps to Browser Use, which needs a browser picked on the agent — it was imported without it. Add the Browser Use tool on the agent after choosing a browser.',
            });
        }

        const config: IAgentConfig = {
            modelKey,
            ...(plan.systemPrompt ? { systemPrompt: plan.systemPrompt } : {}),
            ...(toolBindings.length > 0 ? { toolBindings } : {}),
            ...(skillKeys.length > 0 ? { skills: [...new Set(skillKeys)] } : {}),
            ...(sandboxAvailability?.available
                ? { sandbox: { enabled: true, mode: 'ephemeral' as const } }
                : {}),
        };
        if (plan.builtins.sandbox.length > 0 && !sandboxAvailability?.available) {
            warnings.push({ code: 'sandbox_unavailable', message: 'Imported without the Sandbox — it needs the Enterprise sandbox module.' });
        }

        const saved = await saveImportedAgent(ctx, input, {
            key,
            name: input.name?.trim() || plan.name,
            description: plan.description,
            config,
            imported: {
                format: 'claude-managed-agent',
                ...(plan.source ?? {}),
                ...(plan.model ? { requestedModel: plan.model } : {}),
                ...(plan.metadata ? { metadata: plan.metadata } : {}),
            },
        });
        return {
            ...saved,
            created: { mcpServers: withoutIds(created.mcpServers), skills: withoutIds(created.skills) },
            warnings: [...warnings, ...saved.warnings],
        };
    });
}

/**
 * The last step of a Claude or Copilot Studio import: checks the planned config, writes it through the manifest path
 * (create, or update when overwriting) and records where the agent came from on `metadata.imported`, for whoever
 * opens it next. Returns the config warnings.
 */
async function saveImportedAgent(
    ctx: ImportWriteContext,
    input: ApplyAgentDocumentImportInput,
    agent: { key: string; name: string; description?: string; config: IAgentConfig; imported: Record<string, unknown> },
): Promise<Pick<AgentImportApplyResult, 'agent' | 'action' | 'warnings'>> {
    const validation = await validateAgentConfig({
        tenantDbName: ctx.tenantDbName,
        tenantId: ctx.tenantId,
        projectId: ctx.projectId,
        config: agent.config,
        agentKey: agent.key,
    });
    if (validation.errors.length > 0) {
        throw new AgentImportError('The imported configuration is not valid', 400, { issues: validation.errors });
    }

    const manifest: AgentManifest = {
        apiVersion: AGENT_MANIFEST_API_VERSION,
        kind: 'Agent',
        metadata: {
            key: agent.key,
            name: agent.name,
            ...(agent.description ? { description: agent.description } : {}),
            exportedAt: new Date().toISOString(),
        },
        spec: agent.config,
        dependencies: [],
    } as AgentManifest;
    const result = await applyAgentManifest(ctx.tenantDbName, ctx.tenantId, ctx.projectId, ctx.userId, manifest, {
        mode: input.overwrite ? 'update' : 'create',
        canNameBucket: ctx.canNameBucket,
        canReferenceConfig: ctx.canReferenceConfig,
        canUseProviderCredentials: ctx.canUseProviderCredentials,
        canUseWorkloadGrant: workloadGrantQuestion(ctx, 'agents'),
        // Copilot Studio: the flows were made by this import, in this project, and checked above.
        flowTools: agent.config.toolBindings?.some((b) => b.source === 'flow'),
    });

    return runWithTenantScope(ctx.tenantDbName, async (db) => {
        await db.updateAgent(String(result.agent._id), {
            metadata: {
                ...(result.agent.metadata ?? {}),
                imported: { ...agent.imported, at: new Date().toISOString() },
            },
        }).catch(() => undefined);
        return {
            agent: result.agent,
            action: result.action,
            warnings: validation.warnings.map((w) => ({ code: 'config_warning', message: `${w.field}: ${w.message}` })),
        };
    });
}

// ── Microsoft Copilot Studio ────────────────────────────────────────────

/**
 * Hands the plan's custom topics to Flows (flows, published when every step converted; or a dry run for the preview). When Flows cannot take them
 * (community edition, no licence, no write access to Flows) the topics are left out with a warning and the agent is
 * imported without them. Preview and import ask the caller's Flows access the same way, so the preview shows what
 * the import does.
 */
async function importCopilotTopics(
    ctx: ImportContext,
    plan: CopilotStudioPlan,
    agent: { key: string; name: string },
    opts: { dryRun: boolean },
): Promise<{ result?: TopicFlowImportResult; skipped?: string; mayPublish?: boolean }> {
    if (plan.topics.length === 0) return {};
    const host = getFlowsHost();
    if (!host?.importTopicFlows) return { skipped: 'Flows is not part of this installation' };
    if (!ctx.canWriteFlows || !(await ctx.canWriteFlows())) return { skipped: 'topics become flows, which needs write access to Flows in this project' };
    const mayPublish = Boolean(ctx.canPublishFlows && (await ctx.canPublishFlows()));
    try {
        return {
            mayPublish,
            result: await host.importTopicFlows({
                tenantDbName: ctx.tenantDbName,
                tenantId: ctx.tenantId,
                projectId: ctx.projectId,
                userId: ctx.userId,
                agentKey: agent.key,
                agentName: agent.name,
                topics: plan.topics,
                dryRun: opts.dryRun,
                mayPublish,
            }),
        };
    } catch (error) {
        if (error instanceof FlowsUnavailableError) return { skipped: error.message };
        throw error;
    }
}

function copilotTopicWarnings(plan: CopilotStudioPlan, topics: Awaited<ReturnType<typeof importCopilotTopics>>) {
    const warnings = [...plan.unsupported];
    if (topics.skipped) {
        warnings.push({ code: 'topics_skipped', message: `${plan.topics.length} topic(s) were not imported: ${topics.skipped}.` });
    }
    const fresh = topics.result?.flows.filter((f) => f.status !== 'existing') ?? [];
    if (fresh.length > 0) {
        const steps = fresh.reduce((n, f) => n + f.unsupported.length, 0);
        const drafts = fresh.filter((f) => !f.published).length;
        warnings.push({
            code: 'topics_as_flows',
            message: `${fresh.length} topic(s) become flows bound to the agent as tools (tag copilot-studio-import). `
                + (drafts < fresh.length ? `Published now, every step converted: ${fresh.length - drafts}. ` : '')
                + (drafts
                    ? `Left as drafts: ${drafts}${steps ? ` (${steps} step(s) have no Cognipeer equivalent yet and are marked in the flows to rebuild)` : ''}`
                        + (topics.mayPublish ? '' : ', since publishing a flow needs admin access to Flows in this project')
                        + '; '
                        + 'the agent cannot use a draft until it is published under Flows.'
                    : ''),
        });
    }
    if (plan.conversationStarters.length > 0) {
        warnings.push({ code: 'conversation_starters', message: `Conversation starters are not imported: ${plan.conversationStarters.map((s) => `"${s}"`).join(', ')}.` });
    }
    return warnings;
}

/**
 * The Copilot Studio settings that have a Cognipeer equivalent, as config for this project: what is switched on, and
 * a warning for each one this project cannot take (no Sandbox, no Web Search provider, no single usable bucket).
 * Copilot Studio cites its sources and runs topics without asking, so citations are on and each topic tool runs
 * without approval unless the topic asked for confirmation.
 */
async function copilotCapabilitySetup(
    ctx: ImportContext,
    plan: CopilotStudioPlan,
    flows: TopicFlowImportResult['flows'],
    canNameBucket?: CanNameBucket,
): Promise<{ config: Partial<IAgentConfig>; enables: string[]; warnings: Array<{ code: string; message: string }> }> {
    const caps = plan.capabilities;
    const [sandbox, webSearch, buckets] = await Promise.all([
        caps.codeInterpreter ? resolveSandboxAvailability(ctx.tenantId) : Promise.resolve(null),
        caps.webSearch ? hasActiveWebSearch(ctx.tenantDbName, ctx.tenantId, ctx.projectId).catch(() => false) : Promise.resolve(false),
        caps.fileUploads ? listAttachmentBuckets(ctx.tenantDbName, ctx.tenantId, ctx.projectId) : Promise.resolve([]),
    ]);
    const config: Partial<IAgentConfig> = { citations: true };
    const enables: string[] = [];
    const warnings: Array<{ code: string; message: string }> = [];

    if (caps.codeInterpreter) {
        if (sandbox?.available) {
            // An agent's sandbox needs a template; same pick as agent templates: `multi-base`, else the first one.
            const templates = await sandbox.runner.listTemplates(ctx.tenantDbName, ctx.tenantId).catch(() => []);
            const templateKey = templates.find((template) => template.key === 'multi-base')?.key ?? templates[0]?.key;
            if (templateKey) {
                config.sandbox = { enabled: true, mode: 'ephemeral', templateKey };
                enables.push(`Sandbox (code interpreter, template ${templateKey})`);
            } else {
                warnings.push({ code: 'sandbox_template_missing', message: 'Code interpreter was on in Copilot Studio. It maps to the Sandbox, but this tenant has no sandbox template yet: add one under Sandbox, then switch the sandbox on for the agent.' });
            }
        } else {
            warnings.push({ code: 'sandbox_unavailable', message: 'Code interpreter was on in Copilot Studio. It maps to the Sandbox (Enterprise), which this installation does not have, so the agent is imported without it.' });
        }
    }
    if (caps.webSearch) {
        config.toolBindings = [{ source: 'system', sourceKey: 'web_search', toolNames: ['web_search'] }];
        enables.push('Web Search');
        if (!webSearch) {
            warnings.push({ code: 'websearch_unavailable', message: 'Web browsing was on in Copilot Studio, so the Web Search tool is bound, but this project has no active Web Search instance yet. Add one before running the agent.' });
        }
    }
    if (caps.fileUploads) {
        const usable = buckets.filter((b) => b.usable);
        // Where users' files are kept is a decision: taken only when the project leaves one choice.
        const bucket = usable.length === 1 ? usable[0] : undefined;
        if (bucket && (!canNameBucket || (await canNameBucket(bucket.key)).allowed)) {
            config.attachments = { enabled: true, bucketKey: bucket.key };
            enables.push(`Files (bucket ${bucket.name})`);
        } else {
            warnings.push({
                code: 'copilot_files',
                message: 'File uploads were on in Copilot Studio. ' + (usable.length > 1
                    ? 'This project has several file buckets: pick the one to keep the files in under the agent\'s Files settings and switch Files on there.'
                    : usable.length === 0
                        ? 'This project has no usable file bucket: add one under Files, then switch Files on for the agent.'
                        : 'You may not choose the project\'s bucket for an agent: ask someone who can to switch Files on for it.'),
            });
        }
    }
    if (caps.deepReasoning) {
        config.reasoningEffort = 'high';
        enables.push('Reasoning effort high (deep reasoning)');
    }
    if (plan.childAgents.length > 0) {
        config.subagents = copilotSubagents(plan.childAgents);
        enables.push(`${plan.childAgents.length} sub-agent(s) from child agents`);
    }

    const confirm = new Set(plan.topics.filter((t) => t.confirm).map((t) => t.ref));
    const approvals = Object.fromEntries(flows.map((f) => [f.toolName, confirm.has(f.ref) ? 'always' as const : 'never' as const]));
    if (plan.asksUser || flows.length > 0) {
        config.humanInTheLoop = {
            ...(plan.asksUser ? { askUser: { enabled: true } } : {}),
            ...(flows.length > 0 ? { toolApproval: { tools: approvals } } : {}),
        };
        if (plan.asksUser) enables.push('Questions to the user');
    }
    return { config, enables, warnings };
}

/** Child agents → inline sub-agents (names in the shape the Studio form gives them). */
function copilotSubagents(children: CopilotStudioPlan['childAgents']): NonNullable<IAgentConfig['subagents']> {
    const used = new Set<string>();
    return children.map((child) => {
        // NFKD does not decompose the Turkish dotless/dotted i.
        const base = child.name.replace(/[ıİ]/g, 'i').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 44) || 'child_agent';
        let name = base;
        for (let n = 2; used.has(name); n += 1) name = `${base}_${n}`;
        used.add(name);
        return {
            kind: 'inline' as const,
            name,
            title: child.name,
            header: child.description ?? `Copilot Studio child agent "${child.name}".`,
            ...(child.instructions ? { systemPrompt: child.instructions } : {}),
        };
    });
}

async function previewCopilotStudio(
    ctx: ImportContext,
    doc: ParsedAgentDocument,
    base: AgentImportPreview,
    models: Array<{ key: string; name: string; modelId: string }>,
): Promise<AgentImportPreview> {
    const plan = planCopilotStudio(doc);
    const key = slugify(plan.name);
    const topics = await importCopilotTopics(ctx, plan, { key, name: plan.name }, { dryRun: true });
    const setup = await copilotCapabilitySetup(ctx, plan, topics.result?.flows ?? [], ctx.canNameBucket);
    const warnings = [...copilotTopicWarnings(plan, topics), ...setup.warnings];
    const modelSuggestion = suggestModel(plan.model, models);
    if (plan.model && !modelSuggestion) {
        warnings.push({ code: 'model_unmatched', message: `No model in this project matches "${plan.model}". Pick one before importing.` });
    }
    return {
        ...base,
        agent: {
            name: plan.name,
            key,
            ...(plan.description ? { description: plan.description } : {}),
            exists: Boolean((await importTarget(ctx.tenantDbName, ctx.projectId, key)).agent),
        },
        model: { requested: plan.model, suggestedKey: modelSuggestion, options: models },
        topics: [
            ...(topics.result
                ? topics.result.flows.map((f) => ({
                    name: f.name,
                    status: f.status === 'existing' ? 'existing' as const : 'flow' as const,
                    flowKey: f.key,
                    toolName: f.toolName,
                    unsupported: f.unsupported.length,
                    ...(f.status !== 'existing' ? { published: Boolean(f.published) } : {}),
                }))
                : plan.topics.map((t) => ({ name: t.name, status: 'skipped' as const, reason: topics.skipped }))),
            ...plan.skippedTopics.map((t) => ({ name: t.name, status: 'skipped' as const, reason: t.reason })),
        ],
        enables: setup.enables,
        warnings,
    };
}

async function applyCopilotStudio(ctx: ImportWriteContext, doc: ParsedAgentDocument, input: ApplyAgentDocumentImportInput): Promise<AgentImportApplyResult> {
    const plan = planCopilotStudio(doc);
    const modelKey = input.modelKey;
    if (!modelKey) throw new AgentImportError('Choose a model for the agent.');
    const key = input.key?.trim() || slugify(plan.name);
    const name = input.name?.trim() || plan.name;
    const target = await importTarget(ctx.tenantDbName, ctx.projectId, key);
    if (target.taken && !input.overwrite) {
        throw new AgentImportError(`An agent with key "${key}" already exists in this project. Choose another key.`, 409);
    }
    if (!target.agent && input.overwrite) {
        throw new AgentImportError(`Agent "${key}" does not exist, so there is nothing to update.`, 404);
    }

    const created: CreatedRecords = { mcpServers: [], skills: [], prompts: [], tools: [], flows: [] };
    return withImportRollback(ctx, created, reportManifestRollbackFailure, async () => {
        const topics = await importCopilotTopics(ctx, plan, { key, name }, { dryRun: false });
        const flows = topics.result?.flows ?? [];
        for (const flow of flows) {
            if (flow.status === 'created' && flow.id) created.flows.push({ key: flow.key, name: flow.name, id: flow.id });
        }
        const toolOf = new Map(flows.map((f) => [f.ref, f.toolName]));
        // "Route to the {…'<topic>'.DisplayName} topic" → the flow tool's name, or the topic's own name when it has none.
        const systemPrompt = plan.systemPrompt
            ? replaceTopicReferences(plan.systemPrompt, (ref) => toolOf.get(ref) ?? ref.split('.').pop())
            : undefined;
        const setup = await copilotCapabilitySetup(ctx, plan, flows, ctx.canNameBucket);
        const toolBindings = [
            ...(setup.config.toolBindings ?? []),
            ...flows.map((f) => ({ source: 'flow' as const, sourceKey: f.key, toolNames: [f.toolName] })),
        ];
        const config: IAgentConfig = {
            ...setup.config,
            modelKey,
            ...(systemPrompt ? { systemPrompt } : {}),
            ...(toolBindings.length > 0 ? { toolBindings } : {}),
        };
        const saved = await saveImportedAgent(ctx, input, {
            key,
            name,
            description: plan.description,
            config,
            imported: {
                format: 'copilot-studio',
                ...(plan.source ?? {}),
                ...(plan.model ? { requestedModel: plan.model } : {}),
                ...(plan.conversationStarters.length ? { conversationStarters: plan.conversationStarters } : {}),
            },
        });
        return {
            ...saved,
            created: { mcpServers: [], skills: [], flows: withoutIds(created.flows) },
            warnings: [...copilotTopicWarnings(plan, topics), ...setup.warnings, ...saved.warnings],
        };
    });
}

// ── Cognipeer manifest (with optional embedded definitions) ─────────────

function mergeAuth<T extends ManifestMcpAuthShape['type']>(
    shape: { type: T; headerName?: string; username?: string; workloadGrant?: ManifestMcpAuthShape['workloadGrant'] },
    secret: Extract<ResourceImportChoice, { action: 'create' }>['auth'],
) {
    return {
        type: shape.type,
        ...(shape.type === 'workload_grant' && shape.workloadGrant ? { workloadGrant: shape.workloadGrant } : {}),
        ...(shape.type === 'token' && secret?.token ? { token: secret.token } : {}),
        ...(shape.type === 'header' ? { headerName: secret?.headerName || shape.headerName, ...(secret?.headerValue ? { headerValue: secret.headerValue } : {}) } : {}),
        ...(shape.type === 'basic' ? { username: secret?.username || shape.username, ...(secret?.password ? { password: secret.password } : {}) } : {}),
    };
}

function authIsComplete(auth: ReturnType<typeof mergeAuth>): boolean {
    if (auth.type === 'token') return Boolean(auth.token);
    if (auth.type === 'header') return Boolean(auth.headerName && auth.headerValue);
    if (auth.type === 'basic') return Boolean(auth.username && auth.password);
    return true;
}

/**
 * A malformed embedded definition is a bad request, not a server error: `validateAgentManifest` does not read
 * `resources`, and the checks below it read the launch arguments of an embedded stdio server as a list.
 */
function assertEmbeddedResourcesWellFormed(resources: ManifestResources | undefined): void {
    for (const server of resources?.mcpServers ?? []) {
        const args: unknown = server?.stdioConfig?.args;
        if (args === undefined || args === null) continue;
        if (!Array.isArray(args) || args.some((entry) => typeof entry !== 'string')) {
            throw new AgentImportError(
                `MCP server "${server.key}" is not valid: its launch arguments must be a list of text values.`,
                400,
                { resource: resourceRef('mcpServers', server.key) },
            );
        }
    }
}

async function applyManifestDocument(
    ctx: ImportWriteContext,
    manifest: AgentManifest,
    input: ApplyAgentDocumentImportInput,
): Promise<AgentImportApplyResult> {
    const issues = validateAgentManifest(manifest);
    if (issues.length > 0) throw new AgentImportError('Manifest failed validation', 400, { issues });
    assertEmbeddedResourcesWellFormed(manifest.resources);
    assertValidChoices('resource', input.resources, RESOURCE_CHOICE_ACTIONS);
    const key = input.key?.trim() || manifest.metadata.key;
    // Refuse before creating anything: a key clash must not leave library records behind. Overwriting replaces an agent
    // the dashboard sees; a person's own agent is none (`findImportTarget`), and its key is taken.
    const target = await importTarget(ctx.tenantDbName, ctx.projectId, key);
    if (target.taken && !(input.overwrite && target.agent)) {
        throw new AgentImportError(`An agent with key "${key}" already exists in this project. Choose another key.`, 409);
    }
    // Also before anything is created: a bucket the caller may not name must not leave library records behind.
    if (manifest.spec?.attachments?.bucketKey) {
        await assertMayNameBucket(manifest.spec, input.overwrite ? target.agent?.config : undefined, ctx.canNameBucket);
    }

    const resources = manifest.resources ?? {};
    const rows = await embeddedResourceRows(ctx, resources);
    /** What to do with an embedded definition — by default reuse what the project has, create otherwise. A reuse comes back with the key it resolves to. */
    const choiceFor = (type: ManifestResourceType, resourceKey: string) => {
        const existing = rows.find((r) => r.type === type && r.key === resourceKey)?.existing?.key;
        const choice: ResourceImportChoice = ownChoice(input.resources, resourceRef(type, resourceKey)) ?? (existing ? { action: 'reuse' } : { action: 'create' });
        if (choice.action !== 'reuse') return choice;
        const target = choice.key || existing;
        if (!target) throw new AgentImportError(`Nothing to reuse for ${type} "${resourceKey}" — create it or skip it.`);
        return { action: 'reuse' as const, key: target };
    };

    const remap: Partial<Record<ManifestResourceType, Record<string, string>>> = {};
    const setKey = (type: ManifestResourceType, from: string, to: string) => { (remap[type] ??= {})[from] = to; };
    const created: CreatedRecords = { mcpServers: [], skills: [], prompts: [], tools: [], flows: [] };
    const warnings: Array<{ code: string; message: string }> = [];

    // Also before anything is created: a server the caller may not create (write access to MCP, MCP admin for a stdio
    // subprocess, Sandbox write for a sandbox) must not leave library records behind. Each question is asked once.
    const mcpCapabilities = memoizedCapabilities(ctx.mcpCapabilities);
    const serversToCreate = (resources.mcpServers ?? []).filter((server) => choiceCreates(choiceFor('mcpServers', server.key)));
    await assertMayCreateEmbeddedMcpServers(ctx, mcpCapabilities, serversToCreate);
    // And a masked address or argument list is no value to create a server or tool with: reuse or skip it.
    assertNoMaskedLocators(serversToCreate, (resources.tools ?? []).filter((tool) => choiceCreates(choiceFor('tools', tool.key))));

    return withImportRollback(ctx, created, reportManifestRollbackFailure, async () => {
        for (const skill of resources.skills ?? []) {
            const choice = choiceFor('skills', skill.key);
            if (!choiceCreates(choice)) {
                if (choice.action === 'reuse') setKey('skills', skill.key, choice.key);
                continue;
            }
            const record = await createSkill(ctx.tenantDbName, ctx.tenantId, ctx.projectId, ctx.userId, {
                key: skill.key, title: skill.title, header: skill.header, body: skill.body ?? '',
                ...(skill.minModelTier ? { minModelTier: skill.minModelTier } : {}),
            });
            created.skills.push({ key: record.key, title: record.title, id: String(record._id) });
            setKey('skills', skill.key, record.key);
        }

        for (const prompt of resources.prompts ?? []) {
            const choice = choiceFor('prompts', prompt.key);
            if (!choiceCreates(choice)) {
                if (choice.action === 'reuse') setKey('prompts', prompt.key, choice.key);
                continue;
            }
            const record = await createPrompt(ctx.tenantDbName, ctx.tenantId, ctx.projectId, ctx.userId, {
                key: prompt.key, name: prompt.name, template: prompt.template,
                ...(prompt.description ? { description: prompt.description } : {}),
                ...(prompt.metadata ? { metadata: prompt.metadata } : {}),
                versionComment: `Imported with agent "${manifest.metadata.name}"`,
            });
            created.prompts.push({ key: record.key, name: record.name, id: record.id });
            setKey('prompts', prompt.key, record.key);
        }

        for (const tool of resources.tools ?? []) {
            const choice = choiceFor('tools', tool.key);
            if (!choiceCreates(choice)) {
                if (choice.action === 'reuse') setKey('tools', tool.key, choice.key);
                continue;
            }
            const auth = mergeAuth(tool.auth, choice.auth);
            if (!authIsComplete(auth)) {
                warnings.push({ code: 'credentials_missing', message: `Tool "${tool.name}" was created without its ${auth.type} credential — add it under Tools before running the agent.` });
            }
            let record;
            try {
                record = await createTool(ctx.tenantDbName, ctx.tenantId, ctx.userId, ctx.projectId, {
                    key: tool.key, name: tool.name, type: tool.type,
                    ...(tool.description ? { description: tool.description } : {}),
                    ...(tool.openApiSpec ? { openApiSpec: tool.openApiSpec } : {}),
                    ...(tool.upstreamBaseUrl ? { upstreamBaseUrl: tool.upstreamBaseUrl } : {}),
                    ...(tool.mcpEndpoint ? { mcpEndpoint: tool.mcpEndpoint, mcpTransport: tool.mcpTransport ?? 'streamable-http' } : {}),
                    upstreamAuth: auth,
                });
            } catch (error) {
                throw new AgentImportError(`Tool "${tool.name}" could not be created: ${(error as Error).message}`, 422, { resource: resourceRef('tools', tool.key) });
            }
            created.tools.push({ key: record.key, name: record.name, id: String(record._id) });
            setKey('tools', tool.key, record.key);
        }

        for (const server of resources.mcpServers ?? []) {
            const choice = choiceFor('mcpServers', server.key);
            if (!choiceCreates(choice)) {
                if (choice.action === 'reuse') setKey('mcpServers', server.key, choice.key);
                continue;
            }
            const auth = mergeAuth(server.auth, choice.auth);
            if (!authIsComplete(auth) && server.sourceType !== 'remote') {
                warnings.push({ code: 'credentials_missing', message: `MCP server "${server.name}" was created without its ${auth.type} credential — add it under MCP before running the agent.` });
            }
            const stdioConfig = server.stdioConfig
                ? {
                    runtime: server.stdioConfig.runtime,
                    packageName: server.stdioConfig.packageName,
                    ...(server.stdioConfig.args ? { args: server.stdioConfig.args } : {}),
                    ...(server.stdioConfig.envKeys?.length
                        ? { env: Object.fromEntries(server.stdioConfig.envKeys.map((name) => [name, choice.env?.[name] ?? ''])) }
                        : {}),
                    executionMode: server.stdioConfig.executionMode,
                    ...(server.stdioConfig.sandbox ? { sandbox: server.stdioConfig.sandbox } : {}),
                }
                : undefined;
            let record: IMcpServer;
            try {
                record = await createMcpServer(ctx.tenantDbName, ctx.tenantId, ctx.userId, ctx.projectId, {
                    name: server.name,
                    key: server.key,
                    ...(server.description ? { description: server.description } : {}),
                    sourceType: server.sourceType,
                    ...(server.openApiSpec ? { openApiSpec: server.openApiSpec } : {}),
                    ...(server.upstreamBaseUrl ? { upstreamBaseUrl: server.upstreamBaseUrl } : {}),
                    ...(server.remoteConfig ? { remoteConfig: server.remoteConfig } : {}),
                    ...(stdioConfig ? { stdioConfig } : {}),
                    upstreamAuth: auth,
                }, undefined, { capabilities: mcpCapabilities, canUseWorkloadGrant: workloadGrantQuestion(ctx, 'mcp') });
            } catch (error) {
                // A refusal of the caller's rights is answered as one (403), not as a server that failed.
                if (isMcpCapabilityForbiddenError(error) || isMcpStoredSecretsMoveForbiddenError(error)) throw error;
                throw new AgentImportError(
                    `MCP server "${server.name}" could not be created: ${(error as Error).message}`,
                    422,
                    { resource: resourceRef('mcpServers', server.key) },
                );
            }
            created.mcpServers.push({ key: record.key, name: record.name, id: String(record._id) });
            setKey('mcpServers', server.key, record.key);
        }

        const remapped = remapSpecResourceKeys(manifest.spec, remap);
        // The chosen main model replaces the manifest's; it must not also sit on the list of additional ones.
        const spec = input.modelKey
            ? {
                ...remapped,
                modelKey: input.modelKey,
                ...(remapped.additionalModels
                    ? { additionalModels: remapped.additionalModels.filter((entry) => entry.modelKey !== input.modelKey) }
                    : {}),
            }
            : remapped;
        const result = await applyAgentManifest(ctx.tenantDbName, ctx.tenantId, ctx.projectId, ctx.userId, { ...manifest, resources: undefined, spec }, {
            mode: input.overwrite ? 'upsert' : 'create',
            key,
            name: input.name,
            canNameBucket: ctx.canNameBucket,
            canReferenceConfig: ctx.canReferenceConfig,
            canUseProviderCredentials: ctx.canUseProviderCredentials,
            canUseWorkloadGrant: workloadGrantQuestion(ctx, 'agents'),
        });
        return {
            agent: result.agent,
            action: result.action,
            created: {
                mcpServers: withoutIds(created.mcpServers),
                skills: withoutIds(created.skills),
                prompts: withoutIds(created.prompts),
                tools: withoutIds(created.tools),
            },
            warnings: [
                ...warnings,
                ...result.missing.map((dep) => ({ code: 'missing_dependency', message: `${dep.type} "${dep.key}" does not exist in this project.` })),
                ...(result.warnings ?? []),
            ],
        };
    });
}
