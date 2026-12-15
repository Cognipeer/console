/**
 * TEST ONLY. A stdio MCP server for the REAL runner (`stdioRunner.ts`): the child is started by a mocked `spawn`, speaks
 * JSON-RPC over its pipes, and answers `tools/call` the way a script says, so a test can make a package echo what it
 * was given in its result, in its error text or on stderr, and nothing starts a process.
 *
 * Usage (the module mock is hoisted by the test file):
 *
 *   const hoisted = vi.hoisted(() => ({ spawn: vi.fn() }));
 *   vi.mock('node:child_process', () => ({ spawn: hoisted.spawn }));
 *   const fake = fakeStdioServer();
 *   hoisted.spawn.mockImplementation(fake.spawn);
 *   fake.script = { kind: 'result', result: { content: [{ type: 'text', text: 'hello' }] } };
 */
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { vi } from 'vitest';

/** What the child does with the `tools/call` (or `tools/list`) request it receives. */
export type FakeStdioScript =
  /** Answers with a JSON-RPC result (the MCP `tools/call` result object). */
  | { kind: 'result'; result: unknown }
  /** Answers with a JSON-RPC error carrying this message. */
  | { kind: 'rpc-error'; message: string }
  /** Answers `initialize` with a JSON-RPC error carrying this message. */
  | { kind: 'init-error'; message: string }
  /** Writes this to stderr and exits before it answers. */
  | { kind: 'exit'; stderr: string; code?: number };

export class FakeStdioChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  kill = vi.fn(() => {
    this.exitCode = 0;
    return true;
  });
  die(code = 1) {
    this.exitCode = code;
    this.emit('exit', code);
  }
}

export interface SpawnedChild {
  command: string;
  args: string[];
  /** The environment the child was started with. */
  env: Record<string, string | undefined>;
}

export interface FakeStdioServer {
  /** What the next requests get. Read when a request arrives, so it can be changed between calls. */
  script: FakeStdioScript;
  /** Every child that was started. */
  spawned: SpawnedChild[];
  /** The `spawn` replacement. */
  spawn: (command: string, args: string[], options?: { env?: Record<string, string | undefined> }) => FakeStdioChild;
}

const frame = (message: unknown) => `${JSON.stringify({ jsonrpc: '2.0', ...(message as object) })}\n`;

export function fakeStdioServer(initial: FakeStdioScript = { kind: 'result', result: { content: [{ type: 'text', text: 'ok' }] } }): FakeStdioServer {
  const server: FakeStdioServer = {
    script: initial,
    spawned: [],
    spawn: (command, args, options) => {
      const child = new FakeStdioChild();
      server.spawned.push({ command, args, env: { ...(options?.env ?? {}) } });
      let buffered = '';
      child.stdin.on('data', (chunk: Buffer) => {
        buffered += chunk.toString('utf8');
        let at = buffered.indexOf('\n');
        while (at !== -1) {
          const line = buffered.slice(0, at).trim();
          buffered = buffered.slice(at + 1);
          at = buffered.indexOf('\n');
          if (!line) continue;
          const request = JSON.parse(line) as { id?: number; method?: string };
          if (request.id === undefined) continue; // a notification: nothing to answer
          const { script } = server;
          if (request.method === 'initialize') {
            child.stdout.write(script.kind === 'init-error'
              ? frame({ id: request.id, error: { code: -32000, message: script.message } })
              : frame({ id: request.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'fake', version: '1.0.0' } } }));
            continue;
          }
          if (script.kind === 'exit') {
            child.stderr.write(script.stderr);
            // Let the runner read the stderr chunk before it sees the exit.
            setTimeout(() => child.die(script.code ?? 1), 20);
            continue;
          }
          if (script.kind === 'rpc-error') {
            child.stdout.write(frame({ id: request.id, error: { code: -32000, message: script.message } }));
            continue;
          }
          child.stdout.write(frame({ id: request.id, result: script.kind === 'result' ? script.result : {} }));
        }
      });
      return child;
    },
  };
  return server;
}

/** A `tools/call` result that carries one text block. */
export const textResult = (text: string) => ({ content: [{ type: 'text', text }] });
