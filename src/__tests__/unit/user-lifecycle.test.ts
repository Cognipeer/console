/**
 * setUserStatus / listener seam / revokeUserApiTokens(+InProject) / cleanupDeletedUser.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  db: {
    findUserById: vi.fn(),
    updateUser: vi.fn(),
    listApiTokens: vi.fn(),
    deleteApiToken: vi.fn(),
    listGroupMembersByUser: vi.fn(),
    removeGroupMember: vi.fn(),
    listUserProjectsByUser: vi.fn(),
    deleteUserProjectsByUser: vi.fn(),
    iamDocDelete: vi.fn(),
  },
  recordAuditLog: vi.fn(),
  invalidateUserAuthState: vi.fn(),
  invalidateApiTokenAuthCache: vi.fn(),
  /** What the portal seat check and the admission around it do (see "enabling an account that takes a portal seat"). */
  assertSeats: vi.fn(),
  admitted: vi.fn(),
  steps: [] as string[],
}));

vi.mock('@/lib/limits/admission', () => ({
  withPortalAdmission: async (tenantId: string, work: (scope: { written: (undo: () => Promise<void>) => void }) => Promise<unknown>) => {
    h.admitted(tenantId);
    h.steps.push('admission opened');
    try {
      return await work({ written: () => undefined });
    } finally {
      h.steps.push('admission closed');
    }
  },
}));
vi.mock('@/lib/limits/seats', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/limits/seats')>()),
  assertSeats: h.assertSeats,
  noteSeatsAfterChange: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/database', () => ({
  runWithTenantScope: vi.fn(async (_name: string, fn: (db: unknown) => unknown) => fn(h.db)),
}));
// Run the audit write inline so the test can assert on it deterministically;
// like the real helper, a rejection is absorbed and never reaches the caller.
vi.mock('@/lib/core/asyncTask', () => ({
  criticalFireAndForget: (_label: string, fn: () => Promise<void>) => { fn().catch(() => undefined); },
}));
vi.mock('@/lib/services/audit/auditService', () => ({ recordAuditLog: h.recordAuditLog }));
vi.mock('@/lib/services/apiTokenAuth', () => ({
  invalidateApiTokenAuthCache: h.invalidateApiTokenAuthCache,
}));
vi.mock('@/lib/services/users/userAuthState', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/users/userAuthState')>()),
  invalidateUserAuthState: h.invalidateUserAuthState,
}));

import {
  cleanupDeletedUser,
  notifyUserStatusChanged,
  onUserStatusChanged,
  revokeUserApiTokens,
  revokeUserApiTokensInProject,
  setUserStatus,
} from '@/lib/services/users/userLifecycle';
import { hashApiToken } from '@/lib/services/apiTokens/tokenHashing';

const base = {
  tenantDbName: 'tenant_acme',
  tenantId: 't1',
  actor: { type: 'user' as const, userId: 'admin-1', email: 'a@acme.test', role: 'admin' },
  targetUserId: 'u2',
  requestId: 'req-1',
  ipAddress: '10.0.0.1',
  userAgent: 'vitest',
};
const member = { _id: 'u2', tenantId: 't1', role: 'user', email: 'u2@acme.test' };

beforeEach(() => {
  vi.clearAllMocks();
  h.steps.length = 0;
  h.assertSeats.mockImplementation(async () => { h.steps.push('seat check'); });
  h.db.findUserById.mockResolvedValue(member);
  h.db.updateUser.mockImplementation(async (_id: string, patch: object) => { h.steps.push('write'); return { ...member, ...patch }; });
  h.db.listGroupMembersByUser.mockResolvedValue([]);
  h.db.listUserProjectsByUser.mockResolvedValue([]);
  h.recordAuditLog.mockResolvedValue(undefined);
  h.invalidateUserAuthState.mockResolvedValue(undefined);
  h.invalidateApiTokenAuthCache.mockResolvedValue(undefined);
});

describe('setUserStatus guards', () => {
  it('refuses to change your own account (400) before touching the database', async () => {
    const res = await setUserStatus({ ...base, targetUserId: 'admin-1', status: 'disabled' });
    expect(res).toEqual({
      ok: false,
      httpStatus: 400,
      error: 'You cannot change the status of your own account',
    });
    expect(h.db.findUserById).not.toHaveBeenCalled();
  });

  it('refuses a differently formatted id that resolves to the actor own row (400, no write)', async () => {
    h.db.findUserById.mockResolvedValue({ ...member, _id: 'abc123' });
    const res = await setUserStatus({
      ...base,
      actor: { ...base.actor, userId: 'abc123' },
      targetUserId: 'ABC123',
      status: 'disabled',
    });
    expect(res).toEqual({
      ok: false,
      httpStatus: 400,
      error: 'You cannot change the status of your own account',
    });
    expect(h.db.updateUser).not.toHaveBeenCalled();
  });

  it('404s an unknown user', async () => {
    h.db.findUserById.mockResolvedValue(null);
    const res = await setUserStatus({ ...base, status: 'disabled' });
    expect(res).toEqual({ ok: false, httpStatus: 404, error: 'User not found' });
    expect(h.db.updateUser).not.toHaveBeenCalled();
  });

  it('404s a user that belongs to another tenant', async () => {
    h.db.findUserById.mockResolvedValue({ ...member, tenantId: 'other' });
    const res = await setUserStatus({ ...base, status: 'disabled' });
    expect(res).toMatchObject({ ok: false, httpStatus: 404 });
  });

  it('never targets an owner, for disable or enable', async () => {
    h.db.findUserById.mockResolvedValue({ ...member, role: 'owner' });
    for (const status of ['disabled', 'active'] as const) {
      const res = await setUserStatus({ ...base, status });
      expect(res).toEqual({ ok: false, httpStatus: 403, error: 'Owner accounts cannot be disabled' });
    }
    expect(h.db.updateUser).not.toHaveBeenCalled();
  });
});

describe('setUserStatus writes', () => {
  it('disable writes status/disabledAt/disabledBy/disabledReason with a trimmed reason', async () => {
    const res = await setUserStatus({ ...base, status: 'disabled', reason: '  left the company  ' });
    expect(res.ok).toBe(true);
    expect(h.db.updateUser).toHaveBeenCalledTimes(1);
    const [id, patch] = h.db.updateUser.mock.calls[0];
    expect(id).toBe('u2');
    expect(patch).toMatchObject({
      status: 'disabled',
      disabledBy: 'admin-1',
      disabledReason: 'left the company',
    });
    expect(patch.disabledAt).toBeInstanceOf(Date);
    // written only while the account is still active: a change another writer made in between is not written over
    expect(h.db.updateUser.mock.calls[0][2]).toEqual({ status: 'active' });
    if (res.ok) expect(res.user.status).toBe('disabled');
  });

  it('stores null when no / blank reason is given and caps the reason at 500 chars', async () => {
    await setUserStatus({ ...base, status: 'disabled', reason: '   ' });
    expect(h.db.updateUser.mock.calls[0][1].disabledReason).toBeNull();

    await setUserStatus({ ...base, status: 'disabled', reason: 'x'.repeat(900) });
    expect(h.db.updateUser.mock.calls[1][1].disabledReason).toHaveLength(500);
  });

  it('enable clears every lifecycle field with null', async () => {
    h.db.findUserById.mockResolvedValue({ ...member, status: 'disabled', disabledBy: 'admin-1' });
    const res = await setUserStatus({ ...base, status: 'active' });
    expect(res.ok).toBe(true);
    expect(h.db.updateUser).toHaveBeenCalledWith('u2', {
      status: 'active',
      disabledAt: null,
      disabledBy: null,
      disabledReason: null,
    }, { status: 'disabled', disabledBy: 'admin-1', disabledAt: null });
  });

  it('is idempotent: same status returns the current user with no write, audit, cache or notify', async () => {
    const listener = vi.fn();
    const off = onUserStatusChanged(listener);

    // active -> active (legacy row without a status field)
    const a = await setUserStatus({ ...base, status: 'active' });
    // disabled -> disabled
    h.db.findUserById.mockResolvedValue({ ...member, status: 'disabled' });
    const b = await setUserStatus({ ...base, status: 'disabled' });
    off();

    expect(a).toEqual({ ok: true, user: member, changed: false });
    expect(b.ok).toBe(true);
    expect(h.db.updateUser).not.toHaveBeenCalled();
    expect(h.recordAuditLog).not.toHaveBeenCalled();
    expect(h.invalidateUserAuthState).not.toHaveBeenCalled();
    expect(listener).not.toHaveBeenCalled();
  });

  it('404s when the row vanishes between the read and the write', async () => {
    // (the write is refused, the account is read again and is gone)
    h.db.findUserById.mockResolvedValueOnce(member).mockResolvedValueOnce(null);
    h.db.updateUser.mockResolvedValue(null);
    const res = await setUserStatus({ ...base, status: 'disabled' });
    expect(res).toMatchObject({ ok: false, httpStatus: 404 });
    expect(h.invalidateUserAuthState).not.toHaveBeenCalled();
  });

  it('reads the account again and judges it as it is now when its write is refused (someone else changed it)', async () => {
    // an administrator disabled the account between this one's read and write
    h.db.findUserById
      .mockResolvedValueOnce(member)
      .mockResolvedValueOnce({ ...member, status: 'disabled', disabledBy: 'admin-2', disabledAt: new Date('2026-11-01T00:00:00Z') });
    h.db.updateUser.mockResolvedValueOnce(null);
    const res = await setUserStatus({ ...base, status: 'disabled' });
    expect(res).toMatchObject({ ok: true, changed: false });
    expect(h.db.updateUser).toHaveBeenCalledTimes(1);
    expect(h.recordAuditLog).not.toHaveBeenCalled();
  });

  it('gives up with an error, not a success, when the account keeps changing under every attempt', async () => {
    h.db.updateUser.mockResolvedValue(null);
    await expect(setUserStatus({ ...base, status: 'disabled' })).rejects.toThrow('changed by someone else');
    expect(h.db.updateUser).toHaveBeenCalledTimes(3);
    expect(h.invalidateUserAuthState).not.toHaveBeenCalled();
  });

  it('lets a database error throw rather than reporting success', async () => {
    h.db.updateUser.mockRejectedValue(new Error('write failed'));
    await expect(setUserStatus({ ...base, status: 'disabled' })).rejects.toThrow('write failed');
  });
});

describe('setUserStatus: accounts the platform disabled on its own, and conditional changes', () => {
  const SYSTEM = 'system:inactivity';
  const system = { type: 'system' as const, userId: SYSTEM };
  const disabledAt = new Date('2026-09-01T00:00:00Z');
  const bySystem = { ...member, kind: 'external', status: 'disabled', disabledBy: SYSTEM, disabledAt };

  it('a person\'s disable of an account the system disabled takes the disable over (guarded by the disable it saw), and says so in the audit row', async () => {
    h.db.findUserById.mockResolvedValue(bySystem);
    const res = await setUserStatus({ ...base, status: 'disabled', reason: 'abuse' });
    expect(res).toMatchObject({ ok: true, changed: true });
    const [id, patch, guard] = h.db.updateUser.mock.calls[0];
    expect(id).toBe('u2');
    expect(patch).toMatchObject({ disabledBy: 'admin-1', disabledReason: 'abuse' });
    expect(patch.disabledAt).toBeInstanceOf(Date);
    expect(patch.status).toBeUndefined(); // it is disabled already: only who disabled it, when and why change
    expect(guard).toEqual({ status: 'disabled', disabledBy: SYSTEM, disabledAt });
    expect(h.recordAuditLog).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ event: 'user.disable', actorUserId: 'admin-1', metadata: expect.objectContaining({ reason: 'abuse', tookOverFrom: SYSTEM }) }),
    );
  });

  it('the system repeating its own disable, or a person repeating a person\'s disable, writes nothing', async () => {
    h.db.findUserById.mockResolvedValue(bySystem);
    expect(await setUserStatus({ ...base, actor: system, status: 'disabled', reason: 'inactive' })).toMatchObject({ ok: true, changed: false });
    h.db.findUserById.mockResolvedValue({ ...bySystem, disabledBy: 'admin-2' });
    expect(await setUserStatus({ ...base, status: 'disabled' })).toMatchObject({ ok: true, changed: false });
    expect(h.db.updateUser).not.toHaveBeenCalled();
    expect(h.recordAuditLog).not.toHaveBeenCalled();
  });

  it('ifDisabled: enables only the disable it names, by who and (when given) when', async () => {
    h.db.findUserById.mockResolvedValue(bySystem);
    const ok = await setUserStatus({ ...base, actor: system, status: 'active', ifDisabled: { by: SYSTEM, at: disabledAt } });
    expect(ok).toMatchObject({ ok: true, changed: true });
    expect(h.db.updateUser).toHaveBeenCalledWith('u2', expect.objectContaining({ status: 'active', disabledBy: null }), { status: 'disabled', disabledBy: SYSTEM, disabledAt });

    h.db.updateUser.mockClear();
    // an administrator disabled it (not the system's disable any more) ...
    h.db.findUserById.mockResolvedValue({ ...bySystem, disabledBy: 'admin-2' });
    expect(await setUserStatus({ ...base, actor: system, status: 'active', ifDisabled: { by: SYSTEM, at: disabledAt } })).toMatchObject({ ok: true, changed: false });
    // ... or it is the system's disable of another moment
    h.db.findUserById.mockResolvedValue({ ...bySystem, disabledAt: new Date('2026-10-01T00:00:00Z') });
    expect(await setUserStatus({ ...base, actor: system, status: 'active', ifDisabled: { by: SYSTEM, at: disabledAt } })).toMatchObject({ ok: true, changed: false });
    // without `at`, any disable of the system's will do
    h.db.findUserById.mockResolvedValue({ ...bySystem, disabledAt: new Date('2026-10-01T00:00:00Z') });
    expect(await setUserStatus({ ...base, actor: system, status: 'active', ifDisabled: { by: SYSTEM } })).toMatchObject({ ok: true, changed: true });
    expect(h.db.updateUser).toHaveBeenCalledTimes(1);
  });

  it('ifInactiveSince: disables an external account unseen since then, guarded by it, and leaves a person seen since alone', async () => {
    const cutoff = new Date('2026-08-22T00:00:00Z');
    h.db.findUserById.mockResolvedValue({ ...member, kind: 'external', lastSeenAt: new Date('2026-06-01T00:00:00Z') });
    const done = await setUserStatus({ ...base, actor: system, status: 'disabled', reason: 'inactive', ifInactiveSince: cutoff });
    expect(done).toMatchObject({ ok: true, changed: true });
    expect(h.db.updateUser.mock.calls[0][2]).toEqual({ status: 'active', kind: 'external', lastSeenBefore: cutoff });

    h.db.updateUser.mockClear();
    h.db.findUserById.mockResolvedValue({ ...member, kind: 'external', lastSeenAt: new Date('2026-11-19T00:00:00Z') });
    expect(await setUserStatus({ ...base, actor: system, status: 'disabled', ifInactiveSince: cutoff })).toMatchObject({ ok: true, changed: false });
    // no last-seen time: counted from when the account was made
    h.db.findUserById.mockResolvedValue({ ...member, kind: 'external', createdAt: new Date('2026-11-01T00:00:00Z') });
    expect(await setUserStatus({ ...base, actor: system, status: 'disabled', ifInactiveSince: cutoff })).toMatchObject({ ok: true, changed: false });
    // a member is never disabled by the inactivity rule
    h.db.findUserById.mockResolvedValue({ ...member, lastSeenAt: new Date('2026-01-01T00:00:00Z') });
    expect(await setUserStatus({ ...base, actor: system, status: 'disabled', ifInactiveSince: cutoff })).toMatchObject({ ok: true, changed: false });
    expect(h.db.updateUser).not.toHaveBeenCalled();
  });
});

describe('setUserStatus side effects', () => {
  it('invalidates the cached auth state for the target', async () => {
    await setUserStatus({ ...base, status: 'disabled' });
    expect(h.invalidateUserAuthState).toHaveBeenCalledWith('tenant_acme', 'u2');
  });

  it('writes a user.disable / user.enable audit row with actor and reason', async () => {
    await setUserStatus({
      ...base,
      status: 'disabled',
      reason: 'offboarded',
      actor: { type: 'api_token', userId: 'admin-1', apiTokenId: 'tok-9', role: 'admin' },
    });
    expect(h.recordAuditLog).toHaveBeenCalledWith(
      { tenantDbName: 'tenant_acme', tenantId: 't1' },
      expect.objectContaining({
        action: 'security',
        actorType: 'api_token',
        actorUserId: 'admin-1',
        apiTokenId: 'tok-9',
        actorRole: 'admin',
        event: 'user.disable',
        outcome: 'success',
        resourceType: 'user',
        resourceId: 'u2',
        service: 'members',
        metadata: { reason: 'offboarded' },
        requestId: 'req-1',
        ipAddress: '10.0.0.1',
        userAgent: 'vitest',
      }),
    );

    h.db.findUserById.mockResolvedValue({ ...member, status: 'disabled' });
    await setUserStatus({ ...base, status: 'active' });
    expect(h.recordAuditLog.mock.calls[1][1]).toMatchObject({
      event: 'user.enable',
      actorType: 'user',
      actorEmail: 'a@acme.test',
    });
  });

  it('does not fail the request when the audit write rejects', async () => {
    h.recordAuditLog.mockRejectedValue(new Error('audit down'));
    const res = await setUserStatus({ ...base, status: 'disabled' });
    expect(res.ok).toBe(true);
    expect(h.recordAuditLog).toHaveBeenCalledTimes(1);
  });

  it('notifies listeners with the new status', async () => {
    const listener = vi.fn();
    const off = onUserStatusChanged(listener);
    await setUserStatus({ ...base, status: 'disabled' });
    off();
    expect(listener).toHaveBeenCalledWith({
      tenantDbName: 'tenant_acme',
      tenantId: 't1',
      userId: 'u2',
      status: 'disabled',
    });
  });
});

describe('status listener seam', () => {
  const evt = { tenantDbName: 'd', tenantId: 't', userId: 'u', status: 'disabled' as const };

  it('unsubscribe stops delivery', () => {
    const listener = vi.fn();
    const off = onUserStatusChanged(listener);
    notifyUserStatusChanged(evt);
    off();
    notifyUserStatusChanged(evt);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('isolates a throwing listener and a rejecting listener from the others and the caller', async () => {
    const good = vi.fn();
    const offs = [
      onUserStatusChanged(() => { throw new Error('sync boom'); }),
      onUserStatusChanged(async () => { throw new Error('async boom'); }),
      onUserStatusChanged(good),
    ];
    expect(() => notifyUserStatusChanged(evt)).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));
    offs.forEach((off) => off());
    expect(good).toHaveBeenCalledWith(evt);
  });

  it('does not wait for a slow listener', () => {
    let finished = false;
    const off = onUserStatusChanged(() => new Promise<void>((r) => setTimeout(() => { finished = true; r(); }, 50)));
    notifyUserStatusChanged(evt);
    expect(finished).toBe(false);
    off();
  });
});

describe('revokeUserApiTokens', () => {
  it('deletes every token of the user and evicts each auth-cache entry', async () => {
    h.db.listApiTokens.mockResolvedValue([
      { _id: 'a', tokenHash: 'hash-a' },
      { _id: 'b', tokenHash: 'hash-b' },
    ]);
    h.db.deleteApiToken.mockResolvedValue(true);

    await expect(revokeUserApiTokens('tenant_acme', 'u2')).resolves.toEqual({ revoked: 2, failed: 0, revokedIds: ['a', 'b'] });
    expect(h.db.listApiTokens).toHaveBeenCalledWith('u2');
    expect(h.db.deleteApiToken).toHaveBeenCalledWith('a', 'u2');
    expect(h.db.deleteApiToken).toHaveBeenCalledWith('b', 'u2');
    expect(h.invalidateApiTokenAuthCache).toHaveBeenCalledWith('hash-a');
    expect(h.invalidateApiTokenAuthCache).toHaveBeenCalledWith('hash-b');
    // what each token was set up to act for goes with it
    expect(h.db.iamDocDelete).toHaveBeenCalledWith('iam_delegations', 'a');
    expect(h.db.iamDocDelete).toHaveBeenCalledWith('iam_delegations', 'b');
  });

  it('hashes a legacy plaintext token so its cache entry is still evicted', async () => {
    h.db.listApiTokens.mockResolvedValue([{ _id: 'a', token: 'cgt_plain' }]);
    h.db.deleteApiToken.mockResolvedValue(true);
    await revokeUserApiTokens('tenant_acme', 'u2');
    expect(h.invalidateApiTokenAuthCache).toHaveBeenCalledWith(hashApiToken('cgt_plain'));
  });

  it('keeps going after one token fails and reports it', async () => {
    h.db.listApiTokens.mockResolvedValue([
      { _id: 'a', tokenHash: 'hash-a' },
      { _id: 'b', tokenHash: 'hash-b' },
    ]);
    h.db.deleteApiToken.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce(true);
    await expect(revokeUserApiTokens('tenant_acme', 'u2')).resolves.toEqual({ revoked: 1, failed: 1, revokedIds: ['b'] });
    expect(h.invalidateApiTokenAuthCache).toHaveBeenCalledWith('hash-b');
    // (only the token that was deleted loses its delegation and its trusted workloads)
    expect(h.db.iamDocDelete).toHaveBeenCalledTimes(2);
    expect(h.db.iamDocDelete).toHaveBeenCalledWith('iam_delegations', 'b');
    expect(h.db.iamDocDelete).toHaveBeenCalledWith('iam_meta', 'workload_trust:b');
    expect(h.db.iamDocDelete).not.toHaveBeenCalledWith('iam_meta', 'workload_trust:a');
  });

  it('a user with no tokens is a no-op', async () => {
    h.db.listApiTokens.mockResolvedValue([]);
    await expect(revokeUserApiTokens('tenant_acme', 'u2')).resolves.toEqual({ revoked: 0, failed: 0, revokedIds: [] });
  });
});

describe('revokeUserApiTokensInProject', () => {
  it('deletes only the tokens bound to the project and evicts their auth-cache entries', async () => {
    h.db.listApiTokens.mockResolvedValue([
      { _id: 'a', tokenHash: 'hash-a', projectId: 'p1' },
      { _id: 'b', tokenHash: 'hash-b', projectId: 'p2' },
      { _id: 'c', tokenHash: 'hash-c', projectId: 'p1' },
      { _id: 'd', tokenHash: 'hash-d' },
    ]);
    h.db.deleteApiToken.mockResolvedValue(true);

    await expect(revokeUserApiTokensInProject('tenant_acme', 'u2', 'p1')).resolves.toMatchObject({ revoked: 2, failed: 0 });
    expect(h.db.deleteApiToken).toHaveBeenCalledTimes(2);
    expect(h.db.deleteApiToken).toHaveBeenCalledWith('a', 'u2');
    expect(h.db.deleteApiToken).toHaveBeenCalledWith('c', 'u2');
    expect(h.invalidateApiTokenAuthCache).toHaveBeenCalledWith('hash-a');
    expect(h.invalidateApiTokenAuthCache).toHaveBeenCalledWith('hash-c');
    expect(h.invalidateApiTokenAuthCache).not.toHaveBeenCalledWith('hash-b');
    expect(h.invalidateApiTokenAuthCache).not.toHaveBeenCalledWith('hash-d');
  });

  it('reports a failed delete and keeps going', async () => {
    h.db.listApiTokens.mockResolvedValue([
      { _id: 'a', tokenHash: 'hash-a', projectId: 'p1' },
      { _id: 'b', tokenHash: 'hash-b', projectId: 'p1' },
    ]);
    h.db.deleteApiToken.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce(true);
    await expect(revokeUserApiTokensInProject('tenant_acme', 'u2', 'p1')).resolves.toMatchObject({ revoked: 1, failed: 1 });
  });

  it('is a no-op when the user has no token in the project', async () => {
    h.db.listApiTokens.mockResolvedValue([{ _id: 'b', tokenHash: 'hash-b', projectId: 'p2' }]);
    await expect(revokeUserApiTokensInProject('tenant_acme', 'u2', 'p1')).resolves.toMatchObject({ revoked: 0, failed: 0 });
    expect(h.db.deleteApiToken).not.toHaveBeenCalled();
  });
});

describe('cleanupDeletedUser', () => {
  it('revokes tokens and invalidates auth state', async () => {
    h.db.listApiTokens.mockResolvedValue([{ _id: 'a', tokenHash: 'hash-a' }]);
    h.db.deleteApiToken.mockResolvedValue(true);
    await cleanupDeletedUser('tenant_acme', 'u2');
    expect(h.db.deleteApiToken).toHaveBeenCalledWith('a', 'u2');
    expect(h.invalidateUserAuthState).toHaveBeenCalledWith('tenant_acme', 'u2');
  });

  it('notifies status listeners with a disabled event when a tenantId is given', async () => {
    h.db.listApiTokens.mockResolvedValue([]);
    const listener = vi.fn();
    const off = onUserStatusChanged(listener);
    await cleanupDeletedUser('tenant_acme', 'u2', 't1');
    off();
    expect(listener).toHaveBeenCalledWith({ tenantDbName: 'tenant_acme', tenantId: 't1', userId: 'u2', status: 'disabled' });
  });

  it('never throws, and still invalidates auth state when listing tokens fails', async () => {
    h.db.listApiTokens.mockRejectedValue(new Error('db down'));
    await expect(cleanupDeletedUser('tenant_acme', 'u2')).resolves.toEqual({
      revokedTokens: 0, failedTokens: 0, removedGroupMemberships: 0, removedProjectMemberships: 0,
    });
    expect(h.invalidateUserAuthState).toHaveBeenCalledWith('tenant_acme', 'u2');
  });

  it('removes the group and project memberships and reports what went', async () => {
    h.db.listApiTokens.mockResolvedValue([{ _id: 'a', tokenHash: 'hash-a' }, { _id: 'b', tokenHash: 'hash-b' }]);
    h.db.deleteApiToken.mockResolvedValue(true);
    h.db.listGroupMembersByUser.mockResolvedValue([{ groupId: 'g1' }, { groupId: 'g2' }, { groupId: 'g3' }]);
    h.db.removeGroupMember.mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    h.db.listUserProjectsByUser.mockResolvedValue([{ projectId: 'p1' }, { projectId: 'p2' }]);
    await expect(cleanupDeletedUser('tenant_acme', 'u2')).resolves.toEqual({
      revokedTokens: 2, failedTokens: 0, removedGroupMemberships: 2, removedProjectMemberships: 2,
    });
    expect(h.db.removeGroupMember).toHaveBeenCalledWith('g1', 'u2');
    expect(h.db.removeGroupMember).toHaveBeenCalledWith('g3', 'u2');
    expect(h.db.deleteUserProjectsByUser).toHaveBeenCalledWith('u2');
  });

  it('carries on past a membership it cannot remove, and past a failing list', async () => {
    h.db.listApiTokens.mockResolvedValue([]);
    h.db.listGroupMembersByUser.mockResolvedValue([{ groupId: 'g1' }, { groupId: 'g2' }]);
    h.db.removeGroupMember.mockRejectedValueOnce(new Error('db down')).mockResolvedValueOnce(true);
    h.db.listUserProjectsByUser.mockRejectedValue(new Error('db down'));
    await expect(cleanupDeletedUser('tenant_acme', 'u2')).resolves.toEqual({
      revokedTokens: 0, failedTokens: 0, removedGroupMemberships: 1, removedProjectMemberships: 0,
    });
    h.db.listGroupMembersByUser.mockRejectedValue(new Error('db down'));
    await expect(cleanupDeletedUser('tenant_acme', 'u2')).resolves.toMatchObject({ removedGroupMemberships: 0 });
    expect(h.invalidateUserAuthState).toHaveBeenCalledTimes(2);
  });
});

describe('setUserStatus: enabling an account that takes a portal seat', () => {
  const disabled = (patch: Record<string, unknown>) => ({ ...member, status: 'disabled', disabledBy: 'admin-9', disabledAt: new Date('2026-11-01T00:00:00Z'), ...patch });

  it('checks the portal seat and writes inside ONE admission of the workspace, the check before the write', async () => {
    h.db.findUserById.mockResolvedValue(disabled({ role: 'portal_user' }));
    const res = await setUserStatus({ ...base, status: 'active' });
    expect(res).toMatchObject({ ok: true, changed: true });
    expect(h.admitted).toHaveBeenCalledWith('t1');
    expect(h.assertSeats).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 't1', kind: 'portal', source: { type: 'user', id: 'admin-1' } }));
    expect(h.steps.slice(0, 4)).toEqual(['admission opened', 'seat check', 'write', 'admission closed']);
  });

  it('does the same for an external person (the sign-in of a returning one: the system is the actor)', async () => {
    h.db.findUserById.mockResolvedValue(disabled({ kind: 'external', canLogin: false, disabledBy: 'system:inactivity' }));
    const res = await setUserStatus({ ...base, actor: { type: 'system', userId: 'system:inactivity' }, status: 'active' });
    expect(res).toMatchObject({ ok: true, changed: true });
    expect(h.assertSeats).toHaveBeenCalledWith(expect.objectContaining({ kind: 'portal', source: { type: 'portal', id: 'system:inactivity' } }));
    expect(h.steps.slice(0, 4)).toEqual(['admission opened', 'seat check', 'write', 'admission closed']);
  });

  it('writes nothing when the ceiling refuses, and the refusal reaches the caller', async () => {
    h.db.findUserById.mockResolvedValue(disabled({ role: 'portal_user' }));
    const refusal = Object.assign(new Error('All 3 portal seats are in use.'), { name: 'PlanLimitError', code: 'seat_limit_reached' });
    h.assertSeats.mockRejectedValue(refusal);
    await expect(setUserStatus({ ...base, status: 'active' })).rejects.toBe(refusal);
    expect(h.db.updateUser).not.toHaveBeenCalled();
    expect(h.steps).toEqual(['admission opened', 'admission closed']);
  });

  it('asks no admission and no portal seat for a console member, a service account, or a disable', async () => {
    h.db.findUserById.mockResolvedValue(disabled({ role: 'user' }));
    expect(await setUserStatus({ ...base, status: 'active' })).toMatchObject({ ok: true, changed: true });
    h.db.findUserById.mockResolvedValue(disabled({ role: 'user', canLogin: false }));
    expect(await setUserStatus({ ...base, status: 'active' })).toMatchObject({ ok: true, changed: true });
    h.db.findUserById.mockResolvedValue({ ...member, role: 'portal_user' });
    expect(await setUserStatus({ ...base, status: 'disabled' })).toMatchObject({ ok: true, changed: true });
    expect(h.admitted).not.toHaveBeenCalled();
    expect(h.assertSeats).not.toHaveBeenCalled();
  });

  it('checks the seat again for the write of each new attempt when the account changed under it', async () => {
    h.db.findUserById.mockResolvedValue(disabled({ role: 'portal_user' }));
    h.db.updateUser.mockResolvedValueOnce(null).mockImplementation(async (_id: string, patch: object) => ({ ...member, ...patch }));
    expect(await setUserStatus({ ...base, status: 'active' })).toMatchObject({ ok: true, changed: true });
    expect(h.assertSeats).toHaveBeenCalledTimes(2);
    expect(h.admitted).toHaveBeenCalledTimes(2);
  });
});

describe('setUserStatus: the batch it belongs to', () => {
  it('reports whether it changed anything, and puts the batch id on the audit row', async () => {
    const changed = await setUserStatus({ ...base, status: 'disabled', batchId: 'batch-1' });
    expect(changed).toMatchObject({ ok: true, changed: true });
    expect(h.recordAuditLog.mock.calls[0][1].metadata).toMatchObject({ batchId: 'batch-1' });
    h.recordAuditLog.mockClear();
    await setUserStatus({ ...base, status: 'disabled' });
    expect(h.recordAuditLog.mock.calls[0][1].metadata).not.toHaveProperty('batchId');
  });
});
