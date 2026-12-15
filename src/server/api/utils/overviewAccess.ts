import type { FastifyRequest } from 'fastify';
import type { getDashboardData } from '@/lib/services/dashboard/dashboardService';
import { authorizeServiceForRequest, resolveSessionRbacContext, type ApiSessionContext } from '../fastify-utils';

/**
 * Blank the overview sections of services the caller cannot read (the policy
 * engine decides, with project narrowing and the token cap). Shared by the
 * dashboard overview (`rbac` is the session's, loaded once and handed to the
 * three checks) and the client API overview (a token request: no `session`).
 */
export async function hideUnreadableOverviewSections(
  request: FastifyRequest,
  session: ApiSessionContext | null,
  data: Awaited<ReturnType<typeof getDashboardData>>,
): Promise<void> {
  const rbac = session ? await resolveSessionRbacContext(session) : undefined;
  const [models, vector, tracing] = await Promise.all(
    (['models', 'vector', 'tracing'] as const).map((service) =>
      authorizeServiceForRequest(request, service, { level: 'read', rbac })),
  );
  if (!models.allowed) data.stats.models = { total: 0, llm: 0, embedding: 0 };
  if (!vector.allowed) data.stats.vectors = { providers: 0, indexes: 0 };
  if (!tracing.allowed) {
    data.stats.tracing = { totalSessions: 0, totalTokens: 0, activeSessions: 0 };
    data.stats.apiCalls = { total: 0, trend: 0 };
    data.recentActivity = [];
    data.recentSessions = [];
    data.daily = [];
  }
}
