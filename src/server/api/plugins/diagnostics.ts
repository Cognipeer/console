/**
 * System diagnostics (Settings → Diagnostics).
 *
 *   GET /api/diagnostics/report   the installation report (self-hosted deployments only)
 *   GET /api/diagnostics/bundle   the same report as a file to send to support (self-hosted only; audited)
 *   GET /api/diagnostics/modules  the signed-in workspace's module matrix (every deployment)
 *   POST /api/diagnostics/checks  "Test now": live checks of the workspace's own integrations (every deployment) or of
 *                                 the installation (self-hosted only); rate-limited and audited
 *
 * Gated by the `diagnostics` permission service (owner/admin by default, a read grant opens the reads to others;
 * running live checks needs admin). On a hosted deployment the installation belongs to the operator, not to a
 * workspace: the report, the bundle and the installation checks answer 404 there, and a workspace sees its own module
 * matrix and checks its own integrations only. The operator reads the installation with the doctor CLI
 * (`npm run doctor`), which builds the same report.
 *
 * The reads call nothing outside the installation; only an explicit live-check run does (see liveChecks.ts).
 */

import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { getConfig } from '@/lib/core/config';
import { createLogger } from '@/lib/core/logger';
import { buildDiagnosticsReport, bundleFileName, serializeBundle } from '@/lib/diagnostics/report';
import { buildModuleMatrix } from '@/lib/diagnostics/moduleMatrix';
import {
  claimLiveCheckRun,
  runInstallationChecks,
  runWorkspaceChecks,
  summarizeRun,
  type LiveCheckScope,
} from '@/lib/diagnostics/liveChecks';
import { authz } from '@/lib/iam/routeAuthz';
import { recordAuditLog } from '@/lib/services/audit';
import { isApplicationReady } from '@/server/bootstrap';
import { readJsonObjectBody, requireSessionContext, withApiRequestContext } from '../fastify-utils';

const logger = createLogger('api:diagnostics');

const GATE = { config: authz.service('diagnostics') } as const;
/** Live checks call out and touch the workspace's integrations: admin, not a read grant. */
const RUN_GATE = { config: authz.service('diagnostics', 'admin') } as const;

function noStore(reply: FastifyReply): FastifyReply {
  return reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff');
}

function sessionOr401(request: FastifyRequest, reply: FastifyReply) {
  try {
    return requireSessionContext(request);
  } catch {
    void reply.code(401).send({ error: 'Unauthorized' });
    return null;
  }
}

/** The installation report is the operator's on a hosted deployment: not found for a workspace there. */
function installationHidden(reply: FastifyReply): boolean {
  if (getConfig().deployment.isOnPrem) return false;
  void reply.code(404).send({ error: 'Not found' });
  return true;
}

export const diagnosticsApiPlugin: FastifyPluginAsync = async (app) => {
  app.get('/diagnostics/report', GATE, withApiRequestContext(async (request, reply) => {
    const session = sessionOr401(request, reply);
    if (!session || installationHidden(reply)) return reply;
    try {
      const report = await buildDiagnosticsReport({
        origin: 'console',
        tenantId: session.tenantId,
        includeSystem: true,
        applicationReady: isApplicationReady(),
      });
      return noStore(reply).code(200).send(report);
    } catch (error) {
      logger.error('Diagnostics report failed', { error: error instanceof Error ? error.message : String(error) });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  app.get('/diagnostics/bundle', GATE, withApiRequestContext(async (request, reply) => {
    const session = sessionOr401(request, reply);
    if (!session || installationHidden(reply)) return reply;
    try {
      const report = await buildDiagnosticsReport({
        origin: 'console',
        tenantId: session.tenantId,
        includeSystem: true,
        applicationReady: isApplicationReady(),
      });
      const fileName = bundleFileName(report);
      // Who took the installation's details out, and when: the bundle leaves the installation.
      await recordAuditLog(
        { tenantDbName: session.tenantDbName, tenantId: session.tenantId },
        {
          service: 'diagnostics',
          action: 'read',
          event: 'diagnostics.bundle.download',
          actorType: 'user',
          actorUserId: session.userId,
          actorEmail: session.userEmail,
          outcome: 'success',
          resourceType: 'diagnostics-bundle',
          resourceId: fileName,
          requestId: request.apiRequestId,
          metadata: { schema: report.schema, problems: report.problems.length },
        },
      ).catch((error) => logger.warn('Diagnostics bundle audit row could not be written', {
        error: error instanceof Error ? error.message : String(error),
      }));
      return noStore(reply)
        .code(200)
        .header('Content-Type', 'application/json; charset=utf-8')
        .header('Content-Disposition', `attachment; filename="${fileName}"`)
        .send(serializeBundle(report));
    } catch (error) {
      logger.error('Diagnostics bundle failed', { error: error instanceof Error ? error.message : String(error) });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  app.get('/diagnostics/modules', GATE, withApiRequestContext(async (request, reply) => {
    const session = sessionOr401(request, reply);
    if (!session) return reply;
    try {
      const matrix = await buildModuleMatrix(session.tenantId);
      return noStore(reply).code(200).send({
        deployment: { mode: getConfig().deployment.mode },
        ...matrix,
      });
    } catch (error) {
      logger.error('Diagnostics module matrix failed', { error: error instanceof Error ? error.message : String(error) });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  app.post('/diagnostics/checks', RUN_GATE, withApiRequestContext(async (request, reply) => {
    const session = sessionOr401(request, reply);
    if (!session) return reply;
    // The API's JSON parser leaves the body a string (registerBodyParsers), so it is read like every other route's.
    let scope: unknown;
    try {
      scope = readJsonObjectBody<{ scope?: unknown }>(request).scope;
    } catch {
      // No body, malformed JSON or not an object: there is no scope either.
    }
    if (scope !== 'workspace' && scope !== 'installation') {
      return reply.code(400).send({ error: 'scope must be "workspace" or "installation"' });
    }
    if (scope === 'installation' && installationHidden(reply)) return reply;
    const waitSeconds = claimLiveCheckRun(session.tenantId, scope);
    if (waitSeconds > 0) {
      return reply.code(429).header('Retry-After', String(waitSeconds))
        .send({ error: 'Live checks ran a moment ago', retryAfterSeconds: waitSeconds });
    }
    try {
      const startedAt = Date.now();
      const results = scope === 'workspace'
        ? await runWorkspaceChecks({ tenantDbName: session.tenantDbName, tenantId: session.tenantId, userId: session.userId })
        : await runInstallationChecks();
      const run = summarizeRun(scope as LiveCheckScope, startedAt, results);
      // Who called out from the installation, and what came of it (counts only: the messages stay on the page).
      await recordAuditLog(
        { tenantDbName: session.tenantDbName, tenantId: session.tenantId },
        {
          service: 'diagnostics',
          action: 'admin',
          event: 'diagnostics.checks.run',
          actorType: 'user',
          actorUserId: session.userId,
          actorEmail: session.userEmail,
          outcome: 'success',
          resourceType: 'diagnostics-checks',
          resourceId: scope,
          requestId: request.apiRequestId,
          metadata: { scope, ...run.counts, durationMs: run.durationMs },
        },
      ).catch((error) => logger.warn('Diagnostics checks audit row could not be written', {
        error: error instanceof Error ? error.message : String(error),
      }));
      return noStore(reply).code(200).send(run);
    } catch (error) {
      logger.error('Diagnostics live checks failed', { error: error instanceof Error ? error.message : String(error) });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  }));
};
