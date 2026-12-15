/**
 * Central log retention API (src/lib/retention).
 *
 * Mapped to the `audit` admin service: reads need `audit:read`, every change
 * (policy, purge, legal holds) needs `audit:admin`. The two preview endpoints
 * only count, so they are declared read.
 */

import type { FastifyPluginAsync } from 'fastify';
import { getConfig } from '@/lib/core/config';
import { createLogger } from '@/lib/core/logger';
import { runWithTenantScope } from '@/lib/database';
import { authz } from '@/lib/iam/routeAuthz';
import { listAuditLogs, sanitizeAuditLog } from '@/lib/services/audit';
import {
  RETENTION_CLASS_IDS,
  RETENTION_CLASSES,
  RETENTION_PRESET_IDS,
  RETENTION_PRESETS,
  isRetentionClassId,
  presetWithinBounds,
  type RetentionClassId,
} from '@/lib/retention/classes';
import {
  OPERATOR_PURGE_CLASSES,
  countWork,
  planWorkForTenant,
  totalsByClass,
  type PlanOptions,
  type RetentionItemResult,
} from '@/lib/retention/engine';
import { classCap } from '@/lib/retention/caps';
import { tenantPlanCaps } from '@/lib/retention/planCaps';
import {
  RetentionHoldError,
  activeHolds,
  holdRef,
  listHolds,
  parseHoldInput,
  placeHold,
  releaseHold,
} from '@/lib/retention/holds';
import {
  RetentionPolicyError,
  cancelPending,
  loadPolicy,
  parsePolicyInput,
  resolveClasses,
  saveBounds,
  savePolicy,
} from '@/lib/retention/policy';
import {
  RetentionPurgeConflictError,
  cancelPurge,
  enforcedClasses,
  getLastSweep,
  getPurgeStatus,
  requestPurge,
  type PurgeRequest,
} from '@/lib/retention/scheduler';
import { getLegacyRetentionTargets, getRetentionTargets, policyDrivenClasses } from '@/lib/retention/targets';
import {
  readJsonObjectBody,
  requireSessionContext,
  safeReadJsonBody,
  withApiRequestContext,
  type ApiSessionContext,
} from '../fastify-utils';

const logger = createLogger('api:retention');

const READ = { config: authz.service('audit', 'read') } as const;
const ADMIN = { config: authz.service('audit', 'admin') } as const;
const MAX_PURGE_DAYS = 3650;
const PROJECT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

class BadRequest extends Error {}

function parsePurgeRequest(body: unknown): PurgeRequest {
  const raw = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  let mode: PurgeRequest['mode'];
  if (raw.mode === 'policy') {
    mode = { kind: 'policy' };
  } else if (raw.mode === 'olderThan') {
    const days = raw.days;
    if (typeof days !== 'number' || !Number.isInteger(days) || days < 0 || days > MAX_PURGE_DAYS) {
      throw new BadRequest(`days must be a whole number between 0 and ${MAX_PURGE_DAYS}`);
    }
    mode = { kind: 'olderThan', days };
  } else {
    throw new BadRequest('mode must be "policy" or "olderThan"');
  }

  // A tenant's purge: the engine leaves the audit class out of it (OPERATOR_PURGE_CLASSES).
  const request: PurgeRequest = { mode, origin: 'tenant' };
  if (raw.classes !== undefined && raw.classes !== null) {
    const editable = policyDrivenClasses();
    if (!Array.isArray(raw.classes) || raw.classes.length === 0
      || raw.classes.some((id) => !isRetentionClassId(id) || !editable.has(id))) {
      throw new BadRequest('classes must be a non-empty list of retention classes');
    }
    if (raw.classes.some((id) => OPERATOR_PURGE_CLASSES.has(id as RetentionClassId))) {
      throw new BadRequest('the audit trail leaves only through its retention or a purge by the platform operator');
    }
    request.classes = [...new Set(raw.classes as RetentionClassId[])];
  }
  if (raw.projectId !== undefined && raw.projectId !== null && raw.projectId !== '') {
    if (typeof raw.projectId !== 'string' || !PROJECT_ID_RE.test(raw.projectId)) throw new BadRequest('invalid projectId');
    request.projectId = raw.projectId;
  }
  return request;
}

/** The plan of a tenant's purge, as its preview and the purge itself run it. */
function purgePlan({ mode, classes, projectId, origin }: PurgeRequest): Omit<PlanOptions, 'now'> {
  return { mode, classes, projectId, purgeBy: origin ?? 'tenant' };
}

function summarize(items: RetentionItemResult[]) {
  const byClass = totalsByClass(items);
  let deleted = 0;
  let redacted = 0;
  for (const totals of Object.values(byClass)) {
    deleted += totals?.deleted ?? 0;
    redacted += totals?.redacted ?? 0;
  }
  return {
    deleted,
    redacted,
    byClass,
    targets: items.map(({ targetId, collection, class: cls, action, days, affected, heldBy, error }) => ({
      targetId, collection, class: cls, action, days, affected, ...(heldBy ? { heldBy } : {}), ...(error ? { error } : {}),
    })),
    errors: items.filter((i) => i.error).length,
  };
}

/**
 * Counts what a policy (the saved one when `draft` is absent) or a purge would do now, under the plan caps in force,
 * the rollup coverage and the legal holds in force (their rows left out, the holds listed). A draft is checked against
 * the plan caps the license carries (RetentionPolicyError).
 */
async function preview(
  session: ApiSessionContext,
  draft: unknown | null,
  plan: Omit<PlanOptions, 'now' | 'holds' | 'planCaps' | 'rollupCoverage'>,
) {
  return runWithTenantScope(session.tenantDbName, async (db) => {
    const caps = await tenantPlanCaps(db, session.tenantId, { persist: false });
    const effective = draft !== null ? parsePolicyInput(draft, caps.licensed) : await loadPolicy(db);
    const holds = await activeHolds(db);
    const items = await planWorkForTenant(db, effective, { ...plan, holds, now: new Date(), planCaps: caps.inForce });
    return { ...summarize(await countWork(db, items)), holds: holds.map(holdRef) };
  });
}

function actorOf(session: ApiSessionContext): string | null {
  return session.userEmail || session.userId || null;
}

export const retentionApiPlugin: FastifyPluginAsync = async (app) => {
  app.get('/retention', withApiRequestContext(async (request, reply) => {
    try {
      const session = requireSessionContext(request);
      const cfg = getConfig().retention;
      // Read-only: a due pending policy (or plan cap) is applied in memory; persisting it here would make the page fail
      // on a read-only DB.
      const { policy, caps } = await runWithTenantScope(session.tenantDbName, async (db) => ({
        policy: await loadPolicy(db, new Date(), false),
        caps: await tenantPlanCaps(db, session.tenantId, { persist: false }),
      }));
      // What the sweep keeps now (the caps in force), and what a save may ask for (the caps the license carries).
      const resolved = resolveClasses(policy, undefined, caps.inForce);
      const editable = policyDrivenClasses();
      const deployment = resolveClasses({ preset: 'custom', classes: {}, projects: {} });
      const daysOf = (id: RetentionClassId) => resolved[id].days;
      // What a save may ask for per class: the floor, and the cap the license carries.
      const bounds = saveBounds(caps.licensed);
      const enforced = enforcedClasses(session);
      const isEnforced = (id: RetentionClassId) => enforced === 'all' || enforced.includes(id);

      return reply.code(200).send({
        // What a purge confirmation must repeat.
        workspace: { slug: session.tenantSlug },
        engine: {
          enabled: cfg.enabled,
          dryRun: cfg.dryRun,
          // The classes this workspace's scheduled sweeps enforce (`all` outside a dry run).
          enforced,
          intervalSeconds: cfg.intervalSeconds,
          shortenDelayHours: cfg.shortenDelayHours,
          auditMinDays: cfg.auditMinDays,
          recordsDays: cfg.recordsDays,
        },
        policy,
        classes: RETENTION_CLASS_IDS.map((id) => {
          const cap = classCap(id, caps.licensed);
          const pending = caps.pending[id];
          return {
            id,
            action: RETENTION_CLASSES[id].action,
            editable: editable.has(id),
            // "Clean now" may pick it (the audit trail is purged by hand only by the platform operator).
            purgeable: editable.has(id) && !OPERATOR_PURGE_CLASSES.has(id),
            days: resolved[id].days,
            source: resolved[id].source,
            defaultDays: deployment[id].days,
            minDays: resolved[id].minDays,
            // The longest a save may ask for, and the bound that decides it (`plan`: the tenant's plan).
            maxDays: cap.days,
            capSource: cap.source,
            // A lower plan cap waiting out its grace: from `effectiveAt` on, the class is kept at most `days`.
            ...(pending ? { planCapPending: { days: Math.max(pending.days, resolved[id].minDays), effectiveAt: pending.effectiveAt } } : {}),
            enforced: cfg.enabled && isEnforced(id),
            // The class may keep its rows until the user deletes them: `days` 0 means exactly that (unless a plan or
            // deployment cap bounds it: `capSource` other than `class`).
            ...(RETENTION_CLASSES[id].untilDeleted ? { untilDeleted: true } : {}),
          };
        }),
        // Each preset within this tenant's bounds: choosing one in the editor saves as it is.
        presets: Object.fromEntries(RETENTION_PRESET_IDS.map((id) => [id, presetWithinBounds(RETENTION_PRESETS[id], bounds)])),
        targets: getRetentionTargets().map((target) => ({
          id: target.id,
          collection: target.collection,
          label: target.label,
          edition: target.edition,
          projectScoped: Boolean(target.projectField),
          phases: target.phases.map((phase) => ({
            class: phase.class,
            action: phase.action,
            days: phase.fixedDays ? phase.fixedDays() : Math.max(daysOf(phase.class), phase.minDays ?? 0),
            fixed: Boolean(phase.fixedDays),
            ...(phase.minDays ? { minDays: phase.minDays } : {}),
          })),
        })),
        legacy: getLegacyRetentionTargets().map((target) => ({
          id: target.id,
          collection: target.collection,
          label: target.label,
          edition: target.edition,
          class: target.class,
          managedBy: target.managedBy,
          setting: target.setting,
          days: target.days(),
          // Set per gateway or agent: cut to `capDays` now (when a cap is in force), and to `capPending.days` from
          // `capPending.effectiveAt` (a new or lower cap waiting out its grace).
          ...(target.entityCapped
            ? {
                entityCapped: true,
                ...(caps.entity.inForce[target.class] !== undefined ? { capDays: caps.entity.inForce[target.class] } : {}),
                ...(caps.entity.pending[target.class] ? { capPending: caps.entity.pending[target.class] } : {}),
              }
            : {}),
        })),
        lastSweep: await getLastSweep(session.tenantDbName),
        purge: await getPurgeStatus(session.tenantDbName),
      });
    } catch (error) {
      logger.error('Get retention error', { error });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  app.put('/retention/policy', withApiRequestContext(async (request, reply) => {
    try {
      const session = requireSessionContext(request);
      const body = readJsonObjectBody(request);
      const policy = await runWithTenantScope(session.tenantDbName, async (db) => {
        const caps = await tenantPlanCaps(db, session.tenantId);
        // A number above the plan's cap is refused; the shortening delay compares under the caps in force.
        const input = parsePolicyInput(body, caps.licensed);
        return savePolicy(db, input, actorOf(session), new Date(), caps.inForce);
      });
      return reply.code(200).send({ policy });
    } catch (error) {
      if (error instanceof SyntaxError) return reply.code(400).send({ error: 'Invalid JSON body' });
      if (error instanceof RetentionPolicyError) {
        return reply.code(400).send({ error: error.message, details: error.details });
      }
      logger.error('Save retention policy error', { error });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  app.delete('/retention/policy/pending', withApiRequestContext(async (request, reply) => {
    try {
      const session = requireSessionContext(request);
      const policy = await runWithTenantScope(session.tenantDbName, (db) => cancelPending(db, actorOf(session)));
      return reply.code(200).send({ policy });
    } catch (error) {
      logger.error('Cancel pending retention policy error', { error });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  app.post('/retention/policy/preview', READ, withApiRequestContext(async (request, reply) => {
    try {
      const session = requireSessionContext(request);
      const draft = readJsonObjectBody(request);
      return reply.code(200).send(await preview(session, draft, { mode: { kind: 'policy' } }));
    } catch (error) {
      if (error instanceof SyntaxError) return reply.code(400).send({ error: 'Invalid JSON body' });
      if (error instanceof RetentionPolicyError) {
        return reply.code(400).send({ error: error.message, details: error.details });
      }
      logger.error('Preview retention policy error', { error });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  app.post('/retention/purge/preview', READ, withApiRequestContext(async (request, reply) => {
    try {
      const session = requireSessionContext(request);
      const purge = parsePurgeRequest(safeReadJsonBody(request));
      return reply.code(200).send(await preview(session, null, purgePlan(purge)));
    } catch (error) {
      if (error instanceof BadRequest) return reply.code(400).send({ error: error.message });
      logger.error('Preview retention purge error', { error });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  app.post('/retention/purge', withApiRequestContext(async (request, reply) => {
    try {
      const session = requireSessionContext(request);
      const body = safeReadJsonBody(request);
      const purge = parsePurgeRequest(body);
      const confirm = body.confirm;
      if (typeof confirm !== 'string' || confirm.trim() !== session.tenantSlug) {
        return reply.code(400).send({ error: 'Type the workspace slug to confirm', code: 'confirmation_required' });
      }
      const estimate = await preview(session, null, purgePlan(purge));
      const status = await requestPurge(
        { tenantDbName: session.tenantDbName, tenantId: session.tenantId, tenantSlug: session.tenantSlug },
        purge,
        actorOf(session),
        estimate.deleted + estimate.redacted,
      );
      return reply.code(202).send({ purge: status });
    } catch (error) {
      if (error instanceof BadRequest) return reply.code(400).send({ error: error.message });
      if (error instanceof RetentionPurgeConflictError) return reply.code(409).send({ error: error.message });
      logger.error('Start retention purge error', { error });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  app.get('/retention/purge', withApiRequestContext(async (request, reply) => {
    try {
      const session = requireSessionContext(request);
      return reply.code(200).send({ purge: await getPurgeStatus(session.tenantDbName) });
    } catch (error) {
      logger.error('Get retention purge error', { error });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  app.delete('/retention/purge', withApiRequestContext(async (request, reply) => {
    try {
      const session = requireSessionContext(request);
      return reply.code(200).send({ purge: await cancelPurge(session.tenantDbName) });
    } catch (error) {
      logger.error('Cancel retention purge error', { error });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  app.get('/retention/runs', withApiRequestContext(async (request, reply) => {
    try {
      const session = requireSessionContext(request);
      const query = (request.query ?? {}) as { limit?: string; skip?: string };
      const limit = Math.min(Math.max(Number(query.limit) || 50, 1), 200);
      const skip = Math.max(Number(query.skip) || 0, 0);
      const logs = await listAuditLogs(
        { tenantDbName: session.tenantDbName, tenantId: session.tenantId },
        { service: 'retention', limit, skip },
      );
      return reply.code(200).send({ runs: logs.map(sanitizeAuditLog) });
    } catch (error) {
      logger.error('List retention runs error', { error });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  // ── legal holds ──────────────────────────────────────────────────────────
  // A tenant admin places and releases the workspace's own holds; holds the
  // platform operator placed (npm run retention:hold) are listed but cannot be
  // released here.

  app.get('/retention/holds', READ, withApiRequestContext(async (request, reply) => {
    try {
      const session = requireSessionContext(request);
      const holds = await runWithTenantScope(session.tenantDbName, (db) => listHolds(db));
      return reply.code(200).send({ holds });
    } catch (error) {
      logger.error('List retention holds error', { error });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  app.post('/retention/holds', ADMIN, withApiRequestContext(async (request, reply) => {
    try {
      const session = requireSessionContext(request);
      const input = parseHoldInput(readJsonObjectBody(request));
      const hold = await runWithTenantScope(session.tenantDbName, (db) =>
        placeHold(db, session.tenantId, input, actorOf(session), 'tenant'));
      return reply.code(201).send({ hold });
    } catch (error) {
      if (error instanceof SyntaxError) return reply.code(400).send({ error: 'Invalid JSON body' });
      if (error instanceof RetentionHoldError) return reply.code(error.status).send({ error: error.message });
      logger.error('Place retention hold error', { error });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  app.delete('/retention/holds/:id', ADMIN, withApiRequestContext(async (request, reply) => {
    try {
      const session = requireSessionContext(request);
      const { id } = request.params as { id: string };
      const hold = await runWithTenantScope(session.tenantDbName, (db) =>
        releaseHold(db, session.tenantId, id, actorOf(session), 'tenant'));
      return reply.code(200).send({ hold });
    } catch (error) {
      if (error instanceof RetentionHoldError) return reply.code(error.status).send({ error: error.message });
      logger.error('Release retention hold error', { error });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  }));
};
