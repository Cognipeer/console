/**
 * Bridges console's own Memory module (vector-backed stores, manageable at
 * `/dashboard/memory`) into the agent-sdk's `MemoryStore` interface.
 *
 * Why an adapter instead of the SDK's `provider: 'redis' | 'postgres' | ...`
 * knob: those provider kinds need their own driver/connection config that
 * `SmartAgentMemoryConfig` doesn't carry, and standing up a SEPARATE memory
 * backend next to console's existing, semantic-search-capable Memory module
 * would just be a second, worse place for the same facts to live. An agent
 * picks an EXISTING store (the same ones listed at `/dashboard/memory`, the
 * same picker shape as `knowledgeEngineKey`) and this file is what makes that
 * store speak the SDK's `get`/`upsert`/`markObsolete`/`semanticSearch`
 * contract, so the SDK's own structured-summarization pipeline
 * (`writeSummaryFactsToMemory`) is what decides what's worth remembering.
 *
 * A `MemoryFact` has no natural home in console's `IMemoryItem` schema (which
 * has no `key` field — items are deduped by content hash, not addressed by a
 * caller-chosen key), so a fact's `key` is carried in `metadata.factKey` and
 * looked up by scanning the scope. Scopes are small in practice (per session,
 * per user) — this is not built to scale to thousands of facts in one scope.
 */

import { isSyntheticActor } from './syntheticActor';
import type {
    MemoryFact,
    MemoryScope as SdkMemoryScope,
    MemoryStore,
    SmartAgentMemoryConfig,
} from '@cognipeer/agent-sdk';
import type { IAgentMemoryConfig } from '@/lib/database';
import type { MemoryScope as ConsoleMemoryScope } from '@/lib/database/provider/types.extended';
import { addMemory, getMemoryStore, listMemoryItems, searchMemories, updateMemoryItem } from '@/lib/services/memory/memoryService';
import { resolveAgentMemoryStore } from './agentMemoryStore';
import { memoryReadLimit } from './agentRuntimeConfig';
import { createLogger } from '@/lib/core/logger';
import { currentKnowledgeExposure } from '@/lib/services/rag/access/exposure';

const logger = createLogger('agent-memory');

/** How many candidate items a scope-scan considers when resolving a fact by key. */
const SCAN_LIMIT = 500;

export interface AgentMemoryContext {
    tenantDbName: string;
    tenantId: string;
    projectId: string;
    /** Console memory store key — `config.memory.memoryStoreKey`. */
    storeKey: string;
    /** Resolves an SDK scope to the id that scopes it within the store. */
    scopeIds: {
        session?: string;
        user?: string;
        /** "workspace" → this agent, so two agents never share ad-hoc facts. */
        workspace?: string;
        /** "tenant" → no scopeId at all; the store itself is already tenant-scoped. */
    };
    /**
     * Told about every memory operation that failed. The failure still does
     * not fail the run — but an answer given without the recalled context (or
     * a "remembered" fact that was never written) must not look like one that
     * had it, so the run reports it alongside the answer.
     */
    onWarning?: (message: string) => void;
}

function reportFailure(ctx: AgentMemoryContext, logEvent: string, operation: string, scope: ConsoleMemoryScope, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(logEvent, { storeKey: ctx.storeKey, scope, error: message });
    ctx.onWarning?.(`Memory ${operation} failed (store "${ctx.storeKey}"): ${message}`);
}

/** Exported for direct testing — a silent scope mismatch would leak facts across sessions/users. */
export function toConsoleScope(scope: SdkMemoryScope): ConsoleMemoryScope {
    switch (scope) {
        case 'session':
            return 'session';
        case 'user':
            return 'user';
        case 'workspace':
            return 'agent';
        case 'tenant':
        default:
            return 'global';
    }
}

/**
 * Work that handed on passages of knowledge base documents not open to everyone (its conversation is marked) keeps
 * what it learnt in the session: a fact in a wider scope is recalled for other people, and in other places, than the
 * marks of the conversation allow.
 */
export function memoryWriteWithheld(scope: SdkMemoryScope): boolean {
    return scope !== 'session' && currentKnowledgeExposure()?.restricted === true;
}

function toFact(item: { _id?: unknown; content: string; summary?: string; importance: number; tags: string[]; status: string; updatedAt?: Date; metadata: Record<string, unknown> }): MemoryFact {
    const key = typeof item.metadata?.factKey === 'string' ? item.metadata.factKey : String(item._id ?? '');
    return {
        key,
        value: item.summary ?? item.content,
        sourceTurn: typeof item.metadata?.sourceTurn === 'number' ? item.metadata.sourceTurn : 0,
        confidence: item.importance,
        obsolete: item.status !== 'active',
        lastUpdatedAt: item.updatedAt?.toISOString(),
        tags: item.tags,
    };
}

/**
 * A store an operator switched off (or that is in error) is neither read nor
 * written by agents. The run carries on without memory instead of warning on
 * every turn: an inactive store is a deliberate state, not a failure.
 */
async function storeIsActive(ctx: AgentMemoryContext): Promise<boolean> {
    try {
        const store = await getMemoryStore(ctx.tenantDbName, ctx.tenantId, ctx.projectId, ctx.storeKey);
        if (store.status === 'active') return true;
        logger.debug('Skipping memory store that is not active', { storeKey: ctx.storeKey, status: store.status });
        return false;
    } catch {
        // Lookup failures fall through to the operation itself, which reports them.
        return true;
    }
}

export function createConsoleMemoryStore(ctx: AgentMemoryContext): MemoryStore {
    // A caller that is not a person (a public A2A caller, the system, an agent) has no memory of its own:
    // the per-user scope is neither read nor written for it, so callers never share one.
    const closed = (sdkScope: SdkMemoryScope): boolean =>
        sdkScope === 'user' && ctx.scopeIds.user !== undefined && isSyntheticActor(ctx.scopeIds.user);
    const where = (sdkScope: SdkMemoryScope) => ({
        scope: toConsoleScope(sdkScope),
        // 'tenant' has no scopeId: the store itself is tenant-scoped.
        scopeId: sdkScope === 'session' || sdkScope === 'user' || sdkScope === 'workspace' ? ctx.scopeIds[sdkScope] : undefined,
    });
    return {
        async get(sdkScope, options) {
            if (closed(sdkScope)) return [];
            if (!(await storeIsActive(ctx))) return [];
            const { scope, scopeId } = where(sdkScope);
            try {
                const { items } = await listMemoryItems(ctx.tenantDbName, ctx.tenantId, ctx.projectId, ctx.storeKey, {
                    scope,
                    scopeId,
                    status: options?.includeObsolete ? undefined : 'active',
                    // An expired fact is as gone as a forgotten one.
                    ...(options?.includeObsolete ? {} : { notExpiredAt: new Date() }),
                    limit: memoryReadLimit(options?.limit) ?? SCAN_LIMIT,
                });
                return items.map(toFact);
            } catch (error) {
                // A memory read failing must not fail the run — the agent still
                // answers, it just does so without recalled context this turn.
                reportFailure(ctx, 'Memory read failed', 'read', scope, error);
                return [];
            }
        },

        async upsert(sdkScope, facts) {
            if (closed(sdkScope)) return;
            if (memoryWriteWithheld(sdkScope)) {
                logger.info('Memory write withheld: the conversation used documents not open to everyone', { storeKey: ctx.storeKey, scope: sdkScope });
                return;
            }
            if (!(await storeIsActive(ctx))) return;
            const { scope, scopeId } = where(sdkScope);
            try {
                const { items: existing } = await listMemoryItems(ctx.tenantDbName, ctx.tenantId, ctx.projectId, ctx.storeKey, {
                    scope,
                    scopeId,
                    limit: SCAN_LIMIT,
                });
                const byKey = new Map(existing.filter((i) => typeof i.metadata?.factKey === 'string').map((i) => [i.metadata.factKey as string, i]));

                for (const fact of facts) {
                    const current = byKey.get(fact.key);
                    if (current) {
                        await updateMemoryItem(ctx.tenantDbName, ctx.tenantId, ctx.projectId, ctx.storeKey, String(current._id), {
                            content: fact.value,
                            importance: fact.confidence,
                            tags: fact.tags,
                            metadata: { factKey: fact.key, sourceTurn: fact.sourceTurn },
                            status: fact.obsolete ? 'archived' : 'active',
                        });
                    } else {
                        await addMemory(ctx.tenantDbName, ctx.tenantId, ctx.projectId, ctx.storeKey, {
                            content: fact.value,
                            scope,
                            scopeId,
                            tags: fact.tags,
                            importance: fact.confidence,
                            source: 'agent',
                            metadata: { factKey: fact.key, sourceTurn: fact.sourceTurn },
                        }, { quota: false });
                    }
                }
            } catch (error) {
                reportFailure(ctx, 'Memory write failed', 'write', scope, error);
            }
        },

        async markObsolete(sdkScope, keys) {
            if (closed(sdkScope)) return;
            if (!(await storeIsActive(ctx))) return;
            const { scope, scopeId } = where(sdkScope);
            try {
                const keySet = new Set(keys);
                const { items } = await listMemoryItems(ctx.tenantDbName, ctx.tenantId, ctx.projectId, ctx.storeKey, {
                    scope,
                    scopeId,
                    limit: SCAN_LIMIT,
                });
                for (const item of items) {
                    const factKey = item.metadata?.factKey;
                    if (typeof factKey === 'string' && keySet.has(factKey)) {
                        await updateMemoryItem(ctx.tenantDbName, ctx.tenantId, ctx.projectId, ctx.storeKey, String(item._id), {
                            status: 'archived',
                        });
                    }
                }
            } catch (error) {
                reportFailure(ctx, 'Memory markObsolete failed', 'update', scope, error);
            }
        },

        async semanticSearch(sdkScope, query, options) {
            if (closed(sdkScope)) return [];
            if (!(await storeIsActive(ctx))) return [];
            const { scope, scopeId } = where(sdkScope);
            try {
                // The agent's own memory work is part of its turn, which the agent limits count.
                const result = await searchMemories(ctx.tenantDbName, ctx.tenantId, ctx.projectId, ctx.storeKey, {
                    query,
                    scope,
                    scopeId,
                    topK: memoryReadLimit(options?.limit) ?? 5,
                }, { quota: false });
                return result.memories.map((match) =>
                    toFact({
                        _id: match.id,
                        content: match.content,
                        importance: match.importance,
                        tags: match.tags,
                        status: 'active',
                        metadata: match.metadata,
                    }),
                );
            } catch (error) {
                reportFailure(ctx, 'Memory semantic search failed', 'search', scope, error);
                return [];
            }
        },
    };
}

export interface AgentMemoryRunContext {
    tenantDbName: string;
    tenantId: string;
    projectId: string;
    agentKey: string;
    conversationId?: string;
    userId?: string;
    onWarning?: (message: string) => void;
}

/** A store view whose writes are dropped — for a read-only store. */
function readOnly(store: MemoryStore): MemoryStore {
    return { ...store, upsert: async () => undefined, markObsolete: async () => undefined };
}

/**
 * Builds the SDK's `SmartAgentMemoryConfig` for one run, or undefined when
 * memory is off / unconfigured. `scopeIds.session` is the conversation id —
 * a Session's memory is scoped to that conversation, not shared tenant-wide,
 * unless the operator picks a wider scope. 'workspace' is this agent, or the
 * project for a converted multi-store config (`sharedWorkspace`); 'tenant'
 * carries no scope id and is shared by everything using the store. The memory
 * tools use the same `store` and `scope`.
 */
export function buildAgentMemoryOption(
    memory: IAgentMemoryConfig | undefined,
    ctx: AgentMemoryRunContext,
): SmartAgentMemoryConfig | undefined {
    const resolved = memory?.enabled ? resolveAgentMemoryStore(memory) : undefined;
    if (!memory || !resolved) return undefined;
    const store = createConsoleMemoryStore({
        tenantDbName: ctx.tenantDbName,
        tenantId: ctx.tenantId,
        projectId: ctx.projectId,
        storeKey: resolved.storeKey,
        scopeIds: {
            session: ctx.conversationId,
            user: ctx.userId,
            workspace: resolved.sharedWorkspace ? ctx.projectId : ctx.agentKey,
        },
        onWarning: ctx.onWarning,
    });

    return {
        store: resolved.readOnly ? readOnly(store) : store,
        scope: resolved.scope,
        ...(resolved.readOnly ? { writePolicy: 'manual' as const } : memory.writePolicy ? { writePolicy: memory.writePolicy } : {}),
        ...(memory.readPolicy ? { readPolicy: memory.readPolicy } : {}),
    };
}
