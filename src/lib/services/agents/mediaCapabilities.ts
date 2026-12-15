/**
 * Media: the agent's image tools, in one Build section drawn from one list.
 *
 * Every kind (Image › Generate, Image › Edit…) is an entry of `MEDIA_KINDS`; the Build section, the save check
 * and the runtime read this list, so a new kind is an entry here, its tool and its texts. The models a kind calls are
 * tools of the agent, not its model: each kind picks a model from its Model Hub category.
 *
 * Stored as ONE system binding, like the other built-in capabilities:
 *   { source: 'system', sourceKey: 'media', toolNames: [<the tools of the kinds that are on>],
 *     config: { kinds: { 'image.generate': { modelKey: 'gpt-image-1', settings: { … } } } } }
 * A kind is on when it has an entry (the save check then asks for its model). With no kind on, the binding is
 * removed. Pure, so the browser uses it too.
 */

import type { IAgentToolBinding } from '@/lib/database/provider/types.domain';
import { resolveModelFeature, type ModelFeatureKey } from '@/lib/services/models/modelCapabilities';

export const MEDIA_SOURCE_KEY = 'media';

export type MediaKindId = 'image.generate' | 'image.edit' | 'image.describe';

export type MediaGroup = 'image';

/**
 * What a kind needs from the rest of the agent. Never blocks a save: the section warns, and at run time the tool tells
 * the agent what is missing instead of calling a paid model.
 *  - `bucket`: Files › bucket, where its results are saved;
 *  - `uploads`: Files › Let people attach files, what it reads.
 */
export type MediaRequirement = 'bucket' | 'uploads';

/** What the model list of a kind is narrowed to, beyond its category: a feature, or taking images (a vision model). */
export type MediaModelNeed = ModelFeatureKey | 'input.image';

export type MediaSettingValue = boolean;

/** A switch of a kind. */
export interface MediaSettingDef {
    key: string;
    type: 'switch';
    default: MediaSettingValue;
    /** Only the models with this feature can turn it on. */
    modelFeature?: ModelFeatureKey;
}

export interface MediaKindDef {
    id: MediaKindId;
    group: MediaGroup;
    /** The tool the agent gets. */
    tool: string;
    /** The Model Hub category its model is picked from (`llm` for Describe: a model that takes images). */
    modelCategory: 'image' | 'llm';
    modelNeeds?: MediaModelNeed;
    requires: readonly MediaRequirement[];
    settings: readonly MediaSettingDef[];
    /** The largest file its tool saves, in MB (cut to the platform's upload ceiling). Separate from Files › Largest file. */
    maxFileMb?: number;
}

export const MEDIA_KINDS: readonly MediaKindDef[] = [
    {
        id: 'image.generate',
        group: 'image',
        tool: 'generate_image',
        modelCategory: 'image',
        requires: ['bucket'],
        settings: [],
        maxFileMb: 10,
    },
    {
        id: 'image.edit',
        group: 'image',
        tool: 'edit_image',
        modelCategory: 'image',
        modelNeeds: 'image.supports.edit',
        requires: ['uploads', 'bucket'],
        settings: [
            { key: 'mask', type: 'switch', default: false, modelFeature: 'image.supports.mask' },
        ],
        maxFileMb: 10,
    },
    {
        id: 'image.describe',
        group: 'image',
        tool: 'describe_image',
        modelCategory: 'llm',
        modelNeeds: 'input.image',
        requires: [],
        settings: [],
    },
];

export const MEDIA_GROUPS: readonly MediaGroup[] = ['image'];

const KIND_BY_ID: ReadonlyMap<string, MediaKindDef> = new Map(MEDIA_KINDS.map((kind) => [kind.id, kind]));

export const mediaKindDef = (id: string): MediaKindDef | undefined => KIND_BY_ID.get(id);

/** One kind as stored in the binding. */
export interface MediaKindConfig {
    modelKey?: string;
    settings?: Record<string, MediaSettingValue>;
}

export type MediaKindsConfig = Partial<Record<MediaKindId, MediaKindConfig>>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

export const isMediaBinding = (binding: Pick<IAgentToolBinding, 'source' | 'sourceKey'> | null | undefined): boolean =>
    binding?.source === 'system' && binding.sourceKey === MEDIA_SOURCE_KEY;

/** The agent's Media binding (the first, should there be more). */
export function mediaBindingOf(bindings: readonly IAgentToolBinding[] | undefined): IAgentToolBinding | undefined {
    return (bindings ?? []).find(isMediaBinding);
}

/** The kinds a binding stores, as they are (unknown ids included, for the save check to name). */
export function mediaKindsOf(binding: Pick<IAgentToolBinding, 'config'> | null | undefined): Record<string, MediaKindConfig> {
    const kinds = binding?.config?.kinds;
    return isRecord(kinds) ? kinds as Record<string, MediaKindConfig> : {};
}

/** A kind that has an entry: switched on (whether its model is picked or not). */
export function isMediaKindOn(_def: MediaKindDef, entry: MediaKindConfig | undefined): boolean {
    return isRecord(entry);
}

const pickedModelOf = (entry: MediaKindConfig | undefined): string =>
    typeof entry?.modelKey === 'string' ? entry.modelKey.trim() : '';

/** The kinds that are on in a binding, in list order. */
export function onMediaKinds(binding: Pick<IAgentToolBinding, 'config'> | null | undefined): MediaKindDef[] {
    const kinds = mediaKindsOf(binding);
    return MEDIA_KINDS.filter((def) => isMediaKindOn(def, kinds[def.id]));
}

/** What the agent is given at run time: the kinds that are on and have a model, with that model. */
export function runnableMediaKinds(binding: Pick<IAgentToolBinding, 'config'> | null | undefined): Array<{ def: MediaKindDef; modelKey: string; entry: MediaKindConfig }> {
    const kinds = mediaKindsOf(binding);
    return onMediaKinds(binding)
        .filter((def) => pickedModelOf(kinds[def.id]) !== '')
        .map((def) => ({ def, modelKey: pickedModelOf(kinds[def.id]), entry: kinds[def.id]! }));
}

/** A setting's value: the stored one when it is a boolean, else its default. */
export function mediaSettingValue(def: MediaKindDef, entry: MediaKindConfig | undefined, key: string): MediaSettingValue | undefined {
    const setting = def.settings.find((candidate) => candidate.key === key);
    if (!setting) return undefined;
    const stored = entry?.settings?.[key];
    return typeof stored === 'boolean' ? stored : setting.default;
}

/**
 * The binding for these kinds, or undefined when none gives the agent a tool (the section is then "Not set").
 * `toolNames` follows the kinds that are on; settings equal to their default are not stored.
 */
export function mediaBinding(kinds: MediaKindsConfig): IAgentToolBinding | undefined {
    const stored: Record<string, MediaKindConfig> = {};
    const toolNames: string[] = [];
    for (const def of MEDIA_KINDS) {
        const entry = kinds[def.id];
        if (!entry) continue;
        const settings = Object.fromEntries(Object.entries(entry.settings ?? {}).filter(([key, value]) => {
            const setting = def.settings.find((candidate) => candidate.key === key);
            return setting !== undefined && value !== undefined && value !== null && value !== setting.default;
        }));
        toolNames.push(def.tool);
        const modelKey = pickedModelOf(entry);
        stored[def.id] = {
            ...(modelKey ? { modelKey } : {}),
            ...(Object.keys(settings).length > 0 ? { settings } : {}),
        };
    }
    if (toolNames.length === 0) return undefined;
    return { source: 'system', sourceKey: MEDIA_SOURCE_KEY, toolNames, config: { kinds: stored } };
}

/** `bindings` with the Media binding replaced by `next` (removed when undefined), the others kept in place. */
export function withMediaBinding(bindings: readonly IAgentToolBinding[] | undefined, next: IAgentToolBinding | undefined): IAgentToolBinding[] {
    const out: IAgentToolBinding[] = [];
    let placed = false;
    for (const binding of bindings ?? []) {
        if (isMediaBinding(binding)) {
            if (next && !placed) out.push(next);
            placed = true;
            continue;
        }
        out.push(binding);
    }
    if (next && !placed) out.push(next);
    return out;
}

/** The rest of the agent, as far as the requirements look at it. */
export interface MediaRequirementFacts {
    hasBucket: boolean;
    uploads: boolean;
    /** Every model the agent can answer with takes images (`everyModelSeesImages`); Describe is then not needed. */
    agentModelSeesImages: boolean;
}

/**
 * Whether every model the agent can answer with (its model and the additional ones a person can pick) takes images.
 * One that does not is reason enough for Describe: the run uses it for the model that answers (`mediaTools.ts`).
 * A model whose inputs are not known yet (the list is loading) counts as seeing.
 */
export function everyModelSeesImages(modelKeys: readonly string[], inputModalitiesOf: (key: string) => readonly string[] | undefined): boolean {
    return modelKeys.every((key) => inputModalitiesOf(key)?.includes('image') ?? true);
}

export function mediaRequirementMet(requirement: MediaRequirement, facts: Pick<MediaRequirementFacts, 'hasBucket' | 'uploads'>): boolean {
    return requirement === 'bucket' ? facts.hasBucket : facts.uploads;
}

/** A kind that is on saves what it makes in the Files bucket. */
export function mediaUsesBucket(binding: Pick<IAgentToolBinding, 'config'> | null | undefined): boolean {
    return onMediaKinds(binding).some((def) => def.requires.includes('bucket'));
}

/** The largest result file a kind saves, in bytes: its own limit, cut to the platform's upload ceiling. */
export function mediaMaxFileBytes(def: MediaKindDef, uploadCeilingMb: number): number {
    const mb = Math.min(def.maxFileMb ?? uploadCeilingMb, uploadCeilingMb);
    return Math.floor(mb * 1024 * 1024);
}

/** A model as the kinds look at it: the server's record or the model list's row. */
export interface MediaModelFacts {
    key: string;
    category: string;
    /** What it takes (`resolveModelCapabilities(model).inputModalities`). */
    inputModalities: readonly string[];
    metadata?: Record<string, unknown>;
}

/**
 * Why this model cannot serve this kind, or null when it can: its category, then what the kind needs of it (a feature of
 * the model or its provider, or taking images). `providerFlags` are the provider driver's capability flags.
 */
export function mediaModelProblem(def: MediaKindDef, model: MediaModelFacts, providerFlags: Record<string, unknown> | null | undefined): string | null {
    if (def.modelCategory && model.category !== def.modelCategory) {
        return `Model "${model.key}" is a ${model.category} model; ${def.id} needs a ${def.modelCategory} model`;
    }
    if (def.modelNeeds === 'input.image') {
        return model.inputModalities.includes('image') ? null : `Model "${model.key}" does not take images`;
    }
    if (def.modelNeeds && resolveModelFeature(model, providerFlags, def.modelNeeds) !== true) {
        return `Model "${model.key}" cannot do ${def.modelNeeds}`;
    }
    return null;
}

/** A setting whose model feature the picked model lacks: it stays off whatever is stored. */
export function mediaSettingSupported(setting: MediaSettingDef, model: MediaModelFacts | null, providerFlags: Record<string, unknown> | null | undefined): boolean {
    if (!setting.modelFeature) return true;
    return Boolean(model) && resolveModelFeature(model, providerFlags, setting.modelFeature) === true;
}

export interface MediaShapeIssue {
    field: string;
    message: string;
}

/**
 * The checks a Media binding passes before it is saved, without the database: known kinds, a model for each kind that
 * is on, known switches that are true or false.
 * `field` is the binding's path (`toolBindings[2]`).
 */
export function checkMediaBindingShape(field: string, binding: Pick<IAgentToolBinding, 'config' | 'toolNames'>): MediaShapeIssue[] {
    const issues: MediaShapeIssue[] = [];
    const raw = binding.config?.kinds;
    if (!isRecord(raw)) return [{ field: `${field}.config.kinds`, message: 'must be an object of media kinds' }];
    for (const [id, entry] of Object.entries(raw)) {
        const at = `${field}.config.kinds.${id}`;
        const def = mediaKindDef(id);
        if (!def) {
            issues.push({ field: at, message: `Unknown media kind "${id}" (one of ${MEDIA_KINDS.map((kind) => kind.id).join(', ')})` });
            continue;
        }
        if (!isRecord(entry)) {
            issues.push({ field: at, message: 'must be an object' });
            continue;
        }
        if (typeof entry.modelKey !== 'string' || entry.modelKey.trim() === '') {
            issues.push({ field: `${at}.modelKey`, message: entry.modelKey === undefined || typeof entry.modelKey === 'string' ? `Pick a model for ${id}` : 'must be a model key' });
        }
        if (entry.settings === undefined) continue;
        if (!isRecord(entry.settings)) {
            issues.push({ field: `${at}.settings`, message: 'must be an object' });
            continue;
        }
        for (const [key, value] of Object.entries(entry.settings)) {
            const setting = def.settings.find((candidate) => candidate.key === key);
            const settingField = `${at}.settings.${key}`;
            if (!setting) {
                issues.push({ field: settingField, message: `"${id}" has no setting "${key}"` });
            } else if (typeof value !== 'boolean') {
                issues.push({ field: settingField, message: 'must be true or false' });
            }
        }
    }
    const expected = onMediaKinds(binding).map((def) => def.tool);
    const names = Array.isArray(binding.toolNames) ? binding.toolNames : [];
    if (names.length !== expected.length || names.some((name) => !expected.includes(name))) {
        issues.push({ field: `${field}.toolNames`, message: `must be the tools of the kinds that are on: ${expected.join(', ') || '(none)'}` });
    }
    return issues;
}
