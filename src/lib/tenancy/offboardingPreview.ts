/**
 * Tenant offboarding, the preview and its confirmation token (./offboarding.ts).
 *
 * Before the CRM asks for a workspace's deletion it shows what will go: each bucket and vector index with what
 * happens to it (`delete`: storage the platform runs; `retain`: storage the customer brought), the rows of the
 * tenant database (the audit trail apart: it stays until the audit floor has passed), the main-database rows (access
 * rows go with the purge; billing rows stay `billingYears`), and the legal holds in force (the purge waits for them).
 *
 * The preview answers a confirmation token. A deletion request through the CRM must carry it: the token is signed
 * (HMAC-SHA256, a key derived from JWT_SECRET), names the tenant, expires after `CONFIRMATION_TTL_MS`, and binds a
 * fingerprint of what the preview showed: the lifecycle state, the last request or cancel, the holds in force, the
 * stores and their dispositions, and the export window. A request whose fingerprint no longer matches (a hold was
 * placed or released, a bucket added, the window changed) is refused as stale, so a preview the operator did not see
 * is never executed. Row counts are not in the fingerprint: they move all the time and only inform.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { getConfig } from '@/lib/core/config';
import { getDatabase, runWithTenantScope, type DatabaseProvider, type ITenant } from '@/lib/database';
import { classMinDays } from '@/lib/retention/policy';
import {
  auditCollections,
  lifecycleOf,
  MAX_WINDOW_DAYS,
  OffboardingError,
  refuseSingleDatabase,
  type OffboardingState,
} from './offboarding';
import { offboardingMainTables } from './offboardingRegistry';
import { platformRuns, storeIdOf } from './offboardingStorage';

/** How long a preview's token may be used. */
export const CONFIRMATION_TTL_MS = 15 * 60_000;
const TOKEN_VERSION = 'v1';
const KEY_LABEL = 'cognipeer/tenant-offboarding/confirm/v1';

export interface PreviewStore {
  /** `file:<provider>/<bucket>[@<project>]` or `vector:<provider>/<index>[@<project>]`, as in the certificate. */
  store: string;
  kind: 'file_bucket' | 'vector_index';
  name: string;
  projectId: string | null;
  /** `delete`: the platform runs the storage; `retain`: the customer's own storage (or its provider record is gone). */
  disposition: 'delete' | 'retain';
  reason?: 'customer_provider' | 'provider_missing';
  /** File buckets: files and bytes (original + Markdown copy). Vector indexes: not counted here. */
  files?: number;
  bytes?: number;
}

export interface PreviewHold {
  id: string;
  name: string;
  origin: 'tenant' | 'operator';
}

export interface OffboardingPreview {
  tenantId: string;
  slug: string;
  companyName: string;
  status: OffboardingState;
  windowDays: number;
  /** When the purge would start if the request were made now. */
  purgeAfter: string;
  stores: PreviewStore[];
  /** Rows of the tenant database per table: `deleted` by the purge, `retained` (the audit trail) until `auditKeepDays`. */
  database: { deleted: Record<string, number>; retained: Record<string, number> };
  auditKeepDays: number;
  /** Main-database rows of the tenant: `access` go with the purge, `billing` stay `billingYears`. */
  mainRows: { access: Record<string, number>; billing: Record<string, number> };
  billingYears: number;
  /** Legal holds in force: the purge waits until every one is released. */
  holds: PreviewHold[];
  /** Why the purge would not start at the end of the window (`legal_hold`), or why the request is refused now. */
  blockers: Array<'legal_hold' | 'already_scheduled'>;
  generatedAt: string;
  confirmation: { token: string; expiresAt: string };
}

// ── what the token binds ────────────────────────────────────────────────────

interface Fingerprinted {
  tenantId: string;
  status: OffboardingState;
  /** The last request or cancel: a cancel and a new request make an earlier preview stale. */
  marker: string | null;
  holds: string[];
  stores: string[];
  windowDays: number;
}

function fingerprint(input: Fingerprinted): string {
  const canonical = JSON.stringify([
    input.tenantId,
    input.status,
    input.marker,
    [...input.holds].sort(),
    [...input.stores].sort(),
    input.windowDays,
  ]);
  return createHash('sha256').update(canonical).digest('base64url');
}

function markerOf(tenant: ITenant): string | null {
  const off = tenant.offboarding;
  if (!off) return null;
  return `${off.requestedAt ?? ''}|${off.cancelledAt ?? ''}`;
}

function signingKey(): Buffer {
  return createHmac('sha256', getConfig().auth.jwtSecret).update(KEY_LABEL).digest();
}

function sign(payload: string): string {
  return createHmac('sha256', signingKey()).update(payload).digest('base64url');
}

interface TokenClaims {
  t: string;
  f: string;
  w: number;
  exp: number;
}

export function issueConfirmationToken(claims: TokenClaims): string {
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${TOKEN_VERSION}.${payload}.${sign(`${TOKEN_VERSION}.${payload}`)}`;
}

/** The token's claims when it is well formed and its signature holds; otherwise `confirmation_invalid` (400). */
export function readConfirmationToken(token: unknown): TokenClaims {
  const invalid = new OffboardingError('The confirmation token is not valid: run the preview again', 400, 'confirmation_invalid');
  if (typeof token !== 'string' || token.length > 2048) throw invalid;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== TOKEN_VERSION) throw invalid;
  const expected = Buffer.from(sign(`${parts[0]}.${parts[1]}`));
  const given = Buffer.from(parts[2]);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw invalid;
  try {
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as TokenClaims;
    if (typeof claims.t !== 'string' || typeof claims.f !== 'string' || typeof claims.w !== 'number' || typeof claims.exp !== 'number') {
      throw invalid;
    }
    return claims;
  } catch {
    throw invalid;
  }
}

// ── reading the tenant ──────────────────────────────────────────────────────

const tenantIdOf = (tenant: ITenant): string => String(tenant._id ?? '');

async function readHolds(db: DatabaseProvider): Promise<PreviewHold[]> {
  const docs = await db.iamDocList('retention_policies', { idPrefix: 'hold:', limit: 1000 });
  return docs.map((doc) => ({
    id: doc.id.slice('hold:'.length),
    name: String(doc.data.name ?? ''),
    origin: doc.data.origin === 'operator' ? 'operator' as const : 'tenant' as const,
  }));
}

async function readStores(db: DatabaseProvider, tenantId: string, withCounts: boolean): Promise<PreviewStore[]> {
  const stores: PreviewStore[] = [];
  for (const bucket of await db.listFileBuckets(tenantId)) {
    const provider = await db.findProviderByKey(tenantId, bucket.providerKey, bucket.projectId);
    const runs = platformRuns(provider, 'file');
    let files: number | undefined;
    let bytes: number | undefined;
    if (withCounts) {
      const [stat] = await db.listFileBucketStats({
        ...(bucket.projectId ? { projectId: bucket.projectId } : {}),
        buckets: [{ providerKey: bucket.providerKey, bucketKey: bucket.key }],
      });
      files = stat?.fileCount ?? 0;
      bytes = stat?.totalBytes ?? 0;
    }
    stores.push({
      store: storeIdOf('file', bucket),
      kind: 'file_bucket',
      name: bucket.name,
      projectId: bucket.projectId ?? null,
      disposition: runs ? 'delete' : 'retain',
      ...(runs ? {} : { reason: provider ? 'customer_provider' as const : 'provider_missing' as const }),
      ...(files !== undefined ? { files, bytes } : {}),
    });
  }
  for (const index of await db.listVectorIndexes({})) {
    const provider = await db.findProviderByKey(tenantId, index.providerKey, index.projectId);
    const runs = platformRuns(provider, 'vector');
    stores.push({
      store: storeIdOf('vector', index),
      kind: 'vector_index',
      name: index.name,
      projectId: index.projectId ?? null,
      disposition: runs ? 'delete' : 'retain',
      ...(runs ? {} : { reason: provider ? 'customer_provider' as const : 'provider_missing' as const }),
    });
  }
  return stores.sort((a, b) => (a.store < b.store ? -1 : a.store > b.store ? 1 : 0));
}

function resolveWindow(windowDays: number | undefined): number {
  const days = windowDays ?? getConfig().offboarding.windowDays;
  if (!Number.isInteger(days) || days < 0 || days > MAX_WINDOW_DAYS) {
    throw new OffboardingError(`windowDays must be a whole number from 0 to ${MAX_WINDOW_DAYS}`, 400, 'invalid_window');
  }
  return days;
}

function requireOpen(tenant: ITenant): void {
  const state = lifecycleOf(tenant);
  if (state === 'purging' || state === 'deleted') {
    throw new OffboardingError(`The tenant is already ${state}`, 409, `already_${state}`);
  }
}

function storeFingerprint(stores: PreviewStore[]): string[] {
  return stores.map((s) => `${s.store}=${s.disposition}`);
}

/** What a deletion of the tenant would do, now, with a confirmation token for the request. Reads only. */
export async function previewTenantOffboarding(
  tenant: ITenant,
  options: { windowDays?: number } = {},
  now = new Date(),
): Promise<OffboardingPreview> {
  refuseSingleDatabase();
  requireOpen(tenant);
  const windowDays = resolveWindow(options.windowDays);
  const tenantId = tenantIdOf(tenant);
  const main = await getDatabase();
  const cfg = getConfig();

  const { holds, stores } = await runWithTenantScope(tenant.dbName, async (db) => ({
    holds: await readHolds(db),
    stores: await readStores(db, tenantId, true),
  }));

  const kept = new Set(auditCollections());
  const counts = await main.countTenantDatabase(tenant.dbName);
  const database = { deleted: {} as Record<string, number>, retained: {} as Record<string, number> };
  for (const [table, n] of Object.entries(counts)) (kept.has(table) ? database.retained : database.deleted)[table] = n;

  const mainRows = { access: {} as Record<string, number>, billing: {} as Record<string, number> };
  for (const entry of offboardingMainTables()) {
    const n = await main.countTenantMainRows(entry.table, entry.field, tenantId);
    if (n > 0) mainRows[entry.phase][entry.table] = (mainRows[entry.phase][entry.table] ?? 0) + n;
  }

  const status = lifecycleOf(tenant);
  const blockers: OffboardingPreview['blockers'] = [];
  if (status === 'scheduled_for_deletion') blockers.push('already_scheduled');
  if (holds.length > 0) blockers.push('legal_hold');

  const expiresAt = new Date(now.getTime() + CONFIRMATION_TTL_MS);
  const f = fingerprint({ tenantId, status, marker: markerOf(tenant), holds: holds.map((h) => h.id), stores: storeFingerprint(stores), windowDays });
  return {
    tenantId,
    slug: tenant.slug,
    companyName: tenant.companyName,
    status,
    windowDays,
    purgeAfter: new Date(now.getTime() + windowDays * 86_400_000).toISOString(),
    stores,
    database,
    auditKeepDays: classMinDays('audit'),
    mainRows,
    billingYears: cfg.offboarding.billingYears,
    holds,
    blockers,
    generatedAt: now.toISOString(),
    confirmation: { token: issueConfirmationToken({ t: tenantId, f, w: windowDays, exp: expiresAt.getTime() }), expiresAt: expiresAt.toISOString() },
  };
}

/**
 * Checks a request's confirmation token against the tenant as it is now. Throws `confirmation_invalid` (400),
 * `preview_mismatch` (409: another tenant's token, or another export window), `confirmation_expired` (409) or
 * `preview_stale` (409: what the preview showed has changed). Returns the export window the preview showed.
 */
export async function verifyConfirmationToken(
  tenant: ITenant,
  token: unknown,
  options: { windowDays?: number } = {},
  now = new Date(),
): Promise<number> {
  const claims = readConfirmationToken(token);
  const tenantId = tenantIdOf(tenant);
  if (claims.t !== tenantId) {
    throw new OffboardingError('The confirmation token belongs to another tenant', 409, 'preview_mismatch');
  }
  if (options.windowDays !== undefined && options.windowDays !== claims.w) {
    throw new OffboardingError('The export window differs from the preview: run the preview again', 409, 'preview_mismatch');
  }
  if (now.getTime() > claims.exp) {
    throw new OffboardingError('The confirmation token has expired: run the preview again', 409, 'confirmation_expired');
  }
  requireOpen(tenant);
  const { holds, stores } = await runWithTenantScope(tenant.dbName, async (db) => ({
    holds: await readHolds(db),
    stores: await readStores(db, tenantId, false),
  }));
  const f = fingerprint({
    tenantId, status: lifecycleOf(tenant), marker: markerOf(tenant), holds: holds.map((h) => h.id), stores: storeFingerprint(stores), windowDays: claims.w,
  });
  if (f !== claims.f) {
    throw new OffboardingError('The workspace changed since the preview: run the preview again', 409, 'preview_stale');
  }
  return claims.w;
}
