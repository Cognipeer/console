/**
 * Traffic Snapshots API plugin — sample production traffic (gateway
 * model-usage logs / agent tracing sessions) into an evaluation dataset,
 * behind a mandatory anonymization gate.
 *
 *   POST /snapshots/preview – count matching + would-sample rows, per-model/
 *                             agent breakdown; never returns payload content
 *   POST /snapshots         – create the dataset (refuses without `anonymize`)
 *
 * The pseudonym salt is accepted from the caller (deterministic tokens across
 * multiple snapshots) or generated per request when absent; it is never
 * persisted and never echoed back.
 *
 * NOTE: registration in plugin.ts is done by the integration orchestrator —
 * see .integration-handoff/snapshots.md.
 */

import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { createLogger } from '@/lib/core/logger';
import { parseCustomPatternsInput } from '@/lib/services/pii';
import type { IPiiCustomPattern } from '@/lib/database';
import {
  listSnapshotFilterOptions,
  previewSnapshot,
} from '@/lib/services/snapshots/snapshotService';
import { enqueueSnapshotDataset } from '@/lib/services/snapshots/snapshotJob';
import type { SnapshotFilters, SnapshotSource } from '@/lib/services/snapshots/types';
import {
  authorizationRefusalOf,
  authorizeServiceForRequest,
  readJsonBody,
  requireProjectContextForRequest,
  sendProjectContextError,
  serviceRefusalError,
  withApiRequestContext,
} from '../fastify-utils';

const logger = createLogger('api:snapshots');

const SOURCES: SnapshotSource[] = ['gateway', 'tracing'];

/** A `from` / `to` value that is present but not a date: 400, never an unbounded range. */
class InvalidDateError extends Error {}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * An invalid non-empty value used to be dropped silently, which widened the
 * range to "everything". A date-only `to` means the whole of that UTC day, so
 * it is moved to the day's last millisecond (`new Date('2026-11-09')` is
 * midnight and would exclude the day itself).
 */
function parseDate(value: unknown, field: string, endOfDay = false): Date | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new InvalidDateError(`\`${field}\` must be a valid date`);
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) throw new InvalidDateError(`\`${field}\` must be a valid date`);
  if (endOfDay && DATE_ONLY.test(trimmed)) parsed.setUTCHours(23, 59, 59, 999);
  return parsed;
}

interface SnapshotRequestBody {
  source?: string;
  from?: string;
  to?: string;
  modelKey?: string;
  agentName?: string;
  status?: string;
  samplePct?: number;
  limit?: number;
  // create only
  name?: string;
  description?: string;
  anonymize?: {
    categories?: string[];
    strategy?: string;
    salt?: string;
    customPatterns?: IPiiCustomPattern[];
  };
}

function parseFilters(body: SnapshotRequestBody): SnapshotFilters {
  return {
    from: parseDate(body.from, 'from'),
    to: parseDate(body.to, 'to', true),
    modelKey: typeof body.modelKey === 'string' && body.modelKey.trim() ? body.modelKey.trim() : undefined,
    agentName: typeof body.agentName === 'string' && body.agentName.trim() ? body.agentName.trim() : undefined,
    status: body.status === 'success' || body.status === 'error' ? body.status : undefined,
    samplePct: typeof body.samplePct === 'number' ? body.samplePct : undefined,
    limit: typeof body.limit === 'number' ? body.limit : undefined,
  };
}

function parseSource(body: SnapshotRequestBody): SnapshotSource | undefined {
  return SOURCES.includes(body.source as SnapshotSource) ? (body.source as SnapshotSource) : undefined;
}

/**
 * The traffic a snapshot samples belongs to another service (gateway usage logs
 * -> models, agent traces -> tracing): reading it needs read access to that
 * service as well as the evaluations access the route prefix already requires.
 */
async function requireSourceRead(request: FastifyRequest, source: SnapshotSource): Promise<void> {
  const service = source === 'tracing' ? 'tracing' : 'models';
  const result = await authorizeServiceForRequest(request, service, { level: 'read' });
  if (!result.allowed) throw serviceRefusalError(request, result);
}

export const snapshotsApiPlugin: FastifyPluginAsync = async (app) => {
  app.get('/snapshots/filters', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const query = request.query as { from?: string; to?: string; source?: string };
      await requireSourceRead(request, query.source === 'tracing' ? 'tracing' : 'gateway');
      const options = await listSnapshotFilterOptions(
        { tenantDbName: session.tenantDbName, tenantId: session.tenantId, projectId, userId: session.userId },
        { from: parseDate(query.from, 'from'), to: parseDate(query.to, 'to', true) },
      );
      return reply.code(200).send(options);
    } catch (error) {
      if (authorizationRefusalOf(error)) throw error;
      if (error instanceof InvalidDateError) return reply.code(400).send({ error: error.message });
      logger.error('Snapshot filter options error', { error });
      return sendProjectContextError(reply, error)
        ?? reply.code(500).send({ error: error instanceof Error ? error.message : 'Internal error' });
    }
  }));

  app.post('/snapshots/preview', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const body = readJsonBody<SnapshotRequestBody>(request);
      const source = parseSource(body);
      if (!source) {
        return reply.code(400).send({ error: '`source` must be "gateway" or "tracing"' });
      }
      await requireSourceRead(request, source);
      const preview = await previewSnapshot(
        { tenantDbName: session.tenantDbName, tenantId: session.tenantId, projectId, userId: session.userId },
        { source, filters: parseFilters(body) },
      );
      return reply.code(200).send(preview);
    } catch (error) {
      if (authorizationRefusalOf(error)) throw error;
      if (error instanceof InvalidDateError) return reply.code(400).send({ error: error.message });
      logger.error('Snapshot preview error', { error });
      return sendProjectContextError(reply, error)
        ?? reply.code(500).send({ error: error instanceof Error ? error.message : 'Internal error' });
    }
  }));

  app.post('/snapshots', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const body = readJsonBody<SnapshotRequestBody>(request);
      const source = parseSource(body);
      if (!source) {
        return reply.code(400).send({ error: '`source` must be "gateway" or "tracing"' });
      }
      if (typeof body.name !== 'string' || !body.name.trim()) {
        return reply.code(400).send({ error: '`name` is required' });
      }
      if (!body.anonymize || typeof body.anonymize !== 'object') {
        return reply.code(400).send({ error: '`anonymize` is required — snapshot creation must pass the anonymization gate' });
      }
      const strategy = body.anonymize.strategy;
      if (strategy !== 'mask' && strategy !== 'pseudonym') {
        return reply.code(400).send({ error: '`anonymize.strategy` must be "mask" or "pseudonym"' });
      }
      await requireSourceRead(request, source);
      const customPatterns = parseCustomPatternsInput(body.anonymize.customPatterns);
      if (customPatterns.error) {
        return reply.code(400).send({ error: customPatterns.error });
      }
      // Background job: the scan is too slow to hold the request open (large
      // tracing snapshots died on proxy timeouts). 202 + datasetId; the
      // wizard polls the dataset's metadata.snapshot.status.
      const result = await enqueueSnapshotDataset(
        { tenantDbName: session.tenantDbName, tenantId: session.tenantId, projectId, userId: session.userId },
        {
          source,
          filters: parseFilters(body),
          name: body.name.trim(),
          description: body.description,
          anonymize: {
            categories: Array.isArray(body.anonymize.categories) ? body.anonymize.categories : [],
            strategy,
            // Caller-supplied salt keeps pseudonyms stable across snapshots;
            // when absent the job generates one at run time (never persisted).
            ...(typeof body.anonymize.salt === 'string' && body.anonymize.salt.length > 0
              ? { salt: body.anonymize.salt }
              : {}),
            customPatterns: customPatterns.patterns,
          },
        },
      );
      return reply.code(202).send(result);
    } catch (error) {
      if (authorizationRefusalOf(error)) throw error;
      if (error instanceof InvalidDateError) return reply.code(400).send({ error: error.message });
      if (error instanceof Error && /required|must/.test(error.message)) {
        return reply.code(400).send({ error: error.message });
      }
      logger.error('Snapshot create error', { error });
      return sendProjectContextError(reply, error)
        ?? reply.code(500).send({ error: error instanceof Error ? error.message : 'Internal error' });
    }
  }));
};
