'use client';

/**
 * The inspector beside a session transcript.
 *
 * Everything here is derived from the turns the session already stores — no
 * extra fetch, no second source of truth. Tokens, cost and latency are
 * recorded per turn when the turn runs (`agentPlaygroundRun.ts#persistSessionTurn`),
 * so a session reopened a week later shows the same numbers it showed live.
 * The one exception is the Activity tab, which reads the session's event log.
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
    Badge,
    Box,
    Code,
    CopyButton,
    Group,
    ScrollArea,
    Stack,
    Table,
    Tabs,
    Text,
    Tooltip,
    UnstyledButton,
} from '@mantine/core';
import { IconCheck, IconCopy, IconGitFork, IconListCheck } from '@tabler/icons-react';
import { useTranslations } from '@/lib/i18n';
import { formatDuration, formatNumber, formatRelativeTime } from '@/lib/utils/tracingUtils';
import { stepFailed, type ChatMessage, type PlaygroundStep } from './sessionTypes';
import { formatCompactTokens, formatCost, summariseSession } from './sessionUsage';
import ContextCompactionCard, { compactionShrinkLabel } from './ContextCompactionCard';
import SessionActivity from './SessionActivity';
import SessionPlanPanel from './SessionPlanPanel';
import { countEventRows, sessionContextPasses, sessionEventRows, type ContextPassEntry } from './sideFlowUi';
import { planHistory, type CurrentPlan } from './planUi';
import { planAnchorId } from './turnFlowUi';
import { subagentStatusStyle } from './subagentUi';
import SessionFilesPanel from './SessionFilesPanel';
import SessionRemindersPanel from './SessionRemindersPanel';
import type { AgentReminderView } from '../studio/reminderUi';
import type { SessionFileItem } from './sessionFilesUi';
import { stopReasonBadge, type SessionStatusKind } from './sessionActivityUi';
import {
    collectConfiguredTools,
    countUnnamedToolSurfaces,
    type AgentToolConfig,
    type ToolOrigin,
} from './sessionTools';
import classes from './AgentSessionView.module.css';

export interface SessionSidePanelProps {
    agentId: string;
    sessionId: string;
    /** What the session is doing — running, waiting for a person, paused on its budget, or idle. */
    status: SessionStatusKind;
    /** The session waits for a person and the server says the viewer may not answer it (the status then says so). */
    waitingElsewhere?: boolean;
    /** Why the last turn stopped (the session's `stopReason`). */
    stopReason?: string;
    /** Changes whenever the session may have logged something new — refreshes the Activity tab. */
    activityKey: string;
    createdAt?: string;
    updatedAt?: string;
    agentName: string;
    agentKey: string;
    /** '' means the session runs the draft config. */
    pinnedVersion: string;
    publishedVersion?: number | null;
    sessionContext?: Record<string, unknown>;
    /** The agent's stored config — what it CAN call, versus what it did. */
    agentConfig?: AgentToolConfig;
    /** The agent has reminders switched on — its session shows the Reminders tab even before the first one. */
    remindersEnabled?: boolean;
    /** This session's reminders, all statuses (null while loading) — read by the page, which also watches for their wake. */
    reminders?: AgentReminderView[] | null;
    /** A reminder was fired or canceled here — read them again. */
    onRemindersChanged?: () => void;
    /** The viewer may not act on the session (reminders are listed, not editable). */
    readOnly?: boolean;
    messages: ChatMessage[];
    /** Jumps the transcript to the turn an event belongs to. */
    onGoToTurn: (index: number) => void;
    /**
     * Jumps to a place inside a turn (a plan version, a summarization divider, a sub-agent group) by its DOM id.
     * Without it a click only goes to the turn.
     */
    onGoToAnchor?: (turnIndex: number, anchorId: string) => void;
    /** The session's current plan (the running turn's, else the latest stored, else the carried one); the Plan tab shows only with one. */
    plan?: CurrentPlan | null;
    /** The session's files as the server lists them (null = not loaded yet); omitted for an agent that has no files. */
    files?: {
        items: SessionFileItem[] | null;
        failed?: boolean;
        maxFiles?: number;
        readOnly?: boolean;
        deleting?: string[];
        onDelete: (file: SessionFileItem) => void;
        onRetry: () => void;
    };
    /** A tab another module adds (a room's people, routes and waiting messages), opened first once. */
    extraTab?: { value: string; label: ReactNode; count: number; panel: ReactNode };
}

interface FlatEvent {
    turnIndex: number;
    step: PlaygroundStep;
    stepIndex: number;
}

export default function SessionSidePanel({
    agentId,
    sessionId,
    status,
    waitingElsewhere = false,
    stopReason,
    activityKey,
    createdAt,
    updatedAt,
    agentName,
    agentKey,
    pinnedVersion,
    publishedVersion,
    sessionContext,
    agentConfig,
    remindersEnabled = false,
    reminders = null,
    onRemindersChanged,
    readOnly,
    messages,
    onGoToTurn,
    onGoToAnchor,
    plan = null,
    files,
    extraTab,
}: SessionSidePanelProps) {
    const th = useTranslations('agents.hitl');
    const tb = useTranslations('agents.budget');
    const ta = useTranslations('agents.activity');
    const tf = useTranslations('agents.attachments');
    const tp = useTranslations('agents.sessionPage');
    const tsa = useTranslations('agents.sessionAccess');
    const tr = useTranslations('agents.reminders');
    const tfl = useTranslations('agents.sessionFlow');
    const [tab, setTab] = useState<string | null>('session');
    // The extra tab opens first, once — unless somebody already picked a tab.
    const extraTabValue = extraTab?.value ?? null;
    const tabPicked = useRef(false);
    useEffect(() => {
        if (extraTabValue && !tabPicked.current) setTab(extraTabValue);
    }, [extraTabValue]);
    // The tab shows only when the agent uses reminders or this session has some.
    const showReminders = remindersEnabled || (reminders?.length ?? 0) > 0;
    const activeReminders = (reminders ?? []).filter((reminder) => reminder.status === 'scheduled').length;
    const statusLabel = status === 'running'
        ? th('running')
        : status === 'waiting'
            ? (waitingElsewhere ? tsa('waitingElsewhereBadge') : th('waitingBadge'))
            : status === 'budget_paused' ? tb('pausedBadge') : th('idle');
    // A settled session says how its last run ended; a running / waiting one is already saying more.
    const stopBadge = status === 'idle' ? stopReasonBadge(stopReason) : null;
    const totals = useMemo(() => summariseSession(messages), [messages]);

    const events = useMemo<FlatEvent[]>(() => {
        const flat: FlatEvent[] = [];
        messages.forEach((message, turnIndex) => {
            message.steps?.forEach((step, stepIndex) => flat.push({ turnIndex, step, stepIndex }));
        });
        return flat;
    }, [messages]);

    // The Events tab follows each turn's order: child steps under their sub-agent, plan versions and summaries between calls.
    const eventRows = useMemo(() => sessionEventRows(messages), [messages]);
    const eventCount = countEventRows(eventRows);
    const goToAnchor = (turnIndex: number, anchorId: string | undefined) => {
        if (anchorId && onGoToAnchor) onGoToAnchor(turnIndex, anchorId);
        else onGoToTurn(turnIndex);
    };
    const history = useMemo(() => planHistory(messages), [messages]);

    /**
     * Every tool the agent can call, annotated with how often it did.
     *
     * Configured-first on purpose: a tool that was never bound and a tool that
     * was bound but never chosen look identical in a transcript, and they are
     * opposite problems. A name the run used but the config does not declare
     * still shows up, marked — that is either a control-plane tool the SDK
     * injected (delegation, skills) or a binding that changed after the turn.
     */
    const tools = useMemo(() => {
        const used = new Map<string, { calls: number; failed: number }>();
        events.forEach(({ step }) => {
            const entry = used.get(step.name) ?? { calls: 0, failed: 0 };
            entry.calls += 1;
            if (stepFailed(step)) entry.failed += 1;
            used.set(step.name, entry);
        });

        const configured = collectConfiguredTools(agentConfig);
        const seen = new Set(configured.map((tool) => tool.name));
        const rows = configured.map((tool) => ({
            ...tool,
            calls: used.get(tool.name)?.calls ?? 0,
            failed: used.get(tool.name)?.failed ?? 0,
            declared: true,
        }));

        for (const [name, counts] of used) {
            if (seen.has(name)) continue;
            rows.push({ name, origin: 'runtime' as ToolOrigin, ...counts, declared: false });
        }

        // Used tools first, then the rest alphabetically — the ones that ran
        // are what you came to read; the idle ones answer the second question.
        return rows.sort((a, b) => (b.calls - a.calls) || a.name.localeCompare(b.name));
    }, [events, agentConfig]);

    const unnamedSurfaces = countUnnamedToolSurfaces(agentConfig);

    /**
     * Every summarization in the session, oldest first. The LAST one of the
     * agent's own is what the agent works from now: its summary is the agent's
     * memory of everything before it. A sub-agent's passes are listed too (they
     * shrank its context, not the agent's), but they are not counted in the totals.
     */
    const contextPasses = useMemo(() => sessionContextPasses(messages), [messages]);
    const compactions = useMemo(
        () => contextPasses.filter((entry) => entry.kind === 'agent'),
        [contextPasses],
    );
    const reclaimedTokens = compactions.reduce(
        (sum, { compaction }) => sum + Math.max(0, (compaction.tokensBefore ?? 0) - (compaction.tokensAfter ?? 0)),
        0,
    );
    const latestCompaction = compactions[compactions.length - 1]?.compaction;
    /** "Turn 2 · pass 1 · after web_search", "Turn 2 · researcher", "Turn 2" for a turn stored before positions. */
    const passLabel = (entry: ContextPassEntry): string => {
        const turn = Math.floor(entry.turnIndex / 2) + 1;
        if (entry.kind === 'subagent') return tfl('contextSubagentPass', { turn, name: entry.subagentName ?? '' });
        switch (entry.placement.kind) {
            case 'turn_start': return tfl('contextPassStart', { turn, pass: entry.pass });
            case 'after_tool': return tfl('contextPassAfterTool', { turn, pass: entry.pass, after: entry.placement.toolName });
            case 'after_subagents': return tfl('contextPassAfterSubagents', { turn, pass: entry.pass, after: entry.placement.names.join(', ') });
            default: return tfl('contextPassPlain', { turn });
        }
    };

    /** Per-turn cost bars — the shape of the spend, not just its total. */
    const costSeries = useMemo(() => {
        const points = messages
            .map((message, index) => ({ index, cost: message.usage?.costUsd ?? 0 }))
            .filter((point) => point.cost > 0);
        const max = points.reduce((acc, point) => Math.max(acc, point.cost), 0);
        return { points, max };
    }, [messages]);

    return (
        <Tabs
            value={tab}
            onChange={(next) => { tabPicked.current = true; setTab(next); }}
            className={classes.sidePanel}
            classNames={{ list: classes.sideTabs, tab: classes.sideTab }}
        >
            {/*
              The numbers people glance at while chatting stay visible whatever
              tab is open — the tabs are for the detail behind them.
            */}
            <Box className={classes.sideSummary}>
                <Group justify="space-between" wrap="nowrap" gap="xs">
                    <Group gap={6} wrap="nowrap">
                        <span className={status === 'running' ? classes.liveDot : status === 'idle' ? classes.idleDot : classes.waitingDot} />
                        <Text size="xs" fw={600}>{statusLabel}</Text>
                        {stopBadge ? <Badge size="xs" variant="light" color={stopBadge.color}>{ta(stopBadge.key)}</Badge> : null}
                    </Group>
                    <Badge size="xs" variant="light" color={pinnedVersion ? 'teal' : 'gray'}>
                        {pinnedVersion
                            ? `v${pinnedVersion}${Number(pinnedVersion) === publishedVersion ? ' · published' : ''}`
                            : 'draft'}
                    </Badge>
                </Group>
                <div className={classes.statGrid}>
                    <SummaryStat
                        label="Cost"
                        value={`${formatCost(totals.costUsd)}${totals.costComplete ? '' : ' +'}`}
                        hint={totals.costComplete ? undefined : 'Some turns are unpriced — their model has no pricing configured.'}
                    />
                    <SummaryStat label="Tokens" value={formatCompactTokens(totals.totalTokens)} hint={`${formatNumber(totals.totalTokens)} total`} />
                    <SummaryStat label="Turns" value={String(totals.turns)} hint={totals.activeMs ? `${formatDuration(totals.activeMs)} active` : undefined} />
                </div>
            </Box>

            <Tabs.List grow>
                {extraTab ? (
                    <Tabs.Tab value={extraTab.value}>
                        {extraTab.label}{extraTab.count > 0 ? <span className={classes.tabCount}>{extraTab.count}</span> : null}
                    </Tabs.Tab>
                ) : null}
                <Tabs.Tab value="session">{tp('tabSession')}</Tabs.Tab>
                <Tabs.Tab value="events">
                    {tp('tabEvents')}{eventCount > 0 ? <span className={classes.tabCount}>{eventCount}</span> : null}
                </Tabs.Tab>
                <Tabs.Tab value="tools">
                    {tp('tabTools')}{tools.length > 0 ? <span className={classes.tabCount}>{tools.length}</span> : null}
                </Tabs.Tab>
                <Tabs.Tab value="context">
                    {tp('tabContext')}{compactions.length > 0 ? <span className={classes.tabCount}>{compactions.length}</span> : null}
                </Tabs.Tab>
                <Tabs.Tab value="activity">{ta('tabLabel')}</Tabs.Tab>
                {plan ? (
                    <Tabs.Tab value="plan">
                        {tfl('planTab')}<span className={classes.tabCount}>{plan.plan.steps.length}</span>
                    </Tabs.Tab>
                ) : null}
                {files ? (
                    <Tabs.Tab value="files">
                        {tf('tab')}{files.items && files.items.length > 0 ? <span className={classes.tabCount}>{files.items.length}</span> : null}
                    </Tabs.Tab>
                ) : null}
                {showReminders ? (
                    <Tabs.Tab value="reminders">
                        {tr('tab')}{activeReminders > 0 ? <span className={classes.tabCount}>{activeReminders}</span> : null}
                    </Tabs.Tab>
                ) : null}
            </Tabs.List>

            <ScrollArea className={classes.sidePanelBody}>
                {extraTab ? (
                    <Tabs.Panel value={extraTab.value} p="md">
                        {extraTab.panel}
                    </Tabs.Panel>
                ) : null}
                <Tabs.Panel value="session" p="md">
                    <Stack gap="lg">
                        <Stack gap={0}>
                            <MetaRow label="ID" value={<SessionIdValue id={sessionId} />} />
                            <MetaRow label="Created" value={<TimeValue value={createdAt} />} />
                            <MetaRow label="Updated" value={<TimeValue value={updatedAt} />} />
                            <MetaRow label="Agent" value={<Text size="xs" ff="monospace">{agentKey}</Text>} title={agentName} />
                        </Stack>

                        <Box>
                            <Group justify="space-between" align="baseline" mb={6}>
                                <Text size="xs" fw={700} tt="uppercase" c="dimmed">Cost per turn</Text>
                            </Group>
                            {costSeries.points.length > 0 ? (
                                <Group gap={2} align="flex-end" className={classes.costChart}>
                                    {costSeries.points.map((point) => (
                                        <Tooltip
                                            key={point.index}
                                            label={`Turn ${Math.ceil((point.index + 1) / 2)} · ${formatCost(point.cost)}`}
                                            withArrow
                                        >
                                            <UnstyledButton
                                                onClick={() => onGoToTurn(point.index)}
                                                className={classes.costBar}
                                                style={{ height: `${Math.max(8, (point.cost / costSeries.max) * 100)}%` }}
                                            />
                                        </Tooltip>
                                    ))}
                                </Group>
                            ) : (
                                <Text size="xs" c="dimmed">
                                    {totals.turns > 0
                                        ? 'The model used here has no pricing configured.'
                                        : 'No turns yet.'}
                                </Text>
                            )}
                            {!totals.costComplete && costSeries.points.length > 0 ? (
                                <Text size="10px" c="dimmed" mt={4}>
                                    Some turns are unpriced — their model has no pricing configured.
                                </Text>
                            ) : null}
                        </Box>

                        <Box>
                            <Text size="xs" fw={700} tt="uppercase" c="dimmed" mb={6}>Usage</Text>
                            <Table withRowBorders={false} verticalSpacing={4} className={classes.usageTable}>
                                <Table.Tbody>
                                    <UsageRow label="Input tokens" value={formatNumber(totals.inputTokens)} />
                                    <UsageRow label="Output tokens" value={formatNumber(totals.outputTokens)} />
                                    <UsageRow
                                        label="Cache read"
                                        value={formatNumber(totals.cachedInputTokens)}
                                        // Cached tokens are a discounted slice of the input
                                        // tokens above, not an extra charge on top.
                                        hint="Part of the input tokens, billed at the cache-read rate."
                                    />
                                    <UsageRow label="Total tokens" value={formatNumber(totals.totalTokens)} strong />
                                    <UsageRow
                                        label="Active time"
                                        value={formatDuration(totals.activeMs)}
                                        hint="Time the agent spent working, summed over turns."
                                    />
                                </Table.Tbody>
                            </Table>
                        </Box>

                        {sessionContext && Object.keys(sessionContext).length > 0 ? (
                            <Box>
                                <Text size="xs" fw={700} tt="uppercase" c="dimmed" mb={6}>Session context</Text>
                                <Text size="10px" c="dimmed" mb={4}>
                                    Applied to every turn. A per-message override still wins.
                                </Text>
                                <Code block className={classes.sidePanelCode}>
                                    {JSON.stringify(sessionContext, null, 2)}
                                </Code>
                            </Box>
                        ) : null}
                    </Stack>
                </Tabs.Panel>

                <Tabs.Panel value="events" p="md">
                    {eventRows.length === 0 ? (
                        <Text size="xs" c="dimmed">No tool calls in this session yet.</Text>
                    ) : (
                        <Stack gap={4}>
                            {eventRows.map((row) => {
                                switch (row.kind) {
                                    case 'step': {
                                        const { step } = row;
                                        return (
                                            <UnstyledButton key={row.key} onClick={() => onGoToTurn(row.turnIndex)} className={classes.eventRow}>
                                                <Group gap="xs" wrap="nowrap">
                                                    <Badge
                                                        size="xs"
                                                        variant="light"
                                                        color={stepFailed(step) ? 'red' : 'blue'}
                                                        className={classes.eventBadge}
                                                    >
                                                        {row.number}
                                                    </Badge>
                                                    <Box className={classes.eventName}>
                                                        <Text size="xs" ff="monospace" truncate>{step.name}</Text>
                                                        <Group gap={4}>
                                                            {step.subagent ? (
                                                                <Text size="10px" c="violet.6">via {step.subagent}</Text>
                                                            ) : null}
                                                            {step.status && step.status !== 'success' ? (
                                                                <Text size="10px" c={stepFailed(step) ? 'red' : 'dimmed'}>
                                                                    {step.status}
                                                                </Text>
                                                            ) : null}
                                                            {step.fromCache ? (
                                                                <Text size="10px" c="dimmed">cached</Text>
                                                            ) : null}
                                                            {step.summarized ? (
                                                                <Text size="10px" c="orange.7">summarized</Text>
                                                            ) : null}
                                                        </Group>
                                                    </Box>
                                                </Group>
                                            </UnstyledButton>
                                        );
                                    }
                                    case 'plan':
                                        return (
                                            <UnstyledButton key={row.key} onClick={() => goToAnchor(row.turnIndex, row.anchorId)} className={classes.eventRow}>
                                                <Group gap="xs" wrap="nowrap">
                                                    <Badge size="xs" variant="light" color="gray" className={classes.eventBadge}>
                                                        <IconListCheck size={10} />
                                                    </Badge>
                                                    <Text size="xs" ff="monospace" truncate>
                                                        {tfl('eventsPlan', { tool: row.toolName, version: row.version })}
                                                    </Text>
                                                </Group>
                                            </UnstyledButton>
                                        );
                                    case 'subagent': {
                                        const style = subagentStatusStyle(row.status);
                                        return (
                                            <UnstyledButton key={row.key} onClick={() => goToAnchor(row.turnIndex, row.anchorId)} className={classes.eventRow}>
                                                <Group gap="xs" wrap="nowrap">
                                                    <Badge size="xs" variant="light" color="violet" className={classes.eventBadge}>
                                                        <IconGitFork size={10} />
                                                    </Badge>
                                                    <Box className={classes.eventName}>
                                                        <Text size="xs" c="violet.6" truncate>{tfl('eventsSubagent', { name: row.name })}</Text>
                                                        <Text size="10px" c={style.color === 'gray' || style.color === 'teal' ? 'dimmed' : style.color}>
                                                            {tfl(style.labelKey)}{row.stepsNotRecorded ? ` · ${tfl('eventsNotRecorded')}` : ''}
                                                        </Text>
                                                    </Box>
                                                </Group>
                                            </UnstyledButton>
                                        );
                                    }
                                    case 'child':
                                        return (
                                            <UnstyledButton key={row.key} onClick={() => onGoToTurn(row.turnIndex)} className={classes.eventRow} pl={24}>
                                                <Group gap="xs" wrap="nowrap">
                                                    <Text size="xs" ff="monospace" truncate c={row.row.status === 'error' ? 'red' : undefined}>
                                                        {row.row.name}
                                                    </Text>
                                                </Group>
                                            </UnstyledButton>
                                        );
                                    case 'compaction':
                                        return (
                                            <UnstyledButton key={row.key} onClick={() => goToAnchor(row.turnIndex, row.anchorId)} className={classes.eventRow}>
                                                <Group gap="xs" wrap="nowrap">
                                                    <Badge size="xs" variant="light" color={row.failed ? 'orange' : 'indigo'} className={classes.eventBadge}>
                                                        {row.index}
                                                    </Badge>
                                                    <Text size="xs" truncate>{tfl('eventsCompaction', { index: row.index })}</Text>
                                                </Group>
                                            </UnstyledButton>
                                        );
                                }
                            })}
                        </Stack>
                    )}
                </Tabs.Panel>

                <Tabs.Panel value="context" p="md">
                    {contextPasses.length === 0 ? (
                        <Text size="xs" c="dimmed">
                            The agent has not summarized its context in this session — everything said and every
                            tool result is still in front of it. When a run outgrows its context budget, the
                            summaries it makes show up here.
                        </Text>
                    ) : (
                        <Stack gap="lg">
                            <Group gap="lg">
                                <Box>
                                    <Text size="10px" c="dimmed" tt="uppercase" fw={600}>Summarizations</Text>
                                    <Text size="lg" fw={600}>{compactions.length}</Text>
                                </Box>
                                <Box>
                                    <Text size="10px" c="dimmed" tt="uppercase" fw={600}>Tokens reclaimed</Text>
                                    <Text size="lg" fw={600}>{formatCompactTokens(reclaimedTokens)}</Text>
                                </Box>
                            </Group>

                            {latestCompaction ? (
                                <Box>
                                    <Text size="xs" fw={600} mb={4}>What the agent works from now</Text>
                                    <Text size="10px" c="dimmed" mb="xs">
                                        The latest summary stands in for everything before it.
                                    </Text>
                                    <ContextCompactionCard compaction={latestCompaction} compactedTools={latestCompaction.compactedTools} defaultOpen />
                                </Box>
                            ) : null}

                            <Box>
                                <Text size="xs" fw={600} mb={6}>History</Text>
                                <Stack gap={4}>
                                    {contextPasses.map((entry) => {
                                        const { compaction } = entry;
                                        return (
                                            <UnstyledButton
                                                key={entry.key}
                                                onClick={() => goToAnchor(entry.turnIndex, entry.anchorId)}
                                                className={classes.eventRow}
                                            >
                                                <Group gap="xs" wrap="nowrap">
                                                    <Badge
                                                        size="xs"
                                                        variant="light"
                                                        color={compaction.failed ? 'orange' : entry.kind === 'subagent' ? 'violet' : 'indigo'}
                                                        className={classes.eventBadge}
                                                    >
                                                        {entry.kind === 'subagent' ? <IconGitFork size={10} /> : entry.pass}
                                                    </Badge>
                                                    <Box className={classes.eventName}>
                                                        <Text size="xs">{compactionShrinkLabel(compaction) ?? 'Context summarized'}</Text>
                                                        <Text size="10px" c="dimmed">
                                                            {passLabel(entry)}
                                                            {compaction.messagesCompressed ? ` · ${compaction.messagesCompressed} results compacted` : ''}
                                                            {compaction.failed ? ' · fallback' : ''}
                                                        </Text>
                                                    </Box>
                                                </Group>
                                            </UnstyledButton>
                                        );
                                    })}
                                </Stack>
                            </Box>
                        </Stack>
                    )}
                </Tabs.Panel>

                {plan ? (
                    <Tabs.Panel value="plan" p="md">
                        <SessionPlanPanel
                            current={plan}
                            history={history}
                            onGoTo={(entry) => goToAnchor(entry.messageIndex, planAnchorId(entry.plan.version))}
                        />
                    </Tabs.Panel>
                ) : null}

                <Tabs.Panel value="activity" p="md">
                    <SessionActivity
                        agentId={agentId}
                        sessionId={sessionId}
                        active={tab === 'activity'}
                        refreshKey={activityKey}
                    />
                </Tabs.Panel>

                {files ? (
                    <Tabs.Panel value="files" p="md">
                        <SessionFilesPanel
                            agentId={agentId}
                            sessionId={sessionId}
                            files={files.items}
                            failed={files.failed}
                            maxFiles={files.maxFiles}
                            readOnly={files.readOnly}
                            deleting={files.deleting}
                            onDelete={files.onDelete}
                            onRetry={files.onRetry}
                        />
                    </Tabs.Panel>
                ) : null}

                {showReminders ? (
                    <Tabs.Panel value="reminders" p="md">
                        <SessionRemindersPanel agentId={agentId} reminders={reminders} onChanged={() => onRemindersChanged?.()} readOnly={readOnly} />
                    </Tabs.Panel>
                ) : null}

                <Tabs.Panel value="tools" p="md">
                    {tools.length === 0 ? (
                        <Text size="xs" c="dimmed">
                            This agent has no tools bound — it can only answer from the model and its
                            prompt.
                        </Text>
                    ) : (
                        <Stack gap={2}>
                            {tools.map((tool) => (
                                <Group
                                    key={`${tool.origin}:${tool.name}`}
                                    justify="space-between"
                                    wrap="nowrap"
                                    gap="xs"
                                    className={classes.toolRow}
                                >
                                    <Box className={classes.eventName}>
                                        <Text
                                            size="xs"
                                            ff="monospace"
                                            truncate
                                            c={tool.calls > 0 ? undefined : 'dimmed'}
                                        >
                                            {tool.name}
                                        </Text>
                                        <Group gap={4}>
                                            <Text size="10px" c="dimmed">{ORIGIN_LABELS[tool.origin]}</Text>
                                            {tool.sourceKey ? (
                                                <Text size="10px" c="dimmed" truncate>· {tool.sourceKey}</Text>
                                            ) : null}
                                            {tool.failed > 0 ? (
                                                <Text size="10px" c="red">· {tool.failed} failed</Text>
                                            ) : null}
                                        </Group>
                                    </Box>
                                    {tool.calls > 0 ? (
                                        <Badge size="xs" variant="light" className={classes.eventBadge}>
                                            {tool.calls}
                                        </Badge>
                                    ) : (
                                        <Text size="10px" c="dimmed" className={classes.eventBadge}>unused</Text>
                                    )}
                                </Group>
                            ))}
                        </Stack>
                    )}

                    {unnamedSurfaces.subagents > 0 || unnamedSurfaces.skills > 0 ? (
                        <Text size="10px" c="dimmed" mt="sm">
                            {/*
                              Counted, not listed: the SDK names its own control-plane
                              tools from the resolved policy, and inventing those names
                              here would be exactly the plausible-looking lie this panel
                              exists to prevent.
                            */}
                            Plus the SDK&apos;s control-plane tools for{' '}
                            {[
                                unnamedSurfaces.subagents > 0 ? `${unnamedSurfaces.subagents} sub-agent(s)` : null,
                                unnamedSurfaces.skills > 0 ? `${unnamedSurfaces.skills} skill(s)` : null,
                            ].filter(Boolean).join(' and ')}.
                        </Text>
                    ) : null}
                </Tabs.Panel>
            </ScrollArea>
        </Tabs>
    );
}

function SummaryStat({ label, value, hint }: { label: string; value: string; hint?: string }) {
    const body = (
        <Box className={classes.stat}>
            <Text size="10px" c="dimmed" tt="uppercase" fw={600} lts="0.05em">{label}</Text>
            <Text size="sm" fw={600} className={classes.statValue}>{value}</Text>
        </Box>
    );
    return hint ? <Tooltip label={hint} withArrow multiline w={220}>{body}</Tooltip> : body;
}

function MetaRow({ label, value, title }: { label: string; value: React.ReactNode; title?: string }) {
    return (
        <Group justify="space-between" wrap="nowrap" gap="sm" className={classes.metaRow}>
            <Text size="xs" c="dimmed">{label}</Text>
            <Box className={classes.metaValue} title={title}>{value}</Box>
        </Group>
    );
}

function SessionIdValue({ id }: { id: string }) {
    return (
        <CopyButton value={id}>
            {({ copied, copy }) => (
                <Tooltip label={copied ? 'Copied' : id} withArrow>
                    <UnstyledButton onClick={copy} className={classes.copyId}>
                        <Group gap={4} wrap="nowrap">
                            <Text size="xs" ff="monospace" truncate>{id}</Text>
                            {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
                        </Group>
                    </UnstyledButton>
                </Tooltip>
            )}
        </CopyButton>
    );
}

function TimeValue({ value }: { value?: string }) {
    if (!value) return <Text size="xs" c="dimmed">—</Text>;
    return (
        <Tooltip label={new Date(value).toLocaleString()} withArrow>
            <Text size="xs">{formatRelativeTime(value)}</Text>
        </Tooltip>
    );
}

function UsageRow({
    label,
    value,
    strong,
    hint,
}: {
    label: string;
    value: string;
    strong?: boolean;
    hint?: string;
}) {
    const labelNode = <Text size="xs" c={strong ? undefined : 'dimmed'} fw={strong ? 600 : undefined}>{label}</Text>;
    return (
        <Table.Tr>
            <Table.Td>
                {hint ? <Tooltip label={hint} withArrow multiline w={220}>{labelNode}</Tooltip> : labelNode}
            </Table.Td>
            <Table.Td ta="right"><Text size="xs" fw={strong ? 700 : 500}>{value}</Text></Table.Td>
        </Table.Tr>
    );
}

const ORIGIN_LABELS: Record<ToolOrigin, string> = {
    tool: 'tool',
    mcp: 'MCP',
    system: 'built-in',
    knowledge: 'knowledge engine',
    memory: 'memory',
    sandbox: 'sandbox',
    runtime: 'not in config',
};
