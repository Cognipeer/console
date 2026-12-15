/**
 * The calls Console makes to an OAuth authorization server itself: the token endpoint (code exchange, refresh, the
 * server-to-server grants, RFC 6749) and token revocation (RFC 7009). Shared by Connectors and the MCP servers' OAuth.
 *
 * Every call goes through `safeFetch` (the outbound network policy applies), follows no redirect (it would carry the
 * client secret, the code or a token to another address), is bounded in time and size, and never puts a secret into
 * an error text: a failure is an {@link OAuthTokenError} that says whether to try again (`unavailable`) or whether the
 * server said no (`refused`, with the RFC 6749 5.2 error code it gave, secrets cut out).
 */
import { safeFetch, type OutboundGuardOptions } from '@/lib/security/outboundFetch';
import { readBounded } from '@/lib/utils/boundedBody';
import { jwtExpiry } from './jwt';

const DEFAULT_USER_AGENT = 'Cognipeer-Console';
const DEFAULT_TIMEOUT_MS = 15_000;
/** Token answers are small; a larger one is refused instead of filling memory. */
const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;
/** Token answer fields that are secrets: never kept in `extra`. */
const SECRET_FIELD = /token|secret|password|code|assertion|signature/i;
const REDACTED = '[redacted]';
/** Secret values shorter than this are not cut out by value: they would also match ordinary words. */
const MIN_SECRET_LENGTH = 6;

export interface OAuthTokenSet {
  accessToken: string;
  refreshToken?: string;
  tokenType?: string;
  /** When the access token ends: `expires_in`, else the JWT's own `exp` (see `expirySource`), else unknown. */
  expiresAt?: Date;
  expirySource?: 'expires_in' | 'jwt';
  scopes?: string[];
  /** An OpenID Connect ID token, when the server sent one (read for display only, never stored). */
  idToken?: string;
  /** The other, non-secret string fields of the answer (`instance_url`, `id`, `issued_at`, ...). */
  extra: Record<string, string>;
}

export type OAuthTokenErrorKind = 'unavailable' | 'refused';

/**
 * A token request that failed. `unavailable`: the server could not be reached or failed (5xx, timeout): try again
 * later. `refused`: it answered no; `reason` is its RFC 6749 5.2 error code (`invalid_grant`, `invalid_client`, ...).
 */
export class OAuthTokenError extends Error {
  constructor(
    message: string,
    readonly kind: OAuthTokenErrorKind,
    readonly reason: string,
    readonly httpStatus: number,
    /** The server's `error_description`, secrets cut out, at most 200 characters. */
    readonly description?: string,
  ) {
    super(message);
    this.name = 'OAuthTokenError';
  }
}

export function isOAuthTokenError(error: unknown): error is OAuthTokenError {
  return error instanceof OAuthTokenError;
}

/**
 * The grant itself is no longer good (RFC 6749 5.2): a revoked or expired refresh token, a wrong client. Asking again
 * with the same credentials will not help; the connection needs a new sign-in.
 */
export function grantRejected(error: unknown): boolean {
  return error instanceof OAuthTokenError
    && error.kind === 'refused'
    && (error.reason === 'invalid_grant' || error.reason === 'invalid_client' || error.reason === 'unauthorized_client' || error.httpStatus === 401);
}

export function splitScopes(value: string | null | undefined): string[] | undefined {
  if (value === null || value === undefined) return undefined;
  return value.split(/[\s,]+/).map((scope) => scope.trim()).filter(Boolean);
}

/** `text` with each of `secrets` (long enough to be one) replaced by a marker. */
export function cutSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= MIN_SECRET_LENGTH) out = out.split(secret).join(REDACTED);
  }
  return out;
}

export const formEncode = (value: string): string => new URLSearchParams({ v: value }).toString().slice(2);

/** The client's HTTP Basic header (RFC 6749 2.3.1: both parts form-urlencoded first). */
export const basicClientAuth = (client: { clientId: string; clientSecret: string }): string =>
  `Basic ${Buffer.from(`${formEncode(client.clientId)}:${formEncode(client.clientSecret)}`).toString('base64')}`;

export interface OAuthClient {
  clientId: string;
  /** Absent for a public client (PKCE only). */
  clientSecret?: string;
}

export interface TokenRequestStyle {
  /**
   * How the client authenticates (RFC 6749 2.3.1, OAuth metadata `token_endpoint_auth_method`): `body` puts
   * `client_id` and `client_secret` in the request (client_secret_post, the default), `basic` sends them as HTTP Basic
   * auth (client_secret_basic), `none` sends only `client_id` (a public client). A client without a secret is `none`.
   */
  clientAuth?: 'body' | 'basic' | 'none';
  /** `form` (RFC 6749) or `json` (a few vendors). */
  body?: 'form' | 'json';
  /** Fixed headers of the vendor, sent first: they cannot replace the content type or the client authentication. */
  headers?: Record<string, string>;
}

/** The headers and body of one token endpoint call. */
export function tokenRequestParts(
  params: Record<string, string>,
  client: OAuthClient,
  style: TokenRequestStyle = {},
): { headers: Record<string, string>; body: string } {
  const headers: Record<string, string> = { ...(style.headers ?? {}) };
  const fields = { ...params };
  const auth = client.clientSecret ? (style.clientAuth ?? 'body') : 'none';
  if (auth === 'basic' && client.clientSecret) {
    headers.Authorization = basicClientAuth({ clientId: client.clientId, clientSecret: client.clientSecret });
  } else {
    fields.client_id = client.clientId;
    if (auth === 'body' && client.clientSecret) fields.client_secret = client.clientSecret;
  }
  if (style.body === 'json') return { headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(fields) };
  return { headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() };
}

export interface TokenCallOptions {
  /** Shown in error texts: the system's name. */
  name: string;
  /** Values this request carries that must not come back in an error text (the server may echo them). */
  secrets?: readonly (string | undefined)[];
  timeoutMs?: number;
  userAgent?: string;
  /** The outbound network policy for this server (a customer's own server on-prem may sit in its network). */
  guard?: OutboundGuardOptions;
  now?: () => number;
}

async function readBody(response: Response, timeoutMs: number): Promise<Record<string, unknown>> {
  const text = (await readBounded(response, MAX_TOKEN_RESPONSE_BYTES, timeoutMs).catch(() => Buffer.alloc(0))).toString('utf8');
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    // Some token endpoints answer form-encoded.
    return Object.fromEntries(new URLSearchParams(text));
  }
}

/** The token set of a successful token answer (`body` already parsed). */
export function tokenSetOf(body: Record<string, unknown>, now = Date.now()): OAuthTokenSet {
  const accessToken = String(body.access_token);
  const expiresIn = Number(body.expires_in);
  const fromExpiresIn = Number.isFinite(expiresIn) && expiresIn > 0 ? new Date(now + expiresIn * 1000) : undefined;
  // No `expires_in` (Salesforce's JWT-based tokens): a JWT access token still says when it ends.
  const fromJwt = fromExpiresIn ? undefined : jwtExpiry(accessToken, now);
  const scopes = typeof body.scope === 'string' ? splitScopes(body.scope) : undefined;
  const extra: Record<string, string> = {};
  for (const [k, v] of Object.entries(body)) {
    if ((typeof v === 'string' || typeof v === 'number') && !SECRET_FIELD.test(k)) extra[k] = String(v).slice(0, 500);
  }
  return {
    accessToken,
    ...(typeof body.refresh_token === 'string' && body.refresh_token ? { refreshToken: body.refresh_token } : {}),
    ...(typeof body.token_type === 'string' ? { tokenType: body.token_type } : {}),
    ...(fromExpiresIn ? { expiresAt: fromExpiresIn, expirySource: 'expires_in' as const } : {}),
    ...(fromJwt ? { expiresAt: fromJwt, expirySource: 'jwt' as const } : {}),
    ...(scopes ? { scopes } : {}),
    ...(typeof body.id_token === 'string' && body.id_token ? { idToken: body.id_token } : {}),
    extra,
  };
}

/** POSTs one token request and reads the answer. Throws {@link OAuthTokenError}. */
export async function postTokenRequest(
  url: string,
  init: { headers: Record<string, string>; body: string },
  options: TokenCallOptions,
): Promise<OAuthTokenSet> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const unreachable = () => new OAuthTokenError(`${options.name} could not be reached; try again`, 'unavailable', '', 0);
  let response: Response;
  try {
    response = await safeFetch(
      url,
      { method: 'POST', headers: { Accept: 'application/json', 'User-Agent': options.userAgent ?? DEFAULT_USER_AGENT, ...init.headers }, body: init.body },
      { ...(options.guard ?? {}), timeoutMs, followRedirects: false },
    );
  } catch {
    throw unreachable();
  }
  if (response.status >= 500) {
    await response.body?.cancel().catch(() => undefined);
    throw new OAuthTokenError(`${options.name} could not answer (HTTP ${response.status}); try again`, 'unavailable', '', response.status);
  }
  const body = await readBody(response, timeoutMs);
  // Some servers (GitHub) answer a refused code with 200 and an `error` field.
  if (!response.ok || typeof body.error === 'string' || typeof body.access_token !== 'string' || !body.access_token) {
    const secrets = options.secrets ?? [];
    const code = typeof body.error === 'string' ? cutSecrets(body.error, secrets).slice(0, 80) : '';
    const description = typeof body.error_description === 'string' ? cutSecrets(body.error_description, secrets).slice(0, 200) : undefined;
    throw new OAuthTokenError(`${options.name} refused the request (${code || `HTTP ${response.status}`})`, 'refused', code, response.status, description);
  }
  return tokenSetOf(body, options.now?.() ?? Date.now());
}

/** RFC 6749 4.1.3: the authorization code (and the PKCE verifier) for tokens. */
export function exchangeAuthorizationCode(
  tokenUrl: string,
  client: OAuthClient,
  input: { code: string; redirectUri: string; verifier?: string; resource?: string; extraParams?: Record<string, string> },
  style: TokenRequestStyle,
  options: TokenCallOptions,
): Promise<OAuthTokenSet> {
  const params: Record<string, string> = {
    grant_type: 'authorization_code',
    code: input.code,
    redirect_uri: input.redirectUri,
    ...(input.verifier ? { code_verifier: input.verifier } : {}),
    ...(input.resource ? { resource: input.resource } : {}),
    ...(input.extraParams ?? {}),
  };
  return postTokenRequest(tokenUrl, tokenRequestParts(params, client, style), {
    ...options,
    secrets: [...(options.secrets ?? []), client.clientSecret, input.code, input.verifier],
  });
}

/** RFC 6749 6: a new access token for a refresh token (the server may rotate the refresh token too). */
export function refreshAccessToken(
  tokenUrl: string,
  client: OAuthClient,
  input: { refreshToken: string; scope?: string; resource?: string },
  style: TokenRequestStyle,
  options: TokenCallOptions,
): Promise<OAuthTokenSet> {
  const params: Record<string, string> = {
    grant_type: 'refresh_token',
    refresh_token: input.refreshToken,
    ...(input.scope ? { scope: input.scope } : {}),
    ...(input.resource ? { resource: input.resource } : {}),
  };
  return postTokenRequest(tokenUrl, tokenRequestParts(params, client, style), {
    ...options,
    secrets: [...(options.secrets ?? []), client.clientSecret, input.refreshToken],
  });
}

/** RFC 6749 4.4: a token for the client itself (machine to machine; no user, no refresh token). */
export function requestClientCredentialsToken(
  tokenUrl: string,
  client: OAuthClient & { clientSecret: string },
  input: { scope?: string; resource?: string; extraParams?: Record<string, string> },
  style: TokenRequestStyle,
  options: TokenCallOptions,
): Promise<OAuthTokenSet> {
  const params: Record<string, string> = {
    grant_type: 'client_credentials',
    ...(input.scope ? { scope: input.scope } : {}),
    ...(input.resource ? { resource: input.resource } : {}),
    ...(input.extraParams ?? {}),
  };
  return postTokenRequest(tokenUrl, tokenRequestParts(params, client, style), {
    ...options,
    secrets: [...(options.secrets ?? []), client.clientSecret],
  });
}

export interface RevocationSpec {
  method?: string;
  /** `basic` (RFC 7009's default), `body` (client_id and client_secret in the body) or `none` (client_id only). */
  clientAuth?: 'basic' | 'body' | 'none';
  body?: 'form' | 'json';
  /** The name of the token field (`token` per RFC 7009). */
  tokenField?: string;
  /** `token_type_hint` to send, if any. */
  tokenTypeHint?: 'access_token' | 'refresh_token';
  headers?: Record<string, string>;
}

/**
 * Revokes a token (RFC 7009). Best effort: true when the server confirmed it, never throws. The token only ever goes
 * into the body, never into the URL.
 */
export async function revokeOAuthToken(
  url: string,
  client: OAuthClient,
  token: string,
  spec: RevocationSpec,
  options: Omit<TokenCallOptions, 'secrets' | 'name'>,
): Promise<boolean> {
  const clientAuth = spec.clientAuth ?? (client.clientSecret ? 'basic' : 'none');
  const fields: Record<string, string> = { [spec.tokenField ?? 'token']: token };
  if (spec.tokenTypeHint) fields.token_type_hint = spec.tokenTypeHint;
  if (clientAuth === 'body' || clientAuth === 'none' || !client.clientSecret) fields.client_id = client.clientId;
  if (clientAuth === 'body' && client.clientSecret) fields.client_secret = client.clientSecret;
  const body = spec.body === 'json' ? JSON.stringify(fields) : new URLSearchParams(fields).toString();
  try {
    const response = await safeFetch(
      url,
      {
        method: spec.method ?? 'POST',
        headers: {
          ...(spec.headers ?? {}),
          ...(clientAuth === 'basic' && client.clientSecret ? { Authorization: basicClientAuth({ clientId: client.clientId, clientSecret: client.clientSecret }) } : {}),
          Accept: 'application/json',
          'User-Agent': options.userAgent ?? DEFAULT_USER_AGENT,
          'Content-Type': spec.body === 'json' ? 'application/json' : 'application/x-www-form-urlencoded',
        },
        body,
      },
      { ...(options.guard ?? {}), timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS, followRedirects: false },
    );
    await response.body?.cancel().catch(() => undefined);
    return response.ok;
  } catch {
    return false;
  }
}
