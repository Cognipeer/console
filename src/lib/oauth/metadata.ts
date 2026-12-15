/**
 * OAuth discovery, as the MCP authorization spec asks of a client:
 * - RFC 9728 protected resource metadata: the resource server names its authorization servers, found through the
 *   `resource_metadata` parameter of a 401's `WWW-Authenticate`, else at the resource's well-known address;
 * - RFC 8414 authorization server metadata (with the OpenID Connect discovery addresses as fallbacks): the
 *   endpoints, the PKCE methods, the client authentication methods and, if offered, dynamic registration.
 *
 * Every document is fetched through `safeFetch` (the outbound network policy applies), bounded in size and time,
 * and checked against the address it was asked for (RFC 8414 3.3: the `issuer` must be the one asked for).
 */
import { safeFetch, type OutboundGuardOptions } from '@/lib/security/outboundFetch';
import { readBounded } from '@/lib/utils/boundedBody';

const TIMEOUT_MS = 10_000;
const MAX_METADATA_BYTES = 256 * 1024;

export interface ProtectedResourceMetadata {
  /** The resource identifier the server gives (its URL). */
  resource?: string;
  authorizationServers: string[];
  scopesSupported?: string[];
  resourceName?: string;
  /** Where the metadata was read. */
  metadataUrl: string;
}

export interface AuthorizationServerMetadata {
  issuer: string;
  authorizationEndpoint?: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  registrationEndpoint?: string;
  scopesSupported?: string[];
  codeChallengeMethodsSupported?: string[];
  tokenEndpointAuthMethodsSupported?: string[];
  grantTypesSupported?: string[];
  /** Grant profiles (`urn:ietf:params:oauth:grant-profile:wag`: the server accepts workload authorization grants). */
  authorizationGrantProfilesSupported?: string[];
  /** RFC 9207: the server adds `iss` to the authorization response. */
  authorizationResponseIssParameterSupported?: boolean;
  metadataUrl: string;
}

export class OAuthDiscoveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OAuthDiscoveryError';
  }
}

export interface DiscoveryOptions {
  guard?: OutboundGuardOptions;
  timeoutMs?: number;
  userAgent?: string;
}

const strings = (value: unknown): string[] | undefined =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.length > 0 && v.length < 2048) : undefined;
const str = (value: unknown): string | undefined => (typeof value === 'string' && value.length > 0 && value.length < 2048 ? value : undefined);

/** A URL is usable as an OAuth address: absolute http(s), no credentials, no fragment. */
export function isOAuthUrl(value: string | undefined): value is string {
  if (!value) return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password && !url.hash;
  } catch {
    return false;
  }
}

/**
 * The parameters of a `WWW-Authenticate: Bearer ...` challenge (RFC 6750 3; RFC 9728 5.1 `resource_metadata`).
 * Only the Bearer challenge is read; values may be quoted.
 */
export function parseBearerChallenge(header: string | null | undefined): Record<string, string> | null {
  if (!header) return null;
  const at = header.search(/\bBearer\b/i);
  if (at < 0) return null;
  const params: Record<string, string> = {};
  const re = /([A-Za-z0-9_-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/g;
  const rest = header.slice(at + 6);
  let match: RegExpExecArray | null;
  while ((match = re.exec(rest)) !== null) {
    const name = match[1].toLowerCase();
    // A new scheme after the Bearer parameters ends them.
    if (params[name] !== undefined) break;
    params[name] = (match[2] ?? match[3] ?? '').replace(/\\(.)/g, '$1');
  }
  return params;
}

async function getJson(url: string, options: DiscoveryOptions): Promise<Record<string, unknown> | null> {
  let response: Response;
  try {
    response = await safeFetch(
      url,
      { method: 'GET', headers: { Accept: 'application/json', 'User-Agent': options.userAgent ?? 'Cognipeer-Console' } },
      { ...(options.guard ?? {}), timeoutMs: options.timeoutMs ?? TIMEOUT_MS },
    );
  } catch {
    return null;
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  try {
    const text = (await readBounded(response, MAX_METADATA_BYTES, options.timeoutMs ?? TIMEOUT_MS)).toString('utf8');
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** RFC 8615 well-known address for `suffix`, inserted between the host and the path (RFC 8414 3.1, RFC 9728 3.1). */
export function wellKnownUrl(base: string, suffix: string): string {
  const url = new URL(base);
  const path = url.pathname === '/' ? '' : url.pathname.replace(/\/$/, '');
  return `${url.origin}/.well-known/${suffix}${path}`;
}

/**
 * The protected resource metadata of `resourceUrl`: from `metadataUrl` (a 401's `resource_metadata`) when given,
 * else the path-specific well-known address, then the root one. Null when the resource publishes none.
 */
export async function fetchProtectedResourceMetadata(
  resourceUrl: string,
  metadataUrl: string | undefined,
  options: DiscoveryOptions = {},
): Promise<ProtectedResourceMetadata | null> {
  const resource = new URL(resourceUrl);
  const candidates = [
    ...(metadataUrl && isOAuthUrl(metadataUrl) ? [metadataUrl] : []),
    wellKnownUrl(resourceUrl, 'oauth-protected-resource'),
    `${resource.origin}/.well-known/oauth-protected-resource`,
  ];
  for (const url of [...new Set(candidates)]) {
    const doc = await getJson(url, options);
    if (!doc) continue;
    const servers = (strings(doc.authorization_servers) ?? []).filter(isOAuthUrl);
    if (!servers.length) continue;
    return {
      ...(str(doc.resource) ? { resource: str(doc.resource) } : {}),
      authorizationServers: servers,
      ...(strings(doc.scopes_supported) ? { scopesSupported: strings(doc.scopes_supported) } : {}),
      ...(str(doc.resource_name) ? { resourceName: str(doc.resource_name) } : {}),
      metadataUrl: url,
    };
  }
  return null;
}

const sameIssuer = (a: string, b: string) => a.replace(/\/+$/, '') === b.replace(/\/+$/, '');

/**
 * The authorization server metadata of `issuer` (RFC 8414, then OpenID Connect discovery in its two forms). The
 * document's `issuer` must be `issuer`; a document that names another one is ignored (RFC 8414 3.3).
 */
export async function fetchAuthorizationServerMetadata(
  issuer: string,
  options: DiscoveryOptions = {},
): Promise<AuthorizationServerMetadata | null> {
  const base = issuer.replace(/\/+$/, '');
  const candidates = [
    wellKnownUrl(issuer, 'oauth-authorization-server'),
    wellKnownUrl(issuer, 'openid-configuration'),
    `${base}/.well-known/openid-configuration`,
  ];
  for (const url of [...new Set(candidates)]) {
    const doc = await getJson(url, options);
    if (!doc) continue;
    const docIssuer = str(doc.issuer);
    const tokenEndpoint = str(doc.token_endpoint);
    if (!docIssuer || !sameIssuer(docIssuer, issuer) || !isOAuthUrl(tokenEndpoint)) continue;
    const optionalUrl = (value: unknown) => (isOAuthUrl(str(value)) ? str(value) : undefined);
    return {
      issuer: docIssuer,
      tokenEndpoint,
      ...(optionalUrl(doc.authorization_endpoint) ? { authorizationEndpoint: optionalUrl(doc.authorization_endpoint) } : {}),
      ...(optionalUrl(doc.revocation_endpoint) ? { revocationEndpoint: optionalUrl(doc.revocation_endpoint) } : {}),
      ...(optionalUrl(doc.registration_endpoint) ? { registrationEndpoint: optionalUrl(doc.registration_endpoint) } : {}),
      ...(strings(doc.scopes_supported) ? { scopesSupported: strings(doc.scopes_supported) } : {}),
      ...(strings(doc.code_challenge_methods_supported) ? { codeChallengeMethodsSupported: strings(doc.code_challenge_methods_supported) } : {}),
      ...(strings(doc.token_endpoint_auth_methods_supported) ? { tokenEndpointAuthMethodsSupported: strings(doc.token_endpoint_auth_methods_supported) } : {}),
      ...(strings(doc.grant_types_supported) ? { grantTypesSupported: strings(doc.grant_types_supported) } : {}),
      ...(strings(doc.authorization_grant_profiles_supported)
        ? { authorizationGrantProfilesSupported: strings(doc.authorization_grant_profiles_supported) }
        : {}),
      ...(doc.authorization_response_iss_parameter_supported === true ? { authorizationResponseIssParameterSupported: true } : {}),
      metadataUrl: url,
    };
  }
  return null;
}

/**
 * The key set address of a token issuer that publishes no token endpoint (a workload identity provider): its
 * discovery document under the issuer (`<issuer>/.well-known/openid-configuration`, then the RFC 8414 and OpenID
 * Connect path-insertion forms), whose `issuer` must be `issuer` exactly (RFC 8414 3.3), and the `jwks_uri` it names.
 * Null when none of them answers with one.
 */
export async function fetchIssuerJwksUri(issuer: string, options: DiscoveryOptions = {}): Promise<string | null> {
  const base = issuer.replace(/\/+$/, '');
  const candidates = [
    `${base}/.well-known/openid-configuration`,
    wellKnownUrl(issuer, 'openid-configuration'),
    wellKnownUrl(issuer, 'oauth-authorization-server'),
  ];
  for (const url of [...new Set(candidates)]) {
    const doc = await getJson(url, options);
    if (!doc) continue;
    const docIssuer = str(doc.issuer);
    const jwksUri = str(doc.jwks_uri);
    // Exactly the issuer the grants name: a trailing slash is a different issuer for a grant's `iss`.
    if (docIssuer !== issuer || !isOAuthUrl(jwksUri)) continue;
    return jwksUri;
  }
  return null;
}
