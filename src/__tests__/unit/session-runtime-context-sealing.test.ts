/**
 * A session's runtime context carries downstream credentials (header values): they are stored sealed, opened only to
 * run a turn, and readers get the header names with masked values - never a value, never the seal.
 */
import { describe, expect, it } from 'vitest';

import {
  maskSessionRuntimeContext,
  openSessionRuntimeContext,
  sealSessionRuntimeContext,
  withMaskedRuntimeContext,
} from '@/lib/services/runtimeContext';
import { mergeSessionRuntimeContext } from '@/lib/services/agents/agentAttachments';

const context = {
  userId: 'u1',
  source: 'playground' as const,
  headers: { authorization: 'Bearer secret-token' },
  connections: { 'mcp:github': { headers: { authorization: 'Bearer github-secret' } } },
  metadata: { team: 'blue' },
};

describe('session runtime context sealing', () => {
  it('stores no header value in the clear and keeps the rest readable', () => {
    const stored = sealSessionRuntimeContext(context);
    expect(JSON.stringify(stored)).not.toContain('secret');
    expect(stored).toMatchObject({ userId: 'u1', source: 'playground', metadata: { team: 'blue' } });
    expect(stored.headers).toBeUndefined();
    expect(typeof stored.sealed).toBe('string');
  });

  it('opens again to the original headers and connections', () => {
    expect(openSessionRuntimeContext(sealSessionRuntimeContext(context))).toEqual(context);
  });

  it('a turn runs with the opened session headers under the message ones', () => {
    const conversation = { metadata: { runtimeContext: sealSessionRuntimeContext(context) } } as never;
    const merged = mergeSessionRuntimeContext(conversation, { headers: { 'x-extra': '1' } });
    expect(merged?.headers).toEqual({ authorization: 'Bearer secret-token', 'x-extra': '1' });
  });

  it('readers get names with masked values, for a sealed context and for one stored in the clear', () => {
    for (const stored of [sealSessionRuntimeContext(context), context]) {
      const masked = JSON.stringify(maskSessionRuntimeContext(stored));
      expect(masked).not.toContain('secret');
      expect(masked).not.toContain('sealed');
      expect(masked).toContain('authorization');
      expect(masked).toContain('mcp:github');
      expect(masked).toContain('blue');
    }
  });

  it('a conversation is returned with its context masked', () => {
    const conversation = withMaskedRuntimeContext({ metadata: { source: 'console', runtimeContext: sealSessionRuntimeContext(context) } });
    expect(JSON.stringify(conversation)).not.toContain('secret');
    expect(conversation.metadata.source).toBe('console');
  });
});
