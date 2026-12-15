/**
 * PII service API plugin.
 *
 * Endpoints (tenant + project scoped):
 *   GET    /api/pii/categories?locale=tr&languages=tr,en   – built-in catalog
 *   GET    /api/pii/policies                              – list
 *   POST   /api/pii/policies                              – create
 *   GET    /api/pii/policies/:id                          – fetch one
 *   PATCH  /api/pii/policies/:id                          – update
 *   DELETE /api/pii/policies/:id                          – delete
 *   GET    /api/pii/policies/:id/scans                    – the policy's logged API calls (metadata only)
 *   POST   /api/pii/detect                                – ad-hoc detection (no persistence)
 *   POST   /api/pii/redact                                – ad-hoc redact ([REDACTED_X])
 *   POST   /api/pii/mask                                  – ad-hoc partial mask
 *   POST   /api/pii/tokenize                              – ad-hoc reversible mask ([EMAIL_1] + vault)
 *   POST   /api/pii/detokenize                            – restore originals from a vault
 *   POST   /api/pii/scan                                  – scan with stored policy
 *
 * `scan` and `detokenize` are logged (services/pii/scanLog: metadata only); the ad-hoc draft runs are not.
 */

import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import type { PiiAction, PiiEngine } from '@/lib/database';
import { createLogger } from '@/lib/core/logger';
import {
  buildDefaultPolicyCategories,
  createPiiPolicy,
  deletePiiPolicy,
  detectPii,
  detokenizePii,
  getCategoryCatalog,
  getPiiPolicy,
  listPiiPolicies,
  maskPii,
  parseCustomPatternsInput,
  parseDetectionInput,
  redactPii,
  scanWithPolicy,
  tokenizePii,
  updatePiiPolicy,
} from '@/lib/services/pii';
import type { PiiServicePolicyView, PiiVault } from '@/lib/services/pii';
import { DEFAULT_PII_ENGINE, PII_ENGINES, isPiiEngine } from '@/lib/services/pii/types';
import { PII_LANGUAGES, parsePiiLanguages, parsePiiLocale } from '@/lib/services/pii/categories';
import { listPiiScanLogs, logPiiDetokenize, logPiiScan } from '@/lib/services/pii/scanLog';
import { dateOf, parseDateQueryRange } from '@/lib/utils/dateQueryParam';
import { queryLimit, querySkip } from '../utils/pagingQuery';
import {
  parseBooleanQuery,
  readJsonBody,
  requireProjectContextForRequest,
  requireSessionContext,
  sendProjectContextError,
  withApiRequestContext,
} from '../fastify-utils';

const logger = createLogger('api:pii');

const VALID_ACTIONS: PiiAction[] = ['detect', 'redact', 'mask', 'block', 'tokenize'];
const ACTIONS_HINT = 'detect, redact, mask, block, or tokenize';
const ENGINES_HINT = PII_ENGINES.join(' or ');

const isEngine = isPiiEngine;

function parseEngine(value: unknown): PiiEngine {
  return isEngine(value) ? value : DEFAULT_PII_ENGINE;
}

function sendError(reply: FastifyReply, error: unknown) {
  return sendProjectContextError(reply, error)
    ?? reply.code(500).send({ error: error instanceof Error ? error.message : 'Internal error' });
}

/**
 * Resolve a policy by id within the caller's project scope.
 *
 * getPiiPolicy is scoped only by tenant DB, so without this an ordinary member
 * could address any project's policy in the same tenant — reading its
 * configuration, disabling it, or deleting it, and so tampering with another
 * project's data-protection control. Returns null for an out-of-scope id so it
 * is indistinguishable from a missing one. Owners/admins too (the active
 * project decides; they switch to reach another), and policies stored without a
 * projectId stay tenant-wide.
 */
async function policyInProjectScope(
  tenantDbName: string,
  id: string,
  projectId: string,
): Promise<PiiServicePolicyView | null> {
  const policy = await getPiiPolicy(tenantDbName, id);
  if (!policy) return null;
  if (!policy.projectId) return policy;
  return String(policy.projectId) === String(projectId) ? policy : null;
}

export const piiApiPlugin: FastifyPluginAsync = async (app) => {
  // ── Catalog (no project context needed; safe to expose for any session) ──
  app.get('/pii/categories', withApiRequestContext(async (request, reply) => {
    try {
      requireSessionContext(request);
      const query = (request.query ?? {}) as { locale?: string; languages?: string; engine?: string };
      const locale = parsePiiLocale(query.locale);
      const languages = parsePiiLanguages(query.languages);
      const engine = parseEngine(query.engine);
      return reply.code(200).send({
        categories: getCategoryCatalog(locale, languages, engine),
        defaults: buildDefaultPolicyCategories(engine),
        supportedLanguages: PII_LANGUAGES,
        supportedEngines: PII_ENGINES,
      });
    } catch (error) {
      return sendError(reply, error);
    }
  }));

  // ── List policies ──
  app.get('/pii/policies', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const query = (request.query ?? {}) as { enabled?: string; search?: string };
      const policies = await listPiiPolicies(session.tenantDbName, {
        projectId,
        enabled: parseBooleanQuery(query.enabled),
        search: query.search,
      });
      return reply.code(200).send({ policies });
    } catch (error) {
      return sendError(reply, error);
    }
  }));

  // ── Create ──
  app.post('/pii/policies', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const body = readJsonBody<Record<string, unknown>>(request);
      if (typeof body.name !== 'string' || body.name.trim() === '') {
        return reply.code(400).send({ error: 'name is required' });
      }
      const defaultAction = (body.defaultAction as PiiAction) ?? 'detect';
      if (!VALID_ACTIONS.includes(defaultAction)) {
        return reply.code(400).send({ error: `defaultAction must be ${ACTIONS_HINT}` });
      }
      if (body.engine !== undefined && !isEngine(body.engine)) return reply.code(400).send({ error: `engine must be ${ENGINES_HINT}` });
      const engine = parseEngine(body.engine);
      const categories = (body.categories as Record<string, boolean> | undefined)
        ?? buildDefaultPolicyCategories(engine);
      const customPatterns = parseCustomPatternsInput(body.customPatterns);
      if (customPatterns.error) return reply.code(400).send({ error: customPatterns.error });
      const detection = parseDetectionInput(body.detection);
      if (detection.error) return reply.code(400).send({ error: detection.error });
      const policy = await createPiiPolicy(
        session.tenantDbName,
        session.tenantId,
        session.userId,
        {
          name: body.name.trim(),
          description: typeof body.description === 'string' ? body.description.trim() : undefined,
          defaultAction,
          engine,
          categories,
          customPatterns: customPatterns.patterns ?? [],
          languages: parsePiiLanguages(body.languages),
          enabled: typeof body.enabled === 'boolean' ? body.enabled : true,
          metadata: typeof body.metadata === 'object' && body.metadata !== null
            ? (body.metadata as Record<string, unknown>)
            : undefined,
          detection: detection.detection,
          projectId,
        },
      );
      return reply.code(201).send({ policy });
    } catch (error) {
      logger.error('Create PII policy error', { error });
      return sendError(reply, error);
    }
  }));

  // ── Get one ──
  app.get('/pii/policies/:id', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const { id } = request.params as { id: string };
      const policy = await policyInProjectScope(session.tenantDbName, id, projectId);
      if (!policy) return reply.code(404).send({ error: 'PII policy not found' });
      return reply.code(200).send({ policy });
    } catch (error) {
      return sendError(reply, error);
    }
  }));

  // ── The policy's logged API calls (metadata only), newest first ──
  app.get('/pii/policies/:id/scans', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const { id } = request.params as { id: string };
      const query = (request.query ?? {}) as { limit?: string; skip?: string; from?: string; to?: string };
      const policy = await policyInProjectScope(session.tenantDbName, id, projectId);
      if (!policy) return reply.code(404).send({ error: 'PII policy not found' });
      const range = parseDateQueryRange(query, { toEndOfDay: true });
      if ('error' in range) return reply.code(400).send({ error: range.error });
      const limit = queryLimit(query.limit, 50, 200);
      const skip = querySkip(query.skip);
      const scans = await listPiiScanLogs(session.tenantDbName, policy.id, {
        limit,
        skip,
        from: dateOf(range.from),
        to: dateOf(range.to),
      });
      return reply.code(200).send({ scans, limit, skip });
    } catch (error) {
      logger.error('List PII scans error', { error });
      return sendError(reply, error);
    }
  }));

  // ── Update ──
  app.patch('/pii/policies/:id', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const { id } = request.params as { id: string };
      if (!(await policyInProjectScope(session.tenantDbName, id, projectId))) {
        return reply.code(404).send({ error: 'PII policy not found' });
      }
      const body = readJsonBody<Record<string, unknown>>(request);
      if (body.defaultAction !== undefined && !VALID_ACTIONS.includes(body.defaultAction as PiiAction)) {
        return reply.code(400).send({ error: `defaultAction must be ${ACTIONS_HINT}` });
      }
      if (body.engine !== undefined && !isEngine(body.engine)) return reply.code(400).send({ error: `engine must be ${ENGINES_HINT}` });
      const customPatterns = parseCustomPatternsInput(body.customPatterns);
      if (customPatterns.error) return reply.code(400).send({ error: customPatterns.error });
      const detection = parseDetectionInput(body.detection);
      if (detection.error) return reply.code(400).send({ error: detection.error });
      const policy = await updatePiiPolicy(session.tenantDbName, id, session.userId, {
        name: body.name as string | undefined,
        description: body.description as string | undefined,
        defaultAction: body.defaultAction as PiiAction | undefined,
        engine: body.engine as PiiEngine | undefined,
        categories: body.categories as Record<string, boolean> | undefined,
        customPatterns: customPatterns.patterns,
        languages: parsePiiLanguages(body.languages),
        enabled: body.enabled as boolean | undefined,
        metadata: body.metadata as Record<string, unknown> | undefined,
        detection: detection.detection,
      });
      if (!policy) return reply.code(404).send({ error: 'PII policy not found' });
      return reply.code(200).send({ policy });
    } catch (error) {
      logger.error('Update PII policy error', { error });
      return sendError(reply, error);
    }
  }));

  // ── Delete ──
  app.delete('/pii/policies/:id', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const { id } = request.params as { id: string };
      if (!(await policyInProjectScope(session.tenantDbName, id, projectId))) {
        return reply.code(404).send({ error: 'PII policy not found' });
      }
      const deleted = await deletePiiPolicy(session.tenantDbName, id);
      if (!deleted) return reply.code(404).send({ error: 'PII policy not found' });
      return reply.code(200).send({ success: true });
    } catch (error) {
      logger.error('Delete PII policy error', { error });
      return sendError(reply, error);
    }
  }));

  // ── Ad-hoc detect/redact/mask/tokenize (no policy needed) ──
  const ADHOC = { detect: detectPii, redact: redactPii, mask: maskPii, tokenize: tokenizePii } as const;
  for (const op of ['detect', 'redact', 'mask', 'tokenize'] as const) {
    app.post(`/pii/${op}`, withApiRequestContext(async (request, reply) => {
      try {
        requireSessionContext(request);
        const body = readJsonBody<Record<string, unknown>>(request);
        if (typeof body.text !== 'string') {
          return reply.code(400).send({ error: 'text is required' });
        }
        if (body.engine !== undefined && !isEngine(body.engine)) return reply.code(400).send({ error: `engine must be ${ENGINES_HINT}` });
        const customPatterns = parseCustomPatternsInput(body.customPatterns);
        if (customPatterns.error) return reply.code(400).send({ error: customPatterns.error });
        const detection = parseDetectionInput(body.detection);
        if (detection.error) return reply.code(400).send({ error: detection.error });
        const payload = {
          text: body.text,
          categories: typeof body.categories === 'object' && body.categories !== null
            ? (body.categories as Record<string, boolean>)
            : undefined,
          customPatterns: customPatterns.patterns,
          languages: parsePiiLanguages(body.languages),
          locale: parsePiiLocale(body.locale),
          engine: parseEngine(body.engine),
          detection: detection.detection,
        };
        const result = await ADHOC[op](payload);
        return reply.code(200).send(result);
      } catch (error) {
        logger.error(`PII ${op} error`, { error });
        return sendError(reply, error);
      }
    }));
  }

  // ── Detokenize: reverse a prior tokenize using its vault ──
  app.post('/pii/detokenize', withApiRequestContext(async (request, reply) => {
    try {
      const session = requireSessionContext(request);
      const body = readJsonBody<Record<string, unknown>>(request);
      if (typeof body.text !== 'string') {
        return reply.code(400).send({ error: 'text is required' });
      }
      if (typeof body.vault !== 'object' || body.vault === null || Array.isArray(body.vault)) {
        return reply.code(400).send({ error: 'vault is required (object returned by /pii/tokenize)' });
      }
      const startedAt = Date.now();
      const result = detokenizePii({ text: body.text, vault: body.vault as PiiVault });
      logPiiDetokenize(
        { tenantDbName: session.tenantDbName, tenantId: session.tenantId, source: 'dashboard' },
        { inputLength: body.text.length, vaultSize: Object.keys(body.vault).length },
        startedAt,
      );
      return reply.code(200).send(result);
    } catch (error) {
      logger.error('PII detokenize error', { error });
      return sendError(reply, error);
    }
  }));

  // ── Scan with stored policy ──
  app.post('/pii/scan', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const body = readJsonBody<Record<string, unknown>>(request);
      if (typeof body.policy_key !== 'string' && typeof body.policyKey !== 'string') {
        return reply.code(400).send({ error: 'policy_key is required' });
      }
      if (typeof body.text !== 'string') {
        return reply.code(400).send({ error: 'text is required' });
      }
      const policyKey = (body.policy_key ?? body.policyKey) as string;
      const actionOverride = body.action as PiiAction | undefined;
      if (actionOverride !== undefined && !VALID_ACTIONS.includes(actionOverride)) {
        return reply.code(400).send({ error: `action must be ${ACTIONS_HINT}` });
      }
      const startedAt = Date.now();
      const result = await scanWithPolicy({
        tenantDbName: session.tenantDbName,
        policyKey,
        projectId,
        text: body.text,
        actionOverride,
        locale: parsePiiLocale(body.locale),
      });
      logPiiScan(
        { tenantDbName: session.tenantDbName, tenantId: session.tenantId, projectId, source: 'dashboard' },
        'scan',
        result,
        startedAt,
      );
      return reply.code(200).send(result);
    } catch (error) {
      logger.error('PII scan error', { error });
      if (error instanceof Error && error.message.toLowerCase().includes('not found')) {
        return reply.code(404).send({ error: error.message });
      }
      return sendError(reply, error);
    }
  }));
};
