/**
 * The screens know the default result check by constants of their own (`components/mcp/mcpGuardrailOptions.ts`: a
 * client file must not import the service, which reads the database). This keeps them equal to the service's:
 * the guardrail key, the sources a new server starts with it for, and the binding it saves.
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MCP_RESULT_CHECK_KEY,
  defaultResultCheckBinding,
  startsWithDefaultResultCheck,
} from '@/lib/services/mcp/defaultResultCheck';
import {
  DEFAULT_RESULT_CHECK_GUARDRAIL_KEY,
  DEFAULT_RESULT_CHECK_SOURCES,
  isDefaultResultCheckBinding,
} from '@/components/mcp/mcpGuardrailOptions';

describe('the screens and the service agree on the default result check', () => {
  it('the guardrail key is the same', () => {
    expect(DEFAULT_RESULT_CHECK_GUARDRAIL_KEY).toBe(DEFAULT_MCP_RESULT_CHECK_KEY);
  });

  it('the screens read the binding the service saves as the default result check', () => {
    expect(isDefaultResultCheckBinding(defaultResultCheckBinding())).toBe(true);
  });

  it('the sources the create form announces it for are the ones the service gives it to', () => {
    for (const source of ['openapi', 'remote', 'stdio', 'internal', 'composite'] as const) {
      expect(DEFAULT_RESULT_CHECK_SOURCES.includes(source), source).toBe(startsWithDefaultResultCheck(source, undefined));
    }
  });

  it('a server created with a binding of its own does not start with it', () => {
    expect(startsWithDefaultResultCheck('remote', { mode: 'off' })).toBe(false);
  });
});
