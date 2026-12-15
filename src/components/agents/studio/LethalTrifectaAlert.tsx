'use client';

/**
 * The warning for an agent that has the "lethal trifecta": tools that read private data, tools that
 * read content from outside, and tools that send data out. Text hidden in the outside content can then
 * make the model send the private data out (`agentLethalTrifecta.ts` says which tool falls in which class).
 *
 * `full` is the Approvals & questions version, with what to do about it; `compact` is the one line next
 * to the Tools list that points there. Red when an exit runs without approval, yellow when every exit asks.
 */

import { Alert, Button, Group, List, Stack, Text } from '@mantine/core';
import { IconAlertTriangle } from '@tabler/icons-react';
import { useTranslations } from '@/lib/i18n';
import type { LethalTrifecta, TrifectaTool } from '@/lib/services/agents/agentLethalTrifecta';

/** How many tool names a class lists before "+N more". */
const NAMES_SHOWN = 3;

export interface LethalTrifectaAlertProps {
    result: LethalTrifecta;
    variant: 'full' | 'compact';
    /** Scrolls to a Configure section (`hitl`, `guardrails`). */
    onGoToSection?: (id: string) => void;
}

export default function LethalTrifectaAlert({ result, variant, onGoToSection }: LethalTrifectaAlertProps) {
    const t = useTranslations('agents.hitl');
    if (!result.complete) return null;
    const unguarded = result.unguardedExits.length > 0;
    const color = unguarded ? 'red' : 'yellow';
    const names = (tools: TrifectaTool[]) => {
        const unique = [...new Set(tools.map((tool) => tool.name))];
        const shown = unique.slice(0, NAMES_SHOWN).join(', ');
        return unique.length > NAMES_SHOWN ? `${shown} ${t('trifectaMore', { count: unique.length - NAMES_SHOWN })}` : shown;
    };
    const goToTable = () => document.getElementById('hitl-tool-table')?.scrollIntoView({ behavior: 'smooth', block: 'start' });

    if (variant === 'compact') {
        return (
            <Alert variant="light" color={color} icon={<IconAlertTriangle size={16} />} p="xs" data-testid="lethal-trifecta-compact">
                <Group gap="xs" justify="space-between" wrap="wrap">
                    <Text size="xs">{t('trifectaCompact')}</Text>
                    {onGoToSection ? (
                        <Button size="compact-xs" variant="subtle" color={color} onClick={() => onGoToSection('hitl')}>
                            {t('trifectaGoApprovals')}
                        </Button>
                    ) : null}
                </Group>
            </Alert>
        );
    }

    return (
        <Alert variant="light" color={color} icon={<IconAlertTriangle size={16} />} title={t('trifectaTitle')} data-testid="lethal-trifecta">
            <Stack gap="xs">
                <Text size="sm">
                    {t('trifectaBody', {
                        privateData: names(result.privateData),
                        untrusted: names(result.untrustedContent),
                        exits: names(result.externalComms),
                    })}
                </Text>
                <Text size="sm" fw={unguarded ? 600 : 400}>
                    {unguarded
                        ? t('trifectaUnguarded', { tools: names(result.unguardedExits) })
                        : t('trifectaAllAsk')}
                </Text>
                <Text size="sm" fw={500}>{t('trifectaMitigationsTitle')}</Text>
                <List size="sm" spacing={4}>
                    <List.Item>
                        {t('trifectaMitigationApproval')}{' '}
                        <Button size="compact-xs" variant="subtle" color={color} onClick={goToTable}>{t('trifectaGoTable')}</Button>
                    </List.Item>
                    <List.Item>
                        {t('trifectaMitigationGuardrail')}{' '}
                        {onGoToSection ? (
                            <Button size="compact-xs" variant="subtle" color={color} onClick={() => onGoToSection('guardrails')}>
                                {t('trifectaGoGuardrails')}
                            </Button>
                        ) : null}
                    </List.Item>
                    <List.Item>{t('trifectaMitigationSplit')}</List.Item>
                </List>
            </Stack>
        </Alert>
    );
}
