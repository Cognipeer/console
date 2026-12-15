/**
 * A flow's hidden agent is changed through the flow (flows write), never by an agent import: like a person's
 * own agent it is not an import target, and its key is taken. Nothing is written (the fake has no write methods:
 * reaching one would fail with a TypeError, not a manifest error).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = {
  switchToTenant: vi.fn(),
  findAgentByKey: vi.fn(),
  findSkillByKey: vi.fn(async () => null),
  findPromptByKey: vi.fn(async () => null),
  findMcpServerByKey: vi.fn(async () => null),
  findToolByKey: vi.fn(async () => null),
  findModelByKey: vi.fn(async () => ({ key: 'gpt' })),
};
vi.mock('@/lib/database', () => ({
  getDatabase: vi.fn(async () => db),
  runWithTenantScope: vi.fn(async (_name: string, fn: (d: typeof db) => unknown) => fn(db)),
}));

import { applyAgentManifest, AgentManifestError, findImportTarget, manifestErrorStatus } from '@/lib/services/agents/agentManifest';

const manifest = {
  apiVersion: 'cognipeer.console/v1',
  kind: 'Agent',
  metadata: { key: 'flow-invoice-node3', name: 'Step', exportedAt: '2026-10-18T00:00:00Z' },
  spec: { modelKey: 'gpt' },
  dependencies: [],
} as never;
const opts = { canNameBucket: async () => ({ allowed: true }) } as never;
const flowAgent = {
  _id: 'fa', key: 'flow-invoice-node3',
  owner: { kind: 'flow', flowId: 'f1', nodeKey: 'node3' },
  config: { systemPrompt: 'Flow step' },
};

beforeEach(() => vi.clearAllMocks());

describe('a flow-owned agent is not an import target', () => {
  it('findImportTarget returns no agent for it, and reports the key as taken', async () => {
    db.findAgentByKey.mockResolvedValue(flowAgent);
    expect(await findImportTarget(db as never, 'flow-invoice-node3', 'p1')).toEqual({ agent: null, taken: true });
  });

  it('an ordinary agent is still found', async () => {
    db.findAgentByKey.mockResolvedValue({ _id: 'a', key: 'support' });
    const found = await findImportTarget(db as never, 'support', 'p1');
    expect(found.agent).toMatchObject({ _id: 'a' });
  });

  it('every import mode refuses to overwrite it and writes nothing', async () => {
    db.findAgentByKey.mockResolvedValue(flowAgent);
    for (const [mode, status] of [['update', 404], ['upsert', 409], ['create', 409]] as const) {
      const error = await applyAgentManifest('t', 't1', 'p1', 'u1', manifest, { ...(opts as object), mode } as never).catch((e) => e);
      expect(error).toBeInstanceOf(AgentManifestError);
      expect(manifestErrorStatus(error)).toBe(status);
      expect(error.message).not.toContain('Flow step');
    }
  });
});
