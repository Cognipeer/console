/**
 * A stdio run ends the whole process group, and what a package writes to stderr does not reach a caller (OWASP MCP04,
 * MCP01), with REAL child processes: `npx` starts the package it runs as a child of its own, so stopping only the
 * process the runner started would leave the server (and anything it started) running.
 *
 *  - the child here starts a grandchild, as `npx` does; when the run times out, ends normally or is stopped for its
 *    output, the grandchild must be gone too, also one that ignores SIGTERM (it is killed after the grace period);
 *  - the stderr of a failed tool call is not in the error the caller gets and is in the log, masked; the stderr of a
 *    failed discovery run is in the error (masked) and in the log.
 * POSIX only (the group kill); Windows uses `taskkill /T`, which this file cannot exercise.
 */
import { readFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as config from '@/lib/core/config';
import type { IMcpStdioConfig } from '@/lib/database';

vi.setConfig({ testTimeout: 30_000 });

const hoisted = vi.hoisted(() => ({
  spawn: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: hoisted.spawn };
});

vi.mock('@/lib/core/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/core/logger')>();
  return {
    ...actual,
    createLogger: (scope: string) => {
      const real = actual.createLogger(scope);
      if (scope !== 'mcp-stdio-runner') return real;
      return new Proxy(real, {
        get: (target, prop) => (prop === 'warn' ? hoisted.warn : Reflect.get(target, prop)),
      });
    },
  };
});

import { stdioCallTool, stdioDiscover } from '@/lib/services/mcp/stdioRunner';

const IS_POSIX = process.platform !== 'win32';
const CONFIG: IMcpStdioConfig = { runtime: 'npx', packageName: '@acme/mcp-server@1.2.3', executionMode: 'subprocess' };

/**
 * A stand-in for `npx <package>`: it starts a grandchild (recording its pid in PID_FILE), then behaves as MODE says.
 *  - hang: never answers, so the run times out;
 *  - answer: speaks MCP and answers `tools/call`, leaving the grandchild running;
 *  - stubborn: like hang, but neither it nor its grandchild stops on SIGTERM;
 *  - flood: writes more than the output limit;
 *  - fail: writes SECRET to stderr and exits with code 3 before answering.
 */
const SCRIPT = String.raw`
const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const mode = process.env.MODE;
const stubborn = mode === 'stubborn';
const grandchildSource = (stubborn ? "process.on('SIGTERM', () => {});" : '') + 'setInterval(() => {}, 1000);';
if (mode !== 'fail') {
  const grandchild = spawn(process.execPath, ['-e', grandchildSource], { stdio: 'ignore' });
  writeFileSync(process.env.PID_FILE, String(grandchild.pid));
}
if (stubborn) process.on('SIGTERM', () => {});
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
if (mode === 'fail') {
  process.stderr.write('connecting with ' + process.env.SECRET + ' failed\nsee /srv/internal/path\n');
  setTimeout(() => process.exit(3), 50);
} else if (mode === 'flood') {
  process.stdout.write('x'.repeat(200000) + '\n');
  setInterval(() => process.stdout.write('x'.repeat(200000) + '\n'), 10);
} else if (mode === 'answer') {
  require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
    const message = JSON.parse(line);
    if (message.id === undefined) return;
    if (message.method === 'initialize') send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'p2', version: '0' } } });
    else send({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'done' }] } });
  });
} else {
  setInterval(() => {}, 1000);
}
`;

let dir = '';
let pidFile = '';
let actualSpawn: typeof import('node:child_process').spawn;
let grandchildPids: number[] = [];

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function waitFor(condition: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return condition();
}

const grandchildPid = () => Number(readFileSync(pidFile, 'utf8'));

function useSettings(values: Record<string, string> = {}) {
  config.setConfigSource({
    name: 'test',
    get: (key) => ({
      DEPLOYMENT_MODE: 'onprem', MCP_STDIO_ENABLED: 'true', MCP_STDIO_ISOLATE_HOME: 'false', MCP_STDIO_TIMEOUT_MS: '1000', ...values,
    } as Record<string, string>)[key],
  });
}

/** The environment the stand-in runs with: its mode and where to write the grandchild's pid. */
const withMode = (mode: string, extra: Record<string, string> = {}): IMcpStdioConfig => ({
  ...CONFIG,
  env: { MODE: mode, PID_FILE: pidFile, ...extra },
});

beforeAll(async () => {
  actualSpawn = (await vi.importActual<typeof import('node:child_process')>('node:child_process')).spawn;
});

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'p2-stdio-group-'));
  pidFile = path.join(dir, 'grandchild.pid');
  grandchildPids = [];
  useSettings();
  hoisted.warn.mockClear();
  hoisted.spawn.mockReset();
  // The runner's own options (environment, process group) go to a real process; only the program is a stand-in.
  hoisted.spawn.mockImplementation((_command: string, _args: string[], options: object) =>
    actualSpawn(process.execPath, ['-e', SCRIPT], options));
});

afterEach(async () => {
  // Whatever a failing test left running.
  if (existsSync(pidFile)) {
    const pid = grandchildPid();
    try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  }
  for (const pid of grandchildPids) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  }
  config.setConfigSource({ name: 'test', get: () => undefined });
  rmSync(dir, { recursive: true, force: true });
});

afterAll(() => {
  hoisted.spawn.mockReset();
});

describe.skipIf(!IS_POSIX)('a run ends everything the process started', () => {
  it('stops the grandchild of a process that never answers, when the run times out', async () => {
    const failure = await stdioCallTool(withMode('hang'), 'tool', {}, { tenantId: 't1' }).catch((e: Error) => e);
    expect((failure as Error).message).toBe('Stdio MCP server timed out after 1000ms');
    const pid = grandchildPid();
    expect(pid).toBeGreaterThan(0);
    expect(await waitFor(() => !alive(pid), 6000), 'the grandchild is still running').toBe(true);
  });

  it('stops the grandchild when the run ends with an answer', async () => {
    const result = await stdioCallTool(withMode('answer'), 'tool', {}, { tenantId: 't1' });
    expect(result).toBe('done');
    const pid = grandchildPid();
    expect(await waitFor(() => !alive(pid), 6000), 'the grandchild is still running').toBe(true);
  });

  it('stops the grandchild of a discovery run as well', async () => {
    const failure = await stdioDiscover(withMode('hang'), { tenantId: 't1' }).catch((e: Error) => e);
    expect((failure as Error).message).toContain('timed out after 1000ms');
    const pid = grandchildPid();
    expect(await waitFor(() => !alive(pid), 6000), 'the grandchild is still running').toBe(true);
  });

  it('stops the grandchild of a process that writes more than the output limit', async () => {
    useSettings({ MCP_STDIO_MAX_OUTPUT_BYTES: '65536', MCP_STDIO_TIMEOUT_MS: '20000' });
    const failure = await stdioCallTool(withMode('flood'), 'tool', {}, { tenantId: 't1' }).catch((e: Error) => e);
    expect((failure as Error).message).toBe('Stdio MCP server exceeded the output size limit');
    const pid = grandchildPid();
    expect(await waitFor(() => !alive(pid), 6000), 'the grandchild is still running').toBe(true);
  });

  it('kills a process and a grandchild that ignore SIGTERM, after the grace period', async () => {
    const failure = await stdioCallTool(withMode('stubborn'), 'tool', {}, { tenantId: 't1' }).catch((e: Error) => e);
    expect((failure as Error).message).toContain('timed out');
    const pid = grandchildPid();
    // Still there right after the polite signal ...
    expect(alive(pid)).toBe(true);
    // ... and gone once the runner escalates (2 s).
    expect(await waitFor(() => !alive(pid), 8000), 'the grandchild survived SIGKILL').toBe(true);
  });

  it('runs the process as the leader of a group of its own, apart from the gateway\'s', async () => {
    const seen: Array<{ pid: number | undefined; detached: boolean | undefined; leadsGroup: boolean }> = [];
    hoisted.spawn.mockImplementation((_command: string, _args: string[], options: { detached?: boolean }) => {
      const child = actualSpawn(process.execPath, ['-e', SCRIPT], options as never);
      // A group id is the pid of its leader: this only succeeds when the child made a group of its own.
      let leadsGroup = false;
      try {
        process.kill(-(child.pid as number), 0);
        leadsGroup = true;
      } catch { /* a member of the gateway's group, not a leader */ }
      seen.push({ pid: child.pid, detached: options.detached, leadsGroup });
      return child;
    });
    await stdioCallTool(withMode('answer'), 'tool', {}, { tenantId: 't1' });
    expect(seen).toHaveLength(1);
    expect(seen[0].detached).toBe(true);
    expect(seen[0].leadsGroup).toBe(true);
    expect(seen[0].pid).not.toBe(process.pid);
  });
});

describe('what a failed run says', () => {
  const SECRET = 'registry-token-0123456789abcdef';

  it('keeps stderr out of the error of a tool call and logs it masked', async () => {
    const failure = await stdioCallTool(withMode('fail', { SECRET }), 'tool', {}, { tenantId: 't1' }).catch((e: Error) => e);
    expect((failure as Error).message).toBe('Stdio MCP server exited (code 3) before responding');

    expect(hoisted.warn).toHaveBeenCalledTimes(1);
    const [message, meta] = hoisted.warn.mock.calls[0] as [string, Record<string, unknown>];
    expect(message).toBe('Stdio MCP server run failed');
    expect(meta).toMatchObject({ reason: 'exited (code 3) before responding', package: CONFIG.packageName, runtime: 'npx', tenantId: 't1' });
    expect(String(meta.stderr)).toContain('connecting with [REDACTED] failed');
    expect(String(meta.stderr)).toContain('see /srv/internal/path');
    expect(JSON.stringify(hoisted.warn.mock.calls)).not.toContain(SECRET);
  });

  it('keeps stderr out of the timeout error of a tool call too, and logs it', async () => {
    const failure = await stdioCallTool(withMode('hang'), 'tool', {}, { tenantId: 't1' }).catch((e: Error) => e);
    expect((failure as Error).message).toBe('Stdio MCP server timed out after 1000ms');
    expect(hoisted.warn).toHaveBeenCalledTimes(1);
    expect((hoisted.warn.mock.calls[0][1] as Record<string, unknown>).reason).toBe('timeout');
    // Stopping the process ends it a moment later: that exit is not a second failure.
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(hoisted.warn).toHaveBeenCalledTimes(1);
  });

  it('puts the masked stderr in the error of a discovery run, where the person who saves or refreshes a server reads it', async () => {
    const failure = await stdioDiscover(withMode('fail', { SECRET }), { tenantId: 't1' }).catch((e: Error) => e);
    const message = (failure as Error).message;
    expect(message).toContain('Stdio MCP server exited (code 3) before responding — stderr: ');
    expect(message).toContain('connecting with [REDACTED] failed');
    expect(message).not.toContain(SECRET);
    expect(hoisted.warn).toHaveBeenCalledTimes(1);
  });

  it('logs nothing when the run succeeds', async () => {
    await stdioCallTool(withMode('answer'), 'tool', {}, { tenantId: 't1' });
    expect(hoisted.warn).not.toHaveBeenCalled();
  });
});
