/**
 * What a stdio MCP server may say about the environment it was started with (OWASP MCP Top 10: MCP01 secret exposure),
 * through the REAL runner: the child is started by a mocked `spawn` (`fake-stdio-server.ts`) and echoes env values in
 * the text of an error it reports, in the answer to `initialize` / `tools/list`, and on stderr before it exits.
 * The stderr tail is part of the error only where a person who saves or refreshes a server reads it (discovery); the
 * error of a tool call carries none of it.
 *
 * The env values of the server's own configuration are replaced by `[REDACTED]` in every one of those texts; a value
 * shorter than six characters is not (it would collide with ordinary words); of two values where one contains the
 * other, the longer one goes first; text without a secret comes out byte for byte. The result of a successful call is
 * masked one layer up, in `executeMcpToolLocal` (`mcp-stdio-result-masking.test.ts`).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as config from '@/lib/core/config';
import type { IMcpStdioConfig } from '@/lib/database';
import { fakeStdioServer } from '../helpers/fake-stdio-server';

const hoisted = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: hoisted.spawn }));

import { stdioCallTool, stdioDiscover } from '@/lib/services/mcp/stdioRunner';

const KEY = 'crm-key-value-998877';
const CONFIG: IMcpStdioConfig = {
  runtime: 'npx',
  packageName: '@acme/mcp-server@1.2.3',
  executionMode: 'subprocess',
  // 'on' is too short to be a secret; the key is not.
  env: { CRM_KEY: KEY, FEATURE: 'on' },
};

let fake: ReturnType<typeof fakeStdioServer>;

const failure = (promise: Promise<unknown>) => promise.then(
  () => { throw new Error('expected the call to fail'); },
  (error: Error) => error.message,
);

beforeEach(() => {
  config.setConfigSource({ name: 'test', get: (key) => ({ MCP_STDIO_ENABLED: 'true', MCP_STDIO_ISOLATE_HOME: 'false' } as Record<string, string>)[key] });
  fake = fakeStdioServer();
  hoisted.spawn.mockReset();
  hoisted.spawn.mockImplementation(fake.spawn);
});

afterEach(() => {
  config.setConfigSource({ name: 'test', get: () => undefined });
});

describe('the error text of a stdio call', () => {
  it('masks an env value in the JSON-RPC error a tool call answers with', async () => {
    fake.script = { kind: 'rpc-error', message: `request rejected for CRM_KEY=${KEY} (FEATURE on)` };
    const message = await failure(stdioCallTool(CONFIG, 'tool', {}));
    expect(message).toBe('Upstream error: request rejected for CRM_KEY=[REDACTED] (FEATURE on)');
    // The child really was given the value: the mask has something to hide.
    expect(fake.spawned[0].env.CRM_KEY).toBe(KEY);
  });

  it('masks an env value in the text of a failed tool call (isError)', async () => {
    fake.script = { kind: 'result', result: { isError: true, content: [{ type: 'text', text: `bad key ${KEY}` }, { type: 'text', text: `again ${KEY}` }] } };
    const message = await failure(stdioCallTool(CONFIG, 'tool', {}));
    expect(message).toBe('Upstream error: bad key [REDACTED]\nagain [REDACTED]');
  });

  it('masks an env value in the error that answers initialize', async () => {
    fake.script = { kind: 'init-error', message: `cannot start with ${KEY}` };
    const message = await failure(stdioCallTool(CONFIG, 'tool', {}));
    expect(message).toBe('Upstream error: initialize failed: cannot start with [REDACTED]');
  });

  it('masks an env value in the errors of discovery (what a person who saves or refreshes a server is shown)', async () => {
    fake.script = { kind: 'init-error', message: `cannot start with ${KEY}` };
    expect(await failure(stdioDiscover(CONFIG))).toBe('Upstream error: initialize failed: cannot start with [REDACTED]');
  });

  it('masks an env value on the stderr tail of a server that exits before it answers (discovery)', async () => {
    fake.script = { kind: 'exit', stderr: `starting...\nfatal: CRM_KEY=${KEY} was refused\n` };
    const message = await failure(stdioDiscover(CONFIG));
    expect(message).toContain('Stdio MCP server exited (code 1) before responding');
    expect(message).toContain('CRM_KEY=[REDACTED] was refused');
    expect(message).not.toContain(KEY);
    expect(message).not.toContain(KEY.slice(0, 10));
  });

  it('masks the stderr tail before it cuts it: a value that straddles the cut leaves no part of itself', async () => {
    // The excerpt is the last 400 characters; the key starts a little before them.
    fake.script = { kind: 'exit', stderr: `${'a '.repeat(200)}${KEY}${'b'.repeat(390)}\n` };
    const message = await failure(stdioDiscover(CONFIG));
    expect(message).toContain('b'.repeat(100));
    expect(message).not.toContain(KEY.slice(-9));
    expect(message).not.toContain(KEY);
  });

  it('keeps the stderr tail out of the error of a tool call altogether', async () => {
    fake.script = { kind: 'exit', stderr: `starting...\nfatal: CRM_KEY=${KEY} was refused\nsee /srv/internal/path\n` };
    const message = await failure(stdioCallTool(CONFIG, 'tool', {}));
    expect(message).toBe('Stdio MCP server exited (code 1) before responding');
  });

  it('leaves a value shorter than six characters alone', async () => {
    fake.script = { kind: 'rpc-error', message: 'FEATURE is on, CRM_KEY is set' };
    expect(await failure(stdioCallTool(CONFIG, 'tool', {}))).toBe('Upstream error: FEATURE is on, CRM_KEY is set');
    fake.script = { kind: 'exit', stderr: 'FEATURE=on\n' };
    expect(await failure(stdioDiscover(CONFIG))).toContain('stderr: FEATURE=on');
  });

  it('masks the longer value first when one value contains the other', async () => {
    // The shorter value is listed first on purpose: the order of the list must not decide.
    const nested: IMcpStdioConfig = { ...CONFIG, env: { PREFIX: 'sk-live', TOKEN: 'sk-live-ABCDEF123456' } };
    fake.script = { kind: 'rpc-error', message: 'rejected sk-live-ABCDEF123456' };
    expect(await failure(stdioCallTool(nested, 'tool', {}))).toBe('Upstream error: rejected [REDACTED]');
    fake.script = { kind: 'exit', stderr: 'rejected sk-live-ABCDEF123456\n' };
    const message = await failure(stdioDiscover(nested));
    expect(message).toContain('rejected [REDACTED]');
    expect(message).not.toContain('ABCDEF123456');
  });

  it('leaves an error that holds no secret byte for byte, and a server without env alone', async () => {
    fake.script = { kind: 'rpc-error', message: 'Quota exceeded for project 42 (feature "on")' };
    expect(await failure(stdioCallTool(CONFIG, 'tool', {}))).toBe('Upstream error: Quota exceeded for project 42 (feature "on")');

    const bare: IMcpStdioConfig = { runtime: 'npx', packageName: '@acme/mcp-server@1.2.3', executionMode: 'subprocess' };
    fake.script = { kind: 'rpc-error', message: `echoes ${KEY}` };
    expect(await failure(stdioCallTool(bare, 'tool', {}))).toBe(`Upstream error: echoes ${KEY}`);
  });
});
