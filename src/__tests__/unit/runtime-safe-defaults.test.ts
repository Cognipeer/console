import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as config from '@/lib/core/config';
const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));

vi.mock('@/lib/core/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/core/logger')>();
  return {
    ...actual,
    createLogger: (scope: string) => {
      const real = actual.createLogger(scope);
      if (scope !== 'mcp-stdio-runner') return real;
      return new Proxy(real, { get: (target, prop) => (prop === 'warn' ? warn : Reflect.get(target, prop)) });
    },
  };
});

import { __resetStdioWarningForTests, isStdioRunnerEnabled } from '@/lib/services/mcp/stdioRunner';
import { resolveDefaultFailMode } from '@/lib/services/guardrail/guardrailService';

function use(values: Record<string, string>) {
  config.setConfigSource({ name: 'test', get: (key) => values[key] });
}

afterEach(() => {
  config.setConfigSource({ name: 'test', get: () => undefined });
});

describe('stdio runner default', () => {
  beforeEach(() => {
    warn.mockClear();
    __resetStdioWarningForTests();
  });

  it('is on for a self-hosted deployment and off for a hosted one, without a notice', () => {
    use({ DEPLOYMENT_MODE: 'onprem' });
    expect(isStdioRunnerEnabled()).toBe(true);
    use({ DEPLOYMENT_MODE: 'saas' });
    expect(isStdioRunnerEnabled()).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it('can be turned on for a hosted deployment, with one notice per process', () => {
    use({ DEPLOYMENT_MODE: 'saas', MCP_STDIO_ENABLED: 'true' });
    expect(isStdioRunnerEnabled()).toBe(true);
    expect(isStdioRunnerEnabled()).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('MCP_STDIO_ENABLED');
  });

  it('can be turned off with MCP_STDIO_ENABLED=false, without a notice', () => {
    use({ DEPLOYMENT_MODE: 'saas', MCP_STDIO_ENABLED: 'false' });
    expect(isStdioRunnerEnabled()).toBe(false);
    use({ DEPLOYMENT_MODE: 'onprem', MCP_STDIO_ENABLED: 'false' });
    expect(isStdioRunnerEnabled()).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it('reads false/0/no/off in any case as off and anything else as on', () => {
    for (const value of ['FALSE', ' False ', '0', 'no', 'OFF']) {
      use({ DEPLOYMENT_MODE: 'onprem', MCP_STDIO_ENABLED: value });
      expect(isStdioRunnerEnabled(), value).toBe(false);
    }
    for (const value of ['true', '1', 'yes', '', 'maybe']) {
      use({ DEPLOYMENT_MODE: 'onprem', MCP_STDIO_ENABLED: value });
      expect(isStdioRunnerEnabled(), value).toBe(true);
    }
  });
});

describe('guardrail default fail mode', () => {
  const base = { schedule: { timing: 'sync', onFail: 'block' }, hooks: ['input.pre'] } as const;
  const withPii = {
    contractVersion: 2,
    bindings: {},
    policies: [{ id: 'p', family: 'pii', enabled: true, piiPolicyKey: 'k', ...base }],
  } as never;
  const withShield = {
    contractVersion: 2,
    bindings: {},
    policies: [{ id: 's', family: 'prompt_shield', enabled: true, ...base }],
  } as never;
  const disabledPii = {
    contractVersion: 2,
    bindings: {},
    policies: [{ id: 'p', family: 'pii', enabled: false, piiPolicyKey: 'k', ...base }],
  } as never;
  const none = { contractVersion: 2, bindings: {}, policies: [] } as never;

  it('is closed for configs running PII or prompt-shield policies', () => {
    use({});
    expect(resolveDefaultFailMode(withPii)).toBe('closed');
    expect(resolveDefaultFailMode(withShield)).toBe('closed');
    expect(resolveDefaultFailMode(disabledPii)).toBe('open');
    expect(resolveDefaultFailMode(none)).toBe('open');
    expect(resolveDefaultFailMode(undefined)).toBe('open');
  });

  it('can be set back to open', () => {
    use({ GUARDRAIL_DEFAULT_FAIL_MODE: 'open' });
    expect(resolveDefaultFailMode(withPii)).toBe('open');
  });
});
