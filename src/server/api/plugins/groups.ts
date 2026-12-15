/**
 * Groups API — tenant user groups that grant access at two levels:
 *   - tenant-wide: a `tenantRole` + `servicePermissions` applied to every member
 *   - per-project: IGroupProject assignments (role + service overrides)
 *
 * Effective permissions are the union of a user's direct grants and the grants
 * of every group they belong to (highest level wins — see lib/security/rbac).
 *
 * Owner/admin only. Directory-sourced groups (`source: 'ldap'` or `'oidc'`) have their
 * membership reconciled by the external-auth sync and reject manual membership
 * edits / deletion here; their grants remain editable.
 */
import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { createLogger } from '@/lib/core/logger';
import { runWithTenantScope } from '@/lib/database';
import type { IGroup, IUser } from '@/lib/database';
import { isGroupDirectoryManaged } from '@/lib/iam/identity';
import {
  normalizeServicePermissions,
  type UserRole,
} from '@/lib/security/rbac';
import { canAdministerPeople, checkGroupMembership, targetOf } from '@/lib/services/users/peoplePolicy';
import { findUserByIdSafe } from '@/lib/services/users/peopleService';
import {
  readJsonBody,
  requireSessionContext,
  withApiRequestContext,
} from '../fastify-utils';
import { authz } from '@/lib/iam/routeAuthz';

/** Every route here is gated by the "members" service (the same one its path prefix maps to). */
const GATE = { config: authz.service('members') } as const;

const logger = createLogger('api:groups');

/** Roles a group may grant tenant-wide. `owner` is intentionally excluded —
 *  ownership is unique to the tenant owner and never group-derived. */
const GRANTABLE_TENANT_ROLES: UserRole[] = ['admin', 'project_admin', 'user'];

/** Users per read when a group's members are named (the whole table is never loaded for it). */
const MEMBER_LOOKUP_CHUNK = 200;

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
  if (value === undefined || value === null || value === '') {
    return { ok: true, role: undefined };
  }
  if (typeof value === 'string' && (GRANTABLE_TENANT_ROLES as string[]).includes(value)) {
    return { ok: true, role: value as UserRole };
  }
  return { ok: false };
}

export const groupsApiPlugin: FastifyPluginAsync = async (app) => {
  // ── List ──────────────────────────────────────────────────────────────────
  app.get('/groups', GATE, withApiRequestContext(async (request, reply) => {
    try {
      const session = requireSessionContext(request);
      if (!canAdministerPeople(session.userRole)) {
        return reply.code(403).send({ error: 'Forbidden' });
      }

      return await runWithTenantScope(session.tenantDbName, async (db) => {
        const groups = await db.listGroups(session.tenantId);
        const enriched = await Promise.all(
          groups.map(async (group) => {
            const [members, projects] = await Promise.all([
              db.listGroupMembers(String(group._id)),
              db.listGroupProjectsByGroup(String(group._id)),
            ]);
            return serializeGroup(group, { members: members.length, projects: projects.length });
          }),
        );

        return reply.code(200).send({ groups: enriched });
      });
    } catch (error) {
      return handleError(error, reply, 'List groups');
    }
  }));

  // ── Create ──────────────────────────────────────────────────────────────────
  app.post('/groups', GATE, withApiRequestContext(async (request, reply) => {
    try {
      const session = requireSessionContext(request);
      if (!canAdministerPeople(session.userRole)) {
        return reply.code(403).send({ error: 'Only owners and admins can create groups' });
      }

      const body = readJsonBody<{
        name?: string;
        description?: string;
        tenantRole?: unknown;
        servicePermissions?: unknown;
      }>(request);

      const name = String(body.name ?? '').trim();
      if (!name) {
        return reply.code(400).send({ error: 'Group name is required', code: 'invalid_body' });
      }

      const tenantRole = parseTenantRole(body.tenantRole);
      if (!tenantRole.ok) {
        return reply.code(400).send({ error: 'Invalid tenantRole. Must be admin, project_admin, user, or empty', code: 'invalid_role' });
      }

      return await runWithTenantScope(session.tenantDbName, async (db) => {
        const group = await db.createGroup({
          tenantId: session.tenantId,
          name,
          description: body.description ? String(body.description) : undefined,
          tenantRole: tenantRole.role,
          servicePermissions: normalizeServicePermissions(body.servicePermissions),
          source: 'local',
          createdBy: session.userId,
        });

        return reply.code(201).send({ group: serializeGroup(group) });
      });
    } catch (error) {
      return handleError(error, reply, 'Create group');
    }
  }));

  // ── Detail (group + members + project assignments) ──────────────────────────
  app.get('/groups/:id', GATE, withApiRequestContext(async (request, reply) => {
    try {
      const session = requireSessionContext(request);
      if (!canAdministerPeople(session.userRole)) {
        return reply.code(403).send({ error: 'Forbidden' });
      }
      const { id } = request.params as { id: string };

      return await runWithTenantScope(session.tenantDbName, async (db) => {
        const group = await db.findGroupById(id);
        if (!group || String(group.tenantId) !== String(session.tenantId)) {
          return reply.code(404).send({ error: 'Group not found', code: 'group_not_found' });
        }

        const [memberRows, projectRows] = await Promise.all([
          db.listGroupMembers(id),
          db.listGroupProjectsByGroup(id),
        ]);
        // Only the people in this group are read - not the whole table - a chunk of ids at a time.
        const memberIds = [...new Set(memberRows.map((m) => String(m.userId)))];
        const userById = new Map<string, IUser>();
        for (let i = 0; i < memberIds.length; i += MEMBER_LOOKUP_CHUNK) {
          const page = await db.iamListUsers({
            tenantId: session.tenantId,
            ids: memberIds.slice(i, i + MEMBER_LOOKUP_CHUNK),
            limit: MEMBER_LOOKUP_CHUNK,
          });
          for (const user of page.items) userById.set(String(user._id), user);
        }

        const members = memberRows.map((m) => {
          const user = userById.get(String(m.userId));
          return {
            userId: String(m.userId),
            name: user?.name ?? null,
            email: user?.email ?? null,
            role: m.role,
            source: m.source ?? 'local',
          };
        });

        const projects = projectRows.map((p) => ({
          projectId: String(p.projectId),
          role: p.role,
          servicePermissions: normalizeServicePermissions(p.servicePermissions),
        }));

        return reply.code(200).send({ group: serializeGroup(group), members, projects });
      });
    } catch (error) {
      return handleError(error, reply, 'Get group');
    }
  }));

  // ── Update grants/metadata ──────────────────────────────────────────────────
  app.patch('/groups/:id', GATE, withApiRequestContext(async (request, reply) => {
    try {
      const session = requireSessionContext(request);
      if (!canAdministerPeople(session.userRole)) {
        return reply.code(403).send({ error: 'Only owners and admins can edit groups' });
      }
      const { id } = request.params as { id: string };
      const body = readJsonBody<{
        name?: string;
        description?: string;
        tenantRole?: unknown;
        servicePermissions?: unknown;
      }>(request);

      return await runWithTenantScope(session.tenantDbName, async (db) => {
        const group = await db.findGroupById(id);
        if (!group || String(group.tenantId) !== String(session.tenantId)) {
          return reply.code(404).send({ error: 'Group not found', code: 'group_not_found' });
        }

        const patch: Parameters<typeof db.updateGroup>[1] = { updatedBy: session.userId };

        // Name is directory-managed for LDAP groups; grants stay editable.
        if (body.name !== undefined) {
          if (isGroupDirectoryManaged(group)) {
            return reply.code(409).send({ error: 'Cannot rename a directory-synced group', code: 'group_directory_managed' });
          }
          const name = String(body.name).trim();
          if (!name) return reply.code(400).send({ error: 'Group name cannot be empty' });
          patch.name = name;
        }
        // An empty description clears it: null clears it on every provider; an undefined field is left as it was.
        if (body.description !== undefined) patch.description = (body.description ? String(body.description) : null) as unknown as string | undefined;
        if (body.tenantRole !== undefined) {
          const tenantRole = parseTenantRole(body.tenantRole);
          if (!tenantRole.ok) {
            return reply.code(400).send({ error: 'Invalid tenantRole. Must be admin, project_admin, user, or empty', code: 'invalid_role' });
          }
          // Clearing the role is writing null: the SQLite provider leaves an undefined field alone.
          patch.tenantRole = (tenantRole.role ?? null) as unknown as UserRole | undefined;
        }
        if (body.servicePermissions !== undefined) {
          patch.servicePermissions = normalizeServicePermissions(body.servicePermissions);
        }

        const updated = await db.updateGroup(id, patch);
        if (!updated) return reply.code(500).send({ error: 'Failed to update group' });

        return reply.code(200).send({ group: serializeGroup(updated) });
      });
    } catch (error) {
      return handleError(error, reply, 'Update group');
    }
  }));

  // ── Delete ──────────────────────────────────────────────────────────────────
  app.delete('/groups/:id', GATE, withApiRequestContext(async (request, reply) => {
    try {
      const session = requireSessionContext(request);
      if (!canAdministerPeople(session.userRole)) {
        return reply.code(403).send({ error: 'Only owners and admins can delete groups' });
      }
      const { id } = request.params as { id: string };

      return await runWithTenantScope(session.tenantDbName, async (db) => {
        const group = await db.findGroupById(id);
        if (!group || String(group.tenantId) !== String(session.tenantId)) {
          return reply.code(404).send({ error: 'Group not found', code: 'group_not_found' });
        }
        if (isGroupDirectoryManaged(group)) {
          return reply.code(409).send({ error: 'Directory-synced groups are managed by the directory and cannot be deleted here', code: 'group_directory_managed' });
        }

        await db.deleteGroupMembersByGroup(id);
        await db.deleteGroupProjectsByGroup(id);
        await db.deleteGroup(id);

        return reply.code(200).send({ message: 'Group deleted successfully' });
      });
    } catch (error) {
      return handleError(error, reply, 'Delete group');
    }
  }));

  // ── Membership ──────────────────────────────────────────────────────────────
  app.post('/groups/:id/members', GATE, withApiRequestContext(async (request, reply) => {
    try {
      const session = requireSessionContext(request);
      if (!canAdministerPeople(session.userRole)) {
        return reply.code(403).send({ error: 'Only owners and admins can manage group members' });
      }
      const { id } = request.params as { id: string };
      const body = readJsonBody<{ userId?: string; role?: string }>(request);

      const userId = String(body.userId ?? '').trim();
      if (!userId) return reply.code(400).send({ error: 'userId is required' });
      const role: 'admin' | 'member' = body.role === 'admin' ? 'admin' : 'member';

      return await runWithTenantScope(session.tenantDbName, async (db) => {
        const group = await db.findGroupById(id);
        if (!group || String(group.tenantId) !== String(session.tenantId)) {
          return reply.code(404).send({ error: 'Group not found', code: 'group_not_found' });
        }
        if (isGroupDirectoryManaged(group)) {
          return reply.code(409).send({ error: 'Membership of directory-synced groups is managed by the directory', code: 'group_directory_managed' });
        }

        const target = await findUserByIdSafe(db, userId, session.tenantId);
        if (!target) {
          return reply.code(404).send({ error: 'User not found', code: 'user_not_found' });
        }
        // The same rules the bulk endpoint applies: nobody adds the owner but the owner, and a group that
        // grants access is filled by owners and admins only.
        const verdict = checkGroupMembership({ id: session.userId, role: session.userRole }, targetOf(target), group);
        if (!verdict.ok) {
          return reply.code(verdict.status).send({ error: verdict.message, code: verdict.code });
        }

        await db.addGroupMember({
          tenantId: session.tenantId,
          groupId: id,
          userId,
          role,
          source: 'local',
          addedBy: session.userId,
        });

        return reply.code(201).send({ message: 'Member added', member: { userId, role, source: 'local' } });
      });
    } catch (error) {
      return handleError(error, reply, 'Add group member');
    }
  }));

  app.delete('/groups/:id/members/:userId', GATE, withApiRequestContext(async (request, reply) => {
    try {
      const session = requireSessionContext(request);
      if (!canAdministerPeople(session.userRole)) {
        return reply.code(403).send({ error: 'Only owners and admins can manage group members' });
      }
      const { id, userId } = request.params as { id: string; userId: string };

      return await runWithTenantScope(session.tenantDbName, async (db) => {
        const group = await db.findGroupById(id);
        if (!group || String(group.tenantId) !== String(session.tenantId)) {
          return reply.code(404).send({ error: 'Group not found', code: 'group_not_found' });
        }
        if (isGroupDirectoryManaged(group)) {
          return reply.code(409).send({ error: 'Membership of directory-synced groups is managed by the directory', code: 'group_directory_managed' });
        }

        const removed = await db.removeGroupMember(id, userId);
        if (!removed) return reply.code(404).send({ error: 'Membership not found' });

        return reply.code(200).send({ message: 'Member removed' });
      });
    } catch (error) {
      return handleError(error, reply, 'Remove group member');
    }
  }));

  // ── Project assignments ─────────────────────────────────────────────────────
  app.post('/groups/:id/projects', GATE, withApiRequestContext(async (request, reply) => {
    try {
      const session = requireSessionContext(request);
      if (!canAdministerPeople(session.userRole)) {
        return reply.code(403).send({ error: 'Only owners and admins can assign group projects' });
      }
      const { id } = request.params as { id: string };
      const body = readJsonBody<{ projectId?: string; role?: string; servicePermissions?: unknown }>(request);

      const projectId = String(body.projectId ?? '').trim();
      if (!projectId) return reply.code(400).send({ error: 'projectId is required' });
      if (body.role !== undefined && body.role !== 'member' && body.role !== 'project_admin') {
        return reply.code(400).send({ error: 'role must be "member" or "project_admin"' });
      }
      const role: 'member' | 'project_admin' = body.role === 'project_admin' ? 'project_admin' : 'member';

      return await runWithTenantScope(session.tenantDbName, async (db) => {
        const group = await db.findGroupById(id);
        if (!group || String(group.tenantId) !== String(session.tenantId)) {
          return reply.code(404).send({ error: 'Group not found', code: 'group_not_found' });
        }

        const project = await db.findProjectById(projectId);
        if (!project || String(project.tenantId) !== String(session.tenantId)) {
          return reply.code(404).send({ error: 'Project not found' });
        }

        const assignment = await db.upsertGroupProject({
          tenantId: session.tenantId,
          groupId: id,
          projectId,
          role,
          servicePermissions: normalizeServicePermissions(body.servicePermissions),
        });

        return reply.code(201).send({
          assignment: {
            projectId: String(assignment.projectId),
            role: assignment.role,
            servicePermissions: normalizeServicePermissions(assignment.servicePermissions),
          },
        });
      });
    } catch (error) {
      return handleError(error, reply, 'Assign group project');
    }
  }));

  app.delete('/groups/:id/projects/:projectId', GATE, withApiRequestContext(async (request, reply) => {
    try {
      const session = requireSessionContext(request);
      if (!canAdministerPeople(session.userRole)) {
        return reply.code(403).send({ error: 'Only owners and admins can assign group projects' });
      }
      const { id, projectId } = request.params as { id: string; projectId: string };

      return await runWithTenantScope(session.tenantDbName, async (db) => {
        const group = await db.findGroupById(id);
        if (!group || String(group.tenantId) !== String(session.tenantId)) {
          return reply.code(404).send({ error: 'Group not found', code: 'group_not_found' });
        }

        const removed = await db.removeGroupProject(id, projectId);
        if (!removed) return reply.code(404).send({ error: 'Assignment not found' });

        return reply.code(200).send({ message: 'Assignment removed' });
      });
    } catch (error) {
      return handleError(error, reply, 'Remove group project');
    }
  }));
};

function handleError(error: unknown, reply: FastifyReply, label: string) {
  if (error instanceof Error && error.message === 'Unauthorized') {
    return reply.code(401).send({ error: 'Unauthorized' });
  }
  logger.error(`${label} error`, { error });
  return reply.code(500).send({ error: 'Internal server error' });
}
