'use client';

/**
 * General → Show sources: how an answer shows the sources it relied on (`config.citations`, see `citationSettings.ts`).
 *
 * Off; the sources the model cites (`[n]` markers, what agents had first); or the sources the turn's tools retrieved,
 * listed as they came back. The retrieved mode offers a checkbox for each kind of source this agent can return (a
 * knowledge base, web search, web page fetch, MCP resource links) and nothing for what it does not use.
 */

import { Checkbox, Group, NumberInput, Radio, SimpleGrid, Stack, Text } from '@mantine/core';
import type { AgentRetrievedSourceFrom } from '@/lib/database/provider/types.domain';
import { useTranslations } from '@/lib/i18n';
import {
    DEFAULT_MAX_PER_SOURCE,
    MAX_PER_SOURCE_LIMIT,
    RETRIEVED_SOURCE_FROM,
    type CitationMode,
    type CitationSettings,
} from '@/lib/services/agents/citationSettings';

export interface AgentCitationSettingsProps {
    value: CitationSettings;
    onChange: (next: CitationSettings) => void;
    /** The kinds of source this agent can return (what it has switched on or attached). */
    available: Record<AgentRetrievedSourceFrom, boolean>;
    readOnly?: boolean;
}

const MODES: CitationMode[] = ['off', 'cited', 'retrieved'];

const MODE_KEYS: Record<CitationMode, { label: string; hint: string }> = {
    off: { label: 'config.citationModeOff', hint: 'config.citationModeOffHint' },
    cited: { label: 'config.citationModeCited', hint: 'config.citationModeCitedHint' },
    retrieved: { label: 'config.citationModeRetrieved', hint: 'config.citationModeRetrievedHint' },
};

const SOURCE_KEYS: Record<AgentRetrievedSourceFrom, { label: string; hint: string }> = {
    knowledge: { label: 'config.citationIncludeKnowledge', hint: 'config.citationIncludeKnowledgeHint' },
    web_search: { label: 'config.citationIncludeWebSearch', hint: 'config.citationIncludeWebSearchHint' },
    web_fetch: { label: 'config.citationIncludeWebFetch', hint: 'config.citationIncludeWebFetchHint' },
    mcp: { label: 'config.citationIncludeMcp', hint: 'config.citationIncludeMcpHint' },
};

export default function AgentCitationSettings({ value, onChange, available, readOnly = false }: AgentCitationSettingsProps) {
    const t = useTranslations('agents');
    const offered = RETRIEVED_SOURCE_FROM.filter((from) => available[from]);
    const patch = (next: Partial<CitationSettings>) => onChange({ ...value, ...next });
    const toggleSource = (from: AgentRetrievedSourceFrom, on: boolean) => {
        const include = on ? [...new Set([...value.include, from])] : value.include.filter((item) => item !== from);
        patch({ include: RETRIEVED_SOURCE_FROM.filter((item) => include.includes(item)) });
    };

    return (
        <Stack gap="sm" data-testid="agent-citations">
            <Text size="xs" c="dimmed">{t('config.citationsDescription')}</Text>
            <SimpleGrid cols={{ base: 1, sm: 3 }} spacing="xs">
                {MODES.map((mode) => {
                    const checked = value.mode === mode;
                    return (
                        <Radio.Card
                            key={mode}
                            name="agent-citation-mode"
                            checked={checked}
                            radius="md"
                            p="sm"
                            disabled={readOnly}
                            onClick={() => { if (!readOnly) patch({ mode }); }}
                            data-testid={`agent-citations-mode-${mode}`}
                            style={{
                                borderColor: checked ? 'var(--ds-accent)' : 'var(--ds-border-soft)',
                                background: checked ? 'var(--ds-accent-soft)' : 'var(--ds-surface-raised)',
                            }}
                        >
                            <Group wrap="nowrap" align="flex-start" gap="sm">
                                <Radio.Indicator checked={checked} mt={2} />
                                <Stack gap={2}>
                                    <Text size="sm" fw={600}>{t(MODE_KEYS[mode].label)}</Text>
                                    <Text size="xs" c="dimmed">{t(MODE_KEYS[mode].hint)}</Text>
                                </Stack>
                            </Group>
                        </Radio.Card>
                    );
                })}
            </SimpleGrid>

            {value.mode === 'retrieved' ? (
                <Stack gap="sm" pl="md" style={{ borderLeft: '3px solid var(--ds-border-soft)' }} data-testid="agent-citations-retrieved">
                    <Stack gap={6}>
                        <Text size="sm" fw={600}>{t('config.citationInclude')}</Text>
                        {offered.length === 0 ? (
                            <Text size="xs" c="dimmed" fs="italic">{t('config.citationIncludeNone')}</Text>
                        ) : (
                            offered.map((from) => (
                                <Checkbox
                                    key={from}
                                    checked={value.include.includes(from)}
                                    onChange={(event) => toggleSource(from, event.currentTarget.checked)}
                                    disabled={readOnly}
                                    label={(
                                        <Text size="sm">
                                            {t(SOURCE_KEYS[from].label)}{' '}
                                            <Text span size="xs" c="dimmed">· {t(SOURCE_KEYS[from].hint)}</Text>
                                        </Text>
                                    )}
                                    data-testid={`agent-citations-include-${from}`}
                                />
                            ))
                        )}
                        <Text size="xs" c="dimmed">{t('config.citationIncludeFootnote')}</Text>
                    </Stack>
                    <NumberInput
                        label={t('config.citationMaxPerSource')}
                        description={t('config.citationMaxPerSourceHint')}
                        min={1}
                        max={MAX_PER_SOURCE_LIMIT}
                        allowDecimal={false}
                        w={260}
                        value={value.maxPerSource}
                        onChange={(next) => patch({
                            maxPerSource: typeof next === 'number'
                                ? Math.min(MAX_PER_SOURCE_LIMIT, Math.max(1, Math.floor(next)))
                                : DEFAULT_MAX_PER_SOURCE,
                        })}
                        disabled={readOnly}
                        data-testid="agent-citations-max"
                    />
                    <Text size="xs" c="dimmed">{t('config.citationThresholdHint')}</Text>
                    <Checkbox
                        checked={value.markCited}
                        onChange={(event) => patch({ markCited: event.currentTarget.checked })}
                        disabled={readOnly}
                        label={t('config.citationMarkCited')}
                        description={t('config.citationMarkCitedHint')}
                        data-testid="agent-citations-mark"
                    />
                </Stack>
            ) : null}
        </Stack>
    );
}
