/**
 * The Session Rooms seam (`@/enterprise/agent-rooms`): the community build registers no host, and every helper the
 * core calls then answers as an agent without rooms does. With a host the helpers hand over to it, except for a
 * session that is not a room.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseProvider } from '@/lib/database/provider/contract';
import type { IAgentConversation } from '@/lib/database/provider/types.domain';
import {
    agentRoomsActive,
    deleteRoomRecords,
    deliverRoomTurnSoon,
    dispatchRoomInboxSoon,
    getAgentRoomsHost,
    getRoomInboxRunStarter,
    isRoomInboxRun,
    joinAgentRoom,
    queueBusyRoomMessage,
    registerAgentRoomsHost,
    registerRoomInboxRunStarter,
    releaseRoomInboxForRun,
    roomLetsIn,
    roomOriginBindingKey,
    roomInboxRunContext,
    roomSteeringTap,
    takeRoomInboxForRun,
    validateAgentSessionConfig,
    validateTriggerSessionOverride,
    ROOM_INBOX_RUN_KEY,
    ROOM_INBOX_RUN_VALUE,
    ROOM_ORIGIN_RUN_KEY,
    RoomInboxFullError,
    type AgentRoomsHost,
    type RoomBusyMessage,
    type RoomEntryRequest,
    type RoomSteeringTap,
} from '@/enterprise/agent-rooms';

type RoomLetsInRequest = Parameters<typeof roomLetsIn>[1];

const db = {} as DatabaseProvider;
const runEnd = { tenantDbName: 'tenant_db', tenantId: 't1', conversationId: 'conv-1', runId: 'run-1', status: 'failed' as const };

const conversation = (extra: Partial<IAgentConversation> = {}): IAgentConversation => ({
    _id: 'conv-1', tenantId: 't1', projectId: 'p1', agentKey: 'bot', title: 'Chat', createdBy: 'u1', ...extra,
});
const room = (): IAgentConversation => conversation({ scopeKind: 'workspace' });

const entry: RoomEntryRequest = {
    tenantId: 't1', projectId: 'p1', agentKey: 'bot', agentConfig: undefined, agentOwnerUserId: 'u1',
    entry: { kind: 'api', subjectUserId: 'u1' },
};
const busy = (target: IAgentConversation): RoomBusyMessage => ({
    conversation: target, config: undefined, text: 'hello', from: { kind: 'api', userId: 'u1' },
});
const steeringRequest = (target: IAgentConversation | null) => ({
    db, tenantId: 't1', conversation: target, claimId: 'run-1', config: undefined,
});
const letsInRequest = (target: IAgentConversation): RoomLetsInRequest => ({
    tenantId: 't1', conversation: target, config: undefined, userId: 'u2', need: 'read',
});

function fakeHost(): { host: AgentRoomsHost; calls: Record<string, ReturnType<typeof vi.fn>>; tap: RoomSteeringTap } {
    const tap: RoomSteeringTap = {
        invokeOptions: { drainPendingInputs: () => [] },
        taken: [],
        transcriptMessages: () => [],
        keep: () => undefined,
        release: async () => undefined,
    };
    const calls = {
        validateSessionConfig: vi.fn(() => [{ field: 'session.scope', message: 'unknown scope' }]),
        validateSessionOverride: vi.fn(() => [{ field: 'session.scope', message: 'unknown override' }]),
        joinRoom: vi.fn(async () => ({ conversation: room(), via: 'scope' as const })),
        queueBusyMessage: vi.fn(async () => ({ id: 'in-1', mode: 'steer' as const, body: { object: 'session.input', id: 'in-1' } })),
        isActive: vi.fn(async (tenantId: string) => tenantId === 't1'),
        dispatchSoon: vi.fn(),
        steeringTap: vi.fn(() => tap),
        deliverTurnSoon: vi.fn(),
        takeInboxForRun: vi.fn(async () => ({ userMessage: 'waiting', items: [{ _id: 'in-1' }] })),
        releaseInboxForRun: vi.fn(async () => 2),
        deleteRoomRecords: vi.fn(async () => undefined),
        letsIn: vi.fn(async () => true),
    };
    return { host: calls as unknown as AgentRoomsHost, calls, tap };
}

afterEach(() => {
    registerAgentRoomsHost(null);
    registerRoomInboxRunStarter(null);
});

describe('without a host (the community build)', () => {
    it('has none registered', () => {
        expect(getAgentRoomsHost()).toBeNull();
    });

    it('a message opens its own session: no room joined, nothing queued', async () => {
        expect(await joinAgentRoom(db, entry)).toBeNull();
        expect(await queueBusyRoomMessage(db, busy(room()))).toBeNull();
        expect(await agentRoomsActive('t1')).toBe(false);
    });

    it('a turn takes nothing in and delivers nowhere', async () => {
        const tap = roomSteeringTap(steeringRequest(room()));
        expect(tap.invokeOptions).toEqual({});
        expect(tap.taken).toEqual([]);
        expect(tap.transcriptMessages([])).toEqual([]);
        expect(() => tap.keep()).not.toThrow();
        await expect(tap.release()).resolves.toBeUndefined();
        expect(() => deliverRoomTurnSoon(db, { tenantDbName: 'x', tenantId: 't1', conversation: room(), text: 'a', items: [] })).not.toThrow();
        expect(() => dispatchRoomInboxSoon('x', 'conv-1')).not.toThrow();
        expect(await takeRoomInboxForRun(db, room(), 'run-1')).toBeNull();
        expect(await roomInboxRunContext(db, room(), { runId: 'run-1', userId: 'u1' })).toBeUndefined();
        expect(await releaseRoomInboxForRun(db, runEnd)).toBe(0);
        await expect(deleteRoomRecords(db, 'conv-1')).resolves.toBeUndefined();
    });

    it('nobody is let in, and no settings are refused', async () => {
        expect(await roomLetsIn(db, letsInRequest(room()))).toBe(false);
        expect(validateAgentSessionConfig({ scope: 'galaxy' })).toEqual([]);
        expect(validateTriggerSessionOverride({ scope: 'galaxy' })).toEqual([]);
    });
});

describe('with a host', () => {
    it('validation hands over to it, with the field name', () => {
        const { host, calls } = fakeHost();
        registerAgentRoomsHost(host);
        expect(getAgentRoomsHost()).toBe(host);
        expect(validateAgentSessionConfig({ scope: 'x' })).toEqual([{ field: 'session.scope', message: 'unknown scope' }]);
        expect(calls.validateSessionConfig).toHaveBeenCalledWith({ scope: 'x' }, 'session');
        expect(validateTriggerSessionOverride({ scope: 'x' }, 'override')).toEqual([{ field: 'session.scope', message: 'unknown override' }]);
        expect(calls.validateSessionOverride).toHaveBeenCalledWith({ scope: 'x' }, 'override');
    });

    it('joining, taking in and deleting delegate', async () => {
        const { host, calls } = fakeHost();
        registerAgentRoomsHost(host);
        expect((await joinAgentRoom(db, entry))?.via).toBe('scope');
        expect(calls.joinRoom).toHaveBeenCalledWith(db, entry);
        expect(await takeRoomInboxForRun(db, room(), 'run-1')).toEqual({ userMessage: 'waiting', items: [{ _id: 'in-1' }] });
        expect(calls.takeInboxForRun).toHaveBeenCalledWith(db, expect.objectContaining({ scopeKind: 'workspace' }), 'run-1');
        await deleteRoomRecords(db, 'conv-1');
        expect(calls.deleteRoomRecords).toHaveBeenCalledWith(db, 'conv-1');
        dispatchRoomInboxSoon('tenant_db', 'conv-1');
        expect(calls.dispatchSoon).toHaveBeenCalledWith('tenant_db', 'conv-1');
    });

    it('what a finished follow-up run took and did not store is handed back to the host, which says how many went back', async () => {
        const { host, calls } = fakeHost();
        registerAgentRoomsHost(host);
        expect(await releaseRoomInboxForRun(db, runEnd)).toBe(2);
        expect(calls.releaseInboxForRun).toHaveBeenCalledWith(db, runEnd);
    });

    it('a host that does not give messages back leaves the run end as it was', async () => {
        const { host } = fakeHost();
        registerAgentRoomsHost({ ...host, releaseInboxForRun: undefined } as AgentRoomsHost);
        expect(await releaseRoomInboxForRun(db, runEnd)).toBe(0);
    });

    it('the context a follow-up run runs with is the host\'s; a host without it gives none', async () => {
        const { host } = fakeHost();
        const context = { runtimeContext: { userId: 'u1', source: 'portal' as const } };
        const run = { runId: 'run-1', userId: 'u1', since: new Date(0) };
        const inboxRunContext = vi.fn(async () => context);
        registerAgentRoomsHost({ ...host, inboxRunContext });
        expect(await roomInboxRunContext(db, room(), run)).toEqual(context);
        expect(inboxRunContext).toHaveBeenCalledWith(db, expect.objectContaining({ scopeKind: 'workspace' }), run);
        registerAgentRoomsHost(host);
        expect(await roomInboxRunContext(db, room(), run)).toBeUndefined();
    });

    it('a dispatch without a session id does nothing', () => {
        const { host, calls } = fakeHost();
        registerAgentRoomsHost(host);
        dispatchRoomInboxSoon('tenant_db', null);
        dispatchRoomInboxSoon('tenant_db', undefined);
        expect(calls.dispatchSoon).not.toHaveBeenCalled();
    });

    it('a busy message reaches the host for a room and for a single conversation: the host decides (config.busy)', async () => {
        const { host, calls } = fakeHost();
        registerAgentRoomsHost(host);
        const queued = await queueBusyRoomMessage(db, busy(room()));
        expect(queued).toEqual({ id: 'in-1', mode: 'steer', body: { object: 'session.input', id: 'in-1' } });
        expect(await queueBusyRoomMessage(db, busy(conversation()))).toEqual(queued);
        expect(calls.queueBusyMessage).toHaveBeenCalledTimes(2);
        expect(calls.queueBusyMessage).toHaveBeenLastCalledWith(db, expect.objectContaining({ conversation: expect.not.objectContaining({ scopeKind: expect.anything() }) }));
    });

    it('a full waiting list reaches the caller as the host threw it', async () => {
        const { host, calls } = fakeHost();
        calls.queueBusyMessage.mockRejectedValueOnce(new RoomInboxFullError(10));
        registerAgentRoomsHost(host);
        const failure = await queueBusyRoomMessage(db, busy(room())).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(RoomInboxFullError);
        expect((failure as RoomInboxFullError).code).toBe('session_queue_full');
        expect((failure as RoomInboxFullError).limit).toBe(10);
    });

    it('the host says whether the module is on', async () => {
        const { host } = fakeHost();
        registerAgentRoomsHost(host);
        expect(await agentRoomsActive('t1')).toBe(true);
        expect(await agentRoomsActive('t2')).toBe(false);
        expect(await agentRoomsActive(null)).toBe(false);
    });

    it('a turn gets the host\'s tap for a room and for a single conversation (the host steers it only by config.busy); none without a session', () => {
        const { host, calls, tap } = fakeHost();
        registerAgentRoomsHost(host);
        expect(roomSteeringTap(steeringRequest(room()))).toBe(tap);
        expect(roomSteeringTap(steeringRequest(conversation()))).toBe(tap);
        expect(roomSteeringTap(steeringRequest(null)).invokeOptions).toEqual({});
        expect(roomSteeringTap(steeringRequest({ ...room(), _id: undefined })).invokeOptions).toEqual({});
        expect(calls.steeringTap).toHaveBeenCalledTimes(2);
    });

    it('delivery is for a room\'s turn only', () => {
        const { host, calls } = fakeHost();
        registerAgentRoomsHost(host);
        const delivery = { tenantDbName: 'x', tenantId: 't1', text: 'answer', items: [] };
        deliverRoomTurnSoon(db, { ...delivery, conversation: room() });
        deliverRoomTurnSoon(db, { ...delivery, conversation: conversation() });
        deliverRoomTurnSoon(db, { ...delivery, conversation: null });
        expect(calls.deliverTurnSoon).toHaveBeenCalledTimes(1);
    });

    it('somebody is let in by the host for a room, never for a session that is not one', async () => {
        const { host, calls } = fakeHost();
        registerAgentRoomsHost(host);
        expect(await roomLetsIn(db, letsInRequest(room()))).toBe(true);
        expect(await roomLetsIn(db, letsInRequest(conversation()))).toBe(false);
        expect(calls.letsIn).toHaveBeenCalledTimes(1);
    });
});

describe('the follow-up run starter', () => {
    it('is the one the run service registered', async () => {
        expect(getRoomInboxRunStarter()).toBeNull();
        const starter = vi.fn(async () => 'started' as const);
        registerRoomInboxRunStarter(starter);
        expect(getRoomInboxRunStarter()).toBe(starter);
        registerRoomInboxRunStarter(null);
        expect(getRoomInboxRunStarter()).toBeNull();
    });
});

describe('what the core reads of a run', () => {
    it('a follow-up run of a room is told by its metadata', () => {
        expect(isRoomInboxRun({ metadata: { [ROOM_INBOX_RUN_KEY]: ROOM_INBOX_RUN_VALUE } })).toBe(true);
        expect(isRoomInboxRun({ metadata: { [ROOM_INBOX_RUN_KEY]: 'other' } })).toBe(false);
        expect(isRoomInboxRun({ metadata: {} })).toBe(false);
        expect(isRoomInboxRun({})).toBe(false);
    });

    it('the route a message came through is a binding key, and nothing else', () => {
        expect(roomOriginBindingKey({ metadata: { [ROOM_ORIGIN_RUN_KEY]: 'bind_abc123' } })).toBe('bind_abc123');
        expect(roomOriginBindingKey({ metadata: { [ROOM_ORIGIN_RUN_KEY]: 'slack_thread' } })).toBeUndefined();
        const numeric = { [ROOM_ORIGIN_RUN_KEY]: 42 } as unknown as Record<string, string>;
        expect(roomOriginBindingKey({ metadata: numeric })).toBeUndefined();
        expect(roomOriginBindingKey({ metadata: {} })).toBeUndefined();
        expect(roomOriginBindingKey({})).toBeUndefined();
    });
});
