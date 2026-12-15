/**
 * Background analysis scheduler.
 *
 * Every ANALYSIS_CHECK_INTERVAL_MS it iterates tenants and fires any analysis
 * definition whose cron schedule is due (e.g. nightly IVR analysis). A
 * distributed lock (Redis cache provider in multi-instance deployments) keeps
 * a single instance firing each tick. Mirrors the alert scheduler.
 */

import { isServiceEnabled } from '@/lib/services/availability/serviceAvailability';
import { getDatabase } from '@/lib/database';
import { getCache } from '@/lib/core/cache';
import { createLogger } from '@/lib/core/logger';
import { isTenantSuspended } from '@/enterprise/tenant-access';
import { runScheduledAnalyses } from './service';

const logger = createLogger('analysis-scheduler');

const ANALYSIS_CHECK_INTERVAL_MS = 60_000;
const SCHEDULER_LOCK_KEY = 'scheduler:analysis-runs';
const SCHEDULER_LOCK_TTL_SECONDS = 5 * 60;

let schedulerTimer: ReturnType<typeof setInterval> | null = null;
let running = false;

async function runOnce(): Promise<void> {
  if (running) return;
  running = true;
  let lockToken: string | undefined;
  try {
    const cache = await getCache();
    lockToken = await cache.acquireLock(SCHEDULER_LOCK_KEY, SCHEDULER_LOCK_TTL_SECONDS);
    if (!lockToken) return; // another instance owns this tick

    const mainDb = await getDatabase();
    const tenants = await mainDb.listTenants();
    for (const tenant of tenants) {
      if (!tenant.dbName) continue;
      // A suspended tenant (hosted): nothing is claimed or advanced; its schedules resume after reactivation.
      if (isTenantSuspended(String(tenant._id))) continue;
      // Switched off for this tenant: skip the tick without claiming or advancing
      // anything, so the work runs on a later tick once the service is back on.
      if (!(await isServiceEnabled({ tenantDbName: tenant.dbName, tenantId: String(tenant._id) }, 'analysis'))) continue;
      try {
        // runScheduledAnalyses binds the tenant for the whole per-tenant run itself.
        const { fired, errors } = await runScheduledAnalyses(tenant.dbName, String(tenant._id));
        if (fired.length > 0) {
          logger.info(`Tenant ${tenant.slug}: fired ${fired.length} scheduled analysis run(s)`, { definitions: fired });
        }
        if (errors.length > 0) {
          logger.warn(`Tenant ${tenant.slug}: ${errors.length} scheduled analysis error(s)`, { errors });
        }
      } catch (err) {
        logger.error(`Error running scheduled analyses for tenant ${tenant.slug}`, {
          error: err instanceof Error ? err.message : err,
        });
      }
    }
  } catch (err) {
    logger.error('Fatal error during run', { error: err instanceof Error ? err.message : err });
  } finally {
    if (lockToken) {
      try {
        const cache = await getCache();
        await cache.releaseLock(SCHEDULER_LOCK_KEY, lockToken);
      } catch (err) {
        logger.warn('Failed to release scheduler lock', { error: err instanceof Error ? err.message : err });
      }
    }
    running = false;
  }
}

/** Start the background scheduler. Safe to call multiple times. */
export function startAnalysisScheduler(): void {
  if (schedulerTimer !== null) return;
  logger.info(`Started (check interval: ${ANALYSIS_CHECK_INTERVAL_MS / 1000}s)`);
  setTimeout(() => void runOnce(), 7_000);
  schedulerTimer = setInterval(() => void runOnce(), ANALYSIS_CHECK_INTERVAL_MS);
  if (schedulerTimer.unref) schedulerTimer.unref();
}

export function stopAnalysisScheduler(): void {
  if (schedulerTimer !== null) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
    logger.info('Stopped');
  }
}
