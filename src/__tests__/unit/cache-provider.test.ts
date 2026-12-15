import { describe, expect, it, vi } from 'vitest';
import { MemoryCacheProvider } from '@/lib/core/cache/memoryCacheProvider';

describe('MemoryCacheProvider counters', () => {
  it('increments counters within the active TTL window', async () => {
    const cache = new MemoryCacheProvider(30);

    const first = await cache.incrementCounter('quota:test', 60, 2);
    const second = await cache.incrementCounter('quota:test', 60, 3);

    expect(first.count).toBe(2);
    expect(second.count).toBe(5);
    expect(second.resetAt.getTime()).toBe(first.resetAt.getTime());

    await cache.destroy();
  });
});

describe('MemoryCacheProvider locks', () => {
  it('only grants a lock to one owner at a time', async () => {
    const cache = new MemoryCacheProvider(30);

    const firstToken = await cache.acquireLock('scheduler:test', 60);
    const secondToken = await cache.acquireLock('scheduler:test', 60);

    expect(firstToken).toBeTypeOf('string');
    expect(secondToken).toBeUndefined();

    await cache.releaseLock('scheduler:test', firstToken as string);

    const thirdToken = await cache.acquireLock('scheduler:test', 60);
    expect(thirdToken).toBeTypeOf('string');

    await cache.destroy();
  });

  it('renews a lock only for the owner that still holds it', async () => {
    vi.useFakeTimers();
    try {
      const cache = new MemoryCacheProvider(30);
      const token = (await cache.acquireLock('migration', 10)) as string;

      // Renewed before it ran out: still held 10 s after the renewal, past the first expiry.
      vi.advanceTimersByTime(8_000);
      expect(await cache.extendLock('migration', token, 10)).toBe(true);
      vi.advanceTimersByTime(8_000);
      expect(await cache.acquireLock('migration', 10)).toBeUndefined();
      expect(await cache.extendLock('migration', 'another-owner', 10)).toBe(false);

      // Once it ran out, its owner cannot renew it, and another owner takes it.
      vi.advanceTimersByTime(3_000);
      expect(await cache.extendLock('migration', token, 10)).toBe(false);
      const next = await cache.acquireLock('migration', 10);
      expect(next).toBeTypeOf('string');
      expect(await cache.extendLock('migration', token, 10)).toBe(false);
      expect(await cache.extendLock('migration', next as string, 10)).toBe(true);

      await cache.destroy();
    } finally {
      vi.useRealTimers();
    }
  });
});
