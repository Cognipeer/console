/**
 * Admission of the connector routes, /api/public/mcp/connect/:tenantId/:serverId/(message|sse).
 *
 * A client that cannot hold an API token (a connector that offers one custom header) carries the server's own header
 * secret there (`headerSecret.ts`). The URL names the workspace and the server, so everything is looked up inside ONE
 * tenant by the server's own id: two workspaces (or two servers) that chose the same value never meet, and no answer
 * depends on whether another workspace holds it. The header NAME is the one stored on the server (`exposure.headerAuth`),
 * read with the strict reader that fails closed; `Authorization` is never consulted here.
 *
 * `admitConnectorRequest` is the routes' `onRequest` hook (before the body is read). Per request, cheapest first:
 * well-formed ids, a short per-node memory of ids that matched nothing, the workspace (suspended or switched off: a
 * refusal), then ONE read of the server, ONE read of its secret document and two keyed digests, on every path that gets
 * this far (an unknown server, a server that does not take the channel and a missing header included, so that neither
 * the time nor the answer tells which part was wrong). Nothing found is cached: a revoke, a replace, a rename and
 * switching the setting off apply on the next request on every node.
 *
 * Every refusal is the same `401 {"error":"Invalid API token"}`; the reason goes to one throttled warning and, for a
 * known server, to a throttled audit row (at most one per server every 5 minutes). Failed attempts are counted per
 * address and per server and, once over their ceiling, answered 429. Only failures are counted and only failures are
 * refused by the ceilings: a request with the right secret is never turned away by them (it meets the public-endpoint
 * guards in the handler, like any public call). The address-wide request count that precedes the public slug routes does
 * not run before admission here (public-mcp.ts skips it on these routes): it counts every request, so a caller without
 * the secret could fill the bucket of an address and turn the right-secret requests of that address away.
 *
 * The presented value lives in a local variable for the digest compare. It is DELETED from the live request headers
 * (in place, never by reassigning `request.headers`) on every outcome. The request carries the admission result (names
 * and numbers: no value, no digest) and the handler may take the value once, from `takeConnectorSecret`, to scrub an
 * echo from the request log. Nothing here logs, throws or audits the value or a header bag.
 */

import type { FastifyReply, FastifyRequest } from 'fastify';
import { getConfig } from '@/lib/core/config';
import { createLogger } from '@/lib/core/logger';
import { getDatabase, runWithTenantScope } from '@/lib/database';
import type { IMcpServer, ITenant } from '@/lib/database';
import { isTenantSuspended } from '@/enterprise/tenant-access';
import { isServiceEnabled } from '@/lib/services/availability/serviceAvailability';
import { reachesTokenOnlyServer, resolveExposure } from '@/lib/services/mcp';
import { resolveHeaderAuth } from '@/lib/services/mcp/headerAuth';
import {
  getHeaderSecretStatus,
  verifyHeaderSecret,
  writeHeaderSecretAudit,
  type HeaderSecretDeniedReason,
  type HeaderSecretSource,
  type HeaderSecretTarget,
} from '@/lib/services/mcp/headerSecret';
import { clientAddressBucket } from '@/lib/services/mcp/publicGuard';
import { checkSharedRateLimit } from '@/lib/services/auth/sharedRateCounter';
import { getClientIp } from './fastify-utils';

const logger = createLogger('api:mcp-connector');

// ── Numbers ────────────────────────────────────────────────────────────────

/** Failed attempts one client address may make per minute, across every connector URL. */
export const CONNECTOR_FAILURES_PER_ADDRESS_PER_MINUTE = 20;
/** Failed attempts one server may see per minute, from all addresses together. */
export const CONNECTOR_FAILURES_PER_SERVER_PER_MINUTE = 60;
/** An id pair that matched nothing is remembered this long (per node, misses only). */
export const CONNECTOR_UNKNOWN_ID_TTL_MS = 60_000;
/** The tenant record is remembered this long. */
const TENANT_TTL_MS = 60_000;
/** At most one refusal audit row per server in this window. */
export const CONNECTOR_DENIED_AUDIT_INTERVAL_MS = 5 * 60_000;
/** At most one warning per tenant, server and reason in this window. */
const REFUSAL_LOG_INTERVAL_MS = 30_000;
const MAX_TRACKED = 5_000;
const WINDOW_SECONDS = 60;
const UNAVAILABLE_RETRY_AFTER_SECONDS = 30;
const LOGGED_NAME_MAX = 64;
const IP_MAX_CHARS = 64;

// ── Answers ────────────────────────────────────────────────────────────────

/** The one answer to every refusal. Byte-identical to the generic 401 of the API-token path. */
export const CONNECTOR_REFUSAL_BODY: Readonly<{ error: string }> = Object.freeze({ error: 'Invalid API token' });

/** Sends the one refusal. */
export function sendConnectorRefusal(reply: FastifyReply): FastifyReply {
  return reply.code(401).send(CONNECTOR_REFUSAL_BODY);
}

// ── What a request carries once it is admitted ─────────────────────────────

export interface ConnectorAdmission {
  tenant: ITenant;
  server: IMcpServer;
  /** Lower-case name of the header the secret arrived in. */
  headerName: string;
  /** The generation of the secret that matched (the previous one's during an overlap). */
  generation: number;
  source: HeaderSecretSource;
  /** True when the OLD secret of an overlap matched. */
  previous: boolean;
  /**
   * The principal an SSE session is bound to. It names the server and the secret that matched, so a session never
   * outlives a replace or a revoke: see `connectorSessionPrincipal`.
   */
  principal: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** The tenant, server and secret generation a connector request was admitted on (mcpConnectorAdmission.ts). */
    connectorAdmission?: ConnectorAdmission;
  }
}

/**
 * The SSE principal of a session opened with a secret. Besides the server and the generation it holds the time the
 * secret document currently in force was written: the generation counter starts again at 1 after a revoke and a new
 * secret, so the generation alone could match a session of the secret before. Sessions are therefore dead after a
 * replace (the generation or the time changes) and after a revoke and re-set (the time changes).
 */
export function connectorSessionPrincipal(serverId: string, generation: number, setAtMs?: number): string {
  return `secret:${serverId}:${generation}${setAtMs === undefined ? '' : `:${setAtMs}`}`;
}

/** The value a request presented, kept only until the handler takes it (never on the request object itself). */
const presentedSecrets = new WeakMap<FastifyRequest, string>();

/** The presented secret, once, for the request log's scrub. Returns undefined when it was already taken or never set. */
export function takeConnectorSecret(request: FastifyRequest): string | undefined {
  const value = presentedSecrets.get(request);
  presentedSecrets.delete(request);
  return value;
}

// ── Per-node memory ────────────────────────────────────────────────────────

/** A bounded map whose entries expire; the oldest entry goes first when it is full. */
class ExpiringMap<V> {
  private readonly entries = new Map<string, { value: V; expiresAt: number }>();

  constructor(private readonly maxEntries: number, private readonly ttlMs: number) {}

  get(key: string, now = Date.now()): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: V, now = Date.now()): void {
    this.entries.delete(key);
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, { value, expiresAt: now + this.ttlMs });
  }

  clear(): void {
    this.entries.clear();
  }
}

/** Id pairs (tenant, server) that matched nothing. Only misses are remembered. */
const unknownIds = new ExpiringMap<true>(MAX_TRACKED, CONNECTOR_UNKNOWN_ID_TTL_MS);
const tenants = new ExpiringMap<ITenant>(1_000, TENANT_TTL_MS);
/** When a refusal was last written to the log, by tenant, server and reason. */
const lastLogged = new Map<string, number>();
/** Refusals per server since the last audit row, and when that row was written. */
const auditState = new Map<string, { lastWrittenAt: number; pending: number }>();

/** Test seam: forget what this module remembers. */
export function resetConnectorAdmissionForTests(): void {
  unknownIds.clear();
  tenants.clear();
  lastLogged.clear();
  auditState.clear();
}

// ── Reading the request ────────────────────────────────────────────────────

const TENANT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SERVER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const OBJECT_ID_RE = /^[a-f0-9]{24}$/;

interface Attempt {
  tenantId: string;
  serverId: string;
  wellFormed: boolean;
  /** The address the failure counters use. */
  address: string;
  ip: string;
}

function attemptOf(request: FastifyRequest): Attempt {
  const params = (request.params ?? {}) as { tenantId?: unknown; serverId?: unknown };
  const tenantId = typeof params.tenantId === 'string' ? params.tenantId : '';
  const serverId = typeof params.serverId === 'string' ? params.serverId : '';
  const mongo = getConfig().database.provider === 'mongodb';
  const wellFormed = TENANT_ID_RE.test(tenantId)
    && SERVER_ID_RE.test(serverId)
    && (!mongo || (OBJECT_ID_RE.test(tenantId) && OBJECT_ID_RE.test(serverId)));
  const ip = getClientIp(request);
  return { tenantId, serverId, wellFormed, address: clientAddressBucket(ip), ip: ip.slice(0, IP_MAX_CHARS) };
}

/** Does this request address an SSE session (opening one, or a message into one)? Only then is a session principal needed. */
function addressesSession(request: FastifyRequest): boolean {
  if (request.method === 'GET') return true;
  const raw = (request.query as { sessionId?: unknown } | undefined)?.sessionId;
  return raw !== undefined && raw !== '';
}

// ── The decision ───────────────────────────────────────────────────────────

/** Why a request was refused. Reaches the audit row and one throttled warning, never the caller. */
type RefusalReason = HeaderSecretDeniedReason | 'malformed' | 'unknown_server' | 'unknown_tenant' | 'tenant_unavailable';

type AuditedReason = Exclude<HeaderSecretDeniedReason, 'rate_limited'>;
const AUDITED: ReadonlySet<string> = new Set<AuditedReason>(['missing', 'mismatch', 'no_secret', 'disabled', 'unsupported']);

type Decision =
  | { ok: true; admission: ConnectorAdmission; secret: string }
  | { ok: false; reason: RefusalReason; tenant?: ITenant; server?: IMcpServer; headerName?: string };

async function findTenant(tenantId: string): Promise<ITenant | null> {
  const cached = tenants.get(tenantId);
  if (cached) return cached;
  const db = await getDatabase();
  // A failed lookup is an error (503), not a miss: it must not be remembered as "no such workspace".
  const tenant = await db.findTenantById(tenantId);
  if (tenant?.dbName) tenants.set(tenantId, tenant);
  return tenant ?? null;
}

/** Why a server that exists does not take the channel, or null when it does. */
function refusalOfServer(server: IMcpServer): 'disabled' | 'unsupported' | null {
  if (server.status !== 'active') return 'disabled';
  if (!resolveHeaderAuth(server.exposure)) return 'disabled';
  // An agent's own server is used inside that agent only; a public server has its public URL.
  if (server.owner) return 'unsupported';
  if (resolveExposure(server).accessMode === 'public') return 'unsupported';
  return null;
}

async function decide(request: FastifyRequest, attempt: Attempt, noteHeaderName: (name: string) => void): Promise<Decision> {
  if (!attempt.wellFormed) return { ok: false, reason: 'malformed' };
  const { tenantId, serverId } = attempt;
  const missKey = `${tenantId}:${serverId}`;
  if (unknownIds.get(missKey)) return { ok: false, reason: 'unknown_server' };

  const tenant = await findTenant(tenantId);
  if (!tenant?.dbName) {
    unknownIds.set(missKey, true);
    return { ok: false, reason: 'unknown_tenant' };
  }
  const canonicalTenantId = String(tenant._id);
  // Not remembered as a miss: the endpoint works again as soon as the workspace is reactivated or the service is on.
  if (isTenantSuspended(canonicalTenantId)) return { ok: false, reason: 'tenant_unavailable' };
  if (!(await isServiceEnabled({ tenantId: canonicalTenantId }, 'mcp'))) return { ok: false, reason: 'tenant_unavailable' };

  return runWithTenantScope(tenant.dbName, async (scoped): Promise<Decision> => {
    const found = await scoped.findMcpServerById(serverId);
    const server = found && String(found.tenantId) === canonicalTenantId ? found : null;
    const ref = { tenantId: canonicalTenantId, serverId: server ? String(server._id) : serverId };

    // The header's name is the server's own. It is known only now, so the value has sat under an unknown name until here.
    const config = server ? resolveHeaderAuth(server.exposure) : null;
    const headerName = config?.headerName.toLowerCase();
    if (headerName) noteHeaderName(headerName);
    const raw = headerName ? request.headers[headerName] : undefined;
    const presented = typeof raw === 'string' && raw !== '' ? raw : undefined;

    // The same read and the same two digests whatever is wrong (a decoy stands in for what is absent).
    const verdict = await verifyHeaderSecret(scoped, ref, presented);

    if (!server) {
      unknownIds.set(missKey, true);
      return { ok: false, reason: 'unknown_server' };
    }
    const base = { tenant, server, ...(headerName ? { headerName } : {}) };
    const refused = refusalOfServer(server);
    if (refused) return { ok: false, reason: refused, ...base };
    if (presented === undefined) return { ok: false, reason: 'missing', ...base };
    if (!verdict.ok) return { ok: false, reason: verdict.reason === 'mismatch' ? 'mismatch' : 'no_secret', ...base };
    // A browser or a sandbox is served with a token only: the secret never reaches a tool that runs code for a person.
    if (await reachesTokenOnlyServer(scoped, server)) return { ok: false, reason: 'unsupported', ...base };

    let principal = connectorSessionPrincipal(ref.serverId, verdict.generation);
    if (addressesSession(request)) {
      // The generation counter restarts after a revoke, so a session also names when the secret now in force was
      // written. Read after the verdict: if a replace or revoke slipped in between, the request is refused.
      const status = await getHeaderSecretStatus(scoped, ref);
      const inForce = verdict.previous ? verdict.generation + 1 : verdict.generation;
      const writtenAt = status.setAt ? Date.parse(status.setAt) : Number.NaN;
      if (!status.set || status.generation !== inForce || !Number.isFinite(writtenAt)) {
        return { ok: false, reason: 'mismatch', ...base };
      }
      principal = connectorSessionPrincipal(ref.serverId, verdict.generation, writtenAt);
    }
    return {
      ok: true,
      secret: presented,
      admission: {
        tenant,
        server,
        headerName: headerName as string,
        generation: verdict.generation,
        source: verdict.source,
        previous: verdict.previous,
        principal,
      },
    };
  });
}

// ── Refusals ───────────────────────────────────────────────────────────────

/**
 * Counts one failed attempt, first on the client address and, when that is not yet over, on the server. True (with the
 * wait) when a ceiling is exceeded. Both counters are keyed on the ids of the URL, which passed the format guard, so
 * an unknown server is counted exactly like a known one.
 */
async function countFailure(attempt: Attempt): Promise<{ retryAfterSeconds: number } | null> {
  const config = { windowSeconds: WINDOW_SECONDS };
  const address = await checkSharedRateLimit(`mcp-connector-fail:addr:${attempt.address}`, {
    ...config,
    maxAttempts: CONNECTOR_FAILURES_PER_ADDRESS_PER_MINUTE,
  });
  if (!address.allowed) return { retryAfterSeconds: address.retryAfterSeconds };
  const key = attempt.wellFormed ? `${attempt.tenantId}:${attempt.serverId}` : 'malformed';
  const endpoint = await checkSharedRateLimit(`mcp-connector-fail:server:${key}`, {
    ...config,
    maxAttempts: CONNECTOR_FAILURES_PER_SERVER_PER_MINUTE,
  });
  return endpoint.allowed ? null : { retryAfterSeconds: endpoint.retryAfterSeconds };
}

/** One warning per tenant, server and reason every 30 seconds: ids, the header NAME and the reason, nothing else. */
function warnRefusal(attempt: Attempt, reason: string, headerName: string | undefined): void {
  const key = `${attempt.wellFormed ? `${attempt.tenantId}|${attempt.serverId}` : 'malformed'}|${reason}`;
  const now = Date.now();
  const last = lastLogged.get(key);
  if (last !== undefined && now - last < REFUSAL_LOG_INTERVAL_MS) return;
  if (lastLogged.size >= MAX_TRACKED) lastLogged.clear();
  lastLogged.set(key, now);
  logger.warn('MCP connector request refused', {
    ...(attempt.wellFormed ? { tenantId: attempt.tenantId, serverId: attempt.serverId } : {}),
    ...(headerName ? { headerName: headerName.slice(0, LOGGED_NAME_MAX) } : {}),
    reason,
  });
}

/** Writes the refusal audit row of a known server, at most once per server every 5 minutes. Never throws, never waited for. */
function auditRefusal(attempt: Attempt, tenant: ITenant, server: IMcpServer, reason: HeaderSecretDeniedReason): void {
  const key = `${String(tenant._id)}:${String(server._id)}`;
  const now = Date.now();
  const state = auditState.get(key) ?? { lastWrittenAt: 0, pending: 0 };
  state.pending += 1;
  if (state.lastWrittenAt > 0 && now - state.lastWrittenAt < CONNECTOR_DENIED_AUDIT_INTERVAL_MS) {
    auditState.set(key, state);
    return;
  }
  if (!auditState.has(key) && auditState.size >= MAX_TRACKED) auditState.clear();
  const attempts = state.pending;
  auditState.set(key, { lastWrittenAt: now, pending: 0 });
  const target: HeaderSecretTarget = {
    tenantId: String(tenant._id),
    serverId: String(server._id),
    tenantDbName: tenant.dbName as string,
    serverKey: server.key,
    ...(server.projectId ? { projectId: server.projectId } : {}),
  };
  void writeHeaderSecretAudit(target.tenantDbName, target, { kind: 'denied', reason, attempts, ip: attempt.ip })
    .catch((error: unknown) => {
      logger.warn('MCP connector refusal could not be audited', { error: error instanceof Error ? error.message : String(error) });
    });
}

async function refuse(
  reply: FastifyReply,
  attempt: Attempt,
  decision: Extract<Decision, { ok: false }>,
): Promise<FastifyReply> {
  let limited: { retryAfterSeconds: number } | null = null;
  try {
    limited = await countFailure(attempt);
  } catch (error) {
    // A counter that cannot be reached never changes the answer.
    logger.warn('MCP connector failure counter unavailable', { error: error instanceof Error ? error.message : String(error) });
  }
  warnRefusal(attempt, limited ? 'rate_limited' : decision.reason, decision.headerName);
  if (decision.tenant && decision.server) {
    const reason: HeaderSecretDeniedReason | null = limited
      ? 'rate_limited'
      : AUDITED.has(decision.reason) ? (decision.reason as HeaderSecretDeniedReason) : null;
    if (reason) auditRefusal(attempt, decision.tenant, decision.server, reason);
  }
  if (limited) {
    return reply
      .code(429)
      .header('Retry-After', String(Math.max(1, limited.retryAfterSeconds)))
      .send({ error: 'Rate limit exceeded' });
  }
  return sendConnectorRefusal(reply);
}

// ── The hook ───────────────────────────────────────────────────────────────

/**
 * `onRequest` of the connector routes. Admits the request (and leaves `request.connectorAdmission` for the handler) or
 * answers it: 401 for every refusal, 429 once a failure ceiling is over, 503 when the lookup itself failed. The header
 * the secret came in is deleted from the live headers as soon as the decision is made, on every outcome and before
 * any reply is built, so no later hook (a refusal's `onSend` included) and no handler finds it.
 */
export async function admitConnectorRequest(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | undefined> {
  const attempt = attemptOf(request);
  let headerName: string | undefined;
  let decision: Decision;
  try {
    decision = await decide(request, attempt, (name) => { headerName = name; });
  } catch (error) {
    dropSecretHeader(request, headerName);
    return unavailable(reply, error);
  }
  dropSecretHeader(request, headerName);
  try {
    if (!decision.ok) return await refuse(reply, attempt, decision);
    request.connectorAdmission = decision.admission;
    presentedSecrets.set(request, decision.secret);
    return undefined;
  } catch (error) {
    return unavailable(reply, error);
  }
}

/** The answer when the lookup itself failed. Never the error object: only its message, which holds neither a value nor a digest. */
function unavailable(reply: FastifyReply, error: unknown): FastifyReply {
  logger.error('MCP connector admission failed', { error: error instanceof Error ? error.message : String(error) });
  return reply.code(503).header('Retry-After', String(UNAVAILABLE_RETRY_AFTER_SECONDS)).send({ error: 'Service unavailable' });
}

/** Deletes the header the secret came in. In place: assigning a new object to `request.headers` would make Fastify merge the original header back in. */
function dropSecretHeader(request: FastifyRequest, headerName: string | undefined): void {
  if (!headerName) return;
  delete request.headers[headerName];
}
