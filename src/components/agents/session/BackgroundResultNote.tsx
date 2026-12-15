'use client';

/**
 * Background sub-agents' results that woke the agent up, in place of a user bubble: the tasks of one turn report together,
 * so a header says how many ended, then one line per task (who, and how it ended), and the text the agent read behind
 * "Show results". The agent's own answer follows it.
 */

import { useState } from 'react';
import { Box, Collapse, Group, Stack, Text, UnstyledButton } from '@mantine/core';
import { IconCheck, IconChevronDown, IconChevronUp, IconPlayerStop, IconX } from '@tabler/icons-react';
import { useTranslations } from '@/lib/i18n';
import type { BackgroundResultView } from './backgroundResultUi';

const LINE_KEY = { succeeded: 'resultFinished', failed: 'resultFailed', canceled: 'resultCanceled' } as const;

function ResultIcon({ status }: { status: BackgroundResultView['status'] }) {
    if (status === 'succeeded') return <IconCheck size={12} color="var(--mantine-color-teal-6)" />;
    if (status === 'failed') return <IconX size={12} color="var(--mantine-color-red-6)" />;
    return <IconPlayerStop size={12} color="var(--mantine-color-dimmed)" />;
}

export default function BackgroundResultNote({ results, text }: { results: BackgroundResultView[]; text: string }) {
    const t = useTranslations('agents.backgroundSubagents');
    const [open, setOpen] = useState(false);
    const several = results.length > 1;
    return (
        <Box
            p="sm"
            data-testid="background-result-note"
            style={{ background: 'var(--mantine-color-gray-light)', borderRadius: 'var(--mantine-radius-sm)' }}
        >
            {several ? (
                <Text size="xs" fw={600} c="dimmed" mb={4}>{t('resultGroup', { count: results.length })}</Text>
            ) : null}
            <Stack gap={2}>
                {results.map((result) => (
                    <Group key={result.runId} gap={6} wrap="nowrap" align="center">
                        <ResultIcon status={result.status} />
                        <Text size="xs" c="dimmed">{t(LINE_KEY[result.status], { name: result.name })}</Text>
                    </Group>
                ))}
            </Stack>
            {text.trim() ? (
                <>
                    <UnstyledButton mt={4} onClick={() => setOpen((value) => !value)} aria-expanded={open}>
                        <Group gap={4} wrap="nowrap">
                            <Text size="xs" c="dimmed" td="underline">
                                {several ? (open ? t('hideResults') : t('showResults')) : (open ? t('hide') : t('show'))}
                            </Text>
                            {open ? <IconChevronUp size={12} /> : <IconChevronDown size={12} />}
                        </Group>
                    </UnstyledButton>
                    <Collapse in={open}>
                        <Box mt={4} mah={384} style={{ overflowY: 'auto' }}>
                            <Text size="xs" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{text}</Text>
                        </Box>
                    </Collapse>
                </>
            ) : null}
        </Box>
    );
}
