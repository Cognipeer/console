/**
 * Audit rows of OAuth apps and connections (Settings → Audit log, service `oauth-apps`). What changed and who did it;
 * never a secret, a token or a code.
 */
import { createLogger } from '@/lib/core/logger';
import type { DatabaseProvider } from '@/lib/database';

const logger = createLogger('oauth-apps:audit');

export interface OAuthActor {
  tenantId: string;
  tenantDbName: string;
  userId: string;
  email?: string;
  role?: string;
  ipAddress?: string;
  userAgent?: string;
  requestId?: string;
}

export type OAuthAuditEvent =
  | 'oauth-app.create'
  | 'oauth-app.update'
  | 'oauth-app.secret.rotate'
  | 'oauth-app.delete'
  | 'oauth-connection.connect'
  | 'oauth-connection.disconnect'
  | 'oauth-connection.connect-undone'
  | 'oauth-connection.renew-failed';

/** Writes one row in the tenant database the caller is scoped to. Never throws: the change itself already happened. */
export async function auditOAuth(
  db: DatabaseProvider,
  actor: OAuthActor | { tenantId: string; system: true },
  event: OAuthAuditEvent,
  resource: { type: 'oauth-app' | 'oauth-connection'; id: string },
  metadata: Record<string, unknown> = {},
): Promise<void> {
  const person = 'system' in actor ? null : actor;
  try {
    await db.createAuditLog({
      tenantId: actor.tenantId,
      actorType: person ? 'user' : 'system',
      ...(person ? { actorUserId: person.userId } : {}),
      ...(person?.email ? { actorEmail: person.email } : {}),
      ...(person?.role ? { actorRole: person.role } : {}),
      ...(person?.requestId ? { requestId: person.requestId } : {}),
      ...(person?.ipAddress ? { ipAddress: person.ipAddress } : {}),
      ...(person?.userAgent ? { userAgent: person.userAgent } : {}),
      service: 'oauth-apps',
      // Changing an app is administration; a connection is made or removed by whoever owns it.
      action: event.startsWith('oauth-app.') ? 'admin' : 'write',
      event,
      outcome: 'success',
      resourceType: resource.type,
      resourceId: resource.id,
      metadata,
    });
  } catch (error) {
    logger.error('Could not write the OAuth audit row', { event, error: error instanceof Error ? error.message : String(error) });
  }
}
