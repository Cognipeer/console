/**
 * The header secret of a hosted MCP server: a value of its own that a client which cannot hold an API token (a connector
 * that offers one custom header) sends in the server's header. The admin types one or lets the console generate one.
 *
 * Storage. One small document per server in the tenant's `iam_meta` store (id `mcp-header-secret:<serverId>`), not in the
 * server record: no server view, export, copy or audit diff can carry it, and replacing or revoking it never goes
 * through the server's fenced update. The document holds a keyed digest (HMAC-SHA256 under a key derived from the
 * at-rest encryption secret, bound to tenant, server, generation and a random salt), never the value. A stolen copy of the
 * database alone therefore cannot be used to guess a typed value offline. The digest is fast on purpose: a request that
 * presents a wrong value must not be expensive for the server; the callers rate-limit failures instead.
 *
 * One secret is active. A replace may keep the old one working for up to 24 hours (`previous`, checked against the
 * clock when it is read: nothing sweeps it). A revoke deletes the document, so it applies on the next request on every
 * node (nothing is cached here).
 *
 * The value, the digest and the salt never leave this module: not in a returned object, an error, a log line or an
 * audit row (a typed value is not echoed back; a generated one is returned once by `setHeaderSecret`).
 *
 * Server only; NOT exported through the `@/lib/services/mcp` barrel. The pure rules a screen shares are in
 * `headerSecretPolicy.ts`.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createLogger } from '@/lib/core/logger';
import type { DatabaseProvider, IMcpAuditLog } from '@/lib/database';
import { keyedDigest, keyedDigestCandidates } from '@/lib/utils/crypto';
import {
  GENERATED_HEADER_SECRET_BYTES,
  HEADER_SECRET_HINT_LENGTH,
  HEADER_SECRET_MAX_LENGTH,
  formatGeneratedHeaderSecret,
  headerSecretHint,
  headerSecretProblemCode,
  headerSecretProblemKind,
  headerSecretProblemMessage,
  headerSecretWarnings,
  isPresentableHeaderSecret,
  isValidHeaderSecretGrace,
  type HeaderSecretSource,
  type HeaderSecretWarning,
  type HeaderSecretWarningContext,
} from './headerSecretPolicy';
import { logMcpAudit, logMcpAuditDurable } from './requestLog';
import type { McpAuditContext } from './types';

const logger = createLogger('mcp-header-secret');

const COLLECTION = 'iam_meta' as const;

/** The id of a server's document is this prefix and the server id. */
export const HEADER_SECRET_DOC_PREFIX = 'mcp-header-secret:';

/** Names the use of the key, so a digest made for another purpose never verifies here. */
export const HEADER_SECRET_DIGEST_PURPOSE = 'mcp-header-secret/v1';

const DOC_VERSION = 1;
const SALT_BYTES = 16;
const MAX_ID_LENGTH = 128;
const HEX_DIGEST = /^[0-9a-f]{64}$/;
const HEX_SALT = /^[0-9a-f]{32}$/;
/** What an absent secret is compared with: it never equals a digest. */
const DECOY_DIGEST = '0'.repeat(64);
const DECOY_SALT = '0'.repeat(32);
const DECOY_REF: HeaderSecretRef = { tenantId: 'decoy-tenant', serverId: 'decoy-server' };

export const headerSecretDocId = (serverId: string): string => `${HEADER_SECRET_DOC_PREFIX}${serverId}`;

// ── Types ──────────────────────────────────────────────────────────────────

export type { HeaderSecretSource, HeaderSecretWarning } from './headerSecretPolicy';

/** What identifies a secret: the workspace and the server it belongs to. */
export interface HeaderSecretRef {
  tenantId: string;
  serverId: string;
}

/** A server as the secret and its audit rows address it. */
export interface HeaderSecretTarget extends HeaderSecretRef {
  /** The tenant database the audit row is written to. */
  tenantDbName: string;
  serverKey: string;
  projectId?: string;
}

/** What the document holds. Written by `buildStored` only: one key order, never `undefined` or `null`. */
interface StoredPrevious {
  digest: string;
  salt: string;
  generation: number;
  source: HeaderSecretSource;
  expiresAt: string;
}

interface StoredHeaderSecret {
  v: typeof DOC_VERSION;
  tenantId: string;
  serverId: string;
  generation: number;
  digest: string;
  salt: string;
  source: HeaderSecretSource;
  length: number;
  hint?: string;
  setBy: string;
  setAt: string;
  previous?: StoredPrevious;
}

/**
 * What a screen or an API client may know about the secret. No value, no digest, no salt. A typed value has no hint
 * (a few characters of a weak secret are a real part of it).
 */
export interface HeaderSecretStatus {
  set: boolean;
  source?: HeaderSecretSource;
  /** The last characters of a GENERATED value. */
  hint?: string;
  length?: number;
  generation?: number;
  setAt?: string;
  setBy?: string;
  /** While the previous secret still works after a replace. */
  previousValidUntil?: string;
}

export type HeaderSecretErrorCode =
  | 'invalid_header_secret'
  | 'header_secret_is_api_token'
  | 'header_secret_changed'
  | 'weak_header_secret';

/**
 * A refusal the caller maps to a response: 400 `invalid_header_secret` (with `field`), 400 `header_secret_is_api_token`
 * (a typed value that is or contains an API token: a hard refusal, `acceptWeak` cannot override it), 400
 * `weak_header_secret` (with `warnings`: the weak shapes of a typed value that was not confirmed), 409
 * `header_secret_changed`.
 */
export class HeaderSecretError extends Error {
  readonly code: HeaderSecretErrorCode;
  readonly field?: 'value' | 'graceSeconds' | 'mode';
  /** The weak shapes of the refused value (`weak_header_secret` only): codes, never the value or a character of it. */
  readonly warnings?: HeaderSecretWarning[];

  constructor(code: HeaderSecretErrorCode, message: string, field?: 'value' | 'graceSeconds' | 'mode', warnings?: HeaderSecretWarning[]) {
    super(message);
    this.name = 'HeaderSecretError';
    this.code = code;
    if (field) this.field = field;
    if (warnings) this.warnings = [...warnings];
  }
}

export function isHeaderSecretError(error: unknown): error is HeaderSecretError {
  return error instanceof HeaderSecretError;
}

// ── The document ───────────────────────────────────────────────────────────

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isIsoInstant = (value: unknown): value is string => typeof value === 'string' && value !== '' && Number.isFinite(Date.parse(value));

const isGeneration = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

const isSafeId = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && value.length <= MAX_ID_LENGTH && !value.includes('\0');

function readPrevious(raw: unknown): StoredPrevious | undefined {
  if (!isRecord(raw)) return undefined;
  const { digest, salt, generation, source, expiresAt } = raw;
  if (typeof digest !== 'string' || !HEX_DIGEST.test(digest)) return undefined;
  if (typeof salt !== 'string' || !HEX_SALT.test(salt)) return undefined;
  if (!isGeneration(generation) || !isIsoInstant(expiresAt)) return undefined;
  if (source !== 'generated' && source !== 'custom') return undefined;
  return { digest, salt, generation, source, expiresAt };
}

/**
 * The stored document, read strictly. `null` for anything unusable: not an object, another version, another tenant or
 * server (a copied document grants nothing), or a field of the wrong type. A hand-written `null` (what MongoDB keeps
 * for an `undefined`) in `hint` or `previous` reads as absent; a malformed `previous` grants nothing.
 */
function readStored(data: unknown, ref: HeaderSecretRef): StoredHeaderSecret | null {
  if (!isRecord(data) || data.v !== DOC_VERSION) return null;
  if (data.tenantId !== ref.tenantId || data.serverId !== ref.serverId) return null;
  const { generation, digest, salt, source, length, hint, setBy, setAt, previous } = data;
  if (!isGeneration(generation)) return null;
  if (typeof digest !== 'string' || !HEX_DIGEST.test(digest)) return null;
  if (typeof salt !== 'string' || !HEX_SALT.test(salt)) return null;
  if (source !== 'generated' && source !== 'custom') return null;
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 1 || length > HEADER_SECRET_MAX_LENGTH) return null;
  if (typeof setBy !== 'string' || setBy === '' || !isIsoInstant(setAt)) return null;
  const readHint = source === 'generated' && typeof hint === 'string' && hint.length === HEADER_SECRET_HINT_LENGTH ? hint : undefined;
  const readPrev = readPrevious(previous);
  return {
    v: DOC_VERSION,
    tenantId: ref.tenantId,
    serverId: ref.serverId,
    generation,
    digest,
    salt,
    source,
    length,
    ...(readHint ? { hint: readHint } : {}),
    setBy,
    setAt,
    ...(readPrev ? { previous: readPrev } : {}),
  };
}

/** The one writer of the document: a fixed key order, optional keys only when they have a value. */
function buildStored(fields: Omit<StoredHeaderSecret, 'v'>): StoredHeaderSecret {
  return {
    v: DOC_VERSION,
    tenantId: fields.tenantId,
    serverId: fields.serverId,
    generation: fields.generation,
    digest: fields.digest,
    salt: fields.salt,
    source: fields.source,
    length: fields.length,
    ...(fields.hint ? { hint: fields.hint } : {}),
    setBy: fields.setBy,
    setAt: fields.setAt,
    ...(fields.previous
      ? {
          previous: {
            digest: fields.previous.digest,
            salt: fields.previous.salt,
            generation: fields.previous.generation,
            source: fields.previous.source,
            expiresAt: fields.previous.expiresAt,
          },
        }
      : {}),
  };
}

const previousIsActive = (previous: StoredPrevious | undefined, now: Date): previous is StoredPrevious =>
  previous !== undefined && Date.parse(previous.expiresAt) > now.getTime();

/** The message a digest covers: every binding, NUL-separated (none of them can contain a NUL). */
const digestMessage = (ref: HeaderSecretRef, generation: number, salt: string, value: string): string =>
  [ref.tenantId, ref.serverId, String(generation), salt, value].join('\0');

function statusOf(stored: StoredHeaderSecret | null, now: Date): HeaderSecretStatus {
  if (!stored) return { set: false };
  return {
    set: true,
    source: stored.source,
    ...(stored.hint ? { hint: stored.hint } : {}),
    length: stored.length,
    generation: stored.generation,
    setAt: stored.setAt,
    setBy: stored.setBy,
    ...(previousIsActive(stored.previous, now) ? { previousValidUntil: stored.previous.expiresAt } : {}),
  };
}

async function readDoc(db: DatabaseProvider, ref: HeaderSecretRef): Promise<{ exists: boolean; stored: StoredHeaderSecret | null }> {
  const doc = await db.iamDocGet(COLLECTION, headerSecretDocId(ref.serverId));
  return { exists: doc !== null, stored: doc ? readStored(doc.data, ref) : null };
}

function assertRef(ref: HeaderSecretRef): void {
  if (!isSafeId(ref.tenantId) || !isSafeId(ref.serverId)) throw new Error('A header secret needs a tenant id and a server id');
}

// ── Status ─────────────────────────────────────────────────────────────────

/** What is known about the server's secret (`{ set: false }` when there is none, or the stored document is unusable). */
export async function getHeaderSecretStatus(db: DatabaseProvider, ref: HeaderSecretRef, now: Date = new Date()): Promise<HeaderSecretStatus> {
  assertRef(ref);
  return statusOf((await readDoc(db, ref)).stored, now);
}

/**
 * The status as a caller BELOW write level may see it: that a secret is set, how it was made, which generation and
 * when, and whether the previous one still works. Not how long a typed value is (a length narrows a guess at it), not
 * the last characters of a generated value (the `hint`, shown to the administrator who sets it) and not who set it.
 * Built field by field, so a field added to the status later stays hidden until it is listed here.
 * The dashboard's read of a server uses it for every caller that does not hold MCP write; the store itself and the
 * connector admission read the whole status.
 */
export function headerSecretStatusForReader(status: HeaderSecretStatus): HeaderSecretStatus {
  if (!status.set) return { set: false };
  return {
    set: true,
    ...(status.source !== undefined ? { source: status.source } : {}),
    ...(status.generation !== undefined ? { generation: status.generation } : {}),
    ...(status.setAt !== undefined ? { setAt: status.setAt } : {}),
    ...(status.previousValidUntil !== undefined ? { previousValidUntil: status.previousValidUntil } : {}),
  };
}

// ── Generating ─────────────────────────────────────────────────────────────

/** A new random value: `cpmcp_` and 256 random bits in base64url. */
export function generateHeaderSecretValue(): string {
  return formatGeneratedHeaderSecret(randomBytes(GENERATED_HEADER_SECRET_BYTES));
}

// ── Audit ──────────────────────────────────────────────────────────────────

export type HeaderSecretRevokeReason = 'admin' | 'server_deleted' | 'header_auth_cleared';
export type HeaderSecretDeniedReason = 'missing' | 'mismatch' | 'no_secret' | 'disabled' | 'unsupported' | 'rate_limited';

export type HeaderSecretAuditEvent =
  | { kind: 'set'; after: HeaderSecretStatus; weakAccepted?: boolean }
  | { kind: 'rotate'; before: HeaderSecretStatus; after: HeaderSecretStatus; graceSeconds: number; weakAccepted?: boolean }
  | { kind: 'revoke'; before: HeaderSecretStatus; reason: HeaderSecretRevokeReason }
  | { kind: 'denied'; reason: HeaderSecretDeniedReason; attempts: number; ip?: string };

/** What an audit row shows of a secret before it: set or not, where it came from, which generation. */
function auditFrom(status: HeaderSecretStatus): Record<string, unknown> {
  return status.set
    ? { set: true, source: status.source, generation: status.generation }
    : { set: false };
}

/**
 * What an audit row shows of a secret after a change. A typed value shows its length, never a character. A weak typed
 * value that the admin confirmed shows the boolean fact `weakAccepted: true` and nothing about why it was weak.
 */
function auditTo(status: HeaderSecretStatus, graceSeconds?: number, weakAccepted?: boolean): Record<string, unknown> {
  return {
    set: true,
    source: status.source,
    generation: status.generation,
    length: status.length,
    ...(status.hint ? { hint: status.hint } : {}),
    ...(graceSeconds !== undefined ? { graceSeconds } : {}),
    ...(weakAccepted === true ? { weakAccepted: true } : {}),
  };
}

/**
 * The audit row of an event, written by this one builder in a fixed key order (never by the generic server diff, which
 * could pick up a field it should not). The row holds the facts above and nothing else: no value, no digest, no salt,
 * no typed character. `who` is the person who acted (the session's audit context); a refusal has none (`connector`).
 */
export function buildHeaderSecretAuditEntry(
  target: HeaderSecretTarget,
  event: HeaderSecretAuditEvent,
  who?: McpAuditContext,
): Omit<IMcpAuditLog, '_id' | 'createdAt'> {
  const base = {
    tenantId: target.tenantId,
    ...(target.projectId ? { projectId: target.projectId } : {}),
    serverId: target.serverId,
    serverKey: target.serverKey,
  };
  const actor = {
    performedBy: who?.performedBy ?? 'unknown',
    ...(who?.ipAddress ? { ipAddress: who.ipAddress } : {}),
    ...(who?.userAgent ? { userAgent: who.userAgent } : {}),
  };
  switch (event.kind) {
    case 'set':
      return { ...base, action: 'header_secret_set', changes: { headerSecret: { from: { set: false }, to: auditTo(event.after, undefined, event.weakAccepted) } }, ...actor };
    case 'rotate':
      return {
        ...base,
        action: 'header_secret_rotate',
        changes: { headerSecret: { from: auditFrom(event.before), to: auditTo(event.after, event.graceSeconds, event.weakAccepted) } },
        ...actor,
      };
    case 'revoke':
      return {
        ...base,
        action: 'header_secret_revoke',
        changes: { headerSecret: { from: auditFrom(event.before), to: { set: false } } },
        metadata: { reason: event.reason },
        ...actor,
      };
    case 'denied':
      return {
        ...base,
        action: 'header_secret_denied',
        performedBy: 'connector',
        metadata: { reason: event.reason, attempts: event.attempts, ...(event.ip ? { ip: event.ip } : {}) },
      };
  }
}

/**
 * Writes an audit row and never throws. A secret that was set, replaced or revoked is a change of configuration: its row is
 * written like any other (`logMcpAuditDurable`: awaited, tried again, and a row that still cannot be written is reported
 * by the stable log event `mcp.audit.write_failed`, while the change stays stored). A refusal (`denied`) is written by the
 * connector admission for every wrong guess and stays best-effort: its volume is the caller's to choose.
 */
export async function writeHeaderSecretAudit(
  tenantDbName: string,
  target: HeaderSecretTarget,
  event: HeaderSecretAuditEvent,
  who?: McpAuditContext,
): Promise<void> {
  const entry = buildHeaderSecretAuditEntry(target, event, who);
  if (event.kind === 'denied') await logMcpAudit(tenantDbName, entry);
  else await logMcpAuditDurable(tenantDbName, entry);
}

// ── Set, replace ───────────────────────────────────────────────────────────

export type HeaderSecretInput = { mode: 'generate' } | { mode: 'custom'; value: string };

export interface SetHeaderSecretOptions {
  /** The user who acts. */
  setBy: string;
  /** Their audit context (address, agent); the row is attributed to `audit.performedBy` when given. */
  audit?: McpAuditContext;
  /** On a replace: how long the old secret keeps working, 0 to 86 400 seconds. Default 0 (it stops now). */
  graceSeconds?: number;
  /** What the server knows about itself, to spot a typed value built from it. */
  warningContext?: HeaderSecretWarningContext;
  /**
   * The admin confirmed a typed value that has weak shapes. Only the boolean `true` counts: without it such a value is
   * refused (`weak_header_secret`). A generated value is never affected.
   */
  acceptWeak?: boolean;
  /** The clock (tests). */
  now?: Date;
}

export interface SetHeaderSecretResult {
  status: HeaderSecretStatus;
  /** True when a secret was already set (this is a replace). */
  replaced: boolean;
  /** The generated value, ONLY for `mode: 'generate'`, only here: it is never stored and cannot be read again. */
  value?: string;
  /** Weak shapes of a typed value that the admin confirmed (a typed value with any is refused without `acceptWeak`). */
  warnings: HeaderSecretWarning[];
}

/**
 * Sets the server's secret, or replaces it. `generate` makes a new random value and returns it once; `custom` takes the
 * admin's value (12 to 256 printable characters, no space at either end) and never returns it. A typed value with any
 * weak shape (`headerSecretWarnings`) is refused with `HeaderSecretError('weak_header_secret')` (and its `warnings`)
 * unless `options.acceptWeak === true`; the audit row then records only `weakAccepted: true`. A replace advances the
 * generation and, with `graceSeconds`, keeps the old value working until then (one active secret and at most one
 * overlap). Two admins at once: one wins, the other gets `HeaderSecretError('header_secret_changed')`.
 * Throws `HeaderSecretError('invalid_header_secret')` (with `field`) for a value or overlap that cannot be used, and
 * `HeaderSecretError('header_secret_is_api_token')` for a typed value that is or contains an API token (`acceptWeak`
 * does not apply: an API token is never a connector secret).
 */
export async function setHeaderSecret(
  db: DatabaseProvider,
  target: HeaderSecretTarget,
  input: HeaderSecretInput,
  options: SetHeaderSecretOptions,
): Promise<SetHeaderSecretResult> {
  assertRef(target);
  const now = options.now ?? new Date();
  const graceSeconds = options.graceSeconds ?? 0;
  if (!isValidHeaderSecretGrace(graceSeconds)) {
    throw new HeaderSecretError('invalid_header_secret', 'graceSeconds must be a whole number of seconds from 0 to 86400', 'graceSeconds');
  }
  let value: string;
  let source: HeaderSecretSource;
  let warnings: HeaderSecretWarning[] = [];
  if (isRecord(input) && input.mode === 'generate') {
    value = generateHeaderSecretValue();
    source = 'generated';
  } else if (isRecord(input) && input.mode === 'custom') {
    const kind = headerSecretProblemKind(input.value);
    if (kind) throw new HeaderSecretError(headerSecretProblemCode(kind), headerSecretProblemMessage(kind), 'value');
    value = input.value as string;
    source = 'custom';
    warnings = headerSecretWarnings(value, options.warningContext);
    // Weak and not confirmed: refused before anything is read or written. Only codes leave this function.
    if (warnings.length > 0 && options.acceptWeak !== true) {
      throw new HeaderSecretError(
        'weak_header_secret',
        'This secret is a weak choice. Choose a stronger one, or confirm it with acceptWeak: true to use it anyway.',
        undefined,
        warnings,
      );
    }
  } else {
    throw new HeaderSecretError('invalid_header_secret', 'mode must be "generate" or "custom"', 'mode');
  }

  const { exists, stored: current } = await readDoc(db, target);
  const generation = current ? current.generation + 1 : 1;
  const salt = randomBytes(SALT_BYTES).toString('hex');
  const hint = headerSecretHint(value, source);
  const next = buildStored({
    tenantId: target.tenantId,
    serverId: target.serverId,
    generation,
    digest: keyedDigest(HEADER_SECRET_DIGEST_PURPOSE, digestMessage(target, generation, salt, value)),
    salt,
    source,
    length: value.length,
    ...(hint ? { hint } : {}),
    setBy: options.setBy,
    setAt: now.toISOString(),
    ...(current && graceSeconds > 0
      ? {
          previous: {
            digest: current.digest,
            salt: current.salt,
            generation: current.generation,
            source: current.source,
            expiresAt: new Date(now.getTime() + graceSeconds * 1000).toISOString(),
          },
        }
      : {}),
  });

  const id = headerSecretDocId(target.serverId);
  let written: unknown;
  if (!exists) {
    written = await db.iamDocCreate(COLLECTION, id, next as unknown as Record<string, unknown>);
  } else if (current) {
    written = await db.iamDocUpdateIf(COLLECTION, id, { generation: current.generation }, next as unknown as Record<string, unknown>);
  } else {
    // A document that cannot be read (hand-written, damaged) is simply replaced.
    written = await db.iamDocPut(COLLECTION, id, next as unknown as Record<string, unknown>);
  }
  if (!written) {
    throw new HeaderSecretError('header_secret_changed', 'The secret was changed by someone else meanwhile. Reload and try again.');
  }

  const status = statusOf(next, now);
  await writeHeaderSecretAudit(
    target.tenantDbName,
    target,
    current
      ? { kind: 'rotate', before: statusOf(current, now), after: status, graceSeconds, ...(warnings.length ? { weakAccepted: true } : {}) }
      : { kind: 'set', after: status, ...(warnings.length ? { weakAccepted: true } : {}) },
    { ...options.audit, performedBy: options.audit?.performedBy ?? options.setBy },
  );

  return {
    status,
    replaced: current !== null,
    ...(source === 'generated' ? { value } : {}),
    warnings,
  };
}

// ── Revoke ─────────────────────────────────────────────────────────────────

export interface RevokeHeaderSecretOptions {
  reason: HeaderSecretRevokeReason;
  performedBy: string;
  audit?: McpAuditContext;
  now?: Date;
}

/**
 * Deletes the server's secret document: the secret stops working on the next request on every node, together with the
 * old one still in an overlap window. Idempotent. Not conditioned on the generation: an emergency revoke is never lost
 * to someone else's edit. Returns whether a document was removed; an audit row is written when a secret was set.
 */
export async function revokeHeaderSecret(
  db: DatabaseProvider,
  target: HeaderSecretTarget,
  options: RevokeHeaderSecretOptions,
): Promise<{ revoked: boolean }> {
  assertRef(target);
  const now = options.now ?? new Date();
  const { exists, stored } = await readDoc(db, target);
  if (!exists) return { revoked: false };
  const revoked = await db.iamDocDelete(COLLECTION, headerSecretDocId(target.serverId));
  if (revoked && stored) {
    await writeHeaderSecretAudit(
      target.tenantDbName,
      target,
      { kind: 'revoke', before: statusOf(stored, now), reason: options.reason },
      { ...options.audit, performedBy: options.audit?.performedBy ?? options.performedBy },
    );
  }
  return { revoked };
}

// ── Verify ─────────────────────────────────────────────────────────────────

export type HeaderSecretVerdict =
  | {
      ok: true;
      /** The generation and source of the secret that matched (the previous one's during an overlap): bind a session to it. */
      generation: number;
      source: HeaderSecretSource;
      /** True when the match was the old secret still in its overlap window. */
      previous: boolean;
    }
  | {
      ok: false;
      /** `no_secret`: none set (or unusable); `mismatch`: the value is wrong; `unavailable`: no encryption secret is configured (fails closed). */
      reason: 'no_secret' | 'mismatch' | 'unavailable';
    };

const UNAVAILABLE_LOG_INTERVAL_MS = 60_000;
let lastUnavailableLog = 0;

function logUnavailable(): void {
  const now = Date.now();
  if (now - lastUnavailableLog < UNAVAILABLE_LOG_INTERVAL_MS) return;
  lastUnavailableLog = now;
  logger.error('MCP header secrets cannot be checked: no encryption secret is configured (set PROVIDER_ENCRYPTION_SECRET)');
}

/** True when `stored` equals any candidate. Every candidate is compared, in constant time, with no early exit. */
function digestsMatch(stored: string, candidates: string[]): boolean {
  const expected = Buffer.from(stored, 'hex');
  let matched = false;
  for (const candidate of candidates) {
    const actual = Buffer.from(candidate, 'hex');
    // Both are 32 bytes. (A length mismatch cannot happen for a digest we computed, but timingSafeEqual would throw.)
    if (actual.length === expected.length && timingSafeEqual(actual, expected)) matched = true;
  }
  return matched;
}

/**
 * Does `presented` equal the server's secret (or the previous one, while its overlap lasts)? Reads the document, then
 * always computes both digests (a decoy stands in for an absent secret or overlap) and compares them in constant
 * time, so neither the time nor the answer tells which part was missing. Nothing is cached: a revoke, a replace
 * and the end of an overlap apply on the next request. Fails closed (`unavailable`) when no encryption secret is
 * configured. Never throws for a value or ids it does not like: the answer is a refusal.
 */
export async function verifyHeaderSecret(
  db: DatabaseProvider,
  ref: HeaderSecretRef,
  presented: unknown,
  now: Date = new Date(),
): Promise<HeaderSecretVerdict> {
  const usable = isSafeId(ref.tenantId) && isSafeId(ref.serverId);
  // Ids that cannot be real still cost the same read and the same two digests (of a fixed decoy), then are refused.
  const { stored: found } = await readDoc(db, usable ? ref : DECOY_REF);
  const stored = usable ? found : null;
  const bound = stored ? ref : DECOY_REF;
  const value = isPresentableHeaderSecret(presented) ? presented : null;
  const previous = stored && previousIsActive(stored.previous, now) ? stored.previous : undefined;
  try {
    const attempt = value ?? '';
    const currentCandidates = keyedDigestCandidates(
      HEADER_SECRET_DIGEST_PURPOSE,
      digestMessage(bound, stored?.generation ?? 0, stored?.salt ?? DECOY_SALT, attempt),
    );
    const previousCandidates = keyedDigestCandidates(
      HEADER_SECRET_DIGEST_PURPOSE,
      digestMessage(bound, previous?.generation ?? 0, previous?.salt ?? DECOY_SALT, attempt),
    );
    const currentMatch = digestsMatch(stored?.digest ?? DECOY_DIGEST, currentCandidates);
    const previousMatch = digestsMatch(previous?.digest ?? DECOY_DIGEST, previousCandidates);
    if (stored && value !== null && currentMatch) {
      return { ok: true, generation: stored.generation, source: stored.source, previous: false };
    }
    if (stored && previous && value !== null && previousMatch) {
      return { ok: true, generation: previous.generation, source: previous.source, previous: true };
    }
    return { ok: false, reason: stored ? 'mismatch' : 'no_secret' };
  } catch {
    logUnavailable();
    return { ok: false, reason: 'unavailable' };
  }
}
