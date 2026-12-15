/**
 * `session` of a Runs or Responses call: the session the call's message goes to, and what the message does when that
 * session's agent is working.
 *
 *   "session": { "scope": "key", "key": "release-42", "when_busy": "queue" }
 *
 * - `scope` (`conversation` | `user` | `workspace` | `key`) chooses the session of a call that names none (`session_id`,
 *   `conversation`, `previous_response_id`). `conversation` always opens a session of its own. A shared scope needs the
 *   session rooms feature (else 400 `session_scope_unavailable`, never a quiet single conversation), and a shared scope
 *   that is not the agent's own needs the agent's permission (`config.session.apiScope`, else 403
 *   `session_scope_not_allowed`): a call never opens history to more people than the agent does. An agent that answers
 *   from a knowledge base keeps its sessions personal whatever is asked.
 * - `key` is the room key itself (a value, not a path), with `scope: "key"`: required there, refused anywhere else.
 * - `when_busy` (`steer` | `queue` | `agent` | `reject`): what the message does when its session is busy. Absent, a busy
 *   session answers 409 as it always did (the runs API lets a room follow its agent, as it did before the option). The
 *   agent's setting is the ceiling: an agent that takes no message while it works answers 409 with
 *   `details.when_busy: "off"` whatever is asked, and `queue` never steers a message into the running turn.
 */

import type { FastifyReply } from 'fastify';
import { runWithTenantScope, type IAgentConfig, type IAgentConversation } from '@/lib/database';
import {
  apiSessionScopeRefusal,
  joinAgentRoom,
  queueBusyRoomMessage,
  RoomInboxFullError,
  sessionBusyMode,
  type ApiSessionScope,
  type SessionBusyMode,
} from '@/enterprise/agent-rooms';
import type { ApiTokenContext } from '@/lib/services/apiTokenAuth';
import { agentRunConflictErrorBody, apiErrorBody } from '@/lib/services/agents/agentRunService';
import { sendInvocationFailure, sendRunRefusal, type InvocationDialect, type InvocationFailure } from './agent-invocation';

export const API_SESSION_SCOPES: ReadonlyArray<ApiSessionScope> = ['conversation', 'user', 'workspace', 'key'];
export const API_WHEN_BUSY = ['steer', 'queue', 'agent', 'reject'] as const;
export type ApiWhenBusy = (typeof API_WHEN_BUSY)[number];
/** Longest `session.key` (a room key is hashed from at most this many characters). */
export const API_SESSION_KEY_MAX_CHARS = 200;

export interface ApiSessionOption {
  scope?: ApiSessionScope;
  key?: string;
  whenBusy?: ApiWhenBusy;
}

const invalid = (message: string, param: string): InvocationFailure => ({
  status: 400, type: 'invalid_request_error', message, code: 'invalid_session', param,
});

/**
 * `body.session`, or why it is not one. `sessionNamed`: the call continues a session it names, so `scope` and `key`
 * cannot apply (`when_busy` still does).
 */
export function parseApiSessionOption(
  value: unknown,
  options: { sessionNamed: boolean },
): { ok: true; option: ApiSessionOption } | { ok: false; failure: InvocationFailure } {
  if (value === undefined || value === null) return { ok: true, option: {} };
  if (typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, failure: invalid('session must be an object { scope?, key?, when_busy? }', 'session') };
  }
  const raw = value as Record<string, unknown>;
  for (const name of Object.keys(raw)) {
    if (!['scope', 'key', 'when_busy'].includes(name)) {
      return { ok: false, failure: invalid(`session.${name} is not a session option: use scope, key or when_busy`, `session.${name}`) };
    }
  }
  const option: ApiSessionOption = {};
  if (raw.scope !== undefined && raw.scope !== null) {
    if (!API_SESSION_SCOPES.includes(raw.scope as ApiSessionScope)) {
      return { ok: false, failure: invalid(`session.scope must be one of: ${API_SESSION_SCOPES.join(', ')}`, 'session.scope') };
    }
    option.scope = raw.scope as ApiSessionScope;
  }
  if (raw.key !== undefined && raw.key !== null) {
    const key = typeof raw.key === 'string' ? raw.key.trim() : '';
    if (!key || key.length > API_SESSION_KEY_MAX_CHARS) {
      return { ok: false, failure: invalid(`session.key must be text of 1-${API_SESSION_KEY_MAX_CHARS} characters`, 'session.key') };
    }
    if (option.scope !== 'key') return { ok: false, failure: invalid('session.key goes with session.scope "key"', 'session.key') };
    option.key = key;
  } else if (option.scope === 'key') {
    return { ok: false, failure: invalid('session.scope "key" needs session.key: the key of the room', 'session.key') };
  }
  if (raw.when_busy !== undefined && raw.when_busy !== null) {
    if (!API_WHEN_BUSY.includes(raw.when_busy as ApiWhenBusy)) {
      return { ok: false, failure: invalid(`session.when_busy must be one of: ${API_WHEN_BUSY.join(', ')}`, 'session.when_busy') };
    }
    option.whenBusy = raw.when_busy as ApiWhenBusy;
  }
  if (options.sessionNamed && option.scope) {
    return { ok: false, failure: invalid('session.scope chooses the session of a call that names none: leave it out when you continue a session', 'session.scope') };
  }
  return { ok: true, option };
}

/** `parseApiSessionOption` for a route: null with the 400 sent. */
export function readApiSessionOption(
  reply: FastifyReply,
  dialect: InvocationDialect,
  value: unknown,
  options: { sessionNamed: boolean },
): ApiSessionOption | null {
  const parsed = parseApiSessionOption(value, options);
  if (!parsed.ok) {
    sendInvocationFailure(reply, dialect, parsed.failure);
    return null;
  }
  return parsed.option;
}

/**
 * The room a call's message joins when it names no session: the one its scope gives (`session.scope`, `session.key`)
 * once the agent allows that scope, else (`byAgentScope`) the one the agent's own scope gives. Null: the call opens a
 * single conversation. Undefined with the refusal sent.
 */
export async function joinApiSessionRoom(
  reply: FastifyReply,
  dialect: InvocationDialect,
  ctx: ApiTokenContext,
  input: {
    agent: { key: string; createdBy: string };
    config: IAgentConfig | undefined;
    option: ApiSessionOption;
    /** Without `session.scope` the call joins the room of the agent's own scope (the runs API, as before the option). */
    byAgentScope: boolean;
    metadata: Record<string, unknown> | null;
    variables: Record<string, unknown> | null | undefined;
  },
): Promise<IAgentConversation | null | undefined> {
  const { option } = input;
  if (option.scope === 'conversation') return null;
  if (!option.scope && !input.byAgentScope) return null;
  if (option.scope) {
    const refusal = await apiSessionScopeRefusal({ tenantId: ctx.tenantId, config: input.config, scope: option.scope });
    if (refusal) {
      sendInvocationFailure(reply, dialect, {
        status: refusal.status,
        type: refusal.status === 403 ? 'permission_error' : 'invalid_request_error',
        message: refusal.message,
        code: refusal.code,
        param: 'session.scope',
      });
      return undefined;
    }
  }
  // An agent whose sessions are shared by scope: the caller's room (user), the project's (workspace), or the one a key
  // names (from the call, or read from its metadata / variables).
  const room = await runWithTenantScope(ctx.tenantDbName, (db) => joinAgentRoom(db, {
    tenantId: ctx.tenantId,
    projectId: ctx.projectId,
    agentKey: input.agent.key,
    agentConfig: input.config,
    agentOwnerUserId: input.agent.createdBy,
    ...(option.scope ? { overrides: [{ scope: option.scope, ...(option.key ? { key: option.key } : {}) }] } : {}),
    entry: { kind: 'api', subjectUserId: ctx.tokenRecord.userId, metadata: input.metadata, variables: input.variables ?? null },
  }));
  return room?.conversation ?? null;
}

/** What a busy session does with a call's message: wait (`queue`, at most what the caller asked), or a 409. */
export type BusyAnswer =
  | { kind: 'queue'; atMost?: 'queue' }
  /** `byAgent`: the caller asked the message to wait and the agent's setting refused it (`details.when_busy: "off"`). */
  | { kind: 'refuse'; byAgent: boolean };

/** Whether the caller's `when_busy` needs the agent's setting at all (else the answer is a plain 409). */
export function busyAnswerNeedsAgent(asked: ApiWhenBusy | undefined, isRoom: boolean, roomFollowsAgent: boolean): boolean {
  if (asked === 'reject') return false;
  return Boolean(asked) || (isRoom && roomFollowsAgent);
}

/** The table of `when_busy` against the agent's setting (`agentMode`, read only when `busyAnswerNeedsAgent`). */
export function busyAnswerFor(
  asked: ApiWhenBusy | undefined,
  isRoom: boolean,
  roomFollowsAgent: boolean,
  agentMode: SessionBusyMode,
): BusyAnswer {
  if (!busyAnswerNeedsAgent(asked, isRoom, roomFollowsAgent)) return { kind: 'refuse', byAgent: false };
  if (agentMode === 'off') return { kind: 'refuse', byAgent: Boolean(asked) };
  return asked === 'queue' ? { kind: 'queue', atMost: 'queue' } : { kind: 'queue' };
}

const BUSY_OFF_MESSAGE = 'An active run (queued or running) already exists for this conversation, and this agent takes no message while it works.';

/**
 * Answers a call whose session is busy: 202 with the waiting message (`object: "session.input"`, its `mode` says
 * whether the running turn takes it in), or 409 `agent_run_conflict` (`details.when_busy: "off"` when the caller asked
 * and the agent refused), 409 `attachments_not_queued` (the waiting list carries text only), 429 `session_queue_full`.
 */
export async function answerBusySession(
  reply: FastifyReply,
  dialect: InvocationDialect,
  ctx: ApiTokenContext,
  input: {
    conversation: IAgentConversation;
    config: IAgentConfig | undefined;
    asked: ApiWhenBusy | undefined;
    /** Without `when_busy` a room follows its agent's setting (the runs API, as before the option). */
    roomFollowsAgent: boolean;
    text: string;
    hasFiles: boolean;
    metadata: Record<string, string> | null;
    idempotencyKey?: string | null;
  },
): Promise<FastifyReply> {
  const { conversation, asked } = input;
  const isRoom = Boolean(conversation.scopeKind);
  const agentMode = busyAnswerNeedsAgent(asked, isRoom, input.roomFollowsAgent)
    ? await sessionBusyMode({ conversation, config: input.config })
    : 'off';
  const answer = busyAnswerFor(asked, isRoom, input.roomFollowsAgent, agentMode);
  if (answer.kind === 'refuse') {
    return sendRunRefusal(reply, dialect, {
      status: 409,
      body: answer.byAgent
        ? apiErrorBody('agent_run_conflict', BUSY_OFF_MESSAGE, 'agent_run_conflict', { details: { when_busy: 'off' } })
        : agentRunConflictErrorBody(),
    });
  }
  // The waiting list carries text only: a message with files is refused whole, so the caller keeps it and sends it again.
  if (input.hasFiles) {
    return sendRunRefusal(reply, dialect, {
      status: 409,
      body: apiErrorBody('conflict_error', 'The session is working. A message with files cannot wait in its queue: send it once the turn is done.', 'attachments_not_queued'),
    });
  }
  const queued = await runWithTenantScope(ctx.tenantDbName, (db) => queueBusyRoomMessage(db, {
    conversation,
    config: input.config,
    text: input.text,
    from: { kind: 'api', userId: ctx.tokenRecord.userId },
    // The key lets a retried call find the message already waiting instead of queueing it twice.
    ...(input.metadata || input.idempotencyKey
      ? { metadata: { ...(input.metadata ? { runMetadata: input.metadata } : {}), ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}) } }
      : {}),
    ...(answer.atMost ? { atMost: answer.atMost } : {}),
  })).catch((error: unknown) => {
    if (error instanceof RoomInboxFullError) return error;
    throw error;
  });
  if (queued instanceof RoomInboxFullError) {
    return sendRunRefusal(reply, dialect, { status: 429, body: apiErrorBody('rate_limit_error', queued.message, 'session_queue_full') });
  }
  // (null: the session refused it after all, e.g. a single conversation the token's owner did not start)
  if (!queued) return sendRunRefusal(reply, dialect, { status: 409, body: agentRunConflictErrorBody() });
  return reply.code(202).send(queued.body);
}
