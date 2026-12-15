/**
 * A room turn that waits for an approval has no answer yet: it delivers nothing to the threads its messages came
 * from, and the turn that continues it delivers the final answer to those messages, named by the ids the first
 * leg stored on its transcript.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/database', () => ({ getDatabase: vi.fn() }));

import { roomInputRefsOfTurn } from '@/lib/services/agents/agentService';
import type { IAgentConversationMessage } from '@/lib/database';

type Messages = IAgentConversationMessage[];
const user = (content: string, metadata?: Record<string, unknown>) => ({ role: 'user', content, ...(metadata ? { metadata } : {}) });
const assistant = (content: string) => ({ role: 'assistant', content });

describe('the messages a continued room turn answers', () => {
  it('are the ones its first leg was made from and the ones it took in while it worked, in order', () => {
    const messages = [
      user('earlier question'), assistant('earlier answer'),
      user('[Ada · Slack] a\n\n[Bo · Slack] b', { roomInputIds: ['in-1', 'in-2'] }),
      user('[Cy · Slack] c', { injected: true, inputId: 'in-3' }),
      assistant('Let me ask first.'),
    ] as unknown as Messages;
    expect(roomInputRefsOfTurn(messages)).toEqual([{ inputId: 'in-1' }, { inputId: 'in-2' }, { inputId: 'in-3' }]);
  });

  it('are none for a turn that was not made from waiting messages, and never reach back to an earlier turn', () => {
    expect(roomInputRefsOfTurn([user('hello'), assistant('Let me ask first.')] as unknown as Messages)).toEqual([]);
    expect(roomInputRefsOfTurn([
      user('old', { roomInputIds: ['in-0'] }), assistant('done'),
      user('plain question'), assistant('Let me ask first.'),
    ] as unknown as Messages)).toEqual([]);
    expect(roomInputRefsOfTurn(undefined)).toEqual([]);
  });
});

describe('the turn ends', () => {
  // The turn runs live in the chat, playground and resume modules (agentService.ts is only the barrel).
  const source = ['agentChatRun', 'agentPlaygroundRun', 'agentResume']
    .map((name) => readFileSync(join(process.cwd(), `src/lib/services/agents/${name}.ts`), 'utf8'))
    .join('\n');

  it('with delivery only when it did not pause, and the continuation names the messages it answers', () => {
    expect(source.match(/if \(!pause\) \{\s+deliverRoomTurnSoon\(/g)).toHaveLength(3);
    // (a turn recovered after its node stopped names them by the user message it stores now; the behaviour is in
    // agent-rooms-durable-turn.test.ts)
    expect(source).toContain('items: [...roomInputRefsOfTurn([...conversation.messages, ...recoveredUser]), ...steering.taken],');
  });
});
