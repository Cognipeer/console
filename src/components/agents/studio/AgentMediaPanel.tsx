'use client';

/**
 * Build › Media: the agent's image tools, drawn row by row from the kind list
 * (`mediaCapabilities.ts`); nothing here is written for one kind. Each row is a kind: a switch, the Model Hub model it
 * calls, its settings, and what it needs from the rest of the agent. A need that is not met is a warning, never a
 * refusal: the agent can be saved, and its tool says what is missing at run time.
 *
 * What it edits is the agent's one `media` system binding (switching every kind off removes it). A kind's model and
 * settings are remembered while the page is open, so switching it back on restores them.
 */

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Alert, Anchor, Badge, Group, Paper, Select, Stack, Switch, Text } from '@mantine/core';
import { IconAlertTriangle, IconInfoCircle } from '@tabler/icons-react';
import type { IAgentToolBinding } from '@/lib/database/provider/types.domain';
import { apiGet } from '@/lib/api/client';
import { useTranslations } from '@/lib/i18n';
import {
    MEDIA_GROUPS,
    MEDIA_KINDS,
    isMediaKindOn,
    mediaBinding,
    mediaKindsOf,
    mediaModelProblem,
    mediaRequirementMet,
    mediaSettingSupported,
    mediaSettingValue,
    type MediaKindConfig,
    type MediaKindDef,
    type MediaKindsConfig,
    type MediaModelFacts,
    type MediaRequirement,
    type MediaRequirementFacts,
    type MediaSettingDef,
    type MediaSettingValue,
} from '@/lib/services/agents/mediaCapabilities';

/** A Model Hub model as the rows pick it. */
export interface MediaModelOption extends MediaModelFacts {
    name: string;
    /** Its provider driver's capability flags. */
    flags: Record<string, unknown>;
}

export interface MediaModels {
    loaded: boolean;
    failed: boolean;
    models: MediaModelOption[];
}

interface ListedModel {
    key: string;
    name?: string;
    category: string;
    providerKey?: string;
    metadata?: Record<string, unknown>;
    capabilities?: { inputModalities?: string[] } | null;
    unavailable?: boolean;
}

/** Every model of the project with its provider's flags, loaded once for the page. */
export function useMediaModels(enabled = true): MediaModels {
    const [state, setState] = useState<MediaModels>({ loaded: false, failed: false, models: [] });
    useEffect(() => {
        if (!enabled) return undefined;
        let cancelled = false;
        void (async () => {
            try {
                const body = await apiGet<{ models?: ListedModel[]; providers?: Array<{ key: string; driverCapabilities?: Record<string, unknown> }> }>(
                    '/api/models?includeProviders=true',
                );
                if (cancelled) return;
                const flags = new Map((body?.providers ?? []).map((provider) => [provider.key, provider.driverCapabilities ?? {}]));
                setState({
                    loaded: true,
                    failed: false,
                    models: (body?.models ?? []).filter((model) => !model.unavailable).map((model) => ({
                        key: model.key,
                        name: model.name || model.key,
                        category: model.category,
                        inputModalities: model.capabilities?.inputModalities ?? [],
                        ...(model.metadata ? { metadata: model.metadata } : {}),
                        flags: flags.get(model.providerKey ?? '') ?? {},
                    })),
                });
            } catch {
                if (!cancelled) setState({ loaded: true, failed: true, models: [] });
            }
        })();
        return () => { cancelled = true; };
    }, [enabled]);
    return state;
}

/** The section's badge: how many of the kinds are on. */
export function mediaBadgeCounts(binding: IAgentToolBinding | undefined): { on: number; total: number } {
    const kinds = mediaKindsOf(binding);
    return { on: MEDIA_KINDS.filter((def) => isMediaKindOn(def, kinds[def.id])).length, total: MEDIA_KINDS.length };
}

const REQUIREMENT_SECTION: Record<MediaRequirement, string> = {
    bucket: 'files',
    uploads: 'files',
};

export interface AgentMediaPanelProps {
    binding: IAgentToolBinding | undefined;
    onChange: (next: IAgentToolBinding | undefined) => void;
    models: MediaModels;
    facts: MediaRequirementFacts;
    readOnly?: boolean;
    onGoToSection?: (section: string) => void;
}

export default function AgentMediaPanel({ binding, onChange, models, facts, readOnly = false, onGoToSection }: AgentMediaPanelProps) {
    const t = useTranslations('agents.media');
    const kinds = mediaKindsOf(binding) as MediaKindsConfig;
    // What a kind had while it was on: switching it on again brings it back.
    const remembered = useRef<MediaKindsConfig>({});

    const update = (id: string, entry: MediaKindConfig | undefined) => {
        const current = kinds[id as keyof MediaKindsConfig];
        if (!entry && current) remembered.current[id as keyof MediaKindsConfig] = current;
        const next: MediaKindsConfig = { ...kinds };
        if (entry) next[id as keyof MediaKindsConfig] = entry;
        else delete next[id as keyof MediaKindsConfig];
        onChange(mediaBinding(next));
    };

    const modelsFor = (def: MediaKindDef) =>
        models.models.filter((model) => mediaModelProblem(def, model, model.flags) === null);

    const kindTitle = (def: MediaKindDef) => `${t(`groups.${def.group}`)} › ${t(`kinds.${def.id}.title`)}`;

    const renderSetting = (def: MediaKindDef, entry: MediaKindConfig | undefined, setting: MediaSettingDef, picked: MediaModelOption | null, disabled: boolean) => {
        const base = `kinds.${def.id}.settings.${setting.key}`;
        const value = mediaSettingValue(def, entry, setting.key);
        const put = (next: MediaSettingValue | undefined) =>
            update(def.id, { ...entry, settings: { ...(entry?.settings ?? {}), ...(next === undefined ? {} : { [setting.key]: next }) } });
        const describe = (extra?: string) => {
            const text = t(`${base}.description`);
            const own = text === `agents.media.${base}.description` ? '' : text;
            return [own, extra].filter(Boolean).join(' ') || undefined;
        };
        const supported = mediaSettingSupported(setting, picked, picked?.flags);
        const why = !supported ? (picked ? t('modelCannot') : t('pickModelFirst')) : undefined;
        return (
            <Switch
                key={setting.key}
                label={t(`${base}.label`)}
                description={describe(why)}
                checked={Boolean(value) && supported}
                onChange={(event) => put(event.currentTarget.checked)}
                disabled={disabled || !supported}
            />
        );
    };

    const renderRow = (def: MediaKindDef) => {
        const entry = kinds[def.id];
        const on = isMediaKindOn(def, entry);
        const offered = modelsFor(def);
        const pickedKey = entry?.modelKey ?? '';
        const picked = models.models.find((model) => model.key === pickedKey) ?? null;
        const pickedFits = picked ? offered.some((model) => model.key === picked.key) : false;
        const noModels = models.loaded && !models.failed && offered.length === 0;
        // Describe only stands in for a model that cannot see: with one that can, it is not used (`mediaTools.ts`).
        const notNeeded = def.id === 'image.describe' && facts.agentModelSeesImages;
        const category = t(`categories.${def.modelCategory}`);

        const toggle = (next: boolean) => {
            if (!next) {
                update(def.id, undefined);
                return;
            }
            const restored: MediaKindConfig = { ...(remembered.current[def.id] ?? {}) };
            // Nothing to remember yet: the only model there is is the obvious pick.
            if (!restored.modelKey && offered.length === 1) restored.modelKey = offered[0]!.key;
            update(def.id, restored);
        };

        const requirementBadges = def.requires.map((requirement) => {
            const met = mediaRequirementMet(requirement, facts);
            return (
                <Badge
                    key={requirement}
                    size="xs"
                    variant="light"
                    color={met ? 'teal' : 'orange'}
                    title={`${t(`requirements.${requirement}`)} — ${met ? t('requirements.met') : t('requirements.notMet')}`}
                >
                    {met ? '✓' : '!'} {t(`requirements.${requirement}`)}
                </Badge>
            );
        });

        const warnings: Array<{ key: string; title: string; text: string; section: string; link: string }> = [];
        if (on) {
            for (const requirement of def.requires) {
                if (mediaRequirementMet(requirement, facts)) continue;
                warnings.push({
                    key: requirement,
                    title: t(`warnings.${requirement}.title`),
                    text: t(`warnings.${requirement}.text`),
                    section: REQUIREMENT_SECTION[requirement],
                    link: t(`warnings.${requirement}.link`),
                });
            }
        }

        return (
            <Paper key={def.id} withBorder radius="md" p="md" id={`media-${def.id.replace('.', '-')}`} data-testid={`agent-media-${def.id}`}>
                <Group justify="space-between" align="flex-start" wrap="nowrap" gap="md">
                    <Stack gap={4} style={{ flex: 1 }}>
                        <Group gap={6}>
                            <Text size="sm" fw={600}>{t(`kinds.${def.id}.title`)}</Text>
                            {requirementBadges}
                        </Group>
                        <Text size="xs" c="dimmed">{t(`kinds.${def.id}.description`)}</Text>
                    </Stack>
                    <Switch
                        aria-label={kindTitle(def)}
                        checked={on}
                        onChange={(event) => toggle(event.currentTarget.checked)}
                        disabled={readOnly || (!on && (noModels || notNeeded))}
                        data-testid={`agent-media-${def.id}-switch`}
                    />
                </Group>

                {notNeeded ? (
                    <Text size="xs" c="dimmed" mt="xs" data-testid="agent-media-describe-not-needed">{t('describeNotNeeded')}</Text>
                ) : null}

                {noModels && !on && !notNeeded ? (
                    <Alert variant="light" color="gray" icon={<IconInfoCircle size={16} />} mt="sm">
                        <Text size="sm">
                            {t('model.empty', { category })}{' '}
                            <Anchor component={Link} href="/dashboard/models" size="sm">{t('model.emptyLink')} ↗</Anchor>
                        </Text>
                    </Alert>
                ) : null}

                {on ? (
                    <Stack gap="sm" mt="md">
                        <Select
                            label={t(`model.label.${def.modelCategory}`)}
                            description={def.modelNeeds === 'input.image'
                                ? t('model.hintVision')
                                : t(def.modelNeeds ? 'model.hintNeeds' : 'model.hint', { category })}
                            placeholder={models.loaded ? t('model.placeholder') : t('loading')}
                            withAsterisk
                            data={[
                                ...offered.map((model) => ({ value: model.key, label: `${model.name} (${model.key})` })),
                                // The stored pick even when it no longer fits: it is what the agent has.
                                ...(pickedKey && !pickedFits ? [{ value: pickedKey, label: picked ? `${picked.name} (${picked.key})` : pickedKey }] : []),
                            ]}
                            value={pickedKey || null}
                            onChange={(next) => update(def.id, { ...entry, ...(next ? { modelKey: next } : { modelKey: undefined }) })}
                            error={!pickedKey ? t('model.required') : pickedKey && models.loaded && !models.failed && !pickedFits ? t('model.unavailable') : undefined}
                            disabled={readOnly}
                            searchable
                            maw={420}
                        />
                        {def.settings.map((setting) => renderSetting(def, entry, setting, picked, readOnly))}
                        {warnings.map((warning) => (
                            <Alert key={warning.key} variant="light" color="yellow" icon={<IconAlertTriangle size={16} />} title={warning.title}>
                                <Text size="sm">
                                    {warning.text}{' '}
                                    {onGoToSection ? (
                                        <Anchor component="button" type="button" size="sm" onClick={() => onGoToSection(warning.section)}>
                                            {warning.link}
                                        </Anchor>
                                    ) : null}
                                </Text>
                            </Alert>
                        ))}
                        {def.maxFileMb ? (
                            <Text size="xs" c="dimmed">{t('sizeNote', { mb: def.maxFileMb })}</Text>
                        ) : null}
                    </Stack>
                ) : null}
            </Paper>
        );
    };

    return (
        <Stack gap="lg" data-testid="agent-media">
            {models.failed ? (
                <Alert variant="light" color="red" icon={<IconAlertTriangle size={16} />}>
                    <Text size="sm">{t('loadFailed')}</Text>
                </Alert>
            ) : null}
            {MEDIA_GROUPS.map((group) => (
                <Stack key={group} gap="xs">
                    <Text size="xs" fw={600} c="dimmed" tt="uppercase">{t(`groups.${group}`)}</Text>
                    {MEDIA_KINDS.filter((def) => def.group === group).map(renderRow)}
                </Stack>
            ))}
        </Stack>
    );
}
