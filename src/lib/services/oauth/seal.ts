/**
 * Sealing the secrets of OAuth apps and connections (AES-256-GCM, `@/lib/utils/crypto`), each bound to where it
 * belongs. An app's client secret is bound to the workspace, the app's key and its client revision (new whenever the
 * provider, its settings, endpoints or client id change): it does not open in another record, nor once the client or the endpoints changed,
 * so a stored secret can never follow a changed destination; changing them needs the secret again. A connection's
 * tokens are bound to the workspace, the app, the owner, the account and the client revision they were issued under.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { IOAuthApp, IOAuthConnection } from '@/lib/database';
import { decryptObjectBound, encryptObjectBound } from '@/lib/utils/crypto';

/** The fingerprint of which client signs in where; see `IOAuthApp.clientFingerprint`. */
export function clientFingerprintOf(app: Pick<IOAuthApp, 'provider' | 'providerSettings' | 'endpoints' | 'clientId'>): string {
  const endpoints = app.provider === 'generic' ? app.endpoints ?? null : null;
  const parts = [
    'v1',
    app.provider,
    app.providerSettings?.directory ?? '',
    app.providerSettings?.baseUrl ?? '',
    endpoints?.issuer ?? '',
    endpoints?.authorization ?? '',
    endpoints?.token ?? '',
    endpoints?.revocation ?? '',
    endpoints?.registration ?? '',
    app.clientId,
  ];
  return createHash('sha256').update(JSON.stringify(parts)).digest('base64url');
}

/**
 * A new client revision, given whenever the client changes (see `IOAuthApp.clientRevision`): random, so never one an
 * app had before, even when an earlier client comes back.
 */
export function newClientRevision(): string {
  return randomBytes(18).toString('base64url');
}

export interface OAuthAppSecret {
  clientSecret: string;
}

const appBinding = (app: Pick<IOAuthApp, 'tenantId' | 'key' | 'clientRevision'>) =>
  `oauth-app|${app.tenantId}|${app.key}|${app.clientRevision}|secret`;

export function sealAppSecret(app: Pick<IOAuthApp, 'tenantId' | 'key' | 'clientRevision'>, secret: OAuthAppSecret): string {
  return encryptObjectBound({ clientSecret: secret.clientSecret }, appBinding(app));
}

/** The app's client secret; null when it has none, or it does not open for this app as it is now. */
export function openAppSecret(app: Pick<IOAuthApp, 'tenantId' | 'key' | 'clientRevision' | 'sealedSecret'>): OAuthAppSecret | null {
  if (!app.sealedSecret) return null;
  try {
    const value = decryptObjectBound<OAuthAppSecret>(app.sealedSecret, appBinding(app));
    return value && typeof value.clientSecret === 'string' && value.clientSecret ? value : null;
  } catch {
    return null;
  }
}

export interface OAuthCredential {
  accessToken: string;
  refreshToken?: string;
  tokenType?: string;
}

type ConnectionKey = Pick<IOAuthConnection, 'tenantId' | 'appId' | 'ownerType' | 'ownerId' | 'accountKey' | 'clientRevision'>;

const connectionBinding = (c: ConnectionKey) =>
  `oauth-connection|${c.tenantId}|${c.appId}|${c.ownerType}|${c.ownerId}|${c.accountKey}|${c.clientRevision}`;

export function sealCredential(connection: ConnectionKey, credential: OAuthCredential): string {
  return encryptObjectBound({
    accessToken: credential.accessToken,
    ...(credential.refreshToken ? { refreshToken: credential.refreshToken } : {}),
    ...(credential.tokenType ? { tokenType: credential.tokenType } : {}),
  }, connectionBinding(connection));
}

/** A connection's tokens; null when they do not open for this connection (another record, another client revision). */
export function openCredential(connection: ConnectionKey & Pick<IOAuthConnection, 'credential'>): OAuthCredential | null {
  try {
    const value = decryptObjectBound<OAuthCredential>(connection.credential, connectionBinding(connection));
    return value && typeof value.accessToken === 'string' && value.accessToken ? value : null;
  } catch {
    return null;
  }
}

/** `…` and the last four characters; a value too short to show a tail safely is fully hidden. */
export function secretHint(value: string): string {
  return value.length >= 12 ? `…${value.slice(-4)}` : '…';
}

/** A value the UI echoed back (a hint, bullets or stars) is not a new secret. */
export function looksMasked(value: string): boolean {
  return /^[…•*]/.test(value) || value.startsWith('...');
}
