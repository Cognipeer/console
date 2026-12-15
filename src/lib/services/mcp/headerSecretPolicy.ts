/**
 * The policy of a hosted MCP server's header secret: the value a client that cannot hold an API token carries in the
 * server's custom header. The admin types one or lets the console generate one; this file decides what a typed value
 * must look like and which weak shapes are refused unless the admin confirms them ("the final choice is the admin's").
 *
 * Pure: its one import is `apiTokens/tokenShape.ts`, which is pure itself, so a screen can run the same checks as the
 * server. Import it by path (`@/lib/services/mcp/headerSecretPolicy`), never through the `@/lib/services/mcp` barrel,
 * which pulls in server code. The store, the digest and the random source are in `headerSecret.ts` (server only).
 */
import { createApiTokenScanPattern } from '@/lib/services/apiTokens/tokenShape';

// ── Limits ─────────────────────────────────────────────────────────────────

/** The shortest typed value. */
export const HEADER_SECRET_MIN_LENGTH = 12;
/** The longest typed value (also the longest value a request may present). */
export const HEADER_SECRET_MAX_LENGTH = 256;
/** The longest overlap after a replace, in seconds (24 hours). */
export const HEADER_SECRET_GRACE_MAX_SECONDS = 24 * 60 * 60;

// ── Generated values ───────────────────────────────────────────────────────

/** Every generated value starts with this (distinct from `cpeer_`, so a log mask and a secret scanner can find it). */
export const MCP_SECRET_PREFIX = 'cpmcp_';
/** The random bytes of a generated value (256 bits). */
export const GENERATED_HEADER_SECRET_BYTES = 32;

/** A whole value that looks like a generated secret. No flags: safe to share (no `lastIndex` state). */
export const MCP_SECRET_SHAPE = /^cpmcp_[A-Za-z0-9_-]{16,200}$/;

/** True when `value` is, as a whole (nothing around it, not trimmed here), shaped like a generated secret. */
export function isMcpSecretShaped(value: unknown): value is string {
  return typeof value === 'string' && MCP_SECRET_SHAPE.test(value);
}

/**
 * A fresh global pattern for finding generated-secret-shaped substrings inside a longer text (a log line, an error
 * message), to mask them. Unbounded above, so an over-long run is hidden whole. A new object per call: a global pattern
 * keeps state. A typed value has no shape: this finds generated values only.
 */
export function createMcpSecretScanPattern(): RegExp {
  return /cpmcp_[A-Za-z0-9_-]{16,}/g;
}

const BASE64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/**
 * The generated value for `bytes` (`GENERATED_HEADER_SECRET_BYTES` random bytes from the caller's random source):
 * the prefix and the bytes in unpadded base64url, 49 characters for 32 bytes. Pure, so the format is tested without a
 * random source; `headerSecret.ts` supplies the bytes.
 */
export function formatGeneratedHeaderSecret(bytes: Uint8Array): string {
  if (!(bytes instanceof Uint8Array) || bytes.length !== GENERATED_HEADER_SECRET_BYTES) {
    throw new Error(`A generated secret takes exactly ${GENERATED_HEADER_SECRET_BYTES} bytes`);
  }
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const triple = (a << 16) | (b << 8) | c;
    out += BASE64URL[(triple >> 18) & 63] + BASE64URL[(triple >> 12) & 63];
    if (i + 1 < bytes.length) out += BASE64URL[(triple >> 6) & 63];
    if (i + 2 < bytes.length) out += BASE64URL[triple & 63];
  }
  return MCP_SECRET_PREFIX + out;
}

export type HeaderSecretSource = 'generated' | 'custom';

/** The characters of a generated value a screen may show to recognise it later (never more). */
export const HEADER_SECRET_HINT_LENGTH = 4;

/** The hint kept and shown for a value: the last characters of a GENERATED value, nothing for a typed one. */
export function headerSecretHint(value: string, source: HeaderSecretSource): string | undefined {
  return source === 'generated' ? value.slice(-HEADER_SECRET_HINT_LENGTH) : undefined;
}

// ── Validation (typed values: refused) ─────────────────────────────────────

/**
 *  - `type`: not a string;
 *  - `charset`: a character outside printable ASCII (HTTP header values reach a server as latin1, so what was typed
 *    would never match what arrives; a line break would end the header);
 *  - `short` / `long`: outside 12 to 256 characters;
 *  - `edges`: a space at either end (the HTTP stack trims them, so the value would never match);
 *  - `api_token`: the value is an API token or contains one (see `containsApiTokenShape`). Unlike a weak shape this is a
 *    hard refusal: nothing confirms it, `acceptWeak` included.
 */
export type HeaderSecretProblemKind = 'type' | 'charset' | 'short' | 'long' | 'edges' | 'api_token';

/**
 * True when `value` is shaped like an API token, or merely contains a token-shaped run (`cpeer_` and 16 or more token
 * characters) anywhere in it, such as a pasted `Bearer cpeer_...`. An API token is a user-scoped credential and the
 * connector secret exists so that no such credential travels in a second channel, so a token must never become one,
 * with or without text around it. A shape only: nothing here asks whether the token is live.
 */
export function containsApiTokenShape(value: string): boolean {
  return createApiTokenScanPattern().test(value);
}

/** What is wrong with a typed `value`, or null. The value is never trimmed or changed: what is typed is what is stored. */
export function headerSecretProblemKind(value: unknown): HeaderSecretProblemKind | null {
  if (typeof value !== 'string') return 'type';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return 'charset';
  }
  if (value.length < HEADER_SECRET_MIN_LENGTH) return 'short';
  if (value.length > HEADER_SECRET_MAX_LENGTH) return 'long';
  if (value.startsWith(' ') || value.endsWith(' ')) return 'edges';
  if (containsApiTokenShape(value)) return 'api_token';
  return null;
}

/** The message for a problem kind (English, for API errors). It never repeats the value. */
export function headerSecretProblemMessage(kind: HeaderSecretProblemKind): string {
  switch (kind) {
    case 'type':
      return 'the secret must be a string';
    case 'charset':
      return 'use plain keyboard characters only (no accents, no line breaks)';
    case 'short':
      return `use at least ${HEADER_SECRET_MIN_LENGTH} characters`;
    case 'long':
      return `use at most ${HEADER_SECRET_MAX_LENGTH} characters`;
    case 'edges':
      return 'remove the spaces at the start or end';
    case 'api_token':
      return 'an API token cannot be used as a connector secret: type another value or generate one';
  }
}

/** The stable code an API answer carries for a problem kind: `invalid_header_secret`, or for an API token its own. */
export type HeaderSecretProblemCode = 'invalid_header_secret' | 'header_secret_is_api_token';

export function headerSecretProblemCode(kind: HeaderSecretProblemKind): HeaderSecretProblemCode {
  return kind === 'api_token' ? 'header_secret_is_api_token' : 'invalid_header_secret';
}

/** A message when `value` cannot be a typed secret, else null. */
export function headerSecretProblem(value: unknown): string | null {
  const kind = headerSecretProblemKind(value);
  return kind ? headerSecretProblemMessage(kind) : null;
}

/**
 * Whether a value a CLIENT presents could be a secret at all (a string of 1 to 256 printable characters). Looser than
 * the typed-value rules on purpose: it only decides whether the digest is worth computing, never whether a secret is
 * acceptable. A generated value passes it too.
 */
export function isPresentableHeaderSecret(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > HEADER_SECRET_MAX_LENGTH) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

// ── Warnings (weak shapes: refused unless confirmed) ───────────────────────

/**
 * A weak shape of a typed value. The screen shows each one as it is typed; the server refuses a typed value that has any
 * (400 `weak_header_secret`) unless the request confirms it with `acceptWeak: true`. Generated values never have one.
 *
 *  - `low_variety`: very few different characters;
 *  - `context`: contains the server's name or key, or the workspace's slug;
 *  - `common`: a very common value, or a plain pattern (one character repeated, a short unit repeated, a run of
 *    consecutive characters).
 */
export type HeaderSecretWarning = 'low_variety' | 'context' | 'common';

/** Every warning code, in the order `headerSecretWarnings` returns them. */
export const HEADER_SECRET_WARNING_CODES: readonly HeaderSecretWarning[] = ['low_variety', 'context', 'common'];

/** True when `value` is one of the warning codes (to read the list an API answer carries). */
export function isHeaderSecretWarning(value: unknown): value is HeaderSecretWarning {
  return HEADER_SECRET_WARNING_CODES.includes(value as HeaderSecretWarning);
}

/** Fewer different characters than this is `low_variety`. */
export const HEADER_SECRET_MIN_DISTINCT = 6;

/** What the server knows about the place the secret is for, to spot a value built from it. All optional. */
export interface HeaderSecretWarningContext {
  serverKey?: string;
  serverName?: string;
  workspaceSlug?: string;
}

/** Context strings shorter than this prove nothing (a one-letter key is contained in every value). */
const MIN_CONTEXT_LENGTH = 4;

/** Very common values, lower case, letters and digits only. A value is `common` when it is one of them followed by digits only. */
const COMMON_VALUES: readonly string[] = [
  'password', 'passw0rd', 'p4ssw0rd', 'passphrase', 'qwerty', 'qwertyuiop', 'qwertyuiopasdfgh', 'asdfghjkl', 'zxcvbnm',
  'letmein', 'welcome', 'changeme', 'changeit', 'secret', 'supersecret', 'admin', 'administrator', 'iloveyou', 'monkey',
  'dragon', 'trustno1', 'default', 'example', 'sample', 'test', 'testtest', 'token', 'apikey', 'connector', 'mysecret',
  'mypassword', 'abc', 'abcdef', 'abcdefghijkl', 'abcdefghijklmnop', 'secretsecret', 'passwordpassword', 'hunter',
  '123456', '12345678', '123456789', '1234567890',
];

/** One character repeated, a unit of up to four characters repeated, or characters one code point apart all the way. */
function isPlainPattern(value: string): boolean {
  const length = value.length;
  if (length < 2) return false;
  for (let unit = 1; unit <= 4 && unit < length; unit += 1) {
    let repeats = true;
    for (let i = unit; i < length && repeats; i += 1) {
      if (value[i] !== value[i - unit]) repeats = false;
    }
    if (repeats) return true;
  }
  for (const step of [1, -1]) {
    let run = true;
    for (let i = 1; i < length && run; i += 1) {
      if (value.charCodeAt(i) - value.charCodeAt(i - 1) !== step) run = false;
    }
    if (run) return true;
  }
  return false;
}

function isCommonValue(value: string): boolean {
  const lower = value.toLowerCase();
  const alnum = lower.replace(/[^a-z0-9]/g, '');
  if (isPlainPattern(lower) || isPlainPattern(alnum)) return true;
  return COMMON_VALUES.some((word) => alnum.startsWith(word) && /^[0-9]*$/.test(alnum.slice(word.length)));
}

/**
 * Why a typed `value` is a weak choice, in a fixed order. This does not refuse by itself: the store refuses a typed
 * value that has any warning unless the admin confirmed it (`acceptWeak`), and the screen shows them as it is typed.
 * The value must already pass `headerSecretProblemKind`; a value that does not gets no warnings. Generated values are
 * not checked (they are random).
 */
export function headerSecretWarnings(value: string, context: HeaderSecretWarningContext = {}): HeaderSecretWarning[] {
  if (headerSecretProblemKind(value) !== null) return [];
  const warnings: HeaderSecretWarning[] = [];
  if (new Set(value).size < HEADER_SECRET_MIN_DISTINCT) warnings.push('low_variety');
  const lower = value.toLowerCase();
  const names = [context.serverKey, context.serverName, context.workspaceSlug]
    .map((name) => (typeof name === 'string' ? name.trim().toLowerCase() : ''))
    .filter((name) => name.length >= MIN_CONTEXT_LENGTH);
  if (names.some((name) => lower.includes(name))) warnings.push('context');
  if (isCommonValue(value)) warnings.push('common');
  return warnings;
}

// ── Overlap after a replace ────────────────────────────────────────────────

/** A usable overlap: a whole number of seconds from 0 to 24 hours. */
export function isValidHeaderSecretGrace(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= HEADER_SECRET_GRACE_MAX_SECONDS;
}
