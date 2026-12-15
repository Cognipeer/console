/**
 * Background work of a suspended tenant pauses (hosted deployments; see `@/enterprise/tenant-access`).
 *
 * Every consumer goes through this gate. A job whose payload names a suspended tenant (`tenantId` or `tenantDbName`, at
 * the top or one level down: `{ ctx: { tenantId } }` of browser, OCR and crawler jobs, `{ server: { tenantId } }` of
 * legacy MCP jobs) is not run: it is put back on its queue with a delay, as a new job with the same name, payload and
 * attempts. It is never failed and never dead-lettered, so a reactivated tenant's work resumes where it stopped.
 *
 * A payload may still not say which tenant the handler works for. So the handler runs as a gated job
 * (jobTenantScope.ts): binding a suspended tenant's database there is refused, and the job is then held back the same
 * way, even if the handler swallowed the refusal.
 *
 * Two exceptions:
 * - platform obligations run whatever the tenant's state (retention: purges, offboarding);
 * - cluster RPC queues (`cluster.*`) answer a caller that waits for the result: the call is refused at once
 *   (non-retryable), it is not put back.
 *
 * With no suspension check registered (community edition, self-hosted) nothing is ever held back.
 */
import { isTenantDbSuspended, isTenantSuspended, TenantSuspendedError } from '@/enterprise/tenant-access';
import { openGatedJob } from './jobTenantScope';
import type { JobContext, JobHandler, JobWorker, QueuePayload, QueueProvider } from './queueProvider.interface';

/** How long a suspended tenant's job waits before it is looked at again. */
export const SUSPENDED_JOB_DELAY_MS = 5 * 60_000;

/** Queues that keep running for a suspended tenant: platform obligations. */
export const SUSPENSION_EXEMPT_QUEUES: ReadonlySet<string> = new Set(['retention']);

/** Cluster RPC queues (serviceRouter `queueNameFor`): a caller waits for the answer. */
const RPC_QUEUE_PREFIX = 'cluster.';

const text = (value: unknown): string | undefined => (typeof value === 'string' && value.length > 0 ? value : undefined);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function namesSuspendedTenant(record: Record<string, unknown>): boolean {
  return isTenantSuspended(text(record.tenantId)) || isTenantDbSuspended(text(record.tenantDbName));
}

/** True when the job's payload names a suspended tenant, at its top or in one of its object members. */
export function jobOfSuspendedTenant(data: unknown): boolean {
  if (!isRecord(data)) return false;
  if (namesSuspendedTenant(data)) return true;
  for (const value of Object.values(data)) if (isRecord(value) && namesSuspendedTenant(value)) return true;
  return false;
}

/** A refusal the queue does not retry. */
class SuspendedJobRefusal extends TenantSuspendedError {
  readonly retryable = false;
}

/** Wraps the provider's `consume` so every handler runs behind the gate. Returns the same provider. */
export function gateSuspendedTenants(provider: QueueProvider): QueueProvider {
  const consume = provider.consume.bind(provider);
  provider.consume = function gatedConsume<T extends QueuePayload, R = unknown>(
    queueName: string,
    handler: JobHandler<T, R>,
    opts?: { concurrency?: number },
  ): JobWorker {
    if (SUSPENSION_EXEMPT_QUEUES.has(queueName)) return consume<T, R>(queueName, handler, opts);
    /** A suspended tenant's job: an RPC is refused at once, anything else waits on its queue. */
    const holdBack = async (ctx: JobContext<T>): Promise<R> => {
      if (queueName.startsWith(RPC_QUEUE_PREFIX)) throw new SuspendedJobRefusal();
      await provider.publish(queueName, ctx.name, ctx.data, {
        delayMs: SUSPENDED_JOB_DELAY_MS,
        ...(ctx.attempts !== undefined ? { attempts: ctx.attempts } : {}),
      });
      return undefined as R;
    };
    const gated: JobHandler<T, R> = async (ctx: JobContext<T>) => {
      if (jobOfSuspendedTenant(ctx.data)) return holdBack(ctx);
      const job = openGatedJob();
      let outcome: { ok: true; value: R } | { ok: false; error: unknown };
      try {
        outcome = { ok: true, value: await job.run(() => handler(ctx)) };
      } catch (error) {
        outcome = { ok: false, error };
      } finally {
        job.close();
      }
      // The handler bound a suspended tenant's database its payload did not name: held back all the same.
      if (job.refused) return holdBack(ctx);
      if (!outcome.ok) throw outcome.error;
      return outcome.value;
    };
    return consume<T, R>(queueName, gated, opts);
  };
  return provider;
}
