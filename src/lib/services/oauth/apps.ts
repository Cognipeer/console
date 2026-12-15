/**
 * The workspace's OAuth apps (Settings → OAuth apps): adding, changing, rotating the secret and removing an app, and
 * what the UI sees of one. Only a workspace administrator gets here (the routes check it).
 *
 * - The client secret is write-only: it is sealed to the app and its client (`seal.ts`) and never returned; the UI
 *   sees whether there is one, its last four characters and when it ends.
 * - A change of the client or of where it signs in (provider settings, endpoints, client id) needs the secret again,
 *   and ends the connections made with the old client: the request must confirm how many.
 * - Letting tokens go to a host they did not go to before needs a confirmation too.
 * - A known provider's endpoints, PKCE and client authentication come from its template; its hosts may be narrowed,
 *   never widened.
 */
import { randomUUID } from 'node:crypto';
import { getConfig } from '@/lib/core/config';
import { createLogger } from '@/lib/core/logger';
import {
  runWithTenantScope,
  type DatabaseProvider,
  type IOAuthApp,
  type IOAuthAppEndpoints,
  type IOAuthConnection,
  type OAuthAppClientAuth,
  type OAuthAppGrant,
  type OAuthAppUnsetKey,
  type OAuthConsumerKind,
} from '@/lib/database';
import { fetchAuthorizationServerMetadata, isOAuthUrl } from '@/lib/oauth';
import { auditOAuth, type OAuthActor } from './audit';
import { detachConnections } from './connections';
import { OAuthAppError } from './errors';
import { MAX_ALLOWED_HOSTS, hostMatches, hostsWithin, normalizeHostPattern } from './hosts';
import { endpointsOf, isOAuthProviderId, providerOf, type OAuthProviderTemplate, type ResolvedEndpoints } from './providers';
import { cleanScopes } from './scopes';
import { DEPLOYMENT_APP_KEY_PREFIX, appSecretOf, deploymentAppKey, deploymentFingerprintOf, deploymentOffers, deploymentSettingsOf } from './deployment';
import { clientFingerprintOf, looksMasked, newClientRevision, sealAppSecret, secretHint } from './seal';

/** The one address every authorization server sends the browser back to; registered with each client. */
export const OAUTH_CALLBACK_PATH = '/api/oauth/callback';

const logger = createLogger('oauth-apps');

export function oauthRedirectUri(): string {
  return `${getConfig().app.url.replace(/\/+$/, '')}${OAUTH_CALLBACK_PATH}`;
}

const KEY = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
/** An Entra directory: its id (a GUID) or one of its domains; `organizations` and `common` are multi-tenant apps. */
const DIRECTORY = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
const PARAM_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const MAX_NAME = 120;
const MAX_DESCRIPTION = 500;
const MAX_CLIENT_ID = 512;
const MAX_SECRET = 4096;
const MAX_AUTHORIZE_PARAMS = 10;
const MAX_PARAM_VALUE = 512;
const MAX_USAGE_PROJECTS = 200;
/** Warn this long before a secret's known end. */
const SECRET_WARNING_MS = 30 * 24 * 60 * 60_000;

/** Parameters of the sign-in request that Console sets itself: an app cannot replace them. */
const RESERVED_AUTHORIZE_PARAMS = new Set([
  'response_type', 'client_id', 'client_secret', 'redirect_uri', 'scope', 'state', 'code_challenge', 'code_challenge_method',
  'resource', 'nonce', 'request', 'request_uri', 'response_mode', 'code', 'grant_type', 'token',
]);

export const OAUTH_CONSUMER_KINDS: OAuthConsumerKind[] = ['mcp', 'connector', 'personal'];
/** People's own servers do not use a workspace's apps unless an administrator allows it. */
const DEFAULT_CONSUMERS: OAuthConsumerKind[] = ['mcp', 'connector'];

/** What a create or update request may carry (all fields as the client sent them: nothing here is trusted). */
export interface OAuthAppInput {
  key?: unknown;
  name?: unknown;
  description?: unknown;
  provider?: unknown;
  providerSettings?: unknown;
  endpoints?: unknown;
  grants?: unknown;
  clientId?: unknown;
  clientSecret?: unknown;
  clientAuth?: unknown;
  pkce?: unknown;
  allowedScopes?: unknown;
  allowedHosts?: unknown;
  authorizeParams?: unknown;
  usage?: unknown;
  status?: unknown;
  secretExpiresAt?: unknown;
  /** Confirmations of what the change does: `dropConnections` = the count the UI showed, `widenHosts` = true. */
  confirm?: unknown;
}

const has = (input: object, key: string) => Object.prototype.hasOwnProperty.call(input, key) && (input as Record<string, unknown>)[key] !== undefined;
const fail = (message: string, code: string, field?: string) => new OAuthAppError(message, code, 400, field);

function text(value: unknown, field: string, max: number, required: boolean): string | undefined {
  if (value === undefined || value === null || value === '') {
    if (required) throw fail(`${field} is required`, 'invalid_input', field);
    return undefined;
  }
  if (typeof value !== 'string') throw fail(`${field} must be text`, 'invalid_input', field);
  const trimmed = value.trim();
  if (!trimmed) {
    if (required) throw fail(`${field} is required`, 'invalid_input', field);
    return undefined;
  }
  if (trimmed.length > max) throw fail(`${field} is longer than ${max} characters`, 'invalid_input', field);
  if (CONTROL.test(trimmed)) throw fail(`${field} contains control characters`, 'invalid_input', field);
  return trimmed;
}

const isLoopback = (host: string) => host === 'localhost' || host === '127.0.0.1' || host === '[::1]';

/** An address a client secret or a code may be sent to: https (http only to this machine outside production). */
function secureUrl(value: unknown, field: string, required: boolean): string | undefined {
  const raw = text(value, field, 2048, required);
  if (raw === undefined) return undefined;
  if (!isOAuthUrl(raw)) throw fail(`${field} must be an absolute https address`, 'invalid_url', field);
  const url = new URL(raw);
  const local = url.protocol === 'http:' && isLoopback(url.hostname) && getConfig().nodeEnv !== 'production';
  if (url.protocol !== 'https:' && !local) throw fail(`${field} must be an https address`, 'invalid_url', field);
  return url.toString();
}

/** `value` when a client secret or a code may be sent to it ({@link secureUrl}); throws `invalid_url` otherwise. */
export function secureOAuthUrl(value: unknown, field: string): string {
  return secureUrl(value, field, true)!;
}

/** An https origin (no path, query or fragment), as a provider's `baseUrl` setting. */
function origin(value: unknown, field: string): string | undefined {
  const raw = secureUrl(value, field, false);
  if (raw === undefined) return undefined;
  const url = new URL(raw);
  if ((url.pathname && url.pathname !== '/') || url.search) throw fail(`${field} must be an address with no path`, 'invalid_url', field);
  return url.origin;
}

function providerSettingsOf(template: OAuthProviderTemplate, value: unknown): IOAuthApp['providerSettings'] | undefined {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  if (value !== undefined && value !== null && (typeof value !== 'object' || Array.isArray(value))) {
    throw fail('providerSettings must be an object', 'invalid_input', 'providerSettings');
  }
  const settings: NonNullable<IOAuthApp['providerSettings']> = {};
  for (const spec of template.settings) {
    const field = `providerSettings.${spec.key}`;
    if (spec.kind === 'directory') {
      const directory = text(raw[spec.key], field, 253, spec.required);
      if (directory !== undefined) {
        if (!DIRECTORY.test(directory)) throw fail('The directory must be its id or one of its domains', 'invalid_input', field);
        settings.directory = directory;
      }
    } else {
      const address = origin(raw[spec.key], field);
      if (address === undefined && spec.required) throw fail(`${field} is required`, 'invalid_input', field);
      // The template's default is not stored: the app follows the template.
      if (address !== undefined && address !== spec.defaultValue) settings.baseUrl = address;
    }
  }
  return Object.keys(settings).length ? settings : undefined;
}

function endpointsOfInput(value: unknown): IOAuthAppEndpoints {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail('The token endpoint is required', 'invalid_input', 'endpoints.token');
  const raw = value as Record<string, unknown>;
  const endpoints: IOAuthAppEndpoints = { token: secureUrl(raw.token, 'endpoints.token', true)! };
  for (const key of ['issuer', 'authorization', 'revocation'] as const) {
    const url = secureUrl(raw[key], `endpoints.${key}`, false);
    if (url) endpoints[key] = url;
  }
  return endpoints;
}

function grantsOf(template: OAuthProviderTemplate, value: unknown): OAuthAppGrant[] {
  if (!Array.isArray(value) || value.length === 0) throw fail('Choose at least one grant', 'invalid_input', 'grants');
  const grants: OAuthAppGrant[] = [];
  for (const item of value) {
    if (!template.grants.includes(item as OAuthAppGrant)) throw fail(`${template.name} does not offer the ${String(item)} grant`, 'invalid_input', 'grants');
    if (!grants.includes(item as OAuthAppGrant)) grants.push(item as OAuthAppGrant);
  }
  return grants;
}

function clientAuthOf(template: OAuthProviderTemplate, value: unknown, fallback: OAuthAppClientAuth): OAuthAppClientAuth {
  if (template.id !== 'generic') return template.clientAuth;
  if (value === undefined) return fallback;
  if (value !== 'client_secret_post' && value !== 'client_secret_basic' && value !== 'none') {
    throw fail('clientAuth must be client_secret_post, client_secret_basic or none', 'invalid_input', 'clientAuth');
  }
  return value;
}

/** Every pattern of `hosts` is one `template` allows (the same pattern, or a host one of its patterns matches). */
function narrowsTemplate(hosts: string[], allowed: string[]): string | null {
  for (const pattern of hosts) {
    if (allowed.includes(pattern)) continue;
    if (!pattern.startsWith('*.') && allowed.some((p) => hostMatches(p, pattern))) continue;
    return pattern;
  }
  return null;
}

function hostsOf(template: OAuthProviderTemplate, settings: IOAuthApp['providerSettings'], value: unknown): string[] {
  const templateHosts = template.hosts(settings);
  if (value === undefined || value === null) {
    if (template.id === 'generic') throw fail('Enter the hosts its tokens may be sent to', 'hosts_required', 'allowedHosts');
    return templateHosts;
  }
  if (!Array.isArray(value)) throw fail('allowedHosts must be a list', 'invalid_input', 'allowedHosts');
  const hosts: string[] = [];
  for (const item of value) {
    const pattern = normalizeHostPattern(item);
    if (!pattern) throw fail(`${String(item)} is not a host name or a one-label wildcard (*.example.com)`, 'invalid_host', 'allowedHosts');
    if (!hosts.includes(pattern)) hosts.push(pattern);
  }
  if (hosts.length === 0) throw fail('Enter the hosts its tokens may be sent to', 'hosts_required', 'allowedHosts');
  if (hosts.length > MAX_ALLOWED_HOSTS) throw fail(`At most ${MAX_ALLOWED_HOSTS} hosts`, 'invalid_input', 'allowedHosts');
  if (template.id !== 'generic') {
    const outside = narrowsTemplate(hosts, templateHosts);
    if (outside) throw fail(`${template.name} tokens are not for ${outside}`, 'invalid_host', 'allowedHosts');
  }
  return hosts;
}

function authorizeParamsOf(value: unknown): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw fail('authorizeParams must be an object', 'invalid_input', 'authorizeParams');
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > MAX_AUTHORIZE_PARAMS) throw fail(`At most ${MAX_AUTHORIZE_PARAMS} parameters`, 'invalid_input', 'authorizeParams');
  const params: Record<string, string> = {};
  for (const [name, v] of entries) {
    if (!PARAM_NAME.test(name)) throw fail(`${name} is not a parameter name`, 'invalid_input', 'authorizeParams');
    if (RESERVED_AUTHORIZE_PARAMS.has(name.toLowerCase())) throw fail(`${name} is set by Console`, 'invalid_input', 'authorizeParams');
    if (typeof v !== 'string' || v.length > MAX_PARAM_VALUE || CONTROL.test(v)) throw fail(`${name} must be short text`, 'invalid_input', 'authorizeParams');
    params[name] = v;
  }
  return Object.keys(params).length ? params : undefined;
}

async function usageOf(db: DatabaseProvider, tenantId: string, value: unknown, fallback: IOAuthApp['usage'] | undefined): Promise<IOAuthApp['usage']> {
  if (value === undefined) return fallback ?? { consumers: DEFAULT_CONSUMERS, projects: 'all' };
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail('usage must be an object', 'invalid_input', 'usage');
  const raw = value as Record<string, unknown>;
  const consumersRaw = raw.consumers ?? fallback?.consumers ?? DEFAULT_CONSUMERS;
  if (!Array.isArray(consumersRaw)) throw fail('usage.consumers must be a list', 'invalid_input', 'usage.consumers');
  const consumers: OAuthConsumerKind[] = [];
  for (const item of consumersRaw) {
    if (!OAUTH_CONSUMER_KINDS.includes(item as OAuthConsumerKind)) throw fail(`${String(item)} is not something that uses an app`, 'invalid_input', 'usage.consumers');
    if (!consumers.includes(item as OAuthConsumerKind)) consumers.push(item as OAuthConsumerKind);
  }
  const projectsRaw = raw.projects ?? fallback?.projects ?? 'all';
  if (projectsRaw === 'all') return { consumers, projects: 'all' };
  if (!Array.isArray(projectsRaw)) throw fail('usage.projects must be "all" or a list of projects', 'invalid_input', 'usage.projects');
  if (projectsRaw.length > MAX_USAGE_PROJECTS) throw fail(`At most ${MAX_USAGE_PROJECTS} projects`, 'invalid_input', 'usage.projects');
  const ids = [...new Set(projectsRaw.map((p) => (typeof p === 'string' ? p.trim() : '')))];
  if (ids.some((id) => !id)) throw fail('usage.projects must list project ids', 'invalid_input', 'usage.projects');
  if (ids.length) {
    const known = new Set((await db.listProjects(tenantId)).map((p) => String(p._id)));
    const unknown = ids.find((id) => !known.has(id));
    if (unknown) throw fail('A project in usage.projects does not exist in this workspace', 'invalid_input', 'usage.projects');
  }
  return { consumers, projects: ids };
}

function dateOf(value: unknown, field: string): Date | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const date = typeof value === 'string' || typeof value === 'number' ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) throw fail(`${field} must be a date`, 'invalid_input', field);
  return date;
}

function secretOf(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > MAX_SECRET || CONTROL.test(value)) throw fail('The client secret is not valid', 'invalid_input', 'clientSecret');
  if (looksMasked(value)) throw fail('Enter the client secret itself, not its hint', 'invalid_input', 'clientSecret');
  return value;
}

interface Confirmations {
  dropConnections?: number;
  widenHosts?: boolean;
  key?: string;
}

function confirmationsOf(value: unknown): Confirmations {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const raw = value as Record<string, unknown>;
  return {
    ...(typeof raw.dropConnections === 'number' && Number.isInteger(raw.dropConnections) ? { dropConnections: raw.dropConnections } : {}),
    ...(raw.widenHosts === true ? { widenHosts: true } : {}),
    ...(typeof raw.key === 'string' ? { key: raw.key } : {}),
  };
}

/** The fields of an app every create and update settles: endpoints, grants and client behaviour must agree. */
function checkClient(app: Pick<IOAuthApp, 'grants' | 'clientAuth' | 'pkce'>, endpoints: ResolvedEndpoints): void {
  if (app.grants.includes('authorization_code') && !endpoints.authorization) {
    throw fail('The authorization endpoint is required for sign-ins', 'invalid_input', 'endpoints.authorization');
  }
  if (app.clientAuth === 'none') {
    if (app.grants.includes('client_credentials')) throw fail('The client credentials grant needs a client secret', 'invalid_input', 'clientAuth');
    if (!app.pkce) throw fail('A client without a secret must use PKCE', 'invalid_input', 'pkce');
  }
}

// --- What the UI sees ---------------------------------------------------------------------------------------------

export type OAuthAppWarning = 'secret_missing' | 'secret_unreadable' | 'secret_expiring' | 'secret_expired' | 'deployment_unavailable';

export interface OAuthAppView {
  id: string;
  key: string;
  name: string;
  description?: string;
  provider: IOAuthApp['provider'];
  providerName: string;
  registration: IOAuthApp['registration'];
  status: IOAuthApp['status'];
  providerSettings?: IOAuthApp['providerSettings'];
  /** The endpoints it signs in with (a known provider's from its template). */
  endpoints: ResolvedEndpoints;
  grants: OAuthAppGrant[];
  clientId: string;
  clientAuth: OAuthAppClientAuth;
  hasSecret: boolean;
  secretHint?: string;
  secretUpdatedAt?: Date;
  secretExpiresAt?: Date;
  pkce: boolean;
  allowedScopes: string[] | null;
  allowedHosts: string[];
  authorizeParams?: Record<string, string>;
  usage: IOAuthApp['usage'];
  /** Register this address with the client at the vendor. */
  redirectUri: string;
  connections: { total: number; needsReauth: number };
  warnings: OAuthAppWarning[];
  revision: string;
  createdBy: string;
  updatedBy?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

export function appWarnings(app: IOAuthApp, now = Date.now()): OAuthAppWarning[] {
  const warnings: OAuthAppWarning[] = [];
  if (app.registration === 'deployment') {
    // The secret is the deployment's: there is nothing for the workspace to enter.
    if (!deploymentOffers(app)) warnings.push('deployment_unavailable');
  } else if (app.clientAuth !== 'none') {
    if (!app.sealedSecret) warnings.push('secret_missing');
    else if (!appSecretOf(app)) warnings.push('secret_unreadable');
  }
  if (app.secretExpiresAt) {
    const end = new Date(app.secretExpiresAt).getTime();
    if (end <= now) warnings.push('secret_expired');
    else if (end - now <= SECRET_WARNING_MS) warnings.push('secret_expiring');
  }
  return warnings;
}

export function appView(app: IOAuthApp, connections: IOAuthConnection[] = []): OAuthAppView {
  const mine = connections.filter((c) => c.appId === String(app._id) && c.clientRevision === app.clientRevision);
  return {
    id: String(app._id),
    key: app.key,
    name: app.name,
    ...(app.description ? { description: app.description } : {}),
    provider: app.provider,
    providerName: providerOf(app).name,
    registration: app.registration,
    status: app.status,
    ...(app.providerSettings ? { providerSettings: app.providerSettings } : {}),
    endpoints: endpointsOf(app),
    grants: app.grants,
    clientId: app.clientId,
    clientAuth: app.clientAuth,
    hasSecret: app.registration === 'deployment' ? deploymentOffers(app) : Boolean(app.sealedSecret),
    ...(app.secretHint ? { secretHint: app.secretHint } : {}),
    ...(app.secretUpdatedAt ? { secretUpdatedAt: app.secretUpdatedAt } : {}),
    ...(app.secretExpiresAt ? { secretExpiresAt: app.secretExpiresAt } : {}),
    pkce: app.pkce,
    allowedScopes: app.allowedScopes,
    allowedHosts: app.allowedHosts,
    ...(app.authorizeParams ? { authorizeParams: app.authorizeParams } : {}),
    usage: app.usage,
    redirectUri: oauthRedirectUri(),
    connections: { total: mine.length, needsReauth: mine.filter((c) => c.status === 'needs_reauth').length },
    warnings: appWarnings(app),
    revision: app.revision,
    createdBy: app.createdBy,
    ...(app.updatedBy ? { updatedBy: app.updatedBy } : {}),
    ...(app.createdAt ? { createdAt: app.createdAt } : {}),
    ...(app.updatedAt ? { updatedAt: app.updatedAt } : {}),
  };
}

/** A workspace app by id (a person's own app is not one: it is not shown or changed here). */
export async function workspaceApp(db: DatabaseProvider, id: string): Promise<IOAuthApp> {
  const app = typeof id === 'string' && id.length <= 64 ? await db.findOAuthAppById(id) : null;
  if (!app || app.owner) throw new OAuthAppError('OAuth app not found', 'app_not_found', 404);
  return app;
}

/**
 * Makes or brings up to date, in the workspace the caller is scoped to, the record of each app the deployment offers
 * (deployment.ts). Its client, endpoints and hosts follow the deployment; what the workspace set (on or off, usage,
 * scopes, description) stays. A changed client is a new client generation: the connections made with the previous
 * one are removed. Writes are compare-and-set, so nodes doing this at once do it once. Called before apps are listed
 * or chosen; never throws (a workspace's own apps are listed whatever happens here).
 */
export async function syncDeploymentApps(db: DatabaseProvider, tenantId: string): Promise<void> {
  const clients = getConfig().oauthApps.deployment;
  if (!clients.length) return;
  try {
    const byKey = new Map((await db.listOAuthApps()).map((app) => [app.key, app]));
    for (const client of clients) {
      const key = deploymentAppKey(client.provider);
      const template = providerOf({ provider: client.provider });
      const providerSettings = deploymentSettingsOf(client);
      const managed = {
        grants: ['authorization_code'] as OAuthAppGrant[],
        clientId: client.clientId,
        clientAuth: template.clientAuth,
        pkce: template.pkce,
        allowedHosts: template.hosts(providerSettings),
        clientFingerprint: deploymentFingerprintOf(client),
      };
      const app = byKey.get(key);
      if (!app) {
        const created = await db.createOAuthApp({
          tenantId,
          key,
          name: `${template.name} (Cognipeer)`,
          provider: client.provider,
          registration: 'deployment',
          status: 'active',
          ...(providerSettings ? { providerSettings } : {}),
          ...managed,
          allowedScopes: null,
          usage: { consumers: [...DEFAULT_CONSUMERS], projects: 'all' },
          clientRevision: newClientRevision(),
          revision: randomUUID(),
          createdBy: 'system',
        });
        if (created) {
          await auditOAuth(db, { tenantId, system: true }, 'oauth-app.create', { type: 'oauth-app', id: String(created._id) }, {
            key, provider: client.provider, registration: 'deployment',
          });
        }
        continue;
      }
      // A workspace's own app that took this key before it was reserved stays the workspace's.
      if (app.registration !== 'deployment' || app.owner) continue;
      const same = app.clientFingerprint === managed.clientFingerprint
        && app.clientAuth === managed.clientAuth
        && app.pkce === managed.pkce
        && JSON.stringify(app.grants) === JSON.stringify(managed.grants)
        && JSON.stringify(app.allowedHosts) === JSON.stringify(managed.allowedHosts)
        && JSON.stringify(app.providerSettings ?? null) === JSON.stringify(providerSettings ?? null);
      if (same) continue;
      const clientChanged = app.clientFingerprint !== managed.clientFingerprint;
      const updated = await db.updateOAuthApp(String(app._id), app.revision, {
        ...(providerSettings ? { providerSettings } : {}),
        ...managed,
        clientRevision: clientChanged ? newClientRevision() : app.clientRevision,
        revision: randomUUID(),
        updatedBy: 'system',
      }, providerSettings ? [] : ['providerSettings']);
      // Another node brought it up to date first (or it was removed meanwhile): nothing left to do here.
      if (!updated || updated === 'conflict') continue;
      let removed = 0;
      if (clientChanged) {
        const stale = (await db.listOAuthConnections({ appId: String(app._id) })).filter((c) => c.clientRevision === app.clientRevision);
        removed = await detachConnections(db, app, stale);
      }
      await auditOAuth(db, { tenantId, system: true }, 'oauth-app.update', { type: 'oauth-app', id: String(app._id) }, {
        key, registration: 'deployment', clientChanged, connectionsRemoved: removed,
      });
    }
  } catch (error) {
    logger.warn('The deployment\'s OAuth apps could not be brought up to date in a workspace', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function listOAuthAppViews(actor: Pick<OAuthActor, 'tenantDbName' | 'tenantId'>): Promise<OAuthAppView[]> {
  return runWithTenantScope(actor.tenantDbName, async (db) => {
    await syncDeploymentApps(db, actor.tenantId);
    const [apps, connections] = await Promise.all([db.listOAuthApps(), db.listOAuthConnections({})]);
    return apps.filter((app) => !app.owner).map((app) => appView(app, connections));
  });
}

export async function getOAuthAppView(actor: Pick<OAuthActor, 'tenantDbName'>, id: string): Promise<OAuthAppView> {
  return runWithTenantScope(actor.tenantDbName, async (db) => {
    const app = await workspaceApp(db, id);
    return appView(app, await db.listOAuthConnections({ appId: String(app._id) }));
  });
}

// --- Changes --------------------------------------------------------------------------------------------------------

export async function createOAuthApp(actor: OAuthActor, input: OAuthAppInput): Promise<OAuthAppView> {
  if (!input || typeof input !== 'object') throw fail('The request is not valid', 'invalid_input');
  const key = text(input.key, 'key', 64, true)!;
  if (!KEY.test(key)) throw fail('The key is lower-case letters, digits and dashes', 'invalid_input', 'key');
  if (key.startsWith(DEPLOYMENT_APP_KEY_PREFIX)) throw fail(`Keys starting with ${DEPLOYMENT_APP_KEY_PREFIX} are the deployment's`, 'key_reserved', 'key');
  if (!isOAuthProviderId(input.provider)) throw fail('Choose a provider', 'invalid_input', 'provider');
  const template = providerOf({ provider: input.provider });
  const providerSettings = providerSettingsOf(template, input.providerSettings);
  const endpoints = template.id === 'generic' ? endpointsOfInput(input.endpoints) : undefined;
  const grants = grantsOf(template, input.grants ?? [template.grants[0]]);
  const clientAuth = clientAuthOf(template, input.clientAuth, template.clientAuth);
  const pkce = template.id === 'generic' ? input.pkce !== false : template.pkce;
  const allowedScopes = input.allowedScopes === null ? null : cleanScopes(input.allowedScopes ?? template.suggestedScopes);
  if (allowedScopes === null && input.allowedScopes !== null) throw fail('The scopes are not valid', 'invalid_input', 'allowedScopes');
  const allowedHosts = hostsOf(template, providerSettings, input.allowedHosts);
  const authorizeParams = authorizeParamsOf(input.authorizeParams);
  const clientId = text(input.clientId, 'clientId', MAX_CLIENT_ID, true)!;
  const secret = secretOf(input.clientSecret);
  if (clientAuth !== 'none' && !secret) throw fail('Enter the client secret', 'secret_required', 'clientSecret');
  if (clientAuth === 'none' && secret) throw fail('A client without a secret takes none', 'invalid_input', 'clientSecret');
  const secretExpiresAt = dateOf(input.secretExpiresAt, 'secretExpiresAt');
  const status = input.status === 'disabled' ? 'disabled' : 'active';
  const name = text(input.name, 'name', MAX_NAME, true)!;
  const description = text(input.description, 'description', MAX_DESCRIPTION, false);
  const shape = { provider: template.id, providerSettings, endpoints, clientId };
  checkClient({ grants, clientAuth, pkce }, endpointsOf(shape));

  return runWithTenantScope(actor.tenantDbName, async (db) => {
    const usage = await usageOf(db, actor.tenantId, input.usage, undefined);
    const clientRevision = newClientRevision();
    const now = new Date();
    const created = await db.createOAuthApp({
      tenantId: actor.tenantId,
      key,
      name,
      ...(description ? { description } : {}),
      provider: template.id,
      registration: 'manual',
      status,
      ...(providerSettings ? { providerSettings } : {}),
      ...(endpoints ? { endpoints } : {}),
      grants,
      clientId,
      clientAuth,
      ...(secret ? {
        sealedSecret: sealAppSecret({ tenantId: actor.tenantId, key, clientRevision }, { clientSecret: secret }),
        secretHint: secretHint(secret),
        secretUpdatedAt: now,
      } : {}),
      ...(secretExpiresAt ? { secretExpiresAt } : {}),
      pkce,
      allowedScopes,
      allowedHosts,
      ...(authorizeParams ? { authorizeParams } : {}),
      usage,
      clientFingerprint: clientFingerprintOf(shape),
      clientRevision,
      revision: randomUUID(),
      createdBy: actor.userId,
    });
    if (!created) throw new OAuthAppError('An app with this key exists already', 'key_taken', 409, 'key');
    await auditOAuth(db, actor, 'oauth-app.create', { type: 'oauth-app', id: String(created._id) }, {
      key, provider: template.id, grants, hasSecret: Boolean(secret),
    });
    return appView(created);
  });
}

const FIELD_LABELS: (keyof OAuthAppInput)[] = [
  'name', 'description', 'providerSettings', 'endpoints', 'grants', 'clientId', 'clientAuth', 'pkce', 'allowedScopes',
  'allowedHosts', 'authorizeParams', 'usage', 'status', 'secretExpiresAt',
];

/** What the deployment decides of its apps; a workspace changes only whether and where one is used, and its scopes. */
const DEPLOYMENT_MANAGED_FIELDS: (keyof OAuthAppInput)[] = [
  'name', 'providerSettings', 'endpoints', 'grants', 'clientId', 'clientSecret', 'clientAuth', 'pkce', 'allowedHosts',
  'authorizeParams', 'secretExpiresAt',
];

/**
 * Changes an app. The request names the revision it was read at (`expectedRevision`): a change saved meanwhile
 * refuses it. See the module comment for what needs the secret again or a confirmation.
 */
export async function updateOAuthApp(actor: OAuthActor, id: string, expectedRevision: unknown, input: OAuthAppInput): Promise<OAuthAppView> {
  if (!input || typeof input !== 'object') throw fail('The request is not valid', 'invalid_input');
  if (typeof expectedRevision !== 'string' || !expectedRevision) throw fail('The revision the app was read at is required', 'invalid_input', 'revision');
  if (has(input, 'key')) throw fail('The key of an app does not change', 'invalid_input', 'key');
  if (has(input, 'provider')) throw fail('The provider of an app does not change; add another app', 'invalid_input', 'provider');
  const confirm = confirmationsOf(input.confirm);

  return runWithTenantScope(actor.tenantDbName, async (db) => {
    const base = await workspaceApp(db, id);
    if (base.revision !== expectedRevision) throw new OAuthAppError('The app was changed meanwhile; open it again', 'app_changed', 409);
    if (base.registration === 'deployment') {
      const managed = DEPLOYMENT_MANAGED_FIELDS.find((field) => has(input, field) || input[field] === null);
      if (managed) throw new OAuthAppError('The deployment manages this app; only its use can be changed here', 'deployment_app', 400, managed);
    }
    const template = providerOf(base);
    const providerSettings = has(input, 'providerSettings') || input.providerSettings === null
      ? providerSettingsOf(template, input.providerSettings)
      : base.providerSettings;
    const endpoints = template.id === 'generic' && has(input, 'endpoints') ? endpointsOfInput(input.endpoints) : base.endpoints;
    const grants = has(input, 'grants') ? grantsOf(template, input.grants) : base.grants;
    const clientAuth = clientAuthOf(template, input.clientAuth, base.clientAuth);
    const pkce = template.id === 'generic' && has(input, 'pkce') ? input.pkce === true : base.pkce;
    let allowedScopes = base.allowedScopes;
    if (input.allowedScopes === null) allowedScopes = null;
    else if (has(input, 'allowedScopes')) {
      allowedScopes = cleanScopes(input.allowedScopes);
      if (allowedScopes === null) throw fail('The scopes are not valid', 'invalid_input', 'allowedScopes');
    }
    // New provider settings move a known provider's hosts with them unless the request names its own.
    const settingsMoved = JSON.stringify(providerSettings ?? null) !== JSON.stringify(base.providerSettings ?? null);
    const allowedHosts = has(input, 'allowedHosts') || input.allowedHosts === null
      ? hostsOf(template, providerSettings, input.allowedHosts)
      : settingsMoved && template.id !== 'generic' ? template.hosts(providerSettings) : base.allowedHosts;
    const authorizeParams = has(input, 'authorizeParams') || input.authorizeParams === null ? authorizeParamsOf(input.authorizeParams) : base.authorizeParams;
    const clientId = has(input, 'clientId') ? text(input.clientId, 'clientId', MAX_CLIENT_ID, true)! : base.clientId;
    const name = has(input, 'name') ? text(input.name, 'name', MAX_NAME, true)! : base.name;
    const description = has(input, 'description') || input.description === null ? text(input.description, 'description', MAX_DESCRIPTION, false) : base.description;
    const status = input.status === 'disabled' || input.status === 'active' ? input.status : base.status;
    const secretExpiresAt = dateOf(input.secretExpiresAt, 'secretExpiresAt');
    const secret = secretOf(input.clientSecret);
    const usage = await usageOf(db, actor.tenantId, input.usage, base.usage);
    const shape = { provider: base.provider, providerSettings, endpoints, clientId };
    checkClient({ grants, clientAuth, pkce }, endpointsOf(shape));

    const clientFingerprint = clientFingerprintOf(shape);
    const clientChanged = clientFingerprint !== base.clientFingerprint;
    // A changed client gets a generation it never had: restoring an earlier client is a new one too.
    const clientRevision = clientChanged ? newClientRevision() : base.clientRevision;
    if (clientAuth === 'none' && secret) throw fail('A client without a secret takes none', 'invalid_input', 'clientSecret');
    // A sealed secret opens only for the client it was entered for: a changed client needs it again.
    if (clientChanged && clientAuth !== 'none' && !secret) {
      throw new OAuthAppError('The client or where it signs in changed: enter the client secret again', 'secret_required', 400, 'clientSecret');
    }
    if (!clientChanged && clientAuth !== 'none' && !secret && !base.sealedSecret && base.registration !== 'deployment') {
      throw new OAuthAppError('Enter the client secret', 'secret_required', 400, 'clientSecret');
    }

    const connections = await db.listOAuthConnections({ appId: String(base._id) });
    if (clientChanged && connections.length > 0 && confirm.dropConnections !== connections.length) {
      throw new OAuthAppError(
        `${connections.length} connection(s) were made with the current client and will be removed`,
        'connections_would_drop',
        409,
        undefined,
        { connections: connections.length },
      );
    }
    if (!hostsWithin(allowedHosts, base.allowedHosts) && !confirm.widenHosts) {
      throw new OAuthAppError('Tokens of this app would be sent to new hosts; confirm it', 'hosts_widen', 409, 'allowedHosts', {
        added: allowedHosts.filter((h) => !base.allowedHosts.includes(h)),
      });
    }

    const unset: OAuthAppUnsetKey[] = [];
    const now = new Date();
    const revision = randomUUID();
    const sealed = secret
      ? { sealedSecret: sealAppSecret({ tenantId: base.tenantId, key: base.key, clientRevision }, { clientSecret: secret }), secretHint: secretHint(secret), secretUpdatedAt: now }
      : null;
    if (!sealed && (clientChanged || clientAuth === 'none')) unset.push('sealedSecret', 'secretHint', 'secretUpdatedAt');
    if (!description) unset.push('description');
    if (!providerSettings) unset.push('providerSettings');
    if (!endpoints) unset.push('endpoints');
    if (!authorizeParams) unset.push('authorizeParams');
    if (secretExpiresAt === null || (sealed && secretExpiresAt === undefined)) unset.push('secretExpiresAt');

    const updated = await db.updateOAuthApp(String(base._id), base.revision, {
      name,
      ...(description ? { description } : {}),
      status,
      ...(providerSettings ? { providerSettings } : {}),
      ...(endpoints ? { endpoints } : {}),
      grants,
      clientId,
      clientAuth,
      ...(sealed ?? {}),
      ...(secretExpiresAt ? { secretExpiresAt } : {}),
      pkce,
      allowedScopes,
      allowedHosts,
      ...(authorizeParams ? { authorizeParams } : {}),
      usage,
      clientFingerprint,
      clientRevision,
      revision,
      updatedBy: actor.userId,
    }, [...new Set(unset)]);
    if (updated === 'conflict') throw new OAuthAppError('The app was changed meanwhile; open it again', 'app_changed', 409);
    if (!updated) throw new OAuthAppError('OAuth app not found', 'app_not_found', 404);

    // The connections of the client this update replaced are never used again: remove them (a sign-in under it that
    // finished in between included), revoking with that client. Only that generation's: a newer update may have changed
    // the client again since (back to this one's configuration included, which is a new generation), and the
    // connections made under it are not this update's to remove.
    let removed = 0;
    if (clientChanged) {
      const stale = (await db.listOAuthConnections({ appId: String(base._id) })).filter((c) => c.clientRevision === base.clientRevision);
      removed = await detachConnections(db, base, stale);
    }
    const changed = FIELD_LABELS.filter((field) => has(input, field) || input[field] === null);
    await auditOAuth(db, actor, 'oauth-app.update', { type: 'oauth-app', id: String(base._id) }, {
      key: base.key, changed, clientChanged, connectionsRemoved: removed, ...(sealed ? { secretReplaced: true } : {}),
    });
    return appView(updated, clientChanged ? [] : connections);
  });
}

/** Replaces the client secret only (the client stays: its connections stay). */
export async function rotateOAuthAppSecret(actor: OAuthActor, id: string, input: { clientSecret?: unknown; secretExpiresAt?: unknown; revision?: unknown }): Promise<OAuthAppView> {
  const secret = secretOf(input?.clientSecret);
  if (!secret) throw fail('Enter the new client secret', 'secret_required', 'clientSecret');
  const secretExpiresAt = dateOf(input?.secretExpiresAt, 'secretExpiresAt');
  return runWithTenantScope(actor.tenantDbName, async (db) => {
    const base = await workspaceApp(db, id);
    if (typeof input.revision === 'string' && input.revision !== base.revision) {
      throw new OAuthAppError('The app was changed meanwhile; open it again', 'app_changed', 409);
    }
    if (base.registration === 'deployment') throw new OAuthAppError('The deployment manages this app\'s secret', 'deployment_app', 400, 'clientSecret');
    if (base.clientAuth === 'none') throw fail('This client has no secret', 'invalid_input', 'clientSecret');
    const updated = await db.updateOAuthApp(String(base._id), base.revision, {
      sealedSecret: sealAppSecret(base, { clientSecret: secret }),
      secretHint: secretHint(secret),
      secretUpdatedAt: new Date(),
      ...(secretExpiresAt ? { secretExpiresAt } : {}),
      revision: randomUUID(),
      updatedBy: actor.userId,
    }, secretExpiresAt ? [] : ['secretExpiresAt']);
    if (updated === 'conflict') throw new OAuthAppError('The app was changed meanwhile; open it again', 'app_changed', 409);
    if (!updated) throw new OAuthAppError('OAuth app not found', 'app_not_found', 404);
    await auditOAuth(db, actor, 'oauth-app.secret.rotate', { type: 'oauth-app', id: String(base._id) }, {
      key: base.key, ...(secretExpiresAt ? { secretExpiresAt: secretExpiresAt.toISOString() } : {}),
    });
    return appView(updated, await db.listOAuthConnections({ appId: String(base._id) }));
  });
}

/**
 * Removes an app and its connections (revoked where the server offers it). An app with connections is removed only
 * when the request repeats its key (`confirm.key`).
 */
export async function deleteOAuthApp(actor: OAuthActor, id: string, confirmInput: unknown): Promise<{ deleted: true; connectionsRemoved: number }> {
  const confirm = confirmationsOf(confirmInput);
  return runWithTenantScope(actor.tenantDbName, async (db) => {
    const app = await workspaceApp(db, id);
    // It would come back at the next listing: turning it off is how a workspace stops using it.
    if (app.registration === 'deployment') throw new OAuthAppError('The deployment offers this app; turn it off instead', 'deployment_app', 409);
    const connections = await db.listOAuthConnections({ appId: String(app._id) });
    if (connections.length > 0 && confirm.key !== app.key) {
      throw new OAuthAppError('The app has connections; type its key to remove it with them', 'app_in_use', 409, 'key', {
        connections: connections.length,
      });
    }
    if (!(await db.deleteOAuthApp(String(app._id), app.revision))) {
      throw new OAuthAppError('The app was changed meanwhile; open it again', 'app_changed', 409);
    }
    // Connections stored after the read above included: none of them can be used without the app.
    const removed = await detachConnections(db, app, await db.listOAuthConnections({ appId: String(app._id) }));
    await auditOAuth(db, actor, 'oauth-app.delete', { type: 'oauth-app', id: String(app._id) }, {
      key: app.key, provider: app.provider, connectionsRemoved: removed,
    });
    return { deleted: true as const, connectionsRemoved: removed };
  });
}

/**
 * The endpoints an OAuth 2.0 server publishes (RFC 8414 / OpenID Connect discovery), to fill a `generic` app's form.
 * Nothing is stored. Through the outbound network policy like every OAuth call.
 */
export async function discoverOAuthEndpoints(issuerInput: unknown): Promise<{
  endpoints: IOAuthAppEndpoints;
  scopesSupported?: string[];
  pkce: boolean;
  clientAuthMethods?: string[];
}> {
  const issuer = secureUrl(issuerInput, 'issuer', true)!;
  const metadata = await fetchAuthorizationServerMetadata(issuer).catch(() => null);
  if (!metadata) throw new OAuthAppError('No OAuth metadata was found at this address', 'discovery_failed', 422, 'issuer');
  return {
    endpoints: {
      issuer: metadata.issuer,
      token: metadata.tokenEndpoint,
      ...(metadata.authorizationEndpoint ? { authorization: metadata.authorizationEndpoint } : {}),
      ...(metadata.revocationEndpoint ? { revocation: metadata.revocationEndpoint } : {}),
    },
    ...(metadata.scopesSupported ? { scopesSupported: metadata.scopesSupported.slice(0, 200) } : {}),
    pkce: metadata.codeChallengeMethodsSupported?.includes('S256') ?? true,
    ...(metadata.tokenEndpointAuthMethodsSupported ? { clientAuthMethods: metadata.tokenEndpointAuthMethodsSupported } : {}),
  };
}
