/**
 * Unit tests - which callers of the A2A surface may supply `runtime_context`.
 */
import { describe, expect, it } from 'vitest';
import { a2aRuntimeContext } from '@/server/api/plugins/client-a2a';

const SUPPLIED = { metadata: { team: 'injected-team-marker' } };

describe('a2aRuntimeContext', () => {
  it('ignores the supplied context of an anonymous (public) caller', () => {
    const out = a2aRuntimeContext({ publicCaller: true, userId: 'a2a-public' }, SUPPLIED, {});
    expect(JSON.stringify(out)).not.toContain('injected-team-marker');
    expect(out?.source).toBe('a2a');
  });

  it('keeps the supplied context of an authenticated caller', () => {
    const out = a2aRuntimeContext({ userId: 'u1', tokenId: 't1' }, SUPPLIED, {});
    expect(JSON.stringify(out)).toContain('injected-team-marker');
    expect(out?.userId).toBe('u1');
  });
});
