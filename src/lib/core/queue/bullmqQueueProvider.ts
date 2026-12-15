/**
 * BullMQ-backed queue provider.
 *
 * Each `(queueName, targetNode)` maps to a distinct BullMQ Queue named
 * `${prefix}${queueName}:${targetNode}`. The shared "auto" channel is
 * `${prefix}${queueName}` (no node suffix). Consumers register on
 * `${queueName}:${thisNode}` and on the shared channel — both at once
 * so the node accepts both targeted and load-balanced jobs.
 */

import { Queue, QueueEvents, UnrecoverableError, Worker, type ConnectionOptions, type Job } from 'bullmq';
import { Redis } from 'ioredis';
import { createLogger } from '../logger';
import { getThisNodeName } from '../cluster/nodeRegistry';
import type {
  InvokeOptions,
  JobContext,
  JobHandler,
  JobOptions,
  JobWorker,
  QueueDiagnostics,
  QueueProvider,
  QueuePayload,
} from './queueProvider.interface';
import { isNonRetryableJobError } from './queueProvider.interface';

const log = createLogger('queue.bullmq');

const AUTO_NODE = 'auto';

/**
 * BullMQ rejects a custom job id containing ':' (its Redis keys are
 * colon-delimited), so a dedup key such as `ar:<runId>` would make `add` throw.
 * The provider contract treats `dedupKey` as an opaque string, hence it is
 * sanitized here for every caller.
 */
export function sanitizeBullmqJobId(dedupKey: string | undefined): string | undefined {
  return dedupKey === undefined ? undefined : dedupKey.replace(/:/g, '_');
}

/** How long the store keeps a finished job unless the job says otherwise (`JobOptions.retention`). */
const DEFAULT_COMPLETE_AGE_SECONDS = 3_600;
const DEFAULT_FAIL_AGE_SECONDS = 24 * 3_600;

/** A retention time in whole seconds, at least 1; anything else (unset, zero, negative, not a number) is the default. */
function retentionAge(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

interface BullMQConfig {
  redisUrl: string;
  prefix: string;
  defaultAttempts: number;
  defaultBackoffMs: number;
  /** Shutdown: how long the workers' jobs in progress get to finish (default DEFAULT_DRAIN_TIMEOUT_MS). */
  drainTimeoutMs?: number;
}

/**
 * Shutdown runs its handlers one after another within SHUTDOWN_TIMEOUT_MS
 * (15 s); the queue comes after the agent-run drain and before the database
 * and usage flush, so it gets a few seconds, not the rest.
 */
const DEFAULT_DRAIN_TIMEOUT_MS = 3_000;

export class BullMQQueueProvider implements QueueProvider {
  readonly name = 'bullmq' as const;

  private readonly cfg: BullMQConfig;
  private connection: Redis | null = null;
  private subscriberConnection: Redis | null = null;
  private readonly queues = new Map<string, Queue>(); // key = bullmq queue name
  private readonly events = new Map<string, QueueEvents>();
  private readonly workers = new Map<string, Worker>(); // key = bullmq queue name
  private readonly localConsumerLogicalNames = new Set<string>(); // logical queue names with a local consumer
  private destroyed = false;

  constructor(cfg: BullMQConfig) {
    this.cfg = cfg;
  }

  async init(): Promise<void> {
    this.connection = this.createConnection('queue');
    this.subscriberConnection = this.createConnection('queue-sub');
    // No-op until first publish/consume — keeps boot cheap on idle nodes.
  }

  async pauseConsumers(): Promise<void> {
    // `true`: stop fetching without waiting for the jobs in progress.
    await Promise.allSettled([...this.workers.values()].map((worker) => worker.pause(true)));
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
    const workers = [...this.workers.values()];
    await this.pauseConsumers();
    // All workers close at once, each after its jobs in progress. A job that
    // outlasts the wait is left: once its lock expires another node runs it
    // again, as after a crash. Waiting for it here would leave the rest of the
    // shutdown (database, usage flush) no time.
    const drainTimeoutMs = this.cfg.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
    const closing = Promise.allSettled(workers.map((worker) => worker.close()));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const closed = await Promise.race([
      closing.then(() => true),
      new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), drainTimeoutMs); }),
    ]);
    clearTimeout(timer);
    if (!closed) {
      log.warn('Queue workers still had jobs in progress at shutdown; their jobs run again elsewhere', {
        waitedMs: drainTimeoutMs,
      });
    }
    this.workers.clear();
    await Promise.allSettled([...this.events.values()].map((events) => events.close()
      .catch((err) => log.warn('QueueEvents close failed', { err: String(err) }))));
    this.events.clear();
    await Promise.allSettled([...this.queues.values()].map((queue) => queue.close()
      .catch((err) => log.warn('Queue close failed', { err: String(err) }))));
    this.queues.clear();
    if (this.connection) {
      this.connection.disconnect();
      this.connection = null;
    }
    if (this.subscriberConnection) {
      this.subscriberConnection.disconnect();
      this.subscriberConnection = null;
    }
  }

  async publish<T extends QueuePayload>(
    queueName: string,
    jobName: string,
    payload: T,
    opts: JobOptions = {},
  ): Promise<string> {
    const bullmqQueueName = this.resolveBullMQQueueName(queueName, opts.targetNode);
    const queue = this.getOrCreateQueue(bullmqQueueName);
    const job = await queue.add(jobName, payload, this.buildAddOptions(opts));
    return String(job.id ?? '');
  }

  async invoke<T extends QueuePayload, R = unknown>(
    queueName: string,
    jobName: string,
    payload: T,
    opts: InvokeOptions = {},
  ): Promise<R> {
    const bullmqQueueName = this.resolveBullMQQueueName(queueName, opts.targetNode);
    const queue = this.getOrCreateQueue(bullmqQueueName);
    const events = this.getOrCreateQueueEvents(bullmqQueueName);
    const job = await queue.add(jobName, payload, this.buildAddOptions(opts));
    const timeoutMs = opts.timeoutMs ?? 60_000;
    return (await job.waitUntilFinished(events, timeoutMs)) as R;
  }

  consume<T extends QueuePayload, R = unknown>(
    queueName: string,
    handler: JobHandler<T, R>,
    opts: { concurrency?: number } = {},
  ): JobWorker {
    const nodeName = getThisNodeName();
    const targetedQueueName = this.bullmqName(queueName, nodeName);
    const autoQueueName = this.bullmqName(queueName, AUTO_NODE);

    // One Worker per (queueName, channel) pair, since each Worker is bound
    // to a single BullMQ queue name.
    const erasedHandler = handler as JobHandler;
    this.registerWorker(queueName, targetedQueueName, erasedHandler, opts.concurrency ?? 1);
    this.registerWorker(queueName, autoQueueName, erasedHandler, opts.concurrency ?? 1);
    this.localConsumerLogicalNames.add(queueName);

    const workers = this.workers;
    const localConsumerLogicalNames = this.localConsumerLogicalNames;
    return {
      queueName,
      pause: async () => {
        const a = workers.get(targetedQueueName);
        const b = workers.get(autoQueueName);
        await Promise.all([a?.pause(true), b?.pause(true)]);
      },
      resume: async () => {
        const a = workers.get(targetedQueueName);
        const b = workers.get(autoQueueName);
        await Promise.all([a?.resume(), b?.resume()]);
      },
      close: async () => {
        const a = workers.get(targetedQueueName);
        const b = workers.get(autoQueueName);
        await Promise.all([a?.close(), b?.close()]);
        workers.delete(targetedQueueName);
        workers.delete(autoQueueName);
        localConsumerLogicalNames.delete(queueName);
      },
    };
  }

  hasLocalConsumer(queueName: string): boolean {
    return this.localConsumerLogicalNames.has(queueName);
  }

  async schedule<T extends QueuePayload>(
    schedulerId: string,
    queueName: string,
    jobName: string,
    payload: T,
    opts: { everyMs: number },
  ): Promise<void> {
    const queue = this.getOrCreateQueue(this.resolveBullMQQueueName(queueName));
    // The scheduler lives in Redis: every node upserting the same id keeps one schedule, not one per node.
    await queue.upsertJobScheduler(
      sanitizeBullmqJobId(schedulerId)!,
      { every: Math.max(1_000, Math.floor(opts.everyMs)) },
      {
        name: jobName,
        data: payload,
        opts: { attempts: 1, removeOnComplete: { age: 3_600 }, removeOnFail: { age: 24 * 3_600 } },
      },
    );
  }

  async describe(options: { failedSample?: number } = {}): Promise<QueueDiagnostics> {
    const sample = Math.max(0, Math.min(options.failedSample ?? 5, 20));
    const names = [...new Set([...this.queues.keys(), ...this.workers.keys()])].sort();
    const queues = await Promise.all(names.map(async (name) => {
      const localConsumer = this.workers.has(name);
      try {
        const queue = this.getOrCreateQueue(name);
        const counts = await queue.getJobCounts('waiting', 'active', 'delayed', 'failed', 'completed', 'paused');
        const failed = sample > 0 ? await queue.getFailed(0, sample - 1) : [];
        return {
          name,
          localConsumer,
          counts,
          recentFailures: failed.filter(Boolean).map((job) => ({
            jobName: job.name,
            failedAt: job.finishedOn ? new Date(job.finishedOn).toISOString() : null,
            attemptsMade: job.attemptsMade,
            reason: String(job.failedReason ?? '').slice(0, 500),
          })),
        };
      } catch (error) {
        return { name, localConsumer, counts: {}, error: error instanceof Error ? error.message : String(error) };
      }
    }));
    return { provider: 'bullmq', queues };
  }

  // ── Internals ─────────────────────────────────────────────────────

  private createConnection(role: string): Redis {
    return new Redis(this.cfg.redisUrl, {
      maxRetriesPerRequest: null,
      enableReadyCheck: false,
      connectionName: `console:${getThisNodeName()}:${role}`,
    });
  }

  private connectionOptions(): ConnectionOptions {
    if (!this.connection) {
      throw new Error('BullMQ provider not initialized');
    }
    return this.connection;
  }

  /**
   * BullMQ forbids ':' in queue NAMES — that character is reserved for the
   * Redis key namespace and is applied via the `prefix` option (see
   * `bullPrefix()`), not the name. So the queue name must stay colon-free:
   * the configured key prefix goes to `prefix`, and the per-node channel
   * suffix uses '__' instead of ':'.
   */
  private bullmqName(logicalQueueName: string, nodeName: string): string {
    if (!nodeName || nodeName === AUTO_NODE) {
      return logicalQueueName;
    }
    return `${logicalQueueName}__${nodeName}`;
  }

  /**
   * The Redis key-namespace prefix passed to BullMQ. A trailing ':' is stripped
   * because BullMQ inserts its own ':' between prefix and name. Returns
   * undefined when no prefix is configured so BullMQ keeps its default.
   */
  private bullPrefix(): string | undefined {
    const p = (this.cfg.prefix ?? '').replace(/:+$/, '');
    return p.length > 0 ? p : undefined;
  }

  private resolveBullMQQueueName(logicalQueueName: string, targetNode?: string): string {
    const node = targetNode && targetNode !== AUTO_NODE ? targetNode : AUTO_NODE;
    return this.bullmqName(logicalQueueName, node);
  }

  private buildAddOptions(opts: JobOptions) {
    return {
      attempts: opts.attempts ?? this.cfg.defaultAttempts,
      backoff: {
        type: 'exponential' as const,
        delay: opts.backoffMs ?? this.cfg.defaultBackoffMs,
      },
      delay: opts.delayMs,
      removeOnComplete: { age: retentionAge(opts.retention?.completeAgeSeconds, DEFAULT_COMPLETE_AGE_SECONDS) },
      removeOnFail: { age: retentionAge(opts.retention?.failAgeSeconds, DEFAULT_FAIL_AGE_SECONDS) },
      jobId: sanitizeBullmqJobId(opts.dedupKey),
    };
  }

  private getOrCreateQueue(bullmqQueueName: string): Queue {
    const existing = this.queues.get(bullmqQueueName);
    if (existing) return existing;
    const queue = new Queue(bullmqQueueName, { connection: this.connectionOptions(), prefix: this.bullPrefix() });
    this.queues.set(bullmqQueueName, queue);
    return queue;
  }

  private getOrCreateQueueEvents(bullmqQueueName: string): QueueEvents {
    const existing = this.events.get(bullmqQueueName);
    if (existing) return existing;
    if (!this.subscriberConnection) {
      throw new Error('BullMQ subscriber connection not initialized');
    }
    const events = new QueueEvents(bullmqQueueName, { connection: this.subscriberConnection, prefix: this.bullPrefix() });
    this.events.set(bullmqQueueName, events);
    return events;
  }

  private registerWorker(
    logicalQueueName: string,
    bullmqQueueName: string,
    handler: JobHandler,
    concurrency: number,
  ): void {
    if (this.workers.has(bullmqQueueName)) return;
    const worker = new Worker(
      bullmqQueueName,
      async (job: Job) => {
        const ctx: JobContext = {
          id: String(job.id ?? ''),
          name: job.name,
          data: job.data as QueuePayload,
          attemptsMade: job.attemptsMade,
          ...(typeof job.opts?.attempts === 'number' ? { attempts: job.opts.attempts } : {}),
        };
        try {
          return await handler(ctx);
        } catch (error) {
          // BullMQ retries any other error until `attempts` is spent.
          if (isNonRetryableJobError(error)) {
            throw new UnrecoverableError(error instanceof Error ? error.message : String(error));
          }
          throw error;
        }
      },
      {
        concurrency,
        connection: this.connectionOptions(),
        prefix: this.bullPrefix(),
      },
    );

    worker.on('failed', (job, err) => {
      log.warn('BullMQ job failed', {
        queue: bullmqQueueName,
        logicalQueueName,
        jobId: job?.id,
        attemptsMade: job?.attemptsMade,
        error: err?.message,
      });
    });

    worker.on('error', (err) => {
      if (this.destroyed) return;
      log.error('BullMQ worker error', {
        queue: bullmqQueueName,
        error: err?.message,
      });
    });

    this.workers.set(bullmqQueueName, worker);
    log.info('BullMQ worker registered', {
      logicalQueueName,
      bullmqQueueName,
      concurrency,
    });
  }
}
