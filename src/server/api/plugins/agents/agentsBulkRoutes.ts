/**
 * One action for several agents of the list: delete, deactivate, activate, change the main model.
 *
 * Every agent is judged on its own, by the same rules as the single-agent routes (project scope, agents owned by a
 * flow, config validation), and gets a result of its own, so one refused agent does not stop the rest. `dryRun`
 * evaluates the rules and writes nothing; the dashboard shows its answer before it asks for confirmation.
 *
 * A model change writes the agent's draft, like a save in the studio: a published version keeps its model until the
 * agent is published again. With `publish` every changed agent is published in the same step, also one that never was,
 * with the effects of publishing it in the studio (a draft becomes active).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { changedConfigSections } from '@/components/agents/studio/configSections';
import type { IAgent, IAgentConfig } from '@/lib/database';
import { authz } from '@/lib/iam/routeAuthz';
import { criticalFireAndForget } from '@/lib/core/asyncTask';
import { createLogger } from '@/lib/core/logger';
import { deleteAgentRecord, getAgentVersion, publishAgent, updateAgentRecord } from '@/lib/services/agents';
import { migrateAgentReasoning } from '@/lib/services/agents/agentReasoning';
import { recordAuditLog } from '@/lib/services/audit/auditService';
import { mapLimit } from '@/lib/services/files/concurrency';
import { isOwnedAgent } from '@/lib/utils/ownedAgents';
import { getClientIp } from '../../utils/request';
import { readJsonBody, requireProjectContextForRequest, withApiRequestContext } from '../../fastify-utils';
import { redactAgent, storedDraftRefusal, validateNativeConfigUpdate, type AgentConfigWriteScope } from '../agent-config-write';
import { requestHasConfigRead } from '../config-permission';
import { requestCanNameBucket } from '../files-permission';
import { requestHasSandboxWrite } from '../sandbox-permission';
import { agentInProjectScope, sendRouteError } from './agentsRouteHelpers';

const logger = createLogger('api:agents-bulk');

export const AGENT_BULK_ACTIONS = ['delete', 'deactivate', 'activate', 'set-model'] as const;
export type AgentBulkAction = (typeof AGENT_BULK_ACTIONS)[number];

/** Agents in one request; the dashboard splits a larger selection. */
export const MAX_AGENT_BULK_IDS = 100;
const BULK_CONCURRENCY = 4;

export type AgentBulkCode =
  | 'agent_not_found'
  | 'owned_by_flow'
  | 'already_in_state'
  /** A draft is neither active nor paused: publishing it is what activates it. */
  | 'is_draft'
  /** A connected agent or a FlowBase agent has no model of its own. */
  | 'no_model'
  /** The config would not be saved with the new model; `message` says why. */
  | 'invalid_config'
  /** The draft has the new model, but publishing it failed. Running the action again publishes it. */
  | 'not_published'
  | 'failed';

export interface AgentBulkItemResult {
  id: string;
  outcome: 'ok' | 'skipped' | 'failed';
  code?: AgentBulkCode;
  message?: string;
  /** A new version is (dry run: would be) published. */
  published?: true;
  /** With `published`: the draft holds other changes since the published version, and they go live too. */
  otherChanges?: true;
}

interface AgentBulkRun {
  action: AgentBulkAction;
  dryRun: boolean;
  /** `set-model` only. */
  modelKey: string;
  /** `set-model` only: publish the changed agents too. */
  publish: boolean;
  userId: string;
  scope: AgentConfigWriteScope;
}

const skipped = (id: string, code: AgentBulkCode, message?: string): AgentBulkItemResult => ({
  id, outcome: 'skipped', code, ...(message ? { message } : {}),
});

/**
 * The agent's config with another main model, as the studio would send it: secrets masked (the write resolves them
 * against what is stored), the model dropped from the additional ones, and the reasoning pick back at the model's
 * default, because another model may speak another reasoning dialect.
 */
export function configWithMainModel(agent: IAgent, modelKey: string): IAgentConfig {
  // Old reasoning settings are moved next to the model first: the write would otherwise move them onto the new model.
  const config = structuredClone(migrateAgentReasoning(redactAgent(agent).config));
  config.modelKey = modelKey;
  delete config.reasoningEffort;
  delete config.reasoningBudgetTokens;
  const additional = (config.additionalModels ?? []).filter((entry) => entry.modelKey !== modelKey);
  if (additional.length > 0) config.additionalModels = additional;
  else delete config.additionalModels;
  return config;
}

async function changeStatus(run: AgentBulkRun, id: string, agent: IAgent): Promise<AgentBulkItemResult> {
  const next = run.action === 'deactivate' ? 'inactive' : 'active';
  const current = agent.status || 'active';
  if (current === next) return skipped(id, 'already_in_state');
  if (current === 'draft') return skipped(id, 'is_draft');
  if (run.dryRun) return { id, outcome: 'ok' };
  const updated = await updateAgentRecord(run.scope.tenantDbName, id, { status: next }, run.userId);
  return updated ? { id, outcome: 'ok' } : skipped(id, 'agent_not_found');
}

/** Does the draft differ from the published config in more than what a change to `modelKey` writes? */
function hasOtherChanges(agent: IAgent, published: IAgentConfig, modelKey: string): boolean {
  const changed = changedConfigSections(
    configWithMainModel(agent, modelKey) as unknown as Record<string, unknown>,
    configWithMainModel({ ...agent, config: published }, modelKey) as unknown as Record<string, unknown>,
  );
  return changed.size > 0;
}

async function changeModel(run: AgentBulkRun, id: string, agent: IAgent): Promise<AgentBulkItemResult> {
  if (agent.config?.kind === 'external' || agent.config?.kind === 'flow') return skipped(id, 'no_model');
  const { tenantDbName } = run.scope;
  const live = run.publish && agent.publishedVersion
    ? (await getAgentVersion(tenantDbName, id, agent.publishedVersion))?.snapshot.config
    : undefined;
  const done: AgentBulkItemResult = {
    id,
    outcome: 'ok',
    ...(run.publish ? { published: true } : {}),
    ...(live && hasOtherChanges(agent, live, run.modelKey) ? { otherChanges: true } : {}),
  };

  if (agent.config?.modelKey === run.modelKey) {
    // The draft has the model already; a published version with it may be missing (it was changed without publishing).
    if (!run.publish || live?.modelKey === run.modelKey) return skipped(id, 'already_in_state');
    const refused = await storedDraftRefusal(run.scope, agent);
    if (refused) return skipped(id, 'invalid_config', refused.error);
    if (!run.dryRun) await publishAgent(tenantDbName, id, run.userId);
    return done;
  }

  const config = configWithMainModel(agent, run.modelKey);
  const checked = await validateNativeConfigUpdate(
    config as unknown as Record<string, unknown>, agent.key, run.scope, agent.config,
  );
  const refusal = 'forbidden' in checked ? checked.forbidden
    : 'conflict' in checked ? checked.conflict
      : 'badRequest' in checked ? checked.badRequest
        : null;
  if (refusal) return skipped(id, 'invalid_config', typeof refusal.error === 'string' ? refusal.error : undefined);
  if (run.dryRun) return done;
  const updated = await updateAgentRecord(tenantDbName, id, { config }, run.userId);
  if (!updated) return skipped(id, 'agent_not_found');
  if (done.published) {
    try {
      // What is published is the config checked above.
      await publishAgent(tenantDbName, id, run.userId);
    } catch (error) {
      logStepFailure(run, id, error);
      return { id, outcome: 'failed', code: 'not_published' };
    }
  }
  return done;
}

function logStepFailure(run: AgentBulkRun, id: string, error: unknown): void {
  logger.error('A bulk step failed', {
    action: run.action,
    agentId: id.slice(0, 64),
    error: error instanceof Error ? error.message : String(error),
  });
}

async function runOne(run: AgentBulkRun, id: string): Promise<AgentBulkItemResult> {
  try {
    const agent = await agentInProjectScope(run.scope.tenantDbName, id, run.scope.projectId);
    if (!agent) return skipped(id, 'agent_not_found');
    // An agent inside a flow is changed and deleted through its flow.
    if (isOwnedAgent(agent)) return skipped(id, 'owned_by_flow');
    if (run.action === 'set-model') return await changeModel(run, id, agent);
    if (run.action !== 'delete') return await changeStatus(run, id, agent);
    if (run.dryRun) return { id, outcome: 'ok' };
    return (await deleteAgentRecord(run.scope.tenantDbName, id)) ? { id, outcome: 'ok' } : skipped(id, 'agent_not_found');
  } catch (error) {
    logStepFailure(run, id, error);
    return { id, outcome: 'failed', code: 'failed' };
  }
}

type ParsedBody = { action: AgentBulkAction; ids: string[]; dryRun: boolean; modelKey: string; publish: boolean };

function parseBody(raw: unknown): ParsedBody | { error: string; code: string; field?: string } {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'The request body must be a JSON object', code: 'invalid_body' };
  }
  const body = raw as Record<string, unknown>;
  if (!(AGENT_BULK_ACTIONS as readonly unknown[]).includes(body.action)) {
    return { error: `action must be one of: ${AGENT_BULK_ACTIONS.join(', ')}`, code: 'invalid_action', field: 'action' };
  }
  if (!Array.isArray(body.ids) || body.ids.length === 0 || body.ids.some((id) => typeof id !== 'string' || id === '')) {
    return { error: 'ids must be a non-empty list of agent ids', code: 'invalid_body', field: 'ids' };
  }
  if (body.ids.length > MAX_AGENT_BULK_IDS) {
    return { error: `At most ${MAX_AGENT_BULK_IDS} agents can be changed at once`, code: 'too_many_ids', field: 'ids' };
  }
  if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') {
    return { error: 'dryRun must be true or false', code: 'invalid_body', field: 'dryRun' };
  }
  const modelKey = typeof body.modelKey === 'string' ? body.modelKey.trim() : '';
  if (body.action === 'set-model' && !modelKey) {
    return { error: 'modelKey is required for this action', code: 'invalid_body', field: 'modelKey' };
  }
  if (body.publish !== undefined && (typeof body.publish !== 'boolean' || body.action !== 'set-model')) {
    return { error: 'publish must be true or false, and goes with the set-model action only', code: 'invalid_body', field: 'publish' };
  }
  return {
    action: body.action as AgentBulkAction,
    ids: [...new Set(body.ids as string[])],
    dryRun: body.dryRun === true,
    modelKey,
    publish: body.publish === true,
  };
}

/** The generic audit row names only the path; this one names the agents that changed. */
function auditBulk(
  request: FastifyRequest,
  session: { tenantDbName: string; tenantId: string; userId: string; userEmail?: string; userRole?: string; requestId?: string },
  projectId: string,
  metadata: Record<string, unknown>,
): void {
  criticalFireAndForget('agents-bulk-audit', () => recordAuditLog(
    { tenantDbName: session.tenantDbName, tenantId: session.tenantId },
    {
      action: 'write',
      actorType: 'user',
      actorUserId: session.userId,
      actorEmail: session.userEmail,
      actorRole: session.userRole,
      event: 'agent.bulk',
      ipAddress: getClientIp(request),
      metadata,
      method: 'POST',
      outcome: 'success',
      path: '/api/agents/bulk',
      projectId,
      requestId: session.requestId,
      resourceType: 'agent',
      service: 'agents',
      statusCode: 200,
      userAgent: typeof request.headers['user-agent'] === 'string' ? request.headers['user-agent'] : undefined,
    },
  ));
}

export function registerAgentsBulkRoutes(app: FastifyInstance): void {
  // `skipAuditOnSuccess`: a dry run changes nothing, and a real run writes its own row (auditBulk).
  app.post('/agents/bulk', { config: { ...authz.service('agents'), skipAuditOnSuccess: true } }, withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session, user } = await requireProjectContextForRequest(request);
      const input = parseBody(readJsonBody<unknown>(request));
      if ('error' in input) return reply.code(400).send({ ...input, type: 'invalid_request' });

      const bucketScope = { tenantDbName: session.tenantDbName, tenantId: session.tenantId, projectId };
      const run: AgentBulkRun = {
        action: input.action,
        dryRun: input.dryRun,
        modelKey: input.modelKey,
        publish: input.publish,
        userId: session.userId,
        scope: {
          ...bucketScope,
          user,
          canNameBucket: (bucketKey) => requestCanNameBucket(request, bucketScope, bucketKey),
          canReferenceConfig: () => requestHasConfigRead(request, projectId),
          canUseSandbox: () => requestHasSandboxWrite(request, projectId),
        },
      };
      // One result per id, in the order given (`runOne` never throws).
      const results = await mapLimit(input.ids, BULK_CONCURRENCY, (id) => runOne(run, id));

      const count = (outcome: AgentBulkItemResult['outcome']) => results.filter((r) => r.outcome === outcome).length;
      const summary = { requested: input.ids.length, ok: count('ok'), skipped: count('skipped'), failed: count('failed') };
      if (!input.dryRun) {
        auditBulk(request, session, projectId, {
          action: input.action,
          ...(input.action === 'set-model' ? { modelKey: input.modelKey } : {}),
          ...summary,
          // (`not_published`: the agent did get the new model)
          agentIds: results.filter((r) => r.outcome === 'ok' || r.code === 'not_published').map((r) => r.id),
          ...(input.publish ? { publishedAgentIds: results.filter((r) => r.published).map((r) => r.id) } : {}),
        });
      }
      return reply.code(200).send({ action: input.action, dryRun: input.dryRun, ...summary, results });
    } catch (error) {
      if (error instanceof SyntaxError) {
        return reply.code(400).send({ error: 'The request body must be a JSON object', type: 'invalid_request', code: 'invalid_body' });
      }
      return sendRouteError(reply, error, 'Bulk agent action error', 'Failed to change the agents');
    }
  }));
}
