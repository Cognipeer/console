/**
 * Structured Logger — Winston-based, ENV-configurable.
 *
 * Features:
 * - JSON format (production) / pretty format (development)
 * - Automatic requestId & tenantId injection from RequestContext
 * - Scoped child loggers via createLogger(scope)
 * - Log level controlled via LOG_LEVEL env
 *
 * Usage:
 *   import { logger, createLogger } from '@/lib/core/logger';
 *
 *   logger.info('Server started');                    // root logger
 *   const log = createLogger('inference');             // scoped
 *   log.info('Chat completion', { model: 'gpt-4' });  // adds scope + requestId
 */

import { Agent as HttpAgent, ClientRequest, IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { inspect } from 'node:util';
import winston from 'winston';
import { API_TOKEN_PREFIX, createApiTokenScanPattern } from '@/lib/services/apiTokens/tokenShape';
import { MCP_SECRET_PREFIX, createMcpSecretScanPattern } from '@/lib/services/mcp/headerSecretPolicy';
import { getConfig } from './config';
import { getRequestContext } from './requestContext';

/* ------------------------------------------------------------------ */
/*  Request-context enrichment format                                 */
/* ------------------------------------------------------------------ */

const requestContextFormat = winston.format((info) => {
  const ctx = getRequestContext();
  if (ctx) {
    info.requestId = info.requestId ?? ctx.requestId;
    if (ctx.tenantId) info.tenantId = info.tenantId ?? ctx.tenantId;
    if (ctx.tenantSlug) info.tenantSlug = info.tenantSlug ?? ctx.tenantSlug;
    if (ctx.userId) info.userId = info.userId ?? ctx.userId;
  }
  return info;
});

/* ------------------------------------------------------------------ */
/*  Secret redaction                                                  */
/* ------------------------------------------------------------------ */

const REDACTED = '[REDACTED]';
/**
 * Object keys whose VALUE is a secret and must never be persisted or shown.
 * Shared with the persisted-log scrubber (see `logRedaction.ts`) so app logs
 * and request-log payloads redact by the same rule.
 */
export const SENSITIVE_KEY_PATTERN = /^(password|passwd|pwd|secret|api[_-]?key|access[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|authorization|bearer|cookie|set[_-]?cookie|token|jwt|encryption[_-]?key|private[_-]?key|x[_-]?api[_-]?key|aws[_-]?secret|secret[_-]?(access[_-]?)?key|session[_-]?token|account[_-]?key|sas[_-]?token|connection[_-]?string)$/i;
const REDACT_MAX_DEPTH = 6;
const CIRCULAR = '[Circular]';

/**
 * The shortest text a credential shape can match: the prefix plus the 16 characters both patterns require. Shorter
 * strings (most of them) are returned without a look.
 */
const MIN_CREDENTIAL_SHAPE_CHARS = Math.min(API_TOKEN_PREFIX.length, MCP_SECRET_PREFIX.length) + 16;

/**
 * Hide every Cognipeer credential by its SHAPE inside a text, wherever the text sits: an API token (`cpeer_...`) and a
 * generated MCP header secret (`cpmcp_...`). Key-name redaction cannot see these: the admin of an MCP server chooses
 * the name of the header that carries one, so a header bag logged under any key name would otherwise print it.
 *
 * What stays is the constant prefix (it says what kind of credential was there and is the same for all of them), never
 * a character of the secret. Only runs of 16 or more characters after the prefix are masked, as the patterns say, so
 * ordinary text that merely mentions a prefix is left alone. A value typed by an admin has no shape and is not found
 * here; its protection is that it never reaches a log. Linear in the text: a prefix test first, then one pass of a
 * pattern with no nested quantifier. `logRedaction.ts` keeps its own copy of this (a partly mocked logger module must
 * not take the persisted-log scrub down with it); a test pins that the two agree.
 */
export function maskCredentialShapes(text: string): string {
  if (text.length < MIN_CREDENTIAL_SHAPE_CHARS) return text;
  let out = text;
  if (out.includes(API_TOKEN_PREFIX)) out = out.replace(createApiTokenScanPattern(), `${API_TOKEN_PREFIX}${REDACTED}`);
  if (out.includes(MCP_SECRET_PREFIX)) out = out.replace(createMcpSecretScanPattern(), `${MCP_SECRET_PREFIX}${REDACTED}`);
  return out;
}
/** Characters of a failed HTTP call's response body kept in a log line. */
const HTTP_ERROR_BODY_MAX_CHARS = 2_000;

function typeTag(value: object): string {
  return `[${value.constructor?.name || 'Object'}]`;
}

/**
 * Node's own HTTP and socket objects. They point at each other (a request at
 * its response and socket, both back at the request), and a request's
 * `_header` is the raw request head, Authorization header included. A log
 * line gets their type, never their fields.
 */
function isNodeIoObject(value: object): boolean {
  return value instanceof ClientRequest
    || value instanceof IncomingMessage
    || value instanceof ServerResponse
    || value instanceof Socket
    || value instanceof HttpAgent;
}

interface HttpClientErrorLike extends Error {
  code?: unknown;
  status?: unknown;
  config?: { method?: unknown; url?: unknown; baseURL?: unknown };
  response?: { status?: unknown; data?: unknown };
}

function isHttpClientError(value: object): value is HttpClientErrorLike {
  return value instanceof Error && (value as { isAxiosError?: unknown }).isAxiosError === true;
}

/** The request URL without its query, fragment or credentials, any of which can carry a key. */
function loggableUrl(url: unknown, baseURL: unknown): string | undefined {
  if (typeof url !== 'string' || !url) return undefined;
  try {
    const parsed = new URL(url, typeof baseURL === 'string' && baseURL ? baseURL : undefined);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url.split(/[?#]/)[0].replace(/\/\/[^/@]*@/, '//');
  }
}

function loggableResponseBody(data: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (data === undefined || data === null || data === '') return undefined;
  if (typeof data === 'string') {
    // Masked before it is cut, so a credential straddling the cut leaves no fragment behind.
    const masked = maskCredentialShapes(data);
    return masked.length > HTTP_ERROR_BODY_MAX_CHARS
      ? `${masked.slice(0, HTTP_ERROR_BODY_MAX_CHARS)}… [truncated]`
      : masked;
  }
  if (typeof data === 'object' && (Buffer.isBuffer(data) || data instanceof ArrayBuffer)) {
    return typeTag(data);
  }
  return redactValue(data, depth, seen);
}

/**
 * A failed axios call carries the whole exchange: the live request and
 * response (which point at each other), the request body with whatever
 * credentials were posted, the raw request head with its Authorization
 * header. What identifies the failure is kept; none of the rest is.
 */
function summarizeHttpClientError(
  error: HttpClientErrorLike,
  depth: number,
  seen: WeakSet<object>,
): Record<string, unknown> {
  const summary: Record<string, unknown> = {
    name: error.name,
    message: redactValue(error.message, depth, seen),
    stack: redactValue(error.stack, depth, seen),
  };
  if (error.code !== undefined && error.code !== null) summary.code = error.code;
  const status = error.response?.status ?? error.status;
  if (status !== undefined && status !== null) summary.status = status;
  if (typeof error.config?.method === 'string') summary.method = error.config.method.toUpperCase();
  const url = loggableUrl(error.config?.url, error.config?.baseURL);
  if (url) summary.url = maskCredentialShapes(url);
  const body = loggableResponseBody(error.response?.data, depth + 1, seen);
  if (body !== undefined) summary.responseBody = body;
  return summary;
}

function redactValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) return value;
  // A string is masked at any depth it is reached (only objects are cut off by the depth limit).
  if (typeof value === 'string') return maskCredentialShapes(value);
  if (typeof value !== 'object') return value;
  // Never hand the object itself back: whatever cycle it is part of would
  // reach the serializer and throw out of the log call.
  if (seen.has(value)) return CIRCULAR;
  if (depth > REDACT_MAX_DEPTH) return typeTag(value);
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, depth + 1, seen));
  }

  if (value instanceof Date || Buffer.isBuffer(value)) {
    return value;
  }

  if (isNodeIoObject(value)) {
    return typeTag(value);
  }

  if (isHttpClientError(value)) {
    return summarizeHttpClientError(value, depth, seen);
  }

  // `winston.format.errors({ stack: true })` below only expands an Error
  // passed as the log call's own top-level message/splat -- it never looks
  // inside a metadata property. `logger.error('X failed', { error })`, the
  // dominant pattern across this codebase, buries the Error one level down,
  // so it reaches here unexpanded and then hits `winston.format.json()`:
  // `message` and `stack` are non-enumerable own properties on a plain
  // `Error`, so a bare `JSON.stringify` drops both and keeps only whatever a
  // custom subclass explicitly assigned as an enumerable own property (e.g.
  // Playwright's TimeoutError setting `this.name`) -- which is exactly why
  // these logs showed `{"name":"TimeoutError"}` and nothing else. Expand it
  // into a plain object instead of returning it as-is, so every one of those
  // call sites actually logs what it was written to log.
  if (value instanceof Error) {
    const expanded: Record<string, unknown> = {
      name: redactValue(value.name, depth, seen),
      message: redactValue(value.message, depth, seen),
      stack: redactValue(value.stack, depth, seen),
    };
    for (const [k, v] of Object.entries(value as unknown as Record<string, unknown>)) {
      if (k === 'name' || k === 'message' || k === 'stack') continue;
      expanded[k] = SENSITIVE_KEY_PATTERN.test(k) ? REDACTED : redactValue(v, depth + 1, seen);
    }
    return expanded;
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    // A key can carry a credential too (a map keyed by token): its text is masked like a value.
    const outKey = maskCredentialShapes(k);
    if (SENSITIVE_KEY_PATTERN.test(k)) {
      out[outKey] = REDACTED;
    } else {
      out[outKey] = redactValue(v, depth + 1, seen);
    }
  }
  return out;
}

type LogEntry = winston.Logform.TransformableInfo;

/**
 * An entry that IS an Error (`logger.error(err)`) or carries one as its message: what winston's own
 * `errors({ stack: true })` makes of it, done here on a copy, so its message and stack are seen by the redaction and
 * the caller's Error is never written to. Any other entry is returned as it is.
 */
function flattenErrorEntry(info: LogEntry): LogEntry {
  if (info instanceof Error) {
    return Object.assign({}, info, { message: info.message, stack: info.stack });
  }
  if (info.message instanceof Error) {
    const err = info.message;
    return Object.assign({}, info, err, { message: err.message, stack: err.stack });
  }
  return info;
}

/**
 * Exported for direct testing of the actual serialization pipeline.
 *
 * Works on a copy of the entry: the object a caller handed to the logger is never written to. Every string of the
 * entry (the message, a stack, any metadata value, any string nested in a metadata object or array) is searched for a
 * credential shape, whatever its key is called; keys on the sensitive-name list are masked whole as before.
 */
export const redactSecretsFormat = winston.format((info) => {
  const flat = flattenErrorEntry(info);
  const entry: LogEntry = flat === info ? { ...info } : flat;
  for (const key of Object.keys(entry)) {
    // Skip Winston's well-known structural fields.
    if (key === 'level' || key === 'timestamp' || key === 'scope') continue;
    const value = (entry as Record<string, unknown>)[key];
    if (key === 'message') {
      // `logger.info(someObject)` puts the whole object here: it is walked like any metadata value.
      if (typeof value === 'string') entry.message = maskCredentialShapes(value);
      else if (value && typeof value === 'object') entry.message = redactValue(value, 0, new WeakSet());
      continue;
    }
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      entry[key] = REDACTED;
      continue;
    }
    if (typeof value === 'string') {
      entry[key] = maskCredentialShapes(value);
    } else if (value && typeof value === 'object') {
      entry[key] = redactValue(value, 0, new WeakSet());
    }
  }
  return entry;
});

/* ------------------------------------------------------------------ */
/*  Build format pipeline based on config                             */
/* ------------------------------------------------------------------ */

function stringifyFields(fields: Record<string, unknown>): string {
  try {
    return JSON.stringify(fields, (_key, value) => (typeof value === 'bigint' ? value.toString() : value));
  } catch {
    // String keys only: winston keeps the raw log arguments under symbol keys.
    const plain = Object.fromEntries(Object.keys(fields).map((key) => [key, fields[key]]));
    return inspect(plain, { depth: REDACT_MAX_DEPTH, breakLength: Infinity });
  }
}

/** The development (pretty) line. Never throws: a log call must not fail the code that makes it. */
export const prettyLineFormat = winston.format.printf(({ timestamp, level, message, scope, requestId, tenantId, ...rest }) => {
  const scopeTag = scope ? `[${scope}]` : '';
  const reqTag = requestId ? `(${String(requestId).slice(0, 8)})` : '';
  const tenantTag = tenantId ? `{${tenantId}}` : '';
  const extra = Object.keys(rest).length ? ` ${stringifyFields(rest)}` : '';
  return `${timestamp} ${level} ${scopeTag}${reqTag}${tenantTag} ${message}${extra}`;
});

function buildFormat() {
  const cfg = getConfig();
  const base = winston.format.combine(
    winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss.SSS' }),
    requestContextFormat(),
    redactSecretsFormat(),
    winston.format.errors({ stack: true }),
  );

  if (cfg.logging.format === 'pretty') {
    return winston.format.combine(
      base,
      winston.format.colorize(),
      prettyLineFormat,
    );
  }

  // JSON format for production
  return winston.format.combine(base, winston.format.json());
}

/* ------------------------------------------------------------------ */
/*  Singleton root logger                                             */
/* ------------------------------------------------------------------ */

let _logger: winston.Logger | null = null;

function getRootLogger(): winston.Logger {
  if (!_logger) {
    const cfg = getConfig();
    _logger = winston.createLogger({
      level: cfg.logging.level,
      format: buildFormat(),
      defaultMeta: {},
      transports: [new winston.transports.Console()],
      // Don't exit on uncaught exceptions — let lifecycle handler deal with it
      exitOnError: false,
    });
  }
  return _logger;
}

/**
 * Root logger instance.
 * Use createLogger(scope) for domain-specific logging.
 */
export const logger = new Proxy({} as winston.Logger, {
  get(_target, prop: string) {
    const root = getRootLogger();
    const val = (root as unknown as Record<string, unknown>)[prop];
    if (typeof val === 'function') return val.bind(root);
    return val;
  },
});

/**
 * Create a scoped child logger.
 * The scope is included in every log entry automatically.
 */
export function createLogger(scope: string): winston.Logger {
  return new Proxy({} as winston.Logger, {
    get(_target, prop: string) {
      const child = getRootLogger().child({ scope });
      const val = (child as unknown as Record<string, unknown>)[prop];
      if (typeof val === 'function') return val.bind(child);
      return val;
    },
  });
}

/**
 * Force logger reconfiguration (e.g. after config reload in tests).
 */
export function resetLogger(): void {
  if (_logger) {
    _logger.close();
    _logger = null;
  }
}
