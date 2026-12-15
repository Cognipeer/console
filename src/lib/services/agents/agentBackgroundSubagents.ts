/**
 * Background sub-agents: with `config.backgroundSubagents.enabled`, the agent's ordinary delegation (`delegate_to`,
 * `spawn_subagents_parallel`) does not wait for the sub-agent. The model is not given a tool of its own for it.
 *
 * - Each sub-agent of the roster gets a `dispatch` (`buildBackgroundSubagentDispatch`): the SDK hands it a delegated
 *   task, and it starts the sub-agent as a real, queued AgentRun on a conversation of its own and answers at once
 *   (`status: "started"`). The run carries its parent in its metadata (`BG_META`), sealed.
 * - One runner for both kinds: a `ref` sub-agent runs its own agent; an `inline` one runs its parent's agent at the
 *   version of the parent's turn, with the config of its inline entry (agentInlineSubagentRun.ts).
 * - When the caps are full (children running at once, started per session), the task is too long or this run is
 *   itself a background child at the depth limit, `dispatch` says no and the SDK runs the sub-agent in this turn, as
 *   it would without the setting.
 * - The children one turn hands over are a group (`BG_META.group`). Their results come back together: once every one
 *   of them has ended and the parent session is idle (the delegating turn, or any turn, is over), ONE message holding
 *   all of them is written into the PARENT session's inbox (`deliverBackgroundGroup`), which starts one follow-up turn
 *   of the parent on the agent version of the delegating turn. A child that ends while the session is busy leaves it to
 *   the end of that turn (`backgroundGroupsAfterTurn`). A group whose children were all stopped writes nothing. The
 *   children carry the durable record (`BG_META.reported`): a group not written yet is written at the session's next
 *   idle moment however long it waited (an approval may take a day), and one message holds the whole group within
 *   what the inbox takes (`backgroundGroupText`).
 * - Until then the parent can look at them (`check_background_tasks`): what is still at work, and what the finished
 *   ones returned.
 *
 * A child runs unattended: a tool that needs an approval is refused, nobody could answer it. Cascade cancel with the
 * parent run. The session's screens show each child as a card (`backgroundTaskOf`).
 */

import { randomUUID } from 'node:crypto';
import type { SubagentDef as AgentSdkSubagentDef, SubagentDispatchOutcome, createTool as CreateSdkTool, ToolInterface as AgentSdkToolInterface } from '@cognipeer/agent-sdk';
import { createLogger } from '@/lib/core/logger';
import type { DatabaseProvider } from '@/lib/database/provider/contract';
import type { IAgentConfig, IAgentConversation, IAgentConversationWithMessages, IAgentRun, IAgentSubagent } from '@/lib/database/provider/types.domain';
import { findConversationWithMessages } from './conversationMessages';
import { enqueueSystemSessionInput } from '@/enterprise/agent-rooms';
import { decryptObject, encryptObject } from '@/lib/utils/crypto';
import type { AgentRuntimeContext } from '@/lib/services/runtimeContext';
import { DEVICE_CONTENT_TAG } from '@/lib/services/rag/access/exposure';
import { BG_RESULT_KEY } from './agentBackgroundResults';
import { BACKGROUND_TASK_MAX_CHARS, type ResolvedBackgroundSubagentsConfig } from './agentBackgroundSubagentsConfig';
import {
  inlineSubagentRunConfig,
  isInlineSubagentTarget,
  isOwnerReachGrant,
  withOwnerReach,
  type InlineSubagentReach,
  type InlineSubagentTarget,
  type OwnerReachGrant,
} from './agentInlineSubagentRun';

const logger = createLogger('agent-background-subagents');

/** What a child run (and its conversation) carries about its parent. Run metadata values are strings. */
export const BG_META = {
  parentRun: 'bg_parent_run',
  parentConversation: 'bg_parent_conversation',
  rootRun: 'bg_root_run',
  depth: 'bg_depth',
  name: 'bg_name',
  /** The parent's delegation tool call (`<id>#<index>` inside a parallel call): where its card belongs. */
  toolCall: 'bg_tool_call',
  /** The inline sub-agent of the parent's agent this run executes; absent for a `ref` child. */
  inline: 'bg_inline',
  /** The turn that handed it over: its children report back together (absent on a child started before groups). */
  group: 'bg_group',
  /**
   * When its group was written into the parent's inbox, or found to have nothing to write (stopped whole, answered
   * already): set on every member by `deliverBackgroundGroup`. A group without it is still owed to its parent,
   * however long ago it ended.
   */
  reported: 'bg_reported',
} as const;

/**
 * The run metadata keys that belong to the platform. A caller cannot set them (`parseRunMetadata` refuses them,
 * `startAgentRun` drops them): only a run the platform started for a sub-agent carries them, stamped with a seal
 * (`backgroundRunMetadata`) that delivery checks (`readBackgroundSeal`) before anything is written into a session.
 */
export const BG_RESERVED_PREFIX = 'bg_';
const BG_SEAL_KEY = 'bg_seal';

/** The caller's metadata without the platform's keys. */
export function withoutReservedRunMetadata(metadata: Record<string, string> | null | undefined): Record<string, string> | null {
  if (!metadata) return null;
  const kept = Object.entries(metadata).filter(([key]) => !key.toLowerCase().startsWith(BG_RESERVED_PREFIX));
  return kept.length > 0 ? Object.fromEntries(kept) : null;
}

/** What the platform knows about the turn that started a child; set only by `startChildRun`. */
export interface BackgroundParent {
  conversationId: string;
  runId?: string;
  rootRunId: string;
  depth: number;
  name: string;
  /** The delegation tool call of the parent's turn that started it. */
  toolCallId?: string;
  /** Set for an inline sub-agent: what the run executes, pinned at the delegation (agentInlineSubagentRun.ts). */
  inline?: InlineSubagentTarget;
  /**
   * Set when the delegating turn ran an owned agent (a flow's, a person's own): how that turn reached it. The child's own
   * run never uses it; the parent's turn its result starts does, in that agent's session only (`parentFollowUpContext`).
   */
  ownerReach?: OwnerReachGrant;
  /** The turn that handed it over (one id per turn): the children of a group report back together, once. */
  group?: string;
  /**
   * The agent and version the delegating turn ran (`null`: the draft, as the playground runs): the follow-up turn its
   * group's result starts runs the same, in that agent's session only.
   */
  turnAgent?: BackgroundTurnAgent;
}

/** The agent and version a delegating turn ran (`version: null` = the draft). */
export interface BackgroundTurnAgent {
  agentKey: string;
  version: number | null;
}

function isBackgroundTurnAgent(value: unknown): value is BackgroundTurnAgent {
  if (!value || typeof value !== 'object') return false;
  const { agentKey, version } = value as Record<string, unknown>;
  return typeof agentKey === 'string' && agentKey !== ''
    && (version === null || (typeof version === 'number' && Number.isInteger(version) && version > 0));
}

/**
 * The metadata of a run: the caller's own keys (never a reserved one) and, for a child the platform started, its
 * parent link plus a seal over who it belongs to (tenant, project, the turn's person, the parent session). The seal is
 * authenticated encryption, so a link written by anybody else cannot carry a valid one.
 */
export function backgroundRunMetadata(
  callerMetadata: Record<string, string> | null | undefined,
  parent: BackgroundParent | undefined,
  owner: { tenantId: string; projectId: string; userId: string; runtimeContext?: AgentRuntimeContext | null },
): Record<string, string> | null {
  const own = withoutReservedRunMetadata(callerMetadata);
  if (!parent) return own;
  return {
    ...own,
    [BG_META.parentConversation]: parent.conversationId,
    [BG_META.name]: parent.name,
    [BG_META.depth]: String(parent.depth),
    [BG_META.rootRun]: parent.rootRunId,
    ...(parent.runId ? { [BG_META.parentRun]: publicId(parent.runId) } : {}),
    ...(parent.toolCallId ? { [BG_META.toolCall]: parent.toolCallId } : {}),
    ...(parent.inline ? { [BG_META.inline]: parent.inline.name } : {}),
    ...(parent.group ? { [BG_META.group]: parent.group } : {}),
    [BG_SEAL_KEY]: encryptObject({
      v: 1, t: owner.tenantId, p: owner.projectId, u: owner.userId, c: parent.conversationId,
      // The caller's context travels sealed, so the parent's follow-up turn runs as that caller (token, via, knowledge access).
      ...(owner.runtimeContext ? { x: owner.runtimeContext } : {}),
      // What an inline run executes (entry, agent, pinned config, the parent's reach) is read from the seal only, never
      // from the plain metadata key.
      ...(parent.inline ? { i: parent.inline } : {}),
      // How an owned parent's delegating turn reached its agent: its result's follow-up turn reaches it the same way.
      ...(parent.ownerReach ? { r: parent.ownerReach } : {}),
      // The group and the delegating turn's agent version: read from the seal only.
      ...(parent.group ? { g: parent.group } : {}),
      ...(parent.turnAgent ? { a: parent.turnAgent } : {}),
    }),
  };
}

/**
 * The context the parent's turn that a child's result starts runs with: the caller the child acted for and, when the
 * delegating turn ran an owned agent, the reach that turn had, applied only in that same agent's session. The child's
 * own context (`source: 'subagent'`) would not reach an owned agent.
 */
export function parentFollowUpContext(
  sealed: { runtimeContext?: AgentRuntimeContext; ownerReach?: OwnerReachGrant },
  parentAgentKey: string,
): AgentRuntimeContext | undefined {
  const grant = sealed.ownerReach;
  if (!grant || grant.agentKey !== parentAgentKey) return sealed.runtimeContext;
  return withOwnerReach(sealed.runtimeContext, grant.reach);
}

/**
 * The parent session a child may report into: only when its seal opens and names this run's own tenant, project and
 * person and the session its metadata points at. Null for any other run, whatever its metadata says. `inline` is what
 * the run executes as an inline sub-agent (sealed by the platform when it started the run).
 */
export interface BackgroundSeal {
  conversationId: string;
  runtimeContext?: AgentRuntimeContext;
  inline?: InlineSubagentTarget;
  ownerReach?: OwnerReachGrant;
  group?: string;
  turnAgent?: BackgroundTurnAgent;
}

export function readBackgroundSeal(
  run: Pick<IAgentRun, 'tenantId' | 'projectId' | 'userId' | 'metadata'>,
): BackgroundSeal | null {
  const sealed = run.metadata?.[BG_SEAL_KEY];
  const claimed = run.metadata?.[BG_META.parentConversation];
  if (!sealed || !claimed) return null;
  try {
    const seal = decryptObject<{ v?: number; t?: string; p?: string; u?: string; c?: string; x?: AgentRuntimeContext; i?: unknown; r?: unknown; g?: unknown; a?: unknown }>(sealed);
    if (seal.v !== 1 || seal.t !== run.tenantId || seal.p !== run.projectId || seal.u !== run.userId || seal.c !== claimed) return null;
    // (the group the metadata names must be the sealed one: the children of a group are found by that key)
    const group = typeof seal.g === 'string' && seal.g !== '' && seal.g === run.metadata?.[BG_META.group] ? seal.g : undefined;
    return {
      conversationId: claimed,
      ...(seal.x ? { runtimeContext: seal.x } : {}),
      ...(isInlineSubagentTarget(seal.i) ? { inline: seal.i } : {}),
      ...(isOwnerReachGrant(seal.r) ? { ownerReach: seal.r } : {}),
      ...(group ? { group } : {}),
      ...(isBackgroundTurnAgent(seal.a) ? { turnAgent: seal.a } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * What a run executes as an inline sub-agent, when the platform started it as one (`AgentChatRequest.inlineSubagent`):
 * only for a run of the agent the target was sealed for.
 */
export function inlineSubagentOfRun(run: Pick<IAgentRun, 'tenantId' | 'projectId' | 'userId' | 'metadata' | 'agentKey'>): InlineSubagentTarget | undefined {
  if (!run.metadata?.[BG_META.inline]) return undefined;
  const inline = readBackgroundSeal(run)?.inline;
  return inline && inline.agentKey === run.agentKey ? inline : undefined;
}

/** The conversation metadata key of a child's own session. */
export const BG_CONVERSATION_KEY = 'backgroundSubagent';

const ACTIVE_STATUSES: IAgentRun['status'][] = ['scheduled', 'queued', 'running', 'requires_action'];
const TASKS_LIST_LIMIT = 200;
const RESULT_MAX_CHARS = 24_000;

export interface BackgroundSubagentScope {
  tenantDbName: string;
  tenantId: string;
  projectId: string;
}

/**
 * The agent version a turn runs, which its background children run on (inline) and their results' turn comes back to
 * (`turnAgent`): the version the run resolved (an API turn, a resumed one), else the one a portal or playground turn
 * picked, as its reminders record it (that path resolves its own snapshot and does not hand the run a `version`).
 * `null`: the draft.
 */
export function backgroundTurnVersion(turn: {
  version?: number | null;
  reminders?: { version?: number; usePublished?: boolean };
}): number | null {
  if (typeof turn.version === 'number') return turn.version;
  return turn.reminders?.usePublished === true && typeof turn.reminders.version === 'number' ? turn.reminders.version : null;
}

export interface BackgroundSubagentDeps {
  scope: BackgroundSubagentScope;
  /** The agent of this turn: an inline child runs it, at `agentVersion`. */
  agentKey: string;
  /** The version this turn runs (`null`: the draft, as the playground and a Studio session run). */
  agentVersion?: number | null;
  /** The config this turn runs: an inline child's config is derived from it when the task is handed over, and pinned. */
  parentConfig: IAgentConfig;
  /**
   * How this turn reached its agent when only some surfaces may run it (one a flow owns, a person's own;
   * `inlineSubagentReachOf`). Sealed twice: an inline child runs the same agent, so its target carries it for its own run
   * (a ref child's run never does); and every child's parent link carries it for the turn its result starts here.
   */
  ownerReach?: InlineSubagentReach;
  conversationId: string;
  settings: ResolvedBackgroundSubagentsConfig;
  /** The run this turn belongs to; absent for a turn with no run row (the playground). */
  runId?: string;
  /** How deep this run already is: 0 for a run nobody's background call started. */
  depth: number;
  rootRunId?: string;
  userId: string;
  accountableUserId?: string;
  tokenId?: string;
  /** How the parent's turn reached the platform (`runtimeContext.via`): carried to the child so it acts as the same caller. */
  via?: AgentRuntimeContext['via'];
  /** The parent's turn reads only what is open to everyone (a shared channel): the child may not read more. */
  kbReader?: 'anonymous';
  /**
   * Whether the session holds files or results from the person's own device by now (Cowork). The task may carry
   * them, so a child started from it gets the same mark: its session is the person's own too.
   */
  holdsDeviceContent?: () => boolean;
  /** Whether the parent run was canceled (or is being): read from the persisted run. Test seam; default reads the run row. */
  parentCanceled?: () => Promise<boolean>;
  /** Test seam: the child run starter. */
  start?: (input: StartChildInput) => Promise<{ runId: string }>;
  /** Test seam: stops a child that was started for a parent that turned out to be canceled. */
  cancelChild?: (runId: string) => Promise<void>;
}

export interface StartChildInput {
  scope: BackgroundSubagentScope;
  /** The agent the child runs: the referenced one, or (inline) the parent's own. */
  agentKey: string;
  /** Pinned version of that agent; else its published one (`usePublished`), else its draft. */
  version?: number;
  usePublished: boolean;
  userId: string;
  accountableUserId?: string;
  tokenId?: string;
  /** The caller of the parent's turn, as the server stamped it (never the caller's headers or connections). */
  runtimeContext: AgentRuntimeContext;
  task: string;
  title: string;
  parent: BackgroundParent;
  /**
   * The parent session holds content from the person's own device: the child's session carries the same mark
   * (`DEVICE_CONTENT_TAG`) before it runs, so only the person reads it and its tools that send data out stay off.
   */
  deviceContent?: boolean;
}

/**
 * What the agent's author wrote for its background sub-agents (`instructions`), for the system prompt; empty when
 * nothing. The model is told nothing else: the delegation tools stay what they are, and a task the platform took
 * answers `status: "started"` with its own explanation.
 */
export function backgroundSubagentsNote(settings: ResolvedBackgroundSubagentsConfig): string {
  return settings.instructions ? `## Background sub-agents\n${settings.instructions}` : '';
}

/** The tool that shows the parent how its background sub-agents are doing (`buildBackgroundTasksTool`). */
export const BACKGROUND_TASKS_TOOL = 'check_background_tasks';

/**
 * What the model reads when a sub-agent was started in the background: the result comes back by itself, together with
 * those of the other tasks of this turn, so the turn should end instead of waiting or handing the task over again.
 */
export function backgroundStartedText(name: string, runId: string): string {
  return [
    `"${name}" is working on this in the background (task ${publicId(runId)}).`,
    'You will get its result back by yourself: once every task you hand over in this turn has finished, all their results arrive in this conversation together, in one message, and you answer then.',
    'Hand over any other task you need now, then tell the person in a sentence or two what you started and that you will come back with the results, and end your turn.',
    `Do not wait, do not check on it in this turn, and do not hand the same task over again. If the person asks how it is going before the results arrive, call ${BACKGROUND_TASKS_TOOL}.`,
  ].join(' ');
}

const publicId = (runId: string) => (runId.startsWith('run_') ? runId : `run_${runId}`);

/** The default starter: a queued run of the sub-agent's agent on a new conversation. */
async function startChildRun(input: StartChildInput): Promise<{ runId: string }> {
  const [{ createConversation }, { startAgentRun, resolveAgentRunLimits, runWithTenantDb }] = await Promise.all([
    import('./agentConversations'),
    import('./agentRunService'),
  ]);
  const conversation = await createConversation(
    input.scope.tenantDbName,
    input.scope.tenantId,
    input.scope.projectId,
    input.userId,
    input.agentKey,
    input.title,
    { source: 'api', [BG_CONVERSATION_KEY]: {
      parentRunId: input.parent.runId ? publicId(input.parent.runId) : null,
      parentConversationId: input.parent.conversationId,
      rootRunId: input.parent.rootRunId,
      depth: input.parent.depth,
      name: input.parent.name,
      ...(input.parent.toolCallId ? { toolCallId: input.parent.toolCallId } : {}),
      ...(input.parent.inline ? { inline: input.parent.inline.name } : {}),
    } },
  );
  // Marked before the run is queued. A mark that cannot be stored starts nothing (the call reports it).
  if (input.deviceContent) {
    await runWithTenantDb(input.scope.tenantDbName, (db) => db.addAgentConversationRestriction(String(conversation._id), [DEVICE_CONTENT_TAG]));
  }
  const accountable = { userId: input.accountableUserId ?? input.userId };
  // Quota counts against the same caller the turn did: the application token when there is one.
  const quotaTokenId = input.accountableUserId ? undefined : input.tokenId;
  const outcome = await startAgentRun({
    ...input.scope,
    agentKey: input.agentKey,
    conversationId: String(conversation._id),
    userMessage: input.task,
    userId: input.userId,
    ...(input.tokenId ? { apiTokenId: input.tokenId } : {}),
    actorType: input.tokenId ? 'api_token' : 'system',
    accountable: { ...accountable, ...(quotaTokenId ? { apiTokenId: quotaTokenId } : {}) },
    usePublished: input.usePublished,
    ...(input.version !== undefined ? { version: input.version } : {}),
    runClass: 'default',
    channel: 'runs',
    trigger: 'request',
    // The caller of the parent's turn: who it acts for, the token, how it got in, what knowledge it may read.
    runtimeContext: input.runtimeContext,
    // The only way a run gets the platform's parent link: stamped and sealed by startAgentRun.
    backgroundParent: input.parent,
    // Nobody can answer an approval on a background child.
    unattended: true,
    execution: { kind: 'queued' },
    limits: await resolveAgentRunLimits({
      quotaContext: { ...input.scope, userId: accountable.userId, ...(quotaTokenId ? { tokenId: quotaTokenId } : {}) },
    }),
  });
  if (outcome.kind !== 'accepted' && outcome.kind !== 'detached' && outcome.kind !== 'completed') {
    throw new Error(`The sub-agent could not be started (${outcome.kind}).`);
  }
  return { runId: String(outcome.run._id) };
}

/** A sub-agent of the roster, as the dispatcher needs it. */
export type BackgroundSubagentEntry = Pick<IAgentSubagent, 'kind' | 'name' | 'title' | 'agentKey' | 'agentVersion'>;

/** The `dispatch` the SDK calls for a delegated task (`SubagentDef.dispatch`). */
export type BackgroundSubagentDispatch = NonNullable<AgentSdkSubagentDef['dispatch']>;

/**
 * The background starter of a turn: for each sub-agent of the roster, the `dispatch` that starts a delegated task as
 * a queued child run and answers `started` at once, or `undefined` when its tasks always run in this turn (this run is
 * itself a background child at the depth limit, or a `ref` entry without an agent).
 *
 * A `dispatch` answers `null` (the SDK then runs the sub-agent in this turn, as without the setting) when the caps are
 * full or the task is too long, and when the child could not be started at all. A run that was stopped starts nothing.
 */
export function buildBackgroundSubagentDispatch(deps: BackgroundSubagentDeps): (entry: BackgroundSubagentEntry) => BackgroundSubagentDispatch | undefined {
  const { scope, settings } = deps;
  const start = deps.start ?? startChildRun;
  const metaOfSession = { [BG_META.parentConversation]: deps.conversationId };
  const depth = deps.depth + 1;
  // The children this turn hands over report back together, as one group (one per turn leg: a turn resumed after a
  // pause starts a new one, so a group already reported never gains a child).
  const group = randomUUID();
  const turnAgent: BackgroundTurnAgent = {
    agentKey: deps.agentKey,
    version: typeof deps.agentVersion === 'number' ? deps.agentVersion : null,
  };

  // Calls of one turn can arrive together: one at a time keeps the caps true.
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => undefined);
    return run;
  };

  const childrenOfSession = async (statuses?: IAgentRun['status'][]) => {
    const { listAgentRuns } = await import('./agentRunService');
    return listAgentRuns(scope.tenantDbName, {
      tenantId: scope.tenantId,
      projectId: scope.projectId,
      metadata: metaOfSession,
      ...(statuses ? { status: statuses } : {}),
      limit: TASKS_LIST_LIMIT,
    });
  };

  /** The persisted state of the parent run: stopped, or asked to stop. A turn with no run row cannot be canceled. */
  const parentIsCanceled = deps.parentCanceled ?? (async () => {
    if (!deps.runId) return false;
    const { getAgentRunStatus } = await import('./agentRunService');
    const parent = await getAgentRunStatus(scope.tenantDbName, scope.tenantId, scope.projectId, deps.runId);
    return Boolean(parent && (parent.status === 'canceled' || parent.cancelRequestedAt));
  });
  const stopChild = deps.cancelChild ?? (async (runId: string) => {
    const { cancelAgentRun } = await import('./agentRunService');
    await cancelAgentRun({ ...scope, runId }).catch(() => undefined);
  });

  const stopped = (): SubagentDispatchOutcome => ({ status: 'cancelled', note: 'Not started: this run was stopped.' });

  return (entry) => {
    // A background child's own sub-agents run in its turn: it may not start more past the depth limit.
    if (depth > settings.maxDepth) return undefined;
    const target = entry.kind === 'ref'
      ? (entry.agentKey
        ? { agentKey: entry.agentKey, usePublished: true, ...(entry.agentVersion ? { version: entry.agentVersion } : {}) }
        : null)
      : entry.kind === 'inline'
        // The parent's agent at the version this turn runs (the draft when the turn runs the draft).
        ? { agentKey: deps.agentKey, ...(typeof deps.agentVersion === 'number' ? { usePublished: true, version: deps.agentVersion } : { usePublished: false }) }
        : null;
    if (!target) return undefined;
    // What an inline child executes, derived now from this turn's config and pinned in its run: an edit of the draft
    // after the delegation does not change it, and an entry the config lacks runs in this turn instead.
    let inline: InlineSubagentTarget | undefined;
    if (entry.kind === 'inline') {
      try {
        inline = {
          name: entry.name,
          agentKey: deps.agentKey,
          config: inlineSubagentRunConfig(deps.parentConfig, entry.name),
          ...(deps.ownerReach ? { reach: deps.ownerReach } : {}),
        };
      } catch {
        return undefined;
      }
    }

    return (call) => serial(async (): Promise<SubagentDispatchOutcome | null> => {
      const task = call.input.trim();
      if (!task || task.length > BACKGROUND_TASK_MAX_CHARS) return null;
      const all = await childrenOfSession();
      if (all.length >= settings.maxPerSession) return null;
      if (all.filter((run) => ACTIVE_STATUSES.includes(run.status)).length >= settings.maxConcurrent) return null;
      const parent: BackgroundParent = {
        conversationId: deps.conversationId,
        ...(deps.runId ? { runId: deps.runId } : {}),
        rootRunId: deps.rootRunId ?? (deps.runId ? publicId(deps.runId) : deps.conversationId),
        depth,
        name: entry.name,
        toolCallId: call.parentToolCallId,
        ...(inline ? { inline } : {}),
        // Every child of an owned agent's turn, ref or inline: the turn its result starts reaches the agent as this one did.
        ...(deps.ownerReach ? { ownerReach: { agentKey: deps.agentKey, reach: deps.ownerReach } } : {}),
        group,
        turnAgent,
      };
      // A parent that was stopped starts nothing. Checked again after the child is registered: a cancel that
      // scanned for children before this one existed has already written its state, so the second look sees it.
      if (await parentIsCanceled()) return stopped();
      let started: { runId: string };
      try {
        started = await start({
          scope,
          ...target,
          userId: deps.userId,
          ...(deps.accountableUserId ? { accountableUserId: deps.accountableUserId } : {}),
          ...(deps.tokenId ? { tokenId: deps.tokenId } : {}),
          runtimeContext: {
            source: 'subagent',
            userId: deps.userId,
            ...(deps.tokenId ? { tokenId: deps.tokenId } : {}),
            ...(deps.via ? { via: deps.via } : {}),
            ...(deps.kbReader ? { kbReader: deps.kbReader } : {}),
          },
          task,
          title: `${entry.title || entry.name} · background`,
          parent,
          ...(deps.holdsDeviceContent?.() ? { deviceContent: true } : {}),
        });
      } catch (error) {
        // Nothing runs in the background: the SDK runs the sub-agent in this turn instead.
        logger.warn('Could not start a background sub-agent; it runs in this turn', { agent: entry.name, error: error instanceof Error ? error.message : String(error) });
        return null;
      }
      // From here a child exists: never answer null (it would run a second time in this turn).
      try {
        if (await parentIsCanceled()) {
          await stopChild(started.runId);
          return stopped();
        }
      } catch (error) {
        logger.warn('Could not recheck the parent of a background sub-agent', { agent: entry.name, error: error instanceof Error ? error.message : String(error) });
      }
      return { status: 'started', content: backgroundStartedText(entry.name, started.runId) };
    });
  };
}

/** How a child's result is read out of its run (`liftRunOutput` of the run service). */
export type BackgroundRunLift = (result: Record<string, unknown> | null | undefined) => { text: string | null; parsed: unknown; error: string | null };

/**
 * What one message of the parent's inbox holds: `ROOM_INPUT_MAX_CHARS` of the agent-rooms inbox, which cuts anything
 * longer without a word. Every result message is built to fit it whole (the inbox tests pin the two together).
 */
export const BACKGROUND_MESSAGE_MAX_CHARS = 32_000;
/** A child's error as the parent reads it: cut like an answer, with the notice. */
const RESULT_ERROR_MAX_CHARS = 2_000;
const RESULT_NAME_MAX_CHARS = 80;
const RESULT_CUT_NOTICE = '\n\n(cut here: the rest is in its own session)';
/** What a result reads as when no room is left for any of it. */
const RESULT_LEFT_OUT_NOTICE = '(left out here: it is in its own session)';
/** The last words of a message that had to be cut as a whole (more children than one message can even name). */
const MESSAGE_CUT_NOTICE = '\n\n(cut here: the remaining results are not in this message; each is in its own session)';
const RESULT_SEPARATOR = '\n\n---\n\n';

type BackgroundResultRun = Pick<IAgentRun, '_id' | 'status' | 'errorMessage'> & { metadata?: Record<string, string> | null };

/** One child's end in three pieces: the fixed words around it and the text that may be cut (its answer, or its error). */
interface ResultPiece {
  lead: string;
  body: string | null;
  tail: string;
  /** The most of `body` it may take, its cut notice included. */
  cap: number;
}

function resultPiece(run: BackgroundResultRun, output: { text: string | null; error: string | null }, max: number): ResultPiece {
  const name = (run.metadata?.[BG_META.name] ?? 'sub-agent').slice(0, RESULT_NAME_MAX_CHARS);
  const head = `[Background sub-agent result] "${name}" (${publicId(String(run._id))})`;
  if (run.status === 'succeeded') return { lead: `${head} finished.\n\n`, body: output.text ?? '(it returned no text)', tail: '', cap: max };
  if (run.status === 'canceled') return { lead: `${head} was canceled before it finished.`, body: null, tail: '', cap: 0 };
  return { lead: `${head} failed: `, body: output.error ?? run.errorMessage ?? 'it ended with an error', tail: '.', cap: RESULT_ERROR_MAX_CHARS };
}

/** `body` within `room` characters; a shortened one always says so. `room` is at least the left-out notice when `body` is longer. */
function fitResultBody(body: string, room: number): string {
  if (body.length <= room) return body;
  if (room >= RESULT_CUT_NOTICE.length + 200) return `${body.slice(0, room - RESULT_CUT_NOTICE.length)}${RESULT_CUT_NOTICE}`;
  return RESULT_LEFT_OUT_NOTICE;
}

/**
 * The message the pieces make, within `max` characters all told: the head, the separators, every child's fixed words
 * and notices are counted first; what is left is shared among the answers and errors, the short ones whole and the
 * rest an equal share each. Every result is in it, if only as a notice; a cut one says so.
 */
function composeResultMessage(head: string, pieces: ReadonlyArray<ResultPiece>, max: number): string {
  const wants = pieces.map((piece) => (piece.body === null ? 0 : Math.min(piece.body.length, piece.cap)));
  const floors = wants.map((want) => Math.min(want, RESULT_LEFT_OUT_NOTICE.length));
  const fixed = (head ? head.length + RESULT_SEPARATOR.length : 0)
    + RESULT_SEPARATOR.length * Math.max(0, pieces.length - 1)
    + pieces.reduce((sum, piece, index) => sum + piece.lead.length + piece.tail.length + floors[index], 0);
  let left = Math.max(0, max - fixed);
  const rooms = [...floors];
  const order = pieces.map((_, index) => index).sort((a, b) => (wants[a] - floors[a]) - (wants[b] - floors[b]));
  order.forEach((index, position) => {
    const share = Math.min(wants[index] - floors[index], Math.floor(left / (order.length - position)));
    rooms[index] += share;
    left -= share;
  });
  const parts = pieces.map((piece, index) => `${piece.lead}${piece.body === null ? '' : fitResultBody(piece.body, rooms[index])}${piece.tail}`);
  const text = (head ? [head, ...parts] : parts).join(RESULT_SEPARATOR);
  // (only when the fixed words alone do not fit: more children than one message can name)
  return text.length <= max ? text : `${text.slice(0, max - MESSAGE_CUT_NOTICE.length)}${MESSAGE_CUT_NOTICE}`;
}

/**
 * The text of a child's end, as the parent reads it, within what one inbox message holds. `max`: how much of its
 * answer it may take; a cut answer or error says so.
 */
export function backgroundResultText(
  run: BackgroundResultRun,
  output: { text: string | null; error: string | null },
  max: number = RESULT_MAX_CHARS,
): string {
  return composeResultMessage('', [resultPiece(run, output, max)], BACKGROUND_MESSAGE_MAX_CHARS);
}

/**
 * The message a group's results reach the parent in: every child's end, within what one inbox message holds
 * (`max`), the answers sharing the room the fixed words leave. A group of one reads as that child's result alone.
 */
export function backgroundGroupText(
  members: ReadonlyArray<BackgroundResultRun & Pick<IAgentRun, 'result'>>,
  lift: BackgroundRunLift,
  max: number = BACKGROUND_MESSAGE_MAX_CHARS,
): string {
  const pieces = members.map((run) => resultPiece(run, lift(run.result), RESULT_MAX_CHARS));
  const head = members.length === 1
    ? ''
    : `[Background sub-agent results] The ${members.length} tasks you handed over have all ended. Here is what each returned; answer the person now.`;
  return composeResultMessage(head, pieces, max);
}

/** A child still at work (an approval it waits on included). */
const isActiveRun = (run: Pick<IAgentRun, 'status'>) => ACTIVE_STATUSES.includes(run.status);

const ENDED_STATUSES: IAgentRun['status'][] = ['succeeded', 'failed', 'canceled'];

/** A child whose group was written into its parent's inbox, or has nothing to write (`BG_META.reported`). */
const isReportedRun = (run: Pick<IAgentRun, 'metadata'>) => Boolean(run.metadata?.[BG_META.reported]);

/**
 * Marks every member of a group as reported (`BG_META.reported`), durably: the group is never written again, and a
 * group without the mark is still owed to its parent however long ago it ended. A mark that cannot be written is
 * logged: the next pass writes the group again, which the inbox's idempotency key and the answered check absorb.
 */
async function markGroupReported(
  db: Pick<DatabaseProvider, 'updateAgentRunMetadataIf'>,
  scope: { tenantId: string; projectId: string },
  members: ReadonlyArray<IAgentRun>,
): Promise<void> {
  const at = new Date().toISOString();
  for (const run of members) {
    if (isReportedRun(run)) continue;
    try {
      await db.updateAgentRunMetadataIf(String(run._id), String(scope.tenantId), String(scope.projectId), { status: ENDED_STATUSES }, { [BG_META.reported]: at });
    } catch (error) {
      logger.warn('Could not mark a background sub-agent as reported', { runId: String(run._id), error: error instanceof Error ? error.message : String(error) });
    }
  }
}

/**
 * The session runs a turn, or one of its turns waits on a person: a group reports after it, from that turn's end
 * (`backgroundGroupsAfterTurn`), so it never lands in the middle of the turn that may still hand it another task.
 */
const sessionIsBusy = (conversation: Pick<IAgentConversation, 'runtimeStatus'>) =>
  conversation.runtimeStatus === 'running' || conversation.runtimeStatus === 'requires_action';

/** The child runs whose results a stored message of the session already answers (`backgroundResults`). */
export function answeredBackgroundRunIds(conversation: Pick<IAgentConversationWithMessages, 'messages'> | null | undefined): Set<string> {
  const answered = new Set<string>();
  for (const message of conversation?.messages ?? []) {
    const results = (message.metadata as { backgroundResults?: unknown } | undefined)?.backgroundResults;
    if (!Array.isArray(results)) continue;
    for (const entry of results) {
      const runId = (entry as { runId?: unknown } | null)?.runId;
      if (typeof runId === 'string' && runId) answered.add(publicId(runId));
    }
  }
  return answered;
}

/**
 * What a child drew from restricted knowledge is now in text the parent reads: the parent session carries the same
 * tags, so the session views that hide restricted content hide it there too.
 */
async function carryChildRestrictions(
  db: Pick<DatabaseProvider, 'findRestrictedAgentConversations' | 'addAgentConversationRestriction'>,
  parentConversation: string,
  run: Pick<IAgentRun, 'conversationId'>,
): Promise<void> {
  if (!run.conversationId) return;
  const [restricted] = await db.findRestrictedAgentConversations([run.conversationId]);
  if (restricted?.kbRestricted?.length) await db.addAgentConversationRestriction(parentConversation, restricted.kbRestricted);
}

/** The children of one group of a session, oldest first: only the platform's own (each seal opens and names both). */
async function groupMembers(
  tenantDbName: string,
  scope: { tenantId: string; projectId: string },
  conversationId: string,
  group: string,
): Promise<IAgentRun[]> {
  const { listAgentRuns } = await runServiceModule();
  const runs = await listAgentRuns(tenantDbName, {
    tenantId: scope.tenantId,
    projectId: scope.projectId,
    metadata: { [BG_META.parentConversation]: conversationId, [BG_META.group]: group },
    limit: TASKS_LIST_LIMIT,
  });
  return runs
    .filter((run) => {
      const own = readBackgroundSeal(run);
      return own?.conversationId === conversationId && own.group === group;
    })
    .sort((a, b) => new Date(a.createdAt ?? 0).getTime() - new Date(b.createdAt ?? 0).getTime());
}

/**
 * Writes a group's results into its parent session as ONE message, once (`bg-group:<group>`): only when every child
 * of the group has ended and the session is idle, and not when a stored message already answers them. A group whose
 * children were all stopped writes nothing: nobody waits for it. `sealed` is the seal of one of its children (they
 * share their parent's). The follow-up turn runs as the caller of the delegating turn, on that turn's agent version.
 */
async function deliverBackgroundGroup(
  tenantDbName: string,
  scope: { tenantId: string; projectId: string },
  sealed: BackgroundSeal & { group: string },
  lift: BackgroundRunLift,
): Promise<void> {
  const { runWithTenantDb } = await runServiceModule();
  const parentConversation = sealed.conversationId;
  await runWithTenantDb(tenantDbName, async (db) => {
    const conversation = await findConversationWithMessages(db, parentConversation);
    // The session must be the one the children's own project and tenant hold.
    if (!conversation || String(conversation.projectId) !== String(scope.projectId) || String(conversation.tenantId) !== String(scope.tenantId)) return;
    if (sessionIsBusy(conversation)) return;
    const members = await groupMembers(tenantDbName, scope, parentConversation, sealed.group);
    if (members.length === 0 || members.some(isActiveRun)) return;
    // Written already (a mark on any member), stopped whole, or answered by a stored message: nothing to write, and
    // the group is marked so that no later pass looks at it again.
    const answered = answeredBackgroundRunIds(conversation);
    if (
      members.some(isReportedRun)
      || members.every((run) => run.status === 'canceled')
      || members.some((run) => answered.has(publicId(String(run._id))))
    ) {
      await markGroupReported(db, scope, members);
      return;
    }
    for (const run of members) await carryChildRestrictions(db, parentConversation, run);
    // As the caller the children acted for; for an owned agent (a flow's, a person's own), reaching it as the delegating turn did.
    const runtimeContext = parentFollowUpContext(sealed, conversation.agentKey);
    const agentVersion = sealed.turnAgent && sealed.turnAgent.agentKey === conversation.agentKey ? sealed.turnAgent.version : undefined;
    const names = members.map((run) => run.metadata?.[BG_META.name] ?? 'sub-agent');
    const queued = await enqueueSystemSessionInput(db, {
      conversation,
      text: backgroundGroupText(members, lift),
      display: [...new Set(names)].join(', ').slice(0, 120),
      idempotencyKey: `bg-group:${sealed.group}`,
      // The follow-up turn runs as the caller of the turn that started the children.
      userId: members[0].userId,
      ...(runtimeContext ? { runtimeContext } : {}),
      ...(agentVersion !== undefined ? { agentVersion } : {}),
      metadata: {
        [BG_RESULT_KEY]: {
          group: sealed.group,
          results: members.map((run) => ({
            runId: publicId(String(run._id)),
            name: run.metadata?.[BG_META.name] ?? null,
            status: run.status,
            conversationId: run.conversationId,
          })),
        },
      },
    });
    // No inbox took it (none in this build, or it is not available right now: a licence or service lookup that
    // failed): not delivered. The group stays owed and unmarked, for the retries of this delivery, the end of the
    // session's next turn and its next tasks read. Only a message the inbox holds marks it.
    if (!queued) throw new BackgroundInboxUnavailableError(parentConversation);
    await markGroupReported(db, scope, members);
  });
}

/** A group's message that no inbox took: a failed delivery, retried like one. */
class BackgroundInboxUnavailableError extends Error {
  constructor(conversationId: string) {
    super(`The inbox of session ${conversationId} did not take the background results`);
    this.name = 'BackgroundInboxUnavailableError';
  }
}

/**
 * A child run ended: writes its result into the parent session. Never throws (the run's own ending must not depend
 * on it); a result that cannot be written is logged.
 */
export async function notifyBackgroundSubagentEnd(
  run: IAgentRun,
  event: string,
  lift: BackgroundRunLift,
  options: { attempts?: number } = {},
): Promise<void> {
  if (event === 'requires_action') return;
  // Only a run the platform started for a sub-agent reports anywhere: its seal must open and match this run, so
  // metadata written by anybody else (a caller's, a stored row) never names a session to write into.
  const sealed = readBackgroundSeal(run);
  if (!sealed) {
    if (run.metadata?.[BG_META.parentConversation]) logger.warn('A run named a parent session without a valid seal: nothing was written', { runId: String(run._id) });
    return;
  }
  const parentConversation = sealed.conversationId;
  const group = sealed.group;
  // A child of a group: its group reports once all of it ended (it may be this one's end, or a later one's).
  const deliver = group ? () => deliverBackgroundGroup(run.tenantDbName, run, { ...sealed, group }, lift) : async (): Promise<void> => {
    // A child started before groups: its own result, at once.
    const { runWithTenantDb } = await runServiceModule();
    await runWithTenantDb(run.tenantDbName, async (db) => {
      const conversation = await db.findAgentConversationById(parentConversation);
      // The session must be the one the child's own project and tenant hold.
      if (!conversation || String(conversation.projectId) !== String(run.projectId) || String(conversation.tenantId) !== String(run.tenantId)) return;
      await carryChildRestrictions(db, parentConversation, run);
      const text = backgroundResultText(run, lift(run.result));
      // As the caller the child acted for; for an owned agent (a flow's, a person's own), reaching it as the delegating turn did.
      const runtimeContext = parentFollowUpContext(sealed, conversation.agentKey);
      await enqueueSystemSessionInput(db, {
        conversation,
        text,
        display: run.metadata?.[BG_META.name] ?? 'sub-agent',
        idempotencyKey: `bg:${String(run._id)}:${event}`,
        // The follow-up turn runs as the caller of the turn that started the child.
        userId: run.userId,
        ...(runtimeContext ? { runtimeContext } : {}),
        metadata: {
          [BG_RESULT_KEY]: {
            runId: publicId(String(run._id)),
            name: run.metadata?.[BG_META.name] ?? null,
            status: run.status,
            conversationId: run.conversationId,
          },
        },
      });
    });
  };
  // A full inbox or a transient failure is retried (the idempotency key makes a repeat harmless). The retries are only
  // in memory: the durable record is the child run itself, and `reconcileBackgroundDeliveries` writes the result of any
  // finished child the inbox does not hold, whenever the session is looked at again. Never throws into the callback.
  const attempts = Math.max(1, options.attempts ?? DELIVERY_ATTEMPTS);
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await deliver();
      return;
    } catch (error) {
      const last = attempt === attempts - 1;
      logger[last ? 'error' : 'warn']('Could not write a background sub-agent result into its session', {
        runId: String(run._id),
        attempt: attempt + 1,
        error: error instanceof Error ? error.message : String(error),
      });
      if (!last) await delay(DELIVERY_RETRY_BASE_MS * 2 ** attempt);
      else stuckParents.add(parentConversation);
    }
  }
}

/** Parent sessions in this process whose result could not be written: their next finished turn tries again. */
const stuckParents = new Set<string>();

/**
 * A run ended: when it is a turn of a session whose child result could not be delivered (a full inbox), the finished
 * children of that session are written again (`reconcileBackgroundDeliveries`). Cheap for every other run: a set lookup.
 */
export async function reconcileStuckBackgroundDeliveries(
  run: Pick<IAgentRun, 'tenantDbName' | 'tenantId' | 'projectId' | 'conversationId'>,
  lift: Parameters<typeof notifyBackgroundSubagentEnd>[2],
): Promise<void> {
  const conversationId = run.conversationId ? String(run.conversationId) : '';
  if (!conversationId || !stuckParents.has(conversationId)) return;
  try {
    const { listAgentRuns } = await import('./agentRunService');
    const children = await listAgentRuns(run.tenantDbName, {
      tenantId: run.tenantId,
      projectId: run.projectId,
      metadata: { [BG_META.parentConversation]: conversationId },
      limit: TASKS_LIST_LIMIT,
    });
    // Forgotten first: a delivery that fails again puts the session back.
    stuckParents.delete(conversationId);
    await reconcileBackgroundDeliveries(children, lift);
  } catch (error) {
    logger.warn('Could not re-deliver background sub-agent results', { conversationId, error: error instanceof Error ? error.message : String(error) });
  }
}

/** The run service, imported once however many deliveries start at the same moment (it imports this module). */
let runServiceImport: Promise<typeof import('./agentRunService')> | null = null;
const runServiceModule = () => (runServiceImport ??= import('./agentRunService'));

const DELIVERY_ATTEMPTS = 6;
let DELIVERY_RETRY_BASE_MS = 2_000;
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Test hook: shortens the wait between delivery attempts. */
export function setBackgroundDeliveryRetryBaseMs(ms: number): void {
  DELIVERY_RETRY_BASE_MS = ms;
}

/**
 * A finished child's result must be in its parent's inbox; the in-memory retries of `notifyBackgroundSubagentEnd` do not
 * survive a full inbox that stays full or a restart. This writes, for each finished child among `runs`, the result that
 * the inbox does not hold yet: the delivery is idempotent per run and event, so what already arrived adds nothing.
 * - A child of a group: every group not marked reported (`BG_META.reported`), however long ago it ended. A parent
 *   that waited on an approval for a day still gets it, at the end of the turn the approval resumes.
 * - A child started before groups: only within `RECONCILE_WINDOW_MS` of its end (the inbox remembers an answered
 *   message for a day, and nothing else records that it arrived).
 * Called at the end of the session's turns and whenever its tasks are read. Fire-and-forget: never throws, and one pass
 * per child (or group) at a time.
 */
const RECONCILE_WINDOW_MS = 20 * 60 * 60 * 1000;
const reconciling = new Set<string>();

export function reconcileBackgroundDeliveries(
  runs: ReadonlyArray<IAgentRun>,
  lift: Parameters<typeof notifyBackgroundSubagentEnd>[2],
  now: number = Date.now(),
): Promise<void> {
  // One pass per child, or per group for the children of one (it reports all of them at once).
  const keyOf = (run: IAgentRun) => (run.metadata?.[BG_META.group] ? `group:${run.metadata[BG_META.group]}` : String(run._id));
  const seen = new Set<string>();
  const pending = runs.filter((run) => {
    if (run.status !== 'succeeded' && run.status !== 'failed' && run.status !== 'canceled') return false;
    if (!run.metadata?.[BG_META.parentConversation] || reconciling.has(keyOf(run)) || seen.has(keyOf(run))) return false;
    if (run.metadata[BG_META.group]) {
      // (owed until marked: `deliverBackgroundGroup` marks it written, or found it has nothing to write)
      if (isReportedRun(run)) return false;
    } else {
      const ended = run.completedAt ? new Date(run.completedAt).getTime() : NaN;
      if (!(Number.isFinite(ended) && now - ended < RECONCILE_WINDOW_MS)) return false;
    }
    seen.add(keyOf(run));
    return true;
  });
  return (async () => {
    for (const run of pending) {
      const key = keyOf(run);
      // Rechecked here, not only when the batch was filtered: an overlapping batch may have taken the child since.
      if (reconciling.has(key)) continue;
      reconciling.add(key);
      try {
        await notifyBackgroundSubagentEnd(run, run.status, lift, { attempts: 1 });
      } finally {
        reconciling.delete(key);
      }
    }
  })();
}

/**
 * A turn of a session ended: the groups of its background children that ended while it ran (or waited) report now.
 * Fire-and-forget; never throws.
 */
export async function deliverReadyBackgroundGroups(
  scope: { tenantDbName: string; tenantId: string; projectId: string },
  conversationId: string,
): Promise<void> {
  try {
    const { listAgentRuns, liftRunOutput } = await runServiceModule();
    const children = await listAgentRuns(scope.tenantDbName, {
      tenantId: scope.tenantId,
      projectId: scope.projectId,
      metadata: { [BG_META.parentConversation]: conversationId },
      limit: TASKS_LIST_LIMIT,
    });
    await reconcileBackgroundDeliveries(children, liftRunOutput);
  } catch (error) {
    logger.warn('Could not report the background sub-agents of a session after its turn', { conversationId, error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * The end-of-turn step of a session whose agent hands work to the background (`SessionTurnEventsOptions.afterSettled`):
 * a group whose children all ended during the turn reports once the turn is over. Undefined for any other agent.
 */
export function backgroundGroupsAfterTurn(
  settings: Pick<ResolvedBackgroundSubagentsConfig, 'available'>,
  scope: { tenantDbName: string; tenantId: string; projectId: string },
  conversationId: string,
): (() => void) | undefined {
  if (!settings.available) return undefined;
  return () => {
    void deliverReadyBackgroundGroups(scope, conversationId);
  };
}

/**
 * The children a session's screens list, oldest first: every one at work, and the finished ones of a group that has
 * not reported yet (some of it is still at work, it waits for the session to be idle however long that takes, or its
 * results are on their way: no stored message of the session answers them). Not listed: a group stopped whole (it
 * reports nothing), one written longer ago than deliveries are retried, and a finished child started before groups.
 * Only the platform's own children of this session.
 */
export function pendingBackgroundChildren(
  runs: ReadonlyArray<IAgentRun>,
  conversation: Pick<IAgentConversationWithMessages, '_id' | 'messages'>,
  now: number = Date.now(),
): IAgentRun[] {
  const conversationId = String(conversation._id);
  const answered = answeredBackgroundRunIds(conversation);
  const own = runs
    .map((run) => ({ run, seal: readBackgroundSeal(run) }))
    .filter((entry): entry is { run: IAgentRun; seal: BackgroundSeal } => entry.seal?.conversationId === conversationId);
  const groups = new Map<string, IAgentRun[]>();
  for (const { run, seal } of own) {
    if (seal.group) groups.set(seal.group, [...(groups.get(seal.group) ?? []), run]);
  }
  const reports = (members: IAgentRun[]): boolean => {
    if (members.some(isActiveRun)) return true;
    if (members.every((run) => run.status === 'canceled')) return false;
    if (members.some((run) => answered.has(publicId(String(run._id))))) return false;
    // Not written yet: it waits for the session to be idle, however long that takes (an approval of a day).
    if (!members.some(isReportedRun)) return true;
    // Written: on its way until a stored message answers it, for as long as deliveries are retried.
    const ended = Math.max(...members.map((run) => (run.completedAt ? new Date(run.completedAt).getTime() : 0)));
    return now - ended < RECONCILE_WINDOW_MS;
  };
  return own
    .filter(({ run, seal }) => isActiveRun(run) || (seal.group !== undefined && reports(groups.get(seal.group) ?? [])))
    .map(({ run }) => run)
    // (by the start the screens show: a queued one by when it was handed over)
    .sort((a, b) => new Date(a.startedAt ?? a.createdAt ?? 0).getTime() - new Date(b.startedAt ?? b.createdAt ?? 0).getTime());
}

/** How much of a finished child's answer the status tool shows (the whole of it arrives with its group). */
const STATUS_RESULT_MAX_CHARS = 6_000;

const elapsedText = (ms: number): string => {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes} min ${seconds % 60} s` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
};

/**
 * What the parent reads about its background sub-agents (`check_background_tasks`): every child of the session that is
 * still at work, or ended and not yet answered in it, oldest first, with what the finished ones returned. A finished
 * child's restricted-knowledge tags reach the parent session before its text does.
 */
export async function describeBackgroundTasks(input: {
  scope: BackgroundSubagentScope;
  conversationId: string;
  /** Children a stored message of the session already answers (`answeredBackgroundRunIds`). */
  answered: ReadonlySet<string>;
  now?: number;
}): Promise<string> {
  const { scope, conversationId } = input;
  const now = input.now ?? Date.now();
  const { listAgentRuns, liftRunOutput, runWithTenantDb } = await runServiceModule();
  const runs = await listAgentRuns(scope.tenantDbName, {
    tenantId: scope.tenantId,
    projectId: scope.projectId,
    metadata: { [BG_META.parentConversation]: conversationId },
    limit: TASKS_LIST_LIMIT,
  });
  const listed = runs
    .filter((run) => readBackgroundSeal(run)?.conversationId === conversationId)
    .filter((run) => {
      if (isActiveRun(run)) return true;
      if (input.answered.has(publicId(String(run._id)))) return false;
      // (a child of a group not written yet is owed to the session however long ago it ended)
      if (run.metadata?.[BG_META.group] && !isReportedRun(run)) return true;
      const ended = run.completedAt ? new Date(run.completedAt).getTime() : NaN;
      return Number.isFinite(ended) && now - ended < RECONCILE_WINDOW_MS;
    })
    .sort((a, b) => new Date(a.createdAt ?? 0).getTime() - new Date(b.createdAt ?? 0).getTime())
    // A stopped child only beside others of its turn that still report: a group stopped whole reports nothing.
    .filter((run, _, all) => run.status !== 'canceled' || all.some((other) => other.status !== 'canceled'
      && other.metadata?.[BG_META.group] !== undefined && other.metadata?.[BG_META.group] === run.metadata?.[BG_META.group]));
  if (listed.length === 0) return 'No background task of this conversation is at work or waiting to be reported.';
  const finished = listed.filter((run) => run.status === 'succeeded' || run.status === 'failed');
  if (finished.length > 0) {
    await runWithTenantDb(scope.tenantDbName, async (db) => {
      for (const run of finished) await carryChildRestrictions(db, conversationId, run);
    });
  }
  const lines = listed.map((run) => {
    const name = run.metadata?.[BG_META.name] ?? 'sub-agent';
    const head = `- "${name}" (${publicId(String(run._id))})`;
    const startedAt = new Date(run.startedAt ?? run.createdAt ?? now).getTime();
    if (run.status === 'queued' || run.status === 'scheduled') return `${head}: waiting to start.`;
    if (isActiveRun(run)) return `${head}: working, for ${elapsedText(now - startedAt)}.`;
    if (run.status === 'canceled') return `${head}: was stopped before it finished.`;
    const endedAt = new Date(run.completedAt ?? now).getTime();
    if (run.status === 'failed') {
      const output = liftRunOutput(run.result);
      return `${head}: failed after ${elapsedText(endedAt - startedAt)}: ${output.error ?? run.errorMessage ?? 'it ended with an error'}.`;
    }
    const text = liftRunOutput(run.result).text ?? '(it returned no text)';
    const body = text.length > STATUS_RESULT_MAX_CHARS ? `${text.slice(0, STATUS_RESULT_MAX_CHARS)}\n(cut here)` : text;
    return `${head}: finished after ${elapsedText(endedAt - startedAt)}. What it returned:\n${body}`;
  });
  const atWork = listed.filter(isActiveRun).length;
  const summary = atWork > 0
    ? `${atWork} of ${listed.length} background tasks are still at work. When all of them have ended, their results arrive here together in one message.`
    : 'All of them have ended; their results arrive here together in one message once this turn is over.';
  return `Background tasks of this conversation:\n${lines.join('\n')}\n\n${summary}`;
}

/**
 * The parent's look at its background sub-agents (`check_background_tasks`), for when the person asks how they are
 * doing before their results arrive. Read-only.
 */
export function buildBackgroundTasksTool(deps: {
  createToolFn: typeof CreateSdkTool;
  zod: typeof import('zod').z;
  guard: {
    protect<A extends Record<string, unknown>, R>(
      spec: { name: string; requestedName: string },
      execute: (safeArgs: A) => Promise<R>,
    ): (args: A) => Promise<R | string>;
  };
  scope: BackgroundSubagentScope;
  conversationId: string;
  answered: ReadonlySet<string>;
}): AgentSdkToolInterface {
  return deps.createToolFn({
    name: BACKGROUND_TASKS_TOOL,
    description: 'Shows how the sub-agents you handed tasks to in this conversation are doing: which are still working or waiting to start, and what the finished ones returned. Their results also arrive here by themselves, together, once all of them have finished: call this only when the person asks how it is going before then.',
    schema: deps.zod.object({}),
    func: deps.guard.protect(
      { name: 'agent.backgroundSubagents.status', requestedName: BACKGROUND_TASKS_TOOL },
      async () => describeBackgroundTasks({ scope: deps.scope, conversationId: deps.conversationId, answered: deps.answered }),
    ),
  }) as AgentSdkToolInterface;
}

/** Cancels the children still running when their parent run was canceled (best effort). */
export async function cancelBackgroundChildren(parent: Pick<IAgentRun, '_id' | 'tenantDbName' | 'tenantId' | 'projectId'>): Promise<number> {
  try {
    const { listAgentRuns, cancelAgentRun } = await import('./agentRunService');
    const children = await listAgentRuns(parent.tenantDbName, {
      tenantId: parent.tenantId,
      projectId: parent.projectId,
      metadata: { [BG_META.parentRun]: publicId(String(parent._id)) },
      status: ACTIVE_STATUSES,
      limit: TASKS_LIST_LIMIT,
    });
    await Promise.all(children.map((child) => cancelAgentRun({
      tenantDbName: parent.tenantDbName,
      tenantId: parent.tenantId,
      projectId: parent.projectId,
      runId: String(child._id),
    }).catch(() => undefined)));
    return children.length;
  } catch (error) {
    logger.warn('Could not cancel the background children of a run', { runId: String(parent._id), error: error instanceof Error ? error.message : String(error) });
    return 0;
  }
}
