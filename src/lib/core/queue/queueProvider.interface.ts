/**
 * Queue Provider Interface
 *
 * A minimal job-queue abstraction. Two drivers ship in-tree:
 *
 *   - `memory`  — in-process, no persistence. Default when Redis is
 *                 absent; ideal for small/dev deployments.
 *   - `bullmq`  — Redis-backed via BullMQ. Auto-selected when Redis
 *                 is configured; survives restarts, supports
 *                 cross-node routing.
 *
 * Selection is hidden behind `getQueue()`; consumers always program
 * to this interface.
 *
 * Routing semantics
 * -----------------
 * Each `(queueName, targetNode)` pair maps to a distinct underlying
 * channel. Producers specify `targetNode` to address a specific node.
 * Consumers always read from `${queueName}:${thisNode}` plus the
 * shared `${queueName}` "auto" channel.
 */

export type QueuePayload = Record<string, unknown>;

/**
 * A handler error that retrying cannot fix (a switched-off service, say) sets
 * `retryable = false`: the provider then fails the job at once instead of
 * running it again and again until its attempts are spent.
 */
export function isNonRetryableJobError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { retryable?: unknown }).retryable === false;
}

/**
 * How long a finished job stays in the queue store, in seconds. For a queue whose jobs carry call data (a routed MCP
 * call: ids, the tool name and ciphertext) a short time keeps that data from lingering. A driver without a store
 * (memory) keeps nothing and ignores it.
 */
export interface JobRetention {
  /** A completed job (default: 1 hour). */
  completeAgeSeconds?: number;
  /** A failed job, kept for diagnostics (default: 24 hours). */
  failAgeSeconds?: number;
}

export interface JobOptions {
  /** Target node name. Omit or pass 'auto' to load-balance across nodes. */
  targetNode?: string;
  /** Max attempts including the first run. */
  attempts?: number;
  /** Initial backoff between retries (ms); doubles each retry. */
  backoffMs?: number;
  /** Delay before the job becomes available. */
  delayMs?: number;
  /** Dedup key: jobs with the same key are deduplicated. */
  dedupKey?: string;
  /** How long the store keeps the job once it has finished. Omit for the driver's default. */
  retention?: JobRetention;
}

export interface InvokeOptions extends JobOptions {
  /** Max time to wait for the job result. Defaults to 60s. */
  timeoutMs?: number;
}

export interface JobContext<T = QueuePayload> {
  name: string;
  data: T;
  /** Attempts that FINISHED before this one (0 on the first run), as BullMQ counts them. */
  attemptsMade: number;
  /** The attempts the job was published with, when the driver knows them. */
  attempts?: number;
  /** Underlying job id assigned by the driver. */
  id: string;
}

export type JobHandler<T = QueuePayload, R = unknown> = (
  ctx: JobContext<T>,
) => Promise<R>;

export interface JobWorker {
  pause(): Promise<void>;
  resume(): Promise<void>;
  close(): Promise<void>;
  readonly queueName: string;
}

export interface QueueProvider {
  /** Driver name. */
  readonly name: 'memory' | 'bullmq';

  init(): Promise<void>;
  destroy(): Promise<void>;

  /**
   * Shutdown: every local consumer stops taking new jobs; jobs in progress go
   * on. A paused node's jobs are taken by the other nodes.
   */
  pauseConsumers(): Promise<void>;

  /** Fire-and-forget. Returns the job id. */
  publish<T extends QueuePayload>(
    queueName: string,
    jobName: string,
    payload: T,
    opts?: JobOptions,
  ): Promise<string>;

  /**
   * RPC-style enqueue. Resolves with the job's return value or rejects
   * if it errors / times out. Memory driver runs the handler directly
   * when one is registered locally; BullMQ uses waitUntilFinished().
   */
  invoke<T extends QueuePayload, R = unknown>(
    queueName: string,
    jobName: string,
    payload: T,
    opts?: InvokeOptions,
  ): Promise<R>;

  /**
   * Register this node as a consumer for `queueName`. Returns a worker
   * handle for lifecycle management. Calling multiple times for the
   * same queue + node is a no-op (single worker per queue per node).
   */
  consume<T extends QueuePayload, R = unknown>(
    queueName: string,
    handler: JobHandler<T, R>,
    opts?: { concurrency?: number },
  ): JobWorker;

  /** Whether the current process owns a local consumer for `queueName`. */
  hasLocalConsumer(queueName: string): boolean;

  /**
   * Publishes `jobName` to `queueName` every `everyMs`, once for the whole
   * cluster (a BullMQ job scheduler; a timer in the memory driver). Calling it
   * again with the same `schedulerId` replaces the schedule.
   */
  schedule<T extends QueuePayload>(
    schedulerId: string,
    queueName: string,
    jobName: string,
    payload: T,
    opts: { everyMs: number },
  ): Promise<void>;

  /**
   * Read-only counts for the diagnostics page: the queues this process publishes to or consumes, with their job
   * counts and the most recent failures. Never job payloads. Optional: a driver without it reports no queues.
   */
  describe?(options?: { failedSample?: number }): Promise<QueueDiagnostics>;
}

export interface QueueDiagnostics {
  provider: 'memory' | 'bullmq';
  queues: Array<{
    /** The driver's queue name (for BullMQ, with the node channel suffix). */
    name: string;
    /** This process consumes it. */
    localConsumer: boolean;
    counts: Partial<Record<'waiting' | 'active' | 'delayed' | 'failed' | 'completed' | 'paused', number>>;
    /** The newest failed jobs: name, when, attempts and the failure reason (scrubbed by the caller). */
    recentFailures?: Array<{ jobName: string; failedAt: string | null; attemptsMade: number; reason: string }>;
    error?: string;
  }>;
}
