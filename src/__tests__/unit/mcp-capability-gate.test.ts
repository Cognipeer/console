/**
 * The launch capability gate of the MCP service (`services/mcp/capabilityGate.ts`): what a create or an update
 * needs, from the settings that decide how a server runs, and how the callbacks are asked. Pure: no database.
 */
import { describe, expect, it, vi } from 'vitest';
import type { IMcpServer, IMcpStdioConfig } from '@/lib/database';
import {
  ADMIN_MCP_PROVIDER_IDS,
  McpCapabilityForbiddenError,
  SANDBOX_MCP_PROVIDER_IDS,
  assertLaunchCapabilities,
  isMcpCapabilityForbiddenError,
  launchRequirementsForCreate,
  launchRequirementsForUpdate,
  memoizedCapabilities,
} from '@/lib/services/mcp/capabilityGate';
import { browserProvider } from '@/lib/services/mcp/internal/browserProvider';
import { sandboxInstanceProvider, sandboxProvider } from '@/lib/services/mcp/internal/sandboxProvider';
import { MCP_SECRET_MASK, sealStdioEnv } from '@/lib/services/mcp/secretVault';
import { capabilitiesAnswering } from '../helpers/mcp-capabilities';

const SUBPROCESS: IMcpStdioConfig = { runtime: 'npx', packageName: '@acme/mcp@1.0.0', executionMode: 'subprocess' };
const SANDBOX: IMcpStdioConfig = { runtime: 'npx', packageName: '@acme/mcp@1.0.0', executionMode: 'sandbox', sandbox: { templateKey: 'base' } };

const codes = (requirements: Array<{ capability: string }>) => requirements.map((r) => r.capability);

const stored = (fields: Partial<IMcpServer>): IMcpServer => ({
  _id: 'srv-1', tenantId: 't1', key: 'srv', name: 'Srv', sourceType: 'remote', status: 'active', ...fields,
} as IMcpServer);

describe('the sandbox provider ids the gate names are the providers\' own', () => {
  it('matches the two sandbox providers, so a renamed provider cannot slip past the gate', () => {
    expect([...SANDBOX_MCP_PROVIDER_IDS].sort()).toEqual([sandboxInstanceProvider.id, sandboxProvider.id].sort());
  });
});

describe('the browser provider id the gate names is the provider\'s own', () => {
  it('matches the browser provider, so a renamed provider cannot slip past the gate', () => {
    expect([...ADMIN_MCP_PROVIDER_IDS]).toEqual([browserProvider.id]);
  });
});

describe('what a create needs', () => {
  it('stdio in the default (subprocess) mode needs the subprocess capability; in the sandbox mode the sandbox one', () => {
    expect(launchRequirementsForCreate({ sourceType: 'stdio', stdioConfig: SUBPROCESS })).toEqual([{ capability: 'stdio_subprocess', field: 'stdioConfig' }]);
    expect(launchRequirementsForCreate({ sourceType: 'stdio', stdioConfig: SANDBOX })).toEqual([{ capability: 'sandbox_serving', field: 'stdioConfig' }]);
  });

  it('a stdio source without a mode, or without a config at all, is read as the stricter subprocess case', () => {
    expect(codes(launchRequirementsForCreate({ sourceType: 'stdio', stdioConfig: { executionMode: undefined as never } }))).toEqual(['stdio_subprocess']);
    expect(codes(launchRequirementsForCreate({ sourceType: 'stdio' }))).toEqual(['stdio_subprocess']);
  });

  it('a stored stdio config counts whatever source type came with it', () => {
    expect(codes(launchRequirementsForCreate({ sourceType: 'remote', stdioConfig: SUBPROCESS }))).toEqual(['stdio_subprocess']);
    expect(codes(launchRequirementsForCreate({ sourceType: 'openapi', stdioConfig: SANDBOX }))).toEqual(['sandbox_serving']);
  });

  it('an internal server on a sandbox provider needs the sandbox capability; other providers need nothing', () => {
    for (const provider of [sandboxProvider.id, sandboxInstanceProvider.id]) {
      expect(launchRequirementsForCreate({ sourceType: 'internal', internalConfig: { provider } })).toEqual([{ capability: 'sandbox_serving', field: 'internalConfig' }]);
    }
    expect(launchRequirementsForCreate({ sourceType: 'internal', internalConfig: { provider: 'knowledge-base' } })).toEqual([]);
  });

  it('an internal server on the browser provider needs the same capability as a stdio subprocess (MCP admin), naming internalConfig', () => {
    expect(launchRequirementsForCreate({ sourceType: 'internal', internalConfig: { provider: browserProvider.id } })).toEqual([{ capability: 'stdio_subprocess', field: 'internalConfig' }]);
    // the provider id is read trimmed, as the sandbox ones are
    expect(codes(launchRequirementsForCreate({ sourceType: 'internal', internalConfig: { provider: ` ${browserProvider.id} ` } }))).toEqual(['stdio_subprocess']);
    // together with a stdio subprocess config it is still one question
    expect(codes(launchRequirementsForCreate({ sourceType: 'stdio', stdioConfig: SUBPROCESS, internalConfig: { provider: browserProvider.id } }))).toEqual(['stdio_subprocess']);
    // together with a sandbox one it asks both
    expect(codes(launchRequirementsForCreate({ sourceType: 'stdio', stdioConfig: SANDBOX, internalConfig: { provider: browserProvider.id } })).sort()).toEqual(['sandbox_serving', 'stdio_subprocess']);
  });

  it('remote, OpenAPI and composite servers need nothing', () => {
    expect(launchRequirementsForCreate({ sourceType: 'remote' })).toEqual([]);
    expect(launchRequirementsForCreate({ sourceType: 'openapi' })).toEqual([]);
    expect(launchRequirementsForCreate({ sourceType: 'composite' })).toEqual([]);
    expect(launchRequirementsForCreate({})).toEqual([]);
  });

  it('a request that needs one capability twice asks it once', () => {
    expect(codes(launchRequirementsForCreate({ sourceType: 'stdio', stdioConfig: SANDBOX, internalConfig: { provider: sandboxProvider.id } }))).toEqual(['sandbox_serving']);
  });
});

describe('what an update needs', () => {
  const subprocessServer = stored({ sourceType: 'stdio', stdioConfig: SUBPROCESS });
  const sandboxServer = stored({
    sourceType: 'stdio',
    // as stored: environment sealed, the sandbox host has recorded the instance it provisioned
    stdioConfig: sealStdioEnv({ ...SANDBOX, args: ['--read-only'], env: { API_KEY: 'secret-value' }, sandbox: { templateKey: 'base', instanceId: 'inst-1' } }),
  });

  it('an update that sends neither a stdio config nor an internal config asks nothing', () => {
    expect(launchRequirementsForUpdate(subprocessServer, {})).toEqual([]);
    expect(launchRequirementsForUpdate(sandboxServer, {})).toEqual([]);
  });

  it('sending a stdio config in the subprocess mode asks for the subprocess capability, even when nothing in it changes', () => {
    expect(codes(launchRequirementsForUpdate(subprocessServer, { stdioConfig: SUBPROCESS }))).toEqual(['stdio_subprocess']);
    expect(codes(launchRequirementsForUpdate(sandboxServer, { stdioConfig: SUBPROCESS }))).toEqual(['stdio_subprocess']);
  });

  it('a sandbox server re-saved with the same launch settings asks nothing (the recorded instance and the masked environment are not changes)', () => {
    const resent: IMcpStdioConfig = { ...SANDBOX, args: ['--read-only'], env: { API_KEY: MCP_SECRET_MASK }, sandbox: { templateKey: 'base' } };
    expect(launchRequirementsForUpdate(sandboxServer, { stdioConfig: resent })).toEqual([]);
  });

  it('a sandbox server whose launch changes asks for the sandbox capability: package, arguments, environment, template, a switch of mode', () => {
    const base: IMcpStdioConfig = { ...SANDBOX, args: ['--read-only'], env: { API_KEY: MCP_SECRET_MASK }, sandbox: { templateKey: 'base' } };
    const changed: Array<[string, IMcpStdioConfig]> = [
      ['package', { ...base, packageName: '@acme/other@1.0.0' }],
      ['runtime', { ...base, runtime: 'uvx' }],
      ['arguments', { ...base, args: ['--write'] }],
      ['an environment value', { ...base, env: { API_KEY: 'a-new-value' } }],
      ['an environment name', { ...base, env: { API_KEY: MCP_SECRET_MASK, EXTRA: 'x' } }],
      ['the template', { ...base, sandbox: { templateKey: 'gpu' } }],
      ['the instance named by the caller', { ...base, sandbox: { templateKey: 'base', instanceId: 'inst-other' } }],
    ];
    for (const [what, next] of changed) {
      expect(codes(launchRequirementsForUpdate(sandboxServer, { stdioConfig: next })), what).toEqual(['sandbox_serving']);
    }
    // a server that was a subprocess one and becomes a sandbox one: the mode is part of the launch
    expect(codes(launchRequirementsForUpdate(subprocessServer, { stdioConfig: SANDBOX }))).toEqual(['sandbox_serving']);
    // a stdio config on a server that has none
    expect(codes(launchRequirementsForUpdate(stored({}), { stdioConfig: SANDBOX }))).toEqual(['sandbox_serving']);
  });

  it('an internal config for a sandbox provider asks for the sandbox capability, the stored provider counting when none is sent', () => {
    const onSandbox = stored({ sourceType: 'internal', metadata: { internal: { provider: sandboxProvider.id, instanceKey: 'tpl' } } });
    expect(codes(launchRequirementsForUpdate(onSandbox, { internalConfig: { provider: sandboxInstanceProvider.id } }))).toEqual(['sandbox_serving']);
    expect(codes(launchRequirementsForUpdate(onSandbox, { internalConfig: { provider: '' } }))).toEqual(['sandbox_serving']);
    expect(launchRequirementsForUpdate(onSandbox, {})).toEqual([]);
    const onKb = stored({ sourceType: 'internal', metadata: { internal: { provider: 'knowledge-base', instanceKey: 'kb' } } });
    expect(launchRequirementsForUpdate(onKb, { internalConfig: { provider: 'knowledge-base' } })).toEqual([]);
  });
});

describe('an internal config for the browser provider on an update', () => {
  const onKb = stored({ sourceType: 'internal', metadata: { internal: { provider: 'knowledge-base', instanceKey: 'kb' } } });
  const onBrowser = stored({ sourceType: 'internal', metadata: { internal: { provider: browserProvider.id, instanceKey: 'b1' } } });

  it('a switch to it asks for MCP admin, as a switch to a plain subprocess does', () => {
    expect(launchRequirementsForUpdate(onKb, { internalConfig: { provider: browserProvider.id } })).toEqual([{ capability: 'stdio_subprocess', field: 'internalConfig' }]);
    expect(codes(launchRequirementsForUpdate(stored({}), { internalConfig: { provider: browserProvider.id } }))).toEqual(['stdio_subprocess']);
  });

  it('pointing a browser server at another browser asks, the stored provider counting when none is sent', () => {
    expect(codes(launchRequirementsForUpdate(onBrowser, { internalConfig: { provider: browserProvider.id } }))).toEqual(['stdio_subprocess']);
    expect(codes(launchRequirementsForUpdate(onBrowser, { internalConfig: { provider: '' } }))).toEqual(['stdio_subprocess']);
  });

  it('a switch away from it, and every edit that sends no internal config, ask nothing', () => {
    expect(launchRequirementsForUpdate(onBrowser, { internalConfig: { provider: 'knowledge-base' } })).toEqual([]);
    expect(launchRequirementsForUpdate(onBrowser, {})).toEqual([]);
  });

  it('the refusal is the MCP admin one, naming internalConfig, with a message that names the level', async () => {
    const error = await assertLaunchCapabilities([{ capability: 'stdio_subprocess', field: 'internalConfig' }], capabilitiesAnswering({ stdioSubprocess: false }).capabilities).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'stdio_subprocess', field: 'internalConfig', message: 'Serving a browser over MCP needs admin access to MCP.' });
    // the plain subprocess refusal keeps its own text
    const plain = await assertLaunchCapabilities([{ capability: 'stdio_subprocess', field: 'stdioConfig' }], capabilitiesAnswering({ stdioSubprocess: false }).capabilities).catch((e: unknown) => e);
    expect(plain).toMatchObject({ message: 'Starting a stdio MCP server as a process of the gateway needs admin access to MCP.' });
  });
});

describe('asking the caller', () => {
  const need = [{ capability: 'stdio_subprocess', field: 'stdioConfig' }] as const;

  it('an absent answer is a refusal (fails closed), as is a "no"; a "yes" passes', async () => {
    await expect(assertLaunchCapabilities(need, undefined)).rejects.toBeInstanceOf(McpCapabilityForbiddenError);
    await expect(assertLaunchCapabilities(need, {})).rejects.toBeInstanceOf(McpCapabilityForbiddenError);
    await expect(assertLaunchCapabilities(need, capabilitiesAnswering({ stdioSubprocess: false }).capabilities)).rejects.toBeInstanceOf(McpCapabilityForbiddenError);
    await expect(assertLaunchCapabilities(need, capabilitiesAnswering({ stdioSubprocess: true }).capabilities)).resolves.toBeUndefined();
  });

  it('the refusal names the capability and the field; only the questions the requirements name are asked', async () => {
    const answers = capabilitiesAnswering({ stdioSubprocess: true, sandboxServing: false });
    const error = await assertLaunchCapabilities([{ capability: 'sandbox_serving', field: 'internalConfig' }], answers.capabilities).catch((e: unknown) => e);
    expect(isMcpCapabilityForbiddenError(error)).toBe(true);
    expect(error).toMatchObject({ code: 'sandbox_serving', field: 'internalConfig' });
    expect(answers.sandboxServing).toHaveBeenCalledTimes(1);
    expect(answers.stdioSubprocess).not.toHaveBeenCalled();
  });

  it('an answer that cannot be given (the policy engine is unavailable) propagates and is never read as a yes', async () => {
    const unavailable = new Error('authorization_unavailable');
    const { capabilities } = capabilitiesAnswering({ stdioSubprocess: unavailable });
    await expect(assertLaunchCapabilities(need, capabilities)).rejects.toBe(unavailable);
  });

  it('a batch is asked once per capability when the answers are memoized', async () => {
    const answers = capabilitiesAnswering({ stdioSubprocess: true });
    const asked = memoizedCapabilities(answers.capabilities);
    for (let i = 0; i < 3; i++) await assertLaunchCapabilities(need, asked);
    expect(answers.stdioSubprocess).toHaveBeenCalledTimes(1);
    // an absent callback stays absent (refuses)
    await expect(assertLaunchCapabilities([{ capability: 'sandbox_serving', field: 'stdioConfig' }], memoizedCapabilities({ stdioSubprocess: vi.fn(async () => true) }))).rejects.toBeInstanceOf(McpCapabilityForbiddenError);
    await expect(assertLaunchCapabilities(need, memoizedCapabilities(undefined))).rejects.toBeInstanceOf(McpCapabilityForbiddenError);
  });
});
