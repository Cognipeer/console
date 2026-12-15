/**
 * The facts `classifyLethalTrifecta` cannot read off a tool's name: what the Tools-service record or the
 * MCP server behind a bound tool is (a connector, a third-party server, one that signs in as someone) and
 * what the tool's own markings say about the open world.
 *
 * Takes the same loose record shapes the agent builder loads from `/api/tools` and `/api/mcp`
 * (see `KindSourceRecord` in `hitlSettings.ts`), so the screen and the save check feed it alike.
 */

import type { IToolAction } from '@/lib/database/provider/types.domain';
import type { McpSourceType } from '@/lib/database/provider/types.extended';
import { effectiveActionAnnotations, mcpToolMarkings, toolHintsTrusted } from '@/lib/services/tools/actionAnnotations';
import { defaultAnnotationsForSource } from '@/lib/services/mcp/toolAnnotations';
import type { TrifectaToolFacts } from './agentLethalTrifecta';

/** A Tools-service record, as the list API returns it. */
export interface TrifectaToolRecord {
    key: string;
    /** `openapi` | `mcp` | `connector`. */
    type?: string;
    /** The upstream auth type; absent or `none` = signs in as nobody. */
    upstreamAuthType?: string;
    managedBy?: { kind?: string };
    /** A custom MCP tool's `trustServerHints` (`toolHintsTrusted`). */
    metadata?: Record<string, unknown>;
    actions?: ReadonlyArray<Pick<IToolAction, 'key' | 'name' | 'executionType' | 'httpMethod' | 'annotations'>>;
}

/** An MCP server, as the list API returns it. */
export interface TrifectaMcpRecord {
    key: string;
    sourceType?: string;
    /** Effective trust in the server's own hints (`serverHintsTrusted`, served by `/api/mcp`); absent reads as not trusted. */
    hintsTrusted?: boolean;
    upstreamAuth?: { type?: string };
    toolAnnotations?: Record<string, unknown>;
    tools?: ReadonlyArray<{ name: string; annotations?: unknown; httpMethod?: string }>;
    metadata?: Record<string, unknown>;
}

const signsIn = (type: string | undefined) => type !== undefined && type !== 'none';

/** The facts of every tool the bindings name, by tool name. A binding whose record is missing yields none. */
export function trifectaToolFacts(
    bindings: ReadonlyArray<{ source?: string; sourceKey?: string; toolNames?: string[] }> | undefined,
    tools: ReadonlyArray<TrifectaToolRecord> | undefined,
    mcpServers: ReadonlyArray<TrifectaMcpRecord> | undefined,
): Record<string, TrifectaToolFacts> {
    const facts: Record<string, TrifectaToolFacts> = {};
    for (const binding of bindings ?? []) {
        if (binding.source === 'mcp') {
            const server = mcpServers?.find((candidate) => candidate.key === binding.sourceKey);
            if (!server) continue;
            const internal = (server.metadata?.internal as { provider?: unknown } | undefined)?.provider;
            const overrides = server.toolAnnotations ?? {};
            for (const name of binding.toolNames ?? []) {
                const def = server.tools?.find((candidate) => candidate.name === name);
                if (!def) continue;
                const markings = mcpToolMarkings(
                    def,
                    Object.hasOwn(overrides, name) ? overrides[name] : undefined,
                    defaultAnnotationsForSource(server.sourceType as McpSourceType | undefined),
                    // An untrusted server cannot call its own tool closed to the open world (as in `boundToolKinds`).
                    { trustServerHints: server.hintsTrusted ?? false },
                );
                facts[name] = {
                    sourceType: server.sourceType ?? 'openapi',
                    ...(typeof internal === 'string' ? { internalProvider: internal } : {}),
                    authenticated: signsIn(server.upstreamAuth?.type),
                    ...(markings.openWorldHint !== undefined ? { openWorldHint: markings.openWorldHint } : {}),
                };
            }
        } else if (binding.source === 'tool' || binding.source === undefined) {
            const record = tools?.find((candidate) => candidate.key === binding.sourceKey);
            if (!record) continue;
            const connector = record.type === 'connector' || record.managedBy?.kind === 'connector';
            for (const name of binding.toolNames ?? []) {
                const action = record.actions?.find((candidate) => candidate.key === name || candidate.name === name);
                if (!action) continue;
                const markings = effectiveActionAnnotations(action, { trustServerHints: toolHintsTrusted(record) });
                facts[name] = {
                    sourceType: record.type,
                    authenticated: connector || signsIn(record.upstreamAuthType),
                    connector,
                    ...(markings.openWorldHint !== undefined ? { openWorldHint: markings.openWorldHint } : {}),
                };
            }
        }
    }
    return facts;
}
