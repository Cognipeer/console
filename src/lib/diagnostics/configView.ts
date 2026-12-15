/**
 * The effective configuration, as the diagnostics report shows it.
 *
 * Masking is by allowlist: a setting's value is shown only when its path is listed below as safe to show. Every other
 * setting is reported as set or not set (an array as its length), never with its value. A setting that holds a
 * connection URL is shown as its target (scheme, host and port), never with the user, password, path or query.
 * A section listed with `.*` shows every field in it except one whose name names a secret (`isSecretName`), so a
 * secret added later to such a section stays hidden.
 *
 * Adding a path here publishes its value in every support bundle: list only values an installation can hand to a
 * third party (sizes, timeouts, switches, modes, host names). Never a key, token, password or anything a person typed
 * about themselves.
 */

import {
  mongoTargetForLog,
  postgresTargetForLog,
  type AppConfig,
} from '@/lib/core/config';
import { isSecretName, pathTail, scrubText, urlTarget, withheldText } from './redact';

/** Settings shown with their value. `a.b.*` = every field under `a.b`, at any depth. */
export const CONFIG_SHOWN_PATHS: readonly string[] = [
  'nodeEnv',
  'deployment.*',
  'build.*',
  'docs.baseUrl',
  'services.*',
  'license.issuer',
  'license.audience',
  'license.graceDays',
  'pii.nerMaxConcurrent',
  'database.provider',
  'database.mainDbName',
  'database.minPoolSize',
  'database.maxPoolSize',
  'database.connectTimeoutMs',
  'database.socketTimeoutMs',
  'database.serverSelectionTimeoutMs',
  'database.tenantScopeMismatch',
  'database.singleDatabase',
  'database.tenantScopeStrict',
  'database.postgres.appRole',
  'database.postgres.poolMax',
  'database.postgres.poolMin',
  'database.postgres.idleTimeoutMs',
  'database.postgres.connectTimeoutMs',
  'database.postgres.statementTimeoutMs',
  'database.postgres.maxLifetimeSeconds',
  'database.postgres.ssl',
  'iam.*',
  'evaluation.*',
  'auth.jwtExpiresIn',
  'auth.loginTenantScan',
  'auth.loginAccountMaxAttempts',
  'auth.passwordChangeEndsSessions',
  'registration.mode',
  'support.baseUrl',
  'smtp.host',
  'smtp.port',
  'smtp.secure',
  'gateway.*',
  'guardrail.*',
  'cache.provider',
  'cache.ttlSeconds',
  'cache.redis.keyPrefix',
  'rateLimit.*',
  'quota.*',
  'logging.*',
  'cors.*',
  'health.*',
  'network.*',
  'limits.*',
  'ocr.defaultLanguages',
  'ocr.maxPages',
  'ocr.maxPagesLimit',
  'ocr.modelConcurrency',
  'ocr.localConcurrency',
  'ocr.localMaxDocs',
  'ocr.callTimeoutMs',
  'ocr.documentTimeoutMs',
  'ocr.inlineTimeoutMs',
  'app.url',
  'app.shutdownTimeoutMs',
  'portalHost.baseDomain',
  'portalHost.fixedHost',
  'providerRuntime.*',
  'browser.concurrencyProvider',
  'browser.defaultMaxConcurrent',
  'browser.defaultIdleTimeoutMs',
  'browser.defaultMaxLifetimeMs',
  'browser.defaultActionTimeoutMs',
  'browser.defaultNavigationTimeoutMs',
  'browser.headless',
  'browser.viewportWidth',
  'browser.viewportHeight',
  'browser.reaperIntervalMs',
  'browser.blockPrivateNetwork',
  'browser.ignoreCertificateErrors',
  'outboundHttp.blockPrivateNetwork',
  'outboundHttp.crawlerAllowPrivateOptIn',
  'outboundHttp.crawlerResolvedPrivatePolicy',
  'outboundHttp.defaultTimeoutMs',
  'outboundHttp.providerRuntimeGuard',
  'outboundHttp.allowedHosts',
  'outboundHttp.providerPrivateNetworks',
  'outboundHttp.providerPrivateNetworksDeny',
  'systemModels.bedrock.region',
  'systemModels.vertex.location',
  'node.role',
  'node.name',
  'node.tags',
  'node.heartbeatMs',
  'node.offlineAfterMs',
  'node.defaultNodeName',
  'queue.provider',
  'queue.redis.prefix',
  'queue.defaultAttempts',
  'queue.defaultBackoffMs',
  'queues.*',
  'agent.*',
  'webhooks.*',
  'retention.*',
  'mcp.*',
];

/** Settings that hold a connection URL: shown as their target only. */
const TARGET_PATHS: Readonly<Record<string, (value: string) => string | null>> = {
  'database.uri': (value) => mongoTargetForLog(value),
  'database.postgres.url': (value) => postgresTargetForLog(value),
  'database.postgres.migrationUrl': (value) => postgresTargetForLog(value),
  'cache.redis.url': urlTarget,
  'queue.redis.url': urlTarget,
  'node.url': urlTarget,
  'support.crmApiUrl': urlTarget,
  // The package sources an operator locks for stdio MCP servers: an address can carry a credential or a token in its
  // path, so only scheme, host and port are shown (`mcp.*` is otherwise listed as shown).
  'mcp.stdio.npmRegistry': urlTarget,
  'mcp.stdio.pythonIndexUrl': urlTarget,
};

/** Settings that hold a file system path: shown with the last two segments only. */
const PATH_PATHS: ReadonlySet<string> = new Set([
  'storage.dataDir',
  'database.dataDir',
  'license.offlinePublicKeyPath',
  'pii.nerModelPath',
  'ocr.tessdataDir',
]);

export type ConfigEntryDisplay = 'value' | 'target' | 'path' | 'presence';

export interface ConfigEntry {
  path: string;
  display: ConfigEntryDisplay;
  /** Whether the setting has a value (a non-empty string, a non-empty list, any number or boolean). */
  set: boolean;
  /** Present for `value`, `target` and `path` entries. */
  value?: string | number | boolean | null | Array<string | number>;
  /** For a list shown by presence only: how many entries it has. */
  count?: number;
}

export interface ConfigView {
  entries: ConfigEntry[];
  /** Settings start-up refused or corrected (unknown values, aliases), as start-up logs them. */
  problems: Array<{ key: string; message: string }>;
  notices: string[];
}

function matchesShown(path: string): boolean {
  return CONFIG_SHOWN_PATHS.some((pattern) =>
    pattern.endsWith('.*') ? path.startsWith(pattern.slice(0, -1)) : path === pattern);
}

function isSet(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

function lastSegment(path: string): string {
  return path.slice(path.lastIndexOf('.') + 1);
}

function shownValue(value: unknown): ConfigEntry['value'] {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return scrubText(value, 200);
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => (typeof item === 'number' ? item : scrubText(String(item), 120)));
  }
  return null;
}

function entryFor(path: string, value: unknown): ConfigEntry {
  const set = isSet(value);
  const target = TARGET_PATHS[path];
  if (target) {
    return { path, display: 'target', set, value: set && typeof value === 'string' ? target(value) : null };
  }
  if (PATH_PATHS.has(path)) {
    return { path, display: 'path', set, value: set && typeof value === 'string' ? pathTail(value) : null };
  }
  // A switch cannot hold a secret: `auth.passwordChangeEndsSessions` is shown although its name says "password".
  if (matchesShown(path) && (typeof value === 'boolean' || !isSecretName(lastSegment(path)))) {
    return { path, display: 'value', set, value: shownValue(value) };
  }
  return { path, display: 'presence', set, ...(Array.isArray(value) ? { count: value.length } : {}) };
}

function walk(value: unknown, path: string, out: ConfigEntry[]): void {
  if (value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)) {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      walk(child, path ? `${path}.${key}` : key, out);
    }
    return;
  }
  if (typeof value === 'function') return;
  out.push(entryFor(path, value));
}

/** The configuration as the report shows it: every setting, each with its value only when the allowlist says so. */
export function buildConfigView(cfg: AppConfig): ConfigView {
  const { settings, ...rest } = cfg;
  const entries: ConfigEntry[] = [];
  walk(rest, '', entries);
  entries.sort((a, b) => a.path.localeCompare(b.path));
  return {
    entries,
    problems: (settings?.errors ?? []).map((error) => ({ key: error.key, message: withheldText(error.message) })),
    notices: (settings?.notices ?? []).map((notice) => withheldText(notice)),
  };
}
