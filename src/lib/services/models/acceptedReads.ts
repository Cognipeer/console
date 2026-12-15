/**
 * Paid reads a provider has accepted (a managed OCR job) and that are not booked yet. Each one is booked exactly once:
 * when the read ends, or at shutdown, whichever comes first.
 *
 * The whole wait-and-book chain is critical background work (`criticalFireAndForget`), so a shutdown drain sees it.
 * Shutdown does not wait for a read that may poll for minutes: it gives the open reads a short grace to end, then books
 * what is still open with its fallback (the estimate), while the database is still open. A killed process (SIGKILL)
 * still loses them; the credit ledger's hold expiry is the backstop for that.
 */
import { criticalFireAndForget } from '@/lib/core/asyncTask';
import { registerShutdownHandler } from '@/lib/core/lifecycle';
import { createLogger } from '@/lib/core/logger';

const log = createLogger('accepted-reads');

/** How long shutdown waits for open reads to end before booking their fallback. */
export const ACCEPTED_READ_SHUTDOWN_GRACE_MS = 3000;

interface OpenRead {
  /** Books the fallback unless the read is booked already. */
  bookFallback: () => Promise<void>;
  /** Settles once the read's own booking is done. */
  booked: Promise<void>;
}

const open = new Set<OpenRead>();
let shutdownHookRegistered = false;
/** Set when the shutdown sweep begins: a read accepted from then on is booked with its fallback at once. */
let closing = false;

/**
 * Tracks one accepted read and books it once: `onEnd` with the read's outcome when it ends, or `fallback` when shutdown
 * comes first. Returns `work` unchanged, for the caller to wait on (or not).
 */
export function trackAcceptedRead<T>(
  label: string,
  work: Promise<T>,
  handlers: {
    onEnd: (outcome: PromiseSettledResult<T>) => Promise<void>;
    fallback: () => Promise<void>;
  },
): Promise<T> {
  let done = false;
  const bookOnce = async (book: () => Promise<void>) => {
    if (done) return;
    done = true;
    open.delete(entry);
    await book();
  };
  const ended: Promise<PromiseSettledResult<T>> = work.then(
    (value) => ({ status: 'fulfilled', value }),
    (reason: unknown) => ({ status: 'rejected', reason }),
  );
  // Starts as soon as the read ends, ahead of anything waiting on `booked`, so shutdown never books the fallback of a
  // read that has ended.
  const booking = ended.then((outcome) => bookOnce(() => handlers.onEnd(outcome)));
  const entry: OpenRead = {
    bookFallback: () => bookOnce(handlers.fallback),
    booked: booking.then(
      () => undefined,
      () => undefined,
    ),
  };
  open.add(entry);
  ensureShutdownHook();
  criticalFireAndForget(label, () => booking);
  // Accepted after the shutdown sweep began (a request still in flight): nothing will sweep it again, and the drain
  // that follows will not wait minutes for its poll. It is booked at once, as critical work the drain waits for.
  if (closing) criticalFireAndForget(`${label}-late`, () => entry.bookFallback());
  return work;
}

/**
 * Shutdown: waits up to `graceMs` for the open reads to end, then books the fallback of every read still open. From
 * the moment it starts, a newly accepted read is booked with its fallback at once (see `trackAcceptedRead`). Exported
 * for the shutdown handler and for tests.
 */
export async function bookOpenAcceptedReads(graceMs = ACCEPTED_READ_SHUTDOWN_GRACE_MS): Promise<void> {
  closing = true;
  if (open.size === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled(Array.from(open, (read) => read.booked)),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, graceMs);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
  const left = Array.from(open);
  if (left.length === 0) return;
  log.warn(`Booking ${left.length} accepted read(s) still open at shutdown at their estimate`);
  const results = await Promise.allSettled(left.map((read) => read.bookFallback()));
  for (const result of results) {
    if (result.status === 'rejected') {
      log.error('An accepted read could not be booked at shutdown', {
        critical: true,
        error: result.reason instanceof Error ? result.reason.message : String(result.reason),
      });
    }
  }
}

/** Reads still waiting to be booked (monitoring, tests). */
export function openAcceptedReadCount(): number {
  return open.size;
}

/** Tests only: back to a running process with no open reads. */
export function resetAcceptedReadsForTests(): void {
  open.clear();
  closing = false;
}

function ensureShutdownHook(): void {
  if (shutdownHookRegistered) return;
  shutdownHookRegistered = true;
  // Registered after the database and async-task handlers, so it runs before them (LIFO): the fallback bookings are
  // written while the database is open, and the drain that follows waits for anything they scheduled.
  registerShutdownHandler('managed-accepted-reads', () => bookOpenAcceptedReads());
}
