/**
 * Apps Console registers itself (RFC 7591 dynamic client registration) for an MCP server whose authorization server
 * offers it. One app per server: named after it, listed under Settings → OAuth apps as automatic, its tokens sent only
 * to the server's host. A person's own server (added in a portal) gets an app of that person: theirs only, never
 * listed for the workspace, and its calls never reach a private network address.
 *
 * Such an app has no secret anyone typed: the authorization server issued it to Console, and it is sealed like any
 * other. When the last server using it goes, the app goes with its connections ({@link removeDynamicOAuthApp}).
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseProvider, IOAuthApp, IOAuthAppUsage, OAuthAppClientAuth, OAuthAppGrant } from '@/lib/database';
import { OAuthRegistrationError, registerOAuthClient } from '@/lib/oauth';
import { oauthRedirectUri, secureOAuthUrl } from './apps';
import { auditOAuth, type OAuthActor } from './audit';
import { detachConnections } from './connections';
import { outboundOf } from './credential';
import { OAuthAppError } from './errors';
import { normalizeHostPattern } from './hosts';
import { cleanScopes } from './scopes';
import { clientFingerprintOf, newClientRevision, sealAppSecret, secretHint } from './seal';

const CLIENT_NAME = 'Cognipeer MCP Hub';
const KEY_TRIES = 3;

export interface DynamicAppRequest {
  /** The MCP server's name: the app is called after it. */
  name: string;
  /** What discovery found (RFC 8414 / RFC 9728). */
  issuer: string;
  authorizationEndpoint?: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  registrationEndpoint: string;
  grant: OAuthAppGrant;
  /** Registered with the client (some servers limit a client to what it registered). */
  scopes?: string[];
  /** The client authentication the token endpoint supports, for a client with a secret. */
  clientAuth?: OAuthAppClientAuth;
  /** The MCP server's address: its host is the only one the app's tokens go to. */
  resourceUrl: string;
  usage: IOAuthAppUsage;
  /** A person's own server: the app is theirs. */
  owner?: { kind: 'person'; userId: string };
}

function keyOf(name: string): string {
  const slug = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
  return `auto-${slug ? `${slug}-` : ''}${randomBytes(4).toString('hex')}`;
}

const failed = (message: string) => new OAuthAppError(message, 'registration_failed', 502);

/**
 * Registers a client for an MCP server and stores it as an app. The caller has checked that `actor` may set up the
 * server, and passes the discovered endpoints; every address is checked again here.
 */
export async function registerDynamicOAuthApp(db: DatabaseProvider, actor: OAuthActor, request: DynamicAppRequest): Promise<IOAuthApp> {
  const issuer = secureOAuthUrl(request.issuer, 'issuer');
  const token = secureOAuthUrl(request.tokenEndpoint, 'tokenEndpoint');
  const registration = secureOAuthUrl(request.registrationEndpoint, 'registrationEndpoint');
  const authorization = request.authorizationEndpoint ? secureOAuthUrl(request.authorizationEndpoint, 'authorizationEndpoint') : undefined;
  const revocation = request.revocationEndpoint ? secureOAuthUrl(request.revocationEndpoint, 'revocationEndpoint') : undefined;
  if (request.grant === 'authorization_code' && !authorization) throw new OAuthAppError('The authorization server has no authorization endpoint', 'app_incomplete', 409);
  const host = normalizeHostPattern(new URL(secureOAuthUrl(request.resourceUrl, 'url')).hostname);
  if (!host) throw new OAuthAppError('The MCP server address has no host', 'invalid_url', 400, 'url');
  const scopes = request.scopes?.length ? cleanScopes(request.scopes) : [];
  if (!scopes) throw new OAuthAppError('The scopes are not valid', 'invalid_input', 400, 'scopes');

  const wanted: OAuthAppClientAuth = request.grant === 'client_credentials'
    ? (request.clientAuth === 'client_secret_basic' ? 'client_secret_basic' : 'client_secret_post')
    : request.clientAuth ?? 'client_secret_basic';
  const owner = request.owner ? { owner: request.owner } : {};
  let registered;
  try {
    registered = await registerOAuthClient(registration, {
      clientName: CLIENT_NAME,
      redirectUris: [oauthRedirectUri()],
      grantTypes: request.grant === 'client_credentials' ? ['client_credentials'] : ['authorization_code', 'refresh_token'],
      tokenEndpointAuthMethod: wanted,
      ...(scopes.length ? { scope: scopes.join(' ') } : {}),
    }, outboundOf(owner));
  } catch (error) {
    throw failed(error instanceof OAuthRegistrationError ? error.message : 'The client could not be registered with the authorization server');
  }
  const granted = registered.tokenEndpointAuthMethod;
  const clientAuth: OAuthAppClientAuth = !registered.clientSecret
    ? 'none'
    : granted === 'client_secret_basic' || granted === 'client_secret_post' ? granted : wanted === 'none' ? 'client_secret_post' : wanted;
  if (clientAuth === 'none' && request.grant === 'client_credentials') {
    throw failed('The authorization server registered a client without a secret, which the client credentials grant needs');
  }
  if (!registered.clientId || registered.clientId.length > 512) throw failed('The authorization server returned no usable client id');

  const endpoints = {
    issuer,
    ...(authorization ? { authorization } : {}),
    token,
    ...(revocation ? { revocation } : {}),
    registration,
  };
  const clientFingerprint = clientFingerprintOf({ provider: 'generic', endpoints, clientId: registered.clientId });
  const clientRevision = newClientRevision();
  const now = new Date();
  const name = `${request.name.slice(0, 100)} (automatic)`;
  for (let attempt = 0; attempt < KEY_TRIES; attempt += 1) {
    const key = keyOf(request.name);
    const created = await db.createOAuthApp({
      tenantId: actor.tenantId,
      key,
      name,
      provider: 'generic',
      registration: 'dynamic',
      status: 'active',
      endpoints,
      grants: [request.grant],
      clientId: registered.clientId,
      clientAuth,
      ...(registered.clientSecret ? {
        sealedSecret: sealAppSecret({ tenantId: actor.tenantId, key, clientRevision }, { clientSecret: registered.clientSecret }),
        secretHint: secretHint(registered.clientSecret),
        secretUpdatedAt: now,
      } : {}),
      ...(registered.clientSecretExpiresAt ? { secretExpiresAt: new Date(registered.clientSecretExpiresAt * 1000) } : {}),
      pkce: true,
      // The app serves this one server: what it may ask for is what the server's settings ask for.
      allowedScopes: null,
      allowedHosts: [host],
      usage: request.usage,
      ...owner,
      clientFingerprint,
      clientRevision,
      revision: randomUUID(),
      createdBy: actor.userId,
    });
    if (!created) continue;
    await auditOAuth(db, actor, 'oauth-app.create', { type: 'oauth-app', id: String(created._id) }, {
      key, provider: 'generic', registration: 'dynamic', grants: [request.grant], hasSecret: Boolean(registered.clientSecret),
      ...(request.owner ? { personal: true } : {}),
    });
    return created;
  }
  throw new OAuthAppError('Could not store the registered client; try again', 'key_taken', 409);
}

/**
 * Removes an app Console registered, with its connections (revoked where the server offers it), once nothing uses it.
 * The caller decides it is unused (no MCP server names it). A manually added app is never removed here.
 */
export async function removeDynamicOAuthApp(db: DatabaseProvider, actor: OAuthActor, appId: string): Promise<boolean> {
  const app = await db.findOAuthAppById(appId);
  if (!app || app.registration !== 'dynamic') return false;
  if (!(await db.deleteOAuthApp(String(app._id), app.revision))) return false;
  const removed = await detachConnections(db, app, await db.listOAuthConnections({ appId: String(app._id) }));
  await auditOAuth(db, actor, 'oauth-app.delete', { type: 'oauth-app', id: String(app._id) }, {
    key: app.key, provider: app.provider, registration: 'dynamic', connectionsRemoved: removed,
  });
  return true;
}
