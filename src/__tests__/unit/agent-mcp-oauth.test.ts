/**
 * "Connect your account" (lib/services/agents/agentMcpOAuth.ts): when an MCP call that needs the person's own OAuth
 * account pauses, which pending action it becomes, what an answer may say, and - with the REAL agent SDK - that a
 * connected answer runs the same call again while a declined or timed-out one hands the model an error result.
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createSmartAgent, createTool, type Message } from '@cognipeer/agent-sdk';
import {
    MCP_OAUTH_NOT_CONNECTED_MESSAGE,
    MCP_OAUTH_TIMED_OUT_MESSAGE,
    isSubagentPendingEntry,
    mcpOAuthPauseRequestOf,
    mcpOAuthPendingMeta,
    mcpOAuthRequestOf,
    mcpOAuthSubagentAnswer,
    parseMcpOAuthAnswer,
    pauseForMcpOAuth,
    resolveMcpOAuthState,
} from '@/lib/services/agents/agentMcpOAuth';
import { collectPauseEntries } from '@/lib/services/agents/agentPendingActions';
import { McpOAuthRequiredError, McpUpstreamError } from '@/lib/services/mcp/errors';

const SERVER = { _id: 'srv-1', key: 'crm', name: 'CRM' };
const required = (ownerType: 'user' | 'tenant', reason: 'not_connected' | 'needs_reauth' | 'no_person') =>
    new McpOAuthRequiredError({ serverId: 'srv-1', serverKey: 'crm', serverName: 'CRM', ownerType, reason });
const person = (source: string, userId: string | null = 'u-1') => ({ source, ...(userId ? { userId } : {}) }) as never;

describe('when a failed MCP call pauses for a sign-in', () => {
    it('for the person\'s own connection that a sign-in fixes, in front of the person', () => {
        for (const source of ['portal', 'playground', 'console']) {
            expect(mcpOAuthPauseRequestOf(required('user', 'not_connected'), SERVER, person(source)))
                .toEqual({ serverId: 'srv-1', serverKey: 'crm', serverName: 'CRM', reason: 'not_connected', userId: 'u-1' });
        }
        expect(mcpOAuthPauseRequestOf(required('user', 'needs_reauth'), SERVER, person('portal'))?.reason).toBe('needs_reauth');
        // Routed: only the message came back.
        expect(mcpOAuthPauseRequestOf(new Error(required('user', 'not_connected').message), SERVER, person('portal'))?.reason).toBe('not_connected');
    });

    it('never where nobody can be asked, for a shared connection, a refusal, or another error', () => {
        expect(mcpOAuthPauseRequestOf(required('user', 'not_connected'), SERVER, person('api'))).toBeNull();
        expect(mcpOAuthPauseRequestOf(required('user', 'not_connected'), SERVER, person('trigger'))).toBeNull();
        expect(mcpOAuthPauseRequestOf(required('user', 'not_connected'), SERVER, person('portal', null))).toBeNull();
        expect(mcpOAuthPauseRequestOf(required('user', 'not_connected'), SERVER, undefined)).toBeNull();
        expect(mcpOAuthPauseRequestOf(required('tenant', 'not_connected'), SERVER, person('portal'))).toBeNull();
        expect(mcpOAuthPauseRequestOf(required('user', 'no_person'), SERVER, person('portal'))).toBeNull();
        expect(mcpOAuthPauseRequestOf(new McpUpstreamError('Upstream API error (500)', 500), SERVER, person('portal'))).toBeNull();
        expect(mcpOAuthPauseRequestOf(required('user', 'not_connected'), { key: 'crm', name: 'CRM' }, person('portal'))).toBeNull();
    });
});

describe('the pending action of a sign-in', () => {
    it('is an mcp_oauth action whose args are the card\'s: the server and why, not the person or the call\'s arguments', () => {
        const ref: Record<string, unknown> = {};
        pauseForMcpOAuth(ref, { serverId: 'srv-1', serverKey: 'crm', serverName: 'CRM', reason: 'not_connected', userId: 'u-1' }, { toolName: 'crm_lookup', toolCallId: 'c1' });
        const entries = collectPauseEntries({ messages: [], pendingUserQuestions: ref.pendingUserQuestions } as never);
        expect(entries).toEqual([{
            kind: 'mcp_oauth',
            sdkId: expect.any(String),
            toolCallId: 'c1',
            toolName: 'crm_lookup',
            args: { serverId: 'srv-1', serverKey: 'crm', serverName: 'CRM', reason: 'not_connected' },
        }]);
        expect(mcpOAuthRequestOf({ kind: 'mcp_oauth', args: entries[0].args })).toEqual(entries[0].args);
        expect(mcpOAuthRequestOf({ kind: 'client_tool', args: entries[0].args })).toBeNull();
        expect(mcpOAuthRequestOf({ kind: 'mcp_oauth', args: { serverKey: 'crm' } })).toBeNull();
    });

    it('takes "connected" or "cancelled", and nothing else', () => {
        expect(parseMcpOAuthAnswer({ connected: true })).toEqual({ ok: true, resolution: { connected: true } });
        expect(parseMcpOAuthAnswer({ cancelled: true })).toEqual({ ok: true, resolution: { connected: false, cancelled: true } });
        expect(parseMcpOAuthAnswer({}).ok).toBe(false);
        expect(parseMcpOAuthAnswer({ connected: 'yes' }).ok).toBe(false);
        expect(parseMcpOAuthAnswer({ connected: true, cancelled: true }).ok).toBe(false);
        expect(parseMcpOAuthAnswer({ connected: false }).ok).toBe(false);
    });
});

// ── The real SDK: pause, then go on ─────────────────────────────────────────

const toolCall = (id: string, name: string, args: Record<string, unknown>) => ({
    id,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) },
});

/** The model calls `crm_lookup` once, then answers with what the tool said. */
function scriptedModel() {
    const calls: Message[][] = [];
    return {
        calls,
        modelName: 'scripted-model',
        bindTools() {
            return this;
        },
        async invoke(messages: Message[]) {
            calls.push(messages);
            const toolMessage = [...messages].reverse().find((m) => m.role === 'tool');
            if (!toolMessage) return { role: 'assistant', content: '', tool_calls: [toolCall('c1', 'crm_lookup', { q: 'open deals' })] };
            return { role: 'assistant', content: `Answer: ${String(toolMessage.content)}` };
        },
    };
}

/** A tool that pauses like an MCP tool until the person "connected"; counts its runs. */
function crmTool(state: { connected: boolean; runs: number }) {
    const stateRef: Record<string, unknown> = {};
    const tool = createTool({
        name: 'crm_lookup',
        description: 'Look something up in the CRM',
        schema: z.object({ q: z.string() }),
        func: async (_args: { q: string }, context?: { toolCallId?: string }) => {
            state.runs += 1;
            if (!state.connected) {
                return pauseForMcpOAuth(
                    stateRef,
                    { serverId: 'srv-1', serverKey: 'crm', serverName: 'CRM', reason: 'not_connected', userId: 'u-1' },
                    { toolName: 'crm_lookup', ...(context?.toolCallId ? { toolCallId: context.toolCallId } : {}) },
                );
            }
            return '3 open deals';
        },
    });
    return Object.assign(tool, { _stateRef: stateRef });
}

async function pausedRun(calls: { connected: boolean; runs: number }) {
    const model = scriptedModel();
    const agent = createSmartAgent({ name: 'sales', model: model as never, tools: [crmTool(calls)] });
    const result = await agent.invoke({ messages: [{ role: 'user', content: 'How many open deals?' }] } as never);
    const state = result.state!;
    const entry = (state.pendingUserQuestions ?? []).find((e) => e.status === 'pending');
    return { agent, model, state, entry: entry! };
}

async function invoke(agent: Awaited<ReturnType<typeof pausedRun>>['agent'], state: unknown) {
    const done = await agent.invoke(state as never);
    return { content: done.content, state: done.state! };
}

describe('a sign-in pause with the real agent SDK', () => {
    it('stops the turn on the call, with the sign-in waiting', async () => {
        const calls = { connected: false, runs: 0 };
        const { state, entry } = await pausedRun(calls);
        expect(calls.runs).toBe(1);
        expect(state.ctx?.__awaitingUserQuestion).toMatchObject({ toolCallId: 'c1' });
        expect(entry).toMatchObject({ toolCallId: 'c1', metadata: { mcpOAuth: { serverId: 'srv-1', toolName: 'crm_lookup' } } });
        expect(collectPauseEntries(state).map((e) => e.kind)).toEqual(['mcp_oauth']);
    });

    it('runs the same call again once the person connected, and the model reads its real result', async () => {
        const calls = { connected: false, runs: 0 };
        const { agent, model, state, entry } = await pausedRun(calls);
        calls.connected = true;
        const resumed = resolveMcpOAuthState(state, { sdkId: entry.id, resolution: { connected: true }, answeredBy: 'u-1' });
        expect(resumed.pendingUserQuestions).toEqual([]);
        expect(resumed.ctx?.__resumeStage).toBe('tools');
        // The state handed in is not changed.
        expect(state.pendingUserQuestions).toHaveLength(1);

        const done = await invoke(agent, resumed);
        expect(calls.runs).toBe(2);
        const toolMessages = (done.state.messages ?? []).filter((m) => m.role === 'tool');
        expect(toolMessages).toEqual([expect.objectContaining({ tool_call_id: 'c1', content: '3 open deals' })]);
        expect(done.content).toBe('Answer: 3 open deals');
        expect(done.state.ctx?.__awaitingUserQuestion).toBeUndefined();
        expect(model.calls.length).toBe(2);
    });

    it('pauses again when the call still finds no connection', async () => {
        const calls = { connected: false, runs: 0 };
        const { agent, state, entry } = await pausedRun(calls);
        const again = await invoke(agent, resolveMcpOAuthState(state, { sdkId: entry.id, resolution: { connected: true } }));
        expect(calls.runs).toBe(2);
        const open = (again.state.pendingUserQuestions ?? []).filter((e) => e.status === 'pending');
        expect(open).toHaveLength(1);
        expect(open[0].id).not.toBe(entry.id);
        expect(again.state.ctx?.__awaitingUserQuestion).toMatchObject({ toolCallId: 'c1' });
    });

    it('gives the model an error result when the person gave up, or did not connect in time, and never runs the call', async () => {
        for (const [resolution, text] of [
            [{ connected: false, cancelled: true }, MCP_OAUTH_NOT_CONNECTED_MESSAGE],
            [{ connected: false, timedOut: true }, MCP_OAUTH_TIMED_OUT_MESSAGE],
        ] as const) {
            const calls = { connected: false, runs: 0 };
            const { agent, state, entry } = await pausedRun(calls);
            const declined = resolveMcpOAuthState(state, { sdkId: entry.id, resolution });
            expect(declined.toolHistory?.at(-1)).toMatchObject({ toolName: 'crm_lookup', tool_call_id: 'c1', status: 'error' });
            const done = await invoke(agent, declined);
            expect(calls.runs).toBe(1);
            expect(done.content).toBe(`Answer: Error executing tool: ${text}`);
        }
    });

    it('refuses an entry that is not there, not a sign-in, or answered already', async () => {
        const { state, entry } = await pausedRun({ connected: false, runs: 0 });
        expect(() => resolveMcpOAuthState(state, { sdkId: 'nope', resolution: { connected: true } })).toThrow(/not found/);
        const question = { ...state, pendingUserQuestions: [{ ...entry, metadata: {} }] };
        expect(() => resolveMcpOAuthState(question as never, { sdkId: entry.id, resolution: { connected: true } })).toThrow(/not an MCP sign-in/);
        const answered = resolveMcpOAuthState(state, { sdkId: entry.id, resolution: { cancelled: true, connected: false } });
        expect(() => resolveMcpOAuthState(answered, { sdkId: entry.id, resolution: { connected: true } })).toThrow(/already resolved/);
    });
});

// ── A sub-agent's call: the SDK hands the child's entry up to the run ───────

/** The parent delegates once and answers with what the child said. */
function delegatingModel() {
    return {
        modelName: 'parent-model',
        bindTools() {
            return this;
        },
        async invoke(messages: Message[]) {
            const toolMessage = [...messages].reverse().find((m) => m.role === 'tool');
            if (!toolMessage) return { role: 'assistant', content: '', tool_calls: [toolCall('d1', 'delegate_to', { subagent: 'sales', input: 'How many open deals?' })] };
            return { role: 'assistant', content: `Parent: ${String(toolMessage.content)}` };
        },
    };
}

/** The child looks the deals up; after a sign-in note it calls the tool again; it answers with the tool's result. */
function childModel(seen: string[]) {
    return {
        modelName: 'child-model',
        bindTools() {
            return this;
        },
        async invoke(messages: Message[]) {
            const toolMessage = [...messages].reverse().find((m) => m.role === 'tool');
            const text = toolMessage ? String(toolMessage.content) : '';
            seen.push(text);
            if (!toolMessage || text.includes('Call the tool') || text.includes('did not connect')) {
                if (text.includes('did not connect')) return { role: 'assistant', content: `Could not look up: ${text}` };
                return { role: 'assistant', content: '', tool_calls: [toolCall(`c${seen.length}`, 'crm_lookup', { q: 'open deals' })] };
            }
            return { role: 'assistant', content: `Child: ${text}` };
        },
    };
}

async function pausedSubagentRun(calls: { connected: boolean; runs: number }) {
    const seen: string[] = [];
    const agent = createSmartAgent({
        name: 'lead',
        model: delegatingModel() as never,
        tools: [],
        subagents: [{ name: 'sales', header: 'Looks deals up', model: childModel(seen) as never, tools: [crmTool(calls)] }],
    } as never);
    const result = await agent.invoke({ messages: [{ role: 'user', content: 'How many open deals?' }] } as never);
    const state = result.state!;
    const entry = (state.pendingUserQuestions ?? []).find((e) => e.status === 'pending')!;
    return { agent, seen, state, entry };
}

describe('a sign-in pause of a sub-agent with the real agent SDK', () => {
    it('reaches the run as a sign-in of the person, marked as the sub-agent\'s', async () => {
        const calls = { connected: false, runs: 0 };
        const { state, entry } = await pausedSubagentRun(calls);
        expect(calls.runs).toBe(1);
        expect(entry.metadata).toMatchObject({ mcpOAuth: { serverId: 'srv-1', toolName: 'crm_lookup' }, __subagent: { name: 'sales' } });
        expect(isSubagentPendingEntry(entry as never)).toBe(true);
        expect(collectPauseEntries(state).map((e) => e.kind)).toEqual(['mcp_oauth']);
    });

    it('goes on once the person connected: the child is told, calls the tool again, and the parent gets its answer', async () => {
        const calls = { connected: false, runs: 0 };
        const { agent, seen, state, entry } = await pausedSubagentRun(calls);
        calls.connected = true;
        const meta = mcpOAuthPendingMeta(entry as never)!;
        const answer = mcpOAuthSubagentAnswer(meta, { connected: true });
        expect(answer.cancelled).toBe(false);
        const resumed = agent.resolveUserQuestion(state, { id: entry.id, answers: {}, cancelled: answer.cancelled, notes: answer.notes } as never);
        const done = await agent.invoke(resumed as never);
        expect(calls.runs).toBe(2);
        expect(seen.some((text) => text.includes('connected their account') && text.includes('crm_lookup'))).toBe(true);
        expect(done.content).toContain('"status":"ok"');
        expect(done.content).toContain('Child: 3 open deals');
        expect(done.state?.ctx?.__awaitingUserQuestion).toBeUndefined();
    });

    it('tells the child the call did not run when the person gave up or did not connect in time', async () => {
        for (const [resolution, text] of [
            [{ connected: false, cancelled: true }, MCP_OAUTH_NOT_CONNECTED_MESSAGE],
            [{ connected: false, timedOut: true }, MCP_OAUTH_TIMED_OUT_MESSAGE],
        ] as const) {
            const calls = { connected: false, runs: 0 };
            const { agent, state, entry } = await pausedSubagentRun(calls);
            const answer = mcpOAuthSubagentAnswer(mcpOAuthPendingMeta(entry as never)!, resolution);
            expect(answer).toEqual({ cancelled: true, notes: text });
            const resumed = agent.resolveUserQuestion(state, { id: entry.id, answers: {}, cancelled: true, notes: answer.notes } as never);
            const done = await agent.invoke(resumed as never);
            expect(calls.runs).toBe(1);
            expect(String(done.content)).toContain(text);
        }
    });
});
