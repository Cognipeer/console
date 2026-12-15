/**
 * The time and output limit of one stdio MCP run (MCP_STDIO_TIMEOUT_MS, MCP_STDIO_MAX_OUTPUT_BYTES), through the real
 * runner with the child started by a mocked `spawn`: the runner reads both from `getConfig()`, so a blank, zero or
 * unreadable value leaves the default in force (it must never stop every run at once) and a valid one is honoured.
 * The parsing itself is pinned in `config-mcp-limits.test.ts`.
 */

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as config from '@/lib/core/config';
import type { IMcpStdioConfig } from '@/lib/database';

const hoisted = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: hoisted.spawn }));

import { stdioCallTool } from '@/lib/services/mcp/stdioRunner';

class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  kill = vi.fn(() => {
    this.exitCode = 0;
    return true;
  });
}

const CONFIG: IMcpStdioConfig = {
  runtime: 'npx',
  packageName: '@acme/mcp-server@1.2.3',
  executionMode: 'subprocess',
};

function useSettings(values: Record<string, string>) {
  config.setConfigSource({ name: 'test', get: (key) => ({ MCP_STDIO_ENABLED: 'true', MCP_STDIO_ISOLATE_HOME: 'false', ...values })[key] });
}

/** Start a call against a child that says nothing; the child is returned with the pending call. */
function startCall() {
  const child = new FakeChild();
  hoisted.spawn.mockImplementation(() => child);
  const call = stdioCallTool(CONFIG, 'tool', {}).then(
    () => 'resolved',
    (error: Error) => error.message,
  );
  return { child, call };
}

const reply = (id: number, result: unknown) => `${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`;

beforeEach(() => {
  hoisted.spawn.mockReset();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  config.setConfigSource({ name: 'test', get: () => undefined });
});

describe('the time limit of one stdio run', () => {
  it('is the value of MCP_STDIO_TIMEOUT_MS when it is a valid one', async () => {
    useSettings({ MCP_STDIO_TIMEOUT_MS: '5000' });
    const { call } = startCall();
    await vi.advanceTimersByTimeAsync(4_999);
    // Still waiting: neither settled yet.
    expect(await Promise.race([call, Promise.resolve('pending')])).toBe('pending');
    await vi.advanceTimersByTimeAsync(2);
    expect(await call).toBe('Stdio MCP server timed out after 5000ms');
  });

  it.each(['', 'abc', '0', '-5'])('is the default of 90 seconds, not an instant timeout, for %j', async (value) => {
    useSettings({ MCP_STDIO_TIMEOUT_MS: value });
    const { call } = startCall();
    await vi.advanceTimersByTimeAsync(89_999);
    expect(await Promise.race([call, Promise.resolve('pending')])).toBe('pending');
    await vi.advanceTimersByTimeAsync(2);
    expect(await call).toBe('Stdio MCP server timed out after 90000ms');
  });
});

describe('the output limit of one stdio run', () => {
  it('is the value of MCP_STDIO_MAX_OUTPUT_BYTES when it is a valid one (the minimum is 64 KiB)', async () => {
    useSettings({ MCP_STDIO_MAX_OUTPUT_BYTES: '65536' });
    const { child, call } = startCall();
    child.stdout.write('x'.repeat(65_537));
    expect(await call).toBe('Stdio MCP server exceeded the output size limit');
    expect(child.kill).toHaveBeenCalled();
  });

  it.each(['', 'abc', '0', '-5'])('is the default of 8 MiB, not nothing at all, for %j', async (value) => {
    useSettings({ MCP_STDIO_MAX_OUTPUT_BYTES: value });
    const { child, call } = startCall();
    // 100 KiB is far over the minimum and far under the default: the run goes on, and an answer ends it.
    child.stdout.write('x'.repeat(100 * 1024));
    child.stdout.write('\n');
    child.stdout.write(reply(1, {}));
    child.stdout.write(reply(2, { content: [{ type: 'text', text: 'ok' }] }));
    expect(await call).toBe('resolved');

    // Over the default it stops.
    useSettings({ MCP_STDIO_MAX_OUTPUT_BYTES: value });
    const second = startCall();
    second.child.stdout.write('x'.repeat(8 * 1024 * 1024 + 1));
    expect(await second.call).toBe('Stdio MCP server exceeded the output size limit');
  });
});
