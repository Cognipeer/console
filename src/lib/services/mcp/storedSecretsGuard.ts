/**
 * Stored credentials stay with the destination they were set up for.
 *
 * An MCP server keeps secrets someone typed (a static token, header value or password, stdio environment values)
 * and names the OAuth app its sign-ins are made with. The edit form sends them back masked, and a masked or omitted
 * value keeps the stored one. When the same update also changes where the server connects (its remote address,
 * upstream base URL, the OAuth resource or grant, or how the stdio package is launched, environment included), the
 * kept values would go to the new destination. That needs `mcp` admin; anyone else re-enters the secrets (or removes
 * them, or chooses another app) together with the new destination.
 */

import type { IMcpAuthConfig, IMcpOAuthConfig, IMcpRemoteConfig, IMcpServer, IMcpStdioConfig } from '@/lib/database';
import { WORKLOAD_GRANT_AUTH_TYPE } from '@/lib/iam/workloadGrant';
import { isMaskedSecret, maskStdioConfig, openAuthConfig, openStdioEnv } from './secretVault';

/** What an update asks for, as `updateMcpServer` sees it (masked values as the caller sent them). */
export interface StoredSecretsUpdateView {
  /** The incoming auth, after OAuth input normalization; masked secret values as sent. */
  upstreamAuth?: IMcpAuthConfig;
  remoteConfig?: IMcpRemoteConfig;
  /** The incoming stdio config; masked environment values as sent. */
  stdioConfig?: IMcpStdioConfig;
  /** The upstream base URL the server will have after the update (an explicit value or the one a new spec gives). */
  nextUpstreamBaseUrl?: string;
}

/** OAuth fields that say which app's tokens are sent, and for what (the client itself is the app's, in Settings). */
const OAUTH_DESTINATION_FIELDS = [
  'appId',
  'grant',
  'resource',
] as const satisfies ReadonlyArray<keyof IMcpOAuthConfig>;

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * A stable JSON form for comparing settings where an empty value means "not set" (OAuth fields, the stdio launch
 * apart from its arguments and environment): object keys sorted; undefined, null, empty strings, arrays and
 * objects left out.
 */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items = value.map(canonical).filter((item) => item !== undefined);
    return items.length ? items : undefined;
  }
  if (value && typeof value === 'object') {
    const entries = Object.keys(value as Record<string, unknown>)
      .sort()
      .map((key) => [key, canonical((value as Record<string, unknown>)[key])] as const)
      .filter(([, item]) => item !== undefined);
    return entries.length ? Object.fromEntries(entries) : undefined;
  }
  if (value === null || value === undefined || value === '') return undefined;
  return value;
}

function sameShape(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonical(a) ?? null) === JSON.stringify(canonical(b) ?? null);
}

/**
 * The arguments as the runner passes them: every position, an empty string included. Absent = none. Compared
 * exactly, since an empty argument shifts the ones after it.
 */
function argsOf(config: IMcpStdioConfig | undefined): string {
  return JSON.stringify(Array.isArray(config?.args) ? config.args : []);
}

/**
 * The environment as the runner sets it: every name, with its value (masked or as sent), an empty value included.
 * Absent = none. Compared exactly, since a variable set to an empty string changes what a process does.
 */
function envOf(config: IMcpStdioConfig | undefined): string {
  const env = config?.env && typeof config.env === 'object' ? config.env as Record<string, unknown> : {};
  return JSON.stringify(Object.keys(env).sort().map((key) => [key, env[key] ?? null]));
}

/** The rest of the stdio launch (runtime, package, execution mode, sandbox): neither the sealed blob, nor `args` / `env`. */
function launchRestOf(config: IMcpStdioConfig | undefined): unknown {
  if (!config) return undefined;
  const rest: Partial<IMcpStdioConfig> = { ...config };
  delete rest.envSealed;
  delete rest.args;
  delete rest.env;
  return rest;
}

/** Whether `next` launches the stdio server differently from `existing` (environment values as masked/sent). */
export function stdioLaunchChanged(existing: IMcpStdioConfig | undefined, next: IMcpStdioConfig): boolean {
  const before = maskStdioConfig(existing);
  return argsOf(next) !== argsOf(before)
    || envOf(next) !== envOf(before)
    || !sameShape(launchRestOf(next), launchRestOf(before));
}

function safeOpenAuth(auth: IMcpAuthConfig | undefined): IMcpAuthConfig | null {
  try {
    return openAuthConfig(auth);
  } catch {
    // Sealed secrets that cannot be opened are still stored secrets.
    return null;
  }
}

/**
 * The first setting this update changes that decides where the server connects, else null: the remote address,
 * the upstream base URL, an OAuth endpoint or client field, or the stdio launch (package, runtime, arguments,
 * environment names or values, execution mode, sandbox settings).
 */
export function destinationChangeOf(existing: IMcpServer, update: StoredSecretsUpdateView): string | null {
  if (update.remoteConfig !== undefined && text(update.remoteConfig.url) !== text(existing.remoteConfig?.url)) {
    return 'remoteConfig.url';
  }
  if (update.nextUpstreamBaseUrl !== undefined && text(update.nextUpstreamBaseUrl) !== text(existing.upstreamBaseUrl)) {
    return 'upstreamBaseUrl';
  }
  const before = existing.upstreamAuth?.type === 'oauth2' ? existing.upstreamAuth.oauth : undefined;
  const after = update.upstreamAuth?.type === 'oauth2' ? update.upstreamAuth.oauth : undefined;
  if (before && after) {
    for (const field of OAUTH_DESTINATION_FIELDS) {
      if (!sameShape(before[field], after[field])) return `upstreamAuth.oauth.${field}`;
    }
  }
  if (update.stdioConfig !== undefined && stdioLaunchChanged(existing.stdioConfig, update.stdioConfig)) {
    return 'stdioConfig';
  }
  return null;
}

/**
 * The stored credentials this update keeps (a masked or omitted value), by name; empty when it keeps none.
 * An OAuth app that stays (same app) counts too: its connections' tokens go where the server connects.
 */
export function carriedSecretsOf(existing: IMcpServer, update: StoredSecretsUpdateView): string[] {
  const carried: string[] = [];
  const stored = existing.upstreamAuth;
  if (stored && stored.type !== 'none') {
    const opened = safeOpenAuth(stored);
    const incoming = update.upstreamAuth;
    if (!opened) {
      if (stored.sealed && incoming?.type !== 'none') carried.push('upstreamAuth');
    } else if (!incoming) {
      for (const field of ['token', 'headerValue', 'password'] as const) {
        if (opened[field]) carried.push(`upstreamAuth.${field}`);
      }
      if (opened.type === 'oauth2' && text(opened.oauth?.appId)) carried.push('upstreamAuth.oauth.appId');
    } else if (incoming.type !== 'none') {
      for (const field of ['token', 'headerValue', 'password'] as const) {
        if (opened[field] && isMaskedSecret(incoming[field])) carried.push(`upstreamAuth.${field}`);
      }
      if (opened.type === 'oauth2' && incoming.type === 'oauth2'
        && text(opened.oauth?.appId) && text(opened.oauth?.appId) === text(incoming.oauth?.appId)) {
        carried.push('upstreamAuth.oauth.appId');
      }
    }
  }
  if (existing.stdioConfig) {
    let env: Record<string, string>;
    try {
      env = openStdioEnv(existing.stdioConfig);
    } catch {
      env = existing.stdioConfig.envSealed ? { '*': 'sealed' } : {};
    }
    const keys = Object.keys(env);
    if (keys.length) {
      if (update.stdioConfig === undefined) {
        carried.push(...keys.map((key) => `stdioConfig.env.${key}`));
      } else {
        const sent = update.stdioConfig.env ?? {};
        for (const key of keys) {
          if (isMaskedSecret(sent[key])) carried.push(`stdioConfig.env.${key}`);
        }
      }
    }
  }
  return carried;
}

/** Thrown when an update would send stored credentials to a new destination and the caller may not decide that. */
export class McpStoredSecretsMoveForbiddenError extends Error {
  readonly code = 'mcp_admin_required';
  readonly field: string;

  constructor(field: string) {
    super(
      'Changing where this MCP server connects while it keeps its stored credentials needs admin access to MCP. '
      + 'Enter the credentials again (or remove them) together with the new setting, or ask an MCP administrator.',
    );
    this.name = 'McpStoredSecretsMoveForbiddenError';
    this.field = field;
  }
}

/**
 * Thrown when a write chooses where Console's workload authorization grants go (a server set to `workload_grant`, its
 * grant settings, or its address while it uses them) and the caller is not an MCP administrator. A subclass of the
 * stored-credentials refusal: the routes answer both with the same 403.
 */
export class McpWorkloadGrantForbiddenError extends McpStoredSecretsMoveForbiddenError {
  constructor(field: string) {
    super(field);
    this.message = 'Choosing where Console sends workload authorization grants (a server set to "Workload grant", its grant '
      + 'settings, or its address while it uses them) needs admin access to MCP: Console signs grants for the workspace\'s '
      + 'agents and hands the access tokens to that address. Ask an MCP administrator.';
    this.name = 'McpWorkloadGrantForbiddenError';
  }
}

const workloadGrantSettingsOf = (auth: IMcpAuthConfig | undefined): string | undefined =>
  auth?.type === WORKLOAD_GRANT_AUTH_TYPE ? JSON.stringify(canonical(auth.workloadGrant ?? {}) ?? null) : undefined;

/**
 * The setting a write changes that decides where Console's workload grants go, else null: a server that will use
 * workload grants (`existing` absent: a new one) and is new to them, whose grant settings change, or whose address
 * changes while it uses them.
 */
export function workloadGrantChangeOf(existing: IMcpServer | undefined, update: StoredSecretsUpdateView): string | null {
  const next = update.upstreamAuth ?? existing?.upstreamAuth;
  if (next?.type !== WORKLOAD_GRANT_AUTH_TYPE) return null;
  const before = workloadGrantSettingsOf(existing?.upstreamAuth);
  if (!existing || before === undefined) return 'upstreamAuth.type';
  if (update.upstreamAuth && workloadGrantSettingsOf(update.upstreamAuth) !== before) return 'upstreamAuth.workloadGrant';
  if (update.remoteConfig !== undefined && text(update.remoteConfig.url) !== text(existing.remoteConfig?.url)) return 'remoteConfig.url';
  if (update.nextUpstreamBaseUrl !== undefined && text(update.nextUpstreamBaseUrl) !== text(existing.upstreamBaseUrl)) return 'upstreamBaseUrl';
  return null;
}

/** Throws `McpWorkloadGrantForbiddenError` when `field` is set and `canUseWorkloadGrant` is absent (fails closed) or answers no. */
export async function assertMayChooseWorkloadGrant(
  field: string | null,
  canUseWorkloadGrant: (() => Promise<boolean>) | undefined,
): Promise<void> {
  if (!field) return;
  if (canUseWorkloadGrant && await canUseWorkloadGrant()) return;
  throw new McpWorkloadGrantForbiddenError(field);
}

export function isMcpStoredSecretsMoveForbiddenError(error: unknown): error is McpStoredSecretsMoveForbiddenError {
  return error instanceof McpStoredSecretsMoveForbiddenError;
}

/** The 403 body for that refusal. */
export function mcpStoredSecretsMoveForbiddenBody(error: McpStoredSecretsMoveForbiddenError): Record<string, unknown> {
  return { error: error.message, type: error.code, code: error.code, field: error.field };
}

/**
 * Throws `McpStoredSecretsMoveForbiddenError` when the update changes the destination while it keeps stored
 * credentials and `canMoveStoredSecrets` is absent (fails closed) or answers no.
 */
export async function assertStoredSecretsStayWithDestination(
  existing: IMcpServer,
  update: StoredSecretsUpdateView,
  canMoveStoredSecrets: (() => Promise<boolean>) | undefined,
): Promise<void> {
  const field = destinationChangeOf(existing, update);
  if (!field) return;
  if (carriedSecretsOf(existing, update).length === 0) return;
  if (canMoveStoredSecrets && await canMoveStoredSecrets()) return;
  throw new McpStoredSecretsMoveForbiddenError(field);
}
