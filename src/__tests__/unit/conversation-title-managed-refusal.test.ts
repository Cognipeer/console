/**
 * The managed-model side of this change: a managed provider's refusal reaches the title service as the gateway's sanitized
 * error (`Managed model provider request failed.` with the upstream status, nothing of its text). That error, as a
 * managed model refusing the title request produces it, gets the one plain retry; the same error with an outage
 * status, the gateway's content-filter tag or the credit refusal does not.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UpstreamRequestError } from '@/lib/providers/contracts/upstreamError';

const hoisted = vi.hoisted(() => ({
  invoke: vi.fn(),
  build: vi.fn(),
}));

vi.mock('@/lib/services/agents/agentService', () => ({ buildAgentChatModel: hoisted.build }));
vi.mock('@/lib/services/models/modelService', () => ({
  getModelByKey: async () => ({ key: 'platform.gpt-6.1', providerKey: 'platform', providerDriver: 'platform', modelId: 'gpt-6.1', category: 'llm', settings: {} }),
}));
vi.mock('@/lib/services/agents/agentSpendLimits', () => ({
  resolveAgentSpendScope: vi.fn().mockResolvedValue(undefined),
  assertAgentSpendAllowed: vi.fn().mockResolvedValue(undefined),
  agentSpendSettler: vi.fn().mockReturnValue(vi.fn()),
}));
vi.mock('@/lib/services/agents/agentRunService', () => ({ runWithTenantDb: vi.fn() }));

import { generateConversationTitle } from '@/lib/services/agents/conversationTitle';

const input = {
  tenantDbName: 'tenant_x', tenantId: 't', projectId: 'p', modelKey: 'platform.gpt-6.1',
  exchange: { user: 'Hi, can you search the internet?', assistant: '' },
};

const managedFailure = (status: number, code?: string) => {
  const error = new UpstreamRequestError('Managed model provider request failed.', status);
  if (code) (error as UpstreamRequestError & { code?: string }).code = code;
  return error;
};

beforeEach(() => {
  vi.clearAllMocks();
  // (queued answers of one case never reach the next)
  hoisted.invoke.mockReset();
  hoisted.build.mockImplementation(async () => ({ model: {}, chatModel: { invoke: hoisted.invoke } }));
});

describe('a managed model refusing the title request', () => {
  it('the sanitized 400 is asked again once, without the title settings', async () => {
    hoisted.invoke.mockRejectedValueOnce(managedFailure(400)).mockResolvedValueOnce({ content: 'İnternet araması' });

    expect(await generateConversationTitle(input)).toBe('İnternet araması');

    expect(hoisted.build).toHaveBeenCalledTimes(2);
    const [first, second] = hoisted.build.mock.calls;
    expect(first[4]).toEqual({ max_tokens: 40, temperature: 0.2 });
    expect(second[4]).toEqual({});
    // No reasoning override on the second: the model's own default, as on the agent's turns.
    expect(second[5]).toBeUndefined();
    // Same route and purpose: both are title usage of the same person.
    expect(second[7]).toMatchObject({ route: 'agent.title', purpose: 'title' });
    expect(hoisted.invoke.mock.calls[1][0]).toEqual(hoisted.invoke.mock.calls[0][0]);
  });

  it.each([
    ['an outage (502)', managedFailure(502)],
    ['a filtered message (400 tagged content_filter)', managedFailure(400, 'content_filter')],
  ])('%s is not retried', async (_label, failure) => {
    hoisted.invoke.mockRejectedValue(failure);
    expect(await generateConversationTitle(input)).toBeNull();
    expect(hoisted.invoke).toHaveBeenCalledTimes(1);
  });
});
