'use client';

/**
 * The body of the agent's Canvas section in Build: whether the agent may open a document, presentation, code file or HTML page
 * next to the chat (`config.canvas`), which the person then edits, versions and downloads. Today one switch; the
 * platform limits are shown read-only (`AGENT_CANVAS_*`). Canvases are a service of their own (`canvas`): when this
 * workspace's package or the platform leaves them out the switch is locked and the section says why; a saved "on" is
 * kept and starts working once canvases are available. Saved with the rest of the draft (Build's one save bar).
 */

import Link from 'next/link';
import { Alert, Anchor, Badge, Group, List, Skeleton, Stack, Switch, Text } from '@mantine/core';
import { IconLock } from '@tabler/icons-react';
import type { IAgentCanvasConfig } from '@/lib/database/provider/types.domain';
import { useTranslations } from '@/lib/i18n';
import type { CanvasLimitsView, CanvasStatusView } from './useCanvasStatus';

export interface AgentCanvasPanelProps {
    value: IAgentCanvasConfig | undefined;
    onChange: (next: IAgentCanvasConfig | undefined) => void;
    status: CanvasStatusView;
    readOnly?: boolean;
}

const CANVAS_KINDS = ['markdown', 'slides', 'code', 'html'] as const;

/** 262144 → "256 KB", 52428800 → "50 MB". */
export function formatCanvasSize(bytes: number): string {
    if (bytes >= 1024 * 1024) {
        const mb = bytes / (1024 * 1024);
        return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`;
    }
    const kb = bytes / 1024;
    return `${Number.isInteger(kb) ? kb : kb.toFixed(1)} KB`;
}

/** Why canvases are locked for this workspace, or null when they are not (or the answer is not in yet). */
export function canvasLocked(status: CanvasStatusView): 'package' | 'platform' | null {
    if (status.state !== 'ready' || status.available) return null;
    return status.reason === 'platform' ? 'platform' : 'package';
}

/** The section's badge in Build's header row: on, or locked. */
export function AgentCanvasBadge({ value, status }: Pick<AgentCanvasPanelProps, 'value' | 'status'>) {
    const t = useTranslations('agents.canvas');
    const locked = canvasLocked(status);
    if (locked) {
        return (
            <Badge size="xs" variant="light" color="gray" leftSection={<IconLock size={10} />} w="fit-content" data-testid="canvas-badge">
                {locked === 'package' ? t('lockedPackageBadge') : t('lockedPlatformBadge')}
            </Badge>
        );
    }
    return value?.enabled === true ? <Badge size="xs" color="teal" variant="light" w="fit-content" data-testid="canvas-badge">{t('on')}</Badge> : null;
}

function Limits({ limits }: { limits: CanvasLimitsView }) {
    const t = useTranslations('agents.canvas');
    return (
        <Stack gap={4} data-testid="canvas-limits">
            <Text size="sm" fw={600}>{t('limitsTitle')}</Text>
            <List size="sm" spacing={2}>
                <List.Item>{t('limits.maxContentBytes', { size: formatCanvasSize(limits.maxContentBytes) })}</List.Item>
                <List.Item>{t('limits.maxPerConversation', { count: limits.maxPerConversation })}</List.Item>
                <List.Item>{t('limits.maxVersions', { count: limits.maxVersions })}</List.Item>
                <List.Item>{t('limits.maxBytesPerOwner', { size: formatCanvasSize(limits.maxBytesPerOwner) })}</List.Item>
            </List>
            <Text size="xs" c="dimmed">{t('limitsHint')}</Text>
        </Stack>
    );
}

export default function AgentCanvasPanel({ value, onChange, status, readOnly }: AgentCanvasPanelProps) {
    const t = useTranslations('agents.canvas');
    const enabled = value?.enabled === true;
    const locked = canvasLocked(status);
    const limits = status.state === 'ready' ? status.limits : undefined;

    return (
        <Stack gap="lg">
            {locked ? (
                <Alert
                    variant="light"
                    color="gray"
                    icon={<IconLock size={16} />}
                    title={locked === 'package' ? t('lockedPackageTitle') : t('lockedPlatformTitle')}
                    data-testid="canvas-locked"
                >
                    <Stack gap={6}>
                        <Text size="sm">{locked === 'package' ? t('lockedPackage') : t('lockedPlatform')}</Text>
                        {enabled ? <Text size="sm">{t('lockedSavedOn')}</Text> : null}
                        {locked === 'package' ? (
                            <Anchor component={Link} href="/dashboard/license" size="sm">{t('viewLicense')}</Anchor>
                        ) : null}
                    </Stack>
                </Alert>
            ) : null}

            {status.state === 'loading' ? (
                <Skeleton height={36} radius="sm" />
            ) : (
                <Group justify="space-between" wrap="nowrap" align="flex-start">
                    <Stack gap={2}>
                        <Text size="sm" fw={600}>{t('switchLabel')}</Text>
                        <Text size="xs" c="dimmed">{t('switchHint')}</Text>
                    </Stack>
                    <Switch
                        aria-label={t('switchLabel')}
                        checked={enabled}
                        disabled={Boolean(readOnly) || locked !== null}
                        label={enabled ? t('on') : t('off')}
                        labelPosition="left"
                        onChange={(event) => onChange(event.currentTarget.checked ? { enabled: true } : undefined)}
                        data-testid="canvas-switch"
                    />
                </Group>
            )}

            <Stack gap={4}>
                <Text size="sm" fw={600}>{t('kindsTitle')}</Text>
                <List size="sm" spacing={2}>
                    {CANVAS_KINDS.map((kind) => <List.Item key={kind}>{t(`kinds.${kind}`)}</List.Item>)}
                </List>
                <Text size="xs" c="dimmed">{t('whereShown')}</Text>
            </Stack>

            {limits ? <Limits limits={limits} /> : null}
        </Stack>
    );
}
