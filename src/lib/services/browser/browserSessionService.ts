/**
 * BrowserSessionService
 *
 * Bridges the in-memory `BrowserManager` with persistence, file artifacts,
 * and tenant context. All routes / agent tools should call this module
 * (never the manager directly) so events are persisted and artifacts are
 * routed through the configured file bucket.
 */

import { assertServiceEnabled } from '@/lib/services/availability/serviceAvailability';
import { randomUUID } from 'node:crypto';
import { createLogger } from '@/lib/core/logger';
import { getConfig } from '@/lib/core/config';
import { getThisNodeName, routeInstanceCall } from '@/lib/core/cluster';
import type { QueuePayload } from '@/lib/core/queue';
import { runWithTenantScope } from '@/lib/database';
import { downloadFile, uploadFile } from '@/lib/services/files';
import { imageDimensions } from '@/lib/services/tools/mediaSniff';
import { toolOutput, type ToolOutput } from '@/lib/services/tools/toolOutput';
import {
  recordUsageEvent,
  resolveUsageAttribution,
} from '@/lib/services/usage/usageEvents';
import { enforceServiceQuota } from '@/lib/quota/serviceQuota';
import { browserManager } from './browserManager';
import { readBrowserStorageState } from './browserProfileService';
import type { PlanLease } from '@/lib/limits';
import { concurrencyRefusal, releaseQuietly, tryPoolLease } from '@/lib/services/planLeases';
import { browserEntityId } from './entityId';
import { matchesProjectScope, redactTypedText, sanitizePersistedUrl } from './internals';
import {
  maskSessionConfig,
  openSessionConfig,
  persistableSessionConfig,
  resolveSessionConfigPlaceholders,
} from './sessionConfigSecrets';
import type {
  BrowserAction,
  BrowserActionResult,
  BrowserArtifactRef,
  BrowserExtractInput,
  BrowserExtractResult,
  BrowserPdfInput,
  BrowserScreenshotInput,
  BrowserSessionEventView,
  BrowserSessionView,
  BrowserTarget,
  CreateBrowserSessionInput,
} from './types';
import type {
  BrowserActionType,
  IBrowserSession,
  IBrowserSessionConfig,
  IBrowserSessionEvent,
} from '@/lib/database';

const logger = createLogger('browser:session-service');

/**
 * Teach the manager how to turn Files ids into upload payloads.
 *
 * The manager knows Playwright and nothing else, so it cannot reach tenant
 * storage on its own. Uploads deliberately take a Files id rather than a
 * path: a path would let any caller hand the browser a file the server can
 * read, and the document a flow uploads is tenant data that belongs in the
 * tenant's bucket anyway.
 */
browserManager.setUploadResolver(async (ctx, fileIds) => {
  return runWithTenantScope(ctx.tenantDbName, async (db) => {
    const resolved: Array<{ name: string; mimeType: string; buffer: Buffer }> = [];

    for (const fileId of fileIds) {
      const record = await db.findFileRecordById(fileId);
      if (
        !record
        || record.tenantId !== ctx.tenantId
        || !matchesProjectScope(record.projectId, ctx.projectId)
      ) {
        throw new Error(`File not found: ${fileId}`);
      }
      const download = await downloadFile(
        ctx.tenantDbName,
        ctx.tenantId,
        record.projectId ?? ctx.projectId ?? '',
        record.bucketKey,
        record.key,
      );
      resolved.push({
        name: record.name || record.key,
        mimeType: download.contentType ?? record.contentType ?? 'application/octet-stream',
        buffer: download.data,
      });
    }

    return resolved;
  });
});

function serializeSession(record: IBrowserSession): BrowserSessionView {
  const { _id, config, ...rest } = record;
  return {
    ...rest,
    // Rows saved before the secrets were kept out may still carry them.
    config: maskSessionConfig(config) ?? config,
    id: typeof _id === 'string' ? _id : _id?.toString() ?? '',
  };
}

function serializeEvent(record: IBrowserSessionEvent): BrowserSessionEventView {
  const { _id, ...rest } = record;
  return { ...rest, id: typeof _id === 'string' ? _id : _id?.toString() ?? '' };
}

function canAccessSession(
  ctx: SessionContext,
  record: IBrowserSession | null | undefined,
): record is IBrowserSession {
  return Boolean(
    record
    && record.tenantId === ctx.tenantId
    && matchesProjectScope(record.projectId, ctx.projectId),
  );
}

/** Plan-limit slots of the sessions this process opened, by session key (released on close / failure). */
const sessionLeases = new Map<string, PlanLease>();

async function releaseSessionLease(sessionKey: string): Promise<void> {
  const lease = sessionLeases.get(sessionKey);
  sessionLeases.delete(sessionKey);
  await releaseQuietly(lease);
}

interface SessionContext {
  tenantDbName: string;
  tenantId: string;
  projectId?: string;
}

export async function createBrowserSession(
  ctx: SessionContext,
  input: CreateBrowserSessionInput,
): Promise<BrowserSessionView> {
  await assertServiceEnabled({ tenantDbName: ctx.tenantDbName, tenantId: ctx.tenantId }, 'browser');
  const cfg = getConfig().browser;
  const sessionKey = `bs_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

  return runWithTenantScope(ctx.tenantDbName, async (db) => {
    // Resolve parent Browser to inherit defaults
    const browser = await db.findBrowserById(input.browserId);
    if (
      !browser
      || browser.tenantId !== ctx.tenantId
      || !matchesProjectScope(browser.projectId, ctx.projectId)
    ) {
      throw new Error(`Browser not found: ${input.browserId}`);
    }
    if (browser.status !== 'active') {
      throw new Error(`Browser ${browser.key} is not active`);
    }
    // The browser's signed-in profile is the LOWEST-priority source: an
    // explicit `config.storageState` on the request wins, and passing `null`
    // clears it for one session (a flow that must start logged out).
    const storedProfile = readBrowserStorageState(browser);
    // The profile's stored settings are sealed; a request that sends back the
    // placeholder (a config copied from a read) means the profile's own value.
    const profileDefaults = openSessionConfig(browser.defaultSessionConfig);
    const config: IBrowserSessionConfig = {
      ...(storedProfile ? { storageState: storedProfile } : {}),
      ...profileDefaults,
      ...(input.config ? resolveSessionConfigPlaceholders(input.config, profileDefaults) : {}),
    };
    if (input.config && 'storageState' in input.config && !input.config.storageState) {
      delete config.storageState;
    }
    const artifactBucketKey = input.artifactBucketKey ?? browser.artifactBucketKey ?? cfg.defaultArtifactBucketKey;

    // Quota, BEFORE anything is launched. "Open" sessions are counted per caller
    // (same user, else same API token) from the persisted rows; a caller with
    // neither is counted against the whole project.
    const caller = resolveUsageAttribution();
    // Only the open statuses are read: the project's session history can be long.
    const openRows = (await Promise.all(
      (['pending', 'running', 'idle'] as const).map((status) =>
        db.listBrowserSessions(ctx.tenantId, { projectId: ctx.projectId, status })),
    )).flat();
    const active = openRows.filter((row) => {
      if (caller.userId) return row.userId === caller.userId;
      if (caller.apiTokenId) return row.apiTokenId === caller.apiTokenId;
      return true;
    }).length;
    await enforceServiceQuota(
      { tenantDbName: ctx.tenantDbName, tenantId: ctx.tenantId, projectId: ctx.projectId },
      { domain: 'browser', resourceKey: browser.key, cost: { requests: 1 }, concurrency: { active } },
    );

    // Plan limit (browser sessions): a lease per open session, held until it closes (onClose covers manual,
    // idle, lifetime, shutdown and delete) or fails to open. Refused when the plan's browser pool is full
    // ('on' only; shadow measures). The pod-memory semaphore in browserManager stays as a platform guard.
    const leaseAttempt = await tryPoolLease({
      tenantId: ctx.tenantId,
      pool: 'browser',
      holderId: sessionKey,
      source: { type: 'user', id: caller.userId ?? caller.apiTokenId },
    });
    if (leaseAttempt.refused) throw concurrencyRefusal('browser', leaseAttempt.decision, 'browser sessions');
    if (leaseAttempt.lease) sessionLeases.set(sessionKey, leaseAttempt.lease);
    const releaseOwnSessionLease = () => releaseSessionLease(sessionKey);

    // What the session ROW stores is not what the context gets. `storageState`
    // is a live login, `proxy`/`httpCredentials` carry passwords and header
    // values can carry keys; the row is read by the sessions list, the API and
    // the UI, so the secrets stay in the in-memory `config` and never reach the
    // database.
    const persistedConfig = persistableSessionConfig(config);

    // Attribution is stamped at creation (request ALS in scope); the rollup
    // event is emitted once per session when it ends.
    const attribution = resolveUsageAttribution();
    const created = await db.createBrowserSession({
      userId: attribution.userId,
      apiTokenId: attribution.apiTokenId,
      actorType: attribution.actorType,
      tenantId: ctx.tenantId,
      projectId: ctx.projectId,
      browserId: input.browserId,
      sessionKey,
      name: input.name,
      agentId: input.agentId,
      agentKey: input.agentKey,
      status: 'pending',
      config: persistedConfig,
      artifactBucketKey,
      eventCount: 0,
      metadata: input.metadata,
      createdBy: input.createdBy,
      // browserManager.openSession below always runs on whichever node handled
      // this request (session creation is not itself assignment-routed) — this
      // is what boot reconciliation checks before treating an unknown session
      // as orphaned.
      ownerNode: getThisNodeName(),
    }).catch(async (error: unknown) => {
      await releaseOwnSessionLease();
      throw error;
    });

    const sessionId = created._id ? String(created._id) : '';

    try {
      await browserManager.openSession({
        tenantId: ctx.tenantId,
        tenantDbName: ctx.tenantDbName,
        projectId: ctx.projectId,
        sessionKey,
        config,
        onClose: async (reason) => {
          try {
            // The manager invokes this from its reaper timer / shutdown path —
            // outside any request tenant scope — so it re-enters the tenant
            // scope itself and uses the handle that scope provides.
            await runWithTenantScope(ctx.tenantDbName, async (db) => {
            await persistEvent(ctx, sessionId, sessionKey, 'close', {
              status: 'success',
              data: { reason },
            });
            await db.updateBrowserSession(sessionId, {
              status: reason === 'shutdown' ? 'closed' : reason === 'idle-timeout' || reason === 'max-lifetime' ? 'expired' : 'closed',
              endedAt: new Date(),
            });
            // Rollup event at session end — onClose fires exactly once for every
            // manager-side close (manual, idle, lifetime, shutdown, deleted).
            // The manager callback runs outside the request ALS, so pass the
            // attribution stamped on the row at creation.
            const row = await db.findBrowserSessionById(sessionId);
            const durationMs = row?.startedAt && row?.endedAt
              ? new Date(row.endedAt).getTime() - new Date(row.startedAt).getTime()
              : undefined;
            recordUsageEvent({
              tenantDbName: ctx.tenantDbName,
              tenantId: ctx.tenantId,
              projectId: ctx.projectId,
              service: 'browser',
              refKey: browser.key,
              status: 'success',
              latencyMs: durationMs,
              attribution: {
                userId: row?.userId ?? attribution.userId,
                apiTokenId: row?.apiTokenId ?? attribution.apiTokenId,
                actorType: row?.actorType ?? attribution.actorType,
              },
            });
            });
          } catch (err) {
            logger.warn('Failed to persist close metadata', {
              sessionId,
              error: err instanceof Error ? err.message : err,
            });
          } finally {
            await releaseOwnSessionLease();
          }
        },
      });

      await db.updateBrowserSession(sessionId, {
        status: 'idle',
        startedAt: new Date(),
        lastActivityAt: new Date(),
      });

      await persistEvent(ctx, sessionId, sessionKey, 'create', {
        status: 'success',
        data: { sessionKey, agentKey: input.agentKey },
      });

      const refreshed = await db.findBrowserSessionById(sessionId);
      return serializeSession(refreshed ?? created);
    } catch (err) {
      // This used to be persisted only to the DB row, never to the pod's own
      // logs -- diagnosing a live incident meant querying Mongo to find out a
      // session failed to open at all, with nothing in `oc logs` naming why.
      logger.error('Browser session failed to open', { error: err, sessionKey, tenantId: ctx.tenantId });
      // The manager session never opened, so onClose will not fire: the slot is given back here.
      await releaseOwnSessionLease();
      await db.updateBrowserSession(sessionId, {
        status: 'errored',
        errorMessage: err instanceof Error ? err.message : String(err),
        endedAt: new Date(),
      });
      // The manager session never opened, so onClose will not fire — this is
      // the session's only rollup event.
      recordUsageEvent({
        tenantDbName: ctx.tenantDbName,
        tenantId: ctx.tenantId,
        projectId: ctx.projectId,
        service: 'browser',
        refKey: browser.key,
        status: 'error',
        attribution: {
          userId: attribution.userId,
          apiTokenId: attribution.apiTokenId,
          actorType: attribution.actorType,
        },
      });
      throw err;
    }
  });
}

export async function listBrowserSessions(
  ctx: SessionContext,
  filters?: {
    status?: string;
    agentId?: string;
    browserId?: string;
    search?: string;
    createdFrom?: Date;
    createdTo?: Date;
    limit?: number;
  },
): Promise<BrowserSessionView[]> {
  return runWithTenantScope(ctx.tenantDbName, async (db) => {
    const records = await db.listBrowserSessions(ctx.tenantId, {
      projectId: ctx.projectId,
      ...filters,
    });
    return records.map(serializeSession);
  });
}

export async function getBrowserSession(
  ctx: SessionContext,
  sessionId: string,
): Promise<BrowserSessionView | null> {
  return runWithTenantScope(ctx.tenantDbName, async (db) => {
    const record = await db.findBrowserSessionById(sessionId);
    if (!canAccessSession(ctx, record)) return null;
    return serializeSession(record);
  });
}

export async function getBrowserSessionByKey(
  ctx: SessionContext,
  sessionKey: string,
): Promise<BrowserSessionView | null> {
  return runWithTenantScope(ctx.tenantDbName, async (db) => {
    const record = await db.findBrowserSessionByKey(ctx.tenantId, sessionKey, ctx.projectId);
    if (!canAccessSession(ctx, record)) return null;
    return serializeSession(record);
  });
}

async function loadSessionForKey(
  ctx: SessionContext,
  sessionKey: string,
): Promise<{ id: string; record: IBrowserSession }> {
  return runWithTenantScope(ctx.tenantDbName, async (db) => {
    const record = await db.findBrowserSessionByKey(ctx.tenantId, sessionKey, ctx.projectId);
    if (!canAccessSession(ctx, record)) throw new Error(`Browser session not found: ${sessionKey}`);
    return { id: String(record._id), record };
  });
}

/**
 * Like loadSessionForKey, but for entries that act on a live page: the parent
 * browser is re-read so that disabling a browser also ends the sessions that
 * were opened before it was disabled. Such a session is closed and the call is
 * refused with the same "is not active" message that session creation uses.
 */
async function loadActiveSessionForKey(
  ctx: SessionContext,
  sessionKey: string,
): Promise<{ id: string; record: IBrowserSession }> {
  await assertServiceEnabled({ tenantDbName: ctx.tenantDbName, tenantId: ctx.tenantId }, 'browser');
  const loaded = await loadSessionForKey(ctx, sessionKey);
  return runWithTenantScope(ctx.tenantDbName, async (db) => {
    const browser = await db.findBrowserById(loaded.record.browserId);
    if (browser && browser.status === 'active') return loaded;

    await browserManager.closeSession(sessionKey, 'manual').catch(() => false);
    await db
      .updateBrowserSession(loaded.id, { status: 'closed', endedAt: new Date() })
      .catch(() => undefined);
    throw new Error(`Browser ${browser?.key ?? loaded.record.browserId} is not active`);
  });
}

async function persistEvent(
  ctx: SessionContext,
  sessionId: string,
  sessionKey: string,
  type: BrowserActionType,
  payload: {
    status?: 'success' | 'error';
    url?: string;
    selector?: string;
    ref?: string;
    durationMs?: number;
    artifact?: BrowserArtifactRef;
    data?: Record<string, unknown>;
    errorMessage?: string;
  },
): Promise<BrowserSessionEventView> {
  return runWithTenantScope(ctx.tenantDbName, async (db) => {
    const sequence = (await db.countBrowserSessionEvents(sessionId)) + 1;
    const sanitizedUrl = sanitizePersistedUrl(payload.url);
    const event = await db.createBrowserSessionEvent({
      tenantId: ctx.tenantId,
      projectId: ctx.projectId,
      sessionId,
      sequence,
      type,
      status: payload.status,
      url: sanitizedUrl,
      selector: payload.selector,
      ref: payload.ref,
      durationMs: payload.durationMs,
      artifact: payload.artifact
        ? {
            bucketKey: payload.artifact.bucketKey,
            fileId: payload.artifact.fileId,
            objectKey: payload.artifact.objectKey,
            contentType: payload.artifact.contentType,
          }
        : undefined,
      data: payload.data,
      errorMessage: payload.errorMessage,
    });
    // Update parent session counters / activity (best-effort).
    await db
      .updateBrowserSession(sessionId, {
        eventCount: sequence,
        lastActivityAt: new Date(),
        currentUrl: sanitizedUrl,
      })
      .catch(() => undefined);
    return serializeEvent(event);
  });
}

export async function runBrowserAction(
  ctx: SessionContext,
  sessionKey: string,
  action: BrowserAction,
): Promise<BrowserActionResult> {
  // Look up the parent browser id so the router can use the browser's
  // assigned node. We accept a small cost of double-loading the session
  // record (here + inside the local handler) in exchange for keeping
  // routing decisions outside of browserManager.
  const { record } = await loadActiveSessionForKey(ctx, sessionKey);
  return routeInstanceCall(
    {
      entityType: 'browser',
      entityId: browserEntityId(ctx.tenantId, record.browserId),
      jobName: 'runAction',
    },
    { ctx, sessionKey, action } as unknown as QueuePayload,
    () => runBrowserActionLocal(ctx, sessionKey, action),
  );
}

export async function runBrowserActionLocal(
  ctx: SessionContext,
  sessionKey: string,
  action: BrowserAction,
): Promise<BrowserActionResult> {
  const { id } = await loadActiveSessionForKey(ctx, sessionKey);
  const start = Date.now();
  const result = await browserManager.runAction(sessionKey, action);
  const durationMs = Date.now() - start;

  await persistEvent(ctx, id, sessionKey, action.type as BrowserActionType, {
    status: result.ok ? 'success' : 'error',
    url: result.url,
    selector: 'selector' in action ? action.selector : undefined,
    ref: 'ref' in action ? action.ref : undefined,
    durationMs,
    // `resolvedTarget` is the durable half of what the action actually hit,
    // and stamping it here is what makes the event log a RECORDING rather
    // than just an audit trail: `recordBrowserFlow` reads these back into
    // replayable steps. The raw action is redacted as before; the target is
    // a role/name description, never a value.
    data: {
      ...redactAction(action),
      ...(result.resolvedTarget ? { resolvedTarget: result.resolvedTarget } : {}),
      ...(result.targetStrategy ? { targetStrategy: result.targetStrategy } : {}),
    },
    errorMessage: result.errorMessage,
  });

  return result;
}

export async function extractFromBrowser(
  ctx: SessionContext,
  sessionKey: string,
  input: BrowserExtractInput,
): Promise<BrowserExtractResult> {
  const { id } = await loadActiveSessionForKey(ctx, sessionKey);
  const start = Date.now();
  const result = await browserManager.extract(sessionKey, input);
  const durationMs = Date.now() - start;
  await persistEvent(ctx, id, sessionKey, 'extract', {
    status: result.ok ? 'success' : 'error',
    selector: input.selector,
    ref: input.ref,
    durationMs,
    data: { mode: input.mode ?? 'text', count: result.values.length },
    errorMessage: result.errorMessage,
  });
  return result;
}

/**
 * Find visible text and return a DURABLE target for each hit.
 *
 * The cheap alternative to another full snapshot once the caller knows what
 * it is looking for, and the way a discovery turn produces a target that can
 * be written into a flow step.
 */
export async function searchPageText(
  ctx: SessionContext,
  sessionKey: string,
  text: string,
  options: { limit?: number } = {},
): Promise<{ ok: boolean; matches: Array<{ text: string; target: unknown }>; errorMessage?: string }> {
  await loadActiveSessionForKey(ctx, sessionKey);
  return browserManager.findText(sessionKey, text, options);
}

/** Console messages, failed requests and the last dialog the session saw. */
export async function readSessionObservations(
  ctx: SessionContext,
  sessionKey: string,
): Promise<ReturnType<typeof browserManager.getObservations>> {
  await loadActiveSessionForKey(ctx, sessionKey);
  return browserManager.getObservations(sessionKey);
}

/**
 * Export the session's cookies + origin storage.
 *
 * This is the "sign in once" half of unattended automation: drive a login by
 * hand, export here, attach the result to the browser profile, and every run
 * afterwards starts authenticated.
 */
export async function exportSessionStorageState(
  ctx: SessionContext,
  sessionKey: string,
): Promise<Record<string, unknown>> {
  await loadActiveSessionForKey(ctx, sessionKey);
  return browserManager.exportStorageState(sessionKey);
}

export async function captureSnapshot(
  ctx: SessionContext,
  sessionKey: string,
): Promise<{ ariaSnapshot: string; url: string }> {
  const { id } = await loadActiveSessionForKey(ctx, sessionKey);
  const start = Date.now();
  const snapshot = await browserManager.captureAriaSnapshot(sessionKey);
  const url = browserManager.getLiveStatus(sessionKey)?.url ?? '';
  await persistEvent(ctx, id, sessionKey, 'snapshot', {
    status: 'success',
    url,
    durationMs: Date.now() - start,
    data: { length: snapshot.length },
  });
  return { ariaSnapshot: snapshot, url };
}

/**
 * Turn a snapshot `ref` into the durable target a step should store.
 *
 * The element list hands back a ref; a flow cannot keep one. For a named
 * element role+name is the answer, and for an unnamed one this is what finds
 * a real handle (a test id, an id, a structural path) instead of storing a
 * bare role that would match the first element of that kind on the page.
 */
export async function describeSessionElement(
  ctx: SessionContext,
  sessionKey: string,
  ref: string,
): Promise<{ target: BrowserTarget; path: string; tag: string; text?: string } | null> {
  await loadActiveSessionForKey(ctx, sessionKey);
  return browserManager.describeElement(sessionKey, ref);
}

/**
 * Capture a screenshot WITHOUT persisting it to a file bucket.
 * Useful for live UI polling – the UI converts the buffer to a data URL.
 */
export async function captureLiveScreenshot(
  ctx: SessionContext,
  sessionKey: string,
  input?: BrowserScreenshotInput,
): Promise<{ buffer: Buffer; contentType: string }> {
  await loadActiveSessionForKey(ctx, sessionKey);
  return browserManager.screenshot(sessionKey, input);
}

export async function captureScreenshot(
  ctx: SessionContext,
  sessionKey: string,
  input: BrowserScreenshotInput & { createdBy: string; bucketKeyOverride?: string } = { createdBy: 'system' },
): Promise<{ artifact: BrowserArtifactRef; eventId: string }> {
  const { id, record } = await loadActiveSessionForKey(ctx, sessionKey);
  const bucketKey =
    input.bucketKeyOverride ?? record.artifactBucketKey ?? getConfig().browser.defaultArtifactBucketKey;
  if (!bucketKey) {
    throw new Error('No artifact bucket configured for this session.');
  }

  const shot = await browserManager.screenshot(sessionKey, input);
  return persistScreenshotBuffer(ctx, id, sessionKey, bucketKey, shot, input);
}

/**
 * Store an already-captured screenshot in the artifact bucket, record the
 * event and move the session's lastScreenshot pointer. Split out so one
 * capture can serve both the persisted artifact and an inline image.
 */
async function persistScreenshotBuffer(
  ctx: SessionContext,
  id: string,
  sessionKey: string,
  bucketKey: string,
  shot: { buffer: Buffer; contentType: string },
  input: BrowserScreenshotInput & { createdBy: string },
): Promise<{ artifact: BrowserArtifactRef; eventId: string }> {
  const { buffer, contentType } = shot;
  const ext = contentType === 'image/jpeg' ? 'jpg' : 'png';
  const fileName = `${sessionKey}-${Date.now()}.${ext}`;
  const upload = await uploadFile(ctx.tenantDbName, ctx.tenantId, ctx.projectId ?? '', {
    bucketKey,
    fileName,
    contentType,
    data: buffer,
    convertToMarkdown: false,
    createdBy: input.createdBy,
    metadata: { sessionKey, kind: 'screenshot' },
  });

  const artifact: BrowserArtifactRef = {
    bucketKey,
    fileId: upload.record.id,
    objectKey: upload.record.key,
    contentType,
    url: `/api/client/v1/files/buckets/${bucketKey}/objects/${encodeURIComponent(upload.record.key)}/download`,
  };

  // Persist event + update lastScreenshot pointer on the session record.
  const event = await persistEvent(ctx, id, sessionKey, 'screenshot', {
    status: 'success',
    url: browserManager.getLiveStatus(sessionKey)?.url,
    artifact,
    data: { fullPage: input.fullPage ?? false, type: input.type ?? 'png' },
  });

  return runWithTenantScope(ctx.tenantDbName, async (db) => {
    await db
      .updateBrowserSession(id, {
        lastScreenshot: {
          bucketKey,
          fileId: upload.record.id,
          objectKey: upload.record.key,
          capturedAt: new Date(),
        },
      })
      .catch(() => undefined);

    return { artifact, eventId: event.id };
  });
}

/**
 * One screenshot as a ToolOutput: the image itself (so a model can look at it)
 * plus a short text line. It is saved to the artifact bucket only when
 * `persist` is true; a missing bucket then degrades to a note, never an error,
 * because the caller still has the image.
 */
export async function captureScreenshotOutput(
  ctx: SessionContext,
  sessionKey: string,
  input: BrowserScreenshotInput & { persist?: boolean; createdBy: string; bucketKeyOverride?: string },
): Promise<ToolOutput & { eventId?: string }> {
  const { id, record } = await loadSessionForKey(ctx, sessionKey);
  const shot = await browserManager.screenshot(sessionKey, input);
  const { buffer, contentType } = shot;
  const dims = imageDimensions(buffer, contentType);
  const url = browserManager.getLiveStatus(sessionKey)?.url ?? '';
  const fullPage = input.fullPage === true;

  let artifact: BrowserArtifactRef | undefined;
  let eventId: string | undefined;
  let note = '';
  if (input.persist === true) {
    const bucketKey =
      input.bucketKeyOverride ?? record.artifactBucketKey ?? getConfig().browser.defaultArtifactBucketKey;
    if (!bucketKey) {
      note = ' — not saved: no artifact bucket configured for this session';
    } else {
      try {
        ({ artifact, eventId } = await persistScreenshotBuffer(ctx, id, sessionKey, bucketKey, shot, input));
        note = ` — saved: ${artifact.url}`;
      } catch (err) {
        note = ` — not saved: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
  }

  const size = dims ? ` (${dims.width}x${dims.height}${fullPage ? ', full page' : ''})` : fullPage ? ' (full page)' : '';
  const text = `Screenshot of ${url || 'the page'}${size}${note}`;
  const out = toolOutput(
    [
      { type: 'text', text },
      {
        type: 'image',
        mimeType: contentType,
        data: buffer.toString('base64'),
        name: contentType === 'image/jpeg' ? 'screenshot.jpg' : 'screenshot.png',
        ...(dims ? { width: dims.width, height: dims.height } : {}),
      },
    ],
    {
      structuredContent: {
        url,
        ...(dims ? { width: dims.width, height: dims.height } : {}),
        fullPage,
        ...(artifact ? { artifact } : {}),
      },
    },
  );
  return eventId ? Object.assign(out, { eventId }) : out;
}

export async function exportSessionPdf(
  ctx: SessionContext,
  sessionKey: string,
  input: BrowserPdfInput & { createdBy: string; bucketKeyOverride?: string } = { createdBy: 'system' },
): Promise<{ artifact: BrowserArtifactRef; eventId: string }> {
  const { id, record } = await loadActiveSessionForKey(ctx, sessionKey);
  const bucketKey =
    input.bucketKeyOverride ?? record.artifactBucketKey ?? getConfig().browser.defaultArtifactBucketKey;
  if (!bucketKey) {
    throw new Error('No artifact bucket configured for this session.');
  }

  const { buffer, contentType } = await browserManager.pdf(sessionKey, input);
  const fileName = `${sessionKey}-${Date.now()}.pdf`;
  const upload = await uploadFile(ctx.tenantDbName, ctx.tenantId, ctx.projectId ?? '', {
    bucketKey,
    fileName,
    contentType,
    data: buffer,
    convertToMarkdown: false,
    createdBy: input.createdBy,
    metadata: { sessionKey, kind: 'pdf' },
  });

  const artifact: BrowserArtifactRef = {
    bucketKey,
    fileId: upload.record.id,
    objectKey: upload.record.key,
    contentType,
    url: `/api/client/v1/files/buckets/${bucketKey}/objects/${encodeURIComponent(upload.record.key)}/download`,
  };

  const event = await persistEvent(ctx, id, sessionKey, 'pdf', {
    status: 'success',
    artifact,
    url: browserManager.getLiveStatus(sessionKey)?.url,
    data: { ...input, createdBy: undefined, bucketKeyOverride: undefined } as Record<string, unknown>,
  });
  return { artifact, eventId: event.id };
}

export async function closeBrowserSession(
  ctx: SessionContext,
  sessionKey: string,
): Promise<{ closed: boolean }> {
  let id: string | null = null;
  try {
    const found = await loadSessionForKey(ctx, sessionKey);
    id = found.id;
  } catch {
    // Session not in DB – just close in manager (best-effort).
  }

  const closed = await browserManager.closeSession(sessionKey, 'manual');
  // Normally onClose gave the plan-limit slot back already; this covers a session the manager no longer holds.
  await releaseSessionLease(sessionKey);

  if (id) {
    await runWithTenantScope(ctx.tenantDbName, async (db) => {
      await db
        .updateBrowserSession(id, {
          status: 'closed',
          endedAt: new Date(),
        })
        .catch(() => undefined);
    });
  }
  return { closed };
}

export async function listBrowserSessionEvents(
  ctx: SessionContext,
  sessionId: string,
  options?: { limit?: number; skip?: number },
): Promise<BrowserSessionEventView[]> {
  return runWithTenantScope(ctx.tenantDbName, async (db) => {
    const session = await db.findBrowserSessionById(sessionId);
    if (!canAccessSession(ctx, session)) return [];
    const events = await db.listBrowserSessionEvents(sessionId, options);
    return events.map(serializeEvent);
  });
}

export async function deleteBrowserSession(
  ctx: SessionContext,
  sessionId: string,
): Promise<boolean> {
  return runWithTenantScope(ctx.tenantDbName, async (db) => {
    const session = await db.findBrowserSessionById(sessionId);
    if (!canAccessSession(ctx, session)) return false;
    // Best-effort: ensure manager-side session is closed first
    await browserManager.closeSession(session.sessionKey, 'deleted').catch(() => undefined);
    await releaseSessionLease(session.sessionKey);
    return db.deleteBrowserSession(sessionId);
  });
}

function redactAction(action: BrowserAction): Record<string, unknown> {
  const clone: Record<string, unknown> = { ...(action as unknown as Record<string, unknown>) };
  if (typeof clone.url === 'string') {
    clone.url = sanitizePersistedUrl(clone.url);
  }
  if ('text' in clone && typeof clone.text === 'string') {
    clone.text = redactTypedText(clone.text);
  }
  return clone;
}
