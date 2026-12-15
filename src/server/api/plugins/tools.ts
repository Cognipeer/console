import type { ITool, IToolAuthConfig } from '@/lib/database';
import type { FastifyPluginAsync } from 'fastify';
import type { SpecFormatHint } from '@/lib/services/specImport';
import { createLogger } from '@/lib/core/logger';
import { authz } from '@/lib/iam/routeAuthz';
import { canonicalizeRequestPathname } from '@/lib/security/requestPath';
import { isMcpToolInputError } from '@/lib/services/mcp/errors';
import {
  addSecretValues,
  aggregateToolRequestLogs,
  countToolRequestLogs,
  createTool,
  deleteTool,
  executeToolAction,
  getTool,
  isManagedTool,
  listToolRequestLogs,
  listTools,
  logToolRequest,
  toolRequestSecretValues,
  serializeTool,
  syncToolActions,
  updateTool,
} from '@/lib/services/tools';
import type { CreateToolInput } from '@/lib/services/tools';
import { recordToolReviewAudit, reviewToolDefinitions } from '@/lib/services/tools/toolService';
import {
  approvesScanFlaggedDefinition,
  isReviewedTool,
  isToolActionHeldError,
  ToolReviewStaleError,
  toolReviewInputError,
  toolReviewRequestOf,
} from '@/lib/services/tools/toolDefinitionTrust';
import {
  buildRuntimeContextFromRequest,
  describeRuntimeAuth,
  resolveRuntimeHeaders,
  runtimeHeaderPolicyFromMetadata,
} from '@/lib/services/runtimeContext';
import {
  authorizeServiceForRequest,
  getClientIp,
  readJsonBody,
  requireProjectContextForRequest,
  sendProjectContextError,
  withApiRequestContext,
} from '../fastify-utils';
import { dateOf, parseDateQueryRange } from '@/lib/utils/dateQueryParam';
import { queryLimit } from '../utils/pagingQuery';

const logger = createLogger('api:tools');
const MANAGED_TOOL_MESSAGE = 'This tool is managed by a connector. Change it from the connector.';

/**
 * Resolve a tool by id within the caller's project scope.
 *
 * getTool is scoped only by tenant DB, so without this an ordinary member could
 * address any project's tool in the same tenant — read or repoint its upstream
 * config, delete it, or execute its actions with the upstream credentials it
 * stores. Returns null for an out-of-scope id so it is indistinguishable from a
 * missing one. Owners/admins too (the active project decides; they switch to
 * reach another), and tools stored without a projectId stay tenant-wide as
 * findToolByKey already treats them.
 */
async function toolInProjectScope(
  tenantDbName: string,
  toolId: string,
  projectId: string,
): Promise<ITool | null> {
  const tool = await getTool(tenantDbName, toolId);
  if (!tool) return null;
  if (!tool.projectId) return tool;
  return String(tool.projectId) === String(projectId) ? tool : null;
}

/**
 * The scope the request logs of a tool are read in. Tool keys are unique per
 * project, so a log read is always limited to one project: a project-owned tool
 * reads its own project's rows; a tenant-wide tool (stored without a project)
 * reads the rows of the ACTIVE project only. Executions stamp the invoking project,
 * and rows written without a project stay out of project views.
 */
function toolLogScope(tool: ITool, activeProjectId: string): { projectId: string } {
  return { projectId: String(tool.projectId || activeProjectId) };
}

export const toolsApiPlugin: FastifyPluginAsync = async (app) => {
  app.get('/tools', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const query = (request.query ?? {}) as {
        search?: string;
        status?: 'active' | 'disabled';
        type?: 'mcp' | 'openapi' | 'connector';
      };

      const tools = await listTools(session.tenantDbName, {
        projectId,
        search: query.search,
        status: query.status,
        type: query.type,
      });

      return reply.code(200).send({
        tools: tools.map(serializeTool),
      });
    } catch (error) {
      logger.error('List tools error', { error });
      return sendProjectContextError(reply, error)
        ?? reply.code(500).send({ error: 'Failed to list tools' });
    }
  }));

  app.post('/tools', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const body = readJsonBody<Record<string, unknown>>(request);

      if (typeof body.name !== 'string') {
        return reply.code(400).send({ error: 'Tool name is required' });
      }

      if (body.type !== 'openapi' && body.type !== 'mcp') {
        return reply.code(400).send({ error: 'Tool type must be "openapi" or "mcp"' });
      }

      if ((body.upstreamAuth as IToolAuthConfig | undefined)?.type === 'connector') {
        return reply.code(400).send({ error: 'Connector tools are created from the connector' });
      }

      const tool = await createTool(session.tenantDbName, session.tenantId, session.userId, projectId, {
        description: body.description as string | undefined,
        mcpEndpoint: body.mcpEndpoint as string | undefined,
        mcpTransport: body.mcpTransport as 'sse' | 'streamable-http' | undefined,
        name: body.name,
        openApiSpec: body.openApiSpec as string | undefined,
        specFormat: typeof body.specFormat === 'string' ? body.specFormat as SpecFormatHint : undefined,
        type: body.type,
        upstreamAuth: body.upstreamAuth as CreateToolInput['upstreamAuth'],
        upstreamBaseUrl: body.upstreamBaseUrl as string | undefined,
      });

      return reply.code(201).send({ tool: serializeTool(tool) });
    } catch (error) {
      logger.error('Create tool error', { error });
      return sendProjectContextError(reply, error)
        ?? reply.code(400).send({
          error: error instanceof Error ? error.message : 'Failed to create tool',
        });
    }
  }));

  app.get('/tools/:toolId', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const { toolId } = request.params as { toolId: string };
      const query = (request.query ?? {}) as { includeAggregate?: string };
      const tool = await toolInProjectScope(session.tenantDbName, toolId, projectId);

      if (!tool) {
        return reply.code(404).send({ error: 'Tool not found' });
      }

      const payload: Record<string, unknown> = {
        tool: serializeTool(tool),
      };

      if (query.includeAggregate === 'true') {
        payload.aggregate = await aggregateToolRequestLogs(session.tenantDbName, tool.key, {
          groupBy: 'day',
          ...toolLogScope(tool, projectId),
        });
      }

      return reply.code(200).send(payload);
    } catch (error) {
      logger.error('Get tool error', { error });
      return sendProjectContextError(reply, error)
        ?? reply.code(500).send({ error: 'Failed to get tool' });
    }
  }));

  app.put('/tools/:toolId', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const { toolId } = request.params as { toolId: string };
      const body = readJsonBody<Record<string, unknown>>(request);

      const existing = await toolInProjectScope(session.tenantDbName, toolId, projectId);
      if (!existing) {
        return reply.code(404).send({ error: 'Tool not found' });
      }
      if (isManagedTool(existing)) {
        return reply.code(409).send({ error: MANAGED_TOOL_MESSAGE });
      }

      if (body.sync === true) {
        const synced = await syncToolActions(session.tenantDbName, toolId, session.userId);
        if (!synced) {
          return reply.code(404).send({ error: 'Tool not found' });
        }

        return reply.code(200).send({ tool: serializeTool(synced) });
      }

      if (body.trustServerHints !== undefined && typeof body.trustServerHints !== 'boolean') {
        return reply.code(400).send({ error: 'trustServerHints must be true or false' });
      }
      // Trusting the server's own hints lets its tools skip approval: admin. Turning it off is a plain write.
      if (body.trustServerHints === true && !(await authorizeServiceForRequest(request, 'tools', { level: 'admin' })).allowed) {
        return reply.code(403).send({ error: 'Trusting a server\'s own read-only hints requires elevated "tools" permission (admin level). Turning trust off needs write access.' });
      }

      const tool = await updateTool(session.tenantDbName, toolId, session.userId, body);
      if (!tool) {
        return reply.code(404).send({ error: 'Tool not found' });
      }

      return reply.code(200).send({ tool: serializeTool(tool) });
    } catch (error) {
      logger.error('Update tool error', { error });
      return sendProjectContextError(reply, error)
        ?? reply.code(400).send({
          error: error instanceof Error ? error.message : 'Failed to update tool',
        });
    }
  }));

  app.delete('/tools/:toolId', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const { toolId } = request.params as { toolId: string };
      const existing = await toolInProjectScope(session.tenantDbName, toolId, projectId);
      if (!existing) {
        return reply.code(404).send({ error: 'Tool not found' });
      }
      if (isManagedTool(existing)) {
        return reply.code(409).send({ error: MANAGED_TOOL_MESSAGE });
      }
      const deleted = await deleteTool(session.tenantDbName, toolId);

      if (!deleted) {
        return reply.code(404).send({ error: 'Tool not found' });
      }

      return reply.code(200).send({ success: true });
    } catch (error) {
      logger.error('Delete tool error', { error });
      return sendProjectContextError(reply, error)
        ?? reply.code(500).send({ error: 'Failed to delete tool' });
    }
  }));

  /**
   * A reviewer's decision on the definitions an MCP tool's upstream server listed: approve (the action may be used),
   * reject (it is switched off) or switch a rejected action on again. A decision names the definition by its hash and
   * holds only for that definition (409 when it changed since it was shown; nothing is stored). Approving a definition
   * the scan rated high needs the `tools` admin level; every other decision is a plain write.
   */
  app.post('/tools/:toolId/review', { config: authz.service('tools') }, withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const { toolId } = request.params as { toolId: string };
      const body = readJsonBody<Record<string, unknown>>(request);

      const existing = await toolInProjectScope(session.tenantDbName, toolId, projectId);
      if (!existing) {
        return reply.code(404).send({ error: 'Tool not found' });
      }
      if (isManagedTool(existing)) {
        return reply.code(409).send({ error: MANAGED_TOOL_MESSAGE });
      }
      if (!isReviewedTool(existing)) {
        return reply.code(400).send({ error: 'Only the actions of an MCP tool are reviewed' });
      }
      const inputError = toolReviewInputError(body);
      if (inputError) {
        return reply.code(400).send({ error: inputError });
      }
      const decision = toolReviewRequestOf(body);

      if (approvesScanFlaggedDefinition(existing, decision)
        && !(await authorizeServiceForRequest(request, 'tools', { level: 'admin' })).allowed) {
        return reply.code(403).send({
          error: 'Approving a definition that the scan flagged requires elevated "tools" permission (admin level). Rejecting it needs write access.',
          code: 'tools_admin_required',
          field: 'approve',
        });
      }

      const reviewed = await reviewToolDefinitions(session.tenantDbName, toolId, session.userId, decision);
      if (!reviewed) {
        return reply.code(404).send({ error: 'Tool not found' });
      }

      const userAgent = request.headers['user-agent'];
      recordToolReviewAudit({
        tenantId: session.tenantId,
        tenantDbName: session.tenantDbName,
        actorUserId: session.userId,
        actorEmail: session.userEmail,
        actorRole: session.userRole,
        projectId,
        requestId: request.apiRequestId,
        ipAddress: getClientIp(request),
        userAgent: typeof userAgent === 'string' ? userAgent : undefined,
        method: request.method,
        path: canonicalizeRequestPathname(request.raw.url),
        tool: reviewed.tool,
        request: decision,
        outcome: reviewed.outcome,
      });

      return reply.code(200).send({
        tool: serializeTool(reviewed.tool),
        approved: reviewed.outcome.approved,
        rejected: reviewed.outcome.rejected,
        enabled: reviewed.outcome.enabled,
      });
    } catch (error) {
      if (error instanceof ToolReviewStaleError) {
        return reply.code(409).send({ error: error.message, code: error.code });
      }
      logger.error('Review tool definitions error', { error });
      return sendProjectContextError(reply, error)
        ?? reply.code(500).send({ error: 'Failed to review the tool definitions' });
    }
  }));

  app.get('/tools/:toolId/logs', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const { toolId } = request.params as { toolId: string };
      const tool = await toolInProjectScope(session.tenantDbName, toolId, projectId);

      if (!tool) {
        return reply.code(404).send({ error: 'Tool not found' });
      }

      const query = (request.query ?? {}) as {
        actionKey?: string;
        from?: string;
        keyword?: string;
        limit?: string;
        page?: string;
        skip?: string;
        status?: string;
        to?: string;
      };
      const limit = queryLimit(query.limit, 50, 200);
      const page = queryLimit(query.page, 1);
      const skip = Number.parseInt(query.skip ?? 'NaN', 10);
      const resolvedSkip = Number.isNaN(skip) ? (page - 1) * limit : Math.max(skip, 0);
      // A `to` of a calendar day alone (the date picker's last day) runs to the end of that day.
      const range = parseDateQueryRange(query, { toEndOfDay: true });
      if ('error' in range) return reply.code(400).send({ error: range.error });
      const from = dateOf(range.from);
      const to = dateOf(range.to);

      const [logs, total] = await Promise.all([
        listToolRequestLogs(session.tenantDbName, tool.key, {
          actionKey: query.actionKey,
          from,
          keyword: query.keyword?.trim() || undefined,
          limit,
          ...toolLogScope(tool, projectId),
          skip: resolvedSkip,
          status: query.status,
          to,
        }),
        countToolRequestLogs(session.tenantDbName, tool.key, {
          actionKey: query.actionKey,
          from,
          keyword: query.keyword?.trim() || undefined,
          ...toolLogScope(tool, projectId),
          status: query.status,
          to,
        }),
      ]);

      return reply.code(200).send({
        limit,
        logs,
        page,
        total,
        totalPages: Math.max(Math.ceil(total / limit), 1),
      });
    } catch (error) {
      logger.error('List tool logs error', { error });
      return sendProjectContextError(reply, error)
        ?? reply.code(500).send({
          error: error instanceof Error ? error.message : 'Internal error',
        });
    }
  }));

  app.post('/tools/:toolId/actions/:actionKey/execute', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const { actionKey, toolId } = request.params as { actionKey: string; toolId: string };
      const body = readJsonBody<Record<string, unknown>>(request);
      const args = (body.arguments ?? body.args ?? {}) as Record<string, unknown>;
      const tool = await toolInProjectScope(session.tenantDbName, toolId, projectId);

      if (!tool) {
        return reply.code(404).send({ error: 'Tool not found' });
      }

      if (tool.status !== 'active') {
        return reply.code(400).send({ error: 'Tool is disabled' });
      }

      const action = tool.actions.find((item) => item.key === actionKey);
      const actionName = action?.name ?? actionKey;

      // Test-tab JSON editor: caller-supplied runtime context, filtered by
      // the tool's opt-in policy exactly like the external surfaces.
      const runtimeContext = buildRuntimeContextFromRequest(body.runtime_context, request.headers, {
        userId: session.userId,
        source: 'playground',
      });
      const runtimeHeaders = resolveRuntimeHeaders(
        runtimeContext,
        'tool',
        tool.key,
        runtimeHeaderPolicyFromMetadata(tool.metadata),
      );
      const runtimeAuth = describeRuntimeAuth(runtimeContext, runtimeHeaders);
      const secretValues = toolRequestSecretValues(tool, runtimeHeaders);

      try {
        const { latencyMs, result, isError } = await executeToolAction(tool, actionKey, args, runtimeHeaders, {
          onSecrets: (values) => addSecretValues(secretValues, values),
          // A tool whose account is each person's own (a personal connector) is tried with the tester's own account.
          caller: { userId: session.userId, source: 'playground', projectId: String(projectId) },
        });

        void logToolRequest(
          session.tenantDbName,
          session.tenantId,
          projectId,
          tool.key,
          actionKey,
          actionName,
          isError ? 'error' : 'success',
          latencyMs,
          args,
          typeof result === 'object' ? result as Record<string, unknown> : { value: result },
          isError ? (typeof result === 'string' ? result : 'Tool reported an error') : undefined,
          'dashboard',
          undefined,
          runtimeAuth,
          secretValues,
        );

        // isError: the action ran and failed (an MCP or connector error); `result` is its error text.
        return reply.code(200).send({ latencyMs, result, ...(isError ? { isError: true } : {}) });
      } catch (execError) {
        // An action that waits for review does not run. That is a decision for the reviewer, not a failure of the tool, so
        // it is neither logged as one nor counted against the tool's failure rate.
        if (isToolActionHeldError(execError)) {
          return reply.code(409).send({ error: execError.message, code: execError.code });
        }
        const errorMessage = execError instanceof Error ? execError.message : 'Execution failed';

        void logToolRequest(
          session.tenantDbName,
          session.tenantId,
          projectId,
          tool.key,
          actionKey,
          actionName,
          'error',
          0,
          args,
          undefined,
          errorMessage,
          'dashboard',
          undefined,
          runtimeAuth,
          secretValues,
        );

        // A bad or missing argument is a mistake in the request, not a failure
        // of the server or its upstream.
        return reply.code(isMcpToolInputError(execError) ? 400 : 500).send({ error: errorMessage });
      }
    } catch (error) {
      logger.error('Execute tool action error', { error });
      return sendProjectContextError(reply, error)
        ?? reply.code(500).send({
          error: error instanceof Error ? error.message : 'Execution failed',
        });
    }
  }));
};
