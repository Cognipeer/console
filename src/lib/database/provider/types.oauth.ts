/**
 * Workspace OAuth apps and the connections made with them (lib/services/oauth).
 *
 * An OAuth app is a client registration at an authorization server (Google, Microsoft Entra, Atlassian, GitHub,
 * Salesforce, or any OAuth 2.0 server): it is added once, by a workspace administrator, under Settings, and reused by
 * whatever signs in with it. A connection is one owner's grant from one app: the tokens, sealed. Neither carries a
 * secret in the clear.
 */

/** The authorization servers Console knows; `generic` is any other OAuth 2.0 server (its endpoints are stored). */
export type OAuthProviderId =
  | 'google' | 'microsoft' | 'atlassian' | 'github' | 'salesforce' | 'notion' | 'asana' | 'monday' | 'calendly' | 'bitbucket' | 'generic';

export type OAuthAppGrant = 'authorization_code' | 'client_credentials';

/** How the client authenticates at the token endpoint (OAuth metadata `token_endpoint_auth_method`). */
export type OAuthAppClientAuth = 'client_secret_post' | 'client_secret_basic' | 'none';

/**
 * `manual`: an administrator registered the client at the vendor. `dynamic`: Console registered it (RFC 7591).
 * `deployment`: the deployment's own client (`OAUTH_APP_<PROVIDER>_CLIENT_ID` / `_CLIENT_SECRET`), offered to every
 * workspace; its secret is read from the environment, never stored, and the workspace cannot change it.
 */
export type OAuthAppRegistration = 'manual' | 'dynamic' | 'deployment';

export type OAuthAppStatus = 'active' | 'disabled';

/** What may use an app: MCP servers, connectors, and the servers people add themselves in a portal. */
export type OAuthConsumerKind = 'mcp' | 'connector' | 'personal';

/** The endpoints of a `generic` app (a known provider's come from its template). */
export interface IOAuthAppEndpoints {
  issuer?: string;
  authorization?: string;
  token: string;
  revocation?: string;
  registration?: string;
}

export interface IOAuthAppUsage {
  consumers: OAuthConsumerKind[];
  /** `all`, or the ids of the projects whose MCP servers and connectors may use the app. */
  projects: 'all' | string[];
}

export interface IOAuthApp {
  _id?: string;
  tenantId: string;
  /** Unique in the workspace and never changed (a secret is sealed to it). */
  key: string;
  name: string;
  description?: string;
  provider: OAuthProviderId;
  registration: OAuthAppRegistration;
  status: OAuthAppStatus;
  /** What a provider's template needs: the Microsoft directory (tenant) id, a GitHub Enterprise or Salesforce address. */
  providerSettings?: { directory?: string; baseUrl?: string };
  /** `generic` only. */
  endpoints?: IOAuthAppEndpoints;
  grants: OAuthAppGrant[];
  clientId: string;
  clientAuth: OAuthAppClientAuth;
  /**
   * The client secret, sealed and bound to the app and to where it may be sent (`lib/services/oauth/seal.ts`): it does
   * not open in another record, nor after the client or the endpoints changed. Never returned by an API.
   */
  sealedSecret?: string;
  /** `…` and the last four characters of the secret. */
  secretHint?: string;
  secretUpdatedAt?: Date;
  /** When the vendor ends the secret (an Entra secret, a registration's `client_secret_expires_at`), if known. */
  secretExpiresAt?: Date;
  pkce: boolean;
  /** The scopes anything using the app may ask for; null: any scope (an explicit choice of the administrator). */
  allowedScopes: string[] | null;
  /** The hosts a token of the app may be sent to (`api.example.com`, `*.example.com`), checked on every request. */
  allowedHosts: string[];
  /** Extra, non-secret parameters of the sign-in request (`access_type=offline`); the OAuth ones are refused. */
  authorizeParams?: Record<string, string>;
  usage: IOAuthAppUsage;
  /** A dynamically registered app made for one person's own server: theirs only. */
  owner?: { kind: 'person'; userId: string };
  /**
   * A fingerprint of everything that says which client signs in where (provider, its directory or address, a generic
   * app's endpoints, client id): an update that changes it changes the client.
   */
  clientFingerprint: string;
  /**
   * The client's generation: random, new whenever the client changes (never one the app had before, even when an
   * earlier client comes back). Connections carry the one they were made under; one made under another is never used,
   * and the cleanup of a replaced client removes only the connections of that generation.
   */
  clientRevision: string;
  /** New on every write; an update is a compare-and-set on it. */
  revision: string;
  createdBy: string;
  updatedBy?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

/** Fields an app update may remove. */
export type OAuthAppUnsetKey = 'description' | 'sealedSecret' | 'secretHint' | 'secretUpdatedAt' | 'secretExpiresAt' | 'authorizeParams' | 'providerSettings' | 'endpoints';

/**
 * Whose connection it is: `tenant` one the whole workspace shares, `project` one a project shares, `user` a person's
 * own. One connection per (app, owner type, owner, account).
 */
export type OAuthConnectionOwnerType = 'tenant' | 'project' | 'user';

/** `needs_reauth`: the authorization server no longer takes the grant: sign in again. */
export type OAuthConnectionStatus = 'active' | 'needs_reauth';

export interface IOAuthConnection {
  _id?: string;
  tenantId: string;
  appId: string;
  /** The app's `clientRevision` the tokens were issued under. */
  clientRevision: string;
  ownerType: OAuthConnectionOwnerType;
  ownerId: string;
  /**
   * Which of the owner's grants: `default`, `r-…` for a grant made for one resource (`resource`), so two MCP servers
   * signing in with one app keep separate grants, or `c-…` for one connector's own account.
   */
  accountKey: string;
  /** RFC 8707: the resource the grant was asked for (an MCP server's address); sent again on every renewal. */
  resource?: string;
  status: OAuthConnectionStatus;
  grant: OAuthAppGrant;
  /** The tokens, sealed and bound to this app, owner, account and client revision. Never returned by an API. */
  credential: string;
  /** The last four characters of the access token, to tell connections apart. */
  hint?: string;
  /** What the authorization server granted. */
  scopes?: string[];
  expiresAt?: Date;
  expirySource?: 'expires_in' | 'jwt' | 'default';
  /** Who signed in, for display (an ID token's e-mail or name). */
  account?: { label?: string; subject?: string; instanceUrl?: string };
  connectedAt: Date;
  connectedBy: string;
  lastRefreshedAt?: Date;
  /** The last failed renewal, secrets cut out. */
  lastError?: { message: string; code?: string; at: Date };
  /** Single-flight renewal across nodes (`@/lib/oauth` lease). */
  refreshLease?: { owner: string; until: Date };
  /** New for every sign-in (a renewal keeps it): a disconnect deletes only the sign-in it read. */
  revision: string;
  createdAt?: Date;
  updatedAt?: Date;
}

export type OAuthConnectionUnsetKey = 'expiresAt' | 'expirySource' | 'lastError' | 'refreshLease' | 'account' | 'hint';

export interface OAuthConnectionFilter {
  appId?: string;
  ownerType?: OAuthConnectionOwnerType;
  ownerId?: string;
}
