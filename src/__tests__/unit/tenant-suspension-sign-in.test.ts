/**
 * Sign-in: issueSessionForAuthenticatedUser (the tail every authenticator calls) answers 403 with the suspended body
 * for a suspended tenant, before any tenant database work and without a cookie; another tenant goes on.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { ITenant, IUser } from '@/lib/database';

vi.mock('@/lib/database', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/database')>()),
  runWithTenantScope: vi.fn(async () => { throw new Error('reached the tenant scope'); }),
}));

import { registerTenantSuspensionCheck, tenantSuspendedBody } from '@/enterprise/tenant-access';
import { runWithTenantScope } from '@/lib/database';
import { issueSessionForAuthenticatedUser } from '@/server/api/plugins/auth';

const user = { _id: 'user-1', email: 'a@acme.com', role: 'admin' } as unknown as IUser;
const tenantOf = (id: string) => ({ _id: id, dbName: `db_${id}`, slug: id, companyName: 'Acme' }) as ITenant;
const request = { ip: '203.0.113.20', cookies: {} } as unknown as FastifyRequest;
const db = {} as Parameters<typeof issueSessionForAuthenticatedUser>[0];

function mockReply() {
  const reply = {
    header: vi.fn().mockReturnThis(),
    setCookie: vi.fn().mockReturnThis(),
    clearCookie: vi.fn().mockReturnThis(),
    code: vi.fn().mockReturnThis(),
    send: vi.fn().mockReturnThis(),
  };
  return reply as unknown as FastifyReply & typeof reply;
}

beforeEach(() => {
  vi.mocked(runWithTenantScope).mockClear();
  registerTenantSuspensionCheck((id) => id === 'tenant-x');
});
afterEach(() => registerTenantSuspensionCheck(null));

describe('issueSessionForAuthenticatedUser: tenant suspension', () => {
  it('answers 403 with the suspended body, no cookie and no tenant database work', async () => {
    const reply = mockReply();
    await issueSessionForAuthenticatedUser(db, tenantOf('tenant-x'), user, request, reply);
    expect(reply.code).toHaveBeenCalledWith(403);
    expect(reply.send).toHaveBeenCalledWith(tenantSuspendedBody());
    expect(reply.setCookie).not.toHaveBeenCalled();
    expect(runWithTenantScope).not.toHaveBeenCalled();
  });

  it('goes on to the tenant scope for a tenant that is not suspended', async () => {
    const reply = mockReply();
    await expect(issueSessionForAuthenticatedUser(db, tenantOf('t1'), user, request, reply)).rejects.toThrow('reached the tenant scope');
    expect(reply.code).not.toHaveBeenCalledWith(403);
  });
});
