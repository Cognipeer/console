/**
 * Client Members API plugin (token-authenticated admin surface).
 *
 * Manage tenant users (members), their roles/permissions, and groups via an API
 * token. Gated by the `members` RBAC service AND an explicit owner/admin check
 * on the token owner — user/role management is owner/admin only (a scoped token
 * narrows it further). Responses use the same serializers as the dashboard
 * (never raw records → no password hashes). Directory (`ldap`) groups reject
 * manual membership/rename/delete. API-token minting is intentionally NOT here.
 */

import bcrypt from 'bcryptjs';
import type { FastifyPluginAsync } from 'fastify';
import { createLogger } from '@/lib/core/logger';
import { getDatabase, runWithTenantScope } from '@/lib/database';
import type { IGroup, IUser } from '@/lib/database';
import { sendEmail } from '@/lib/email/mailer';
import type { LicenseType } from '@/lib/license/license-manager';
import { checkResourceQuota } from '@/lib/quota/quotaGuard';
import { isValidEmailFormat } from '@/lib/utils/emailFormat';
import {
  normalizeServicePermissions,
  RBAC_SERVICE_DEFINITIONS,
  SERVICE_PERMISSION_LEVELS,
  type UserRole,
} from '@/lib/security/rbac';
import { createInvitationUrl } from '@/lib/services/auth/invitation';
import { generateSecurePassword } from '@/lib/services/auth/passwordGenerator';
import { BCRYPT_ROUNDS } from '@/lib/services/auth/passwordPolicy';
import { ensureDefaultProject } from '@/lib/services/projects/projectService';
import type { ApiTokenContext } from '@/lib/services/apiTokenAuth';
import { invalidateUserAuthState } from '@/lib/services/users/userAuthState';
import { recordPeopleAudit } from '@/lib/services/users/peopleAudit';
import { checkPermissionsEdit, targetOf } from '@/lib/services/users/peoplePolicy';
import { loadTenantProjects } from '@/lib/services/users/projectGrants';
import { cleanupDeletedUser, setUserStatus } from '@/lib/services/users/userLifecycle';
import { isDirectoryManaged, isGroupDirectoryManaged } from '@/lib/iam/identity';
import { canGrantAdminRole, clampRequestedPermissions, permissionsForNewAccount, exceedsCallerPermissions, isUnscopedToken } from '../clientGrantPolicy';
import { getClientIp, readJsonBody, sendApiTokenError, withClientApiRequestContext } from '../fastify-utils';
import { sendPlanLimitRefusal } from '../planLimitReply';
import { assertSeatForReEnable, assertSeats, planLimitsActive } from '@/lib/limits';
import { authz } from '@/lib/iam/routeAuthz';

/** Every route here is gated by the "members" service (the same one its path prefix maps to). */
const GATE = { config: authz.service('members') } as const;

const logger = createLogger('api:client-members');

const GRANTABLE_TENANT_ROLES: UserRole[] = ['admin', 'project_admin', 'user', 'portal_user'];

/** Member management requires an owner/admin-owned token. */
function isTenantAdmin(auth: ApiTokenContext): boolean {
  return auth.user?.role === 'owner' || auth.user?.role === 'admin';
}

function serializeUser(user: IUser) {
  return {
    _id: user._id,
    createdAt: user.createdAt,
    disabledAt: user.disabledAt ?? null,
    disabledBy: user.disabledBy ?? null,
    disabledReason: user.disabledReason ?? null,
    email: user.email,
    inviteAcceptedAt: user.inviteAcceptedAt,
    invitedAt: user.invitedAt,
    invitedBy: user.invitedBy,
    name: user.name,
    projectIds: user.projectIds ?? [],
    role: user.role,
    servicePermissions: normalizeServicePermissions(user.servicePermissions),
    // Missing status = active (legacy / on-prem rows have no such field).
    status: user.status ?? 'active',
    updatedAt: user.updatedAt,
  };
}

function serializeGroup(group: IGroup, counts?: { members: number; projects: number }) {
  return {
    _id: String(group._id),
    name: group.name,
    description: group.description ?? null,
    tenantRole: group.tenantRole ?? null,
    servicePermissions: normalizeServicePermissions(group.servicePermissions),
    source: group.source ?? 'local',
    externalId: group.externalId ?? null,
    createdBy: group.createdBy,
    createdAt: group.createdAt,
    updatedAt: group.updatedAt,
    ...(counts ? { memberCount: counts.members, projectCount: counts.projects } : {}),
  };
}

function parseTenantRole(value: unknown): { ok: true; role: UserRole | undefined } | { ok: false } {
  if (value === undefined || value === null || value === '') return { ok: true, role: undefined };
  if (typeof value === 'string' && (GRANTABLE_TENANT_ROLES as string[]).includes(value)) {
    return { ok: true, role: value as UserRole };
  }
  return { ok: false };
}

export const clientMembersApiPlugin: FastifyPluginAsync = async (app) => {
  // ── Users ────────────────────────────────────────────────────────────────
  app.get('/client/v1/members/permissions/services', GATE, withClientApiRequestContext(async (_request, reply, auth) => {
    if (!isTenantAdmin(auth)) return reply.code(403).send({ error: 'Forbidden' });
    return reply.code(200).send({ levels: SERVICE_PERMISSION_LEVELS, services: RBAC_SERVICE_DEFINITIONS });
  }));

  app.get('/client/v1/members', GATE, withClientApiRequestContext(async (_request, reply, auth) => {
    try {
      if (!isTenantAdmin(auth)) return reply.code(403).send({ error: 'Forbidden' });
      const db = await getDatabase();
      const users = await db.listUsers();
      return reply.code(200).send({ users: users.map(serializeUser) });
    } catch (error) {
      logger.error('Client list members error', { error });
      return sendApiTokenError(reply, error) ?? reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  app.patch('/client/v1/members/:id/permissions', GATE, withClientApiRequestContext(async (request, reply, auth) => {
    try {
      if (!isTenantAdmin(auth)) return reply.code(403).send({ error: 'Forbidden' });
      const { id } = request.params as { id: string };
      const body = readJsonBody<{ servicePermissions?: unknown }>(request);
      const db = await getDatabase();
      const target = await db.findUserById(id);
      if (!target || String(target.tenantId) !== String(auth.tenantId)) {
        return reply.code(404).send({ error: 'User not found' });
      }
      if (target.role === 'owner') return reply.code(403).send({ error: 'Owner permissions cannot be changed' });
      const actorId = String(auth.user?._id ?? auth.tokenRecord.userId);
      if (String(target._id) === actorId) {
        return reply.code(403).send({ error: 'Own permissions cannot be changed here' });
      }
      const verdict = checkPermissionsEdit({ id: actorId, role: String(auth.user?.role ?? '') }, targetOf(target));
      if (!verdict.ok) return reply.code(verdict.status).send({ error: verdict.message, code: verdict.code });
      // Peers at admin level are changed by the owner only.
      if (target.role === 'admin' && auth.user?.role !== 'owner') {
        return reply.code(403).send({ error: 'Only the owner can change the permissions of an admin' });
      }
      // Capped at what the calling credential itself holds.
      const servicePermissions = clampRequestedPermissions(auth, body.servicePermissions);
      const updated = await db.updateUser(id, { servicePermissions });
      if (!updated) return reply.code(500).send({ error: 'Failed to update permissions' });
      await invalidateUserAuthState(auth.tenantDbName, id);
      recordPeopleAudit(
        { tenantDbName: auth.tenantDbName, tenantId: auth.tenantId },
        {
          type: 'api_token',
          userId: actorId,
          role: auth.user?.role,
          apiTokenId: String(auth.tokenRecord._id),
          method: request.method.toUpperCase(),
          path: (request.raw.url ?? '').split('?')[0],
        },
        {
          event: 'user.permissions.update',
          resourceType: 'user',
          resourceId: id,
          metadata: { services: Object.keys(servicePermissions).sort() },
        },
      );
      return reply.code(200).send({ user: serializeUser(updated) });
    } catch (error) {
      logger.error('Client update member permissions error', { error });
      return sendApiTokenError(reply, error) ?? reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  app.delete('/client/v1/members/:id', GATE, withClientApiRequestContext(async (request, reply, auth) => {
    try {
      if (!isTenantAdmin(auth)) return reply.code(403).send({ error: 'Forbidden' });
      const { id } = request.params as { id: string };
      if (id === String(auth.tokenRecord.userId)) {
        return reply.code(400).send({ error: 'You cannot delete your own account' });
      }
      const db = await getDatabase();
      const target = await db.findUserById(id);
      if (!target || String(target.tenantId) !== String(auth.tenantId)) {
        return reply.code(404).send({ error: 'User not found' });
      }
      if (target.role === 'owner') return reply.code(403).send({ error: 'Cannot delete the owner account' });
      // An account of a directory (LDAP, SSO) would be created again at its next sign-in: disable it instead.
      if (isDirectoryManaged(target)) {
        return reply.code(409).send({
          error: 'This account is managed by the directory; disable it instead',
          code: 'directory_managed',
        });
      }
      const deleted = await db.deleteUser(id);
      if (!deleted) return reply.code(500).send({ error: 'Failed to delete user' });
      // The row is gone, so its tokens would otherwise be orphaned. Never fails the delete.
      await cleanupDeletedUser(auth.tenantDbName, id, auth.tenantId);
      return reply.code(200).send({ success: true });
    } catch (error) {
      logger.error('Client delete member error', { error });
      return sendApiTokenError(reply, error) ?? reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  // Disable / enable share one handler: the guards (self, owner, tenant) and the
  // audit trail live in setUserStatus, so the route only gates on role.
  const statusRouteHandler = (action: 'disable' | 'enable') => {
    const status = action === 'disable' ? 'disabled' : 'active';
    return withClientApiRequestContext(async (request, reply, auth) => {
      try {
        if (!isTenantAdmin(auth)) return reply.code(403).send({ error: 'Forbidden' });
        const { id } = request.params as { id: string };

        // The body is optional (only `disable` reads a reason).
        let reason: string | undefined;
        if (action === 'disable' && request.body) {
          const body = readJsonBody<{ reason?: unknown }>(request);
          if (typeof body.reason === 'string') reason = body.reason;
        }

        // Re-enabling a disabled account takes a seat again (hosted deployments only; a no-op elsewhere).
        if (action === 'enable' && planLimitsActive()) {
          const target = await runWithTenantScope(auth.tenantDbName, (db) => db.findUserById(id));
          if (target && (!target.tenantId || String(target.tenantId) === String(auth.tenantId))) {
            await assertSeatForReEnable({
              tenantId: auth.tenantId,
              user: target,
              source: { type: 'api_token', id: String(auth.tokenRecord._id ?? '') || undefined },
            });
          }
        }

        const result = await setUserStatus({
          actor: {
            apiTokenId: auth.tokenRecord._id ? String(auth.tokenRecord._id) : undefined,
            email: auth.user?.email,
            role: auth.user?.role,
            type: 'api_token',
            userId: String(auth.tokenRecord.userId),
          },
          ipAddress: getClientIp(request),
          reason,
          requestId: request.apiRequestId,
          status,
          targetUserId: id,
          tenantDbName: auth.tenantDbName,
          tenantId: auth.tenantId,
          userAgent: typeof request.headers['user-agent'] === 'string'
            ? request.headers['user-agent']
            : undefined,
        });
        if (!result.ok) return reply.code(result.httpStatus).send({ error: result.error });

        return reply.code(200).send({ user: serializeUser(result.user) });
      } catch (error) {
        if (error instanceof SyntaxError) return reply.code(400).send({ error: 'Invalid request body' });
        const refusal = sendPlanLimitRefusal(reply, error);
        if (refusal) return refusal;
        logger.error(`Client ${action} member error`, { error });
        return sendApiTokenError(reply, error) ?? reply.code(500).send({ error: 'Internal server error' });
      }
    });
  };
  // Literal paths (not a template) so the endpoint auth-coverage gate can see them.
  app.post('/client/v1/members/:id/disable', GATE, statusRouteHandler('disable'));
  app.post('/client/v1/members/:id/enable', GATE, statusRouteHandler('enable'));

  app.post('/client/v1/members/invite', GATE, withClientApiRequestContext(async (request, reply, auth) => {
    try {
      if (!isTenantAdmin(auth)) return reply.code(403).send({ error: 'Forbidden' });
      const body = readJsonBody<{ email?: string; name?: string; projectId?: string; role?: string; servicePermissions?: unknown }>(request);
      if (!body.name || !body.email || !body.role) {
        return reply.code(400).send({ error: 'Name, email, and role are required' });
      }
      if (!isValidEmailFormat(body.email)) {
        return reply.code(400).send({ error: 'Invalid email format' });
      }
      if (!['user', 'admin', 'project_admin'].includes(body.role)) {
        return reply.code(400).send({ error: 'Invalid role. Must be user, project_admin, or admin' });
      }
      if (body.role === 'admin' && !canGrantAdminRole(auth)) {
        return reply.code(403).send({
          error: 'A scoped API token cannot create an admin user; use an unscoped owner/admin token',
        });
      }
      const db = await getDatabase();
      const tenant = await db.findTenantById(auth.tenantId);
      if (!tenant) return reply.code(404).send({ error: 'Tenant not found' });
      if (body.projectId !== undefined) {
        if (typeof body.projectId !== 'string' || !(await loadTenantProjects(db, auth.tenantId)).has(body.projectId)) {
          return reply.code(400).send({ error: `Unknown project: ${String(body.projectId)}` });
        }
      }
      const existing = await db.findUserByEmail(body.email);
      if (existing) return reply.code(409).send({ error: 'User with this email already exists in your organization' });

      const defaultProject = await ensureDefaultProject(auth.tenantDbName, auth.tenantId, String(auth.tokenRecord.userId));
      const defaultProjectId = defaultProject._id ? String(defaultProject._id) : undefined;
      if (!defaultProjectId) return reply.code(400).send({ error: 'Project context is missing' });

      const quota = await checkResourceQuota(
        {
          domain: 'global',
          licenseType: tenant.licenseType as LicenseType,
          projectId: defaultProjectId,
          tenantDbName: auth.tenantDbName,
          tenantId: auth.tenantId,
          userId: String(auth.tokenRecord.userId),
        },
        'users',
        // a count, not the whole table
        await db.iamCountUsers({ tenantId: auth.tenantId }),
      );
      if (!quota.allowed) return reply.code(429).send({ error: quota.reason || 'User quota exceeded' });

      // The plan's seats (hosted deployments only; a no-op elsewhere).
      await assertSeats({ tenantId: auth.tenantId, kind: 'console', source: { type: 'api_token', id: String(auth.tokenRecord._id ?? '') || undefined } });

      const tempPassword = generateSecurePassword();
      const hashedPassword = await bcrypt.hash(tempPassword, BCRYPT_ROUNDS);
      const initialProjectIds = (body.role === 'user' || body.role === 'project_admin') && body.projectId
        ? [body.projectId] : undefined;

      const user = await db.createUser({
        email: body.email,
        features: [],
        invitedAt: new Date(),
        invitedBy: String(auth.tokenRecord.userId),
        licenseId: tenant.licenseType,
        mustChangePassword: true,
        name: body.name,
        password: hashedPassword,
        projectIds: initialProjectIds,
        role: body.role as 'user' | 'admin' | 'project_admin',
        servicePermissions: permissionsForNewAccount(auth, body.role, body.servicePermissions),
        tenantId: auth.tenantId,
      });

      if (body.projectId && (body.role === 'user' || body.role === 'project_admin')) {
        await db.upsertUserProject({
          invitedBy: String(auth.tokenRecord.userId),
          projectId: body.projectId,
          role: body.role === 'project_admin' ? 'project_admin' : 'member',
          servicePermissions: undefined,
          tenantId: auth.tenantId,
          userId: String(user._id),
        });
      }

      const invitationUrl = await createInvitationUrl(user, tenant.slug);
      let invitationEmailSent = false;
      try {
        invitationEmailSent = await sendEmail(body.email, 'user-invitation', {
          companyName: tenant.companyName,
          email: body.email,
          inviterName: auth.user?.role ?? 'admin',
          inviteUrl: invitationUrl,
          name: body.name,
          slug: tenant.slug,
        });
      } catch (error) {
        logger.error('Failed to send invitation email', { error });
      }

      if (!invitationEmailSent) {
        logger.warn('Invitation email was not delivered', { userId: String(user._id) });
      }

      // The sign-in link goes to the invited person; only an unscoped credential also receives it.
      return reply.code(201).send({
        invitationEmailSent,
        ...(isUnscopedToken(auth) ? { invitationUrl } : {}),
        user: serializeUser(user),
      });
    } catch (error) {
      logger.error('Client invite member error', { error });
      return sendPlanLimitRefusal(reply, error) ?? sendApiTokenError(reply, error) ?? reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  // ── Groups ─────────────────────────────────────────────────────────────────
  app.get('/client/v1/members/groups', GATE, withClientApiRequestContext(async (_request, reply, auth) => {
    try {
      if (!isTenantAdmin(auth)) return reply.code(403).send({ error: 'Forbidden' });
      const db = await getDatabase();
      const groups = await db.listGroups(auth.tenantId);
      const enriched = await Promise.all(groups.map(async (group) => {
        const [members, projects] = await Promise.all([
          db.listGroupMembers(String(group._id)),
          db.listGroupProjectsByGroup(String(group._id)),
        ]);
        return serializeGroup(group, { members: members.length, projects: projects.length });
      }));
      return reply.code(200).send({ groups: enriched });
    } catch (error) {
      logger.error('Client list groups error', { error });
      return sendApiTokenError(reply, error) ?? reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  app.post('/client/v1/members/groups', GATE, withClientApiRequestContext(async (request, reply, auth) => {
    try {
      if (!isTenantAdmin(auth)) return reply.code(403).send({ error: 'Forbidden' });
      const body = readJsonBody<Record<string, unknown>>(request);
      if (typeof body.name !== 'string' || body.name.trim().length < 2) {
        return reply.code(400).send({ error: 'name is required' });
      }
      const roleParsed = parseTenantRole(body.tenantRole);
      if (!roleParsed.ok) return reply.code(400).send({ error: 'Invalid tenantRole' });
      if (roleParsed.role === 'admin' && !canGrantAdminRole(auth)) {
        return reply.code(403).send({ error: 'A scoped API token cannot grant the admin role' });
      }
      const db = await getDatabase();
      const group = await db.createGroup({
        createdBy: String(auth.tokenRecord.userId),
        description: typeof body.description === 'string' ? body.description : undefined,
        name: body.name.trim(),
        servicePermissions: clampRequestedPermissions(auth, body.servicePermissions),
        tenantId: auth.tenantId,
        tenantRole: roleParsed.role,
      });
      return reply.code(201).send({ group: serializeGroup(group) });
    } catch (error) {
      logger.error('Client create group error', { error });
      return sendApiTokenError(reply, error) ?? reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  async function loadGroup(auth: ApiTokenContext, id: string) {
    const db = await getDatabase();
    const group = await db.findGroupById(id);
    if (!group || String(group.tenantId) !== String(auth.tenantId)) return { db, group: null as null };
    return { db, group };
  }

  app.get('/client/v1/members/groups/:id', GATE, withClientApiRequestContext(async (request, reply, auth) => {
    try {
      if (!isTenantAdmin(auth)) return reply.code(403).send({ error: 'Forbidden' });
      const { id } = request.params as { id: string };
      const { db, group } = await loadGroup(auth, id);
      if (!group) return reply.code(404).send({ error: 'Group not found' });
      const [members, projects] = await Promise.all([db.listGroupMembers(id), db.listGroupProjectsByGroup(id)]);
      return reply.code(200).send({ group: serializeGroup(group, { members: members.length, projects: projects.length }), members, projects });
    } catch (error) {
      logger.error('Client get group error', { error });
      return sendApiTokenError(reply, error) ?? reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  app.patch('/client/v1/members/groups/:id', GATE, withClientApiRequestContext(async (request, reply, auth) => {
    try {
      if (!isTenantAdmin(auth)) return reply.code(403).send({ error: 'Forbidden' });
      const { id } = request.params as { id: string };
      const { db, group } = await loadGroup(auth, id);
      if (!group) return reply.code(404).send({ error: 'Group not found' });
      const body = readJsonBody<Record<string, unknown>>(request);
      const patch: Parameters<typeof db.updateGroup>[1] = { updatedBy: String(auth.tokenRecord.userId) };
      if (typeof body.name === 'string') {
        if (isGroupDirectoryManaged(group)) return reply.code(409).send({ error: 'Directory groups cannot be renamed here' });
        patch.name = body.name.trim();
      }
      if (typeof body.description === 'string') patch.description = body.description;
      if (body.tenantRole !== undefined) {
        const roleParsed = parseTenantRole(body.tenantRole);
        if (!roleParsed.ok) return reply.code(400).send({ error: 'Invalid tenantRole' });
        if (roleParsed.role === 'admin' && !canGrantAdminRole(auth)) {
          return reply.code(403).send({ error: 'A scoped API token cannot grant the admin role' });
        }
        // Clearing the role (null or '') is writing null: the SQLite provider leaves an undefined field alone, and the
        // group would keep its role (as the console route, groups.ts).
        patch.tenantRole = (roleParsed.role ?? null) as unknown as UserRole | undefined;
      }
      if (body.servicePermissions !== undefined) patch.servicePermissions = clampRequestedPermissions(auth, body.servicePermissions);
      const updated = await db.updateGroup(id, patch);
      if (!updated) return reply.code(500).send({ error: 'Failed to update group' });
      return reply.code(200).send({ group: serializeGroup(updated) });
    } catch (error) {
      logger.error('Client update group error', { error });
      return sendApiTokenError(reply, error) ?? reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  app.delete('/client/v1/members/groups/:id', GATE, withClientApiRequestContext(async (request, reply, auth) => {
    try {
      if (!isTenantAdmin(auth)) return reply.code(403).send({ error: 'Forbidden' });
      const { id } = request.params as { id: string };
      const { db, group } = await loadGroup(auth, id);
      if (!group) return reply.code(404).send({ error: 'Group not found' });
      if (isGroupDirectoryManaged(group)) return reply.code(409).send({ error: 'Directory groups cannot be deleted here' });
      await db.deleteGroupMembersByGroup(id);
      await db.deleteGroupProjectsByGroup(id);
      await db.deleteGroup(id);
      return reply.code(200).send({ success: true });
    } catch (error) {
      logger.error('Client delete group error', { error });
      return sendApiTokenError(reply, error) ?? reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  app.post('/client/v1/members/groups/:id/members', GATE, withClientApiRequestContext(async (request, reply, auth) => {
    try {
      if (!isTenantAdmin(auth)) return reply.code(403).send({ error: 'Forbidden' });
      const { id } = request.params as { id: string };
      const { db, group } = await loadGroup(auth, id);
      if (!group) return reply.code(404).send({ error: 'Group not found' });
      if (isGroupDirectoryManaged(group)) return reply.code(409).send({ error: 'Directory group membership is managed by sync' });
      if (group.tenantRole === 'admin' && !canGrantAdminRole(auth)) {
        return reply.code(403).send({ error: 'A scoped API token cannot add people to an admin group' });
      }
      if (!canGrantAdminRole(auth)) {
        const grants = await db.listGroupProjectsByGroup(id);
        const exceeds = exceedsCallerPermissions(auth, group.servicePermissions)
          || grants.some((grant) => exceedsCallerPermissions(auth, grant.servicePermissions) || grant.role === 'project_admin');
        if (exceeds) {
          return reply.code(403).send({ error: 'The group holds permissions above this credential' });
        }
      }
      const body = readJsonBody<Record<string, unknown>>(request);
      if (typeof body.userId !== 'string') return reply.code(400).send({ error: 'userId is required' });
      const role: 'admin' | 'member' = body.role === 'admin' ? 'admin' : 'member';
      const target = await db.findUserById(body.userId);
      if (!target || String(target.tenantId) !== String(auth.tenantId)) return reply.code(404).send({ error: 'User not found' });
      await db.addGroupMember({ groupId: id, userId: body.userId, tenantId: auth.tenantId, role, source: 'local', addedBy: String(auth.tokenRecord.userId) });
      return reply.code(200).send({ success: true });
    } catch (error) {
      logger.error('Client add group member error', { error });
      return sendApiTokenError(reply, error) ?? reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  app.delete('/client/v1/members/groups/:id/members/:userId', GATE, withClientApiRequestContext(async (request, reply, auth) => {
    try {
      if (!isTenantAdmin(auth)) return reply.code(403).send({ error: 'Forbidden' });
      const { id, userId } = request.params as { id: string; userId: string };
      const { group } = await loadGroup(auth, id);
      if (!group) return reply.code(404).send({ error: 'Group not found' });
      if (isGroupDirectoryManaged(group)) return reply.code(409).send({ error: 'Directory group membership is managed by sync' });
      const db = await getDatabase();
      const removed = await db.removeGroupMember(id, userId);
      if (!removed) return reply.code(404).send({ error: 'Membership not found' });
      return reply.code(200).send({ success: true });
    } catch (error) {
      logger.error('Client remove group member error', { error });
      return sendApiTokenError(reply, error) ?? reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  app.post('/client/v1/members/groups/:id/projects', GATE, withClientApiRequestContext(async (request, reply, auth) => {
    try {
      if (!isTenantAdmin(auth)) return reply.code(403).send({ error: 'Forbidden' });
      const { id } = request.params as { id: string };
      const { db, group } = await loadGroup(auth, id);
      if (!group) return reply.code(404).send({ error: 'Group not found' });
      const body = readJsonBody<Record<string, unknown>>(request);
      if (typeof body.projectId !== 'string') return reply.code(400).send({ error: 'projectId is required' });
      const roleParsed = parseTenantRole(body.role);
      const assignment = await db.upsertGroupProject({
        groupId: id,
        projectId: body.projectId,
        role: body.role === 'project_admin' ? 'project_admin' : 'member',
        servicePermissions: clampRequestedPermissions(auth, body.servicePermissions),
        tenantId: auth.tenantId,
      });
      void roleParsed;
      return reply.code(200).send({ assignment });
    } catch (error) {
      logger.error('Client assign group project error', { error });
      return sendApiTokenError(reply, error) ?? reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  app.delete('/client/v1/members/groups/:id/projects/:projectId', GATE, withClientApiRequestContext(async (request, reply, auth) => {
    try {
      if (!isTenantAdmin(auth)) return reply.code(403).send({ error: 'Forbidden' });
      const { id, projectId } = request.params as { id: string; projectId: string };
      const { db, group } = await loadGroup(auth, id);
      if (!group) return reply.code(404).send({ error: 'Group not found' });
      const removed = await db.removeGroupProject(id, projectId);
      if (!removed) return reply.code(404).send({ error: 'Assignment not found' });
      return reply.code(200).send({ success: true });
    } catch (error) {
      logger.error('Client remove group project error', { error });
      return sendApiTokenError(reply, error) ?? reply.code(500).send({ error: 'Internal server error' });
    }
  }));
};
