'use client';

/**
 * What someone who picks the long-running purpose has to know: only a background run goes on while nobody waits, and
 * the platform still ends it after its own time limit (the limit of this tenant, when it can be read).
 */

import { Text } from '@mantine/core';
import { useRunLimits } from '@/lib/api/queries/agents';
import { useTranslations } from '@/lib/i18n';

export default function LongRunningNote() {
    const t = useTranslations('agents.purpose');
    const minutes = useRunLimits<{ maxDurationMinutes?: number }>().data?.maxDurationMinutes;
    return (
        <Text size="xs" c="dimmed" data-testid="agent-purpose-long-running-note">
            {t('longRunningNote')}
            {minutes ? ` ${t('longRunningLimit', { minutes })}` : null}
        </Text>
    );
}
