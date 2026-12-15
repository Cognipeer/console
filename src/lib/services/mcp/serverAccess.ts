/**
 * Who may USE an MCP server (`mcp-server.use`, the server's access list), asked where a server is reached through
 * another one or through a surface that has no list of its own: the members of a composite server, the dashboard
 * playground, the token hub catalog.
 *
 * The list is the server's built-in policy (`managed:access:*`): it grants, and `managed:access:use-boundary` forbids
 * everyone it does not admit, administrators included. Only `mcp-server.use` is asked anywhere; `mcp-server.call` has
 * no handler behind it.
 *
 * Two kinds of answer, on purpose:
 *  - `decideMcpServerUse` fails CLOSED. When the engine cannot decide, the answer says so (`unavailable`) and the
 *    caller refuses (503 on a request, a refused call at run time). It does not copy `mayUseSharedResource`, which
 *    keeps open resources open on an outage because an agent run must not lose what everyone had.
 *  - A composite checks its members only for an IDENTIFIED PERSON (a signed-in person, a token's owner, a delegated
 *    person). A call made for nobody (the public endpoint, a connector, a `system:` caller, a flow step that reads as
 *    no one) is not checked against the members' lists: the composite's own, admin-gated exposure decides who may
 *    reach it. A token's server limit is never applied to members (a token admitted by header is limited to exactly
 *    the composite).
 */

import type { IMcpServer } from '@/lib/database';
import { accessListResource, iamChannelOfRunSource, readAccessList } from '@/lib/iam/accessList';
import { ACCESS_LIST_RESOURCES } from '@/lib/iam/accessListCatalog';
import type { ConsoleIdentityCaller } from '@/lib/iam/consoleIdentity';
import { authorizeResourceForPerson } from '@/lib/iam/resourceAuthz';
import { personOf } from '@/lib/services/agents/sharedResourceAccess';
import { McpServerConfigError } from './errors';

/** Who a question is asked for. */
export interface McpUseRun {
  tenantDbName: string;
  tenantId: string;
  /** Who the call is made for; none (or a caller that reads as no one) leaves only the servers open to everyone. */
  caller?: ConsoleIdentityCaller;
  /** The channel the call came through (`runtimeContext.source`); defaults to the caller's own. */
  source?: string;
}

export interface McpUseDecision {
  allowed: boolean;
  /** The engine could not decide: `allowed` is false and nobody was refused on merit (answer 503, not 403). */
  unavailable: boolean;
  /** Present on a refusal the engine made (also on an outage): the code a person quotes. */
  decisionId?: string;
}

/**
 * May the person the call is made for use this server? A call made for nobody sees open servers only. With a person
 * the engine decides, so a custom rule applies to open servers as well.
 *
 * `quiet` is for an answer that SHAPES a response (which servers a catalog lists): a "no" then writes no decision-log
 * line and no audit row and carries no decision id, because leaving a server out of a list is not a refusal. A
 * question put for a call (the playground, a composite member, a save) is never quiet.
 */
export async function decideMcpServerUse(
  run: McpUseRun,
  server: IMcpServer,
  options: { quiet?: boolean } = {},
): Promise<McpUseDecision> {
  const person = personOf(run.caller);
  if (!person) return { allowed: readAccessList(server.access).mode === 'all', unavailable: false };
  const result = await authorizeResourceForPerson({
    tenantDbName: run.tenantDbName,
    tenantId: run.tenantId,
    userId: person,
    channel: iamChannelOfRunSource(run.source ?? run.caller?.source),
    action: ACCESS_LIST_RESOURCES['mcp-server'].action,
    resource: (requester) => accessListResource({
      type: 'mcp-server',
      id: String(server._id ?? ''),
      projectId: server.projectId,
      key: server.key,
      access: server.access,
    }, requester),
    subject: server.key ? { resourceName: server.key } : {},
    ...(options.quiet === true ? { quiet: true } : {}),
  });
  if (result.allowed) return { allowed: true, unavailable: false };
  return {
    allowed: false,
    unavailable: result.unavailable === true,
    ...(result.decisionId ? { decisionId: result.decisionId } : {}),
  };
}

// ── composite members ─────────────────────────────────────────────────────

export type McpMemberAccessFailure =
  /** The person this call is made for may not use the member the tool belongs to. */
  | 'call_denied'
  /** The engine could not decide for a call made for a person: refused. */
  | 'call_unavailable';

/** What identifies a refusal of a member without the error object: plain data, so it can cross to another node. */
export interface McpMemberAccessData {
  failure: McpMemberAccessFailure;
  memberKey: string;
  decisionId?: string;
}

/**
 * A composite member the person a call is made for may not use (or nobody could say). The message names no policy.
 *
 * A refusal is recognised by its CLASS (`isMcpMemberAccessRefusal`), never by its text: an upstream's own error text can
 * say anything. A call routed to another node does not carry the error across, so the worker returns the refusal as
 * data (`McpToolOutcome.memberAccessRefusal`, built with `memberAccessData`) and the caller throws it again.
 */
export class McpMemberAccessError extends Error {
  readonly failure: McpMemberAccessFailure;
  readonly memberKey: string;
  readonly decisionId?: string;

  constructor(input: McpMemberAccessData) {
    const key = input.memberKey.slice(0, 120);
    super(
      input.failure === 'call_denied'
        ? `Member server access refused: the person this call is made for may not use "${key}", a member of this composite server.`
        : 'Member server access could not be checked, so this call was refused. Try again shortly.',
    );
    this.name = 'McpMemberAccessError';
    this.failure = input.failure;
    this.memberKey = input.memberKey;
    if (input.decisionId) this.decisionId = input.decisionId;
  }
}

export function isMcpMemberAccessError(error: unknown): error is McpMemberAccessError {
  return error instanceof McpMemberAccessError;
}

/** The refusal as plain data (see `McpMemberAccessError`). */
export function memberAccessData(error: McpMemberAccessError): McpMemberAccessData {
  return {
    failure: error.failure,
    memberKey: error.memberKey,
    ...(error.decisionId ? { decisionId: error.decisionId } : {}),
  };
}

/** The refusal data of a job result that came back from another node, or null when `value` is not one. */
export function readMemberAccessData(value: unknown): McpMemberAccessData | null {
  if (!value || typeof value !== 'object') return null;
  const { failure, memberKey, decisionId } = value as Record<string, unknown>;
  if (failure !== 'call_denied' && failure !== 'call_unavailable') return null;
  if (typeof memberKey !== 'string') return null;
  return { failure, memberKey, ...(typeof decisionId === 'string' && decisionId ? { decisionId } : {}) };
}

/**
 * A refusal of a composite member: a policy outcome, not a fault of the server (it stays out of the health rollup and
 * the server's last error). By class only: text that merely looks like one (an upstream's error) is not.
 */
export function isMcpMemberAccessRefusal(error: unknown): boolean {
  return isMcpMemberAccessError(error);
}

/** True for a refusal made on merit (the person may not use the member), not for one made because nobody could decide. */
export function isMcpMemberAccessDenial(error: unknown): boolean {
  return isMcpMemberAccessError(error) && error.failure !== 'call_unavailable';
}

/** May the person saving the composite use this member? A callback that throws (the engine could not decide) propagates. */
export type McpMemberUseCheck = (member: IMcpServer) => Promise<boolean>;

/** What `createMcpServer` / `updateMcpServer` ask of a composite when the caller passed no answer: nobody may add a member. */
export const refuseEveryMember: McpMemberUseCheck = async () => false;

/**
 * The one answer at save time for a member id that names no server the saver can use: no such server, a server of
 * another agent or person, or one the saver may not use. The three read the same (the same status, the same text, and
 * nothing of the server in it: no key, no name), so a person who may not use a server cannot tell it from an id that
 * does not exist. It names the id the caller sent.
 */
export function memberNotAvailableError(requestedServerId: string): McpServerConfigError {
  return new McpServerConfigError(
    `Member server "${String(requestedServerId).slice(0, 120)}" does not exist, or you may not use it.`,
  );
}

/**
 * Save time: every member the composite names must be one the saver may use. One that they may not use is refused
 * exactly as an id that does not exist (`memberNotAvailableError`). A callback that throws (the engine could not decide)
 * propagates as its own 503.
 */
export async function assertSaverMayUseMember(
  member: IMcpServer,
  mayUse: McpMemberUseCheck,
  requestedServerId: string,
): Promise<void> {
  if (!(await mayUse(member))) throw memberNotAvailableError(requestedServerId);
}

/**
 * Call time: before a tool of a composite is run on one of its members, the person the call is made for must be
 * allowed to use that member. A call made for nobody is not checked (see the header). With a person the check fails
 * closed: no answer from the engine, or no workspace to ask it in, is a refusal.
 */
export async function assertCallerMayUseMember(input: {
  tenantDbName: string | undefined;
  tenantId: string;
  identity: ConsoleIdentityCaller | undefined;
  member: IMcpServer;
}): Promise<void> {
  const { identity, member } = input;
  if (!personOf(identity)) return;
  if (!input.tenantDbName) throw new McpMemberAccessError({ failure: 'call_unavailable', memberKey: member.key });
  const decision = await decideMcpServerUse(
    { tenantDbName: input.tenantDbName, tenantId: input.tenantId, caller: identity, source: identity?.source },
    member,
  );
  if (decision.allowed) return;
  throw new McpMemberAccessError({
    failure: decision.unavailable ? 'call_unavailable' : 'call_denied',
    memberKey: member.key,
    ...(decision.decisionId ? { decisionId: decision.decisionId } : {}),
  });
}
