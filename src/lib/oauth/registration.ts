/**
 * OAuth 2.0 Dynamic Client Registration (RFC 7591): Console registers itself as a client with an authorization
 * server that offers a `registration_endpoint`, instead of an administrator creating an app by hand. The answer's
 * client secret is a secret like any other (the caller seals it); nothing of the answer goes into an error text.
 */
import { safeFetch, type OutboundGuardOptions } from '@/lib/security/outboundFetch';
import { readBounded } from '@/lib/utils/boundedBody';

const TIMEOUT_MS = 15_000;
const MAX_BYTES = 64 * 1024;

export interface ClientRegistrationRequest {
  clientName: string;
  redirectUris: string[];
  grantTypes: string[];
  /** `none` registers a public client (PKCE only); `client_secret_post` / `client_secret_basic` a confidential one. */
  tokenEndpointAuthMethod: 'none' | 'client_secret_post' | 'client_secret_basic';
  scope?: string;
  clientUri?: string;
}

export interface RegisteredClient {
  clientId: string;
  clientSecret?: string;
  /** Seconds since the epoch; 0 or absent: does not expire. */
  clientSecretExpiresAt?: number;
  tokenEndpointAuthMethod?: string;
}

export class OAuthRegistrationError extends Error {
  constructor(message: string, readonly httpStatus: number, readonly reason: string) {
    super(message);
    this.name = 'OAuthRegistrationError';
  }
}

export async function registerOAuthClient(
  registrationEndpoint: string,
  request: ClientRegistrationRequest,
  options: { guard?: OutboundGuardOptions; userAgent?: string } = {},
): Promise<RegisteredClient> {
  const body = {
    client_name: request.clientName,
    redirect_uris: request.redirectUris,
    grant_types: request.grantTypes,
    response_types: request.grantTypes.includes('authorization_code') ? ['code'] : [],
    token_endpoint_auth_method: request.tokenEndpointAuthMethod,
    ...(request.scope ? { scope: request.scope } : {}),
    ...(request.clientUri ? { client_uri: request.clientUri } : {}),
  };
  let response: Response;
  try {
    response = await safeFetch(
      registrationEndpoint,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': options.userAgent ?? 'Cognipeer-Console' },
        body: JSON.stringify(body),
      },
      { ...(options.guard ?? {}), timeoutMs: TIMEOUT_MS, followRedirects: false },
    );
  } catch {
    throw new OAuthRegistrationError('The authorization server could not be reached to register Cognipeer as a client', 0, '');
  }
  let doc: Record<string, unknown> = {};
  try {
    const value: unknown = JSON.parse((await readBounded(response, MAX_BYTES, TIMEOUT_MS)).toString('utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) doc = value as Record<string, unknown>;
  } catch {
    doc = {};
  }
  if (!response.ok || typeof doc.client_id !== 'string' || !doc.client_id) {
    const reason = typeof doc.error === 'string' ? doc.error.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 60) : '';
    throw new OAuthRegistrationError(
      `The authorization server refused to register Cognipeer as a client (${reason || `HTTP ${response.status}`})`,
      response.status,
      reason,
    );
  }
  const expiresAt = Number(doc.client_secret_expires_at);
  return {
    clientId: doc.client_id,
    ...(typeof doc.client_secret === 'string' && doc.client_secret ? { clientSecret: doc.client_secret } : {}),
    ...(Number.isFinite(expiresAt) && expiresAt > 0 ? { clientSecretExpiresAt: expiresAt } : {}),
    ...(typeof doc.token_endpoint_auth_method === 'string' ? { tokenEndpointAuthMethod: doc.token_endpoint_auth_method } : {}),
  };
}
