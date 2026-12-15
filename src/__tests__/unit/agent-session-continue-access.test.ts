/**
 * `decideSessionAccess`, the one place that answers "may this person touch somebody else's session":
 *
 *   view      asks `agent.session_view_others`
 *   manage    asks `agent.session_manage_others`
 *   continue  asks `agent.session_manage_others`, then `agent.session_view_others` - a new turn is answered by a
 *             model that has read the whole session, and the answer goes back to the sender
 *
 * The person who started the session is never asked. Whatever the engine cannot decide is a 503, never an allow.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';

const hoisted = vi.hoisted(() => ({ authorize: vi.fn(), ragAdmin: vi.fn() }));

vi.mock('@/server/api/fastify-utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/api/fastify-utils')>();
  return { ...actual, authorizeResourceForRequest: hoisted.authorize, serviceActionAllowedForRequest: hoisted.ragAdmin };
});
// The restricted-knowledge reader looks the knowledge base up (admin exception); only that lookup is faked.
vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  return { ...actual, runWithTenantScope: async (_name: string, fn: (db: unknown) => unknown) => fn({ findRagModuleByKey: async () => ({ access: { enabled: true } }), findAgentByKey: async () => ({ _id: 'agent-1', key: 'support' }) }) };
});

import { RbacAuthorizationError } from '@/server/api/fastify-utils';
import { approvalAuthorizerFor } from '@/server/api/plugins/agent-approval-authz';
import { DEVICE_CONTENT_TAG } from '@/lib/services/rag/access/exposure';
import {
  SESSION_DEVICE_CONTENT_MESSAGE,
  SESSION_RESTRICTED_MESSAGE,
  decideSessionAccess,
  refuseTracingSession,
  restrictedSessionMessage,
  sessionRefusalMessage,
  type SessionNeed,
} from '@/server/api/plugins/agent-session-access';

const request = {} as FastifyRequest;
const conversation = { agentKey: 'support', projectId: 'p1', createdBy: 'starter' };
const actor = { tenantDbName: 'tenant_x', projectId: 'p1', userId: 'other' };
const agent = { _id: 'agent-1', key: 'support' };

/** The engine answers per action; anything unlisted is allowed. */
function engine(answers: Record<string, 'allow' | 'deny' | 'down'>) {
  hoisted.authorize.mockImplementation(async (_req: unknown, input: { action: string }) => {
    const answer = answers[input.action] ?? 'allow';
    if (answer === 'down') {
      throw new RbacAuthorizationError('authorization unavailable', 503, { decisionId: 'dec-down', code: 'authorization_unavailable' });
    }
    return answer === 'allow' ? { allowed: true } : { allowed: false, decisionId: `dec-${input.action}` };
  });
}
const decide = (need: SessionNeed, createdBy = conversation.createdBy) =>
  decideSessionAccess(request, { ...conversation, createdBy }, { need, agent, actor });
const asked = () => hoisted.authorize.mock.calls.map(([, input]) => (input as { action: string }).action);

beforeEach(() => {
  hoisted.authorize.mockReset();
  engine({});
});

describe('decideSessionAccess', () => {
  it('asks the person who did not start the session for the action of the need, and nothing else', async () => {
    await expect(decide('view')).resolves.toMatchObject({ ok: true, owner: false });
    expect(asked()).toEqual(['agent.session_view_others']);
    hoisted.authorize.mockClear();
    await expect(decide('manage')).resolves.toMatchObject({ ok: true, owner: false });
    expect(asked()).toEqual(['agent.session_manage_others']);
  });

  it('never asks the person who started it', async () => {
    for (const need of ['view', 'manage', 'continue'] as const) {
      await expect(decide(need, 'other')).resolves.toMatchObject({ ok: true, owner: true });
    }
    expect(hoisted.authorize).not.toHaveBeenCalled();
  });

  describe('continue', () => {
    it('is granted only when both actions are', async () => {
      await expect(decide('continue')).resolves.toMatchObject({ ok: true });
      expect(asked()).toEqual(['agent.session_manage_others', 'agent.session_view_others']);
    });

    it('is refused as VIEWING when a rule stops viewing, though changing is allowed - the content would come back in the reply', async () => {
      engine({ 'agent.session_view_others': 'deny' });
      await expect(decide('continue')).resolves.toMatchObject({ ok: false, status: 403, reason: 'forbidden', need: 'view', decisionId: 'dec-agent.session_view_others' });
    });

    it('is refused as CHANGING when a rule stops changing, without asking about viewing', async () => {
      engine({ 'agent.session_manage_others': 'deny' });
      await expect(decide('continue')).resolves.toMatchObject({ ok: false, status: 403, need: 'manage', decisionId: 'dec-agent.session_manage_others' });
      expect(asked()).toEqual(['agent.session_manage_others']);
    });

    it('is a 503 when the engine cannot decide either half - never an allow', async () => {
      engine({ 'agent.session_view_others': 'down' });
      await expect(decide('continue')).resolves.toMatchObject({ ok: false, status: 503, reason: 'unavailable', need: 'view' });
      engine({ 'agent.session_manage_others': 'down' });
      await expect(decide('continue')).resolves.toMatchObject({ ok: false, status: 503, reason: 'unavailable', need: 'manage' });
    });
  });

  it('the other changes (manage) stay independent of viewing: a rule that stops viewing does not stop them', async () => {
    engine({ 'agent.session_view_others': 'deny' });
    await expect(decide('manage')).resolves.toMatchObject({ ok: true });
    expect(asked()).toEqual(['agent.session_manage_others']);
  });

  it('reading stays independent of changing', async () => {
    engine({ 'agent.session_manage_others': 'deny' });
    await expect(decide('view')).resolves.toMatchObject({ ok: true });
  });
});

describe('a session that holds content from its owner\'s own device', () => {
  const device = { ...conversation, kbRestricted: [DEVICE_CONTENT_TAG] };
  const deviceAndKb = { ...conversation, kbRestricted: ['p1:handbook', DEVICE_CONTENT_TAG] };
  const kbOnly = { ...conversation, kbRestricted: ['p1:handbook'] };
  const decideFor = (c: typeof device, need: SessionNeed, userId = actor.userId) =>
    decideSessionAccess({} as FastifyRequest, c, { need, agent, actor: { ...actor, userId } });

  beforeEach(() => {
    hoisted.ragAdmin.mockReset();
    // The viewer administers every knowledge base: the exception that opens a knowledge-base-restricted session.
    hoisted.ragAdmin.mockResolvedValue(true);
  });

  it('is refused to anyone but its owner with the device message, even to an administrator of a knowledge base it also names', async () => {
    for (const need of ['view', 'manage', 'continue'] as const) {
      for (const c of [device, deviceAndKb]) {
        const refusal = await decideFor(c, need);
        expect(refusal).toMatchObject({ ok: false, status: 403, reason: 'restricted', device: true });
        expect(sessionRefusalMessage(refusal as Parameters<typeof sessionRefusalMessage>[0])).toBe(SESSION_DEVICE_CONTENT_MESSAGE);
      }
    }
  });

  it('lets its owner in, and still lets a knowledge base administrator into a session with no device content (no device flag)', async () => {
    await expect(decideFor(device, 'view', 'starter')).resolves.toMatchObject({ ok: true, owner: true });
    await expect(decideFor(kbOnly, 'view')).resolves.toMatchObject({ ok: true, owner: false });
    hoisted.ragAdmin.mockResolvedValue(false);
    const refusal = await decideFor(kbOnly, 'view');
    expect(refusal).toMatchObject({ ok: false, status: 403, reason: 'restricted' });
    expect('device' in refusal).toBe(false);
    expect(sessionRefusalMessage(refusal as Parameters<typeof sessionRefusalMessage>[0])).toBe(SESSION_RESTRICTED_MESSAGE);
  });

  it('gives the device message for device marks and the knowledge message otherwise', () => {
    expect(restrictedSessionMessage([DEVICE_CONTENT_TAG])).toBe(SESSION_DEVICE_CONTENT_MESSAGE);
    expect(restrictedSessionMessage(['p1:handbook', DEVICE_CONTENT_TAG])).toBe(SESSION_DEVICE_CONTENT_MESSAGE);
    expect(restrictedSessionMessage(['p1:handbook'])).toBe(SESSION_RESTRICTED_MESSAGE);
  });

  it('is refused to somebody who answers its open request, with the device message (approval and question alike)', async () => {
    // An API token call stands in for the signed-in viewer: the caller is 'other', never the owner.
    const asToken = () => ({ apiTokenContext: { tenantDbName: 'tenant_x', projectId: 'p1', tokenRecord: { userId: 'other' } } }) as unknown as FastifyRequest;
    const ask = (kind: 'tool_approval' | 'user_question', kbRestricted: string[]) =>
      approvalAuthorizerFor(asToken(), 'tenant_x')({
        conversation: { _id: 'c1', agentKey: 'support', projectId: 'p1', createdBy: 'starter', kbRestricted } as never,
        action: { _id: 'a1', agentKey: 'support', projectId: 'p1', createdBy: 'starter', kind },
        approvers: undefined as never,
      });
    for (const kind of ['tool_approval', 'user_question'] as const) {
      expect(await ask(kind, [DEVICE_CONTENT_TAG]), kind).toMatchObject({ allowed: false, restricted: true, message: SESSION_DEVICE_CONTENT_MESSAGE });
      expect(await ask(kind, ['p1:handbook']), kind).toMatchObject({ allowed: false, restricted: true, message: SESSION_RESTRICTED_MESSAGE });
    }
  });

  it('a trace marked with it is read only by the person it was made for', async () => {
    const trace = { userId: 'starter', kbRestricted: [DEVICE_CONTENT_TAG] };
    const refusal = await refuseTracingSession({} as FastifyRequest, trace, { actor });
    expect(refusal).toMatchObject({ ok: false, status: 403, reason: 'restricted', device: true });
    expect(await refuseTracingSession({} as FastifyRequest, trace, { actor: { ...actor, userId: 'starter' } })).toBeNull();
    const kbTrace = { userId: 'starter', kbRestricted: ['p1:handbook'] };
    expect(await refuseTracingSession({} as FastifyRequest, kbTrace, { actor }), 'a knowledge base administrator reads it').toBeNull();
  });
});
