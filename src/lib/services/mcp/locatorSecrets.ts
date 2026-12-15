/**
 * Masking for the places where an MCP server's LOCATION can carry a credential.
 *
 * The vault (`secretVault.ts`) seals the upstream auth config and the stdio env. A credential can still end up in the
 * text that says where or how a server runs: in the URL (user info password, a query value, a fragment, a path
 * segment that is a capability token) or in the launch arguments (`--api-key=...`, `--token value`,
 * `Authorization: Bearer ...`, a connection string). Those fields are plain text, so every place that SHOWS them to
 * someone who must not see the credential (a reader of the server, an exported agent manifest, the monitor, an audit
 * row) goes through this module instead.
 *
 * Rules (OWASP MCP Top 10: MCP01, secret exposure):
 * - A masked value keeps its shape (scheme, host, port, path, parameter names, flag names) so a screen stays readable.
 * - Fail closed: a value that cannot be told apart from a credential is masked. Over-masking costs a reader a few
 *   characters; under-masking leaks. But not everything is a credential: a plain query value (`region=eu`,
 *   `page=2`), a UUID or a name stays readable unless its NAME says it is secret (`token`, `key`, `sig` ...), a
 *   secret-named word comes before it in the path (`/token/<value>`, `/webhooks/<id>/<token>`) or its SHAPE says it
 *   is one (a vendor token, a JWT, a long opaque run). A value that is masked for no good reason cannot be copied.
 * - Idempotent: `mask(mask(x)) === mask(x)`. A value that is already masked never changes again, and never turns into
 *   something that looks different on a second pass.
 * - A masked value is a display value, never a credential: `hasLocatorMask` lets a writer refuse to store one.
 *
 * Pure: no I/O. Neither function throws on odd input.
 */

import YAML from 'yaml';
import { API_TOKEN_SHAPE } from '@/lib/services/apiTokens/tokenShape';
import { MCP_SECRET_SHAPE } from './headerSecretPolicy';
import { MCP_SECRET_MASK } from './secretVault';

/** The placeholder a masked locator carries: the same one the vault uses for sealed secrets. */
export const LOCATOR_MASK = MCP_SECRET_MASK;

// ── What a credential looks like ───────────────────────────────────────────

/** Well-known vendor credential shapes, as a whole value. */
const VENDOR_CREDENTIAL =
  /^(?:(?:sk|pk|rk)[-_][A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[abposr]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|ya29\.[A-Za-z0-9._-]{20,})$/;
const JWT_SHAPE = /^eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*$/;
/** An identifier, not a credential by itself: a UUID names a thing. It is masked when a secret-named word comes before it. */
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Telegram bot address segment: `bot<id>:<token>`. */
const BOT_TOKEN_SEGMENT = /^bot\d{3,}:[A-Za-z0-9_-]{20,}$/i;
/** The characters of an opaque token: base64 / base64url / hex / base36, with the separators these alphabets use. */
const OPAQUE_CHARS = /^[A-Za-z0-9_+=-]+$/;
/** Shortest run that is judged by its shape alone: below this an ordinary word or id cannot be told from a token. */
const OPAQUE_MIN_LENGTH = 20;
/** Share of a run's characters that must sit in "mixed" chunks (see `isMixedChunk`) for the run to read as random. */
const OPAQUE_MIXED_SHARE = 0.4;

/**
 * A chunk (the text between two `-` or `_`) that mixes character classes inside itself: digits with letters
 * (`a1b2`), or a case change that is not just a leading capital (`aBcD`). Words (`server`, `Server`, `SERVER`), plain
 * numbers (`2025`) and tiny version marks (`v2`, `4o`) are not.
 */
function isMixedChunk(chunk: string): boolean {
  if (/[A-Za-z]/.test(chunk) && /[0-9]/.test(chunk)) return true;
  return /[a-z]/.test(chunk) && /[A-Z]/.test(chunk.slice(1));
}

/**
 * True when a run looks random: long enough, only token characters, letters AND digits, and either
 * - an uppercase letter inside a chunk next to lowercase letters (`aB`, `kXm`): mixed case is what a token has and a
 *   slug or a title (`Release-Candidate-2024`) does not, or
 * - most of its characters sit in chunks that mix classes (`a1b2c3...`): this keeps `claude-sonnet-4-5-20250929` and
 *   `mcp-server-everything-long-name-v2-final` readable, where only a version mark mixes digits and letters.
 * Separators are not counted: a long base64url token has a growing number of `-` and `_`, and a fixed allowance
 * misses exactly the longest tokens.
 */
function isOpaqueRun(value: string): boolean {
  if (value.length < OPAQUE_MIN_LENGTH || !OPAQUE_CHARS.test(value)) return false;
  if (!/[A-Za-z]/.test(value) || !/[0-9]/.test(value)) return false;
  if (/[a-z]/.test(value) && /[A-Z]/.test(value.replace(/(^|[-_+=])[A-Z]/g, '$1'))) return true;
  let total = 0;
  let mixed = 0;
  for (const chunk of value.split(/[-_+=]+/)) {
    total += chunk.length;
    if (isMixedChunk(chunk)) mixed += chunk.length;
  }
  return total > 0 && mixed >= total * OPAQUE_MIXED_SHARE;
}

/**
 * True when a whole value looks like a credential by its shape alone: a vendor token, a JWT, a platform token or a
 * long random-looking run of letters and digits. A heuristic on purpose (it decides what to HIDE, never what to
 * allow). A UUID is an identifier: it is not hidden by its shape, only after a secret-named word or key.
 */
export function looksLikeCredential(value: string): boolean {
  if (typeof value !== 'string' || value.length < 16 || value === LOCATOR_MASK) return false;
  if (VENDOR_CREDENTIAL.test(value) || JWT_SHAPE.test(value) || BOT_TOKEN_SEGMENT.test(value)) return true;
  if (API_TOKEN_SHAPE.test(value) || MCP_SECRET_SHAPE.test(value)) return true;
  return !UUID_SHAPE.test(value) && isOpaqueRun(value);
}

/** Words that name a credential in a flag, a variable, a header or a parameter (matched whole, any case). */
const SECRET_WORDS = new Set([
  'key', 'keys', 'token', 'tokens', 'secret', 'secrets', 'password', 'passwd', 'passphrase', 'pwd', 'pass',
  'auth', 'authorization', 'credential', 'credentials', 'bearer', 'cookie', 'jwt', 'dsn', 'signature', 'sig', 'pat',
]);
/** Compound names (compared without separators): `apiKey`, `API_KEY`, `access-token`, `clientSecret` ... */
const SECRET_COMPOUND = /apikey|accesskey|secretkey|privatekey|clientsecret|accesstoken|authtoken|sessiontoken|refreshtoken|connectionstring|connstring/;

/** True when a flag, variable or header NAME says its value is a credential. */
export function isSecretName(name: string): boolean {
  if (typeof name !== 'string' || !name) return false;
  if (SECRET_COMPOUND.test(name.toLowerCase().replace(/[-_.\s]/g, ''))) return true;
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[-_.\s]+/)
    .some((word) => SECRET_WORDS.has(word.toLowerCase()));
}

// ── URLs ───────────────────────────────────────────────────────────────────

/** RFC 3986 appendix B: scheme, authority, path, query, fragment. Every string splits into these five parts. */
const URL_PARTS = /^([A-Za-z][A-Za-z0-9+.-]*:)?(\/\/[^/?#]*)?([^?#]*)(\?[^#]*)?(#[\s\S]*)?$/;

function maskAuthority(authority: string): string {
  const body = authority.slice(2);
  const at = body.lastIndexOf('@');
  if (at < 0) return authority;
  const userinfo = body.slice(0, at);
  const host = body.slice(at + 1);
  if (!userinfo) return authority;
  const colon = userinfo.indexOf(':');
  // No password: the user part alone is a bearer-style credential in some schemes (a token as the user name).
  if (colon < 0) return `//${LOCATOR_MASK}@${host}`;
  const user = userinfo.slice(0, colon);
  const password = userinfo.slice(colon + 1);
  const shownUser = looksLikeCredential(user) ? LOCATOR_MASK : user;
  return `//${shownUser}:${password === '' ? '' : LOCATOR_MASK}@${host}`;
}

function decodeText(text: string): string {
  try {
    return decodeURIComponent(text.replace(/\+/g, ' '));
  } catch {
    return text;
  }
}

/** Query parameter names that hold a credential on top of `isSecretName` (compared without separators, any case). */
const QUERY_SECRET_NAME = /^(?:code|sas|sid|session|sessionid|ticket|otp)$/;

/** True when a query parameter NAME says its value is a credential (`token`, `api_key`, `sig`, `code`, `X-Amz-Signature` ...). */
function isSecretQueryName(name: string): boolean {
  for (const candidate of new Set([name, decodeText(name)])) {
    if (isSecretName(candidate) || QUERY_SECRET_NAME.test(candidate.toLowerCase().replace(/[-_.\s]/g, ''))) return true;
  }
  return false;
}

/** A word on its own (`debug`, `sse`, `read-only`): never a credential, kept as it is. */
const PLAIN_WORD = /^[a-z][a-z_-]*$/;

function maskQueryPair(pair: string): string {
  if (pair === '' || pair === LOCATOR_MASK) return pair;
  const eq = pair.indexOf('=');
  // `?abc123`: a bare segment may be a token on its own, unless it is a plain word (`?debug`).
  if (eq < 0) return PLAIN_WORD.test(pair) ? pair : LOCATOR_MASK;
  const name = pair.slice(0, eq);
  const value = pair.slice(eq + 1);
  if (value === '' || value === LOCATOR_MASK) return pair;
  // Only a credential-named parameter or a credential-shaped value is hidden: `?region=eu` and `?page=2` are not secrets.
  if (isSecretQueryName(name) || looksLikeCredential(value) || looksLikeCredential(decodeText(value))) {
    return `${name}=${LOCATOR_MASK}`;
  }
  return pair;
}

/**
 * Path words after which the next segments hold a credential. `strong`: whatever the segment looks like (`/token/x`,
 * `/api-key/x`). Not strong: only a segment that is not a plain lowercase word (`/auth/login` stays, `/auth/Xy9Zq`
 * goes). `count` is how many segments follow: a Slack hook is `/services/<team>/<bot>/<secret>`, a Discord one
 * `/webhooks/<id>/<token>`.
 */
function pathWord(segment: string): { count: number; strong: boolean } | undefined {
  const lower = segment.toLowerCase();
  if (lower.includes('webhook') || lower === 'hook' || lower === 'hooks') return { count: 2, strong: false };
  if (lower === 'services') return { count: 3, strong: false };
  if (lower === 'bot' || lower === 'bots') return { count: 1, strong: false };
  if (/^(?:auth|authorization|pass|pat|dsn|cookie)$/.test(lower)) return { count: 1, strong: false };
  return isSecretName(segment) ? { count: 1, strong: true } : undefined;
}

/** A segment a weak path word leaves alone: a plain lowercase word or a version mark (`login`, `v2`). */
const PLAIN_SEGMENT = /^(?:[a-z][a-z-]*|v\d+(?:\.\d+)*)$/;

/**
 * The segments of a path with the credential ones masked: a segment that looks like a credential by its shape (a UUID
 * does not), and the segments that follow a secret-named word. A path word itself is never masked, so masking twice
 * gives the same text as masking once.
 */
function maskPath(path: string): string {
  let follow = 0;
  let strong = false;
  return path
    .split('/')
    .map((segment) => {
      if (segment === '') return segment;
      if (looksLikeCredential(segment)) {
        if (follow > 0) follow -= 1;
        return LOCATOR_MASK;
      }
      const word = pathWord(segment);
      if (word) {
        follow = word.count;
        strong = word.strong;
        return segment;
      }
      if (segment === LOCATOR_MASK) {
        if (follow > 0) follow -= 1;
        return segment;
      }
      if (follow > 0) {
        follow -= 1;
        return strong || !PLAIN_SEGMENT.test(segment) ? LOCATOR_MASK : segment;
      }
      return segment;
    })
    .join('/');
}

/**
 * A URL with its credential parts masked and everything else kept as written: the user info password (a user name
 * that is itself a token too), the query values whose parameter is credential-named or whose value looks like a
 * credential, the fragment, and the path segments that look like a credential or follow a secret-named word.
 * Text that is not a URL is treated as path, query and fragment, so a value that fails URL parsing is masked the same
 * way instead of being passed through.
 */
export function maskLocatorUrl(url: string): string {
  if (typeof url !== 'string') return LOCATOR_MASK;
  const parts = URL_PARTS.exec(url);
  if (!parts) return LOCATOR_MASK;
  const [, scheme = '', authority = '', path = '', query = '', fragment = ''] = parts;
  const maskedQuery = query.length > 1 ? `?${query.slice(1).split('&').map(maskQueryPair).join('&')}` : query;
  const maskedFragment = fragment.length > 1 && fragment.slice(1) !== LOCATOR_MASK ? `#${LOCATOR_MASK}` : fragment;
  return `${scheme}${authority ? maskAuthority(authority) : ''}${maskPath(path)}${maskedQuery}${maskedFragment}`;
}

// ── Launch arguments ───────────────────────────────────────────────────────

/** A URL anywhere inside an argument (`scheme://...` up to whitespace or a quote). */
const URL_IN_TEXT = /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s'"<>]+/g;
/** An address without a scheme (`hooks.example.com/services/T0/B0/x`): host name, then a path. */
const HOST_AND_PATH = /^(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}(?::\d+)?\/\S*$/;
/** `Name: value` (a header given as one argument). */
const HEADER_FORM = /^([A-Za-z][A-Za-z0-9_-]*)(\s*:\s*)([\s\S]+)$/;
/** `--name=value`, `NAME=value`, `name=value`. */
const ASSIGNMENT = /^(-{0,2})([A-Za-z_][A-Za-z0-9_.-]*)=([\s\S]*)$/;
/** A long flag on its own or with a value (`--other`, `--other=x`): not a secret VALUE for the flag before it. */
const LONG_FLAG = /^--[A-Za-z][A-Za-z0-9_.-]*(?:=|$)/;
/** A flag with no value attached (`--api-key`, `-token`). */
const BARE_FLAG = /^-{1,2}([A-Za-z][A-Za-z0-9_.-]*)$/;
const BEARER_FORM = /\b(Bearer|Basic)(\s+)([A-Za-z0-9._~+/=-]{8,})/gi;
const MAX_JSON_DEPTH = 6;

function maskBearer(text: string): string {
  return text.replace(BEARER_FORM, (whole, scheme: string, space: string, token: string) => (
    /\d/.test(token) || /[A-Z].*[A-Z]/.test(token) || /[._~+/=-]/.test(token) ? `${scheme}${space}${LOCATOR_MASK}` : whole
  ));
}

function maskJsonValue(value: unknown, depth: number): unknown {
  if (depth > MAX_JSON_DEPTH) return LOCATOR_MASK;
  if (typeof value === 'string') return maskArgText(value);
  if (Array.isArray(value)) return value.map((item) => maskJsonValue(item, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = isSecretName(key) && item !== null && item !== '' && item !== LOCATOR_MASK ? LOCATOR_MASK : maskJsonValue(item, depth + 1);
    }
    return out;
  }
  return value;
}

/** A JSON object or array given as one argument: secret-named keys and credential-looking strings masked. */
function maskJsonText(text: string): string | undefined {
  const trimmed = text.trim();
  if (!(trimmed.startsWith('{') || trimmed.startsWith('['))) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  const masked = JSON.stringify(maskJsonValue(parsed, 0));
  return masked === JSON.stringify(parsed) ? text : masked;
}

/** One argument (or the value part of one) with its credential parts masked. */
function maskArgText(raw: string): string {
  if (raw === '' || raw === LOCATOR_MASK) return raw;

  const json = maskJsonText(raw);
  if (json !== undefined) return json;

  const text = raw.replace(URL_IN_TEXT, (found) => maskLocatorUrl(found));

  // `--api-key=...`, `API_KEY=...`, `Authorization: ...`: a credential-named variable or header owns everything after
  // the separator (even a `;`).
  const assignment = ASSIGNMENT.exec(text);
  if (assignment && isSecretName(assignment[2])) {
    const [, dashes, name, value] = assignment;
    return value === '' || value === LOCATOR_MASK ? text : `${dashes}${name}=${LOCATOR_MASK}`;
  }
  const header = HEADER_FORM.exec(text);
  if (header && isSecretName(header[1]) && !header[3].startsWith('//')) {
    return header[3] === LOCATOR_MASK ? text : `${header[1]}${header[2]}${LOCATOR_MASK}`;
  }

  // `Server=db;Password=x`: the pieces of a connection string, each masked on its own.
  if (text.includes(';')) return text.split(';').map((piece) => maskArgText(piece)).join(';');

  if (assignment) return `${assignment[1]}${assignment[2]}=${maskArgText(assignment[3])}`;

  const bearer = maskBearer(text);
  if (bearer !== text) return bearer;
  if (HOST_AND_PATH.test(text)) return maskLocatorUrl(`//${text}`).slice(2);
  return looksLikeCredential(text) ? LOCATOR_MASK : text;
}

/**
 * Launch arguments with their credential parts masked, same length and order. Recognised forms: `--flag=value` and
 * `NAME=value` with a credential-named flag or variable, `--flag value` (the value is the next argument), a header
 * (`Authorization: Bearer x`, `X-Api-Key: x`), `Bearer x`, a URL with user info or query values (a connection
 * string), a JSON object with credential-named keys, `;`-separated connection-string pieces, and a bare argument
 * that looks like a credential. Anything else is kept as written. An argument that is not text is masked whole.
 */
export function maskArgs(args: readonly unknown[]): string[] {
  const out: string[] = [];
  let maskNext = false;
  for (const arg of args) {
    if (typeof arg !== 'string') {
      out.push(LOCATOR_MASK);
      maskNext = false;
      continue;
    }
    if (maskNext && !LONG_FLAG.test(arg)) {
      out.push(arg === '' ? arg : LOCATOR_MASK);
      maskNext = false;
      continue;
    }
    maskNext = false;
    out.push(maskArgText(arg));
    const flag = BARE_FLAG.exec(arg);
    if (flag && isSecretName(flag[1])) maskNext = true;
  }
  return out;
}

/** True when a value (or any entry of a list) carries the mask placeholder: it is a display value, not a credential to store. */
export function hasLocatorMask(value: string | readonly string[] | null | undefined): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.includes(LOCATOR_MASK);
  return value.some((entry) => typeof entry === 'string' && entry.includes(LOCATOR_MASK));
}

// ── OpenAPI specifications ─────────────────────────────────────────────────

/**
 * An OpenAPI document names the address it is served from in `servers[].url` (Swagger 2: `basePath`), and a stored
 * server's or tool's base URL is taken from there. So the same credential that `maskLocatorUrl` hides in the base URL
 * sits in the document text; the display of a document goes through `maskOpenApiSpecServers` too.
 */

const MAX_SPEC_DEPTH = 40;

/** Calls `visit(holder, key)` for every place of a parsed document that holds server addresses: `servers` anywhere, a link's `server`. */
function visitServerHolders(
  node: unknown,
  visit: (holder: Record<string, unknown>, key: 'servers' | 'server') => void,
  depth = 0,
  seen = new WeakSet<object>(),
): void {
  if (depth > MAX_SPEC_DEPTH || !node || typeof node !== 'object' || seen.has(node)) return;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const item of node) visitServerHolders(item, visit, depth + 1, seen);
    return;
  }
  const holder = node as Record<string, unknown>;
  for (const key of Object.keys(holder)) {
    if (key === 'servers' || key === 'server') visit(holder, key);
    visitServerHolders(holder[key], visit, depth + 1, seen);
  }
}

/** The entries of a `servers` / `server` value: a list, or one entry. An entry is a server object or (malformed) an address text. */
const serverEntries = (value: unknown): unknown[] => (Array.isArray(value) ? value : [value]);

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** The `variables` of a server object that are objects: `[name, variable]`. */
function serverVariables(server: Record<string, unknown>): Array<[string, Record<string, unknown>]> {
  if (!isRecord(server.variables)) return [];
  return Object.entries(server.variables).filter((entry): entry is [string, Record<string, unknown>] => isRecord(entry[1]));
}

interface ParsedSpec {
  value: Record<string, unknown>;
  format: 'json' | 'yaml';
  pretty: boolean;
}

function parseSpecText(text: string): ParsedSpec | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    const value: unknown = JSON.parse(trimmed);
    if (isRecord(value)) return { value, format: 'json', pretty: trimmed.includes('\n') };
  } catch {
    // not JSON: try YAML
  }
  try {
    // 'error' silences warnings only: a syntax error still throws, and the text is then not passed on.
    const value: unknown = YAML.parse(trimmed, { logLevel: 'error' });
    if (isRecord(value)) return { value, format: 'yaml', pretty: true };
  } catch {
    // not YAML either
  }
  return undefined;
}

/**
 * An OpenAPI document (JSON or YAML text, as stored) with the credential parts of its server addresses hidden:
 * `servers[].url` (and a link's `server.url`) goes through `maskLocatorUrl`, a server variable's default is hidden
 * when the variable is credential-named or the default looks like a credential (its `enum` goes with it, so the
 * document stays valid), and a Swagger 2 `basePath` is masked as a path. The document is parsed, masked and written
 * back in the form it had (compact or indented JSON, YAML); one with nothing to hide is returned exactly as it was.
 * A text that cannot be read as a document is replaced whole by the placeholder: it is never passed on unmasked.
 */
export function maskOpenApiSpecServers(spec: string): string {
  if (typeof spec !== 'string') return LOCATOR_MASK;
  if (spec === LOCATOR_MASK || spec.trim() === '') return spec;
  const parsed = parseSpecText(spec);
  if (!parsed) return LOCATOR_MASK;
  let changed = false;
  const maskAddress = (address: string): string => {
    const masked = maskLocatorUrl(address);
    if (masked !== address) changed = true;
    return masked;
  };
  const maskEntry = (entry: unknown): unknown => {
    if (typeof entry === 'string') return maskAddress(entry);
    if (!isRecord(entry)) return entry;
    if (typeof entry.url === 'string') entry.url = maskAddress(entry.url);
    for (const [name, variable] of serverVariables(entry)) {
      const value = variable.default;
      if (typeof value !== 'string' || value === '' || value === LOCATOR_MASK) continue;
      if (isSecretQueryName(name) || looksLikeCredential(value) || looksLikeCredential(decodeText(value))) {
        variable.default = LOCATOR_MASK;
        delete variable.enum;
        changed = true;
      }
    }
    return entry;
  };
  visitServerHolders(parsed.value, (holder, key) => {
    const value = holder[key];
    holder[key] = Array.isArray(value) ? value.map(maskEntry) : maskEntry(value);
  });
  if (typeof parsed.value.basePath === 'string') parsed.value.basePath = maskAddress(parsed.value.basePath);
  if (!changed) return spec;
  return parsed.format === 'yaml' ? YAML.stringify(parsed.value) : JSON.stringify(parsed.value, null, parsed.pretty ? 2 : 0);
}

/**
 * True when an OpenAPI document still carries the placeholder in a server address (or is the placeholder): the
 * address it describes cannot be used, so a server or tool must not be created from it. A text that cannot be read
 * as a document counts when it holds the placeholder anywhere.
 */
export function hasMaskedOpenApiSpecServers(spec: string | null | undefined): boolean {
  if (typeof spec !== 'string' || spec === '') return false;
  const parsed = parseSpecText(spec);
  if (!parsed) return spec.includes(LOCATOR_MASK);
  const marked = (value: unknown): boolean => typeof value === 'string' && value.includes(LOCATOR_MASK);
  let found = marked(parsed.value.basePath);
  visitServerHolders(parsed.value, (holder, key) => {
    for (const entry of serverEntries(holder[key])) {
      if (marked(entry)) found = true;
      if (!isRecord(entry)) continue;
      if (marked(entry.url)) found = true;
      for (const [, variable] of serverVariables(entry)) if (marked(variable.default)) found = true;
    }
  });
  return found;
}
