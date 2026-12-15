/**
 * Which workload identity providers may get Console access tokens through an API token, and on what terms: the trust
 * half of Console's authorization server for workload authorization grants (`workloadAuthorizationServer.ts`).
 *
 * An administrator sets it on an API token. The token itself is the permission boundary: an agent that exchanges an
 * accepted grant acts exactly as the token would (its owner, project, scope, MCP server and network restrictions, its
 * expiry), without the token's secret ever leaving Console. Revoking the token or switching the trust off ends every
 * access token issued through it on the next call.
 *
 *   issuer        the `iss` of the grants, compared exactly (an https URL without query or fragment)
 *   keys          where the issuer's public keys come from: its discovery document (`<iss>/.well-known/openid-
 *                 configuration`, then RFC 8414) and the `jwks_uri` it names, a key set URL, or a PEM public key
 *   algorithms    the signature algorithms accepted (ES256, RS256; never a shared secret)
 *   tenant        the value the `tenant` claim must carry, for an issuer shared by many organisations (Claude Tag:
 *                 your Claude organisation id)
 *   audTenant     the value the `aud_tenant` claim must carry
 *   subjects      the agents (`sub`) accepted: exact values, or prefixes ending with `*`; none listed = every agent
 *   allowAnyAgent an explicit "yes" to a trust that pins nothing (no tenant, no aud_tenant, no subject): every agent
 *                 the issuer signs for may use the token. Refused without it, since an issuer shared by many
 *                 organisations (Claude in Slack) would let all of them in
 *   scopes        the parts of the client API the agent may call, narrowing the token further: `<area>` (e.g. `mcp`,
 *                 `agents`, `a2a`) is `/api/client/v1/<area>/...`, `<area>:<key>` (e.g. `mcp:crm`) is
 *                 `/api/client/v1/<area>/<key>/...`; none listed = the token's own permissions decide. A grant may
 *                 ask for fewer, never more, and the client API refuses a call outside the scope it was granted
 *   lifetimes     of the access token Console issues, and the longest life a grant may claim (`exp - iat`)
 *   single use    each grant (`jti`) is accepted once (across the cluster with a shared cache; per node without one)
 *
 * Any change to a trust ends the access tokens issued through it (they carry its revision, `workloadTrustRevision`).
 *
 * Where it lives: one document per token in the tenant's `iam_meta` store (`workload_trust:<tokenId>`), the same on
 * MongoDB, SQLite and Postgres, with no table of its own. Nothing secret is stored: issuer, URLs and public keys only.
 * The token endpoint reads all of a workspace's trusts through a 10 second per-process cache that a local write
 * drops at once (other nodes converge within the TTL, like every other IAM setting).
 */

import { createHash } from 'node:crypto';
import { runWithTenantScope } from '@/lib/database';
import { createLogger } from '@/lib/core/logger';
import { isAcceptableJwksUrl } from './identityAssertion';

const logger = createLogger('iam:workload-trust');

const COLLECTION = 'iam_meta' as const;
const ID_PREFIX = 'workload_trust:';
const SCHEMA_VERSION = 1;
const CACHE_TTL_MS = 10_000;
const MAX_CACHED_TENANTS = 2_000;
const MAX_TRUSTS_READ = 1_000;

export const WORKLOAD_TRUST_ALGORITHMS = ['ES256', 'RS256'] as const;
export type WorkloadTrustAlgorithm = (typeof WORKLOAD_TRUST_ALGORITHMS)[number];
export type WorkloadKeySource = 'discovery' | 'jwks_url' | 'pem';

export const DEFAULT_ACCESS_TOKEN_LIFETIME_SECONDS = 600;
export const MIN_ACCESS_TOKEN_LIFETIME_SECONDS = 60;
export const MAX_ACCESS_TOKEN_LIFETIME_SECONDS = 3600;
export const DEFAULT_MAX_GRANT_LIFETIME_SECONDS = 900;
export const MAX_GRANT_LIFETIME_SECONDS = 3600;
export const DEFAULT_WORKLOAD_CLOCK_SKEW_SECONDS = 60;
export const MAX_WORKLOAD_CLOCK_SKEW_SECONDS = 300;

const MAX_ISSUER_LENGTH = 512;
const MAX_CLAIM_VALUE_LENGTH = 256;
const MAX_SUBJECTS = 50;
const MAX_SUBJECT_LENGTH = 512;
const MAX_SCOPES = 50;
const MAX_SCOPE_LENGTH = 128;
const MAX_PEM_LENGTH = 16 * 1024;
/**
 * The parts of the client API a scope can name (the first path segment under `/api/client/v1`). A scope word outside
 * this list restricts nothing (an agent's `openid` is no area of Console), and a trust may not list one.
 */
export const WORKLOAD_SCOPE_AREAS = [
  'a2a', 'agents', 'analytics', 'audio', 'audit', 'automations', 'batches', 'browser', 'budgets', 'chat', 'config',
  'crawler', 'decisions', 'embeddings', 'evaluation', 'files', 'flows', 'guardrails', 'images', 'license', 'mcp',
  'members', 'memory', 'messages', 'models', 'moderations', 'monitoring', 'ocr', 'ocr-jobs', 'pii', 'projects',
  'prompts', 'providers', 'rag', 'realtime', 'redteam', 'rerank', 'rerankers', 'responses', 'sandbox', 'spend',
  'tools', 'traces', 'tracing', 'users', 'vector', 'webhooks', 'websearch',
] as const;
const SCOPE_AREAS = new Set<string>(WORKLOAD_SCOPE_AREAS);
/** `<area>` or `<area>:<key>`. */
const AREA_SCOPE = /^([a-z][a-z0-9-]*)(?::([A-Za-z0-9._~-]{1,128}))?$/;
const CLIENT_API_ROOT = '/api/client/v1';

export interface WorkloadTrustConfig {
  enabled: boolean;
  issuer: string;
  keys: { source: WorkloadKeySource; jwksUrl?: string; pem?: string };
  algorithms: WorkloadTrustAlgorithm[];
  tenant?: string;
  audTenant?: string;
  subjects: string[];
  /** Every agent of the issuer, explicitly (a trust that pins nothing is refused without it). */
  allowAnyAgent: boolean;
  scopes: string[];
  accessTokenLifetimeSeconds: number;
  maxGrantLifetimeSeconds: number;
  clockSkewSeconds: number;
  requireSingleUse: boolean;
}

export interface StoredWorkloadTrust {
  tokenId: string;
  config: WorkloadTrustConfig;
  createdAt: string;
  updatedAt: string;
  updatedBy: string;
}

/** What a screen sees: everything (nothing here is secret). */
export type WorkloadTrustView = StoredWorkloadTrust['config'] & {
  tokenId: string;
  createdAt: string;
  updatedAt: string;
  updatedBy: string;
};

export interface WorkloadTrustProblem {
  field: string;
  message: string;
}

export type WorkloadTrustInputResult =
  | { ok: true; config: WorkloadTrustConfig }
  | { ok: false; problems: WorkloadTrustProblem[] };

const TOP_LEVEL_KEYS = new Set([
  'enabled', 'issuer', 'keys', 'algorithms', 'tenant', 'audTenant', 'subjects', 'allowAnyAgent', 'scopes',
  'accessTokenLifetimeSeconds', 'maxGrantLifetimeSeconds', 'clockSkewSeconds', 'requireSingleUse',
]);
const KEY_KEYS = new Set(['source', 'jwksUrl', 'pem']);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Whether `value` is an issuer identifier a grant may name: https (plain http only inside the network), no query, fragment or credentials. */
export function isAcceptableWorkloadIssuer(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ISSUER_LENGTH || value !== value.trim()) return false;
  if (!isAcceptableJwksUrl(value)) return false;
  const url = new URL(value);
  return !url.search && !url.hash && !value.includes('?') && !value.includes('#');
}

/** Whether `subject` is accepted by the list (exact values, or prefixes ending with `*`); an empty list accepts every subject. */
export function workloadSubjectAllowed(subjects: readonly string[], subject: string): boolean {
  if (subjects.length === 0) return true;
  return subjects.some((pattern) => (pattern.endsWith('*') ? subject.startsWith(pattern.slice(0, -1)) : subject === pattern));
}

function intIn(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function optionalClaimValue(value: unknown, field: string, problems: WorkloadTrustProblem[]): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.trim() === '' || value.length > MAX_CLAIM_VALUE_LENGTH) {
    problems.push({ field, message: `${field} must be a text of at most ${MAX_CLAIM_VALUE_LENGTH} characters` });
    return undefined;
  }
  return value.trim();
}

function stringList(value: unknown, field: string, max: number, problems: WorkloadTrustProblem[], check: (entry: string) => string | null): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > max) {
    problems.push({ field, message: `${field} must be a list of at most ${max}` });
    return [];
  }
  const out: string[] = [];
  for (const raw of value) {
    const entry = typeof raw === 'string' ? raw.trim() : '';
    const problem = entry ? check(entry) : `Every entry of ${field} must be a non-empty text`;
    if (problem) {
      problems.push({ field, message: problem });
      continue;
    }
    if (!out.includes(entry)) out.push(entry);
  }
  return out;
}

/** Turn a request body into a configuration (create or replace). */
export function parseWorkloadTrustInput(body: unknown): WorkloadTrustInputResult {
  if (!isRecord(body)) return { ok: false, problems: [{ field: '', message: 'The request body must be an object' }] };
  const problems: WorkloadTrustProblem[] = Object.keys(body)
    .filter((key) => !TOP_LEVEL_KEYS.has(key))
    .map((key) => ({ field: key, message: `Unknown setting "${key}"` }));

  if (body.enabled !== undefined && typeof body.enabled !== 'boolean') problems.push({ field: 'enabled', message: 'enabled must be true or false' });

  const issuer = typeof body.issuer === 'string' ? body.issuer.trim() : '';
  if (!isAcceptableWorkloadIssuer(issuer)) {
    problems.push({ field: 'issuer', message: 'The issuer must be an https URL without query or fragment (plain http only inside your network)' });
  }

  const keysIn = body.keys === undefined ? { source: 'discovery' } : body.keys;
  let keys: WorkloadTrustConfig['keys'] = { source: 'discovery' };
  if (!isRecord(keysIn)) {
    problems.push({ field: 'keys', message: 'keys must be an object' });
  } else {
    for (const key of Object.keys(keysIn).filter((k) => !KEY_KEYS.has(k))) problems.push({ field: `keys.${key}`, message: `Unknown setting "keys.${key}"` });
    const source = keysIn.source ?? 'discovery';
    if (source === 'discovery') {
      keys = { source: 'discovery' };
    } else if (source === 'jwks_url') {
      if (!isAcceptableJwksUrl(keysIn.jwksUrl)) {
        problems.push({ field: 'keys.jwksUrl', message: 'The key set address must be an https URL (plain http only inside your network)' });
      } else {
        keys = { source: 'jwks_url', jwksUrl: keysIn.jwksUrl };
      }
    } else if (source === 'pem') {
      const pem = typeof keysIn.pem === 'string' ? keysIn.pem.trim() : '';
      if (!pem || pem.length > MAX_PEM_LENGTH) {
        problems.push({ field: 'keys.pem', message: 'The public key must be a PEM text' });
      } else if (/PRIVATE KEY/.test(pem)) {
        problems.push({ field: 'keys.pem', message: 'That is a private key. Provide the PUBLIC key (or certificate) of the issuer' });
      } else if (!/-----BEGIN (PUBLIC KEY|CERTIFICATE)-----/.test(pem)) {
        problems.push({ field: 'keys.pem', message: 'The public key must be a PEM "PUBLIC KEY" or "CERTIFICATE"' });
      } else {
        keys = { source: 'pem', pem };
      }
    } else {
      problems.push({ field: 'keys.source', message: 'keys.source must be discovery, jwks_url or pem' });
    }
  }

  let algorithms: WorkloadTrustAlgorithm[] = [...WORKLOAD_TRUST_ALGORITHMS];
  if (body.algorithms !== undefined) {
    if (!Array.isArray(body.algorithms) || body.algorithms.length === 0
      || body.algorithms.some((a) => !(WORKLOAD_TRUST_ALGORITHMS as readonly unknown[]).includes(a))) {
      problems.push({ field: 'algorithms', message: `Algorithms must be a non-empty list of ${WORKLOAD_TRUST_ALGORITHMS.join(', ')}` });
    } else {
      algorithms = [...new Set(body.algorithms as WorkloadTrustAlgorithm[])];
    }
  }

  const tenant = optionalClaimValue(body.tenant, 'tenant', problems);
  const audTenant = optionalClaimValue(body.audTenant, 'audTenant', problems);

  const subjects = stringList(body.subjects, 'subjects', MAX_SUBJECTS, problems, (entry) => {
    if (entry.length > MAX_SUBJECT_LENGTH) return `A subject must be at most ${MAX_SUBJECT_LENGTH} characters`;
    if (entry.indexOf('*') !== -1 && entry.indexOf('*') !== entry.length - 1) return 'A subject may only end with "*" (a prefix); "*" elsewhere is not a pattern';
    if (entry === '*') return 'Leave the list empty to accept every agent of the issuer';
    return null;
  });
  if (body.allowAnyAgent !== undefined && typeof body.allowAnyAgent !== 'boolean') {
    problems.push({ field: 'allowAnyAgent', message: 'allowAnyAgent must be true or false' });
  }
  const allowAnyAgent = body.allowAnyAgent === true;
  const scopes = stringList(body.scopes, 'scopes', MAX_SCOPES, problems, (entry) =>
    entry.length > MAX_SCOPE_LENGTH || areaOfScope(entry) === null
      ? `"${entry.slice(0, 40)}" is not a scope Console grants: use an area of the client API (${WORKLOAD_SCOPE_AREAS.slice(0, 6).join(', ')}, …) or <area>:<key>, e.g. mcp:crm`
      : null);

  const accessTokenLifetimeSeconds = body.accessTokenLifetimeSeconds ?? DEFAULT_ACCESS_TOKEN_LIFETIME_SECONDS;
  if (!intIn(accessTokenLifetimeSeconds, MIN_ACCESS_TOKEN_LIFETIME_SECONDS, MAX_ACCESS_TOKEN_LIFETIME_SECONDS)) {
    problems.push({ field: 'accessTokenLifetimeSeconds', message: `The access token lifetime must be a whole number of seconds between ${MIN_ACCESS_TOKEN_LIFETIME_SECONDS} and ${MAX_ACCESS_TOKEN_LIFETIME_SECONDS}` });
  }
  const maxGrantLifetimeSeconds = body.maxGrantLifetimeSeconds ?? DEFAULT_MAX_GRANT_LIFETIME_SECONDS;
  if (!intIn(maxGrantLifetimeSeconds, 1, MAX_GRANT_LIFETIME_SECONDS)) {
    problems.push({ field: 'maxGrantLifetimeSeconds', message: `The longest grant lifetime must be a whole number of seconds between 1 and ${MAX_GRANT_LIFETIME_SECONDS}` });
  }
  const clockSkewSeconds = body.clockSkewSeconds ?? DEFAULT_WORKLOAD_CLOCK_SKEW_SECONDS;
  if (!intIn(clockSkewSeconds, 0, MAX_WORKLOAD_CLOCK_SKEW_SECONDS)) {
    problems.push({ field: 'clockSkewSeconds', message: `The clock skew must be a whole number of seconds between 0 and ${MAX_WORKLOAD_CLOCK_SKEW_SECONDS}` });
  }
  if (body.requireSingleUse !== undefined && typeof body.requireSingleUse !== 'boolean') {
    problems.push({ field: 'requireSingleUse', message: 'requireSingleUse must be true or false' });
  }

  // An issuer may sign for many organisations: a switched-on trust that pins nothing says so explicitly.
  if (body.enabled !== false && !allowAnyAgent && !workloadTrustIsPinned({ tenant, audTenant, subjects })) {
    problems.push({
      field: 'subjects',
      message: 'Pin the agents this token is for (a tenant claim, an aud_tenant claim or at least one allowed agent), '
        + 'or confirm that every agent of this issuer may use it (allowAnyAgent). An issuer that signs for many '
        + 'organisations would otherwise let all of their agents in.',
    });
  }

  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    config: {
      enabled: body.enabled !== false,
      issuer,
      keys,
      algorithms,
      ...(tenant ? { tenant } : {}),
      ...(audTenant ? { audTenant } : {}),
      subjects,
      allowAnyAgent,
      scopes,
      accessTokenLifetimeSeconds: accessTokenLifetimeSeconds as number,
      maxGrantLifetimeSeconds: maxGrantLifetimeSeconds as number,
      clockSkewSeconds: clockSkewSeconds as number,
      requireSingleUse: body.requireSingleUse !== false,
    },
  };
}

/**
 * Whether the trust pins its agents to one organisation (a `tenant` or `aud_tenant` value, or a subject list). An
 * issuer that signs for many organisations (Claude Tag's shared issuer) must be pinned, or every organisation's agents
 * are accepted; the screen warns about an unpinned trust.
 */
export function workloadTrustIsPinned(config: Pick<WorkloadTrustConfig, 'tenant' | 'audTenant' | 'subjects'>): boolean {
  return Boolean(config.tenant || config.audTenant || config.subjects.length > 0);
}

// ── scopes ───────────────────────────────────────────────────────────────

/** The client API path a scope word stands for (`mcp` → `/api/client/v1/mcp`), or null for a word that names no area. */
export function areaOfScope(word: string): string | null {
  const match = AREA_SCOPE.exec(word);
  if (!match || !SCOPE_AREAS.has(match[1]!)) return null;
  return `${CLIENT_API_ROOT}/${match[1]}${match[2] ? `/${match[2]}` : ''}`;
}

/**
 * Whether a call to `path` (a client API path, the workspace qualifier removed) is within `scope` (a granted scope,
 * space-separated). Only area words restrict: a scope with none (or no scope) allows every path the token may call.
 */
export function workloadScopeAllows(scope: string | undefined, path: string): boolean {
  const areas = (scope ?? '').split(' ').map((word) => (word ? areaOfScope(word) : null)).filter((area): area is string => area !== null);
  if (areas.length === 0) return true;
  const normalized = path.replace(/\/+$/, '');
  return areas.some((area) => normalized === area || normalized.startsWith(`${area}/`));
}

/**
 * A short fingerprint of a trust's settings, carried by every access token issued through it: a token whose trust has
 * changed since (narrowed, keys or pins replaced, switched off and on) is refused on its next call.
 */
export function workloadTrustRevision(config: WorkloadTrustConfig): string {
  return createHash('sha256').update(JSON.stringify(canonical(config))).digest('base64url').slice(0, 22);
}

/** Keys sorted, absent and null values dropped: the same settings give the same revision on every store and node. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined && value[key] !== null) out[key] = canonical(value[key]);
  }
  return out;
}

// ── storage ──────────────────────────────────────────────────────────────

const docId = (tokenId: string) => `${ID_PREFIX}${tokenId}`;

function fromDoc(data: Record<string, unknown>): StoredWorkloadTrust | null {
  if (!isRecord(data) || typeof data.tokenId !== 'string' || !data.tokenId || !isRecord(data.config)) return null;
  // Re-validated on every read: a document edited by hand (or by an older build) never reaches the token endpoint half-checked.
  const parsed = parseWorkloadTrustInput(data.config);
  if (!parsed.ok) {
    logger.warn('A stored workload trust is not valid and is ignored', { tokenId: data.tokenId, problem: parsed.problems[0]?.message });
    return null;
  }
  return {
    tokenId: data.tokenId,
    config: parsed.config,
    createdAt: String(data.createdAt ?? ''),
    updatedAt: String(data.updatedAt ?? ''),
    updatedBy: String(data.updatedBy ?? ''),
  };
}

const cache = new Map<string, { value: StoredWorkloadTrust[]; expiresAt: number }>();

export function resetWorkloadTrustCacheForTests(): void {
  cache.clear();
}

/** Drop what this process remembers about a workspace's trusts (a write here; other nodes converge within the TTL). */
export function invalidateWorkloadTrusts(tenantDbName: string): void {
  cache.delete(tenantDbName);
}

/** Every trust of a workspace (any token, switched on or not). Throws when the store cannot be read (callers fail closed). */
export async function listWorkloadTrusts(tenantDbName: string): Promise<StoredWorkloadTrust[]> {
  const hit = cache.get(tenantDbName);
  if (hit && hit.expiresAt > Date.now()) return hit.value;
  const docs = await runWithTenantScope(tenantDbName, (db) => db.iamDocList(COLLECTION, { idPrefix: ID_PREFIX, limit: MAX_TRUSTS_READ }));
  const value = docs.map((doc) => fromDoc(doc.data)).filter((entry): entry is StoredWorkloadTrust => entry !== null);
  if (cache.size >= MAX_CACHED_TENANTS && !cache.has(tenantDbName)) {
    const oldest = cache.keys().next().value as string | undefined;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(tenantDbName, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  return value;
}

/** The trust of one token, or null. */
export async function getWorkloadTrust(tenantDbName: string, tokenId: string): Promise<StoredWorkloadTrust | null> {
  const doc = await runWithTenantScope(tenantDbName, (db) => db.iamDocGet(COLLECTION, docId(tokenId)));
  return doc ? fromDoc(doc.data) : null;
}

/** The trust of one token as the token endpoint and the client API see it (through the cache). */
export async function getCachedWorkloadTrust(tenantDbName: string, tokenId: string): Promise<StoredWorkloadTrust | null> {
  return (await listWorkloadTrusts(tenantDbName)).find((entry) => entry.tokenId === tokenId) ?? null;
}

export async function putWorkloadTrust(
  tenantDbName: string,
  tokenId: string,
  config: WorkloadTrustConfig,
  actorUserId: string,
): Promise<StoredWorkloadTrust> {
  const now = new Date().toISOString();
  const previous = await runWithTenantScope(tenantDbName, (db) => db.iamDocGet(COLLECTION, docId(tokenId)));
  const createdAt = previous && typeof previous.data.createdAt === 'string' ? previous.data.createdAt : now;
  const stored: StoredWorkloadTrust = { tokenId, config, createdAt, updatedAt: now, updatedBy: actorUserId };
  await runWithTenantScope(tenantDbName, (db) => db.iamDocPut(COLLECTION, docId(tokenId), {
    v: SCHEMA_VERSION,
    tokenId,
    config: { ...config },
    createdAt,
    updatedAt: now,
    updatedBy: actorUserId,
  }));
  invalidateWorkloadTrusts(tenantDbName);
  return stored;
}

export async function deleteWorkloadTrust(tenantDbName: string, tokenId: string): Promise<boolean> {
  const deleted = await runWithTenantScope(tenantDbName, (db) => db.iamDocDelete(COLLECTION, docId(tokenId)));
  invalidateWorkloadTrusts(tenantDbName);
  return deleted;
}

/** Best-effort cleanup for a token that was deleted: never throws (an orphan trust names a token that no longer authenticates). */
export async function dropWorkloadTrust(tenantDbName: string, tokenId: string): Promise<void> {
  try {
    await deleteWorkloadTrust(tenantDbName, tokenId);
  } catch (error) {
    logger.warn('Could not remove the workload trust of a deleted token', { tokenId, error: error instanceof Error ? error.message : String(error) });
  }
}

// ── presentation ─────────────────────────────────────────────────────────

export function toWorkloadTrustView(stored: StoredWorkloadTrust): WorkloadTrustView {
  return {
    ...stored.config,
    keys: { ...stored.config.keys },
    subjects: [...stored.config.subjects],
    scopes: [...stored.config.scopes],
    algorithms: [...stored.config.algorithms],
    tokenId: stored.tokenId,
    createdAt: stored.createdAt,
    updatedAt: stored.updatedAt,
    updatedBy: stored.updatedBy,
  };
}

/** What an audit row keeps of a configuration: enough for a review (no key material). */
export function workloadTrustAuditSnapshot(config: WorkloadTrustConfig | null): Record<string, unknown> | null {
  if (!config) return null;
  return {
    enabled: config.enabled,
    issuer: config.issuer,
    keySource: config.keys.source,
    ...(config.keys.jwksUrl ? { jwksUrl: config.keys.jwksUrl } : {}),
    algorithms: config.algorithms,
    ...(config.tenant ? { tenant: config.tenant } : {}),
    ...(config.audTenant ? { audTenant: config.audTenant } : {}),
    subjects: config.subjects,
    ...(config.allowAnyAgent ? { allowAnyAgent: true } : {}),
    scopes: config.scopes,
    accessTokenLifetimeSeconds: config.accessTokenLifetimeSeconds,
    maxGrantLifetimeSeconds: config.maxGrantLifetimeSeconds,
    requireSingleUse: config.requireSingleUse,
  };
}
