/**
 * Redaction for the diagnostics report.
 *
 * The report is built by allowlisting (see configView.ts and report.ts): a field is shown only when it is listed as
 * safe to show. Free text is the exception it cannot avoid (the message of a failed health check, the reason a
 * background job failed, a path that failed): every such text goes through `scrubText`, the one scrubber, before it
 * reaches the page, the support bundle or the doctor CLI. It never decides on its own that something is safe to show;
 * it removes what can authenticate, in layers, and fails closed: once a secret is named, everything up to a boundary
 * it is sure of goes, and when it is not sure, the rest of the line goes.
 *
 * 0. `\uXXXX` and `%XX` escapes of name characters (letters, digits, `_.-`) and of `=`/`:` are decoded, so an escaped
 *    or URL-encoded name (`password`, `password%3D…`) is read as the name it spells.
 * 1. PEM blocks.
 * 2. JSON found in the text is parsed and walked: the value of every secret-named key (`isSecretName`, on the name
 *    normalized to letters and digits, so `x-api-key`, `X_API_KEY` and `password` are all seen) is replaced, and
 *    every string in it is scrubbed again (JSON inside a JSON string). When there is more JSON than it parses (the
 *    attempt budget), an object that does not parse, or nesting deeper than it follows, the text also gets the strict
 *    line scrub (below).
 * 3. HTTP authorization schemes (`Bearer …`, `Basic …`, `Digest …`): the rest of the line.
 * 4. `key=value`, `key: value`, `"key": "value"` and `'key': 'value'` pairs whose key names a secret. The value is
 *    removed to the end of its line (commas, semicolons, spaces and quotes inside it do not end it), except a quoted
 *    value or a JSON value that closes cleanly: it ends at the quote of its own escape level (an escaped quote inside
 *    a password does not end it) when what follows is a field boundary (space, `,;&)]}>`), and otherwise the rest of
 *    the line goes too. A header-style secret (`X-Api-Key: …`, `Cookie: …`, any secret name with `:` and no quotes)
 *    always loses the whole rest of its line. A quote that never closes takes the rest of the text. A value that
 *    already starts with `[redacted]` is not trusted to be redacted: it is removed like any other.
 * 5. URLs keep scheme, host, port and path only: user information, query and fragment are replaced.
 * 6. Known token shapes (JWT, `sk-`, AWS, GitHub, Slack, Google) and any long opaque token (mixed-case letters and
 *    digits, or a long hex string) wherever it stands.
 * 7. E-mail addresses (the report holds no personal data).
 *
 * Strict line scrub: on every line, everything after the first secret-named word goes. It never passes text through.
 */

import { createHash } from 'node:crypto';
import { redactSecrets } from '@/lib/providers/contracts/azure/blobErrors';

/** The longest free-text message the report keeps (a stack trace or a provider body is cut here). */
export const MAX_MESSAGE_CHARS = 300;

/** What a removed value is replaced with. */
export const REDACTED = '[redacted]';

/** Text longer than this is cut before it is scrubbed (the result is cut much shorter anyway). */
const MAX_INPUT_CHARS = 16_384;

/** How deep JSON inside JSON strings is followed. */
const MAX_DEPTH = 4;

/**
 * Whether a field name names a secret. Compared on the name reduced to lower-case letters and digits, so every
 * spelling (`api_key`, `x-api-key`, `ApiKey`, `X-API-KEY`) is one name. Used by the free-text scrubber, by
 * `scrubValue`, and as a guard on top of the configuration allowlist (a listed section that later gains a secret field
 * still hides it); never as the only reason to show a field. A name that is not a secret but matches (`cacheKey`,
 * `primaryKey`) only costs a value in the report.
 */
export function isSecretName(name: string): boolean {
  const normalized = name.replace(/[^a-z0-9]/gi, '').toLowerCase();
  if (!normalized) return false;
  return SECRET_NAME.test(normalized);
}

// `key$` and not `keys$`, `sessionid` and not `session`, `auth` only as the whole name, its suffix or a known
// credential compound: a count such as `maxTrackedKeys`, `maxSessions` or `authorizeTimeoutSeconds` is not a secret.
const SECRET_NAME = new RegExp([
  'secret', 'passw', 'passphrase', 'pwd', '^pass$', 'token', 'credential', 'cookie', '^session$', 'sessionid',
  'authorization', '^auth$', 'auth$', '^xauth', 'auth(?:key|header|code|string|data|value)', 'bearer', 'signature',
  '^sig$', '^sas$', '^jwt$', 'otp$', '^pin$', 'hmac', 'salt$', 'privatekey', 'apikey', 'key$', 'keyid$',
  'connectionstring', '^connstr$', '^dsn$',
].join('|'));

/** How many `{`/`[` the JSON layer tries to parse in one text before it gives up and falls back to the strict scrub. */
const MAX_JSON_ATTEMPTS = 64;

// ---------------------------------------------------------------------------------------------------------------
// Layer 0: escaped name characters
// ---------------------------------------------------------------------------------------------------------------

const NAME_CHAR = /^[A-Za-z0-9_.-]$/;

/** `\uXXXX` (any number of backslashes before it) and `%XX` that spell a name character, `=` or `:` decoded; any other
 *  escape is left as it is (decoding a quote or a comma could change where a value ends). */
function decodeNameEscapes(text: string): string {
  return text
    .replace(/\\+u([0-9a-fA-F]{4})/g, (all, hex: string) => {
      const ch = String.fromCharCode(parseInt(hex, 16));
      return NAME_CHAR.test(ch) ? ch : all;
    })
    .replace(/%([0-9a-fA-F]{2})/g, (all, hex: string) => {
      const ch = String.fromCharCode(parseInt(hex, 16));
      return NAME_CHAR.test(ch) || ch === '=' || ch === ':' ? ch : all;
    });
}

// ---------------------------------------------------------------------------------------------------------------
// Strict line scrub: the fallback that never passes text through
// ---------------------------------------------------------------------------------------------------------------

const WORD = /[A-Za-z0-9_.-]+/g;

/** On every line, everything after the first secret-named word removed (`… password [redacted]`). */
export function strictLineScrub(text: string): string {
  return text.split(/(\r\n|\r|\n)/).map((line) => {
    WORD.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = WORD.exec(line)) !== null) {
      if (!isSecretName(match[0])) continue;
      const end = match.index + match[0].length;
      return end < line.length ? `${line.slice(0, end)} ${REDACTED}` : line;
    }
    return line;
  }).join('');
}

// ---------------------------------------------------------------------------------------------------------------
// Layer 2: JSON in the text
// ---------------------------------------------------------------------------------------------------------------

/** What the JSON layer could not read: more JSON than the attempt budget, or JSON nested deeper than followed. */
interface ScrubState {
  incomplete: boolean;
}

/** The index just past the JSON value that starts at `start` (`{` or `[`), or -1 when it does not close. */
function jsonEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i += 1;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth === 0) return i + 1;
      if (depth < 0) return -1;
    }
  }
  return -1;
}

function redactJsonValue(value: unknown, depth: number): unknown {
  if (typeof value === 'string') return scrubLayers(value, depth + 1);
  if (Array.isArray(value)) return value.map((item) => redactJsonValue(item, depth));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      out[key] = isSecretName(key) ? REDACTED : redactJsonValue(child, depth);
    }
    return out;
  }
  return value;
}

/** Every JSON object or array in the text, parsed, redacted and written back. Text that does not parse is left to the
 *  key/value layer. When the budget runs out with a bracket still ahead, or the nesting is deeper than followed, the
 *  state is marked incomplete and the caller adds the strict line scrub. */
function redactEmbeddedJson(text: string, depth: number, state: ScrubState): string {
  if (!text.includes('{') && !text.includes('[')) return text;
  if (depth > MAX_DEPTH) {
    state.incomplete = true;
    return text;
  }
  let out = '';
  let from = 0;
  let attempts = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch !== '{' && ch !== '[') continue;
    if (attempts >= MAX_JSON_ATTEMPTS) {
      state.incomplete = true;
      break;
    }
    attempts += 1;
    // An object that does not parse (cut, single-quoted, a key with a space…) may hide a name the key/value layer cannot
    // read: the strict scrub follows. A `[` that does not parse is usually a tag (`[INFO]`) and is left to that layer.
    const end = jsonEnd(text, i);
    if (end < 0) {
      if (ch === '{') state.incomplete = true;
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text.slice(i, end));
    } catch {
      if (ch === '{') state.incomplete = true;
      continue;
    }
    if (!parsed || typeof parsed !== 'object') continue;
    out += text.slice(from, i) + JSON.stringify(redactJsonValue(parsed, depth));
    from = end;
    i = end - 1;
  }
  return out + text.slice(from);
}

// ---------------------------------------------------------------------------------------------------------------
// Layer 4: key/value pairs, escape-aware
// ---------------------------------------------------------------------------------------------------------------

/**
 * A key (optionally quoted, at any escape level) and its separator. The match starts only where a run of name
 * characters (or of backslashes) starts, so a name of any length is read whole and the scan stays linear; a name right
 * after a URL-encoded quote (`%22password%22:`) is read too.
 */
const KEY_VALUE = /(?<![A-Za-z0-9_.\\-](?<!%2[27]))(\\*["']?)([A-Za-z0-9_.-]+)(\\*["']?|%2[27])[ \t]*(=>|[:=])\s*/g;

/** The end (exclusive) of the line `index` is on. */
function lineEnd(text: string, index: number): number {
  for (let i = index; i < text.length; i += 1) {
    if (text[i] === '\n' || text[i] === '\r') return i;
  }
  return text.length;
}

/**
 * Whether a quoted or JSON value that closed at `at` really ended there: the text ends, or a field boundary follows
 * (space, `,;&)]}>`, the other quote, or, inside an escaped string, the enclosing string's delimiter). `"ab"cd` did not
 * end at the second quote.
 */
function closesField(text: string, at: number, opener: string, level: number): boolean {
  if (at >= text.length) return true;
  const ch = text[at];
  if (/[\s,;&)\]}>]/.test(ch)) return true;
  if (ch === '"' || ch === '\'') return ch !== opener || level > 0;
  return ch === '\\' && level > 0;
}

function countBackslashesBefore(text: string, index: number): number {
  let count = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i -= 1) count += 1;
  return count;
}

/**
 * The end (exclusive) of the quoted value whose opening quote, preceded by `level` backslashes, is at `quoteAt`;
 * -1 when it never closes. At escape level n (0 for plain JSON, 1 for JSON inside a JSON string, 3, 7, …) the
 * closing quote is preceded by a run of backslashes r with r ≡ n (mod 2(n+1)); a quote escaped inside the value has
 * a different run, so `"ab\"cd"` ends after `cd`, not after `ab`.
 */
function quotedEnd(text: string, quoteAt: number, level: number): number {
  const quote = text[quoteAt];
  const modulus = 2 * (level + 1);
  for (let i = quoteAt + 1; i < text.length; i += 1) {
    if (text[i] !== quote) continue;
    if (countBackslashesBefore(text, i) % modulus === level % modulus) return i + 1;
  }
  return -1;
}

/** Whether `text.slice(start, end)` is a JSON object or array. */
function isJson(text: string, start: number, end: number): boolean {
  try {
    const parsed: unknown = JSON.parse(text.slice(start, end));
    return Boolean(parsed) && typeof parsed === 'object';
  } catch {
    return false;
  }
}

/**
 * Where the value of a secret that starts at `valueStart` ends, and what replaces it. The default is the end of the
 * line: commas, semicolons, spaces, quotes and `[redacted]` inside the value do not end it. Only a quoted value whose
 * quote closes at its own escape level, or a JSON value that parses, followed by a field boundary, ends earlier.
 */
function secretValueSpan(text: string, valueStart: number, headerStyle: boolean): { end: number; replacement: string } {
  const toLineEnd = { end: lineEnd(text, valueStart), replacement: REDACTED };
  if (headerStyle) return toLineEnd;
  let level = 0;
  while (text[valueStart + level] === '\\') level += 1;
  const opener = text[valueStart + level];
  if (opener === '"' || opener === '\'') {
    const delimiter = text.slice(valueStart, valueStart + level + 1);
    const end = quotedEnd(text, valueStart + level, level);
    if (end < 0) return { end: text.length, replacement: `${delimiter}${REDACTED}` };
    if (closesField(text, end, opener, level)) return { end, replacement: `${delimiter}${REDACTED}${delimiter}` };
    return { end: lineEnd(text, end), replacement: `${delimiter}${REDACTED}` };
  }
  if (level === 0 && (opener === '{' || opener === '[')) {
    const end = jsonEnd(text, valueStart);
    if (end < 0) return { end: text.length, replacement: REDACTED };
    if (isJson(text, valueStart, end) && closesField(text, end, opener, 0)) return { end, replacement: REDACTED };
    return { end: lineEnd(text, end), replacement: REDACTED };
  }
  return toLineEnd;
}

function redactKeyValues(text: string): string {
  let out = '';
  let from = 0;
  KEY_VALUE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = KEY_VALUE.exec(text)) !== null) {
    const valueStart = match.index + match[0].length;
    if (!isSecretName(match[2]) || valueStart >= text.length) continue;
    // `X-Api-Key: …`, `Cookie: …`, `password: …`: a secret name with `:` and no quotes is a header or a YAML line.
    const headerStyle = !match[1] && !match[3] && match[4] === ':';
    const { end: valueEnd, replacement } = secretValueSpan(text, valueStart, headerStyle);
    if (valueEnd <= valueStart) continue;
    out += text.slice(from, valueStart) + replacement;
    from = valueEnd;
    KEY_VALUE.lastIndex = Math.max(valueEnd, valueStart + 1);
  }
  return out + text.slice(from);
}

// ---------------------------------------------------------------------------------------------------------------
// Layers 1, 3, 5, 6, 7: shapes
// ---------------------------------------------------------------------------------------------------------------

const PEM_BLOCK = /-----BEGIN ([A-Z0-9 ]+)-----[\s\S]*?(?:-----END \1-----|$)/g;

/** An authorization scheme and its credentials, to the end of the line (`Digest u="…", response="…"` has commas). */
const AUTH_SCHEMES: ReadonlyArray<[RegExp, string]> = [
  [/\b(Bearer|Basic|Digest|Negotiate|NTLM|SharedKey|SharedKeyLite)\s+[A-Za-z0-9._~+/=:-]{8,}[^\r\n]*/gi, `$1 ${REDACTED}`],
  [/\b(Token|ApiKey)\s+[A-Za-z0-9._~+/=:-]{16,}[^\r\n]*/gi, `$1 ${REDACTED}`],
];

/** A URL: scheme, user information (greedy to the last `@` before the host), host, path, query, fragment. */
const URL_PATTERN = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/?#"'<>]*@)?([^\s/?#"'<>]*)([^\s?#"'<>]*)(\?[^\s#"'<>]*)?(#[^\s"'<>]*)?/gi;

const TOKEN_SHAPES: ReadonlyArray<RegExp> = [
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{16,}/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
];

/** A run of characters a token is made of (base64, base64url, hex). */
const TOKEN_RUN = /[A-Za-z0-9+/=_-]{20,}/g;

/** Whether a segment is an opaque token: long, with upper- and lower-case letters and digits (random base64), or a
 *  long hex string (a key or a signature). A UUID (dashes) or a 24-character object id stays. */
function isOpaqueSegment(segment: string): boolean {
  return (segment.length >= 20 && /[A-Z]/.test(segment) && /[a-z]/.test(segment) && /[0-9]/.test(segment))
    || (segment.length >= 32 && /^[0-9a-fA-F]+$/.test(segment));
}

/** A run with an opaque token removed: in a path (`/a/<token>/b`) the token segment only; any other run (a base64
 *  value may contain `/`) as a whole. */
function redactOpaqueRun(run: string): string {
  const segments = run.split('/');
  if (!segments.some(isOpaqueSegment)) return run;
  if (!run.startsWith('/')) return REDACTED;
  return segments.map((segment) => (isOpaqueSegment(segment) ? REDACTED : segment)).join('/');
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;

function scrubLayers(input: string, depth: number): string {
  let text = decodeNameEscapes(input.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ''));
  const state: ScrubState = { incomplete: false };
  text = text.replace(PEM_BLOCK, '[redacted PEM block]');
  text = redactEmbeddedJson(text, depth, state);
  for (const [pattern, replacement] of AUTH_SCHEMES) text = text.replace(pattern, replacement);
  text = redactKeyValues(text);
  text = text.replace(URL_PATTERN, (_all, scheme: string, userinfo?: string, host?: string, pathPart?: string, query?: string, fragment?: string) =>
    `${scheme}${userinfo ? `${REDACTED}@` : ''}${host ?? ''}${pathPart ?? ''}${query ? `?${REDACTED}` : ''}${fragment ? `#${REDACTED}` : ''}`);
  for (const pattern of TOKEN_SHAPES) text = text.replace(pattern, REDACTED);
  text = text.replace(TOKEN_RUN, redactOpaqueRun);
  text = text.replace(EMAIL, '[email]');
  if (state.incomplete) text = strictLineScrub(text);
  return redactSecrets(text);
}

/**
 * Free text made safe to show (the one scrubber; see the layers above): credentials, secret-named values, tokens,
 * private keys and e-mail addresses removed, control characters dropped, and the text cut to `max` characters.
 */
export function scrubText(value: unknown, max = MAX_MESSAGE_CHARS): string {
  const raw = typeof value === 'string' ? value : value instanceof Error ? value.message : String(value ?? '');
  const text = scrubLayers(raw.length > MAX_INPUT_CHARS ? raw.slice(0, MAX_INPUT_CHARS) : raw, 0);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * Where a URL points, without anything that could authenticate: scheme, host and port only (no user, password,
 * path, query or fragment). Null when the value is not a URL this can read; the caller then shows only that it is
 * set.
 */
export function urlTarget(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (!parsed.hostname) return null;
  return `${parsed.protocol}//${parsed.host}`;
}

/** A path with only its last segment kept when it is long, so a home directory or a customer name in a path is not
 *  repeated in a bundle that leaves the installation. */
export function pathTail(value: string): string {
  const parts = value.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 2) return value;
  return `…/${parts.slice(-2).join('/')}`;
}

/**
 * A value of unknown shape (the `details` of a health check, the metrics of a background job) reduced to what is safe
 * to show: numbers, booleans and null as they are; strings scrubbed; objects and arrays walked to a small depth and
 * width. Keys that name a secret are dropped altogether.
 */
export function scrubValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return scrubText(value, 200);
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (depth >= 3) return '[…]';
  if (Array.isArray(value)) {
    const items = value.slice(0, 20).map((item) => scrubValue(item, depth + 1));
    return value.length > 20 ? [...items, `[+${value.length - 20} more]`] : items;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>).slice(0, 40)) {
      if (isSecretName(key)) continue;
      out[key] = scrubValue(child, depth + 1);
    }
    return out;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// Uncontrolled text is not exported: it is described. Scrubbing free text can always be bypassed by a format nobody
// thought of, so an error message, an upstream body, a stack or a header value never reaches the report, the bundle
// or the CLI. What does is a stable code, a trusted template chosen by that code, and a short fingerprint with which
// support can match the same failure in the logs.
// ---------------------------------------------------------------------------------------------------------------

/** Trusted templates, chosen by a stable error code. The text is ours; nothing of the failure is in it. */
const ERROR_TEMPLATES: Readonly<Record<string, string>> = {
  ECONNREFUSED: 'The connection was refused.',
  ECONNRESET: 'The connection was reset.',
  ETIMEDOUT: 'The connection timed out.',
  ESOCKETTIMEDOUT: 'The connection timed out.',
  ENOTFOUND: 'The host name could not be resolved.',
  EAI_AGAIN: 'The host name could not be resolved (temporary).',
  EHOSTUNREACH: 'The host is unreachable.',
  ENETUNREACH: 'The network is unreachable.',
  EPIPE: 'The connection was closed.',
  EACCES: 'Permission denied.',
  ENOENT: 'Not found.',
  EAUTH: 'Authentication was rejected.',
  ECONNECTION: 'The connection could not be made.',
  ESOCKET: 'A socket error occurred.',
  CERT_HAS_EXPIRED: 'A TLS certificate has expired.',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'The TLS certificate is self-signed.',
  SELF_SIGNED_CERT_IN_CHAIN: 'The TLS certificate chain holds a self-signed certificate.',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'The TLS certificate could not be verified.',
  ERR_TLS_CERT_ALTNAME_INVALID: 'The TLS certificate does not match the host name.',
  TIMEOUT: 'The check timed out.',
  ABORTED: 'The check was aborted.',
};

export interface SafeErrorInfo {
  /** A code from the allowlist (`ECONNREFUSED`, `HTTP_503`, `TIMEOUT`, …), or `unknown`. */
  code: string;
  /** The constructor name of an unknown error (letters and digits only, 40 characters at most). */
  kind?: string;
  /** Short sha256 of the message, for matching the same failure in the logs; never the text. */
  fingerprint?: string;
}

function fingerprintOf(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 8);
}

function messageOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.message;
  if (value && typeof value === 'object' && typeof (value as { message?: unknown }).message === 'string') {
    return (value as { message: string }).message;
  }
  return String(value ?? '');
}

/** An error as an allowlisted code (or `unknown` with a kind and a fingerprint of its message). */
export function safeErrorInfo(value: unknown): SafeErrorInfo {
  if (value && typeof value === 'object') {
    const record = value as { code?: unknown; status?: unknown; statusCode?: unknown; name?: unknown };
    if (typeof record.code === 'string' && Object.prototype.hasOwnProperty.call(ERROR_TEMPLATES, record.code)) {
      return { code: record.code };
    }
    const status = typeof record.status === 'number' ? record.status : record.statusCode;
    if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599) {
      return { code: `HTTP_${status}` };
    }
    if (record.name === 'TimeoutError') return { code: 'TIMEOUT' };
    if (record.name === 'AbortError') return { code: 'ABORTED' };
  }
  const ctor = value && typeof value === 'object' ? (value as object).constructor?.name : typeof value;
  const kind = typeof ctor === 'string' ? ctor.replace(/[^A-Za-z0-9]/g, '').slice(0, 40) : '';
  return { code: 'unknown', kind: kind || 'unknown', fingerprint: fingerprintOf(messageOf(value)) };
}

/** The one line shown for a failure: code, trusted template, nothing of the failure's own text. */
export function safeError(value: unknown): string {
  const info = safeErrorInfo(value);
  if (info.code === 'unknown') {
    return `Failed (unknown error: ${info.kind}, fingerprint ${info.fingerprint}). The message is not shown; search the logs for the fingerprint.`;
  }
  if (info.code.startsWith('HTTP_')) return `The service answered HTTP ${info.code.slice(5)}.`;
  return `${ERROR_TEMPLATES[info.code]} (${info.code})`;
}

/** A free text we did not write (a message another component or a remote server produced): withheld, with a fingerprint. */
export function withheldText(value: unknown): string {
  return `Message not shown (fingerprint ${fingerprintOf(messageOf(value))}).`;
}

/** A code field (an audit code, an enum): kept only when it looks like an identifier, else `other`. */
export function safeCode(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null;
  return /^([A-Z][A-Z0-9_]{1,39}|[a-z][a-z0-9_]{1,39})$/.test(value) || /^[a-z]+(\.[a-z_]+){0,3}$/.test(value) && value.length <= 60 ? value : 'other';
}

/** Structured details of a health check: numbers and booleans only (every string and key is dropped). */
export function safeDetails(value: unknown, depth = 0): unknown {
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= 3) return null;
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => safeDetails(item, depth + 1)).filter((item) => item !== null);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 30)) {
      if (!/^[A-Za-z][A-Za-z0-9]{0,39}$/.test(key) || isSecretName(key)) continue;
      const kept = safeDetails(item, depth + 1);
      if (kept !== null) out[key] = kept;
    }
    return out;
  }
  return null;
}
