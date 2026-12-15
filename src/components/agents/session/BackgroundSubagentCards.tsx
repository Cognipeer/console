'use client';

/**
 * Background sub-agents of a session, as one small row each above the composer: who, for how long, and Stop. The tasks
 * one turn handed over report back together, so a finished one stays (✓, ✗ or stopped) until the last of them ends and
 * their results arrive as one message; then the list empties. Nothing is drawn while the session has none.
 */

import { useEffect, useState } from 'react';
import { ActionIcon, Button, Group, Loader, Stack, Text, Tooltip } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconCheck, IconPlayerStop, IconSquare, IconX } from '@tabler/icons-react';
import { useTranslations } from '@/lib/i18n';
import { useBackgroundTasks, useCancelRun, type BackgroundTaskRow } from '@/lib/api/queries/agents';

const ACTIVE = new Set(['scheduled', 'queued', 'running', 'requires_action']);

export const isActiveBackgroundTask = (task: Pick<BackgroundTaskRow, 'status'>) => ACTIVE.has(task.status);

/** `47s`, `3m 05s`, `1h 02m`. */
export function formatTaskDuration(seconds: number): string {
    const s = Math.max(0, Math.floor(seconds));
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
    return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
}

/** Seconds a task has worked: until it ended, or until `now`. */
export function taskElapsedSeconds(task: Pick<BackgroundTaskRow, 'created_at' | 'started_at' | 'completed_at'>, now = Date.now() / 1000): number {
    const from = task.started_at ?? task.created_at ?? now;
    return (task.completed_at ?? now) - from;
}

/** How many of the listed tasks have ended (they wait for the rest of their turn's tasks). */
export function finishedTaskCount(tasks: ReadonlyArray<Pick<BackgroundTaskRow, 'status'>>): number {
    return tasks.filter((task) => !isActiveBackgroundTask(task)).length;
}

function useNowSeconds(active: boolean): number {
    const [now, setNow] = useState(() => Date.now() / 1000);
    useEffect(() => {
        if (!active) return undefined;
        const timer = setInterval(() => setNow(Date.now() / 1000), 1000);
        return () => clearInterval(timer);
    }, [active]);
    return now;
}

export interface BackgroundSubagentCardsProps {
    agentId: string;
    sessionId: string;
    /** The agent has background sub-agents switched on (so the first one shows up quickly). */
    enabled: boolean;
    /** The viewer may not act on the session: tasks are listed, not stoppable. */
    readOnly?: boolean;
    /** The session's turn count or status changed: look again (a task may have just been started or reported back). */
    refreshKey?: string;
}

function TaskIcon({ task }: { task: BackgroundTaskRow }) {
    if (isActiveBackgroundTask(task)) return <Loader size={12} color="violet" />;
    if (task.status === 'succeeded') return <IconCheck size={14} color="var(--mantine-color-teal-6)" />;
    if (task.status === 'failed') return <IconX size={14} color="var(--mantine-color-red-6)" />;
    return <IconPlayerStop size={14} color="var(--mantine-color-dimmed)" />;
}

function TaskRow({ task, readOnly, now }: { task: BackgroundTaskRow; readOnly?: boolean; now: number }) {
    const t = useTranslations('agents.backgroundSubagents');
    // The run routes are addressed by the id of the agent the child runs (not the session's agent).
    const cancel = useCancelRun(task.agent_id ?? '');
    const active = isActiveBackgroundTask(task);
    const elapsed = formatTaskDuration(taskElapsedSeconds(task, now));
    const state = active
        ? `${t(`status_${task.status}`)} · ${elapsed}`
        : task.status === 'succeeded'
            ? t('doneIn', { elapsed })
            : t(`status_${task.status}`);

    const stop = async () => {
        try {
            await cancel.mutateAsync(task.id);
            notifications.show({ color: 'teal', message: t('stopped') });
        } catch {
            notifications.show({ color: 'red', message: t('stopFailed') });
        }
    };

    return (
        <Group
            justify="space-between"
            wrap="nowrap"
            gap="xs"
            px="xs"
            py={4}
            data-testid="background-subagent-card"
            data-status={task.status}
            style={{ border: '1px solid var(--mantine-color-default-border)', borderRadius: 'var(--mantine-radius-sm)' }}
        >
            <Group gap="xs" wrap="nowrap" style={{ minWidth: 0 }}>
                <TaskIcon task={task} />
                <Text size="xs" fw={600} truncate>{task.name}</Text>
                <Text size="xs" c="dimmed" style={{ flexShrink: 0 }}>{state}</Text>
            </Group>
            {active && !readOnly && task.agent_id ? (
                <Tooltip label={t('stop')}>
                    <ActionIcon size="sm" variant="subtle" color="gray" aria-label={t('stop')} loading={cancel.isPending} onClick={() => void stop()}>
                        <IconSquare size={12} />
                    </ActionIcon>
                </Tooltip>
            ) : null}
        </Group>
    );
}

/**
 * What is drawn for the tasks read so far. A failed read is not an empty list: while monitoring is on (or tasks are
 * already known) it says so and offers a retry, and the rows already on screen stay.
 */
export function BackgroundSubagentCardsView({ tasks, failed, monitoring, readOnly, now, onRetry }: {
    tasks: BackgroundTaskRow[];
    failed: boolean;
    monitoring: boolean;
    readOnly?: boolean;
    now: number;
    onRetry: () => void;
}) {
    const t = useTranslations('agents.backgroundSubagents');
    const showError = failed && (monitoring || tasks.length > 0);
    if (tasks.length === 0 && !showError) return null;
    const done = finishedTaskCount(tasks);
    return (
        <Stack gap={4} mb="xs" data-testid="background-subagent-cards">
            {showError ? (
                <Group gap="xs" wrap="nowrap" data-testid="background-subagent-error">
                    <Text size="xs" c="red" style={{ flex: 1 }}>{t('loadFailed')}</Text>
                    <Button size="compact-xs" variant="light" color="red" onClick={onRetry}>{t('retry')}</Button>
                </Group>
            ) : null}
            {tasks.length > 1 || done > 0 ? (
                <Text size="xs" c="dimmed" title={t('groupNote')} data-testid="background-subagent-header">
                    {t('header', { done, total: tasks.length })}
                </Text>
            ) : null}
            {tasks.map((task) => <TaskRow key={task.id} task={task} readOnly={readOnly} now={now} />)}
        </Stack>
    );
}

export default function BackgroundSubagentCards({ agentId, sessionId, enabled, readOnly, refreshKey }: BackgroundSubagentCardsProps) {
    const query = useBackgroundTasks(agentId, sessionId, true);
    const tasks = query.data ?? [];
    const active = tasks.some(isActiveBackgroundTask);
    const now = useNowSeconds(active);
    const { refetch } = query;

    // A turn ended or the transcript changed: a task may have been started or its turn's results reported back.
    useEffect(() => {
        if (enabled || tasks.length > 0) void refetch();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [refreshKey, enabled]);

    return (
        <BackgroundSubagentCardsView
            tasks={tasks}
            failed={query.isError}
            monitoring={enabled}
            readOnly={readOnly}
            now={now}
            onRetry={() => void refetch()}
        />
    );
}
