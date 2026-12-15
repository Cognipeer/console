/**
 * User lifecycle: disable / enable an account and tear down what a deleted
 * user leaves behind.
 *
 * Disabling is a soft, reversible block — the row, role and memberships stay,
 * and every auth path (cookie sessions, API tokens, background runs) refuses
 * the account via `userAuthState`. Owners are never a target, matching the
 * delete and permissions rules, so a tenant can't be locked out of its own
 * owner account through this surface.
 */
import { criticalFireAndForget } from '@/lib/core/asyncTask';
import { createLogger } from '@/lib/core/logger';
import { runWithTenantScope } from '@/lib/database';
import type { IApiToken, IUser, UserWriteGuard } from '@/lib/database';
import { lastSeenTimeOf } from '@/lib/database/provider/userGuard';
import { dropTokenDelegation } from '@/lib/iam/tokenDelegation';
import { dropWorkloadTrust } from '@/lib/iam/workloadTrust';
import { withPortalAdmission } from '@/lib/limits/admission';
import { assertSeats, isServiceAccount, noteSeatsAfterChange, seatKindOfAccount } from '@/lib/limits/seats';
import type { PermissionService } from '@/lib/security/rbac';
import { recordAuditLog } from '@/lib/services/audit/auditService';
import { invalidateApiTokenAuthCache } from '@/lib/services/apiTokenAuth';
import { hashApiToken } from '@/lib/services/apiTokens/tokenHashing';
import { invalidateUserAuthState, isUserDisabled } from './userAuthState';

const logger = createLogger('service:users:lifecycle');

export const MAX_DISABLE_REASON_LENGTH = 500;

/** The RBAC service `/api/users` is mapped to in `ROUTE_PREFIXES`. */
const USERS_AUDIT_SERVICE: PermissionService = 'members';

export type UserLifecycleStatus = 'active' | 'disabled';

/* ------------------------------------------------------------------ */
/*  Status-change listener seam                                        */
/* ------------------------------------------------------------------ */

export interface UserStatusChangedEvent {
  tenantDbName: string;
  tenantId: string;
  userId: string;
  status: UserLifecycleStatus;
}

export type UserStatusChangedListener = (
  event: UserStatusChangedEvent,
) => void | Promise<void>;

const statusListeners = new Set<UserStatusChangedListener>();

/**
 * Subscribe to account status changes (the enterprise overlay uses this to
 * close a disabled user's terminals and realtime sockets). Returns the
 * unsubscribe function.
 */
export function onUserStatusChanged(listener: UserStatusChangedListener): () => void {
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
  };
}

/**
 * Run every listener without waiting for it. A throwing or rejecting listener
 * is logged and isolated: it must never fail the request that changed the
 * status, nor prevent the other listeners from running.
 */
export function notifyUserStatusChanged(event: UserStatusChangedEvent): void {
  for (const listener of [...statusListeners]) {
    try {
      Promise.resolve(listener(event)).catch((error) => {
        logger.error('User status listener failed', { error, userId: event.userId });
      });
    } catch (error) {
      logger.error('User status listener failed', { error, userId: event.userId });
    }
  }
}

/* ------------------------------------------------------------------ */
/*  setUserStatus                                                      */
/* ------------------------------------------------------------------ */

export interface UserStatusActor {
  /** `system`: a platform process (the external-account sweep, a returning external person), `userId` = `system:<source>`. */
  type: 'user' | 'api_token' | 'system';
  userId: string;
  email?: string;
  role?: string;
  apiTokenId?: string;
}

export interface SetUserStatusInput {
  tenantDbName: string;
  tenantId: string;
  actor: UserStatusActor;
  targetUserId: string;
  status: UserLifecycleStatus;
  reason?: string;
  requestId?: string;
  ipAddress?: string;
  userAgent?: string;
  /** Set when the change is one step of a bulk request: the audit row carries it so the steps can be found together. */
  batchId?: string;
  /**
   * Enabling only: enable the account only while it is disabled by `by` (and, when `at` is given, by the disable made at
   * that moment), checked against the account as it is when the change is written. Anything else is left as it is
   * (`changed: false`). What a returning external person's sign-in uses to bring back only what the inactivity sweep disabled.
   */
  ifDisabled?: { by: string; at?: Date | null };
  /**
   * Disabling only: disable the account only while it is an external account last seen before this moment, checked
   * against the account as it is when the change is written. A person who signed in meanwhile is left as they are
   * (`changed: false`). What the inactivity sweep uses.
   */
  ifInactiveSince?: Date;
}

/** How often a status change is tried again when another writer changed the account between its read and its write. */
const STATUS_WRITE_ATTEMPTS = 3;

export type SetUserStatusResult =
  /** `changed` is false when the account was already in the requested state (nothing was written). */
  | { ok: true; user: IUser; changed: boolean }
  | { ok: false; httpStatus: 400 | 403 | 404; error: string };

function normalizeReason(reason: string | undefined): string | undefined {
  if (typeof reason !== 'string') return undefined;
  const trimmed = reason.trim().slice(0, MAX_DISABLE_REASON_LENGTH);
  return trimmed || undefined;
}

/** `disabledBy` of a disable the platform made on its own (`system:<source>`), as opposed to a person's or a directory's. */
function disabledBySystem(user: Pick<IUser, 'disabledBy'>): boolean {
  return typeof user.disabledBy === 'string' && user.disabledBy.startsWith('system:');
}

export async function setUserStatus(input: SetUserStatusInput): Promise<SetUserStatusResult> {
  const { tenantDbName, tenantId, actor, targetUserId, status } = input;

  if (String(targetUserId) === String(actor.userId)) {
    return {
      ok: false,
      httpStatus: 400,
      error: 'You cannot change the status of your own account',
    };
  }

  const reason = normalizeReason(input.reason);
  let updated: IUser | null = null;
  /** What the write replaced, for the audit row: the disable of the platform that a person's disable took over. */
  let tookOverFrom: string | undefined;

  // The decision is made from a read and written with a guard (what the account must still be), so another writer's change in
  // between (a person disabling, a sign-in bringing the account back, the sweep) is never written over: the write is then
  // refused, and the account is read and judged again.
  for (let attempt = 0; attempt < STATUS_WRITE_ATTEMPTS && !updated; attempt += 1) {
    const target = await runWithTenantScope(tenantDbName, (db) => db.findUserById(targetUserId));
    if (!target || (target.tenantId && String(target.tenantId) !== String(tenantId))) {
      return { ok: false, httpStatus: 404, error: 'User not found' };
    }
    // The pre-load check above compares raw strings; a differently formatted id
    // (e.g. uppercase hex, which ObjectId accepts) resolves to the same row, so
    // compare the canonical ids once the row is loaded.
    if (target._id && String(target._id) === String(actor.userId)) {
      return {
        ok: false,
        httpStatus: 400,
        error: 'You cannot change the status of your own account',
      };
    }
    if (target.role === 'owner') {
      return { ok: false, httpStatus: 403, error: 'Owner accounts cannot be disabled' };
    }

    const disabledNow = isUserDisabled(target);
    let patch: Partial<IUser>;
    let guard: UserWriteGuard;
    /** The write puts a person back into the portal pool: the seat check and the write are one admission (see below). */
    let takesPortalSeat = false;
    if (status === 'disabled') {
      if (input.ifInactiveSince && !(target.kind === 'external' && lastSeenTimeOf(target) < input.ifInactiveSince.getTime())) {
        return { ok: true, user: target, changed: false };
      }
      if (!disabledNow) {
        patch = { status: 'disabled', disabledAt: new Date(), disabledBy: actor.userId, disabledReason: reason ?? null };
        guard = {
          status: 'active',
          ...(input.ifInactiveSince ? { kind: 'external' as const, lastSeenBefore: input.ifInactiveSince } : {}),
        };
        tookOverFrom = undefined;
      } else if (actor.type !== 'system' && disabledBySystem(target)) {
        // A person's (or a directory's) disable of an account the platform disabled on its own: the account stays disabled, but
        // it is now THEIR disable. Left as the platform's, the person's next sign-in would bring the account back.
        patch = { disabledAt: new Date(), disabledBy: actor.userId, disabledReason: reason ?? null };
        guard = { status: 'disabled', disabledBy: target.disabledBy ?? null, disabledAt: target.disabledAt ?? null };
        tookOverFrom = target.disabledBy ?? undefined;
      } else {
        // Idempotent: repeating the current state is a success with no write and no audit row, so a retried request can't
        // pad the audit trail.
        return { ok: true, user: target, changed: false };
      }
    } else {
      if (!disabledNow) return { ok: true, user: target, changed: false };
      if (input.ifDisabled) {
        const sameBy = (target.disabledBy ?? null) === input.ifDisabled.by;
        const sameAt = input.ifDisabled.at === undefined
          || (target.disabledAt ? new Date(target.disabledAt).getTime() : null) === (input.ifDisabled.at ? input.ifDisabled.at.getTime() : null);
        if (!sameBy || !sameAt) return { ok: true, user: target, changed: false };
      }
      patch = { status: 'active', disabledAt: null, disabledBy: null, disabledReason: null };
      guard = { status: 'disabled', disabledBy: target.disabledBy ?? null, disabledAt: target.disabledAt ?? null };
      takesPortalSeat = seatKindOfAccount(target) === 'portal' && !isServiceAccount(target);
    }

    const write = () => runWithTenantScope(tenantDbName, (db) => db.updateUser(targetUserId, patch, guard));
    // A person who takes a PORTAL seat again is admitted under the workspace's one admission at a time: the ceiling is checked
    // against the pool as it is when the write is made, so two people coming back at once never both pass it. (Other accounts
    // take no portal seat; the console seats are checked by the callers, which refuse before they ask for the change.)
    updated = takesPortalSeat
      ? await runWithTenantScope(tenantDbName, () => withPortalAdmission(tenantId, async (scope) => {
        await assertSeats({ tenantId, kind: 'portal', source: { type: actor.type === 'system' ? 'portal' : actor.type, id: actor.userId } });
        const written = await write();
        // another admission got in while this one ran and the pool is over the ceiling: the account goes back to the disable it came from
        // (only while it is still active: a disable made meanwhile stays; and what was cached while it was active is dropped, so
        // a request that saw it active sees the disable at once)
        if (written) {
          scope.written(async () => {
            const restored = await runWithTenantScope(tenantDbName, (db) => db.updateUser(targetUserId, {
              status: 'disabled', disabledAt: target.disabledAt ?? null, disabledBy: target.disabledBy ?? null, disabledReason: target.disabledReason ?? null,
            }, { status: 'active' }));
            if (restored) await invalidateUserAuthState(tenantDbName, targetUserId);
          });
        }
        return written;
      }))
      : await write();
  }
  if (!updated) {
    // Not written: the account kept changing under us (it is not gone: it was read just now).
    throw new Error('The account was changed by someone else while its status was being set. Try again.');
  }

  // Before the audit/notify so the very next request already sees the new state.
  await invalidateUserAuthState(tenantDbName, targetUserId);

  // An account that is enabled again takes a seat: the pool is sampled now that it holds it (what the seat check before the
  // write saw is the pool without this account). Measuring only: it never fails the change.
  if (status === 'active') {
    try {
      await noteSeatsAfterChange(tenantId, seatKindOfAccount(updated));
    } catch (error) {
      logger.warn('Could not sample the seats after enabling an account', { error: error instanceof Error ? error.message : String(error), userId: targetUserId });
    }
  }

  criticalFireAndForget('user-status-audit', () => runWithTenantScope(tenantDbName, () => recordAuditLog(
    { tenantDbName, tenantId },
    {
      action: 'security',
      actorType: actor.type,
      actorUserId: actor.userId,
      actorEmail: actor.email,
      actorRole: actor.role,
      apiTokenId: actor.apiTokenId,
      event: status === 'disabled' ? 'user.disable' : 'user.enable',
      ipAddress: input.ipAddress,
      metadata: {
        reason: reason ?? null,
        ...(input.batchId ? { batchId: input.batchId } : {}),
        ...(tookOverFrom ? { tookOverFrom } : {}),
      },
      outcome: 'success',
      requestId: input.requestId,
      resourceId: targetUserId,
      resourceType: 'user',
      service: USERS_AUDIT_SERVICE,
      userAgent: input.userAgent,
    },
  )));

  notifyUserStatusChanged({ tenantDbName, tenantId, userId: targetUserId, status });

  return { ok: true, user: updated, changed: true };
}

/* ------------------------------------------------------------------ */
/*  Delete cleanup                                                     */
/* ------------------------------------------------------------------ */

/**
 * Delete the API tokens of a user that `matches` selects and evict their
 * auth-cache entries. Best effort per token: one failure is logged and the
 * rest are still revoked.
 */
async function revokeUserApiTokensMatching(
  tenantDbName: string,
  userId: string,
  matches: (token: IApiToken) => boolean,
): Promise<{ revoked: number; failed: number; revokedIds: string[] }> {
  const tokens = await runWithTenantScope(tenantDbName, (db) => db.listApiTokens(userId));

  let revoked = 0;
  let failed = 0;
  const revokedIds: string[] = [];
  for (const token of tokens) {
    if (!matches(token)) continue;
    const tokenId = String(token._id);
    try {
      const deleted = await runWithTenantScope(tenantDbName, (db) => db.deleteApiToken(tokenId, userId));
      if (deleted) {
        revoked += 1;
        revokedIds.push(tokenId);
        // what the token was set up to act for goes with it (best effort: nothing reads it any more)
        await dropTokenDelegation(tenantDbName, tokenId);
        await dropWorkloadTrust(tenantDbName, tokenId);
      }
      // Legacy rows may carry only the plaintext token; hash it so the cache
      // entry the auth path would have written is still found.
      const tokenHash = token.tokenHash ?? (token.token ? hashApiToken(token.token) : undefined);
      await invalidateApiTokenAuthCache(tokenHash);
    } catch (error) {
      failed += 1;
      logger.error('Failed to revoke API token for user', { error, tokenId, userId });
    }
  }
  return { revoked, failed, revokedIds };
}

/** What deleting a person took with it. */
export interface DeletedUserCleanup {
  revokedTokens: number;
  failedTokens: number;
  removedGroupMemberships: number;
  removedProjectMemberships: number;
}

/**
 * Delete every API token a user owns and evict their auth-cache entries.
 * Without this a deleted user's tokens were orphaned and — until the owner
 * lookup became strict — kept authenticating.
 */
export async function revokeUserApiTokens(
  tenantDbName: string,
  userId: string,
): Promise<{ revoked: number; failed: number; revokedIds: string[] }> {
  return revokeUserApiTokensMatching(tenantDbName, userId, () => true);
}

/**
 * Delete the API tokens a user owns that are bound to one project and evict
 * their auth-cache entries. Used when an account that has no other path into
 * the project is removed from it.
 */
export async function revokeUserApiTokensInProject(
  tenantDbName: string,
  userId: string,
  projectId: string,
): Promise<{ revoked: number; failed: number; revokedIds: string[] }> {
  return revokeUserApiTokensMatching(
    tenantDbName,
    userId,
    (token) => String(token.projectId ?? '') === String(projectId),
  );
}

/**
 * The cleanup both DELETE /users/:id surfaces run after a successful
 * `db.deleteUser`: revoke the user's tokens, drop their group and project
 * memberships (rows that would otherwise stay behind and be counted as members),
 * and drop the cached auth state. Passing `tenantId` also notifies status
 * listeners. Never throws: the row is already gone, so a cleanup failure is
 * logged, not returned as a failed delete. Returns what was removed, for the audit
 * row.
 */
export async function cleanupDeletedUser(
  tenantDbName: string,
  userId: string,
  tenantId?: string,
): Promise<DeletedUserCleanup> {
  const cleanup: DeletedUserCleanup = {
    revokedTokens: 0,
    failedTokens: 0,
    removedGroupMemberships: 0,
    removedProjectMemberships: 0,
  };

  try {
    const result = await revokeUserApiTokens(tenantDbName, userId);
    cleanup.revokedTokens = result.revoked;
    cleanup.failedTokens = result.failed;
  } catch (error) {
    logger.error('Failed to revoke API tokens of deleted user', { error, userId });
  }

  try {
    const memberships = await runWithTenantScope(tenantDbName, (db) => db.listGroupMembersByUser(userId));
    for (const membership of memberships) {
      try {
        const removed = await runWithTenantScope(tenantDbName, (db) => db.removeGroupMember(String(membership.groupId), userId));
        if (removed) cleanup.removedGroupMemberships += 1;
      } catch (error) {
        logger.error('Failed to remove a group membership of a deleted user', { error, userId, groupId: String(membership.groupId) });
      }
    }
  } catch (error) {
    logger.error('Failed to list the group memberships of a deleted user', { error, userId });
  }

  try {
    await runWithTenantScope(tenantDbName, async (db) => {
      const rows = await db.listUserProjectsByUser(userId);
      await db.deleteUserProjectsByUser(userId);
      cleanup.removedProjectMemberships = rows.length;
    });
  } catch (error) {
    logger.error('Failed to remove the project memberships of a deleted user', { error, userId });
  }

  // Their own accounts of another module (a connector that takes each person's own account), first: that module
  // releases their grants itself. Never throws.
  if (tenantId) {
    try {
      const { getPersonalAccountProvider } = await import('@/enterprise/personal-accounts');
      await getPersonalAccountProvider()?.removeAllOf({ tenantId, tenantDbName, userId });
    } catch (error) {
      logger.error('Failed to remove the personal accounts of a deleted user', { error, userId });
    }
  }

  // Their own OAuth connections (their account's grants with any OAuth app: MCP servers, connectors): revoked where
  // the authorization server offers it, then deleted. Never throws.
  try {
    const { removeOAuthConnectionsOfUser } = await import('@/lib/services/oauth/connections');
    await runWithTenantScope(tenantDbName, (db) => removeOAuthConnectionsOfUser(db, userId));
  } catch (error) {
    logger.error('Failed to remove the OAuth connections of a deleted user', { error, userId });
  }

  // What they made for themselves in a portal — their own agents (each with its knowledge) and their own MCP
  // servers — was theirs alone: nobody else can open it, so it goes with them. Never throws.
  await removePersonOwnedRecords(tenantDbName, userId);

  await invalidateUserAuthState(tenantDbName, userId);
  // A deleted account must lose its open terminals / realtime sockets just like
  // a disabled one, so listeners get the same event (status 'disabled').
  // In-process only: other replicas' listeners are not reached.
  if (tenantId) {
    notifyUserStatusChanged({ tenantDbName, tenantId, userId, status: 'disabled' });
  }
  return cleanup;
}

/**
 * Deletes the agents and MCP servers a person owns (`IAgentPersonOwner` / `IPersonResourceOwner`), each through its
 * own delete so what hangs off it (triggers, knowledge, runtime, composites) goes too. One failing does not stop the
 * rest: it is logged and stays behind as a record nobody can list or open.
 */
async function removePersonOwnedRecords(tenantDbName: string, userId: string): Promise<void> {
  try {
    // Loaded here: the agent and MCP stacks are not needed by anything else in this module.
    const [{ deleteAgentRecord }, { deleteMcpServer }] = await Promise.all([
      import('@/lib/services/agents/agentRecords'),
      import('@/lib/services/mcp/mcpService'),
    ]);
    const { agents, servers } = await runWithTenantScope(tenantDbName, async (db) => ({
      agents: await db.listAgents({ ownerUserId: userId }),
      servers: await db.listMcpServers({ ownerUserId: userId, owned: 'only' }),
    }));
    for (const agent of agents) {
      try {
        await deleteAgentRecord(tenantDbName, String(agent._id));
      } catch (error) {
        logger.error('Failed to delete an agent of a deleted user', { error, userId, agentKey: agent.key });
      }
    }
    for (const server of servers) {
      try {
        await deleteMcpServer(tenantDbName, String(server._id));
      } catch (error) {
        logger.error('Failed to delete an MCP server of a deleted user', { error, userId, serverKey: server.key });
      }
    }
    if (agents.length > 0 || servers.length > 0) {
      logger.info('Removed the own agents and MCP servers of a deleted user', { userId, agents: agents.length, servers: servers.length });
    }
  } catch (error) {
    logger.error('Failed to remove the own agents and MCP servers of a deleted user', { error, userId });
  }
}
