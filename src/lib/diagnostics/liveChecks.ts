/**
 * Diagnostics "Test now": live checks, run on request (never on a page load or a schedule).
 *
 * Two scopes, never mixed:
 *
 * - `workspace` (every deployment, hosted included): only what the signed-in workspace configured itself. Its own
 *   providers (models, embeddings, vector stores, file storage) through the provider "Test connection" code, and its
 *   own remote MCP servers through tool discovery. Everything is read through the caller's tenant database and tenant
 *   id; a provider the platform manages (hosted credits) is skipped, so no platform credential is ever used.
 * - `installation` (self-hosted only): what the operator configured. SMTP (connect and authenticate, nothing is
 *   sent), outbound reach through the configured proxy, the clock against the reached server's `Date`, and the TLS
 *   certificate of the console's own URL.
 *
 * Safe by construction: a provider check is the provider page's own test (a file storage probe object is written,
 * read and deleted by it); MCP discovery only lists tools; SMTP never sends; nothing is stored. Every result's text
 * goes through `scrubText`. Runs are limited per workspace and scope (`claimLiveCheckRun`), and the API audits each
 * one.
 */

import tls from 'node:tls';
import nodemailer from 'nodemailer';
import { getConfig } from '@/lib/core/config';
import { readEgressProxyEnv } from '@/lib/core/proxyEnv';
import { runWithTenantScope, type IMcpServer } from '@/lib/database';
import { isManagedProviderRecord } from '@/enterprise/managed-credits';
import { listProviderConfigs, loadProviderRuntimeData } from '@/lib/services/providers/providerService';
import { testProviderConnection } from '@/lib/services/providers/providerConnectionTest';
import { discoverToolsForServer } from '@/lib/services/mcp/serverDiscovery';
import { resolveSourceType } from '@/lib/services/mcp/serverView';
import { safeFetch } from '@/lib/security/outboundFetch';
import { safeError, safeErrorInfo, scrubText, urlTarget, withheldText } from './redact';

export type LiveCheckScope = 'workspace' | 'installation';
export type LiveCheckStatus = 'ok' | 'failed' | 'skipped';
export type LiveCheckKind = 'provider' | 'mcp' | 'smtp' | 'outbound' | 'clock' | 'tls';

export interface LiveCheckResult {
  kind: LiveCheckKind;
  /** What was checked: a provider's or MCP server's name, or the setting's target. */
  label: string;
  /** A provider's domain and driver, an MCP server's transport, a host. */
  detail: string | null;
  status: LiveCheckStatus;
  latencyMs: number | null;
  message: string;
}

export interface LiveCheckRun {
  scope: LiveCheckScope;
  ranAt: string;
  durationMs: number;
  counts: Record<LiveCheckStatus, number>;
  results: LiveCheckResult[];
}

/** One run per workspace and scope in this window (per server process). */
export const LIVE_CHECK_MIN_INTERVAL_MS = 60_000;
/** A single check never waits longer. */
export const LIVE_CHECK_TIMEOUT_MS = 10_000;
/** At most this many providers / MCP servers are checked in one run (the rest are named as not checked). */
export const LIVE_CHECK_MAX_TARGETS = 25;
const CONCURRENCY = 4;
/** A clock further off than this fails the clock check (tokens, signatures and TOTP start failing). */
export const CLOCK_SKEW_LIMIT_MS = 60_000;
/** A certificate that expires sooner fails the TLS check. */
export const TLS_EXPIRY_WARN_DAYS = 14;

const lastRuns = new Map<string, number>();

/**
 * Claims a run for this workspace and scope: 0 when it may run now (and the window starts), else the seconds to
 * wait. Kept in this process: on a cluster each node counts its own runs.
 */
export function claimLiveCheckRun(tenantId: string, scope: LiveCheckScope, now = Date.now()): number {
  const key = `${tenantId}:${scope}`;
  const last = lastRuns.get(key);
  if (last !== undefined && now - last < LIVE_CHECK_MIN_INTERVAL_MS) {
    return Math.ceil((LIVE_CHECK_MIN_INTERVAL_MS - (now - last)) / 1000);
  }
  lastRuns.set(key, now);
  if (lastRuns.size > 10_000) {
    for (const [entry, at] of lastRuns) if (now - at >= LIVE_CHECK_MIN_INTERVAL_MS) lastRuns.delete(entry);
  }
  return 0;
}

export function resetLiveCheckRunsForTests(): void {
  lastRuns.clear();
}

class CheckTimeout extends Error {}

async function withTimeout<T>(work: Promise<T>, ms = LIVE_CHECK_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new CheckTimeout(`no answer within ${Math.round(ms / 1000)} s`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function mapLimited<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      out[index] = await run(items[index]);
    }
  });
  await Promise.all(workers);
  return out;
}

function result(
  kind: LiveCheckKind,
  label: string,
  detail: string | null,
  status: LiveCheckStatus,
  latencyMs: number | null,
  message: unknown,
): LiveCheckResult {
  return {
    kind,
    label: scrubText(label, 120),
    detail: detail === null ? null : scrubText(detail, 120),
    status,
    latencyMs: latencyMs === null ? null : Math.max(0, Math.round(latencyMs)),
    // A string here is one of our own templates; anything else (a caught error) is described, never printed.
    message: typeof message === 'string' ? scrubText(message) : safeError(message),
  };
}

function overflow(kind: LiveCheckKind, total: number): LiveCheckResult[] {
  if (total <= LIVE_CHECK_MAX_TARGETS) return [];
  return [result(kind, `${total - LIVE_CHECK_MAX_TARGETS} more`, null, 'skipped', null,
    `Only the first ${LIVE_CHECK_MAX_TARGETS} are checked in one run.`)];
}

// ---------------------------------------------------------------------------------------------------------------
// Workspace: the workspace's own providers and MCP servers
// ---------------------------------------------------------------------------------------------------------------

export interface WorkspaceCheckContext {
  tenantDbName: string;
  tenantId: string;
  userId: string;
}

async function checkProviders(ctx: WorkspaceCheckContext): Promise<LiveCheckResult[]> {
  const providers = await listProviderConfigs(ctx.tenantDbName, ctx.tenantId);
  const own = providers.filter((provider) => provider.tenantId === ctx.tenantId);
  const checked = await mapLimited(own.slice(0, LIVE_CHECK_MAX_TARGETS), CONCURRENCY, async (provider) => {
    const label = provider.label || provider.key;
    const detail = `${provider.type} · ${provider.driver}`;
    // A record the deployment provides (its credentials are the platform's) or one billed on hosted credits: never
    // tested from a workspace.
    if ((provider as { platform?: boolean }).platform === true || isManagedProviderRecord(provider)) {
      return result('provider', label, detail, 'skipped', null, 'Provided by the platform: not tested from a workspace.');
    }
    if (provider.status === 'disabled') {
      return result('provider', label, detail, 'skipped', null, 'Disabled.');
    }
    const started = Date.now();
    try {
      const { record, credentials } = await loadProviderRuntimeData(ctx.tenantDbName, {
        id: String(provider._id), tenantId: ctx.tenantId,
      });
      const outcome = await withTimeout(testProviderConnection({
        type: record.type,
        driver: record.driver,
        credentials,
        settings: record.settings ?? {},
        tenantId: ctx.tenantId,
        providerKey: record.key,
      }), LIVE_CHECK_TIMEOUT_MS + 2_000);
      const status: LiveCheckStatus = outcome.ok === null ? 'skipped' : outcome.ok ? 'ok' : 'failed';
      return result('provider', label, detail, status, outcome.latencyMs, outcome.ok === null
        ? 'This driver has no connection test.'
        : outcome.ok
          ? 'The provider answered.'
          // The driver's own message is not shown (it can echo an upstream body); only a fingerprint is.
          : `The provider refused or failed the test. ${withheldText(outcome.message)}`);
    } catch (error) {
      return result('provider', label, detail, 'failed', Date.now() - started, error);
    }
  });
  return [...checked, ...overflow('provider', own.length)];
}

async function checkMcpServers(ctx: WorkspaceCheckContext): Promise<LiveCheckResult[]> {
  const servers = await runWithTenantScope(ctx.tenantDbName, (db) => db.listMcpServers({}));
  const own = servers.filter((server: IMcpServer) => server.tenantId === ctx.tenantId);
  const checked = await mapLimited(own.slice(0, LIVE_CHECK_MAX_TARGETS), CONCURRENCY, async (server) => {
    const sourceType = resolveSourceType(server);
    const label = server.name;
    if (sourceType !== 'remote') {
      return result('mcp', label, sourceType, 'skipped', null,
        'Only remote MCP servers are checked live; this one runs inside the installation.');
    }
    const detail = server.remoteConfig?.url ? urlTarget(server.remoteConfig.url) ?? 'remote' : 'remote';
    if (server.status && server.status !== 'active') {
      return result('mcp', label, detail, 'skipped', null, `Not active (${server.status}).`);
    }
    const started = Date.now();
    try {
      const discovered = await withTimeout(runWithTenantScope(ctx.tenantDbName, () =>
        discoverToolsForServer(server, { userId: ctx.userId })));
      return result('mcp', label, detail, 'ok', Date.now() - started, `Answered with ${discovered.tools.length} tool(s).`);
    } catch (error) {
      return result('mcp', label, detail, 'failed', Date.now() - started, error);
    }
  });
  return [...checked, ...overflow('mcp', own.length)];
}

export async function runWorkspaceChecks(ctx: WorkspaceCheckContext): Promise<LiveCheckResult[]> {
  const sections = await Promise.all([
    checkProviders(ctx).catch((error) => [result('provider', 'Providers', null, 'failed', null, error)]),
    checkMcpServers(ctx).catch((error) => [result('mcp', 'MCP servers', null, 'failed', null, error)]),
  ]);
  return sections.flat();
}

// ---------------------------------------------------------------------------------------------------------------
// Installation (self-hosted only): SMTP, outbound reach and clock, TLS of the console's URL
// ---------------------------------------------------------------------------------------------------------------

async function checkSmtp(): Promise<LiveCheckResult> {
  const smtp = getConfig().smtp;
  if (!smtp.host) return result('smtp', 'SMTP', null, 'skipped', null, 'Not configured (SMTP_HOST is not set).');
  const detail = `${smtp.host}:${smtp.port}`;
  const transport = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    ...(smtp.user || smtp.pass ? { auth: { user: smtp.user, pass: smtp.pass } } : {}),
    connectionTimeout: LIVE_CHECK_TIMEOUT_MS,
    greetingTimeout: LIVE_CHECK_TIMEOUT_MS,
    socketTimeout: LIVE_CHECK_TIMEOUT_MS,
  });
  const started = Date.now();
  try {
    // Connects, greets and authenticates; no message is sent.
    await withTimeout(transport.verify());
    return result('smtp', 'SMTP', detail, 'ok', Date.now() - started,
      smtp.user ? 'Connected and authenticated. No message was sent.' : 'Connected (no credentials configured). No message was sent.');
  } catch (error) {
    return result('smtp', 'SMTP', detail, 'failed', Date.now() - started, error);
  } finally {
    transport.close();
  }
}

/** Whether an answer came from a cache: an `Age` other than 0 (RFC 9111), or a cache-hit header of a CDN or proxy. */
function servedFromCache(headers: Headers): boolean {
  const age = headers.get('age');
  if (age !== null && age.trim() !== '0') return true;
  return ['x-cache', 'cf-cache-status', 'x-cache-status', 'x-proxy-cache'].some((name) => /\bhit\b/i.test(headers.get(name) ?? ''));
}

/** Outbound reach (through the configured proxy) and, from the same answer's `Date`, the clock. */
async function checkOutboundAndClock(): Promise<LiveCheckResult[]> {
  const target = getConfig().docs.baseUrl;
  const proxy = readEgressProxyEnv().proxy;
  const via = proxy ? ` via proxy ${urlTarget(proxy.value) ?? 'set'}` : '';
  const host = urlTarget(target ?? '');
  if (!target || !host) {
    return [
      result('outbound', 'Outbound HTTPS', null, 'skipped', null, 'No target: DOCS_BASE_URL is not a URL.'),
      result('clock', 'Clock', null, 'skipped', null, 'Needs the outbound check.'),
    ];
  }
  const started = Date.now();
  let response: Response;
  try {
    // Asks for a fresh answer; a cache may still serve an old one, which the clock reading below checks for.
    response = await safeFetch(target, { method: 'HEAD', redirect: 'manual', headers: { 'cache-control': 'no-cache' } },
      { timeoutMs: LIVE_CHECK_TIMEOUT_MS });
  } catch (error) {
    return [
      result('outbound', 'Outbound HTTPS', `${host}${via}`, 'failed', Date.now() - started, error),
      result('clock', 'Clock', null, 'skipped', null, 'Needs the outbound check.'),
    ];
  }
  const latencyMs = Date.now() - started;
  const receivedAt = Date.now();
  const out: LiveCheckResult[] = [
    result('outbound', 'Outbound HTTPS', `${host}${via}`, response.status < 500 ? 'ok' : 'failed', latencyMs,
      `HTTP ${response.status}`),
  ];
  const dateHeader = response.headers.get('date');
  const remote = dateHeader ? Date.parse(dateHeader) : Number.NaN;
  if (Number.isNaN(remote)) {
    out.push(result('clock', 'Clock', host, 'skipped', null, 'The server sent no Date header.'));
  } else if (servedFromCache(response.headers)) {
    // A cached answer carries the Date of when the origin wrote it, not of now: no clock verdict from it.
    out.push(result('clock', 'Clock', host, 'skipped', null, 'Inconclusive: the answer came from a cache (Age or cache-hit header), so its Date is not the current time.'));
  } else {
    // The header has one-second resolution and was written somewhere during the round trip.
    const skewMs = receivedAt - latencyMs / 2 - remote;
    const seconds = Math.round(skewMs / 1000);
    const text = seconds === 0 ? 'Within a second of the reached server.'
      : `This server's clock is ${Math.abs(seconds)} s ${seconds > 0 ? 'ahead of' : 'behind'} the reached server.`;
    out.push(result('clock', 'Clock', host, Math.abs(skewMs) > CLOCK_SKEW_LIMIT_MS ? 'failed' : 'ok', null, text));
  }
  return out;
}

/** The certificate of the console's own URL: trusted, and not about to expire. */
async function checkTls(): Promise<LiveCheckResult> {
  const appUrl = getConfig().app.url;
  let url: URL;
  try {
    url = new URL(appUrl);
  } catch {
    return result('tls', 'TLS certificate', null, 'skipped', null, 'APP_URL is not set.');
  }
  if (url.protocol !== 'https:') {
    return result('tls', 'TLS certificate', url.host, 'skipped', null, 'APP_URL is not https: TLS ends in front of the console.');
  }
  const port = Number(url.port || 443);
  const started = Date.now();
  try {
    const cert = await withTimeout(new Promise<{ validTo: string; authorized: boolean; reason: string | null }>((resolve, reject) => {
      const socket = tls.connect({ host: url.hostname, port, servername: url.hostname, rejectUnauthorized: false }, () => {
        const peer = socket.getPeerCertificate();
        resolve({
          validTo: peer?.valid_to ?? '',
          authorized: socket.authorized,
          reason: socket.authorizationError ? String(socket.authorizationError) : null,
        });
        socket.end();
      });
      socket.setTimeout(LIVE_CHECK_TIMEOUT_MS, () => socket.destroy(new Error('TLS handshake timed out')));
      socket.on('error', reject);
    }));
    const latencyMs = Date.now() - started;
    const expires = Date.parse(cert.validTo);
    if (Number.isNaN(expires)) return result('tls', 'TLS certificate', url.host, 'failed', latencyMs, 'No certificate was presented.');
    const days = Math.floor((expires - Date.now()) / 86_400_000);
    if (!cert.authorized) {
      return result('tls', 'TLS certificate', url.host, 'failed', latencyMs, `Not trusted by this server (${safeErrorInfo({ code: cert.reason }).code}); expires in ${days} day(s).`);
    }
    if (days < TLS_EXPIRY_WARN_DAYS) {
      return result('tls', 'TLS certificate', url.host, 'failed', latencyMs, days < 0 ? `Expired ${-days} day(s) ago.` : `Expires in ${days} day(s).`);
    }
    return result('tls', 'TLS certificate', url.host, 'ok', latencyMs, `Trusted; expires in ${days} days.`);
  } catch (error) {
    return result('tls', 'TLS certificate', url.host, 'failed', Date.now() - started, error);
  }
}

export async function runInstallationChecks(): Promise<LiveCheckResult[]> {
  const [smtp, outbound, tlsResult] = await Promise.all([
    checkSmtp(),
    checkOutboundAndClock(),
    checkTls(),
  ]);
  return [smtp, ...outbound, tlsResult];
}

// ---------------------------------------------------------------------------------------------------------------

export function summarizeRun(scope: LiveCheckScope, startedAt: number, results: LiveCheckResult[]): LiveCheckRun {
  const counts: Record<LiveCheckStatus, number> = { ok: 0, failed: 0, skipped: 0 };
  for (const entry of results) counts[entry.status] += 1;
  return {
    scope,
    ranAt: new Date(startedAt).toISOString(),
    durationMs: Date.now() - startedAt,
    counts,
    results,
  };
}
