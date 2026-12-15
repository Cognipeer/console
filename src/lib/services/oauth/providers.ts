/**
 * The authorization servers Console knows, as templates: where their endpoints are, what their sign-in request needs,
 * which hosts their tokens are for. An app of a known provider stores only its client and the template's settings (a
 * Microsoft directory, a GitHub Enterprise address): its endpoints and its token hosts come from here, so an
 * administrator cannot point a Google client at another server. `generic` is any other OAuth 2.0 server; its
 * endpoints and hosts are the app's own.
 */
import type { IOAuthApp, IOAuthAppEndpoints, OAuthAppClientAuth, OAuthAppGrant, OAuthProviderId } from '@/lib/database';
import type { RevocationSpec, TokenRequestStyle } from '@/lib/oauth';

export type ProviderSettingKey = 'directory' | 'baseUrl';

export interface ProviderSettingSpec {
  key: ProviderSettingKey;
  required: boolean;
  /** `directory`: an Entra directory (tenant) id or domain; `origin`: an https address with no path. */
  kind: 'directory' | 'origin';
  /** Shown when the field is left empty (and used then), if the template has a default. */
  defaultValue?: string;
}

export interface ResolvedEndpoints {
  issuer?: string;
  authorization?: string;
  token: string;
  revocation?: string;
  registration?: string;
}

export interface OAuthProviderTemplate {
  id: OAuthProviderId;
  name: string;
  /** Where an administrator registers the app (shown in the form). */
  consoleUrl?: string;
  settings: ProviderSettingSpec[];
  grants: OAuthAppGrant[];
  /** Whether the sign-in uses PKCE (S256). Fixed for a known provider; `generic` lets the administrator choose. */
  pkce: boolean;
  clientAuth: OAuthAppClientAuth;
  /** Scopes always added to a sign-in (the refresh token's), and always allowed. Never asked with client credentials. */
  alwaysScopes: string[];
  /** What a new app allows until the administrator changes it. A sign-in's defaults, never client credentials'. */
  suggestedScopes: string[];
  /**
   * How the client credentials grant takes its scopes. `resource-default`: one `<resource>/.default` and nothing
   * else (Entra ID's app-only token). Absent: the app's own scopes, or none.
   */
  clientCredentialsScope?: 'resource-default';
  /** Fixed parameters of the sign-in request. */
  authorizeParams: Record<string, string>;
  endpoints(settings: IOAuthApp['providerSettings']): ResolvedEndpoints;
  /** The hosts its tokens are for. An app may narrow them, never widen them. */
  hosts(settings: IOAuthApp['providerSettings']): string[];
  /** How its token endpoint is called besides the client authentication (a JSON body, a fixed version header). */
  tokenRequest?: Pick<TokenRequestStyle, 'body' | 'headers'>;
  revocation?: RevocationSpec & { tokenHint: 'refresh_token' | 'access_token' };
}

const originHost = (origin: string | undefined): string | undefined => {
  if (!origin) return undefined;
  try {
    return new URL(origin).hostname.toLowerCase();
  } catch {
    return undefined;
  }
};

const GITHUB_WEB = 'https://github.com';
const SALESFORCE_LOGIN = 'https://login.salesforce.com';
/** The Notion API version its OAuth calls are made with (its revoke call requires one). */
const NOTION_VERSION = '2026-03-11';

export const OAUTH_PROVIDERS: Record<OAuthProviderId, OAuthProviderTemplate> = {
  google: {
    id: 'google',
    name: 'Google',
    consoleUrl: 'https://console.cloud.google.com/apis/credentials',
    settings: [],
    grants: ['authorization_code'],
    pkce: true,
    clientAuth: 'client_secret_post',
    alwaysScopes: [],
    suggestedScopes: ['openid', 'email', 'profile'],
    // A refresh token comes only with offline access and a fresh consent; granted scopes add up across sign-ins.
    authorizeParams: { access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true' },
    endpoints: () => ({
      issuer: 'https://accounts.google.com',
      authorization: 'https://accounts.google.com/o/oauth2/v2/auth',
      token: 'https://oauth2.googleapis.com/token',
      revocation: 'https://oauth2.googleapis.com/revoke',
    }),
    hosts: () => ['*.googleapis.com'],
    revocation: { clientAuth: 'body', tokenField: 'token', tokenHint: 'refresh_token' },
  },
  microsoft: {
    id: 'microsoft',
    name: 'Microsoft Entra ID',
    consoleUrl: 'https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade',
    settings: [{ key: 'directory', required: true, kind: 'directory' }],
    grants: ['authorization_code', 'client_credentials'],
    pkce: true,
    clientAuth: 'client_secret_post',
    alwaysScopes: ['offline_access'],
    suggestedScopes: ['openid', 'email', 'profile', 'offline_access', 'User.Read'],
    // An app-only token names its resource: https://graph.microsoft.com/.default for Microsoft Graph.
    clientCredentialsScope: 'resource-default',
    authorizeParams: {},
    endpoints: (settings) => {
      const directory = encodeURIComponent(settings?.directory ?? '');
      return {
        issuer: `https://login.microsoftonline.com/${directory}/v2.0`,
        authorization: `https://login.microsoftonline.com/${directory}/oauth2/v2.0/authorize`,
        token: `https://login.microsoftonline.com/${directory}/oauth2/v2.0/token`,
      };
    },
    hosts: () => ['graph.microsoft.com', '*.sharepoint.com'],
    // Entra ID has no RFC 7009 revocation endpoint: a disconnect removes the tokens from Console.
  },
  atlassian: {
    id: 'atlassian',
    name: 'Atlassian',
    consoleUrl: 'https://developer.atlassian.com/console/myapps/',
    settings: [],
    grants: ['authorization_code'],
    // Atlassian's OAuth 2.0 (3LO) sign-in does not take PKCE.
    pkce: false,
    clientAuth: 'client_secret_post',
    alwaysScopes: ['offline_access'],
    suggestedScopes: ['offline_access', 'read:me'],
    // Atlassian requires the audience, and shows its consent screen only when asked.
    authorizeParams: { audience: 'api.atlassian.com', prompt: 'consent' },
    endpoints: () => ({
      authorization: 'https://auth.atlassian.com/authorize',
      token: 'https://auth.atlassian.com/oauth/token',
    }),
    hosts: () => ['api.atlassian.com', 'mcp.atlassian.com'],
  },
  github: {
    id: 'github',
    name: 'GitHub',
    consoleUrl: 'https://github.com/settings/developers',
    settings: [{ key: 'baseUrl', required: false, kind: 'origin', defaultValue: GITHUB_WEB }],
    grants: ['authorization_code'],
    pkce: false,
    clientAuth: 'client_secret_post',
    alwaysScopes: [],
    suggestedScopes: ['read:user'],
    authorizeParams: {},
    endpoints: (settings) => {
      const web = (settings?.baseUrl ?? GITHUB_WEB).replace(/\/+$/, '');
      const api = web === GITHUB_WEB ? 'https://api.github.com' : `${web}/api/v3`;
      return {
        authorization: `${web}/login/oauth/authorize`,
        token: `${web}/login/oauth/access_token`,
        // The OAuth app's token is revoked with the app's own credentials (Basic), not RFC 7009.
        revocation: `${api}/applications/{clientId}/token`,
      };
    },
    hosts: (settings) => {
      const web = settings?.baseUrl;
      const host = originHost(web);
      return host && web !== GITHUB_WEB ? [host] : ['api.github.com', 'api.githubcopilot.com'];
    },
    revocation: { method: 'DELETE', clientAuth: 'basic', body: 'json', tokenField: 'access_token', tokenHint: 'access_token' },
  },
  salesforce: {
    id: 'salesforce',
    name: 'Salesforce',
    consoleUrl: 'https://help.salesforce.com/s/articleView?id=sf.connected_app_create.htm',
    settings: [{ key: 'baseUrl', required: false, kind: 'origin', defaultValue: SALESFORCE_LOGIN }],
    grants: ['authorization_code', 'client_credentials'],
    pkce: true,
    clientAuth: 'client_secret_post',
    alwaysScopes: [],
    suggestedScopes: ['api', 'refresh_token'],
    authorizeParams: {},
    endpoints: (settings) => {
      const base = (settings?.baseUrl ?? SALESFORCE_LOGIN).replace(/\/+$/, '');
      return {
        authorization: `${base}/services/oauth2/authorize`,
        token: `${base}/services/oauth2/token`,
        revocation: `${base}/services/oauth2/revoke`,
      };
    },
    hosts: (settings) => {
      const own = originHost(settings?.baseUrl);
      return [...new Set([...(own && own !== 'login.salesforce.com' ? [own] : []), '*.my.salesforce.com', 'api.salesforce.com'])];
    },
    revocation: { clientAuth: 'body', tokenField: 'token', tokenHint: 'refresh_token' },
  },
  notion: {
    id: 'notion',
    name: 'Notion',
    consoleUrl: 'https://www.notion.so/profile/integrations',
    settings: [],
    grants: ['authorization_code'],
    pkce: false,
    // Notion documents the client as HTTP Basic auth and a JSON body on its token and revoke calls.
    clientAuth: 'client_secret_basic',
    alwaysScopes: [],
    // Notion has no scope parameter: what an integration may do is set on the integration in Notion.
    suggestedScopes: [],
    authorizeParams: { owner: 'user' },
    endpoints: () => ({
      authorization: 'https://api.notion.com/v1/oauth/authorize',
      token: 'https://api.notion.com/v1/oauth/token',
      revocation: 'https://api.notion.com/v1/oauth/revoke',
    }),
    hosts: () => ['api.notion.com'],
    tokenRequest: { body: 'json', headers: { 'Notion-Version': NOTION_VERSION } },
    revocation: { clientAuth: 'basic', body: 'json', headers: { 'Notion-Version': NOTION_VERSION }, tokenHint: 'access_token' },
  },
  asana: {
    id: 'asana',
    name: 'Asana',
    consoleUrl: 'https://app.asana.com/0/my-apps',
    settings: [],
    grants: ['authorization_code'],
    pkce: true,
    clientAuth: 'client_secret_post',
    alwaysScopes: [],
    suggestedScopes: [],
    authorizeParams: {},
    // The sign-in page and the token and revoke endpoints are on app.asana.com, under /-/.
    endpoints: () => ({
      authorization: 'https://app.asana.com/-/oauth_authorize',
      token: 'https://app.asana.com/-/oauth_token',
      revocation: 'https://app.asana.com/-/oauth_revoke',
    }),
    hosts: () => ['app.asana.com'],
    // Asana revokes only a refresh token, with the client in the form body.
    revocation: { clientAuth: 'body', body: 'form', tokenField: 'token', tokenHint: 'refresh_token' },
  },
  monday: {
    id: 'monday',
    name: 'monday.com',
    consoleUrl: 'https://developer.monday.com/apps/manage',
    settings: [],
    grants: ['authorization_code'],
    pkce: true,
    clientAuth: 'client_secret_post',
    alwaysScopes: [],
    suggestedScopes: [],
    authorizeParams: {},
    endpoints: () => ({
      authorization: 'https://auth.monday.com/oauth2/authorize',
      token: 'https://auth.monday.com/oauth_ms/oauth/token',
      revocation: 'https://auth.monday.com/oauth_ms/oauth/revoke',
    }),
    hosts: () => ['api.monday.com'],
    // monday revokes with a JSON body that carries the client.
    revocation: { clientAuth: 'body', body: 'json', tokenField: 'token', tokenHint: 'access_token' },
  },
  calendly: {
    id: 'calendly',
    name: 'Calendly',
    consoleUrl: 'https://developer.calendly.com/console/apps',
    settings: [],
    grants: ['authorization_code'],
    pkce: true,
    clientAuth: 'client_secret_basic',
    alwaysScopes: [],
    suggestedScopes: [],
    authorizeParams: {},
    endpoints: () => ({
      authorization: 'https://auth.calendly.com/oauth/authorize',
      token: 'https://auth.calendly.com/oauth/token',
    }),
    hosts: () => ['api.calendly.com'],
    // As the Calendly connector does: no revocation call; a disconnect removes the tokens from Console.
  },
  bitbucket: {
    id: 'bitbucket',
    name: 'Bitbucket Cloud',
    consoleUrl: 'https://bitbucket.org/account/settings/',
    settings: [],
    grants: ['authorization_code'],
    pkce: false,
    clientAuth: 'client_secret_basic',
    alwaysScopes: [],
    suggestedScopes: [],
    authorizeParams: {},
    endpoints: () => ({
      authorization: 'https://bitbucket.org/site/oauth2/authorize',
      token: 'https://bitbucket.org/site/oauth2/access_token',
    }),
    hosts: () => ['api.bitbucket.org'],
    // Bitbucket Cloud has no token revocation endpoint: a disconnect removes the tokens from Console.
  },
  generic: {
    id: 'generic',
    name: 'OAuth 2.0',
    settings: [],
    grants: ['authorization_code', 'client_credentials'],
    pkce: true,
    clientAuth: 'client_secret_post',
    alwaysScopes: [],
    suggestedScopes: [],
    authorizeParams: {},
    // The app's own (stored) endpoints; see endpointsOf.
    endpoints: () => ({ token: '' }),
    hosts: () => [],
    revocation: { tokenHint: 'refresh_token' },
  },
};

export const OAUTH_PROVIDER_IDS = Object.keys(OAUTH_PROVIDERS) as OAuthProviderId[];

export function isOAuthProviderId(value: unknown): value is OAuthProviderId {
  return typeof value === 'string' && (OAUTH_PROVIDER_IDS as string[]).includes(value);
}

export function providerOf(app: Pick<IOAuthApp, 'provider'>): OAuthProviderTemplate {
  return OAUTH_PROVIDERS[app.provider] ?? OAUTH_PROVIDERS.generic;
}

/** The endpoints an app signs in with: its template's, or (`generic`) its own. */
export function endpointsOf(app: Pick<IOAuthApp, 'provider' | 'providerSettings' | 'endpoints'>): ResolvedEndpoints {
  if (app.provider === 'generic') {
    const own: IOAuthAppEndpoints | undefined = app.endpoints;
    return {
      ...(own?.issuer ? { issuer: own.issuer } : {}),
      ...(own?.authorization ? { authorization: own.authorization } : {}),
      token: own?.token ?? '',
      ...(own?.revocation ? { revocation: own.revocation } : {}),
      ...(own?.registration ? { registration: own.registration } : {}),
    };
  }
  return providerOf(app).endpoints(app.providerSettings);
}

/** What the form shows of a template (no functions). */
export interface OAuthProviderView {
  id: OAuthProviderId;
  name: string;
  consoleUrl?: string;
  settings: ProviderSettingSpec[];
  grants: OAuthAppGrant[];
  pkce: boolean;
  alwaysScopes: string[];
  suggestedScopes: string[];
  authorizeParams: Record<string, string>;
  /** The template's hosts with default settings (`generic`: none). */
  defaultHosts: string[];
}

export function providerViews(): OAuthProviderView[] {
  return OAUTH_PROVIDER_IDS.map((id) => {
    const p = OAUTH_PROVIDERS[id];
    const defaults = Object.fromEntries(p.settings.filter((s) => s.defaultValue).map((s) => [s.key, s.defaultValue]));
    return {
      id,
      name: p.name,
      ...(p.consoleUrl ? { consoleUrl: p.consoleUrl } : {}),
      settings: p.settings,
      grants: p.grants,
      pkce: p.pkce,
      alwaysScopes: p.alwaysScopes,
      suggestedScopes: p.suggestedScopes,
      authorizeParams: p.authorizeParams,
      defaultHosts: p.hosts(defaults),
    };
  });
}
