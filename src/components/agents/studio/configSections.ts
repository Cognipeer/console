/**
 * Which Configure section owns which config keys — used to tell a reviewer
 * which sections of the saved draft differ from the published version.
 *
 * Compared on the saved agent (not the unsaved form): "changed" here means
 * "publishing would change this", the question someone asks before pressing
 * Publish. Both sides come from redacted API responses, so masked secrets
 * compare equal to themselves and never leak a false "changed".
 */

import { AGENT_CAPABILITIES, isCapabilityBinding, type AgentCapabilityId } from '@/lib/services/agents/agentCapabilities';
import { isMediaBinding } from '@/lib/services/agents/mediaCapabilities';
import { withoutRetiredAgentConfigFields } from '@/lib/services/agents/retiredAgentConfig';

/** The section headings as Build shows them. */
export const CONFIG_SECTION_TITLES: Record<string, string> = {
    basic: 'General',
    prompt: 'Prompt',
    websearch: 'Web search',
    webfetch: 'Web page fetch',
    browser: 'Browser',
    media: 'Media',
    tools: 'Tools',
    subagents: 'Delegation',
    skills: 'Skills',
    memory: 'Memory',
    sandbox: 'Sandbox',
    callback: 'Callback & budget',
    files: 'Files',
    canvas: 'Canvas',
    // A product name, the same in every language.
    cowork: 'Cowork',
    hitl: 'Approvals & questions',
    session: 'Session',
    clienttools: 'Client tools',
    advanced: 'Runtime',
    variables: 'Variables',
    output: 'Structured output',
};

/**
 * Sections whose heading is translated: the message key under `agents`. The
 * rest of the headings are English until their sections are localized.
 */
export const CONFIG_SECTION_TITLE_KEYS: Record<string, string> = {
    websearch: 'capabilities.websearch.title',
    webfetch: 'capabilities.webfetch.title',
    browser: 'capabilities.browser.title',
    media: 'media.title',
    tools: 'config.tools',
    callback: 'runSettings.sectionTitle',
    files: 'attachments.sectionTitle',
    canvas: 'canvas.title',
    hitl: 'hitl.sectionTitle',
    session: 'sessionSettings.sectionTitle',
    clienttools: 'clientTools.sectionTitle',
    variables: 'variables.sectionTitle',
};

/** A section's heading in the viewer's language — `translate` is `useTranslations('agents')`. */
export function configSectionTitle(id: string, translate: (key: string) => string): string {
    const key = CONFIG_SECTION_TITLE_KEYS[id];
    return key ? translate(key) : CONFIG_SECTION_TITLES[id] ?? id;
}

export const CONFIG_SECTION_KEYS: Record<string, string[]> = {
    // `knowledgeBindings` / `knowledgeToolMode` replaced `knowledgeEngineKey` (which a save now clears): without them a
    // knowledge base attached or removed since the published version did not count as a change.
    basic: ['modelKey', 'reasoningEffort', 'reasoningBudgetTokens', 'showReasoning', 'citations', 'additionalModels', 'knowledgeEngineKey', 'knowledgeBindings', 'knowledgeToolMode', 'guardrails', 'inputGuardrailKey', 'outputGuardrailKey', 'piiProtection'],
    prompt: ['systemPrompt', 'promptKey', 'promptVariables'],
    // The built-in capabilities are system tool bindings: each section owns its own binding (see `sectionValues`),
    // Tools owns the rest.
    websearch: ['toolBindings'],
    webfetch: ['toolBindings'],
    browser: ['toolBindings'],
    media: ['toolBindings'],
    tools: ['toolBindings'],
    subagents: ['subagents', 'subagentPolicy'],
    skills: ['skills', 'skillPolicy'],
    memory: ['memory'],
    sandbox: ['sandbox'],
    callback: ['callback', 'budget'],
    files: ['attachments'],
    canvas: ['canvas'],
    cowork: ['cowork'],
    hitl: ['humanInTheLoop'],
    // Absent = one session per conversation (the behaviour before rooms). `busy` is edited in the same section.
    session: ['session', 'busy'],
    // Where the client tools are offered is part of the section: without it an edit there read as "saved" and a
    // surface changed since the published version did not count as a change.
    clienttools: ['clientTools', 'clientToolSurfaces'],
    advanced: ['runtime', 'reminders', 'maxTokens'],
    variables: ['variables'],
    output: ['structuredOutput'],
};

/** JSON with sorted keys, and `undefined` / `null` / empty containers treated as absent. */
function canonical(value: unknown): string {
    const normalise = (input: unknown): unknown => {
        if (input === null || input === undefined) return undefined;
        if (Array.isArray(input)) {
            const items = input.map(normalise);
            return items.length === 0 ? undefined : items;
        }
        if (typeof input === 'object') {
            const entries = Object.keys(input as Record<string, unknown>)
                .sort()
                .map((key) => [key, normalise((input as Record<string, unknown>)[key])] as const)
                .filter(([, v]) => v !== undefined);
            return entries.length === 0 ? undefined : Object.fromEntries(entries);
        }
        return input;
    };
    return JSON.stringify(normalise(value) ?? null);
}

/** The capability a section switches on, for the sections that edit one system binding. */
const SECTION_CAPABILITY: Record<string, AgentCapabilityId> = Object.fromEntries(AGENT_CAPABILITIES.map((def) => [def.id, def.id]));
const CAPABILITY_SOURCE_KEY: Record<string, string> = Object.fromEntries(AGENT_CAPABILITIES.map((def) => [def.id, def.sourceKey]));

/**
 * The part of `config` a section owns. `toolBindings` is shared: a built-in capability section owns its own system
 * binding, Tools owns every other binding.
 */
function sectionValues(section: string, config: Record<string, unknown> | null | undefined): Record<string, unknown> {
    const keys = CONFIG_SECTION_KEYS[section] ?? [];
    const values: Record<string, unknown> = Object.fromEntries(keys.map((key) => [key, config?.[key]]));
    if (keys.includes('toolBindings')) {
        const bindings = Array.isArray(values.toolBindings) ? values.toolBindings as Array<{ source?: string; sourceKey?: string }> : [];
        const capability = SECTION_CAPABILITY[section];
        values.toolBindings = section === 'media'
            ? bindings.filter((binding) => isMediaBinding(binding as { source: 'system'; sourceKey: string }))
            : capability
                ? bindings.filter((binding) => binding?.source === 'system' && binding.sourceKey === CAPABILITY_SOURCE_KEY[capability])
                : bindings.filter((binding) => !isCapabilityBinding(binding as { source: 'system'; sourceKey: string }));
    }
    return values;
}

/**
 * How Build lists its sections: the order on the page and the groups of its section index. What an agent is
 * comes first, then what it can do on its own (the built-in capabilities), then what is connected to it (tools and
 * extensions), then how it behaves.
 */
export const BUILD_SECTION_GROUPS: ReadonlyArray<{ id: 'essentials' | 'capabilities' | 'extensions' | 'behavior'; sections: readonly string[] }> = [
    { id: 'essentials', sections: ['basic', 'prompt', 'variables'] },
    { id: 'capabilities', sections: ['websearch', 'webfetch', 'browser', 'media', 'sandbox', 'memory', 'files', 'canvas', 'cowork'] },
    { id: 'extensions', sections: ['tools', 'skills', 'subagents', 'clienttools'] },
    { id: 'behavior', sections: ['hitl', 'session', 'callback', 'output', 'advanced'] },
];

export const BUILD_SECTION_ORDER: readonly string[] = BUILD_SECTION_GROUPS.flatMap((group) => group.sections);

/**
 * Sections that are one line ("Not set · Set up") while the agent does not use them. Not General or Prompt (every
 * agent has them), not Approvals & questions (absent means tool approval is ON), not Runtime (its fields are
 * defaults that apply either way) and not Canvas (one switch, and whether the package has canvases at all, in view).
 */
export const COLLAPSIBLE_WHEN_UNSET: ReadonlySet<string> = new Set([
    'websearch', 'webfetch', 'browser', 'media',
    'subagents', 'skills', 'memory', 'files', 'sandbox', 'clienttools', 'callback', 'variables', 'output', 'session',
]);

/** Of the sections that can fold, those whose keys are all absent (or empty) in `config`. */
export function unsetConfigSections(config: Record<string, unknown> | undefined): Set<string> {
    const unset = new Set<string>();
    for (const section of COLLAPSIBLE_WHEN_UNSET) {
        if (canonical(sectionValues(section, config)) === 'null') unset.add(section);
    }
    return unset;
}

/**
 * Section ids whose keys differ between `draft` and `published`. With no
 * published version there is nothing to differ from, so nothing is flagged.
 */
export function changedConfigSections(
    draft: Record<string, unknown> | undefined,
    published: Record<string, unknown> | null | undefined,
): Set<string> {
    const changed = new Set<string>();
    if (!draft || !published) return changed;
    // (a field the agent no longer has never makes a section differ: a version published while it existed still holds it)
    const saved = withoutRetiredAgentConfigFields(draft);
    const live = withoutRetiredAgentConfigFields(published);
    for (const section of Object.keys(CONFIG_SECTION_KEYS)) {
        if (canonical(sectionValues(section, saved)) !== canonical(sectionValues(section, live))) changed.add(section);
    }
    return changed;
}
