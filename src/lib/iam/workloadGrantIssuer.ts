/**
 * Console as a workload identity provider: the workload authorization grants (WAG, draft-carleton-workload-authz-grant)
 * Console signs for its own agents, so an MCP server or a connected agent that accepts them can let a Console agent in
 * without a client registration, a client secret or any key Console has to keep for it. The other half - exchanging
 * the grant at the server's authorization server - is `lib/oauth/workloadGrantClient.ts`.
 *
 * Issuer. The workspace's Console identity issuer (`consoleIdentity.ts`): `${APP_URL}/api/public/identity/<tenantId>`.
 * An authorization server registers it once; it reads `<issuer>/.well-known/openid-configuration`, whose `jwks_uri`
 * publishes this module's ES256 keys next to the RS256 keys of the identity tokens (the `typ` tells the two kinds
 * apart: a grant is `oauth-wag+jwt` and nothing else is).
 *
 * Keys. ES256 key pairs per workspace, created on first use and kept in the tenant's `iam_meta` store (document
 * `workload_grant_keys`), the private halves sealed with the provider-encryption secret. The first creation is
 * serialised across nodes with an atomic counter, like the identity key. The newest key signs; an owner or admin can
 * rotate it (`rotateWorkloadGrantKey`), keeping the keys it replaced published for a while, or retiring them at once
 * when one leaked.
 *
 * Grant. Valid 60 seconds, for ONE authorization server (`aud`: its issuer identifier), used once (`jti`):
 *
 *   iss, aud, sub, iat, nbf, exp, jti
 *   sub         the agent: wimse://<console host>/workspace/<tenantId>[/project/<projectId>]/agent/<agentKey>;
 *               a call no agent makes (MCP Hub, the MCP gateway) is the workspace's own Console workload:
 *               wimse://<console host>/workspace/<tenantId>/console
 *   tenant      the workspace id (the draft's claim for an issuer shared by several tenants)
 *   agent_id    the agent key, when an agent makes the call
 *   nickname    the same, for display (never an identifier)
 *   platform    `cognipeer`
 *   scope       when the connection asks for one; aud_tenant when it names one
 *
 * There is no person in a grant: the agent acts as itself. An upstream that must know the person uses Console identity.
 */

import { randomUUID } from 'node:crypto';
import { SignJWT, calculateJwkThumbprint, exportJWK, generateKeyPair, importJWK, type JWK } from 'jose';
import { getConfig } from '@/lib/core/config';
import { createLogger } from '@/lib/core/logger';
import { runWithTenantScope } from '@/lib/database';
import { decryptObject, encryptObject } from '@/lib/utils/crypto';
import { consoleIdentityIssuer, consoleIdentityTenantDbName } from './consoleIdentity';
import { WAG_JWT_TYPE } from './workloadGrant';

const logger = createLogger('iam:workload-grant-issuer');

export const WORKLOAD_GRANT_ALG = 'ES256' as const;
export const WORKLOAD_GRANT_TTL_SECONDS = 60;
export const WORKLOAD_GRANT_PLATFORM = 'cognipeer';

const META = 'iam_meta' as const;
const KEYS_DOC_ID = 'workload_grant_keys';
const KEYGEN_DOC_ID = 'workload_grant_keygen';
const KEYGEN_WAIT_MS = 5_000;
const KEYGEN_POLL_MS = 150;
const KEY_CACHE_TTL_MS = 60_000;
const EMPTY_KEYS_CACHE_TTL_MS = 5_000;
const MAX_CACHED_ENTRIES = 2_000;
const MAX_CLAIM_LENGTH = 256;
/** The scope a connection may ask for (parseWorkloadGrantConnectionConfig). */
const MAX_SCOPE_LENGTH = 1024;

export class WorkloadGrantIssueError extends Error {
  constructor(message: string) {
    super(`Workload grant: ${message}`);
    this.name = 'WorkloadGrantIssueError';
  }
}

// ── keys ─────────────────────────────────────────────────────────────────

interface StoredKey {
  kid: string;
  publicJwk: JWK;
  privateJwkSealed: string;
  createdAt: string;
}

const PUBLIC_JWK_FIELDS = ['kty', 'crv', 'x', 'y'] as const;

function publicPartOf(jwk: JWK): JWK {
  const out: JWK = {};
  for (const field of PUBLIC_JWK_FIELDS) {
    const value = (jwk as Record<string, unknown>)[field];
    if (typeof value === 'string' && value) (out as Record<string, unknown>)[field] = value;
  }
  return out;
}

function parseKeys(data: unknown): StoredKey[] {
  const raw = (data as { keys?: unknown } | null | undefined)?.keys;
  if (!Array.isArray(raw)) return [];
  const keys: StoredKey[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const k = entry as Record<string, unknown>;
    if (typeof k.kid !== 'string' || !k.kid || typeof k.privateJwkSealed !== 'string' || !k.privateJwkSealed) continue;
    if (!k.publicJwk || typeof k.publicJwk !== 'object') continue;
    const publicJwk = publicPartOf(k.publicJwk as JWK);
    if (publicJwk.kty !== 'EC' || publicJwk.crv !== 'P-256' || !publicJwk.x || !publicJwk.y) continue;
    keys.push({
      kid: k.kid,
      publicJwk: { ...publicJwk, kid: k.kid, alg: WORKLOAD_GRANT_ALG, use: 'sig' },
      privateJwkSealed: k.privateJwkSealed,
      createdAt: typeof k.createdAt === 'string' ? k.createdAt : '',
    });
  }
  return keys;
}

async function readKeys(tenantDbName: string): Promise<StoredKey[]> {
  const doc = await runWithTenantScope(tenantDbName, (db) => db.iamDocGet(META, KEYS_DOC_ID));
  return parseKeys(doc?.data);
}

async function generateKey(): Promise<StoredKey> {
  const { publicKey, privateKey } = await generateKeyPair(WORKLOAD_GRANT_ALG, { extractable: true });
  const publicJwk = publicPartOf(await exportJWK(publicKey));
  const kid = await calculateJwkThumbprint(publicJwk);
  return {
    kid,
    publicJwk: { ...publicJwk, kid, alg: WORKLOAD_GRANT_ALG, use: 'sig' },
    privateJwkSealed: encryptObject(await exportJWK(privateKey)),
    createdAt: new Date().toISOString(),
  };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function createFirstKey(tenantDbName: string): Promise<StoredKey[]> {
  const ticket = await runWithTenantScope(tenantDbName, (db) => db.iamDocIncrement(META, KEYGEN_DOC_ID, 'n', 1));
  if (ticket !== 1) {
    const deadline = Date.now() + KEYGEN_WAIT_MS;
    while (Date.now() < deadline) {
      await sleep(KEYGEN_POLL_MS);
      const keys = await readKeys(tenantDbName);
      if (keys.length > 0) return keys;
    }
    logger.warn('Workload grant key was not written by the node that claimed it; creating it here', { tenantDbName });
  }
  const key = await generateKey();
  await runWithTenantScope(tenantDbName, async (db) => {
    const existing = parseKeys((await db.iamDocGet(META, KEYS_DOC_ID))?.data);
    if (existing.length > 0) return;
    await db.iamDocPut(META, KEYS_DOC_ID, { keys: [key], updatedAt: new Date().toISOString() });
  });
  const stored = await readKeys(tenantDbName);
  return stored.length > 0 ? stored : [key];
}

interface Cached<T> {
  value: T;
  expiresAt: number;
}

function remember<T>(cache: Map<string, Cached<T>>, key: string, value: T, ttlMs: number): void {
  if (cache.size >= MAX_CACHED_ENTRIES && !cache.has(key)) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { value, expiresAt: Date.now() + ttlMs });
}

function recall<T>(cache: Map<string, Cached<T>>, key: string): T | undefined {
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (hit.expiresAt > Date.now()) return hit.value;
  cache.delete(key);
  return undefined;
}

const signingCache = new Map<string, Cached<Promise<{ kid: string; key: CryptoKey | Uint8Array }>>>();
const jwksCache = new Map<string, Cached<StoredKey[]>>();

/** EXPORTED FOR TESTS. */
export function resetWorkloadGrantIssuerCachesForTests(): void {
  signingCache.clear();
  jwksCache.clear();
}

async function loadSigningMaterial(tenantDbName: string): Promise<{ kid: string; key: CryptoKey | Uint8Array }> {
  let keys = await readKeys(tenantDbName);
  if (keys.length === 0) keys = await createFirstKey(tenantDbName);
  const active = keys[0]!;
  const key = await importJWK({ ...decryptObject<JWK>(active.privateJwkSealed), alg: WORKLOAD_GRANT_ALG }, WORKLOAD_GRANT_ALG);
  remember(jwksCache, tenantDbName, keys, KEY_CACHE_TTL_MS);
  return { kid: active.kid, key };
}

function signingMaterialOf(tenantDbName: string): Promise<{ kid: string; key: CryptoKey | Uint8Array }> {
  const hit = recall(signingCache, tenantDbName);
  if (hit) return hit;
  const pending = loadSigningMaterial(tenantDbName).catch((error: unknown) => {
    signingCache.delete(tenantDbName);
    logger.error('Workload grant signing key unavailable', { tenantDbName, error });
    throw new WorkloadGrantIssueError('Console could not prepare the grant for this call. Try again shortly.');
  });
  remember(signingCache, tenantDbName, pending, KEY_CACHE_TTL_MS);
  return pending;
}

/** Make sure the workspace has a grant signing key, so its key set is published before the first call. */
export async function ensureWorkloadGrantKey(tenantDbName: string): Promise<void> {
  await signingMaterialOf(tenantDbName);
}

/** At most this many keys are published: the signing one and the ones it replaced, newest first. */
export const MAX_PUBLISHED_GRANT_KEYS = 3;

export interface WorkloadGrantKeyView {
  kid: string;
  createdAt: string;
  /** The key new grants are signed with (the first). */
  active: boolean;
}

/** The workspace's grant keys, newest (signing) first; no key material. */
export async function listWorkloadGrantKeys(tenantDbName: string): Promise<WorkloadGrantKeyView[]> {
  return (await readKeys(tenantDbName)).map((key, index) => ({ kid: key.kid, createdAt: key.createdAt, active: index === 0 }));
}

/**
 * Sign new grants with a new key. The keys it replaces stay published (up to MAX_PUBLISHED_GRANT_KEYS in all) so a
 * grant signed a moment ago on another node still verifies, unless `retirePrevious`: then only the new key is published
 * (a key that leaked). Other nodes pick the new key up within their key cache's minute; grants live one minute.
 */
export async function rotateWorkloadGrantKey(
  tenantDbName: string,
  options: { retirePrevious?: boolean } = {},
): Promise<{ active: WorkloadGrantKeyView; retired: string[] }> {
  const key = await generateKey();
  const previous = await readKeys(tenantDbName);
  const kept = options.retirePrevious ? [] : previous.slice(0, MAX_PUBLISHED_GRANT_KEYS - 1);
  const retired = previous.filter((entry) => !kept.includes(entry)).map((entry) => entry.kid);
  await runWithTenantScope(tenantDbName, (db) => db.iamDocPut(META, KEYS_DOC_ID, {
    keys: [key, ...kept],
    updatedAt: new Date().toISOString(),
  }));
  signingCache.delete(tenantDbName);
  jwksCache.delete(tenantDbName);
  logger.info('Workload grant signing key rotated', { tenantDbName, kid: key.kid, retired: retired.length });
  return { active: { kid: key.kid, createdAt: key.createdAt, active: true }, retired };
}

/** The workspace's public grant keys (served in the Console identity key set). Never creates a key. */
export async function getWorkloadGrantJwks(tenantDbName: string): Promise<{ keys: JWK[] }> {
  let keys = recall(jwksCache, tenantDbName);
  if (!keys) {
    keys = await readKeys(tenantDbName);
    remember(jwksCache, tenantDbName, keys, keys.length > 0 ? KEY_CACHE_TTL_MS : EMPTY_KEYS_CACHE_TTL_MS);
  }
  return { keys: keys.map((k) => ({ ...k.publicJwk })) };
}

// ── minting ──────────────────────────────────────────────────────────────

/** The issuer of a workspace's grants (the Console identity issuer). */
export function workloadGrantIssuer(tenantId: string): string {
  return consoleIdentityIssuer(tenantId);
}

function segment(value: string): string {
  return encodeURIComponent(value);
}

/** The agent identifier (`sub`) of a Console agent, or of the workspace's own Console workload when no agent calls. */
export function workloadGrantSubject(input: { tenantId: string; agentKey?: string; projectId?: string }): string {
  const host = new URL(getConfig().app.url).host;
  const workspace = `wimse://${host}/workspace/${segment(input.tenantId)}`;
  if (!input.agentKey) return `${workspace}/console`;
  return `${workspace}${input.projectId ? `/project/${segment(input.projectId)}` : ''}/agent/${segment(input.agentKey)}`;
}

export interface MintWorkloadGrantInput {
  tenantId: string;
  tenantDbName?: string;
  /** The issuer identifier of the authorization server the grant is for. */
  audience: string;
  agentKey?: string;
  projectId?: string;
  scope?: string;
  audTenant?: string;
}

export interface MintedWorkloadGrant {
  assertion: string;
  subject: string;
  jti: string;
  expiresAt: Date;
}

const boundedClaim = (value: string | undefined, max = MAX_CLAIM_LENGTH): string | undefined => {
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
};

/** Sign a grant for one agent (or the Console workload) and one authorization server. */
export async function mintWorkloadGrant(input: MintWorkloadGrantInput): Promise<MintedWorkloadGrant> {
  let audience: string;
  try {
    const url = new URL(input.audience);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('scheme');
    audience = input.audience;
  } catch {
    throw new WorkloadGrantIssueError('the authorization server issuer must be an absolute http(s) URL.');
  }
  const tenantDbName = input.tenantDbName || await consoleIdentityTenantDbName(input.tenantId);
  const signing = await signingMaterialOf(tenantDbName);
  const subject = workloadGrantSubject(input);
  const now = Math.floor(Date.now() / 1000);
  const expires = now + WORKLOAD_GRANT_TTL_SECONDS;
  const jti = randomUUID();
  const agentKey = boundedClaim(input.agentKey);
  const scope = boundedClaim(input.scope, MAX_SCOPE_LENGTH);
  const audTenant = boundedClaim(input.audTenant);

  const assertion = await new SignJWT({
    tenant: input.tenantId,
    platform: WORKLOAD_GRANT_PLATFORM,
    ...(agentKey ? { agent_id: agentKey, nickname: agentKey.slice(0, 64) } : {}),
    ...(input.projectId ? { project_id: input.projectId } : {}),
    ...(scope ? { scope } : {}),
    ...(audTenant ? { aud_tenant: audTenant } : {}),
  })
    .setProtectedHeader({ alg: WORKLOAD_GRANT_ALG, kid: signing.kid, typ: WAG_JWT_TYPE })
    .setIssuer(workloadGrantIssuer(input.tenantId))
    .setSubject(subject)
    .setAudience(audience)
    .setIssuedAt(now)
    .setNotBefore(now)
    .setExpirationTime(expires)
    .setJti(jti)
    .sign(signing.key);

  return { assertion, subject, jti, expiresAt: new Date(expires * 1000) };
}
