/**
 * The diagnostics report: how this installation is set up and whether what it depends on works.
 *
 * One builder, two front-ends: the Diagnostics page and its support bundle (`/api/diagnostics/*`) and the doctor CLI
 * (`npm run doctor`) both call `buildDiagnosticsReport`, so the file a customer sends is the same whichever way it was
 * made.
 *
 * What the report never contains: a secret (keys, tokens, passwords, credentials in connection strings, private
 * keys; see configView.ts and redact.ts), a conversation, a document, a prompt or a model answer, or a person's name,
 * e-mail address or IP address. People and content appear as counts only.
 *
 * It reads; it does not call anything outside the installation. The live checks that do are a separate,
 * explicitly started step (not part of this report).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getConfig, mongoTargetForLog, postgresTargetForLog } from '@/lib/core/config';
import { checkHealth, type HealthReport } from '@/lib/core/health';
import { createLogger } from '@/lib/core/logger';
import { getThisNodeName, listClusterNodes } from '@/lib/core/cluster';
import { getDatabase, runWithTenantScope } from '@/lib/database';
import { buildConfigView, type ConfigView } from './configView';
import { buildModuleMatrix, type ModuleMatrix } from './moduleMatrix';
import { pathTail, safeCode, safeDetails, safeError, scrubText, withheldText } from './redact';

const logger = createLogger('diagnostics');

export const DIAGNOSTICS_REPORT_SCHEMA = 'cognipeer.diagnostics/v1';

/** The most recent errors listed per kind. */
export const DEFAULT_RECENT_ERRORS = 25;

export type DiagnosticsOrigin = 'console' | 'cli';

export interface DiagnosticsReportOptions {
  origin: DiagnosticsOrigin;
  /** The tenant whose module matrix, license and recent errors the report carries (null: none). */
  tenantId?: string | null;
  /**
   * The installation-wide sections (configuration, dependencies, background, cluster). False for a tenant of a
   * hosted deployment: it sees its own module matrix only.
   */
  includeSystem: boolean;
  /** Whether the server finished starting (the page passes the boot flag; the CLI reads it from the server). */
  applicationReady?: boolean | null;
  /**
   * CLI: the readiness report of the running server (`/api/health/ready` on this host), which knows the checks the
   * CLI process does not run (cache, queue, cluster, background jobs). Null when it could not be read.
   */
  serverHealth?: { report: HealthReport | null; error?: string } | null;
  recentErrorLimit?: number;
  now?: Date;
}

export interface HealthCheckView {
  name: string;
  status: 'ok' | 'degraded' | 'down';
  latencyMs: number | null;
  message: string | null;
  details: unknown;
}

export interface HealthView {
  status: 'ok' | 'degraded' | 'down';
  checkedAt: string;
  /** Where the checks ran: this process, or the running server (CLI). */
  source: 'process' | 'server';
  checks: HealthCheckView[];
}

export interface DiagnosticsReport {
  schema: typeof DIAGNOSTICS_REPORT_SCHEMA;
  generatedAt: string;
  origin: DiagnosticsOrigin;
  scope: 'installation' | 'tenant';
  summary: {
    deployment: { mode: 'saas' | 'onprem' };
    product?: {
      version: string | null;
      buildId: string | null;
      edition: 'community' | 'enterprise' | 'unknown';
      nodeEnv: string;
    };
    license: ModuleMatrix['license'];
    tenant: ModuleMatrix['tenant'] | null;
    process?: {
      node: string;
      platform: string;
      arch: string;
      hostname: string;
      pid: number;
      uptimeSeconds: number;
      startedAt: string;
      memory: { rssBytes: number; heapUsedBytes: number; heapTotalBytes: number };
      cpus: number;
      loadAverage: number[];
      timezone: string;
      applicationReady: boolean | null;
    };
    database?: { provider: string; target: string; singleDatabase: boolean; tenants: number | null };
    storage?: { dataDir: string; totalBytes: number | null; freeBytes: number | null };
    cluster?: {
      thisNode: string | null;
      nodes: Array<{
        name: string;
        role: string;
        status: string;
        version: string | null;
        hostname: string | null;
        startedAt: string | null;
        lastHeartbeatAt: string | null;
      }>;
      error?: string;
    };
  };
  health?: HealthView[];
  configuration?: ConfigView;
  modules: ModuleMatrix | null;
  background?: {
    queue: {
      provider: string;
      queues: Array<{
        name: string;
        localConsumer: boolean;
        counts: Record<string, number>;
        recentFailures: Array<{ jobName: string; failedAt: string | null; attemptsMade: number; reason: string }>;
        error?: string;
      }>;
      error?: string;
    } | null;
    automations: Array<{
      key: string;
      name: string;
      state: string;
      lastStartedAt: string | null;
      lastCompletedAt: string | null;
      lastDurationMs: number | null;
      lastError: string | null;
    }> | null;
    schema: {
      provider: string;
      migrations: Array<{ scope: string; versions: number[]; latest: number | null; lastAppliedAt: string | null }> | null;
      note: string | null;
    };
  };
  recentErrors: {
    /** Failed requests of the tenant (the audit trail's `failure` rows), newest first. */
    requests: Array<{
      at: string | null;
      method: string | null;
      path: string | null;
      status: number | null;
      service: string | null;
      code: string | null;
      requestId: string | null;
    }>;
    last24h: { failed: number | null; denied: number | null };
    error?: string;
  } | null;
  /** The sections that could not be read, and why (the rest of the report is still complete). */
  problems: Array<{ section: string; message: string }>;
}

function iso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** One section, isolated: a failure is recorded in `problems` and the section is left out, never the whole report. */
async function section<T>(
  problems: DiagnosticsReport['problems'],
  name: string,
  read: () => Promise<T>,
): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    logger.warn('Diagnostics section could not be read', { section: name, error: safeError(error) });
    problems.push({ section: name, message: safeError(error) });
    return null;
  }
}

function readBuildId(): string | null {
  try {
    const id = fs.readFileSync(path.join(process.cwd(), '.next', 'BUILD_ID'), 'utf8').trim();
    return /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

async function readEdition(): Promise<'community' | 'enterprise' | 'unknown'> {
  try {
    const registry = await import('@/enterprise/registry');
    return registry.IS_ENTERPRISE_BUILD ? 'enterprise' : 'community';
  } catch {
    return 'unknown';
  }
}

export function healthView(report: HealthReport, source: HealthView['source']): HealthView {
  return {
    status: report.status,
    checkedAt: iso(report.timestamp) ?? new Date().toISOString(),
    source,
    checks: Object.entries(report.checks ?? {})
      .map(([name, check]) => ({
        name,
        status: check.status,
        latencyMs: typeof check.latencyMs === 'number' ? check.latencyMs : null,
        message: check.message ? withheldText(check.message) : null,
        details: check.details === undefined ? null : safeDetails(check.details),
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}

async function readStorage(dataDir: string): Promise<NonNullable<DiagnosticsReport['summary']['storage']>> {
  let totalBytes: number | null = null;
  let freeBytes: number | null = null;
  try {
    const stats = await fs.promises.statfs(dataDir);
    totalBytes = Number(stats.blocks) * Number(stats.bsize);
    freeBytes = Number(stats.bavail) * Number(stats.bsize);
  } catch {
    // The directory may not exist yet (no file stored) or the platform may not report it.
  }
  return { dataDir: pathTail(dataDir), totalBytes, freeBytes };
}

async function readCluster(): Promise<NonNullable<DiagnosticsReport['summary']['cluster']>> {
  const nodes = await listClusterNodes();
  return {
    thisNode: getThisNodeName(),
    nodes: nodes.map((node) => ({
      name: scrubText(node.name, 120),
      role: String(node.role),
      status: String(node.status),
      version: node.version ? scrubText(node.version, 64) : null,
      hostname: node.hostname ? scrubText(node.hostname, 120) : null,
      startedAt: iso(node.startedAt),
      lastHeartbeatAt: iso(node.lastHeartbeatAt),
    })),
  };
}

async function readQueue(): Promise<NonNullable<NonNullable<DiagnosticsReport['background']>['queue']>> {
  const { getQueue } = await import('@/lib/core/queue');
  const queue = await getQueue();
  if (typeof queue.describe !== 'function') return { provider: queue.name, queues: [] };
  const described = await queue.describe({ failedSample: 5 });
  return {
    provider: described.provider,
    queues: described.queues.map((entry) => ({
      name: scrubText(entry.name, 160),
      localConsumer: entry.localConsumer,
      counts: Object.fromEntries(Object.entries(entry.counts).filter(([, count]) => typeof count === 'number')) as Record<string, number>,
      recentFailures: (entry.recentFailures ?? []).map((failure) => ({
        jobName: scrubText(failure.jobName, 120),
        failedAt: iso(failure.failedAt),
        attemptsMade: Number.isFinite(failure.attemptsMade) ? failure.attemptsMade : 0,
        reason: withheldText(failure.reason),
      })),
      ...(entry.error ? { error: withheldText(entry.error) } : {}),
    })),
  };
}

async function readAutomations(): Promise<NonNullable<NonNullable<DiagnosticsReport['background']>['automations']>> {
  const { listAutomations } = await import('@/lib/services/automations/automationService');
  return listAutomations().map((automation) => ({
    key: automation.key,
    name: automation.name,
    state: automation.state,
    lastStartedAt: iso(automation.lastStartedAt),
    lastCompletedAt: iso(automation.lastCompletedAt),
    lastDurationMs: automation.lastDurationMs,
    lastError: automation.lastError ? withheldText(automation.lastError) : null,
  }));
}

async function readSchema(tenantDbName: string | null): Promise<NonNullable<DiagnosticsReport['background']>['schema']> {
  const provider = getConfig().database.provider;
  const db = await getDatabase() as unknown as {
    describeSchemaMigrations?: (tenantDbName?: string) => Promise<Array<{ scope: string; versions: number[]; lastAppliedAt: string | null }>>;
  };
  if (typeof db.describeSchemaMigrations !== 'function') {
    return {
      provider,
      migrations: null,
      note: provider === 'mongodb'
        ? 'MongoDB keeps no schema versions: its indexes are applied at start-up.'
        : 'Schema migrations run at start-up; a failed one stops the start.',
    };
  }
  const rows = await db.describeSchemaMigrations(tenantDbName ?? undefined);
  return {
    provider,
    migrations: rows.map((row) => ({
      scope: row.scope,
      versions: row.versions,
      latest: row.versions.length > 0 ? Math.max(...row.versions) : null,
      lastAppliedAt: iso(row.lastAppliedAt),
    })),
    note: null,
  };
}

/** The `failure` rows of the tenant's audit trail (failed requests), without the person, address or user agent. */
async function readRecentErrors(
  tenantDbName: string,
  limit: number,
  now: Date,
): Promise<NonNullable<DiagnosticsReport['recentErrors']>> {
  return runWithTenantScope(tenantDbName, async (db) => {
    const from = new Date(now.getTime() - 86_400_000);
    const [rows, failed, denied] = await Promise.all([
      db.listAuditLogs({ outcome: 'failure', limit }),
      db.countAuditLogs({ outcome: 'failure', from }).catch(() => null),
      db.countAuditLogs({ outcome: 'denied', from }).catch(() => null),
    ]);
    return {
      requests: rows.map((row) => {
        const code = row.metadata && typeof row.metadata === 'object' ? (row.metadata as Record<string, unknown>).code : undefined;
        return {
          at: iso(row.createdAt),
          method: row.method ? scrubText(row.method, 10) : null,
          // The audit trail stores the path without its query string; scrubbed anyway (an id is kept, a token is not).
          path: row.path ? scrubText(row.path.split('?')[0], 200) : null,
          status: typeof row.statusCode === 'number' ? row.statusCode : null,
          service: row.service ? scrubText(String(row.service), 60) : null,
          code: safeCode(code),
          requestId: row.requestId ? scrubText(row.requestId, 80) : null,
        };
      }),
      last24h: { failed: typeof failed === 'number' ? failed : null, denied: typeof denied === 'number' ? denied : null },
    };
  });
}

/** Where the database is, without credentials (the start-up log line's rules; a SQLite path keeps its tail only). */
function databaseTarget(cfg: ReturnType<typeof getConfig>): string {
  switch (cfg.database.provider) {
    case 'mongodb':
      return scrubText(mongoTargetForLog(cfg.database.uri), 300);
    case 'postgres':
      return scrubText(postgresTargetForLog(cfg.database.postgres.url), 300);
    case 'sqlite':
      return `data directory ${pathTail(cfg.database.dataDir)}`;
    default:
      return String(cfg.database.provider);
  }
}

function processSummary(applicationReady: boolean | null): NonNullable<DiagnosticsReport['summary']['process']> {
  const memory = process.memoryUsage();
  const uptimeSeconds = Math.floor(process.uptime());
  return {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    hostname: scrubText(os.hostname(), 120),
    pid: process.pid,
    uptimeSeconds,
    startedAt: new Date(Date.now() - uptimeSeconds * 1000).toISOString(),
    memory: { rssBytes: memory.rss, heapUsedBytes: memory.heapUsed, heapTotalBytes: memory.heapTotal },
    cpus: os.cpus().length,
    loadAverage: os.loadavg().map((value) => Math.round(value * 100) / 100),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'unknown',
    applicationReady,
  };
}

/** Builds the report. Each section is read on its own: one that fails is named in `problems`, the rest still come. */
export async function buildDiagnosticsReport(options: DiagnosticsReportOptions): Promise<DiagnosticsReport> {
  const cfg = getConfig();
  const now = options.now ?? new Date();
  const problems: DiagnosticsReport['problems'] = [];
  const limit = Math.max(1, Math.min(options.recentErrorLimit ?? DEFAULT_RECENT_ERRORS, 100));
  const tenantId = options.tenantId ?? null;

  const modules = tenantId ? await section(problems, 'modules', () => buildModuleMatrix(tenantId)) : null;

  let tenantDbName: string | null = null;
  if (tenantId) {
    tenantDbName = await section(problems, 'tenant', async () => {
      const tenant = await (await getDatabase()).findTenantById(tenantId);
      return tenant?.dbName ?? null;
    });
  }

  const report: DiagnosticsReport = {
    schema: DIAGNOSTICS_REPORT_SCHEMA,
    generatedAt: now.toISOString(),
    origin: options.origin,
    scope: options.includeSystem ? 'installation' : 'tenant',
    summary: {
      deployment: { mode: cfg.deployment.mode },
      license: modules?.license ?? null,
      tenant: modules?.tenant ?? null,
    },
    modules,
    recentErrors: null,
    problems,
  };

  // A tenant of a hosted deployment sees its own module matrix and license only: nothing about the installation.
  if (!options.includeSystem) return report;

  report.summary.product = {
    version: cfg.build?.version || null,
    buildId: readBuildId(),
    edition: await readEdition(),
    nodeEnv: cfg.nodeEnv,
  };
  const [recentErrors, health, cluster, storage, tenants, queue, automations, schema] = await Promise.all([
    tenantDbName ? section(problems, 'recentErrors', () => readRecentErrors(tenantDbName!, limit, now)) : Promise.resolve(null),
    section(problems, 'health', async () => {
      // The health checks are registered by the server as it starts: the CLI process has none, so it shows the
      // running server's report instead (an empty "ok" of its own would read as healthy).
      const views: HealthView[] = options.origin === 'console' ? [healthView(await checkHealth(), 'process')] : [];
      if (options.serverHealth?.report) views.push(healthView(options.serverHealth.report, 'server'));
      if (options.serverHealth?.error) problems.push({ section: 'serverHealth', message: scrubText(options.serverHealth.error) });
      return views;
    }),
    section(problems, 'cluster', readCluster),
    section(problems, 'storage', () => readStorage(cfg.storage.dataDir)),
    section(problems, 'tenants', async () => {
      return (await (await getDatabase()).listTenants()).length;
    }),
    // The queue and the background jobs live in the server process: the CLI has none of its own to show.
    options.origin === 'console' ? section(problems, 'queue', readQueue) : Promise.resolve(null),
    options.origin === 'console' ? section(problems, 'automations', readAutomations) : Promise.resolve(null),
    section(problems, 'schema', () => readSchema(tenantDbName)),
  ]);

  report.recentErrors = recentErrors;
  report.summary.process = processSummary(options.applicationReady ?? null);
  report.summary.database = {
    provider: cfg.database.provider,
    target: databaseTarget(cfg),
    singleDatabase: cfg.database.singleDatabase,
    tenants,
  };
  if (storage) report.summary.storage = storage;
  if (cluster) report.summary.cluster = cluster;
  if (health) report.health = health;
  report.configuration = buildConfigView(cfg);
  report.background = {
    queue,
    automations,
    schema: schema ?? { provider: cfg.database.provider, migrations: null, note: null },
  };
  return report;
}

export { bundleFileName, serializeBundle } from './bundle';
