'use client';

/**
 * The body of the agent's Cowork section in Build: whether the agent asks to use files and tools on the device of the
 * person it is talking to (`config.cowork`), and exactly which tool groups (turning Cowork on checks reading and
 * writing; commands only when checked here), and whether its commands may reach the internet (`config.cowork.network`:
 * the package sources, one of the workspace's internet lists, or every public site). The groups are a request: each
 * portal's limits and the agent's row there
 * decide what it gets, and the person's device has the final word. Cowork is a service of its own (`cowork`): when this
 * workspace's package or the platform leaves it out the switches are locked and the section says why. A saved "on" is
 * kept and applies once Cowork is available. The section lists the agent's state in each portal it is in (for the
 * published version) and its external connections, which a portal isolates the device's conversations from unless an
 * administrator approves them there. Saved with the rest of the draft (Build's one save bar).
 */

import { useState } from 'react';
import Link from 'next/link';
import { Alert, Anchor, Badge, Checkbox, Collapse, Group, Radio, Select, Skeleton, Stack, Switch, Text, UnstyledButton } from '@mantine/core';
import { IconAlertTriangle, IconChevronDown, IconChevronRight, IconInfoCircle, IconLock, IconPlugConnected, IconWorldWww } from '@tabler/icons-react';
import { COWORK_AGENT_ENABLE_PRESET, COWORK_RESTRICTED_HOSTS, type CoworkExternalConnections } from '@/enterprise/cowork';
import { PackageUpgradeNotice } from '@/components/license/PackageUpgradeNotice';
import type { IAgentCoworkConfig, IAgentCoworkNetworkConfig, IAgentCoworkNetworkScope } from '@/lib/database/provider/types.domain';
import { useTranslations } from '@/lib/i18n';
import type { CoworkPortalStatusView, CoworkStatusView, CoworkToolGroupView } from './useCoworkStatus';

export interface AgentCoworkPanelProps {
    value: IAgentCoworkConfig | undefined;
    onChange: (next: IAgentCoworkConfig | undefined) => void;
    status: CoworkStatusView;
    /** The agent's external connections as last saved (what a portal isolates the device's conversations from). */
    connections?: CoworkExternalConnections;
    readOnly?: boolean;
}

type Translate = ReturnType<typeof useTranslations>;

const GROUPS: readonly CoworkToolGroupView[] = ['read', 'write', 'shell'];

/** Why Cowork is locked for this workspace, or null when it is not (or the answer is not in yet). */
export function coworkLocked(status: CoworkStatusView): 'package' | 'platform' | null {
    if (status.state !== 'ready' || status.available) return null;
    return status.reason ?? 'package';
}

/** The groups the agent asks for: exactly the ones checked (nothing is implied from a missing one). */
export function agentCoworkGroups(value: IAgentCoworkConfig | undefined): Record<CoworkToolGroupView, boolean> {
    return {
        read: value?.tools?.read === true,
        write: value?.tools?.write === true,
        shell: value?.tools?.shell === true,
    };
}

/** The internet the agent's commands ask for: its scope (`restricted` when none is set), or null when off. */
export function agentCoworkNetwork(value: IAgentCoworkConfig | undefined): { scope: IAgentCoworkNetworkScope; listId?: string } | null {
    const network = value?.network;
    if (network?.enabled !== true) return null;
    const scope = network.scope === 'list' || network.scope === 'all' ? network.scope : 'restricted';
    return { scope, ...(scope === 'list' && network.listId ? { listId: network.listId } : {}) };
}

/** What Build saves: nothing when Cowork is off; when on, every group as checked, and internet only for commands. */
export function coworkConfigForSave(value: IAgentCoworkConfig | undefined): IAgentCoworkConfig | undefined {
    if (value?.enabled !== true) return undefined;
    const tools = agentCoworkGroups(value);
    const network = tools.shell ? agentCoworkNetwork(value) : null;
    return { enabled: true, tools, ...(network ? { network: { enabled: true, ...network } } : {}) };
}

/** Turning Cowork on: the groups chosen before (while editing), else reading and writing; the internet choice is kept. */
export function coworkEnabledValue(value: IAgentCoworkConfig | undefined): IAgentCoworkConfig {
    return {
        enabled: true,
        tools: value?.tools ? { ...value.tools } : { ...COWORK_AGENT_ENABLE_PRESET },
        ...(value?.network ? { network: { ...value.network } } : {}),
    };
}

/** The external connections as short labels (empty: none). Shared with the portal's Cowork tab. */
export function coworkConnectionLabels(t: Translate, connections: CoworkExternalConnections): string[] {
    const labels: string[] = [];
    if (connections.webSearch) labels.push(t('connections.webSearch'));
    if (connections.mcpServers > 0) labels.push(t('connections.mcpServers', { count: connections.mcpServers }));
    if (connections.otherTools > 0) labels.push(t('connections.otherTools', { count: connections.otherTools }));
    if (connections.subagents > 0) labels.push(t('connections.subagents', { count: connections.subagents }));
    if (connections.callback) labels.push(t('connections.callback'));
    if (connections.clientTools > 0) labels.push(t('connections.clientTools', { count: connections.clientTools }));
    if (connections.sandbox) labels.push(t('connections.sandbox'));
    return labels;
}

/** How many external connections the agent has (each kind counts for its number, or one when it is a yes/no). */
function connectionCount(connections: CoworkExternalConnections): number {
    return (connections.webSearch ? 1 : 0) + connections.mcpServers + connections.otherTools + connections.subagents
        + (connections.callback ? 1 : 0) + connections.clientTools + (connections.sandbox ? 1 : 0);
}

function groupNames(t: Translate, groups: readonly CoworkToolGroupView[]): string {
    return groups.map((group) => t(`groups.${group}`)).join(', ');
}

/** The agent's state in one portal, in words. */
function portalStateText(t: Translate, portal: CoworkPortalStatusView): string {
    if (portal.state === 'on') return t('agent.portalOn', { groups: groupNames(t, portal.groups) });
    if (portal.state === 'portal_off') return t('agent.portalOff');
    if (portal.state === 'row_off') return t('agent.rowOff');
    return t('agent.noGroups');
}

function portalHref(portalId: string): string {
    return `/dashboard/portals/${encodeURIComponent(portalId)}?tab=cowork`;
}

/** The section's badge in Build's header row: on, or not available. */
export function AgentCoworkBadge({ value, status }: Pick<AgentCoworkPanelProps, 'value' | 'status'>) {
    const t = useTranslations('cowork');
    if (coworkLocked(status)) {
        return (
            <Badge size="xs" variant="default" leftSection={<IconLock size={10} />} w="fit-content" data-testid="cowork-badge">
                {t('agent.badgeLocked')}
            </Badge>
        );
    }
    return value?.enabled === true ? <Badge size="xs" color="teal" variant="light" w="fit-content" data-testid="cowork-badge">{t('agent.badgeOn')}</Badge> : null;
}

function PortalsList({ status }: { status: Extract<CoworkStatusView, { state: 'ready' }> }) {
    const t = useTranslations('cowork');
    if (status.declared !== undefined && status.declared.length === 0) {
        return (
            <Alert variant="default" icon={<IconInfoCircle size={16} />} data-testid="cowork-not-published">
                <Text size="sm">{t('agent.notPublished')}</Text>
            </Alert>
        );
    }
    if (status.portals.length === 0) {
        return (
            <Alert variant="default" icon={<IconInfoCircle size={16} />} data-testid="cowork-no-portal">
                <Text size="sm">{t('agent.notInPortal')}</Text>
            </Alert>
        );
    }
    return (
        <Stack gap={6} data-testid="cowork-portals">
            {status.portals.map((portal) => (
                <Group key={portal.id} justify="space-between" wrap="nowrap" gap="sm" data-testid={`cowork-portal-${portal.id}`}>
                    <Anchor component={Link} href={portalHref(portal.id)} size="sm" aria-label={t('agent.openPortal', { portal: portal.name })}>
                        {portal.name}
                    </Anchor>
                    <Group gap={6} justify="flex-end" wrap="wrap">
                        {portal.state === 'on'
                            ? <Badge size="sm" color="teal" variant="light" tt="none">{portalStateText(t, portal)}</Badge>
                            : <Badge size="sm" variant="default" tt="none">{portalStateText(t, portal)}</Badge>}
                        {portal.awaiting.length > 0 ? (
                            <Badge size="sm" color="yellow" variant="light" tt="none">{t('agent.awaiting', { groups: groupNames(t, portal.awaiting) })}</Badge>
                        ) : null}
                    </Group>
                </Group>
            ))}
        </Stack>
    );
}

/**
 * Internet for the agent's commands (only with the commands group): off, the package sources (`restricted`), one of the
 * workspace's internet lists, or every public site. The device lets commands reach them through a proxy of its own,
 * and its person can turn internet off there.
 */
function NetworkControls({ value, status, disabled, onChange }: {
    value: IAgentCoworkConfig | undefined;
    status: CoworkStatusView;
    disabled: boolean;
    onChange: (next: IAgentCoworkNetworkConfig) => void;
}) {
    const t = useTranslations('cowork');
    const network = agentCoworkNetwork(value);
    const lists = status.state === 'ready' ? status.networkLists : undefined;
    const listId = network?.scope === 'list' ? network.listId : undefined;
    const missing = listId !== undefined && lists !== undefined && !lists.some((list) => list.id === listId);
    const setScope = (scope: IAgentCoworkNetworkScope) => onChange({
        enabled: true,
        scope,
        // A list stays chosen while another scope is tried (saved only with `list`).
        ...(value?.network?.listId ? { listId: value.network.listId } : {}),
    });

    return (
        <Stack gap="xs" pl="xl" data-testid="cowork-network">
            <Group justify="space-between" wrap="nowrap" align="flex-start">
                <Stack gap={2}>
                    <Group gap={6} wrap="nowrap">
                        <IconWorldWww size={14} aria-hidden />
                        <Text size="sm" fw={600}>{t('agent.networkTitle')}</Text>
                    </Group>
                    <Text size="xs" c="dimmed">{t('agent.networkHint')}</Text>
                </Stack>
                <Switch
                    aria-label={t('agent.networkSwitch')}
                    checked={network !== null}
                    disabled={disabled}
                    onChange={(event) => onChange(event.currentTarget.checked
                        ? { ...value?.network, enabled: true }
                        : { ...value?.network, enabled: false })}
                    data-testid="cowork-network-switch"
                />
            </Group>
            {network ? (
                <Radio.Group
                    value={network.scope}
                    onChange={(next) => setScope(next as IAgentCoworkNetworkScope)}
                    label={t('agent.networkScope')}
                    data-testid="cowork-network-scope"
                >
                    <Stack gap="xs" mt={4}>
                        <Radio
                            value="restricted"
                            disabled={disabled}
                            label={t('agent.networkRestricted')}
                            description={t('agent.networkRestrictedHint', { hosts: COWORK_RESTRICTED_HOSTS.join(', ') })}
                            data-testid="cowork-network-restricted"
                        />
                        <Radio
                            value="list"
                            disabled={disabled}
                            label={t('agent.networkList')}
                            description={t('agent.networkListHint')}
                            data-testid="cowork-network-list"
                        />
                        {network.scope === 'list' ? (
                            <Stack gap={4} pl="xl">
                                {lists !== undefined && lists.length === 0 ? (
                                    <Text size="xs" c="dimmed" data-testid="cowork-network-no-lists">{t('agent.networkListNone')}</Text>
                                ) : (
                                    <Select
                                        aria-label={t('agent.networkListPick')}
                                        placeholder={t('agent.networkListPick')}
                                        data={(lists ?? []).map((list) => ({ value: list.id, label: t('agent.networkListOption', { name: list.name, count: list.hostCount }) }))}
                                        value={missing ? null : listId ?? null}
                                        onChange={(next) => onChange({ enabled: true, scope: 'list', ...(next ? { listId: next } : {}) })}
                                        disabled={disabled}
                                        allowDeselect={false}
                                        error={!listId ? t('agent.networkListPick') : undefined}
                                        size="xs"
                                        maw={360}
                                        data-testid="cowork-network-list-select"
                                    />
                                )}
                                {missing ? (
                                    <Text size="xs" c="orange" data-testid="cowork-network-list-missing">
                                        <IconAlertTriangle size={12} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                                        {t('agent.networkListMissing')}
                                    </Text>
                                ) : null}
                            </Stack>
                        ) : null}
                        <Radio
                            value="all"
                            disabled={disabled}
                            label={t('agent.networkAll')}
                            description={t('agent.networkAllHint')}
                            data-testid="cowork-network-all"
                        />
                    </Stack>
                </Radio.Group>
            ) : null}
            {network ? (
                <Anchor component={Link} href="/dashboard/cowork#internet-lists" size="xs" w="fit-content">{t('agent.networkListsLink')}</Anchor>
            ) : null}
        </Stack>
    );
}

export default function AgentCoworkPanel({ value, onChange, status, connections, readOnly }: AgentCoworkPanelProps) {
    const t = useTranslations('cowork');
    const enabled = value?.enabled === true;
    const locked = coworkLocked(status);
    const groups = agentCoworkGroups(value);
    const disabled = Boolean(readOnly) || locked !== null;
    const connectionLabels = connections ? coworkConnectionLabels(t, connections) : [];
    const [detailsOpen, setDetailsOpen] = useState(false);
    const readyStatus = status.state === 'ready' && status.available ? status : null;
    // The summary line: what matters about the portals and the connections in one line; the sections are its details.
    const summaryParts: string[] = [];
    // Warnings are never left inside the collapsed details: they sit on the summary line as badges.
    const warnings: string[] = [];
    if (readyStatus) {
        if (readyStatus.declared !== undefined && readyStatus.declared.length === 0) summaryParts.push(t('agent.summaryNotPublished'));
        else if (readyStatus.portals.length === 0) summaryParts.push(t('agent.summaryNoPortal'));
        else summaryParts.push(t('agent.summaryPortals', { count: readyStatus.portals.length }));
        const awaiting = readyStatus.portals.filter((portal) => portal.awaiting.length > 0).length;
        if (awaiting > 0) warnings.push(t('agent.warnAwaiting', { count: awaiting }));
        const noGroups = readyStatus.portals.filter((portal) => portal.state === 'no_groups').length;
        if (noGroups > 0) warnings.push(t('agent.warnNoGroups', { count: noGroups }));
    }
    if (connections) {
        const count = connectionCount(connections);
        summaryParts.push(count > 0 ? t('agent.summaryConnections', { count }) : t('agent.summaryNoConnections'));
    }

    // The internet choice is kept while editing, also with commands unchecked (Build saves it only with commands).
    const kept = value?.network ? { network: value.network } : {};
    const setGroup = (group: CoworkToolGroupView, on: boolean) => onChange({ enabled: true, tools: { ...groups, [group]: on }, ...kept });
    // Off keeps the group choices while editing (Build saves nothing for an agent with Cowork off).
    const setEnabled = (on: boolean) => onChange(on
        ? coworkEnabledValue(value)
        : (value?.tools ? { enabled: false, tools: value.tools, ...kept } : undefined));
    const setNetwork = (next: IAgentCoworkNetworkConfig) => onChange({ enabled: true, tools: { ...groups }, network: next });

    return (
        <Stack gap="lg">
            {locked === 'package' ? <PackageUpgradeNotice feature="cowork" variant="inline" /> : null}
            {locked === 'platform' ? (
                <Alert variant="default" icon={<IconLock size={16} />} title={t('agent.lockedPlatformTitle')} data-testid="cowork-locked">
                    <Text size="sm">{t('agent.lockedPlatform')}</Text>
                </Alert>
            ) : null}

            {status.state === 'loading' ? (
                <Skeleton height={36} radius="sm" />
            ) : (
                <Group justify="space-between" wrap="nowrap" align="flex-start">
                    <Stack gap={2}>
                        <Text size="sm" fw={600}>{t('agent.switchLabel')}</Text>
                        <Text size="xs" c="dimmed">{t('agent.switchHint')}</Text>
                    </Stack>
                    <Switch
                        aria-label={t('agent.switchLabel')}
                        checked={enabled}
                        disabled={disabled}
                        label={enabled ? t('agent.on') : t('agent.off')}
                        labelPosition="left"
                        onChange={(event) => setEnabled(event.currentTarget.checked)}
                        data-testid="cowork-switch"
                    />
                </Group>
            )}

            {enabled ? (
                <Stack gap="sm" data-testid="cowork-groups">
                    <Stack gap={2}>
                        <Text size="sm" fw={600}>{t('agent.groupsTitle')}</Text>
                        <Text size="xs" c="dimmed">{t('agent.groupsHint')}</Text>
                    </Stack>
                    {GROUPS.map((group) => (
                        <Checkbox
                            key={group}
                            label={t(`groups.${group}`)}
                            description={t(`groups.${group}Hint`)}
                            checked={groups[group]}
                            disabled={disabled}
                            onChange={(event) => setGroup(group, event.currentTarget.checked)}
                            data-testid={`cowork-group-${group}`}
                        />
                    ))}
                    {groups.write ? (
                        <Text size="xs" c="dimmed" data-testid="cowork-write-warning">
                            <IconAlertTriangle size={12} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                            {t('agent.writeWarning')}
                        </Text>
                    ) : null}
                    {groups.shell ? (
                        <Text size="xs" c="dimmed" data-testid="cowork-shell-warning">
                            <IconAlertTriangle size={12} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                            {t('agent.shellWarning')}
                        </Text>
                    ) : null}
                    {groups.shell ? <NetworkControls value={value} status={status} disabled={disabled} onChange={setNetwork} /> : null}
                    <Text size="xs" c="dimmed">{t('agent.approvalsNote')}</Text>
                </Stack>
            ) : null}

            {summaryParts.length > 0 && enabled ? (
                <Stack gap="xs" data-testid="cowork-summary">
                    <Group gap="xs" wrap="wrap">
                        <UnstyledButton
                            onClick={() => setDetailsOpen((open) => !open)}
                            aria-expanded={detailsOpen}
                            aria-controls="cowork-details"
                            data-testid="cowork-details-toggle"
                        >
                            <Group gap={4} wrap="nowrap">
                                {detailsOpen ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
                                <Text size="sm" fw={600} data-testid="cowork-summary-line">{summaryParts.join(' · ')}</Text>
                                <Text size="xs" c="dimmed">{detailsOpen ? t('agent.hideDetails') : t('agent.showDetails')}</Text>
                            </Group>
                        </UnstyledButton>
                        {warnings.map((warning) => (
                            <Badge key={warning} size="sm" color="yellow" variant="light" tt="none" leftSection={<IconAlertTriangle size={10} />} data-testid="cowork-summary-warning">{warning}</Badge>
                        ))}
                    </Group>
                    <Collapse in={detailsOpen} id="cowork-details">
                        <Stack gap="lg" pt="xs">
                            {enabled && readyStatus ? (
                                <Stack gap="xs" data-testid="cowork-portals-section">
                                    <Stack gap={2}>
                                        <Text size="sm" fw={600}>{t('agent.portalsTitle')}</Text>
                                        <Text size="xs" c="dimmed">{t('agent.portalsHint')}</Text>
                                    </Stack>
                                    <PortalsList status={readyStatus} />
                                    <Anchor component={Link} href="/dashboard/cowork" size="xs">{t('agent.overviewLink')}</Anchor>
                                </Stack>
                            ) : null}

                            {connections ? (
                                <Stack gap="xs" data-testid="cowork-connections">
                                    <Group gap={6}>
                                        <IconPlugConnected size={14} />
                                        <Text size="sm" fw={600}>{t('agent.connectionsTitle')}</Text>
                                    </Group>
                                    <Group gap={6}>
                                        {connectionLabels.length > 0
                                            ? connectionLabels.map((label) => <Badge key={label} size="sm" variant="default" tt="none">{label}</Badge>)
                                            : <Text size="sm">{t('connections.none')}</Text>}
                                    </Group>
                                    <Text size="xs" c="dimmed">{t('agent.connectionsHint')}</Text>
                                </Stack>
                            ) : null}
                        </Stack>
                    </Collapse>
                </Stack>
            ) : null}
        </Stack>
    );
}
