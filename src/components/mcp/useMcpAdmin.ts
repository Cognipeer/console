'use client';

/**
 * Does the signed-in person hold admin-level MCP permission in the active project? A few actions on the MCP screens
 * need it (a public URL, a stdio package run as a process of this host, the browser provider, switching the tool
 * change policy to "notify", approving a flagged definition). The screens use the answer to hide or disable what the
 * server would refuse and to say why; it is a courtesy, never the enforcement: every request is checked again by the
 * server, which answers 403 `mcp_admin_required` with the field that was refused.
 *
 * The answer is the engine's own (`effectivePermissions` of the session: groups, policies and project limits
 * included). Until it arrives, the role stands in (owners and admins hold admin level); when the session cannot give
 * it, the role and the person's own service permissions decide.
 */

import { useEffect, useState } from 'react';
import { useDashboardUser } from '@/components/layout/DashboardUserContext';
import { iamLookupApi } from '@/components/iam/api';
import { ApiError } from '@/lib/api/client';
import { getEffectiveServicePermission, type ServicePermissionLevel, type UserServicePermissions } from '@/lib/security/rbac';

/** The level of one service a session says (engine answer first, else the role and the person's own overrides). */
export function serviceAdminFromSession(
  session: {
    role: string;
    servicePermissions: Record<string, string>;
    effectivePermissions: Record<string, string> | null;
  },
  service: string,
): boolean {
  if (session.effectivePermissions) return session.effectivePermissions[service] === 'admin';
  return getEffectiveServicePermission(
    { role: session.role, servicePermissions: session.servicePermissions as UserServicePermissions },
    service as Parameters<typeof getEffectiveServicePermission>[1],
  ) === 'admin';
}

const LEVELS: readonly ServicePermissionLevel[] = ['none', 'read', 'write', 'admin'];

/** The level of one service a session says (`none` when the engine answered and does not list the service). */
export function serviceLevelFromSession(
  session: Parameters<typeof serviceAdminFromSession>[0],
  service: string,
): ServicePermissionLevel {
  if (session.effectivePermissions) {
    const level = session.effectivePermissions[service] as ServicePermissionLevel | undefined;
    return level && LEVELS.includes(level) ? level : 'none';
  }
  return getEffectiveServicePermission(
    { role: session.role, servicePermissions: session.servicePermissions as UserServicePermissions },
    service as Parameters<typeof getEffectiveServicePermission>[1],
  );
}

/** Does the level allow writing (`write` or `admin`)? */
export function levelAllowsWrite(level: ServicePermissionLevel): boolean {
  return level === 'write' || level === 'admin';
}

/** The MCP level a session says. */
export function mcpAdminFromSession(session: Parameters<typeof serviceAdminFromSession>[0]): boolean {
  return serviceAdminFromSession(session, 'mcp');
}

/**
 * Does the signed-in person hold admin level of `service` in the active project? The Tools screens use the same
 * question for approving a flagged action definition (`tools`).
 */
export function useViewerIsServiceAdmin(service: string): boolean {
  return useViewerServiceLevel(service) === 'admin';
}

/**
 * The level the signed-in person holds on `service` in the active project, `null` until the session says (owners and
 * admins read as `admin` meanwhile). A screen that explains a missing option uses it to say so only to a person who
 * lacks the level, never before it knows; it never decides anything (the server does).
 */
export function useViewerServiceLevel(service: string): ServicePermissionLevel | null {
  const shellUser = useDashboardUser();
  const roleGuess = shellUser?.role === 'owner' || shellUser?.role === 'admin';
  const [level, setLevel] = useState<ServicePermissionLevel | null>(roleGuess ? 'admin' : null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const session = await iamLookupApi.getSession();
        if (!cancelled) setLevel(serviceLevelFromSession(session, service));
      } catch {
        // No session answer: keep what the role says (or nothing): the server still decides on every write.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [service]);

  return level;
}

export function useViewerIsMcpAdmin(): boolean {
  return useViewerIsServiceAdmin('mcp');
}

/** The body of a 403 the MCP routes send when a change needs MCP admin permission. */
export interface McpAdminRefusal {
  /** The part of the request that was refused (`toolChangePolicy`, `toolReview`, `internalConfig`, `exposure.headerAuth` ...). */
  field?: string;
}

/**
 * Is this answer the "needs MCP admin permission" refusal? `status` 403 and a `code` or `type` of
 * `mcp_admin_required`; the field the server names comes back so the screen can say which hint applies.
 */
export function readMcpAdminRefusal(status: number, body: unknown): McpAdminRefusal | null {
  if (status !== 403 || typeof body !== 'object' || body === null) return null;
  const record = body as Record<string, unknown>;
  if (record.code !== 'mcp_admin_required' && record.type !== 'mcp_admin_required') return null;
  return typeof record.field === 'string' ? { field: record.field } : {};
}

/** The same check for what a client call throws: an `ApiError` carrying the refused answer. */
export function readMcpAdminRefusalFromError(err: unknown): McpAdminRefusal | null {
  return err instanceof ApiError ? readMcpAdminRefusal(err.status, err.payload) : null;
}

/**
 * The key (in `mcpSecurity.adminRequired`) of the hint for a refused field; `null` for a field the screens have no
 * text of their own for (the server's own sentence is shown then).
 */
export function adminRequiredHintKey(field: string | undefined): string | null {
  switch (field) {
    case 'toolChangePolicy':
      return 'toolChangePolicy';
    case 'toolReview':
      return 'toolReview';
    case 'toolAnnotations':
      return 'lowerCaution';
    case 'internalConfig':
      return 'browser';
    case 'exposure':
    case 'endpointSlug':
      return 'publicExposure';
    default:
      return null;
  }
}
