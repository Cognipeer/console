/** What a running turn says, as its event log keeps it: the parts themselves, and where the recorder puts them. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/core/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { SESSION_EVENT_MAX_STRING_CHARS, createSessionEventBus, type SessionEventFrame } from '@/lib/services/agents/sessionEvents';
import { startSessionTurnEvents } from '@/lib/services/agents/sessionTurnEvents';
import { PART_INTERVAL_MS, createTurnTextParts, type TurnTextPart } from '@/lib/services/agents/turnTextParts';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('createTurnTextParts', () => {
  const collect = () => {
    const stored: TurnTextPart[] = [];
    return { stored, parts: createTurnTextParts((part) => stored.push(part)) };
  };

  it('names the place of each chunk, and stores what was said when asked, once', () => {
    const { stored, parts } = collect();
    expect([parts.add('Let me '), parts.add('look.')]).toEqual([0, 7]);
    expect(stored).toEqual([]);
    parts.flush();
    parts.flush();
    expect(parts.add(' Found')).toBe(12);
    parts.flush();
    expect(stored).toEqual([{ text: 'Let me look.', end: 12 }, { text: ' Found', end: 18 }]);
  });

  it('stores what was said for a while without being asked', () => {
    const { stored, parts } = collect();
    parts.add('one ');
    vi.advanceTimersByTime(PART_INTERVAL_MS - 1);
    parts.add('two ');
    expect(stored).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(stored).toEqual([{ text: 'one two ', end: 8 }]);
    vi.advanceTimersByTime(PART_INTERVAL_MS * 3);
    expect(stored).toHaveLength(1);
  });

  it('never stores a part longer than the log keeps whole, or half a character', () => {
    const { stored, parts } = collect();
    // the emoji (two units) would lie across the cut
    const text = `${'a'.repeat(SESSION_EVENT_MAX_STRING_CHARS - 1)}😀${'b'.repeat(SESSION_EVENT_MAX_STRING_CHARS)}`;
    parts.add(text);
    parts.flush();
    expect(stored.map((part) => part.text).join('')).toBe(text);
    expect(stored[0]!.text).toBe('a'.repeat(SESSION_EVENT_MAX_STRING_CHARS - 1));
    expect(Math.max(...stored.map((part) => part.text.length))).toBeLessThanOrEqual(SESSION_EVENT_MAX_STRING_CHARS);
    let end = 0;
    for (const part of stored) expect(part.end).toBe(end += part.text.length);
  });

  it('forgets the rest when the turn is over', () => {
    const { stored, parts } = collect();
    parts.add('the answer');
    parts.stop();
    vi.advanceTimersByTime(PART_INTERVAL_MS * 2);
    parts.flush();
    expect(stored).toEqual([]);
  });
});

describe('the words of a turn in its event log', () => {
  function record(storeReasoning?: boolean, bus = createSessionEventBus(() => null)) {
    const rows: Array<{ seq: number; type: string; data: Record<string, unknown> }> = [];
    const live: SessionEventFrame[] = [];
    bus.subscribe('c1', (frame) => { if (frame.seq === undefined) live.push(frame); });
    const turn = startSessionTurnEvents({
      db: {
        appendAgentSessionEvents: async (batch: never[]) => { rows.push(...batch); },
        getAgentSessionMaxSeq: async () => 0,
        updateAgentConversationRuntime: async () => true,
      } as never,
      tenantId: 't1', projectId: 'p1', agentKey: 'a1', conversationId: 'c1', userMessage: 'go', trigger: 'message', bus,
      ...(storeReasoning !== undefined ? { storeReasoning } : {}),
    });
    return { rows, live, turn, log: () => rows.map((row) => (typeof row.data.text === 'string' ? `${row.type}: ${row.data.text}` : row.type)) };
  }
  const call = (id: string) => ({ type: 'tool_call', phase: 'start', id, name: 'lookup', args: {} }) as never;

  it('stand before the call they announced; what the agent thought stands before what it said', async () => {
    const { turn, log, live } = record(true);
    turn.onReasoning('First the calendar.');
    turn.onText('I will ');
    turn.onText('look.');
    turn.onSdkEvent(call('c1'));
    turn.onText('Found it.');
    await turn.finish({ stopReason: 'end_turn', content: 'Found it.' });
    expect(log()).toEqual([
      'user.message', 'session.status_running',
      'agent.reasoning.part: First the calendar.', 'agent.message.part: I will look.', 'agent.tool_use',
      // (the last words are the message's)
      'agent.message', 'session.status_idle', 'session.work_done',
    ]);
    expect(live.map((frame) => frame.data)).toEqual([
      { text: 'First the calendar.', offset: 0 }, { text: 'I will ', offset: 0 }, { text: 'look.', offset: 7 }, { text: 'Found it.', offset: 12 },
    ]);
  });

  it('a short answer stores no part, and a long one is stored while it is written', async () => {
    const short = record();
    short.turn.onText('Hi.');
    await short.turn.finish({ stopReason: 'end_turn', content: 'Hi.' });
    expect(short.log().filter((entry) => entry.includes('.part'))).toEqual([]);

    const long = record();
    long.turn.onText('Once upon a time');
    await vi.advanceTimersByTimeAsync(PART_INTERVAL_MS + 300);
    expect(long.log()).toEqual(['user.message', 'session.status_running', 'agent.message.part: Once upon a time']);
    await long.turn.finish({ stopReason: 'end_turn', content: 'Once upon a time' });
  });

  it('a chunk names the stored event it came after, written or not yet, and never a part', async () => {
    const relayed: Array<{ text: string; offset: number; afterSeq: number }> = [];
    const transport = {
      publish: async (_channel: string, raw: string) => {
        const { frame } = JSON.parse(raw) as { frame: SessionEventFrame };
        if (frame.type === 'agent.message.delta') relayed.push(frame.data as never);
      },
      subscribe: async () => async () => undefined,
    };
    const { turn, rows, live } = record(undefined, createSessionEventBus(() => transport as never));
    // (the log's own numbering is read first)
    await vi.advanceTimersByTimeAsync(0);
    turn.onText('Let me ');
    turn.onText('look.');
    turn.onSdkEvent(call('c1'));
    turn.onText('Found ');
    await vi.advanceTimersByTimeAsync(PART_INTERVAL_MS + 300);
    turn.onText('it.');
    await turn.finish({ stopReason: 'end_turn', content: 'Found it.' });

    const seqOf = (type: string) => rows.find((r) => r.type === type)!.seq;
    const began = seqOf('session.status_running');
    const called = seqOf('agent.tool_use');
    expect(rows.filter((r) => r.type === 'agent.message.part').map((r) => r.seq)).toEqual([began + 1, called + 1]);
    expect(live.map((frame) => frame.data?.afterSeq)).toEqual([began, began, called, called]);
    // to the other nodes the chunks go together, but never across the call
    expect(relayed).toEqual([
      { text: 'Let me look.', offset: 0, afterSeq: began }, { text: 'Found ', offset: 12, afterSeq: called }, { text: 'it.', offset: 18, afterSeq: called },
    ]);
  });

  it('an agent that does not show its reasoning keeps none of it', async () => {
    const { turn, log, live } = record(false);
    turn.onReasoning('Not for the log.');
    turn.onSdkEvent(call('c1'));
    await turn.finish({ stopReason: 'end_turn', content: 'ok' });
    expect(JSON.stringify(log())).not.toContain('Not for the log');
    expect(live.map((frame) => frame.data)).toEqual([{ text: 'Not for the log.' }]);
  });
});
