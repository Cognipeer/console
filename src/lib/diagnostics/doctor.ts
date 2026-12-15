/**
 * The doctor CLI: the diagnostics report from a shell, for when the console does not open.
 *
 *   npm run doctor                         # a readable summary
 *   npm run doctor -- --json               # the full report (the same JSON the support bundle holds)
 *   npm run doctor -- --bundle             # writes the support bundle file into the current directory
 *   npm run doctor -- --bundle /tmp/x.json # … or to this path
 *   npm run doctor -- --tenant acme        # the module matrix and recent errors of this workspace
 *   docker exec <console> node scripts/doctor.mjs --bundle /tmp   # inside the image
 *
 * It calls `buildDiagnosticsReport`, the builder the Diagnostics page and its bundle use, so what it prints and
 * writes is masked by the same allowlist. The queue and the health checks live in the server process: the CLI reads
 * the running server's readiness report on this host (`/api/health/ready`, loopback) for them, and says so when the
 * server does not answer. Nothing else is called.
 *
 * The launcher (`scripts/doctor.mjs`) loads the environment the server reads and passes the server port; everything
 * else is here so it can be tested.
 */

import path from 'node:path';
import type { HealthReport } from '@/lib/core/health';
import { bundleFileName, serializeBundle } from './bundle';
import type { DiagnosticsReport } from './report';
import { safeError, scrubText } from './redact';

export interface DoctorOptions {
  json: boolean;
  /** null: no bundle. '': the bundle's own name in the current directory. A directory or a file path otherwise. */
  bundle: string | null;
  tenant: string | null;
  /** The running server's readiness URL; null to skip it. */
  serverUrl: string | null;
  help: boolean;
}

export const DOCTOR_USAGE = `Usage: npm run doctor -- [options]
       node scripts/doctor.mjs [options]

  --json              print the full report as JSON (the support bundle's content)
  --bundle [path]     write the support bundle (default: its own name in the current directory)
  --tenant <slug|id>  the workspace whose module matrix and recent errors to include
                      (default: the only workspace of a single-workspace installation)
  --server <url>      the running server's base URL (default: http://127.0.0.1:$PORT)
  --no-server         do not read the running server's health report
  -h, --help          this help

Secrets are masked; the report holds no conversations, documents or personal data.`;

export function parseDoctorArgs(argv: readonly string[], defaults: { port: number }): DoctorOptions {
  const options: DoctorOptions = {
    json: false,
    bundle: null,
    tenant: null,
    serverUrl: `http://127.0.0.1:${defaults.port}`,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    switch (arg) {
      case '--json':
        options.json = true;
        break;
      case '--bundle':
        if (next !== undefined && !next.startsWith('--')) {
          options.bundle = next;
          i += 1;
        } else {
          options.bundle = '';
        }
        break;
      case '--tenant':
        if (!next || next.startsWith('--')) throw new Error('--tenant expects a workspace slug or id');
        options.tenant = next;
        i += 1;
        break;
      case '--server':
        if (!next || next.startsWith('--')) throw new Error('--server expects a URL, e.g. http://127.0.0.1:3000');
        options.serverUrl = next;
        i += 1;
        break;
      case '--no-server':
        options.serverUrl = null;
        break;
      case '-h':
      case '--help':
        options.help = true;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }
  return options;
}

export interface DoctorIo {
  out(text: string): void;
  err(text: string): void;
  writeFile(filePath: string, data: string): Promise<void>;
  /** Whether a path is an existing directory (the bundle then goes inside it under its own name). */
  isDirectory(filePath: string): Promise<boolean>;
  /** GET a URL and read its JSON body (the server's readiness report). */
  getJson(url: string, timeoutMs: number): Promise<{ status: number; body: unknown }>;
}

export interface DoctorDeps {
  buildReport: typeof import('./report').buildDiagnosticsReport;
  /** The tenant the report is about: the one named, else the only one. */
  resolveTenant(ref: string | null): Promise<{ tenantId: string | null; note?: string }>;
  close(): Promise<void>;
}

/** The running server's readiness report; an error text when it does not answer or is still starting. */
export async function readServerHealth(
  io: Pick<DoctorIo, 'getJson'>,
  serverUrl: string,
): Promise<{ report: HealthReport | null; error?: string }> {
  let url: URL;
  try {
    url = new URL('/api/health/ready', serverUrl);
  } catch {
    return { report: null, error: `Not a URL: ${scrubText(serverUrl, 120)}` };
  }
  try {
    const { status, body } = await io.getJson(url.toString(), 5000);
    if (body && typeof body === 'object' && 'checks' in body) return { report: body as HealthReport };
    // The body of the answer is not shown (it is not ours); the status is.
    return { report: null, error: `The server at ${url.origin} answered HTTP ${Number.isInteger(status) ? status : '?'} without a health report.` };
  } catch (error) {
    return { report: null, error: `The server at ${url.origin} did not answer: ${safeError(error)}` };
  }
}

function bytes(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '-';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

/** The readable summary the CLI prints without --json: the same report, a few lines per section. */
export function formatDoctorText(report: DiagnosticsReport): string {
  const lines: string[] = [];
  const { summary } = report;
  lines.push(`Cognipeer diagnostics (${report.generatedAt})`);
  lines.push('');
  lines.push(`Product     ${summary.product?.version ?? '-'} · build ${summary.product?.buildId ?? '-'} · ${summary.product?.edition ?? '-'} · ${summary.deployment.mode}`);
  if (summary.license) {
    const license = summary.license;
    const expiry = license.expiresAt ? `${license.expiresAt} (${license.daysLeft} days)` : 'no expiry';
    lines.push(`License     ${license.licenseType} · ${license.status} · ${license.organization ?? '-'} · ${expiry}`);
    if (license.error) lines.push(`            error: ${license.error}`);
  } else {
    lines.push('License     - (no workspace selected: pass --tenant)');
  }
  if (summary.database) {
    lines.push(`Database    ${summary.database.provider} · ${summary.database.target} · ${summary.database.tenants ?? '-'} workspace(s)`);
  }
  if (summary.storage) {
    lines.push(`Storage     ${summary.storage.dataDir} · ${bytes(summary.storage.freeBytes)} free of ${bytes(summary.storage.totalBytes)}`);
  }
  if (summary.cluster) {
    lines.push(`Cluster     ${summary.cluster.nodes.length} node(s)`);
    for (const node of summary.cluster.nodes) {
      lines.push(`            ${node.name} · ${node.role} · ${node.status} · ${node.version ?? '-'} · last heartbeat ${node.lastHeartbeatAt ?? '-'}`);
    }
  }
  lines.push('');
  for (const view of report.health ?? []) {
    lines.push(`Health (${view.source === 'server' ? 'running server' : 'this process'}): ${view.status.toUpperCase()}`);
    for (const check of view.checks) {
      const latency = check.latencyMs === null ? '' : ` ${check.latencyMs}ms`;
      lines.push(`  ${check.status === 'ok' ? 'ok  ' : check.status === 'degraded' ? 'WARN' : 'DOWN'} ${check.name}${latency}${check.message ? ` · ${check.message}` : ''}`);
    }
    // The server's readiness answer carries statuses and timings only: say where the reason is.
    if (view.source === 'server' && view.status !== 'ok' && view.checks.every((check) => !check.message)) {
      lines.push('  (the readiness answer carries no messages: see the server log, or the Diagnostics page in the console)');
    }
  }
  if (report.modules) {
    const off = report.modules.rows.filter((row) => !row.enabled);
    lines.push('');
    lines.push(`Modules     ${report.modules.counts.enabled} on, ${report.modules.counts.disabled} off (workspace ${report.modules.tenant.slug ?? report.modules.tenant.id})`);
    for (const row of off) {
      lines.push(`  off ${row.service.padEnd(24)} ${row.reason}${row.via ? ` (via ${row.via})` : ''}`);
    }
  }
  const schema = report.background?.schema;
  if (schema) {
    lines.push('');
    lines.push(`Schema      ${schema.provider}${schema.note ? ` · ${schema.note}` : ''}`);
    for (const row of schema.migrations ?? []) {
      lines.push(`  ${row.scope}: latest ${row.latest ?? '-'} (${row.versions.length} applied, last ${row.lastAppliedAt ?? '-'})`);
    }
  }
  if (report.recentErrors) {
    lines.push('');
    lines.push(`Errors      last 24h: ${report.recentErrors.last24h.failed ?? '-'} failed, ${report.recentErrors.last24h.denied ?? '-'} refused`);
    for (const row of report.recentErrors.requests.slice(0, 10)) {
      lines.push(`  ${row.at ?? '-'} ${row.status ?? '-'} ${row.method ?? ''} ${row.path ?? ''} ${row.requestId ? `[${row.requestId}]` : ''}`.trimEnd());
    }
  }
  if (report.configuration) {
    const problems = report.configuration.problems;
    if (problems.length > 0) {
      lines.push('');
      lines.push('Settings start-up rejected:');
      for (const problem of problems) lines.push(`  ${problem.key}: ${problem.message}`);
    }
  }
  if (report.problems.length > 0) {
    lines.push('');
    lines.push('Sections that could not be read:');
    for (const problem of report.problems) lines.push(`  ${problem.section}: ${problem.message}`);
  }
  lines.push('');
  lines.push('Full report: --json   Support bundle: --bundle');
  return `${lines.join('\n')}\n`;
}

/** Runs the CLI; the exit code is 0 unless the report could not be built or written. */
export async function runDoctor(options: DoctorOptions, io: DoctorIo, deps: DoctorDeps): Promise<number> {
  if (options.help) {
    io.out(`${DOCTOR_USAGE}\n`);
    return 0;
  }
  try {
    const [tenant, serverHealth] = await Promise.all([
      deps.resolveTenant(options.tenant),
      options.serverUrl ? readServerHealth(io, options.serverUrl) : Promise.resolve(null),
    ]);
    if (tenant.note) io.err(`${tenant.note}\n`);
    const report = await deps.buildReport({
      origin: 'cli',
      tenantId: tenant.tenantId,
      includeSystem: true,
      applicationReady: serverHealth ? serverHealth.report !== null : null,
      serverHealth,
    });

    if (options.bundle !== null) {
      let target = options.bundle || bundleFileName(report);
      if (options.bundle && await io.isDirectory(options.bundle)) target = path.join(options.bundle, bundleFileName(report));
      await io.writeFile(target, serializeBundle(report));
      io.err(`Support bundle written to ${target}. Send this file to Cognipeer support.\n`);
    }
    if (options.json) {
      io.out(serializeBundle(report));
    } else if (options.bundle === null) {
      io.out(formatDoctorText(report));
    }
    return 0;
  } catch (error) {
    io.err(`doctor: ${(error as { userFacing?: boolean })?.userFacing ? scrubText(error) : safeError(error)}\n`);
    return 1;
  } finally {
    await deps.close().catch(() => undefined);
  }
}

/** The real dependencies: the report builder and the database the server uses. */
export async function defaultDoctorDeps(): Promise<DoctorDeps> {
  const { buildDiagnosticsReport } = await import('./report');
  const { getDatabase, disconnectDatabase } = await import('@/lib/database');
  return {
    buildReport: buildDiagnosticsReport,
    async resolveTenant(ref) {
      const db = await getDatabase();
      if (ref) {
        const tenant = await db.findTenantBySlug(ref) ?? await db.findTenantById(ref).catch(() => null);
        if (!tenant?._id) throw Object.assign(new Error(`No workspace with the slug or id "${scrubText(ref, 80)}"`), { userFacing: true });
        return { tenantId: String(tenant._id) };
      }
      const tenants = await db.listTenants();
      if (tenants.length === 1 && tenants[0]._id) return { tenantId: String(tenants[0]._id) };
      return {
        tenantId: null,
        note: tenants.length === 0
          ? 'No workspace exists yet: the report has no module matrix.'
          : `${tenants.length} workspaces: pass --tenant <slug> for one's module matrix and recent errors.`,
      };
    },
    close: () => disconnectDatabase(),
  };
}
