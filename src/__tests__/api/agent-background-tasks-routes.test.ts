/**
 * GET /agents/:agentId/sessions/:sessionId/background-tasks — the background sub-agents a session started: found by
 * the session link in the run metadata (whatever agent each runs), named, and without content for a session that drew on
 * restricted knowledge.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/server/api/fastify-utils', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/server/api/fastify-utils')>();
    return {
        ...actual,
        requireProjectContextForRequest: vi.fn(),
        sendProjectContextError: vi.fn().mockReturnValue(null),
        authorizeResourceForRequest: vi.fn(async () => ({ allowed: true, source: 'engine', reasons: [], policyIds: [] })),
    };
});

vi.mock('@/lib/database', () => ({
    getDatabase: vi.fn(),
    runWithTenantScope: async (_tenantDbName: string, fn: (db: unknown) => unknown) => fn({ findRestrictedAgentConversations: async () => [], listAgentConversationMessages: async () => [] }),
}));

vi.mock('@/lib/services/agents', () => ({
    getAgentById: vi.fn(),
    getConversationById: vi.fn(),
    listConversations: vi.fn(),
}));

vi.mock('@/lib/services/agents/agentService', () => ({
    executePlaygroundChatLocal: vi.fn(),
    checkAgentModel: vi.fn(),
    AgentGuardrailBlockedError: class AgentGuardrailBlockedError extends Error {},
}));

vi.mock('@/lib/services/agents/agentRunService', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/services/agents/agentRunService')>();
    return { ...actual, listAgentRuns: vi.fn() };
});

vi.mock('@/lib/services/agents/agentBackgroundSubagents', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/services/agents/agentBackgroundSubagents')>();
    return { ...actual, reconcileBackgroundDeliveries: vi.fn(async () => undefined) };
});

import { requireProjectContextForRequest } from '@/server/api/fastify-utils';
import { backgroundRunMetadata, reconcileBackgroundDeliveries } from '@/lib/services/agents/agentBackgroundSubagents';
import { getDatabase } from '@/lib/database';
import { getAgentById, getConversationById } from '@/lib/services/agents';
import { listAgentRuns } from '@/lib/services/agents/agentRunService';
import { agentsApiPlugin } from '@/server/api/plugins/agents';
import { createFastifyApiTestApp, parseJsonBody } from '../helpers/fastify-api';

const mockFn = (fn: unknown) => fn as ReturnType<typeof vi.fn>;

const SESSION_CTX = {
    projectId: 'proj-1',
    user: { _id: 'user-1', role: 'user' },
    session: { tenantDbName: 'tenant_acme', tenantId: 'tenant-1', userId: 'user-1' },
};
const AGENT = { _id: 'agent-1', key: 'lead', name: 'Lead', status: 'active', projectId: 'proj-1', config: {} };
const FOREIGN_AGENT = { ...AGENT, _id: 'agent-9', projectId: 'proj-other' };
const CONVERSATION = { _id: 'conv-1', agentKey: 'lead', projectId: 'proj-1', createdBy: 'user-1', title: 'Research' };

const child = (over: Record<string, unknown> = {}) => ({
    _id: 'child-1',
    tenantId: 'tenant-1',
    projectId: 'proj-1',
    agentKey: 'research-agent',
    conversationId: 'child-conv',
    mode: 'background',
    status: 'running',
    channel: 'runs',
    userId: 'user-1',
    userMessage: 'Find three sources.',
    metadata: { bg_parent_conversation: 'conv-1', bg_name: 'researcher', bg_depth: '1' },
    createdAt: new Date('2026-11-19T12:00:00Z'),
    startedAt: new Date('2026-11-19T12:00:05Z'),
    ...over,
});

beforeEach(() => {
    vi.clearAllMocks();
    mockFn(requireProjectContextForRequest).mockResolvedValue(SESSION_CTX);
    mockFn(getDatabase).mockResolvedValue({});
    mockFn(getAgentById).mockImplementation(async (_db: string, id: string) =>
        (id === AGENT._id ? AGENT : id === FOREIGN_AGENT._id ? FOREIGN_AGENT : null));
    mockFn(getConversationById).mockResolvedValue(CONVERSATION);
});

const agentsApp = () => createFastifyApiTestApp(agentsApiPlugin);

describe('GET /agents/:agentId/sessions/:sessionId/background-tasks', () => {
    it('lists the children of the session at work and the finished ones of a turn that has not reported, across agents', async () => {
        /** A child the platform started for conv-1 in turn `group` (its sealed parent link). */
        const sealed = (name: string, group: string | undefined) => backgroundRunMetadata(
            null,
            { conversationId: 'conv-1', rootRunId: 'root', depth: 1, name, ...(group ? { group } : {}) },
            { tenantId: 'tenant-1', projectId: 'proj-1', userId: 'user-1' },
        );
        mockFn(listAgentRuns).mockResolvedValue([
            child({ metadata: sealed('researcher', 'g1') }),
            // finished, but its turn's other task still works: listed until the turn's results report together
            child({ _id: 'child-2', status: 'succeeded', completedAt: new Date(), createdAt: new Date('2026-11-19T12:00:10Z'), result: { output_text: 'Three sources.' }, metadata: sealed('writer', 'g1') }),
            // a finished child started before groups reported on its own: its result is in the transcript, not listed
            child({ _id: 'child-3', status: 'succeeded', completedAt: new Date(), metadata: sealed('old', undefined) }),
            // the link without the platform's seal is never listed
            child({ _id: 'child-4', metadata: { bg_parent_conversation: 'conv-1', bg_name: 'forged' } }),
        ]);
        const app = await agentsApp();
        const res = await app.inject({ method: 'GET', url: '/api/agents/agent-1/sessions/conv-1/background-tasks' });
        expect(res.statusCode).toBe(200);
        const body = parseJsonBody<{ tasks: Array<Record<string, unknown>> }>(res.body);
        expect(body.tasks.map((task) => task.name)).toEqual(['researcher', 'writer']);
        expect(body.tasks[0]).toMatchObject({ id: 'run_child-1', name: 'researcher', status: 'running', agent: 'research-agent', session_id: 'child-conv' });
        expect(body.tasks[1]).toMatchObject({ name: 'writer', status: 'succeeded' });
        // not narrowed to the session's own agent: a child runs another agent
        const filter = mockFn(listAgentRuns).mock.calls[0][1];
        expect(filter.metadata).toEqual({ bg_parent_conversation: 'conv-1' });
        expect(filter.agentKey).toBeUndefined();
    });

    it('hands the runs it read to the delivery reconcile (a result the inbox never got is written)', async () => {
        const runs = [child({ _id: 'child-3', status: 'succeeded', completedAt: new Date() })];
        mockFn(listAgentRuns).mockResolvedValue(runs);
        const app = await agentsApp();
        const res = await app.inject({ method: 'GET', url: '/api/agents/agent-1/sessions/conv-1/background-tasks' });
        expect(res.statusCode).toBe(200);
        expect(mockFn(reconcileBackgroundDeliveries)).toHaveBeenCalledTimes(1);
        expect(mockFn(reconcileBackgroundDeliveries).mock.calls[0][0]).toBe(runs);
    });

    it('404s for another project\'s agent and lists nothing', async () => {
        const app = await agentsApp();
        const res = await app.inject({ method: 'GET', url: '/api/agents/agent-9/sessions/conv-1/background-tasks' });
        expect(res.statusCode).toBe(404);
        expect(mockFn(listAgentRuns)).not.toHaveBeenCalled();
    });

    it('does not list a session the viewer may not see', async () => {
        mockFn(getConversationById).mockResolvedValue(null);
        const app = await agentsApp();
        const res = await app.inject({ method: 'GET', url: '/api/agents/agent-1/sessions/conv-x/background-tasks' });
        expect(res.statusCode).toBeGreaterThanOrEqual(400);
        expect(mockFn(listAgentRuns)).not.toHaveBeenCalled();
    });
});
