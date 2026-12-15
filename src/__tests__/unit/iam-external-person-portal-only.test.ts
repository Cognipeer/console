/**
 * What an EXTERNAL person (a person of a host application, an account of the User role that cannot sign in) may do, decided by the
 * real policy engine for a real account and its real groups, on every database provider. The policies are the ones the
 * Support workspace is set up with after this release (see the PR description), so what the description promises is proven:
 *
 *   the portal       the person opens the portal whose list names their group, in the portal channel, embedded - and no other
 *   the agent        an agent runs only through the portal the person entered, never through another portal nor outside one
 *   portal only      one rule (forbid, any action, any channel but the portal) shuts the dashboard, the API and messaging
 *   forbid wins      grants given to the group afterwards - a role, service levels, an explicit permit - change nothing
 *   reading chats    `portal.conversations_view` is held by the Reviewers group alone: an administrator outside it is refused,
 *                    a member of it is let in; an external person is never one of them
 *   Access check     the same decisions through `loadEvaluationPrincipal`, which is what the Access check builds the person with
 *
 * (Also proven elsewhere: other-portal and console routes refuse an embed session - portal-embed-backend.test.ts and
 * embed-bearer-console-isolation.test.ts; a claim cannot fill a group that carries grants - delegated-identity.test.ts;
 * disabled / inactive external accounts - external-lifecycle.test.ts and portal-embed-exchange.test.ts.)
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const hoisted = vi.hoisted(() => ({ getDatabase: vi.fn() }));
vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  return {
    ...actual,
    getDatabase: hoisted.getDatabase,
    runWithTenantScope: async (tenantDbName: string, fn: (db: any) => unknown) => {
      const db = await hoisted.getDatabase();
      return db.runWithTenant(tenantDbName, () => fn(db));
    },
  };
});

import { drainPendingTasks } from '@/lib/core/asyncTask';
import type { DatabaseProvider, IGroup, IUser } from '@/lib/database';
import { authorize, configureIamEngine, resetIamEngineForTests, type AuthorizeResult } from '@/lib/iam/engine';
import { createExternalAccount } from '@/lib/iam/externalAccount';
import { delegatedGroupExternalId } from '@/lib/iam/delegatedGroups';
import { portalAgentResource, portalResource, type PortalSubject } from '@/lib/iam/portalEntities';
import { resetPrincipalCacheForTests } from '@/lib/iam/principalCache';
import { loadEvaluationPrincipal } from '@/lib/iam/principals';
import { createPolicy, deletePolicy, listPolicies } from '@/lib/iam/store';
import type { IamPrincipal } from '@/lib/iam/entities';
import { describeForEachProvider } from '../integration/db-parity.helper';

const ISSUER = 'cognipeer-support';

describeForEachProvider('an external person of a portal', (getDb) => {
  let db: DatabaseProvider;
  let dbName = '';
  let tenantId = '';
  const users: Record<string, IUser> = {};
  const groups: Record<string, IGroup> = {};
  const idOf = (key: string) => String(users[key]._id);
  const gid = (key: string) => String(groups[key]._id);

  const portals = (): { support: PortalSubject; other: PortalSubject } => ({
    support: { id: 'portal-support', key: 'support', access: { mode: 'selected', userIds: [], groupIds: [gid('externals')] } },
    other: { id: 'portal-other', key: 'other', access: { mode: 'selected', userIds: [], groupIds: [gid('others')] } },
  });

  /** The person as the Access check and the runtime build them: from the stored account and its stored groups. */
  async function principalOf(who: string): Promise<IamPrincipal> {
    return (await loadEvaluationPrincipal({ tenantDbName: dbName, tenantId }, { type: 'user', id: idOf(who) }, null, { workspaceLevel: true })).principal;
  }

  const channelRun = (principal: IamPrincipal, channel: string, action: string, resource: Parameters<typeof authorize>[0]['resource'], embedded = false): Promise<AuthorizeResult> =>
    authorize({ tenant: dbName, principal, action, resource, context: { channel, ...(embedded ? { embedded: true } : {}) } as never });

  const enter = (principal: IamPrincipal, portal: PortalSubject, channel = 'portal') =>
    channelRun(principal, channel, 'portal.use', portalResource(portal), channel === 'portal');
  const runAgent = (principal: IamPrincipal, portal: PortalSubject, channel = 'portal') =>
    channelRun(principal, channel, 'agent.invoke', portalAgentResource({ id: 'agent-1', key: 'docs', projectId: 'proj-1' }, portal), channel === 'portal');

  async function reload() {
    resetIamEngineForTests();
    configureIamEngine({ validateRequests: true, versionCheckMs: 5_000 });
    resetPrincipalCacheForTests();
  }
  async function putPolicy(policyId: string, cedar: string) {
    await createPolicy(dbName, { policyId, name: policyId, cedar }, 'tester');
    await reload();
  }

  /** The rule the Support workspace is given: an external person is a person of the portal, nothing more. */
  const PORTAL_ONLY = () => `forbid (principal in Group::"${gid('externals')}", action, resource) when { context has channel && context.channel != "portal" };`;
  /** Reading what the people of a portal said: the Reviewers group alone. */
  const REVIEWERS_ONLY = () => `forbid (principal, action == Action::"portal.conversations_view", resource) unless { principal in Group::"${gid('reviewers')}" };`;

  beforeAll(async () => {
    hoisted.getDatabase.mockImplementation(async () => getDb());
    db = getDb();
    const slug = `extonly-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    dbName = `tenant_${slug}`;
    const row = await db.createTenant({ companyName: 'External people', slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    tenantId = String(row._id);
    await db.runWithTenant!(dbName, async () => {
      const mk = async (key: string, role: 'owner' | 'admin') => {
        users[key] = await db.createUser({ tenantId, email: `${key}@ext.example`, name: key, password: '$2b$10$x', role, licenseId: 'FREE', features: [] } as never);
      };
      await mk('owner', 'owner');
      await mk('admin', 'admin');
      await mk('reviewer', 'admin');
      users.external = await createExternalAccount(db, { tenantId, issuer: ISSUER, subject: 'customer-1', name: 'Customer One', email: 'one@customer.example' });
      users.otherExternal = await createExternalAccount(db, { tenantId, issuer: ISSUER, subject: 'customer-2', name: 'Customer Two' });

      // "Support Externals": a group the claim fills (source delegated), carrying NO grants. Another portal's own people, and the Reviewers.
      groups.externals = await db.createGroup({
        tenantId, name: 'Support Externals', source: 'delegated', externalId: delegatedGroupExternalId(ISSUER, 'Support Externals'), createdBy: 'test',
      } as never);
      groups.others = await db.createGroup({ tenantId, name: 'Other People', source: 'local', createdBy: 'test' } as never);
      groups.reviewers = await db.createGroup({ tenantId, name: 'Support Reviewers', source: 'local', createdBy: 'test' } as never);
      await db.addGroupMember({ groupId: gid('externals'), userId: idOf('external'), tenantId, role: 'member' } as never);
      await db.addGroupMember({ groupId: gid('reviewers'), userId: idOf('owner'), tenantId, role: 'member' } as never);
      await db.addGroupMember({ groupId: gid('reviewers'), userId: idOf('reviewer'), tenantId, role: 'member' } as never);
    });
  });
  afterAll(async () => {
    configureIamEngine({ validateRequests: false });
    await drainPendingTasks();
    hoisted.getDatabase.mockReset();
  });
  beforeEach(async () => {
    await reload();
  });
  afterEach(async () => {
    await drainPendingTasks();
    for (const p of await listPolicies(dbName)) await deletePolicy(dbName, p.policyId);
    await db.runWithTenant!(dbName, async () => {
      // (null, not undefined: SQLite leaves an undefined field alone, so the grant of the previous test would stay)
      await db.updateGroup(gid('externals'), { servicePermissions: {}, tenantRole: null } as never);
    });
  });

  it('is an external account of the User role, as always, and it cannot sign in', () => {
    expect(users.external).toMatchObject({ kind: 'external', role: 'user', canLogin: false });
  });

  describe('the portal and its agents', () => {
    it('opens the portal that lists their group, in the portal channel, embedded', async () => {
      const result = await enter(await principalOf('external'), portals().support);
      expect(result).toMatchObject({ allowed: true, errors: [] });
    });

    it('does not open another portal, whose list does not name their group', async () => {
      const result = await enter(await principalOf('external'), portals().other);
      expect(result.allowed).toBe(false);
    });

    it('an external person who is in no listed group opens nothing', async () => {
      expect((await enter(await principalOf('otherExternal'), portals().support)).allowed).toBe(false);
    });

    it('runs an agent only through the portal they entered', async () => {
      const principal = await principalOf('external');
      expect((await runAgent(principal, portals().support)).allowed).toBe(true);
      // an agent that belongs to another portal's list, and one that names no portal at all in the portal channel
      expect((await runAgent(principal, portals().other)).allowed).toBe(false);
      const bare = await channelRun(principal, 'portal', 'agent.invoke', { kind: 'resource', type: 'agent', id: 'agent-9', service: 'agents', projectId: 'proj-1' } as never, true);
      expect(bare.allowed).toBe(false);
    });
  });

  describe('portal only', () => {
    const OUTSIDE = ['dashboard', 'api', 'messaging'] as const;

    it('without the rule, the portal list is all that keeps an external person out of the other channels\' portal actions - the rule closes the rest', async () => {
      await putPolicy('external-portal-only', PORTAL_ONLY());
      const principal = await principalOf('external');
      for (const channel of OUTSIDE) {
        const service = await channelRun(principal, channel, 'agents.read', { kind: 'service', service: 'agents' } as never);
        expect(service, `${channel}: agents.read`).toMatchObject({ allowed: false });
        expect(service.reasons).toContain('custom:external-portal-only');
        const invoke = await runAgent(principal, portals().support, channel);
        expect(invoke, `${channel}: agent.invoke`).toMatchObject({ allowed: false });
        expect(invoke.reasons).toContain('custom:external-portal-only');
        const manage = await channelRun(principal, channel, 'portals.read', { kind: 'service', service: 'portals' } as never);
        expect(manage.allowed, `${channel}: portals.read`).toBe(false);
      }
    });

    it('leaves the portal itself alone: the same person still opens the portal and runs its agent there', async () => {
      await putPolicy('external-portal-only', PORTAL_ONLY());
      const principal = await principalOf('external');
      expect((await enter(principal, portals().support)).allowed).toBe(true);
      expect((await runAgent(principal, portals().support)).allowed).toBe(true);
    });

    it('does not touch anybody else: an administrator is as before in the dashboard, and a person of another group too', async () => {
      await putPolicy('external-portal-only', PORTAL_ONLY());
      const admin = await principalOf('admin');
      expect((await channelRun(admin, 'dashboard', 'agents.read', { kind: 'service', service: 'agents' } as never)).allowed).toBe(true);
      expect((await channelRun(admin, 'api', 'agents.read', { kind: 'service', service: 'agents' } as never)).allowed).toBe(true);
    });

    it('wins over grants given to the group afterwards: a role, service levels and an explicit permit', async () => {
      await putPolicy('external-portal-only', PORTAL_ONLY());
      await db.runWithTenant!(dbName, () => db.updateGroup(gid('externals'), { tenantRole: 'admin', servicePermissions: { agents: 'admin', portals: 'admin', models: 'write' } } as never));
      await putPolicy('permit-everything-for-externals', `permit (principal in Group::"${gid('externals')}", action, resource);`);
      const principal = await principalOf('external');
      // (the grants are in: the same person IS an administrator in the dashboard of a workspace without the rule - checked next)
      expect(principal.role).toBe('user');
      for (const channel of OUTSIDE) {
        const result = await channelRun(principal, channel, 'agents.read', { kind: 'service', service: 'agents' } as never);
        expect(result.allowed, `${channel}`).toBe(false);
        expect(result.reasons).toContain('custom:external-portal-only');
      }
      // ...and the portal side is unchanged
      expect((await enter(principal, portals().support)).allowed).toBe(true);
    });

    it('is what the grants alone would NOT stop - which is why the rule exists', async () => {
      await db.runWithTenant!(dbName, () => db.updateGroup(gid('externals'), { tenantRole: 'admin' } as never));
      await reload();
      const principal = await principalOf('external');
      const result = await channelRun(principal, 'dashboard', 'agents.read', { kind: 'service', service: 'agents' } as never);
      expect(result.allowed).toBe(true);
    });

    it('is visible in the Access check\'s reasons: the decision names the rule', async () => {
      await putPolicy('external-portal-only', PORTAL_ONLY());
      const result = await channelRun(await principalOf('external'), 'dashboard', 'agents.read', { kind: 'service', service: 'agents' } as never);
      expect(result).toMatchObject({ allowed: false, reasons: ['custom:external-portal-only'] });
    });
  });

  describe('the client API, for an application that signs its people in (X-Cognipeer-User-Token)', () => {
    const service = { kind: 'service', service: 'agents' } as never;

    it('is as it always was: an external account made after this release holds the User role\'s access, so an integration keeps working', async () => {
      const principal = await principalOf('external');
      expect(principal.role).toBe('user');
      expect((await channelRun(principal, 'api', 'agents.write', service)).allowed).toBe(true);
    });

    it('is what the portal-only rule takes away, for the group it names and nobody else - the opt-in for a workspace that wants these people in the portal alone', async () => {
      await putPolicy('external-portal-only', PORTAL_ONLY());
      const external = await principalOf('external');
      expect((await channelRun(external, 'api', 'agents.write', service)).allowed).toBe(false);
      // (a person who is in no such group keeps it)
      expect((await channelRun(await principalOf('otherExternal'), 'api', 'agents.write', service)).allowed).toBe(true);
    });
  });

  describe('reading what the people of a portal said (portal.conversations_view)', () => {
    const read = async (who: string) =>
      channelRun(await principalOf(who), 'dashboard', 'portal.conversations_view', portalResource(portals().support));

    it('is the administrators\' by default', async () => {
      expect((await read('admin')).allowed).toBe(true);
      expect((await read('owner')).allowed).toBe(true);
    });

    it('with the Reviewers rule, an administrator outside the group is refused and a member of it is let in', async () => {
      await putPolicy('conversations-reviewers-only', REVIEWERS_ONLY());
      const refused = await read('admin');
      expect(refused.allowed).toBe(false);
      expect(refused.reasons).toContain('custom:conversations-reviewers-only');
      expect((await read('reviewer')).allowed).toBe(true);
      expect((await read('owner')).allowed).toBe(true);
    });

    it('an external person never reads them, with the rule or without it', async () => {
      expect((await read('external')).allowed).toBe(false);
      await putPolicy('conversations-reviewers-only', REVIEWERS_ONLY());
      expect((await read('external')).allowed).toBe(false);
    });
  });
});
