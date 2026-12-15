'use client';

/**
 * Approval and question cards for a turn that stopped for a person.
 *
 * Rendered by the transcript on the paused assistant message — the same
 * components serve the live session and a reopened one, because a request that
 * was raised yesterday is answered exactly like one raised a second ago. A
 * settled action shrinks to one line saying how it ended.
 *
 * The cards only collect and validate input (`pendingActions.ts` decides what
 * is sent); the transcript owns the resolve call and the continuation.
 */

import { useEffect, useRef, useState } from 'react';
import {
    Alert,
    Anchor,
    Badge,
    Box,
    Button,
    Checkbox,
    Code,
    Group,
    Paper,
    Radio,
    Stack,
    Text,
    TextInput,
    Textarea,
} from '@mantine/core';
import { IconCheck, IconHandStop, IconHelp, IconInfoCircle, IconKey, IconPlugConnected, IconX } from '@tabler/icons-react';
import { ACCOUNT_CONNECTIONS_HREF } from '@/components/iam/links';
import { onPopupOutcome, openSignInPopup } from '@/components/mcp/mcpOAuthPopup';
import { useTranslations } from '@/lib/i18n';
import {
    answerText,
    mcpOAuthRequestOfView,
    type McpOAuthResolveBody,
    argsDiffer,
    buildAnswers,
    buildApprovalBody,
    emptyDraft,
    formatArgs,
    isAnswerLocked,
    isRequired,
    optionValue,
    parseEditedArgs,
    pickOption,
    resolvedKind,
    showInGroupTarget,
    typeAnswer,
    type AnswerBlockedReason,
    type ApprovalResolveBody,
    type ClientToolResolveBody,
    type PendingActionView,
    type QuestionResolveBody,
    type ResolveBody,
} from './pendingActions';
import classes from './PendingActionCards.module.css';

interface CardProps {
    action: PendingActionView;
    /** Some resolve call is in flight — nothing else can be sent until it returns. */
    busy: boolean;
    /** This very action is the one being sent. */
    resolving: boolean;
    /** Where the agent's approval settings are edited ("View rule" on an approval an exception asked for). */
    ruleHref?: string;
    /**
     * The server says the viewer may not answer this request: every control is disabled, each with `title` = the
     * reason (already worded). Absent = the viewer may answer, or the server could not tell (it decides again).
     */
    lockedReason?: string;
    /**
     * Takes the transcript to the sub-agent group the request came from (it was raised inside a delegation).
     * Absent, or on a request that was not raised by a sub-agent, no link is shown.
     */
    onShowInGroup?: (delegationToolCallId: string, subagent?: string) => void;
}

/** "Show in group ›": the way from a request back to the sub-agent group that raised it. */
function ShowInGroupLink({ action, onShowInGroup }: { action: PendingActionView; onShowInGroup?: CardProps['onShowInGroup'] }) {
    const tf = useTranslations('agents.sessionFlow');
    const target = showInGroupTarget(action);
    if (!onShowInGroup || !target) return null;
    return (
        <Button
            size="compact-xs"
            variant="subtle"
            color="gray"
            mr="auto"
            onClick={() => onShowInGroup(target.delegationToolCallId, target.subagent)}
        >
            {tf('showInGroup')} ›
        </Button>
    );
}

/** Why an approval waits, in one line; nothing for a request stored before the reason was recorded. */
function ApprovalReasonLine({ action, ruleHref }: { action: PendingActionView; ruleHref?: string }) {
    const t = useTranslations('agents.hitl');
    const reason = action.reason;
    if (!reason) return null;
    let text: string;
    if (reason.source === 'exception' && reason.exception) {
        const rule = t('ruleText', {
            field: reason.exception.field ?? t('anyArgumentRule'),
            pattern: reason.exception.pattern,
        });
        text = t('reasonException', { rule });
    } else if (reason.source === 'tool_policy') text = t('reasonToolPolicy');
    else if (reason.source === 'default_policy') text = t('reasonDefaultPolicy');
    else if (reason.text) text = t('reasonOther', { text: reason.text });
    else return null;
    return (
        <Group gap={6} wrap="wrap" data-testid="approval-reason">
            <Text size="xs" c="dimmed">{text}</Text>
            {reason.source === 'exception' && ruleHref ? (
                <Anchor href={ruleHref} size="xs">{t('viewRule')}</Anchor>
            ) : null}
        </Group>
    );
}

export function ToolApprovalCard({
    action,
    busy,
    resolving,
    lockedReason,
    ruleHref,
    onShowInGroup,
    onResolve,
}: CardProps & { onResolve: (body: ApprovalResolveBody) => void }) {
    const t = useTranslations('agents.hitl');
    const locked = lockedReason !== undefined;
    /** Nothing can be changed or sent while a call is in flight, or when the viewer may not answer. */
    const off = busy || locked;
    const why = locked ? lockedReason : undefined;
    const [editing, setEditing] = useState(false);
    const [argsText, setArgsText] = useState(() => formatArgs(action.args));
    const [comment, setComment] = useState('');
    const [remember, setRemember] = useState(false);

    // An exception asked for exactly these arguments: "don't ask again for this tool" would not skip it.
    const askedByException = action.reason?.source === 'exception';

    const parsed = editing ? parseEditedArgs(argsText) : null;
    const argsError = parsed && !parsed.ok
        ? (parsed.error === 'invalid_json' ? t('argsInvalidJson') : t('argsNotObject'))
        : null;
    const edited = parsed?.ok ? parsed.value : undefined;
    const changed = Boolean(edited && argsDiffer(action.args, edited));

    const send = (decision: 'allow' | 'deny') => {
        if (locked) return;
        if (decision === 'allow' && argsError) return;
        onResolve(buildApprovalBody({
            decision,
            comment,
            edited,
            original: action.args,
            remember: remember && !askedByException,
        }));
    };

    return (
        <Paper withBorder radius="md" p="sm" className={classes.card} data-locked={locked ? 'true' : undefined}>
            <Stack gap="xs">
                <Group gap={6} wrap="wrap">
                    <Badge size="xs" variant="light" color="orange" leftSection={<IconHandStop size={10} />}>
                        {t('approvalNeeded')}
                    </Badge>
                    <Text size="sm" fw={600} ff="monospace">{action.toolName ?? '—'}</Text>
                    {action.subagent ? <Badge size="xs" variant="outline" color="violet">{t('askedBySubagent', { name: action.subagent })}</Badge> : null}
                    {changed ? <Badge size="xs" variant="outline" color="orange">{t('argsEdited')}</Badge> : null}
                </Group>
                <ApprovalReasonLine action={action} ruleHref={ruleHref} />

                <Box>
                    <Group justify="space-between" mb={2}>
                        <Text size="10px" c="dimmed" tt="uppercase" fw={600}>{t('arguments')}</Text>
                        <Button
                            size="compact-xs"
                            variant="subtle"
                            color="gray"
                            disabled={off}
                            title={why}
                            onClick={() => {
                                if (editing) setArgsText(formatArgs(action.args));
                                setEditing((value) => !value);
                            }}
                        >
                            {editing ? t('resetArguments') : t('editArguments')}
                        </Button>
                    </Group>
                    {editing ? (
                        <Textarea
                            className={classes.argsEditor}
                            value={argsText}
                            onChange={(event) => setArgsText(event.currentTarget.value)}
                            autosize
                            minRows={3}
                            maxRows={14}
                            error={argsError}
                            disabled={off}
                            aria-label={t('arguments')}
                        />
                    ) : (
                        <Code block className={classes.args}>{formatArgs(action.args)}</Code>
                    )}
                </Box>

                <Textarea
                    size="xs"
                    label={t('denyReason')}
                    placeholder={t('denyReasonPlaceholder')}
                    value={comment}
                    onChange={(event) => setComment(event.currentTarget.value)}
                    autosize
                    minRows={1}
                    maxRows={4}
                    disabled={off}
                    title={why}
                />
                {askedByException ? (
                    <Text size="xs" c="dimmed">{t('rememberNotForException')}</Text>
                ) : (
                    <Checkbox
                        size="xs"
                        label={t('remember')}
                        checked={remember}
                        onChange={(event) => setRemember(event.currentTarget.checked)}
                        disabled={off}
                        title={why}
                    />
                )}

                <Group justify="flex-end" gap="xs">
                    <ShowInGroupLink action={action} onShowInGroup={onShowInGroup} />
                    <Button
                        size="xs"
                        variant="default"
                        color="red"
                        leftSection={<IconX size={13} />}
                        disabled={off}
                        title={why}
                        loading={resolving && busy}
                        onClick={() => send('deny')}
                    >
                        {t('deny')}
                    </Button>
                    <Button
                        size="xs"
                        leftSection={<IconCheck size={13} />}
                        disabled={off || Boolean(argsError)}
                        title={why}
                        loading={resolving && busy}
                        onClick={() => send('allow')}
                    >
                        {t('approve')}
                    </Button>
                </Group>
            </Stack>
        </Paper>
    );
}

export function QuestionCard({
    action,
    busy,
    resolving,
    lockedReason,
    onShowInGroup,
    onResolve,
}: CardProps & { onResolve: (body: QuestionResolveBody) => void }) {
    const t = useTranslations('agents.hitl');
    const locked = lockedReason !== undefined;
    const off = busy || locked;
    const why = locked ? lockedReason : undefined;
    const questions = action.questions ?? [];
    const [draft, setDraft] = useState(() => emptyDraft(questions));
    const built = buildAnswers(questions, draft);
    // The SDK allows typed answers unless the agent turned them off.
    const freeText = action.allowFreeText !== false;

    return (
        <Paper withBorder radius="md" p="sm" className={classes.card} data-locked={locked ? 'true' : undefined}>
            <Stack gap="sm">
                <Group gap={6}>
                    <Badge size="xs" variant="light" color="orange" leftSection={<IconHelp size={10} />}>
                        {t('questionNeeded')}
                    </Badge>
                    {action.subagent ? <Badge size="xs" variant="outline" color="violet">{t('askedBySubagent', { name: action.subagent })}</Badge> : null}
                </Group>

                {questions.map((question, index) => {
                    const options = question.options ?? [];
                    const picked = draft.picked[index] ?? [];
                    const canType = freeText || options.length === 0;
                    return (
                        <Stack key={`${index}-${question.question}`} gap={6}>
                            <Group gap={6} wrap="wrap" align="center">
                                {question.header ? (
                                    <Badge size="xs" variant="outline" color="gray">{question.header}</Badge>
                                ) : null}
                                <Text size="sm" fw={500}>
                                    {question.question}
                                    {isRequired(question) ? (
                                        <Text component="span" c="red" aria-label={t('required')}> *</Text>
                                    ) : null}
                                </Text>
                            </Group>

                            {options.length > 0 ? (
                                question.multiSelect ? (
                                    <Checkbox.Group
                                        value={picked}
                                        onChange={(values) => setDraft((current) => ({
                                            ...current,
                                            picked: current.picked.map((entry, i) => (i === index ? values : entry)),
                                        }))}
                                        description={t('pickMany')}
                                    >
                                        <Stack gap={6} mt={6}>
                                            {options.map((option) => (
                                                <Checkbox
                                                    key={optionValue(option)}
                                                    value={optionValue(option)}
                                                    label={option.label}
                                                    description={option.description}
                                                    size="xs"
                                                    disabled={off}
                                                    title={why}
                                                    classNames={{ description: classes.optionDescription }}
                                                />
                                            ))}
                                        </Stack>
                                    </Checkbox.Group>
                                ) : (
                                    <Radio.Group
                                        value={picked[0] ?? ''}
                                        onChange={(value) => setDraft((current) => pickOption(current, index, question, value))}
                                        description={t('pickOne')}
                                    >
                                        <Stack gap={6} mt={6}>
                                            {options.map((option) => (
                                                <Radio
                                                    key={optionValue(option)}
                                                    value={optionValue(option)}
                                                    label={option.label}
                                                    description={option.description}
                                                    size="xs"
                                                    disabled={off}
                                                    title={why}
                                                    classNames={{ description: classes.optionDescription }}
                                                />
                                            ))}
                                        </Stack>
                                    </Radio.Group>
                                )
                            ) : null}

                            {canType ? (
                                <TextInput
                                    size="xs"
                                    placeholder={options.length > 0
                                        ? t('otherAnswer')
                                        : (question.placeholder ?? t('answerPlaceholder'))}
                                    value={draft.typed[index] ?? ''}
                                    onChange={(event) => {
                                        const text = event.currentTarget.value;
                                        setDraft((current) => typeAnswer(current, index, question, text));
                                    }}
                                    disabled={off}
                                    title={why}
                                    aria-label={question.question}
                                />
                            ) : null}
                        </Stack>
                    );
                })}

                {!built.ok ? <Text size="xs" c="dimmed">{t('answerRequired')}</Text> : null}

                <Group justify="flex-end" gap="xs">
                    <ShowInGroupLink action={action} onShowInGroup={onShowInGroup} />
                    <Button
                        size="xs"
                        variant="default"
                        disabled={off}
                        title={why}
                        loading={resolving && busy}
                        onClick={() => { if (!locked) onResolve({ answers: {}, cancelled: true }); }}
                    >
                        {t('skip')}
                    </Button>
                    <Button
                        size="xs"
                        leftSection={<IconCheck size={13} />}
                        disabled={off || !built.ok}
                        title={why}
                        loading={resolving && busy}
                        onClick={() => { if (built.ok && !locked) onResolve({ answers: built.answers }); }}
                    >
                        {t('send')}
                    </Button>
                </Group>
            </Stack>
        </Paper>
    );
}

/**
 * A client tool the agent's caller runs. In the playground nobody is running it,
 * so the person testing can type the result themself ("Send result"), give up on
 * the call (the model reads that as the tool failing), or leave it open for an
 * external system - a webhook receiver, an API client - to answer on the actions
 * endpoint.
 */
function ClientToolCard({
    action,
    busy,
    resolving,
    onResolve,
}: CardProps & { onResolve: (body: ClientToolResolveBody) => void }) {
    const t = useTranslations('agents.hitl');
    const [resultText, setResultText] = useState('');
    return (
        <Paper withBorder radius="md" p="sm" className={classes.card}>
            <Stack gap="xs">
                <Group gap={6} wrap="wrap">
                    <Badge size="xs" variant="light" color="blue" leftSection={<IconPlugConnected size={10} />}>
                        {t('clientToolWaiting')}
                    </Badge>
                    <Text size="sm" fw={600} ff="monospace">{action.toolName ?? '—'}</Text>
                    {action.timeoutSeconds ? <Badge size="xs" variant="outline" color="gray">{t('clientToolTimeout', { seconds: action.timeoutSeconds })}</Badge> : null}
                </Group>
                {action.args !== undefined ? (
                    <Box>
                        <Text size="10px" c="dimmed" tt="uppercase" fw={600} mb={2}>{t('arguments')}</Text>
                        <Code block className={classes.args}>{formatArgs(action.args)}</Code>
                    </Box>
                ) : null}
                <Text size="xs" c="dimmed">{t('clientToolHint')}</Text>
                <Textarea
                    size="xs"
                    autosize
                    minRows={2}
                    maxRows={8}
                    label={t('clientToolResult')}
                    placeholder={t('clientToolResultPlaceholder')}
                    value={resultText}
                    onChange={(event) => setResultText(event.currentTarget.value)}
                    disabled={busy}
                    styles={{ input: { fontFamily: 'var(--mantine-font-family-monospace)' } }}
                />
                <Group justify="flex-end" gap="xs">
                    <Button
                        size="xs"
                        variant="default"
                        color="gray"
                        disabled={busy}
                        loading={resolving && busy}
                        onClick={() => onResolve({ error: t('clientToolGivenUp') })}
                    >
                        {t('clientToolGiveUp')}
                    </Button>
                    <Button
                        size="xs"
                        disabled={busy || resultText.trim() === ''}
                        loading={resolving && busy}
                        onClick={() => onResolve({ output: parseClientToolResult(resultText) })}
                    >
                        {t('clientToolSend')}
                    </Button>
                </Group>
            </Stack>
        </Paper>
    );
}

/**
 * A tool that works with the person's own account on an MCP server they have not connected (or must sign in to again).
 * "Connect account" opens the sign-in in a popup (mcpOAuthPopup.ts); when it comes back connected, the card answers
 * "connected" by itself and the same call runs again. "I have connected" covers a blocked popup or a sign-in done
 * elsewhere; "Give up" lets the model go on without the tool. Only the person whose account it is can say
 * "connected" (the server checks it, and that they really are).
 */
function McpOAuthCard({
    action,
    busy,
    resolving,
    lockedReason,
    onShowInGroup,
    onResolve,
}: CardProps & { onResolve: (body: McpOAuthResolveBody) => void }) {
    const t = useTranslations('agents.hitl');
    const request = mcpOAuthRequestOfView(action);
    const locked = lockedReason !== undefined;
    const off = busy || locked;
    const why = locked ? lockedReason : undefined;
    const [waiting, setWaiting] = useState(false);
    const [blocked, setBlocked] = useState(false);
    const latest = useRef({ onResolve, off });
    latest.current = { onResolve, off };
    const serverId = request?.serverId;

    // The popup reports how the sign-in ended (same origin only); a connected one answers the request.
    useEffect(() => {
        if (!serverId) return undefined;
        return onPopupOutcome((outcome) => {
            if (outcome.serverId !== serverId) return;
            setWaiting(false);
            if (outcome.ok && !latest.current.off) latest.current.onResolve({ connected: true });
        });
    }, [serverId]);

    if (!request) return null;
    const connect = () => {
        if (off) return;
        const popup = openSignInPopup(request.serverId);
        setBlocked(!popup);
        setWaiting(Boolean(popup));
    };

    return (
        <Paper withBorder radius="md" p="sm" className={classes.card} data-locked={locked ? 'true' : undefined} data-testid="mcp-oauth-card">
            <Stack gap="xs">
                <Group gap={6} wrap="wrap">
                    <Badge size="xs" variant="light" color="blue" leftSection={<IconKey size={10} />}>
                        {t('mcpOAuthWaiting')}
                    </Badge>
                    <Text size="sm" fw={600}>{request.serverName}</Text>
                    {action.toolName ? <Text size="xs" ff="monospace" c="dimmed">{action.toolName}</Text> : null}
                    {action.subagent ? <Badge size="xs" variant="outline" color="violet">{t('askedBySubagent', { name: action.subagent })}</Badge> : null}
                </Group>
                <Text size="sm">
                    {request.reason === 'needs_reauth'
                        ? t('mcpOAuthNeedsReauth', { server: request.serverName })
                        : t('mcpOAuthNotConnected', { server: request.serverName, tool: action.toolName ?? '—' })}
                </Text>
                <Text size="xs" c="dimmed">{t('mcpOAuthHint')}</Text>
                {blocked ? (
                    <Alert variant="light" color="orange" p="xs" icon={<IconInfoCircle size={14} />}>
                        <Text size="xs">{t('mcpOAuthPopupBlocked')}</Text>
                        <Anchor href={`${ACCOUNT_CONNECTIONS_HREF}?server=${encodeURIComponent(request.serverId)}`} target="_blank" rel="noopener" size="xs">
                            {t('mcpOAuthPopupBlockedLink')} ›
                        </Anchor>
                    </Alert>
                ) : null}
                <Group justify="flex-end" gap="xs">
                    <ShowInGroupLink action={action} onShowInGroup={onShowInGroup} />
                    <Button
                        size="xs"
                        variant="default"
                        color="gray"
                        disabled={off}
                        title={why}
                        loading={resolving && busy}
                        onClick={() => { if (!off) onResolve({ cancelled: true }); }}
                    >
                        {t('mcpOAuthGiveUp')}
                    </Button>
                    <Button
                        size="xs"
                        variant="default"
                        disabled={off}
                        title={why}
                        loading={resolving && busy}
                        onClick={() => { if (!off) onResolve({ connected: true }); }}
                    >
                        {t('mcpOAuthContinue')}
                    </Button>
                    <Button
                        size="xs"
                        leftSection={<IconPlugConnected size={13} />}
                        disabled={off}
                        title={why}
                        variant={waiting ? 'light' : 'filled'}
                        onClick={connect}
                    >
                        {waiting ? t('mcpOAuthWaitingPopup') : t('mcpOAuthConnect')}
                    </Button>
                </Group>
            </Stack>
        </Paper>
    );
}

/** What the person typed as the tool's result: JSON when it is JSON, otherwise the text itself. */
export function parseClientToolResult(text: string): unknown {
    const trimmed = text.trim();
    try {
        return JSON.parse(trimmed);
    } catch {
        return trimmed;
    }
}

/** One line for an action that is no longer open. */
function SettledAction({ action }: { action: PendingActionView }) {
    const t = useTranslations('agents.hitl');
    const kind = resolvedKind(action);
    if (!kind) return null;

    const label = {
        approved: t('approved'),
        approved_edited: t('approvedEdited'),
        denied: action.resolution?.comment
            ? t('deniedWithReason', { reason: action.resolution.comment })
            : t('denied'),
        answered: t('answered'),
        skipped: t('skipped'),
        expired: t('expired'),
        cancelled: t('cancelled'),
        tool_ran: t('clientToolRan'),
        tool_failed: action.resolution?.timedOut ? t('clientToolTimedOut') : t('clientToolFailed'),
        signed_in: t('mcpOAuthConnected'),
        sign_in_skipped: action.resolution?.timedOut ? t('mcpOAuthTimedOut') : t('mcpOAuthGivenUp'),
    }[kind];
    const tone = kind === 'approved' || kind === 'approved_edited' || kind === 'answered' || kind === 'tool_ran' || kind === 'signed_in'
        ? classes.settledApproved
        : kind === 'denied' ? classes.settledDenied : '';
    const answers = kind === 'answered' ? action.resolution?.answers : undefined;

    return (
        <Paper withBorder radius="md" px="sm" py={6} className={`${classes.card} ${classes.settled} ${tone}`}>
            <Stack gap={2}>
                <Group gap={6} wrap="wrap">
                    {kind === 'denied' || kind === 'expired' || kind === 'cancelled' || kind === 'tool_failed' || kind === 'sign_in_skipped'
                        ? <IconX size={13} />
                        : <IconCheck size={13} />}
                    <Text size="xs" fw={600}>{label}</Text>
                    {action.toolName ? <Text size="xs" ff="monospace" c="dimmed">{action.toolName}</Text> : null}
                    {action.resolution?.rememberForSession ? (
                        <Badge size="xs" variant="outline" color="gray">{t('rememberedNote')}</Badge>
                    ) : null}
                </Group>
                {answers ? (
                    <Stack gap={0}>
                        {Object.entries(answers).map(([question, value]) => (
                            <Text key={question} size="xs" c="dimmed">
                                {question} — <Text component="span" c="inherit" fw={500}>{answerText(value)}</Text>
                            </Text>
                        ))}
                    </Stack>
                ) : null}
            </Stack>
        </Paper>
    );
}

/** The sentence (`agents.hitl.*`) for each reason the server gives why the viewer cannot answer. */
const BLOCKED_TEXT: Record<AnswerBlockedReason, string> = {
    approvers_owner: 'blockedApproversOwner',
    approvers_admin: 'blockedApproversAdmin',
    approvers_member: 'blockedApproversMember',
    session_owner: 'blockedSessionOwner',
    policy: 'blockedPolicy',
    restricted: 'blockedRestricted',
    unavailable: 'blockedUnavailable',
};

export interface PendingActionListProps {
    actions: PendingActionView[];
    /** A resolve call is in flight. */
    busy: boolean;
    /** The action being sent, if any. */
    resolvingId?: string | null;
    onResolve: (actionId: string, body: ResolveBody) => void;
    /**
     * Why the server says the viewer cannot answer an open request, when it does: a notice above the open requests,
     * and every control of the open cards disabled (`title` = the reason). The one exception is `unavailable`
     * (the server could not check): that is no "no", so the notice is shown and the cards stay usable - the
     * server decides again when the answer is sent.
     */
    blocked?: AnswerBlockedReason | null;
    /**
     * The verdict per open request (`answerBlockedById`), when the caller has it: only the requests the viewer may
     * not answer lock, so a question they may answer is not locked by an approval they may not. Without it the
     * single `blocked` verdict applies to every open card.
     */
    blockedById?: Readonly<Record<string, AnswerBlockedReason>>;
    /** A request raised inside a sub-agent's delegation links back to its group: the transcript opens the group and scrolls to it. */
    onShowInGroup?: (delegationToolCallId: string, subagent?: string) => void;
    /** Where the agent's approval settings are edited: an approval an exception asked for links there. */
    ruleHref?: string;
}

/** The approvals and questions a paused turn is waiting on, open ones as cards and the rest as one-liners. */
export default function PendingActionList({ actions, busy, resolvingId, onResolve, blocked, blockedById, onShowInGroup, ruleHref }: PendingActionListProps) {
    const t = useTranslations('agents.hitl');
    if (actions.length === 0) return null;
    const open = actions.some((action) => action.status === 'pending');
    /** The words for the reason this request is locked, or undefined when its controls stay usable. */
    const lockedReasonOf = (action: PendingActionView): string | undefined => {
        const reason = blockedById ? blockedById[action.id] : blocked;
        return reason && isAnswerLocked(reason) ? t(BLOCKED_TEXT[reason]) : undefined;
    };
    return (
        <Stack gap="xs" mt="xs">
            {open && blocked ? (
                <Alert variant="light" color={blocked === 'unavailable' ? 'orange' : 'gray'} icon={<IconInfoCircle size={14} />} p="xs" data-testid="answer-blocked">
                    <Text size="xs">{t(BLOCKED_TEXT[blocked])}</Text>
                </Alert>
            ) : null}
            {actions.map((action) => {
                if (action.status !== 'pending') return <SettledAction key={action.id} action={action} />;
                if (action.kind === 'mcp_oauth') {
                    return (
                        <McpOAuthCard
                            key={action.id}
                            action={action}
                            busy={busy}
                            resolving={resolvingId === action.id}
                            lockedReason={lockedReasonOf(action)}
                            onShowInGroup={onShowInGroup}
                            onResolve={(body) => onResolve(action.id, body)}
                        />
                    );
                }
                if (action.kind === 'client_tool') {
                    return (
                        <ClientToolCard
                            key={action.id}
                            action={action}
                            busy={busy}
                            resolving={resolvingId === action.id}
                            onResolve={(body) => onResolve(action.id, body)}
                        />
                    );
                }
                return action.kind === 'user_question' ? (
                    <QuestionCard
                        key={action.id}
                        action={action}
                        busy={busy}
                        resolving={resolvingId === action.id}
                        lockedReason={lockedReasonOf(action)}
                        onShowInGroup={onShowInGroup}
                        onResolve={(body) => onResolve(action.id, body)}
                    />
                ) : (
                    <ToolApprovalCard
                        key={action.id}
                        action={action}
                        busy={busy}
                        resolving={resolvingId === action.id}
                        lockedReason={lockedReasonOf(action)}
                        ruleHref={ruleHref}
                        onShowInGroup={onShowInGroup}
                        onResolve={(body) => onResolve(action.id, body)}
                    />
                );
            })}
        </Stack>
    );
}
