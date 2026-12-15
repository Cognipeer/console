/**
 * What a stored connection keeps of a token answer, and how an app's client calls its token endpoint. The tokens are
 * sealed to the connection (`seal.ts`); in the clear only what the UI shows: when the token ends, the scopes, who
 * signed in, the access token's last four characters.
 */
import type { IOAuthApp, IOAuthConnection, OAuthAppGrant, OAuthConnectionUnsetKey } from '@/lib/database';
import { decodeJwtClaims, type OAuthClient, type OAuthTokenSet, type TokenRequestStyle } from '@/lib/oauth';
import type { OutboundGuardOptions } from '@/lib/security/outboundFetch';
import { OAuthAppError } from './errors';
import { providerOf } from './providers';
import { appSecretOf } from './deployment';
import { sealCredential, type OAuthCredential } from './seal';

/** A client-credentials token whose server says nothing about its end is asked for again after this long. */
export const DEFAULT_TOKEN_LIFETIME_MS = 30 * 60_000;

const hintOf = (token: string) => (token.length >= 12 ? token.slice(-4) : undefined);

const text = (value: unknown, max = 200): string | undefined =>
  (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined);

/**
 * Who signed in, for display only: an ID token's e-mail or name, else Salesforce's `id` (the identity URL ending in
 * the user id) and `instance_url`. Never used to decide anything.
 */
export function accountOf(tokens: OAuthTokenSet): IOAuthConnection['account'] | undefined {
  const claims = decodeJwtClaims(tokens.idToken);
  const instanceUrl = text(tokens.extra.instance_url, 300);
  const identityUrl = text(tokens.extra.id, 300);
  const host = (() => {
    if (!instanceUrl) return undefined;
    try {
      return new URL(instanceUrl).host;
    } catch {
      return undefined;
    }
  })();
  const label = text(claims?.email) ?? text(claims?.preferred_username) ?? text(claims?.name) ?? host;
  const subject = text(claims?.sub) ?? (identityUrl ? identityUrl.split('/').filter(Boolean).pop() : undefined);
  const account = {
    ...(label ? { label } : {}),
    ...(subject ? { subject } : {}),
    ...(instanceUrl && /^https:\/\//.test(instanceUrl) ? { instanceUrl } : {}),
  };
  return Object.keys(account).length ? account : undefined;
}

type ConnectionKey = Pick<IOAuthConnection, 'tenantId' | 'appId' | 'ownerType' | 'ownerId' | 'accountKey' | 'clientRevision'>;

/**
 * The connection fields of a token answer. A refresh answer without a refresh token keeps the one it was asked with
 * (`previous`); one that carries a new refresh token replaces it (rotation). `unset` lists what the answer no longer
 * says. `asked` is what the request asked for: a server that does not say what it granted granted that.
 */
export function connectionFieldsOf(
  key: ConnectionKey,
  tokens: OAuthTokenSet,
  grant: OAuthAppGrant,
  now: number,
  options: { previous?: OAuthCredential | null; asked?: string[] } = {},
): {
  fields: Pick<IOAuthConnection, 'credential' | 'hint' | 'expiresAt' | 'expirySource' | 'scopes' | 'account'>;
  unset: OAuthConnectionUnsetKey[];
} {
  const refreshToken = tokens.refreshToken ?? options.previous?.refreshToken;
  const credential = sealCredential(key, {
    accessToken: tokens.accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    ...(tokens.tokenType ? { tokenType: tokens.tokenType } : {}),
  });
  const unset: OAuthConnectionUnsetKey[] = [];
  let expiresAt = tokens.expiresAt;
  let expirySource: IOAuthConnection['expirySource'] = tokens.expirySource;
  if (!expiresAt && grant === 'client_credentials') {
    // No refresh token to fall back on: ask for a new one now and then rather than wait for a 401.
    expiresAt = new Date(now + DEFAULT_TOKEN_LIFETIME_MS);
    expirySource = 'default';
  }
  if (!expiresAt) unset.push('expiresAt', 'expirySource');
  const hint = hintOf(tokens.accessToken);
  if (!hint) unset.push('hint');
  const account = accountOf(tokens);
  const scopes = tokens.scopes ?? options.asked;
  return {
    fields: {
      credential,
      ...(hint ? { hint } : {}),
      ...(expiresAt ? { expiresAt, expirySource } : {}),
      ...(scopes ? { scopes } : {}),
      ...(account ? { account } : {}),
    },
    unset,
  };
}

/**
 * The outbound network policy of the app's token, registration and revocation calls. A person's own app (registered
 * for the server they added in a portal) never reaches a private network address, whatever the deployment allows.
 */
export function outboundOf(app: Pick<IOAuthApp, 'owner'>): { guard?: OutboundGuardOptions } {
  return app.owner ? { guard: { forceBlock: true } } : {};
}

/** How the app's token endpoint is called: its client authentication, and its provider's body and fixed headers. */
export function tokenStyleOf(app: Pick<IOAuthApp, 'clientAuth' | 'provider'>): TokenRequestStyle {
  const vendor = providerOf(app).tokenRequest;
  return {
    clientAuth: app.clientAuth === 'client_secret_basic' ? 'basic' : app.clientAuth === 'none' ? 'none' : 'body',
    ...(vendor?.body ? { body: vendor.body } : {}),
    ...(vendor?.headers ? { headers: { ...vendor.headers } } : {}),
  };
}

/** The app's client for a token request; refused when it needs a secret that is missing or does not open. */
export function clientOf(app: IOAuthApp): OAuthClient {
  if (app.clientAuth === 'none') return { clientId: app.clientId };
  const secret = appSecretOf(app);
  if (!secret) {
    throw app.registration === 'deployment'
      ? new OAuthAppError('The deployment no longer offers this app', 'app_disabled', 409)
      : new OAuthAppError('The app\'s client secret is missing; an administrator enters it again under Settings → OAuth apps', 'secret_missing', 409);
  }
  return { clientId: app.clientId, clientSecret: secret.clientSecret };
}
