/**
 * Which packages a stdio MCP server may run (OWASP MCP04, supply chain): the exact version and the operator's
 * allow-list, when a server's package is saved and when it runs.
 *
 *  - save (create and edit): `validateCreateInput` and `pinnedPackageSpecError`, the gates `createMcpServer` and
 *    `updateMcpServer` call; a package that is not an exact version, or not on `MCP_STDIO_PACKAGE_ALLOWLIST`, is refused;
 *  - run: the REAL runner (`stdioCallTool`, `stdioDiscover`; the child is started by a mocked `spawn`): a package that
 *    is not an exact version fails with an error that names the edit, unless `MCP_STDIO_ENFORCE_PIN_AT_RUN` is off
 *    (a transition); a package that is not on the allow-list always fails; nothing is started in either case.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as config from '@/lib/core/config';
import type { IMcpStdioConfig } from '@/lib/database';
import { fakeStdioServer } from '../helpers/fake-stdio-server';

const hoisted = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: hoisted.spawn }));

import { mcpSandboxRunner } from '@/enterprise/registry';
import { stdioCallTool, stdioDiscover, pinnedPackageSpecError } from '@/lib/services/mcp/stdioRunner';
import { assertStdioPackageRunnable, isPackageAllowed, packageNameOfSpec } from '@/lib/services/mcp/stdioPackagePolicy';
import { validateCreateInput } from '@/lib/services/mcp/serverValidation';
import { McpServerConfigError } from '@/lib/services/mcp/errors';

let settings: Record<string, string> = {};
const useSettings = (values: Record<string, string> = {}) => {
  settings = { MCP_STDIO_ENABLED: 'true', MCP_STDIO_ISOLATE_HOME: 'false', ...values };
  config.setConfigSource({ name: 'test', get: (key) => settings[key] });
};

const stdio = (packageName: string, runtime: 'npx' | 'uvx' = 'npx'): IMcpStdioConfig => ({
  runtime,
  packageName,
  executionMode: 'subprocess',
});

let fake: ReturnType<typeof fakeStdioServer>;

beforeEach(() => {
  useSettings();
  // An answer that both a tool call and a discovery run can read.
  fake = fakeStdioServer({ kind: 'result', result: { tools: [], content: [{ type: 'text', text: 'ok' }] } });
  hoisted.spawn.mockReset();
  hoisted.spawn.mockImplementation(fake.spawn);
});

afterEach(() => {
  config.setConfigSource({ name: 'test', get: () => undefined });
});

describe('the name of the package a spec asks for', () => {
  it.each([
    ['@acme/mcp-server@1.2.3', 'npx', '@acme/mcp-server'],
    ['mcp-server@1.2.3', 'npx', 'mcp-server'],
    ['@acme/mcp-server', 'npx', '@acme/mcp-server'],
    ['mcp-server@latest', 'npx', 'mcp-server'],
    ['mcp-server-fetch==2025.4.7', 'uvx', 'mcp-server-fetch'],
    ['black[jupyter]==23.1.0', 'uvx', 'black'],
    ['Mcp_Server.Fetch==1.0.0', 'uvx', 'Mcp_Server.Fetch'],
    ['pkg@1.2.3', 'uvx', 'pkg'],
  ] as const)('%s (%s) is %s', (spec, runtime, name) => {
    expect(packageNameOfSpec(spec, runtime)).toBe(name);
  });
});

describe('the allow-list', () => {
  const allowed = (list: string[], spec: string, runtime: 'npx' | 'uvx' = 'npx') => isPackageAllowed(spec, runtime, list);

  it('lets everything through when it is empty', () => {
    expect(allowed([], '@acme/mcp-server@1.0.0')).toBe(true);
    expect(allowed([], 'anything-at-all@9.9.9')).toBe(true);
  });

  it('matches an exact package name, whatever the version, and nothing else', () => {
    expect(allowed(['@acme/mcp-server'], '@acme/mcp-server@1.2.3')).toBe(true);
    expect(allowed(['@acme/mcp-server'], '@acme/mcp-server@9.0.0')).toBe(true);
    expect(allowed(['@acme/mcp-server'], '@acme/mcp-server-evil@1.2.3')).toBe(false);
    expect(allowed(['@acme/mcp-server'], '@acme/other@1.2.3')).toBe(false);
    expect(allowed(['mcp-server'], '@acme/mcp-server@1.2.3')).toBe(false);
  });

  it('compares without regard to case, on both sides', () => {
    expect(allowed(['@ACME/MCP-Server'], '@acme/mcp-server@1.0.0')).toBe(true);
    expect(allowed(['@acme/mcp-server'], '@Acme/MCP-SERVER@1.0.0')).toBe(true);
  });

  it('matches a scope with @scope/* and a prefix with prefix*', () => {
    expect(allowed(['@acme/*'], '@acme/anything@1.0.0')).toBe(true);
    expect(allowed(['@acme/*'], '@acmeevil/anything@1.0.0')).toBe(false);
    expect(allowed(['@acme/*'], 'acme@1.0.0')).toBe(false);
    expect(allowed(['mcp-server-*'], 'mcp-server-fetch@1.0.0')).toBe(true);
    expect(allowed(['mcp-server-*'], 'my-mcp-server-fetch@1.0.0')).toBe(false);
    expect(allowed(['mcp-server-*'], 'mcp-server@1.0.0')).toBe(false);
  });

  it('allows anything for a bare *, and honours every entry of the list', () => {
    expect(allowed(['*'], 'whatever@1.0.0')).toBe(true);
    expect(allowed(['@other/*', 'mcp-server'], 'mcp-server@1.0.0')).toBe(true);
    expect(allowed(['@other/*', 'mcp-server'], 'third@1.0.0')).toBe(false);
  });

  it('never widens on an entry it does not understand: a version or a * in the middle matches nothing', () => {
    expect(allowed(['@acme/mcp-server@1.2.3'], '@acme/mcp-server@1.2.3')).toBe(false);
    expect(allowed(['@acme/*-server'], '@acme/mcp-server@1.0.0')).toBe(false);
    expect(allowed(['mcp*server'], 'mcp-server@1.0.0')).toBe(false);
    expect(allowed(['**'], 'mcp-server@1.0.0')).toBe(false);
  });

  it('treats - _ and . as one character for a PyPI package, and not for an npm one', () => {
    expect(allowed(['mcp-server-fetch'], 'Mcp_Server.Fetch==2025.4.7', 'uvx')).toBe(true);
    expect(allowed(['mcp_server_fetch'], 'mcp-server-fetch==2025.4.7', 'uvx')).toBe(true);
    expect(allowed(['mcp-server-fetch'], 'mcp-server-fetch[extra]==1.0.0', 'uvx')).toBe(true);
    expect(allowed(['mcp-server-fetch'], 'mcp-server-fetch2==1.0.0', 'uvx')).toBe(false);
    expect(allowed(['mcp-server-*'], 'mcp.server.fetch==1.0.0', 'uvx')).toBe(true);
    expect(allowed(['my-pkg'], 'my_pkg@1.0.0', 'npx')).toBe(false);
  });
});

describe('saving a package (create and edit)', () => {
  const create = (stdioConfig: IMcpStdioConfig) => validateCreateInput({ sourceType: 'stdio', name: 'x', stdioConfig } as never);

  it('accepts an exact version when no allow-list is set', () => {
    expect(create(stdio('@acme/mcp-server@1.2.3'))).toBe('stdio');
    expect(pinnedPackageSpecError('@acme/mcp-server@1.2.3', 'npx')).toBeUndefined();
    expect(pinnedPackageSpecError('mcp-server-fetch==2025.4.7', 'uvx')).toBeUndefined();
  });

  it('accepts a package on the allow-list and refuses one that is not, on create and on edit', () => {
    useSettings({ MCP_STDIO_PACKAGE_ALLOWLIST: '@acme/*, mcp-server-fetch' });
    expect(create(stdio('@acme/anything@1.0.0'))).toBe('stdio');
    expect(create(stdio('mcp-server-fetch==2025.4.7', 'uvx'))).toBe('stdio');
    expect(pinnedPackageSpecError('@acme/anything@1.0.0', 'npx')).toBeUndefined();

    expect(() => create(stdio('@evil/anything@1.0.0'))).toThrow(McpServerConfigError);
    expect(() => create(stdio('@evil/anything@1.0.0'))).toThrow(/not on this installation's list of allowed stdio packages \(MCP_STDIO_PACKAGE_ALLOWLIST\)/);
    expect(() => create(stdio('other==1.0.0', 'uvx'))).toThrow(McpServerConfigError);
    expect(pinnedPackageSpecError('@evil/anything@1.0.0', 'npx')).toMatch(/^stdioConfig\.packageName is not on this installation's list/);
    expect(pinnedPackageSpecError('other==1.0.0', 'uvx')).toMatch(/list of allowed stdio packages/);
  });

  it('applies the allow-list to a server that runs in a sandbox as well', () => {
    const previous = mcpSandboxRunner.current;
    mcpSandboxRunner.current = {} as never;
    try {
      useSettings({ MCP_STDIO_PACKAGE_ALLOWLIST: '@acme/*' });
      const sandboxed = (packageName: string): IMcpStdioConfig => ({ runtime: 'npx', packageName, executionMode: 'sandbox' });
      expect(create(sandboxed('@acme/anything@1.0.0'))).toBe('stdio');
      expect(() => create(sandboxed('@evil/anything@1.0.0'))).toThrow(/allowed stdio packages/);
    } finally {
      mcpSandboxRunner.current = previous;
    }
  });

  it('still requires an exact version when the package is on the allow-list', () => {
    useSettings({ MCP_STDIO_PACKAGE_ALLOWLIST: '@acme/*' });
    expect(() => create(stdio('@acme/anything'))).toThrow(/must pin an exact version/);
    expect(() => create(stdio('@acme/anything@latest'))).toThrow(/must pin an exact version/);
  });

  it('keeps requiring an exact version at save when the run-time pin is switched off', () => {
    useSettings({ MCP_STDIO_ENFORCE_PIN_AT_RUN: 'false' });
    expect(() => create(stdio('@acme/anything'))).toThrow(/must pin an exact version/);
    expect(pinnedPackageSpecError('@acme/anything', 'npx')).toMatch(/pin an exact version/);
  });
});

/** Both ways a stdio server is run: a tool call and a discovery run. */
const RUNS: Array<[string, (c: IMcpStdioConfig) => Promise<unknown>]> = [
  ['a tool call', (c) => stdioCallTool(c, 'tool', {}, { tenantId: 't1' })],
  ['a discovery run', (c) => stdioDiscover(c, { tenantId: 't1' })],
];

describe.each(RUNS)('running a package: %s', (_name, run) => {
  const refused = (c: IMcpStdioConfig) => run(c).then(
    () => { throw new Error('expected the run to be refused'); },
    (error: Error) => error.message,
  );

  it('starts a package that is an exact version', async () => {
    fake.script = { kind: 'result', result: { tools: [], content: [{ type: 'text', text: 'ok' }] } };
    await run(stdio('@acme/mcp-server@1.2.3'));
    expect(hoisted.spawn).toHaveBeenCalledTimes(1);
    expect(hoisted.spawn.mock.calls[0][1]).toEqual(['-y', '--', '@acme/mcp-server@1.2.3']);
  });

  it.each([
    ['no version', '@acme/mcp-server'],
    ['a tag', '@acme/mcp-server@latest'],
    ['a range', '@acme/mcp-server@>=1.2.3'],
    ['a partial version', '@acme/mcp-server@1.2'],
  ])('refuses %s with an error that names the edit, and starts nothing', async (_label, packageName) => {
    const message = await refused(stdio(packageName));
    expect(message).toContain(`package "${packageName}" is not an exact version`);
    expect(message).toContain('Edit the server and set the package to an exact version');
    expect(message).toContain('@scope/mcp-server@1.2.3');
    expect(message).toContain('MCP_STDIO_ENFORCE_PIN_AT_RUN');
    expect(hoisted.spawn).not.toHaveBeenCalled();
  });

  it('refuses an unpinned Python package with the Python example', async () => {
    const message = await refused(stdio('mcp-server-fetch', 'uvx'));
    expect(message).toContain('mcp-server-fetch==2025.4.7');
    expect(hoisted.spawn).not.toHaveBeenCalled();
  });

  it.each(['false', '0', 'no', 'off', 'OFF', ' False '])('starts an unpinned package while MCP_STDIO_ENFORCE_PIN_AT_RUN is %j', async (value) => {
    useSettings({ MCP_STDIO_ENFORCE_PIN_AT_RUN: value });
    await run(stdio('@acme/mcp-server@latest'));
    expect(hoisted.spawn).toHaveBeenCalledTimes(1);
  });

  it.each(['', 'true', 'TRUE', 'yes', 'maybe', '1'])('keeps refusing an unpinned package when MCP_STDIO_ENFORCE_PIN_AT_RUN is %j (only an off value switches it off)', async (value) => {
    useSettings({ MCP_STDIO_ENFORCE_PIN_AT_RUN: value });
    await refused(stdio('@acme/mcp-server'));
    expect(hoisted.spawn).not.toHaveBeenCalled();
  });

  it('refuses a flag-like or unsafe package whatever the switch says', async () => {
    useSettings({ MCP_STDIO_ENFORCE_PIN_AT_RUN: 'false' });
    expect(await refused(stdio('-c'))).toMatch(/not a valid npm\/PyPI package identifier/);
    expect(await refused(stdio('pkg; rm -rf /'))).toMatch(/not a valid npm\/PyPI package identifier/);
    expect(hoisted.spawn).not.toHaveBeenCalled();
  });

  it('starts a package on the allow-list', async () => {
    useSettings({ MCP_STDIO_PACKAGE_ALLOWLIST: '@acme/*' });
    await run(stdio('@acme/anything@1.0.0'));
    expect(hoisted.spawn).toHaveBeenCalledTimes(1);
  });

  it('refuses a package that is not on the allow-list, and starts nothing', async () => {
    useSettings({ MCP_STDIO_PACKAGE_ALLOWLIST: '@acme/*' });
    const message = await refused(stdio('@evil/anything@1.0.0'));
    expect(message).toBe('Stdio MCP server not started: package "@evil/anything@1.0.0" is not on this installation\'s list of allowed stdio packages (MCP_STDIO_PACKAGE_ALLOWLIST).');
    expect(hoisted.spawn).not.toHaveBeenCalled();
  });

  it('refuses a package that is not on the allow-list even while the run-time pin is switched off', async () => {
    useSettings({ MCP_STDIO_PACKAGE_ALLOWLIST: '@acme/*', MCP_STDIO_ENFORCE_PIN_AT_RUN: 'false' });
    await refused(stdio('@evil/anything'));
    expect(hoisted.spawn).not.toHaveBeenCalled();
    await run(stdio('@acme/anything'));
    expect(hoisted.spawn).toHaveBeenCalledTimes(1);
  });

  it('does not hold a slot of the pool after a refusal', async () => {
    useSettings({ MCP_STDIO_MAX_CONCURRENT: '1', MCP_STDIO_MAX_CONCURRENT_PER_TENANT: '1' });
    await refused(stdio('@acme/mcp-server'));
    await refused(stdio('@acme/mcp-server'));
    await run(stdio('@acme/mcp-server@1.0.0'));
    expect(hoisted.spawn).toHaveBeenCalledTimes(1);
  });
});

describe('the check the sandbox runner makes before it starts or calls a package', () => {
  it('returns the trimmed spec when the package may run, and throws the same errors as the host runner when it may not', () => {
    expect(assertStdioPackageRunnable('  @acme/mcp-server@1.2.3 ', 'npx')).toBe('@acme/mcp-server@1.2.3');
    expect(() => assertStdioPackageRunnable('@acme/mcp-server', 'npx')).toThrow(/not an exact version/);
    useSettings({ MCP_STDIO_PACKAGE_ALLOWLIST: '@acme/*' });
    expect(() => assertStdioPackageRunnable('@evil/x@1.0.0', 'npx')).toThrow(/allowed stdio packages/);
  });
});
