/**
 * Health Check Registry
 *
 * Services register health contributors. The health endpoint
 * aggregates all contributors into a single response.
 *
 * Usage:
 *   import { registerHealthCheck, checkHealth } from '@/lib/core/health';
 *
 *   registerHealthCheck('mongodb', async () => {
 *     await db.command({ ping: 1 });
 *     return { status: 'ok' };
 *   });
 *
 *   const report = await checkHealth();
 *   // { status: 'ok', checks: { mongodb: { status: 'ok' } }, uptime: 12345 }
 */

import { createLogger } from './logger';

const log = createLogger('health');

/* ------------------------------------------------------------------ */
/*  Types                                                             */
/* ------------------------------------------------------------------ */

export type HealthStatus = 'ok' | 'degraded' | 'down';

export interface HealthCheckResult {
  status: HealthStatus;
  message?: string;
  latencyMs?: number;
  details?: Record<string, unknown>;
}

export interface HealthReport {
  status: HealthStatus;
  uptime: number;
  timestamp: string;
  checks: Record<string, HealthCheckResult>;
}

export type HealthCheckFn = () => Promise<HealthCheckResult>;

/** What the anonymous readiness probe answers: statuses and timings only, no messages and no details. */
export interface PublicHealthReport {
  status: HealthStatus;
  uptime: number;
  timestamp: string;
  checks: Record<string, { status: HealthStatus; latencyMs?: number }>;
}

/* ------------------------------------------------------------------ */
/*  Registry                                                          */
/* ------------------------------------------------------------------ */

const healthChecks = new Map<string, HealthCheckFn>();
const startTime = Date.now();
// What was last logged per check (`status|message`), so a check that keeps failing is logged once, not on every probe.
const lastLoggedState = new Map<string, string>();

/**
 * Register a named health check contributor.
 */
export function registerHealthCheck(name: string, check: HealthCheckFn): void {
  healthChecks.set(name, check);
}

/**
 * The part of a report that is safe to answer without authentication: the overall status and, per check, its status
 * and latency. Messages and details (error text, node names, queue and runtime facts) stay with the authorized
 * diagnostics view and the server log.
 */
export function toPublicHealthReport(report: HealthReport): PublicHealthReport {
  const checks: PublicHealthReport['checks'] = {};
  for (const [name, check] of Object.entries(report.checks)) {
    checks[name] = typeof check.latencyMs === 'number'
      ? { status: check.status, latencyMs: check.latencyMs }
      : { status: check.status };
  }
  return { status: report.status, uptime: report.uptime, timestamp: report.timestamp, checks };
}

/** Log a check that is not ok when its state changes (the readiness answer no longer carries the reason). */
function logStateChange(name: string, result: HealthCheckResult): void {
  const state = `${result.status}|${result.message ?? ''}`;
  const previous = lastLoggedState.get(name);
  if (result.status === 'ok') {
    if (previous !== undefined) {
      lastLoggedState.delete(name);
      log.info(`Health check "${name}" recovered`);
    }
    return;
  }
  if (previous === state) return;
  lastLoggedState.set(name, state);
  log.warn(`Health check "${name}" is ${result.status}`, { message: result.message?.slice(0, 300) });
}

/**
 * Run all registered health checks and produce a report.
 */
export async function checkHealth(): Promise<HealthReport> {
  const checks: Record<string, HealthCheckResult> = {};
  let overallStatus: HealthStatus = 'ok';

  const entries = Array.from(healthChecks.entries());

  await Promise.all(
    entries.map(async ([name, checkFn]) => {
      const start = Date.now();
      try {
        const result = await checkFn();
        result.latencyMs = Date.now() - start;
        checks[name] = result;
        logStateChange(name, result);

        if (result.status === 'down') {
          overallStatus = 'down';
        } else if (result.status === 'degraded' && overallStatus !== 'down') {
          overallStatus = 'degraded';
        }
      } catch (error) {
        checks[name] = {
          status: 'down',
          message: error instanceof Error ? error.message : String(error),
          latencyMs: Date.now() - start,
        };
        overallStatus = 'down';
        log.error(`Health check "${name}" failed`, {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }),
  );

  return {
    status: overallStatus,
    uptime: Math.floor((Date.now() - startTime) / 1000),
    timestamp: new Date().toISOString(),
    checks,
  };
}

/**
 * Simple liveness check — always ok if the process is running.
 */
export function checkLiveness(): { status: 'ok'; uptime: number } {
  return {
    status: 'ok',
    uptime: Math.floor((Date.now() - startTime) / 1000),
  };
}
