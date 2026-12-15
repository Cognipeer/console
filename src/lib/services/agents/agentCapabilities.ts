/**
 * The built-in capabilities an agent switches on in its own Build sections (Web search, Web page fetch, Browser),
 * rather than picks as tools.
 *
 * They are stored as they always were, as `system` tool bindings (`toolBindings`), so published versions, export and
 * import, templates and the API read them unchanged. Only the editor files them elsewhere: each has a section of its
 * own, and the Tools section and the tool picker leave them out. Pure, so the browser can use it.
 */

import type { IAgentToolBinding } from '@/lib/database/provider/types.domain';
import { isMediaBinding } from './mediaCapabilities';

export type AgentCapabilityId = 'websearch' | 'webfetch' | 'browser';

export interface AgentCapabilityDef {
    /** The Build section that edits it. */
    id: AgentCapabilityId;
    /** Its system binding: `{ source: 'system', sourceKey, toolNames: [sourceKey], config: { [field]: … } }`. */
    sourceKey: 'web_search' | 'crawler' | 'browser_use';
    /** The config field that names the service it runs on. */
    field: 'providerKey' | 'crawlerKey' | 'browserId';
    /** The binding needs a service picked (web search can leave it to the project's single active instance). */
    serviceRequired: boolean;
}

export const AGENT_CAPABILITIES: readonly AgentCapabilityDef[] = [
    { id: 'websearch', sourceKey: 'web_search', field: 'providerKey', serviceRequired: false },
    { id: 'webfetch', sourceKey: 'crawler', field: 'crawlerKey', serviceRequired: true },
    { id: 'browser', sourceKey: 'browser_use', field: 'browserId', serviceRequired: true },
];

export const capabilityDef = (id: AgentCapabilityId): AgentCapabilityDef =>
    AGENT_CAPABILITIES.find((def) => def.id === id)!;

/** The capability a binding switches on, if it is one. */
export function capabilityOfBinding(binding: Pick<IAgentToolBinding, 'source' | 'sourceKey'> | null | undefined): AgentCapabilityDef | undefined {
    if (!binding || binding.source !== 'system') return undefined;
    return AGENT_CAPABILITIES.find((def) => def.sourceKey === binding.sourceKey);
}

/** A binding that has its own Build section and is not listed under Tools (Media's too: `mediaCapabilities.ts`). */
export const isCapabilityBinding = (binding: Pick<IAgentToolBinding, 'source' | 'sourceKey'> | null | undefined): boolean =>
    Boolean(capabilityOfBinding(binding)) || isMediaBinding(binding);

/** The agent's binding of this capability (the first, should there be more). */
export function capabilityBindingOf(bindings: readonly IAgentToolBinding[] | undefined, id: AgentCapabilityId): IAgentToolBinding | undefined {
    const def = capabilityDef(id);
    return (bindings ?? []).find((binding) => binding?.source === 'system' && binding.sourceKey === def.sourceKey);
}

/**
 * `bindings` with this capability's binding replaced by `next` (or removed when `next` is undefined), every other
 * binding kept in its place. A new binding goes last.
 */
export function withCapabilityBinding(
    bindings: readonly IAgentToolBinding[] | undefined,
    id: AgentCapabilityId,
    next: IAgentToolBinding | undefined,
): IAgentToolBinding[] {
    const def = capabilityDef(id);
    const out: IAgentToolBinding[] = [];
    let placed = false;
    for (const binding of bindings ?? []) {
        if (binding?.source === 'system' && binding.sourceKey === def.sourceKey) {
            if (next && !placed) out.push(next);
            placed = true;
            continue;
        }
        out.push(binding);
    }
    if (next && !placed) out.push(next);
    return out;
}

/** The binding the section stores for these settings: the system tool with its config (empty fields left out). */
export function capabilityBinding(id: AgentCapabilityId, config: Record<string, unknown>): IAgentToolBinding {
    const def = capabilityDef(id);
    const clean = Object.fromEntries(Object.entries(config).filter(([, value]) => value !== undefined && value !== null && value !== ''));
    return {
        source: 'system',
        sourceKey: def.sourceKey,
        toolNames: [def.sourceKey],
        ...(Object.keys(clean).length > 0 ? { config: clean } : {}),
    };
}
