/**
 * Unit tests - an account created through a token never holds more than the token's scope.
 */
import { describe, expect, it } from 'vitest';
import { permissionsForNewAccount } from '@/server/api/clientGrantPolicy';
import { RBAC_SERVICE_DEFINITIONS, resolveCurrentServicePermission } from '@/lib/security/rbac';

function auth(scope: Record<string, string> | null) {
  return {
    user: { role: 'owner', email: 'o@x.com' },
    tokenRecord: { servicePermissions: scope },
  } as never;
}

describe('permissionsForNewAccount', () => {
  it('leaves an unscoped token as it was: only the requested levels, clamped', () => {
    expect(permissionsForNewAccount(auth(null), 'user', { agents: 'read' })).toEqual({ agents: 'read' });
    expect(permissionsForNewAccount(auth(null), 'user', undefined)).toEqual({});
  });

  it('pins every service for a scoped token to the lower of the role default and the scope', () => {
    const out = permissionsForNewAccount(auth({ members: 'admin' }), 'user', undefined);
    expect(Object.keys(out).sort()).toEqual(RBAC_SERVICE_DEFINITIONS.map((s) => s.id).sort());
    expect(out.agents).toBe('none');
    expect(out.models).toBe('none');
    // `members` is an admin service: the role default for a member is none.
    expect(out.members).toBe('none');
  });

  it('keeps a requested level inside the scope', () => {
    const out = permissionsForNewAccount(auth({ agents: 'read', models: 'write' }), 'user', { agents: 'write', models: 'read' });
    expect(out.agents).toBe('read');
    expect(out.models).toBe('read');
    expect(out.prompts).toBe('none');
  });

  it('gives the role default where the scope allows it', () => {
    const out = permissionsForNewAccount(auth({ agents: 'admin' }), 'user', undefined);
    expect(out.agents).toBe('write');
  });

  describe('an owner narrowed after the token was made', () => {
    const rank = { none: 0, read: 1, write: 2, admin: 3 } as const;
    const narrowedAuth = (scope: Record<string, string> | null, agents: string) => ({
      user: { role: 'admin', email: 'a@x.com', servicePermissions: { agents } },
      tokenRecord: { servicePermissions: scope },
    }) as never;

    it.each(['none', 'read'].flatMap((level) => [
      ['scoped', level, undefined],
      ['scoped', level, { agents: 'write' }],
      ['unscoped', level, undefined],
      ['unscoped', level, { agents: 'write' }],
    ]))('%s token, owner agents=%s, request %j: the new account gets no more than the owner holds now', (kind, level, requested) => {
      const scope = kind === 'scoped' ? { members: 'admin', agents: 'write' } : null;
      const out = permissionsForNewAccount(narrowedAuth(scope, level as string), 'user', requested);
      const gate = resolveCurrentServicePermission({ role: 'user', servicePermissions: out } as never, 'agents');
      expect(rank[gate]).toBeLessThanOrEqual(rank[level as 'none' | 'read']);
      expect(out.agents).toBeDefined();
      expect(rank[out.agents!]).toBeLessThanOrEqual(rank[level as 'none' | 'read']);
    });

    it('leaves an unscoped invite on the role defaults where the owner holds enough', () => {
      expect(permissionsForNewAccount(narrowedAuth(null, 'none'), 'user', undefined)).toEqual({ agents: 'none' });
    });
  });
});
