/**
 * Admission to the portal pool, one at a time per workspace (src/lib/limits/admission.ts), on a fake lease table: the section
 * is only taken where a ceiling is enforced, it is never entered twice at once, it is freed whatever the work does, and a caller
 * that cannot get in is told to try again, never let in unchecked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  plan: { tenantId: 't1', mode: 'on', limits: { concurrency: {}, monthly: {}, seats: { portal: 1, portalCeiling: 1 }, credits: {} } } as any,
  /** key -> the moment its lease ends */
  leases: new Map<string, number>(),
  claims: [] as string[],
  releases: [] as Array<{ key: string; expiresAt: number }>,
  failRelease: false,
  /** What the count after the work says: the pool is over its ceiling / the count fails. */
  over: false,
  countFails: false,
  counts: 0,
}));

vi.mock('@/lib/limits/tenantLimits', () => ({ resolveTenantPlan: async () => h.plan }));
vi.mock('@/lib/limits/seats', () => ({
  portalPoolOverCeiling: async () => {
    h.counts += 1;
    if (h.countFails) throw new Error('the store is down');
    return h.over;
  },
}));
vi.mock('@/lib/database', () => ({
  getDatabase: async () => ({
    // (the rule the providers apply: free, or the holder's lease ended)
    claimSchedulerLease: async (key: string, now: Date, expiresAt: Date) => {
      h.claims.push(key);
      const ends = h.leases.get(key);
      if (ends !== undefined && ends > now.getTime()) return false;
      h.leases.set(key, expiresAt.getTime());
      return true;
    },
    releaseSchedulerLease: async (key: string, expiresAt: Date) => {
      h.releases.push({ key, expiresAt: expiresAt.getTime() });
      if (h.failRelease) throw new Error('the store is down');
      if (h.leases.get(key) === expiresAt.getTime()) h.leases.delete(key);
    },
  }),
}));

import { setPortalAdmissionTimingForTests, withPortalAdmission } from '@/lib/limits/admission';

const setSeats = (seats: Record<string, number>, mode: 'on' | 'off' = 'on') => {
  h.plan = { tenantId: 't1', mode, limits: { concurrency: {}, monthly: {}, seats, credits: {} } };
};
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  h.leases.clear();
  h.claims.length = 0;
  h.releases.length = 0;
  h.failRelease = false;
  h.over = false;
  h.countFails = false;
  h.counts = 0;
  setSeats({ portal: 1, portalCeiling: 1 });
  setPortalAdmissionTimingForTests({ leaseMs: 5_000, waitMs: 400, pollMinMs: 2, pollMaxMs: 10 });
});
afterEach(() => {
  setPortalAdmissionTimingForTests();
});

describe('withPortalAdmission', () => {
  it('takes no lease where the licence names no ceiling (nothing is refused for portal seats, so nothing needs protecting), or limits are not measured', async () => {
    setSeats({ portal: 5 });
    expect(await withPortalAdmission('t1', async () => 'a')).toBe('a');
    setSeats({ portalCeiling: 5 }); // no portal limit: nothing is counted either
    expect(await withPortalAdmission('t1', async () => 'b')).toBe('b');
    setSeats({ portal: 1, portalCeiling: 1 }, 'off');
    expect(await withPortalAdmission('t1', async () => 'c')).toBe('c');
    expect(h.claims).toHaveLength(0);
  });

  it('runs the work under a lease of the workspace and frees that very lease', async () => {
    const seen: number[] = [];
    expect(await withPortalAdmission('t1', async () => { seen.push(h.leases.size); return 'done'; })).toBe('done');
    expect(seen).toEqual([1]); // held while the work ran
    expect(h.claims).toEqual(['portal-admission:t1']);
    expect(h.releases).toHaveLength(1);
    expect(h.releases[0].key).toBe('portal-admission:t1');
    expect(h.leases.size).toBe(0);
  });

  it('never runs two admissions of a workspace at once, and lets them all through in turn', async () => {
    let inside = 0;
    let most = 0;
    const order: number[] = [];
    await Promise.all(Array.from({ length: 6 }, (_, n) => withPortalAdmission('t1', async () => {
      inside += 1;
      most = Math.max(most, inside);
      await sleep(5);
      order.push(n);
      inside -= 1;
    })));
    expect(most).toBe(1);
    expect(order).toHaveLength(6);
  });

  it('keeps the workspaces apart', async () => {
    const entered: string[] = [];
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const first = withPortalAdmission('t1', async () => { entered.push('t1'); await hold; });
    await sleep(10);
    await withPortalAdmission('t2', async () => { entered.push('t2'); });
    expect(entered).toEqual(['t1', 't2']);
    release();
    await first;
  });

  it('frees the lease when the work fails, and passes the failure on', async () => {
    await expect(withPortalAdmission('t1', async () => { throw new Error('no seat'); })).rejects.toThrow('no seat');
    expect(h.leases.size).toBe(0);
    expect(await withPortalAdmission('t1', async () => 'next')).toBe('next');
  });

  it('is not held up by a lease that could not be freed: it runs out by itself', async () => {
    h.failRelease = true;
    expect(await withPortalAdmission('t1', async () => 'ok')).toBe('ok');
    expect(h.leases.size).toBe(1); // still there until its end
  });

  it('does not wait for itself when an admission calls another one (the status change inside an admission)', async () => {
    const result = await withPortalAdmission('t1', async () => withPortalAdmission('t1', async () => 'inner'));
    expect(result).toBe('inner');
    expect(h.claims).toHaveLength(1);
  });

  it('takes over a lease whose holder died (the lease ended)', async () => {
    h.leases.set('portal-admission:t1', Date.now() - 1);
    expect(await withPortalAdmission('t1', async () => 'taken over')).toBe('taken over');
  });

  describe('the second look: the pool is counted again after a write', () => {
    it('keeps the write when the pool is within its ceiling, and does not take anything back', async () => {
      const undo = vi.fn(async () => undefined);
      expect(await withPortalAdmission('t1', async (scope) => { scope.written(undo); return 'kept'; })).toBe('kept');
      expect(h.counts).toBe(1);
      expect(undo).not.toHaveBeenCalled();
    });

    it('takes its own write back, and says try again, when the pool is over its ceiling (another admission got in while this one stalled past its lease)', async () => {
      h.over = true;
      const undo = vi.fn(async () => undefined);
      const error = await withPortalAdmission('t1', async (scope) => { scope.written(undo); return 'written'; }).catch((e: unknown) => e);
      expect(undo).toHaveBeenCalledTimes(1);
      expect(error).toMatchObject({ name: 'PlanLimitError', code: 'tenant_concurrency_limited', status: 429 });
      expect(h.leases.size).toBe(0); // and the lease is freed
    });

    it('takes every write back, the last one first', async () => {
      h.over = true;
      const order: string[] = [];
      await expect(withPortalAdmission('t1', async (scope) => {
        scope.written(async () => { order.push('first'); });
        scope.written(async () => { order.push('second'); });
        return 'x';
      })).rejects.toMatchObject({ code: 'tenant_concurrency_limited' });
      expect(order).toEqual(['second', 'first']);
    });

    it('still tells the caller to try again when taking the write back fails (it is logged), and takes the others back', async () => {
      h.over = true;
      const failing = vi.fn(async () => { throw new Error('the store is down'); });
      const other = vi.fn(async () => undefined);
      await expect(withPortalAdmission('t1', async (scope) => { scope.written(other); scope.written(failing); return 'written'; }))
        .rejects.toMatchObject({ code: 'tenant_concurrency_limited' });
      expect(failing).toHaveBeenCalledTimes(1);
      expect(other).toHaveBeenCalledTimes(1);
    });

    it('keeps the write, like the seat check before it fails open, when the pool cannot be counted', async () => {
      h.countFails = true;
      const undo = vi.fn(async () => undefined);
      expect(await withPortalAdmission('t1', async (scope) => { scope.written(undo); return 'kept'; })).toBe('kept');
      expect(undo).not.toHaveBeenCalled();
    });

    it('counts nothing, and returns the result, when the work wrote nothing (a refusal, a guarded write that found nothing to change)', async () => {
      h.over = true;
      expect(await withPortalAdmission('t1', async () => 'refused')).toBe('refused');
      expect(h.counts).toBe(0);
    });

    it('counts nothing where no lease is taken (no ceiling, limits off), and a write named there is not taken back', async () => {
      const undo = vi.fn(async () => undefined);
      h.over = true;
      setSeats({ portal: 5 });
      expect(await withPortalAdmission('t1', async (scope) => { scope.written(undo); return 'x'; })).toBe('x');
      expect(h.counts).toBe(0);
      expect(undo).not.toHaveBeenCalled();
    });

    it('does not count again for an admission nested in another: a write named inside is settled by the outer one, once', async () => {
      const undo = vi.fn(async () => undefined);
      await withPortalAdmission('t1', async () => withPortalAdmission('t1', async (scope) => { scope.written(undo); return 'inner'; }));
      expect(h.counts).toBe(1);
      expect(undo).not.toHaveBeenCalled();
      h.over = true;
      await expect(withPortalAdmission('t1', async () => withPortalAdmission('t1', async (scope) => { scope.written(undo); return 'inner'; })))
        .rejects.toMatchObject({ code: 'tenant_concurrency_limited' });
      expect(undo).toHaveBeenCalledTimes(1);
    });

    describe('when the work fails after it wrote (an exception between the write and the end of the work)', () => {
      it('takes the write back when the pool is over its ceiling, and passes the failure on (not "try again": that is what failed)', async () => {
        h.over = true;
        const undo = vi.fn(async () => undefined);
        await expect(withPortalAdmission('t1', async (scope) => {
          scope.written(undo);
          throw new Error('the holder lookup failed');
        })).rejects.toThrow('the holder lookup failed');
        expect(h.counts).toBe(1);
        expect(undo).toHaveBeenCalledTimes(1);
        expect(h.leases.size).toBe(0);
      });

      it('keeps the write when the pool is within its ceiling', async () => {
        const undo = vi.fn(async () => undefined);
        await expect(withPortalAdmission('t1', async (scope) => {
          scope.written(undo);
          throw new Error('the holder lookup failed');
        })).rejects.toThrow('the holder lookup failed');
        expect(undo).not.toHaveBeenCalled();
      });

      it('passes the failure on even when the second look itself fails', async () => {
        h.countFails = true;
        await expect(withPortalAdmission('t1', async (scope) => {
          scope.written(async () => undefined);
          throw new Error('the holder lookup failed');
        })).rejects.toThrow('the holder lookup failed');
      });

      it('counts nothing when the work failed before it wrote anything (a seat refusal)', async () => {
        h.over = true;
        await expect(withPortalAdmission('t1', async () => { throw new Error('no seat'); })).rejects.toThrow('no seat');
        expect(h.counts).toBe(0);
      });
    });
  });

  it('tells a caller that cannot get in to try again (a transient 429), and never runs its work', async () => {
    h.leases.set('portal-admission:t1', Date.now() + 60_000);
    const work = vi.fn(async () => 'never');
    const error = await withPortalAdmission('t1', work).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'PlanLimitError', code: 'tenant_concurrency_limited', status: 429, dimension: 'portal', retryAfterMs: 1000 });
    expect(work).not.toHaveBeenCalled();
    expect(h.releases).toHaveLength(0); // it holds nothing
  });
});
