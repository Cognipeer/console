/**
 * Session event observers: a small in-process hook for code that wants to react
 * to what a session log stores, without the writer knowing about it.
 *
 * The session event writer calls `notifySessionEventObservers` once per stored
 * batch (after the rows and the bus frames exist, next to the webhook
 * publisher), so every path that writes the log, a turn, a resume, a timeout
 * sweep, reaches the same observers.
 *
 * Observers run inline after the batch is stored. They must be cheap: filter
 * the rows and enqueue work. They must not do network I/O inline.
 *
 * An observer that throws (or rejects) is logged and skipped; the others still
 * run and the turn is never affected.
 *
 * Every observer call is bounded to OBSERVER_TIMEOUT_MS (2000 ms). An observer
 * that has not settled by then is abandoned: a warning with its name and the
 * conversation id is logged and the next observer runs, so one that never
 * settles cannot stall a batch, later batches or `writer.close()`. The timer
 * is unref'd so it never keeps the process alive.
 *
 * Observers get shallow, frozen copies of the rows with only the declared
 * fields, never the stored objects. `data` is passed as is (not copied), so an
 * observer must treat it as read-only.
 *
 * The registry lives on `globalThis` under `Symbol.for('cognipeer.sessionEventObservers')`,
 * so registrations made from another bundle or module instance reach the same writer.
 */

import { createLogger } from '@/lib/core/logger';

const logger = createLogger('agents:session-event-observers');

export interface SessionEventObserverRow {
  seq: number;
  type: string;
  data: Record<string, unknown>;
  runId?: string;
  createdAt: Date;
}

export interface SessionEventObserverScope {
  tenantDbName: string;
  tenantId: string;
  projectId: string;
  agentKey: string;
  conversationId: string;
  runId?: string;
}

export type SessionEventObserver = (
  rows: readonly SessionEventObserverRow[],
  scope: SessionEventObserverScope,
) => void | Promise<void>;

/** The most time one observer gets per batch before it is abandoned. */
export const OBSERVER_TIMEOUT_MS = 2000;

const REGISTRY_KEY = Symbol.for('cognipeer.sessionEventObservers');

// Map keeps insertion order. Shared through globalThis so every module instance sees one registry.
function sharedRegistry(): Map<string, SessionEventObserver> {
  const holder = globalThis as unknown as Record<symbol, Map<string, SessionEventObserver> | undefined>;
  let registry = holder[REGISTRY_KEY];
  if (!registry) {
    registry = new Map<string, SessionEventObserver>();
    holder[REGISTRY_KEY] = registry;
  }
  return registry;
}

/**
 * Registers an observer by name. Registering the same name again replaces the
 * earlier one, so a double import never duplicates it. Returns an unregister
 * function (a no-op once the name belongs to a newer observer).
 */
export function registerSessionEventObserver(name: string, observer: SessionEventObserver): () => void {
  const observers = sharedRegistry();
  observers.set(name, observer);
  return () => {
    const current = sharedRegistry();
    if (current.get(name) === observer) current.delete(name);
  };
}

const TIMED_OUT = Symbol('timed-out');

async function callBounded(
  observer: SessionEventObserver,
  rows: readonly SessionEventObserverRow[],
  scope: SessionEventObserverScope,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), OBSERVER_TIMEOUT_MS);
    timer.unref?.();
  });
  try {
    const result = await Promise.race([Promise.resolve().then(() => observer(rows, scope)), timeout]);
    return result === TIMED_OUT;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Calls each observer in registration order, each bounded to OBSERVER_TIMEOUT_MS. Errors and
 * timeouts are caught and logged per observer. Never throws, never fails the turn.
 */
export async function notifySessionEventObservers(
  rows: readonly SessionEventObserverRow[],
  scope: SessionEventObserverScope,
): Promise<void> {
  const observers = sharedRegistry();
  if (observers.size === 0 || rows.length === 0) return;
  const copies: readonly SessionEventObserverRow[] = Object.freeze(
    rows.map((row) => Object.freeze({
      seq: row.seq,
      type: row.type,
      data: row.data,
      runId: row.runId,
      createdAt: row.createdAt,
    })),
  );
  for (const [name, observer] of [...observers]) {
    try {
      if (await callBounded(observer, copies, scope)) {
        safeWarn('Session event observer timed out', { observer: name, conversationId: scope.conversationId });
      }
    } catch (error) {
      safeWarn('Session event observer failed', { observer: name, conversationId: scope.conversationId, error: String(error) });
    }
  }
}

function safeWarn(message: string, meta: Record<string, unknown>): void {
  try {
    logger.warn(message, meta);
  } catch {
    // logging must not throw either
  }
}
