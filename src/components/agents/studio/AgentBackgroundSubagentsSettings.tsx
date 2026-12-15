'use client';

/**
 * Background sub-agents — when the agent hands work to one of its sub-agents (inline or another agent), the sub-agent
 * works in the background and its result comes back into the same session as a message; the model is not asked to
 * choose. Over the limits a sub-agent works in the turn, as without the setting. Off by default; one quiet header row
 * until the switch is turned on.
 */

import { Box, Group, NumberInput, Paper, SimpleGrid, Stack, Switch, Text, Textarea } from '@mantine/core';
import type { IAgentBackgroundSubagentsConfig } from '@/lib/database/provider/types.domain';
import {
    BACKGROUND_SUBAGENTS_DEFAULTS,
    BACKGROUND_SUBAGENTS_INSTRUCTIONS_MAX_CHARS,
    BACKGROUND_SUBAGENTS_PLATFORM_DEFAULTS,
} from '@/lib/services/agents/agentBackgroundSubagentsConfig';
import { useTranslations } from '@/lib/i18n';

export interface AgentBackgroundSubagentsSettingsProps {
    value: IAgentBackgroundSubagentsConfig | undefined;
    onChange: (next: IAgentBackgroundSubagentsConfig | undefined) => void;
    /** The agent has at least one enabled sub-agent (inline or ref) to hand work to. */
    hasSubagents: boolean;
}

/** The config with `patch` applied, dropping empty fields; undefined when nothing is left. */
export function patchBackgroundSubagents(
    value: IAgentBackgroundSubagentsConfig | undefined,
    patch: Partial<IAgentBackgroundSubagentsConfig>,
): IAgentBackgroundSubagentsConfig | undefined {
    const next: Record<string, unknown> = { ...value, ...patch };
    for (const key of Object.keys(next)) {
        if (next[key] === undefined || next[key] === '' || (typeof next[key] === 'number' && Number.isNaN(next[key]))) delete next[key];
    }
    return Object.keys(next).length > 0 ? (next as IAgentBackgroundSubagentsConfig) : undefined;
}

export default function AgentBackgroundSubagentsSettings({ value, onChange, hasSubagents }: AgentBackgroundSubagentsSettingsProps) {
    const t = useTranslations('agents.backgroundSubagents');
    const enabled = value?.enabled === true;
    const set = (patch: Partial<IAgentBackgroundSubagentsConfig>) => onChange(patchBackgroundSubagents(value, patch));
    const number = (v: string | number) => (typeof v === 'number' ? v : undefined);

    return (
        <Paper withBorder radius="md" p="md" data-testid="background-subagents-settings">
            <Group justify="space-between" align="flex-start" wrap="nowrap">
                <Box>
                    <Text fw={600} size="sm">{t('title')}</Text>
                    <Text size="xs" c="dimmed">{t('description')}</Text>
                </Box>
                <Switch
                    checked={enabled}
                    onChange={(event) => set({ enabled: event.currentTarget.checked ? true : undefined })}
                    aria-label={t('title')}
                    data-testid="background-subagents-switch"
                />
            </Group>
            {enabled ? (
                <Stack gap="sm" mt="md">
                    {!hasSubagents ? <Text size="xs" c="orange" data-testid="background-subagents-none">{t('noSubagents')}</Text> : null}
                    <Text size="xs" c="dimmed">{t('limitsNote')}</Text>
                    <Text size="xs" c="dimmed">{t('approvalsNote')}</Text>
                    <SimpleGrid cols={{ base: 1, sm: 2 }}>
                        <NumberInput
                            label={t('maxConcurrent')}
                            description={t('limitHint', { limit: BACKGROUND_SUBAGENTS_PLATFORM_DEFAULTS.maxConcurrent })}
                            placeholder={String(BACKGROUND_SUBAGENTS_DEFAULTS.maxConcurrent)}
                            min={1}
                            max={50}
                            allowDecimal={false}
                            value={value?.maxConcurrent ?? ''}
                            onChange={(v) => set({ maxConcurrent: number(v) })}
                        />
                        <NumberInput
                            label={t('maxPerSession')}
                            description={t('limitHint', { limit: BACKGROUND_SUBAGENTS_PLATFORM_DEFAULTS.maxPerSession })}
                            placeholder={String(BACKGROUND_SUBAGENTS_DEFAULTS.maxPerSession)}
                            min={1}
                            max={500}
                            allowDecimal={false}
                            value={value?.maxPerSession ?? ''}
                            onChange={(v) => set({ maxPerSession: number(v) })}
                        />
                    </SimpleGrid>
                    <Textarea
                        label={t('instructions')}
                        description={t('instructionsHint')}
                        autosize
                        minRows={2}
                        maxLength={BACKGROUND_SUBAGENTS_INSTRUCTIONS_MAX_CHARS}
                        value={value?.instructions ?? ''}
                        onChange={(event) => set({ instructions: event.currentTarget.value })}
                    />
                </Stack>
            ) : null}
        </Paper>
    );
}
