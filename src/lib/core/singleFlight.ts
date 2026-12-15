/**
 * Single-flight: concurrent callers asking for the same key share one running
 * load instead of each starting their own (a cache stampede on a cold or just
 * expired entry).
 *
 * `forget(key)` drops a running entry so the next caller starts a fresh load
 * (used when the cached subject was just invalidated: a load that began before
 * the write must not be handed to callers that come after it).
 */
export class SingleFlight<T> {
  private readonly running = new Map<string, Promise<T>>();

  /** The running load for `key`, or a new one started with `load`. The entry is removed when it settles. */
  run(key: string, load: () => Promise<T>): Promise<T> {
    const existing = this.running.get(key);
    if (existing) return existing;
    const promise = load().finally(() => {
      // Only remove our own entry: `forget` may already have replaced it.
      if (this.running.get(key) === promise) this.running.delete(key);
    });
    this.running.set(key, promise);
    return promise;
  }

  forget(key?: string): void {
    if (key === undefined) this.running.clear();
    else this.running.delete(key);
  }
}
