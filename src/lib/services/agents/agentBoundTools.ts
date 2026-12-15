/**
 * The Tool Bridge of an agent run: tool bindings (unified tools, MCP servers, system tools)
 * turned into agent-sdk tools, and the cleanup of what they open.
 */

import { type AgentToolGuard, type AgentToolLogView, agentToolPolicyName, protectBuiltTool } from './agentToolGuard';
import { type AgentRuntimeContext, resolveRuntimeHeaders, runtimeHeaderPolicyFromMetadata, describeRuntimeAuth } from '@/lib/services/runtimeContext';
import { type ConsoleIdentityCaller, consoleIdentityCallerOf } from '@/lib/iam/consoleIdentity';
import type { ToolInterface as AgentSdkToolInterface } from '@cognipeer/agent-sdk';
import type { TraceToolDefinition } from '@/lib/services/tracingToolDefinitions';
import { resolveAgentBindingTool, resolveAgentBindingMcpServer } from './bindingResolution';
import { toolRequestSecretValues, logToolRequest, executeToolAction, addSecretValues } from '@/lib/services/tools';
import { isToolActionUsable } from '@/lib/services/tools/toolDefinitionTrust';
import { toolInputSchemaToZod } from './agentRuntimeConfig';
import { isToolOutput } from '@/lib/services/tools/toolOutput';
import { classifyTool } from './agentHumanInTheLoop';
import { effectiveActionAnnotations, mcpToolMarkings, serverHintsTrusted, toolHintsTrusted } from '@/lib/services/tools/actionAnnotations';
import { mayUseSharedResource } from './sharedResourceAccess';
import {
    getToolAnnotationOverrides,
    logMcpRequest,
    mcpRequestSecretValues,
    mcpServerGuardrailKey,
    resolveSourceType,
} from '@/lib/services/mcp/mcpService';
import { isMcpPiiProtected, openMcpPiiRoundTrip, piiLogOf } from '@/lib/services/mcp/mcpPii';
import type { IMcpServer, McpSourceType } from '@/lib/database';
import { exposedMcpToolNames, PLATFORM_TOOL_NAMES } from './boundToolNames';
import { mcpOutputTrust, recordingToolOutput, toolOutputTrust, type ToolOutputTrust } from './agentToolProvenance';
import { getToolDescriptionOverrides, getToolNameOverrides, sanitizeToolNameOverride } from '@/lib/services/mcp/toolOverrides';
import { CANVAS_TOOL_NAMES } from '@/enterprise/canvas';
import { COWORK_READ_TOOL_NAMES } from '@/enterprise/cowork';
import { boundToolNamesOf } from '@/lib/shared/agentToolBindings';
import { defaultAnnotationsForSource } from '@/lib/services/mcp/toolAnnotations';
import { labelMcpResourceLinks } from './mcpResourceCitations';
import { isMcpToolEnabled, executeMcpTool } from '@/lib/services/mcp';
import { noteRestrictedKnowledge, restrictedKnowledgeTagsOf } from '@/lib/services/rag/access';
import { resolveBrowser, createBrowserSession, buildBrowserAgentTools, closeBrowserSession } from '@/lib/services/browser';
import { buildWebSearchAgentTools } from '@/lib/services/webSearch';
import { webSearchMaxResultsOf, webSearchSafeSearchOf } from '@/lib/services/webSearch/agentLimits';
import { buildWebFetchAgentTools } from '@/lib/services/crawler';
import { getChannelToolsHost, isChannelToolName } from '@/enterprise/channel-tools';
import { toolStoresConversationFiles, type ToolConversationFiles } from '@/enterprise/tool-actions';
import { connectorResultWithImages, recordConversationFiles } from './connectorFileMedia';
import { getFlowsHost } from '@/enterprise/flows';
import { createLogger } from '@/lib/core/logger';
import { withCurrentKnowledgeFilters } from '@/lib/services/mcp/servedKnowledgeTools';
import { MEDIA_SOURCE_KEY } from './mediaCapabilities';
import { RESERVED_TOOL_NAMES } from './sessionFilesConfig';
import { mcpOAuthPauseRequestOf, pauseForMcpOAuth, personalAccountPauseRequestOf, type McpOAuthStateRef } from './agentMcpOAuth';

const logger = createLogger('agents');

/**
 * What the agent's guard logs for a tool of an MCP server with PII protection:
 * the arguments tokenized with the server's round trip (the same tokens the
 * upstream gets), and the result as the upstream returned it, which
 * `executeMcpTool` leaves on the call's arguments, in the form the model gets.
 */
function mcpPiiGuardLogView(server: IMcpServer, sourceType: McpSourceType, toolName: string) {
    return {
        open: async (args: Record<string, unknown>): Promise<AgentToolLogView> => {
            const roundTrip = await openMcpPiiRoundTrip(server, sourceType, toolName);
            // No round trip (the policy is turned off): the values go to the upstream as they are.
            if (!roundTrip) return { args, mask: async (text) => text };
            return { args: await roundTrip.protect(args), mask: (text) => roundTrip.protectText(text) };
        },
        result: (args: Record<string, unknown>) => {
            const logged = piiLogOf(args);
            if (!logged) return undefined;
            const value = logged.result;
            return isToolOutput(value) || typeof value === 'string' ? value : JSON.stringify(value);
        },
    };
}

/**
 * The names of the tools Console builds for a run besides the ones bound here (`agentChatRun.ts`: memory, conversation
 * history, knowledge, sandbox, session files, reminders, canvases and device folders). A bound tool with one of these
 * names is exposed under its source's key, so it can neither shadow nor be taken for the platform's own tool.
 */
const RESERVED_RUN_TOOL_NAMES: readonly string[] = [...PLATFORM_TOOL_NAMES, ...CANVAS_TOOL_NAMES, ...COWORK_READ_TOOL_NAMES];

/**
 * The request payload the Tools log keeps for an agent's call: the arguments as the model sent them, and which agent
 * and conversation made the call (`_agent`, as the MCP log has it). When the model's own arguments carry a key the log
 * uses for the platform's own blocks (`_agent`, `_runtimeAuth`), the two cannot be told apart, so the arguments are kept
 * apart under `arguments`.
 */
export function agentRequestPayload(
    args: Record<string, unknown>,
    caller: { agentId?: string; conversationId?: string },
): Record<string, unknown> {
    const agent = {
        ...(caller.agentId ? { agentId: caller.agentId } : {}),
        ...(caller.conversationId ? { conversationId: caller.conversationId } : {}),
    };
    const own = args ?? {};
    return Object.hasOwn(own, '_agent') || Object.hasOwn(own, '_runtimeAuth') ? { arguments: own, _agent: agent } : { ...own, _agent: agent };
}

/** The guard, with each tool it protects noted as used once it has answered (see `agentToolProvenance.ts`). */
function guardRecordingOutput(guard: AgentToolGuard, trust: ToolOutputTrust): AgentToolGuard {
    return {
        protect: (spec, execute) => guard.protect(
            spec,
            (args, ...rest) => recordingToolOutput(spec.requestedName, trust, () => execute(args, ...rest)),
        ),
    };
}

// ── Tool Bridge ─────────────────────────────────────────────────────

/**
 * Converts IAgentToolBinding entries into agent-sdk ToolInterface instances.
 * Supports two source types:
 *   - 'tool'  – unified tool system (OpenAPI / MCP sources)
 *   - 'mcp'   – legacy direct MCP server bindings (backward compat)
 *
 * Also returns trace `definitions` for the bound tools — the menu recorded on
 * each model-call event's `tool_definitions` section. `parameters` carries the
 * source JSON schema (action/MCP inputSchema), and the SDK binding is built
 * from that same schema (`toolInputSchemaToZod`), so the trace and the model
 * see one contract.
 *
 * ── WHERE `tool.pre` / `tool.post` FIRE ────────────────────────────────────
 * `guard` wraps every branch, the 'mcp' one included. An MCP tool has two
 * layers: the agent's guardrails (`guard`, outside) and the server's own
 * guardrail (`executeMcpToolLocal`, inside, via `resolveMcpGuardrailBinding`).
 * Both run, in order: `tool.pre` agent then server, `tool.post` server then
 * agent. The agent layer names the call as the MCP layer does,
 * `<serverKey>/<toolName>`, so one policy matches on either layer, and it skips
 * the guardrail the server itself evaluates (`mcpServerGuardrailKey`), so a
 * guardrail bound on both layers runs once per call. For a server with PII
 * protection the agent layer's evaluation log keeps the tokenized values, as
 * the server's does.
 *
 * EXPORTED FOR TESTS — see `createAgentToolGuard`.
 */
export async function buildBoundTools(
    tenantDbName: string,
    tenantId: string,
    projectId: string,
    bindings: { source: string; sourceKey: string; toolNames: string[]; config?: Record<string, unknown> }[] | undefined,
    createToolFn: typeof import('@cognipeer/agent-sdk').createTool,
    zod: typeof import('zod').z,
    guard: AgentToolGuard,
    runtimeContext?: AgentRuntimeContext,
    /** Who the run is for, as MCP servers set up for Console identity are told (default: from `runtimeContext`). */
    identity?: ConsoleIdentityCaller,
    /** What a Flow tool (`source: 'flow'`) copies onto its run: the Session it belongs to, and whether anyone is there to answer. */
    flowCaller?: { conversationId?: string; unattended?: boolean; accountableUserId?: string },
    /** The agent the bindings belong to: its own MCP servers resolve, another agent's do not (`IAgentResourceOwner`). */
    agentId?: string,
    options: {
        /**
         * An MCP call that needs the person's own OAuth account pauses the turn for "Connect your account"
         * (`agentMcpOAuth.ts`) instead of failing. Only on a run that can pause: the agent's own tools and, through the
         * SDK's hand-up of a child's pending entry, a sub-agent's.
         */
        mcpOAuthPause?: boolean;
        /**
         * The files of the conversation the run is in: a connector's action stores the files it fetches there (an
         * e-mail attachment) and reads the ones its arguments name. Absent outside a conversation. A picture a call
         * stores is shown to the model with the call's answer (`connectorFileMedia.ts`).
         */
        conversationFiles?: ToolConversationFiles;
    } = {},
): Promise<{
    cleanupTasks: Array<() => Promise<void>>;
    tools: AgentSdkToolInterface[];
    definitions: TraceToolDefinition[];
    /** A bound tool stores what it fetches in the conversation (`conversationFiles` given): the run offers `read` for it. */
    storesConversationFiles: boolean;
}> {
    if (!bindings || bindings.length === 0) return { cleanupTasks: [], tools: [], definitions: [], storesConversationFiles: false };
    const mcpIdentity = identity ?? consoleIdentityCallerOf(runtimeContext, { projectId });

    const tools: AgentSdkToolInterface[] = [];
    const definitions: TraceToolDefinition[] = [];
    const cleanupTasks: Array<() => Promise<void>> = [];
    let storesConversationFiles = false;
    // Tools-service actions and MCP tools are built once every bound tool is known: a name two of them share (or that
    // another tool uses) is exposed with its source's key. `at` / `definitionAt` say where an entry goes among the
    // tools that are built at once (an action keeps its place among them; an MCP tool goes last, as it always did).
    const pendingTools: Array<{
        /** `tool:<toolKey>` for a Tools-service action, the server key for an MCP tool: it prefixes a name that has to be told apart. */
        sourceKey: string;
        name: string;
        at: number;
        definitionAt: number;
        build: (exposedName: string) => { tool: AgentSdkToolInterface; definition: TraceToolDefinition };
    }> = [];

    for (const binding of bindings) {
        if (binding.source === 'tool') {
            // ── Unified tool system ──────────────────────────────
            const toolRecord = await resolveAgentBindingTool(tenantDbName, binding.sourceKey, projectId);
            if (!toolRecord || toolRecord.status !== 'active') {
                logger.warn('Skipping inactive/missing tool', { key: binding.sourceKey });
                continue;
            }

            const toolRuntimeHeaders = resolveRuntimeHeaders(
                runtimeContext,
                'tool',
                toolRecord.key,
                runtimeHeaderPolicyFromMetadata(toolRecord.metadata),
            );
            const toolRuntimeAuth = describeRuntimeAuth(runtimeContext, toolRuntimeHeaders);
            const toolSecretValues = toolRequestSecretValues(toolRecord, toolRuntimeHeaders);
            const storesFiles = Boolean(options.conversationFiles) && toolStoresConversationFiles(toolRecord);

            const toolOutput = toolOutputTrust(toolRecord.type);
            // `*` ("All tools") binds every action the tool has when the run starts: one added later comes too.
            for (const actionName of boundToolNamesOf(binding, toolRecord.actions.map((a) => a.key))) {
                const action = toolRecord.actions.find(
                    (a) => a.key === actionName || a.name === actionName,
                );
                if (!action) {
                    logger.warn('Tool action not found, skipping', {
                        tool: binding.sourceKey,
                        action: actionName,
                    });
                    continue;
                }
                // An action that waits for review (its definition changed upstream) or was rejected is not bound.
                if (!isToolActionUsable(toolRecord, action)) {
                    logger.warn('Tool action is waiting for review or was rejected, skipping', {
                        tool: binding.sourceKey,
                        action: action.key,
                    });
                    continue;
                }

                const description = action.description || `Call ${action.name} on ${toolRecord.name}`;
                // Filled by the SDK while it runs the tools: what a "Connect your account" pause writes to.
                const actionStateRef: McpOAuthStateRef = {};
                // Only a connector's tool may need the person's own account.
                const mayPause = Boolean(options.mcpOAuthPause) && toolRecord.upstreamAuth?.type === 'connector';
                const log = (
                    status: 'success' | 'error',
                    latencyMs: number,
                    args: Record<string, unknown>,
                    response?: Record<string, unknown>,
                    error?: string,
                ) => logToolRequest(
                    // The INVOKING project (as the dashboard stamps its active project); the tool's own
                    // project only when the run has none.
                    tenantDbName, tenantId, projectId || toolRecord.projectId || undefined,
                    toolRecord.key, action.key, action.name,
                    status, latencyMs, agentRequestPayload(args, { agentId, conversationId: flowCaller?.conversationId }),
                    response, error,
                    'agent', runtimeContext?.tokenId, toolRuntimeAuth, toolSecretValues,
                );
                let exposedActionName = action.name;
                // The guard wraps the WHOLE executor, tool-request logging
                // included, so a `tool.pre` redaction reaches the upstream
                // call and the request log identically, and `tool.post`
                // sees the exact string that will reach the model rather
                // than the object graph behind it.
                //
                // A blocked call therefore writes NO tool-request log. That
                // is deliberate: the log's status vocabulary is
                // success | error, and recording a policy decision as an
                // 'error' would corrupt this tool's failure rate. The
                // guardrail evaluation log is where a block is recorded.
                const execute = async (args: Record<string, unknown>, ...rest: unknown[]) => {
                    // What THIS call stores in the conversation: its pictures go to the model with its answer.
                    const recorded = options.conversationFiles ? recordConversationFiles(options.conversationFiles) : undefined;
                    try {
                        const { result, latencyMs, isError } = await recordingToolOutput(
                            `${toolRecord.key}/${action.name}`,
                            toolOutput,
                            () => executeToolAction(
                                toolRecord, action.key, args, toolRuntimeHeaders,
                                {
                                    onSecrets: (values) => addSecretValues(toolSecretValues, values),
                                    // A tool whose account is each person's own (a personal connector) acts as the person the run is for.
                                    caller: mcpIdentity,
                                    ...(recorded ? { conversationFiles: recorded.files } : {}),
                                },
                            ),
                        );
                        // An MCP `isError` result is a failed call: logged as one, the text still reaches the model.
                        log(
                            isError ? 'error' : 'success', latencyMs, args,
                            typeof result === 'object' ? (result as Record<string, unknown>) : { value: result },
                            isError ? (typeof result === 'string' ? result : 'Tool reported an error') : undefined,
                        );
                        // A result with media stays an object: `withToolMedia` shows its images to the model.
                        if (isToolOutput(result)) return result;
                        const withImages = recorded && !isError ? connectorResultWithImages(result, recorded.images()) : null;
                        if (withImages) return withImages;
                        return typeof result === 'string' ? result : JSON.stringify(result);
                    } catch (execError) {
                        const errorMessage = execError instanceof Error ? execError.message : 'Failed to execute tool action';
                        log('error', 0, args, undefined, errorMessage);
                        // The person's own account is needed and they are in front of the screen: wait for them
                        // to connect it, then the SDK runs this call again (as for an MCP server, agentMcpOAuth.ts).
                        const request = mayPause ? personalAccountPauseRequestOf(execError, mcpIdentity) : null;
                        if (request) {
                            const context = rest[0] as { toolCallId?: unknown } | undefined;
                            return pauseForMcpOAuth(actionStateRef, request, {
                                toolName: exposedActionName,
                                ...(typeof context?.toolCallId === 'string' ? { toolCallId: context.toolCallId } : {}),
                            });
                        }
                        throw execError;
                    }
                };
                // Whether the call asks for approval is decided from the action's markings (`classifyTool`).
                const actionKind = classifyTool(action.name, effectiveActionAnnotations(action, { trustServerHints: toolHintsTrusted(toolRecord) }));
                pendingTools.push({
                    sourceKey: `tool:${toolRecord.key}`,
                    name: action.name,
                    at: tools.length,
                    definitionAt: definitions.length,
                    build: (exposedName) => {
                        exposedActionName = exposedName;
                        const renamed = exposedName !== action.name;
                        // A renamed action says whose it is, so the model can tell same-named tools apart.
                        const exposedDescription = renamed ? `[${toolRecord.name}] ${description}` : description;
                        const tool = createToolFn({
                            name: exposedName,
                            description: exposedDescription,
                            // The action's real input schema, not an empty passthrough —
                            // see toolInputSchemaToZod.
                            schema: toolInputSchemaToZod(action.inputSchema),
                            // The policy name stays the action's key and `requestedName` its own name, so a policy written
                            // for either keeps matching when the model-facing name had to change.
                            func: guard.protect(
                                {
                                    name: agentToolPolicyName('tool', toolRecord.key, action.key),
                                    requestedName: action.name,
                                },
                                execute,
                            ),
                        });
                        return {
                            tool: Object.assign(tool, {
                                hitlKind: actionKind,
                                // Approval settings are saved under the action's own name; a renamed action keeps them.
                                // The source tells two tools of one name apart (`agentHumanInTheLoop.ts`).
                                hitlSource: `tool:${toolRecord.key}`,
                                ...(renamed ? { hitlPolicyName: action.name } : {}),
                                // Only a tool that may pause gets the SDK's state handle.
                                ...(mayPause ? { _stateRef: actionStateRef } : {}),
                            }),
                            definition: { name: exposedName, description: exposedDescription, parameters: action.inputSchema },
                        };
                    },
                });
                if (storesFiles) storesConversationFiles = true;
            }
        } else if (binding.source === 'mcp') {
            // ── Legacy MCP server bindings ───────────────────────
            const stored = await resolveAgentBindingMcpServer(tenantDbName, binding.sourceKey, projectId, agentId);
            if (!stored || stored.status !== 'active') {
                logger.warn('Skipping inactive/missing MCP server', { key: binding.sourceKey });
                continue;
            }
            // The tool definitions the model is shown follow the knowledge base as it is now (see servedKnowledgeTools).
            const server = await withCurrentKnowledgeFilters(tenantDbName, stored);
            // The server's access list decides for the person this run is made for (managed:access:*); a server they
            // may not use is left out, so the model never sees its tools.
            const mayUse = await mayUseSharedResource(
                { tenantDbName, tenantId, caller: mcpIdentity, source: runtimeContext?.source },
                { type: 'mcp-server', id: String(server._id ?? ''), key: server.key, projectId: server.projectId, access: server.access },
            );
            if (!mayUse) {
                logger.info('MCP server is not open to the person this run is made for; its tools are left out', { key: binding.sourceKey });
                continue;
            }

            const mcpRuntimeHeaders = resolveRuntimeHeaders(
                runtimeContext,
                'mcp',
                server.key,
                runtimeHeaderPolicyFromMetadata(server.metadata),
            );

            // WHO GUARDS THIS SERVER'S TOOLS: the agent's guardrails here, and
            // the server's own one layer down (see the note on this function).
            // The agent layer skips the guardrail the server evaluates. Only when
            // both resolve keys in the same project: a key names a guardrail per
            // project, so in another project the same key may be another record.
            const serverGuardrailKey = (server.projectId ?? undefined) === (projectId || undefined)
                ? mcpServerGuardrailKey(server)
                : undefined;
            const skipGuardrailKeys = serverGuardrailKey ? [serverGuardrailKey] : [];
            const serverSourceType = resolveSourceType(server);
            const outputTrust = mcpOutputTrust(serverSourceType);
            const annotationOverrides = getToolAnnotationOverrides(server);
            // What an operator wrote over a tool's description and name (Tools tab) reaches the model as it does a `tools/list` caller.
            const descriptionOverrides = getToolDescriptionOverrides(server);
            const nameOverrides = getToolNameOverrides(server);
            const sourceAnnotations = defaultAnnotationsForSource(serverSourceType);
            // A remote or stdio server's own "this is safe" hints count only once someone trusted them.
            const hintsTrusted = serverHintsTrusted(server);
            // `*` binds every tool the server has when the run starts ("All tools" in the agent editor; a person's own
            // agent in a portal binds whole servers, whose tools are found only once the person connected them).
            // Disabled tools stay out below.
            const boundToolNames = boundToolNamesOf(binding, server.tools.map((tool) => tool.name));

            for (const toolName of boundToolNames) {
                const mcpToolDef = server.tools.find((t) => t.name === toolName);
                if (!mcpToolDef) {
                    logger.warn('MCP tool not found, skipping', {
                        server: binding.sourceKey,
                        tool: toolName,
                    });
                    continue;
                }
                if (!isMcpToolEnabled(server, toolName)) {
                    logger.warn('MCP tool disabled on server, skipping', {
                        server: binding.sourceKey,
                        tool: toolName,
                    });
                    continue;
                }

                // Filled by the SDK while it runs the tools (the pending entries, the call id): what a pause writes to.
                const stateRef: McpOAuthStateRef = {};
                let exposedToolName = mcpToolDef.name;
                const dispatch = async (args: Record<string, unknown>, ...rest: unknown[]) => {
                    const startedAt = Date.now();
                    try {
                        const outcome = await recordingToolOutput(
                            `${server.key}/${toolName}`,
                            outputTrust,
                            () => executeMcpTool(server, toolName, args, mcpRuntimeHeaders, mcpIdentity),
                        );
                        const { result, logSummary } = outcome;
                        logAgentMcpCall({ status: 'success', args, result, latencyMs: outcome.latencyMs });
                        // A knowledge base tool that ran on another node marked only its own work: mark the run's here.
                        await noteRestrictedKnowledge(restrictedKnowledgeTagsOf(logSummary?.restrictedKnowledge));
                        if (isToolOutput(result)) return result;
                        // A turn that cites labels the `resource_link` items the model is handed (the log above has the raw result).
                        const forModel = labelMcpResourceLinks(result, toolName);
                        return typeof forModel === 'string' ? forModel : JSON.stringify(forModel);
                    } catch (error) {
                        logAgentMcpCall({ status: 'error', args, error, latencyMs: Date.now() - startedAt });
                        // The person's own account is needed and they are in front of the screen: wait for them to
                        // connect it, then the SDK runs this call again.
                        const request = options.mcpOAuthPause ? mcpOAuthPauseRequestOf(error, server, mcpIdentity) : null;
                        if (request) {
                            const context = rest[0] as { toolCallId?: unknown } | undefined;
                            return pauseForMcpOAuth(stateRef, request, {
                                toolName: exposedToolName,
                                ...(typeof context?.toolCallId === 'string' ? { toolCallId: context.toolCallId } : {}),
                            });
                        }
                        throw error;
                    }
                };
                // The server's request log has the agent's calls too, next to the API and dashboard ones. Usage is
                // not counted again here: the run accounts for it.
                const logAgentMcpCall = (call: {
                    status: 'success' | 'error';
                    args: Record<string, unknown>;
                    result?: unknown;
                    error?: unknown;
                    latencyMs: number;
                }) => {
                    // Logging never fails the call it records.
                    try {
                        void logMcpRequest(tenantDbName, {
                            tenantId,
                            projectId: server.projectId ?? projectId,
                            serverId: server._id !== undefined && server._id !== null ? String(server._id) : undefined,
                            serverKey: server.key,
                            toolName,
                            status: call.status,
                            latencyMs: call.latencyMs,
                            requestPayload: {
                                tool: toolName,
                                arguments: call.args,
                                _agent: {
                                    ...(agentId ? { agentId } : {}),
                                    ...(flowCaller?.conversationId ? { conversationId: flowCaller.conversationId } : {}),
                                },
                            },
                            ...(call.status === 'success'
                                ? {
                                    responsePayload: typeof call.result === 'object' && call.result !== null
                                        ? call.result as Record<string, unknown>
                                        : { value: call.result },
                                }
                                : { errorMessage: call.error instanceof Error ? call.error.message : 'Tool execution failed' }),
                            callerType: 'agent',
                            callerUserId: mcpIdentity?.userId,
                            callerTokenId: mcpIdentity?.tokenId,
                            transport: 'internal',
                            sourceType: resolveSourceType(server),
                        }, mcpRequestSecretValues(server, mcpRuntimeHeaders), { skipUsageEvent: true })
                            .catch(() => undefined);
                    } catch {
                        // Nothing to do: the call already has its outcome.
                    }
                };
                const descriptionOverride = Object.hasOwn(descriptionOverrides, toolName) ? descriptionOverrides[toolName] : undefined;
                const description = (typeof descriptionOverride === 'string' && descriptionOverride.trim()
                    ? descriptionOverride
                    : mcpToolDef.description) || `Call ${mcpToolDef.name} on ${server.name}`;
                // The name the model is shown: the operator's own, when set; the server's tool keeps answering to its real name.
                const displayName = (Object.hasOwn(nameOverrides, toolName) ? sanitizeToolNameOverride(nameOverrides[toolName]) : null) ?? mcpToolDef.name;
                const markings = mcpToolMarkings(
                    mcpToolDef,
                    Object.hasOwn(annotationOverrides, toolName) ? annotationOverrides[toolName] : undefined,
                    sourceAnnotations,
                    { trustServerHints: hintsTrusted },
                );
                pendingTools.push({
                    sourceKey: server.key,
                    name: displayName,
                    at: Number.POSITIVE_INFINITY,
                    definitionAt: Number.POSITIVE_INFINITY,
                    build: (exposedName) => {
                        exposedToolName = exposedName;
                        // Named apart from what it is called (an operator's name, or the server's key in front of a name
                        // another tool has): the model can tell same-named tools apart by whose they are.
                        const separated = exposedName !== displayName;
                        const exposedDescription = separated ? `[${server.name}] ${description}` : description;
                        const tool = createToolFn({
                            name: exposedName,
                            description: exposedDescription,
                            schema: toolInputSchemaToZod(mcpToolDef.inputSchema),
                            // The agent's guardrails around the call; the server's own
                            // run inside `executeMcpTool`. See `skipGuardrailKeys`.
                            func: guard.protect(
                                {
                                    name: `${server.key}/${toolName}`,
                                    requestedName: exposedName,
                                    skipGuardrailKeys,
                                    ...(isMcpPiiProtected(server, serverSourceType, toolName)
                                        ? { logView: mcpPiiGuardLogView(server, serverSourceType, toolName) }
                                        : {}),
                                },
                                dispatch,
                            ),
                        });
                        return {
                            tool: Object.assign(tool, {
                                // A server a person added for themselves (in a portal) is not trusted to mark its own
                                // tools read-only: every call of them follows the agent's approval policy.
                                hitlKind: server.owner?.kind === 'person' ? 'nohints' : classifyTool(mcpToolDef.name, markings),
                                // Approval settings are saved as `<serverKey>/<tool>` (and, for older ones, under the tool's own
                                // name, which two sources may share: `agentHumanInTheLoop.ts`); a renamed tool keeps them.
                                hitlServerKey: server.key,
                                hitlSource: `mcp:${server.key}`,
                                ...(exposedName !== mcpToolDef.name ? { hitlPolicyName: mcpToolDef.name } : {}),
                                // Only a tool that may pause gets the SDK's state handle.
                                ...(options.mcpOAuthPause ? { _stateRef: stateRef } : {}),
                            }),
                            definition: { name: exposedName, description: exposedDescription, parameters: mcpToolDef.inputSchema },
                        };
                    },
                });
            }
        } else if (binding.source === 'system' && binding.sourceKey === 'browser_use') {
            // ── System tool: Browser Use ───────────────────────
            const browserId = typeof binding.config?.browserId === 'string'
                ? (binding.config.browserId as string)
                : undefined;
            if (!browserId) {
                logger.warn('browser_use binding missing browserId, skipping');
                continue;
            }
            try {
                const browser = await resolveBrowser(
                    { tenantDbName, tenantId, projectId },
                    browserId,
                );
                if (!browser || browser.status !== 'active') {
                    logger.warn('browser_use binding refers to inactive/missing browser', { browserId });
                    continue;
                }
                const session = await createBrowserSession(
                    { tenantDbName, tenantId, projectId },
                    {
                        browserId: String(browser._id ?? ''),
                        createdBy: 'agent-runtime',
                        metadata: { source: 'agent-system-tool', binding: 'browser_use' },
                    },
                );
                const browserTools = adoptBuiltTools(guard, 'browser', buildBrowserAgentTools({
                    tenantDbName,
                    tenantId,
                    projectId,
                    sessionKey: session.sessionKey,
                    createdBy: 'agent-runtime',
                }));
                tools.push(...browserTools.tools);
                definitions.push(...browserTools.definitions);
                cleanupTasks.push(async () => {
                    await closeBrowserSession(
                        { tenantDbName, tenantId, projectId },
                        session.sessionKey,
                    ).catch(() => undefined);
                });
            } catch (err) {
                logger.error('Failed to bind browser_use system tool', {
                    browserId,
                    error: err instanceof Error ? err.message : String(err),
                });
            }
        } else if (binding.source === 'system' && binding.sourceKey === 'web_search') {
            // ── System tool: Web Search ─────────────────────────
            // No session to open ahead of time — `runWebSearch` resolves the
            // instance (pinned or the project's single active one) per call.
            const providerKey = typeof binding.config?.providerKey === 'string'
                ? (binding.config.providerKey as string)
                : undefined;
            // The agent's own limits (its Web search settings): a fixed safe-search level, a cap on results.
            const safeSearch = webSearchSafeSearchOf(binding.config?.safeSearch);
            const maxResults = webSearchMaxResultsOf(binding.config?.maxResults);
            const webSearchTools = adoptBuiltTools(guard, 'websearch', buildWebSearchAgentTools({
                tenantDbName,
                tenantId,
                projectId,
                providerKey,
                ...(safeSearch ? { safeSearch } : {}),
                ...(maxResults !== undefined ? { maxResults } : {}),
            }));
            tools.push(...webSearchTools.tools);
            definitions.push(...webSearchTools.definitions);
        } else if (binding.source === 'system' && binding.sourceKey === 'crawler') {
            // ── System tool: Web Fetch (single page through a crawler) ──
            // Stateless like web_search; the crawler is loaded per call so an
            // edit or deactivation takes effect without rebinding.
            const crawlerKey = typeof binding.config?.crawlerKey === 'string'
                ? (binding.config.crawlerKey as string)
                : undefined;
            if (!crawlerKey) {
                logger.warn('crawler binding missing crawlerKey, skipping');
                continue;
            }
            const webFetchTools = adoptBuiltTools(guard, 'crawler', buildWebFetchAgentTools({
                tenantDbName,
                tenantId,
                projectId,
                crawlerKey,
            }));
            tools.push(...webFetchTools.tools);
            definitions.push(...webFetchTools.definitions);
        } else if (binding.source === 'system' && binding.sourceKey === 'channel') {
            // ── System tool: Channels (write to Slack / Teams as the agent's own bot) ──
            // The Channels module builds them for the agent's deployments that allow it, and decides
            // who and where they may write to; an edition without it binds nothing.
            const channelHost = getChannelToolsHost();
            if (!channelHost) {
                logger.warn('channel tool binding skipped: Channels are not part of this edition');
                continue;
            }
            const toolNames = binding.toolNames.filter(isChannelToolName);
            if (toolNames.length === 0) continue;
            try {
                const built = await channelHost.buildTools({
                    tenantDbName,
                    tenantId,
                    projectId,
                    ...(mcpIdentity.agentKey ? { agentKey: mcpIdentity.agentKey } : {}),
                    toolNames,
                    ...((flowCaller?.accountableUserId ?? mcpIdentity.userId) ? { userId: flowCaller?.accountableUserId ?? mcpIdentity.userId } : {}),
                    ...(flowCaller?.conversationId ? { conversationId: flowCaller.conversationId } : {}),
                    ...(runtimeContext ? { runtimeContext } : {}),
                    createToolFn: createToolFn as unknown as Parameters<typeof channelHost.buildTools>[0]['createToolFn'],
                    zod,
                });
                const channelTools = adoptBuiltTools(guard, 'channel', built);
                tools.push(...channelTools.tools);
                definitions.push(...channelTools.definitions);
            } catch (err) {
                logger.error('Failed to bind channel system tools', {
                    error: err instanceof Error ? err.message : String(err),
                });
            }
        } else if (binding.source === 'system' && binding.sourceKey === MEDIA_SOURCE_KEY) {
            // ── System tool: Media ──────────────────────────────
            // Built by the run itself (`agentChatRun.ts`, `mediaTools.ts`): its tools save into the session's Files
            // bucket and share the turn's file count, which only the run has.
            continue;
        } else if (binding.source === 'flow') {
            // ── Flow as a tool ──────────────────────────────────
            // The tool name is what the HITL policy is keyed by, and the call is guarded under
            // `agent.flow.<flowKey>` like any other tool. A binding whose flow is gone is skipped.
            const flowsHost = getFlowsHost();
            if (!flowsHost) {
                logger.warn('flow tool binding skipped: Flows are not part of this edition', { flow: binding.sourceKey });
                continue;
            }
            const flowTools = await flowsHost.buildToolBindings({
                tenantDbName,
                tenantId,
                projectId,
                binding: { sourceKey: binding.sourceKey, toolNames: binding.toolNames, config: binding.config },
                buildTool: (definition) => createToolFn(definition as Parameters<typeof createToolFn>[0]),
                guard,
                caller: {
                    ...(mcpIdentity.agentKey ? { agentKey: mcpIdentity.agentKey } : {}),
                    ...(mcpIdentity.userId ? { userId: mcpIdentity.userId } : {}),
                    ...(mcpIdentity.tokenId ? { tokenId: mcpIdentity.tokenId } : {}),
                    ...(flowCaller?.accountableUserId ? { accountableUserId: flowCaller.accountableUserId } : {}),
                    ...(flowCaller?.conversationId ? { conversationId: flowCaller.conversationId, sessionId: flowCaller.conversationId } : {}),
                    ...(flowCaller?.unattended !== undefined ? { unattended: flowCaller.unattended } : {}),
                },
            });
            // The source tells a flow's tool from another source's tool of the same name (`agentHumanInTheLoop.ts`).
            tools.push(...(flowTools.tools as AgentSdkToolInterface[]).map((tool) => Object.assign(tool, { hitlSource: `flow:${binding.sourceKey}` })));
            definitions.push(...(flowTools.definitions as TraceToolDefinition[]));
        }
    }

    if (pendingTools.length) {
        // Names taken by tools that are not built here (Console's own: memory, files, sandbox, knowledge…) and by the
        // system tools already built: a Tools-service action or an MCP tool of the same name is told apart by its source.
        const exposed = exposedMcpToolNames(
            pendingTools.map(({ sourceKey, name }) => ({ serverKey: sourceKey, name })),
            [...RESERVED_RUN_TOOL_NAMES, ...tools.map((tool) => tool.name)],
        );
        const built = pendingTools.map((pending, index) => ({
            at: pending.at,
            definitionAt: pending.definitionAt,
            // `read` and `session_files_view_image` are trusted by name, so a tool of another source with one of them is left
            // out of the run (`withoutReservedToolNames`, with a warning), not renamed: it keeps its name here to be found.
            ...pending.build(RESERVED_TOOL_NAMES.includes(pending.name) ? pending.name : exposed[index]),
        }));
        // Each goes where it was met among the tools built at once (an MCP tool last).
        const placed = <T,>(base: readonly T[], entries: Array<{ position: number; value: T }>): T[] => {
            const out: T[] = [];
            for (let index = 0; index <= base.length; index += 1) {
                for (const entry of entries) if (Math.min(entry.position, base.length) === index) out.push(entry.value);
                if (index < base.length) out.push(base[index]);
            }
            return out;
        };
        const allTools = placed(tools, built.map((entry) => ({ position: entry.at, value: entry.tool })));
        const allDefinitions = placed(definitions, built.map((entry) => ({ position: entry.definitionAt, value: entry.definition })));
        tools.splice(0, tools.length, ...allTools);
        definitions.splice(0, definitions.length, ...allDefinitions);
    }

    return { cleanupTasks, tools, definitions, storesConversationFiles };
}

/**
 * Guards system tools built elsewhere (browser, web search, web fetch, channels) after the fact,
 * under `agent.<surface>.<toolName>`. The browser tools are the agent's only
 * tools that navigate and type into a live browser, i.e. the surface
 * `tool_access.sideEffects` most wants to name.
 *
 * These tools carry zod schemas only, so their trace entries record name +
 * description and no parameters.
 */
function adoptBuiltTools(
    guard: AgentToolGuard,
    surface: 'browser' | 'websearch' | 'crawler' | 'channel',
    built: readonly unknown[],
): { tools: AgentSdkToolInterface[]; definitions: TraceToolDefinition[] } {
    // What a browser, a web search or a page fetch hands back is text of a source Console does not control.
    const protecting = surface === 'channel' ? guard : guardRecordingOutput(guard, 'outside');
    const tools = (built as AgentSdkToolInterface[]).map((tool) => protectBuiltTool(
        protecting,
        { name: agentToolPolicyName(surface, tool.name), requestedName: tool.name },
        tool,
    ));
    const definitions = tools.map((tool) => ({
        name: tool.name,
        ...(typeof tool.description === 'string' && tool.description ? { description: tool.description } : {}),
    }));
    return { tools, definitions };
}

export async function runBoundToolCleanup(
    cleanupTasks: Array<() => Promise<void>>,
    context: { agentKey: string; mode: 'chat' | 'playground' },
): Promise<void> {
    if (cleanupTasks.length === 0) return;

    const results = await Promise.allSettled(cleanupTasks.map((task) => task()));
    const failures = results.filter((result) => result.status === 'rejected').length;
    if (failures > 0) {
        logger.warn('Bound tool cleanup completed with failures', {
            agentKey: context.agentKey,
            failures,
            mode: context.mode,
        });
    }
}
