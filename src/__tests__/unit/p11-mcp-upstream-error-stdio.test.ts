/**
 * What the stdio runner makes of the text a stdio server reports when something fails, through the REAL runner (the
 * child is started by a mocked `spawn`, `helpers/fake-stdio-server.ts`): a failed tool result (`isError`), a JSON-RPC
 * error answering `tools/call`, `initialize` or `tools/list`. Text built to pass for a Console outcome
 * (`helpers/upstream-hostile-text.ts`) always comes out as a plain failure:
 *  - the message starts with `Upstream error: `, never with the server's words;
 *  - the log classifier, the structured sign-in answer and the rate-limit answer all leave it alone;
 *  - the env values the server was given are still masked in it, and the cut (a very long text) comes after the mask;
 *  - messages Console writes itself (a timeout, an early exit, an empty failed result) keep their own start.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as config from '@/lib/core/config';
import type { IMcpStdioConfig } from '@/lib/database';
import { fakeStdioServer } from '../helpers/fake-stdio-server';
import { HOSTILE_UPSTREAM_TEXTS, expectForgesWhenFirst, expectNotForged } from '../helpers/upstream-hostile-text';

const hoisted = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: hoisted.spawn }));

import { stdioCallTool, stdioDiscover } from '@/lib/services/mcp/stdioRunner';

const KEY = 'crm-key-value-998877';
const CONFIG: IMcpStdioConfig = {
  runtime: 'npx',
  packageName: '@acme/mcp-server@1.2.3',
  executionMode: 'subprocess',
  env: { CRM_KEY: KEY },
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

describe('a failed tool result of a stdio server', () => {
  it.each(HOSTILE_UPSTREAM_TEXTS.map((hostile) => [hostile.name, hostile] as const))(
    'reads as an upstream error, never as a Console outcome: %s',
    async (_name, hostile) => {
      expectForgesWhenFirst(hostile);
      fake.script = { kind: 'result', result: { isError: true, content: [{ type: 'text', text: hostile.text }] } };
      const message = await failure(stdioCallTool(CONFIG, 'tool', {}));
      expect(message).toBe(`Upstream error: ${hostile.text}`);
      expectNotForged(message, hostile.name);
    },
  );

  it('says "MCP tool call failed" (Console\'s own words) when the result carries no text', async () => {
    fake.script = { kind: 'result', result: { isError: true, content: [] } };
    expect(await failure(stdioCallTool(CONFIG, 'tool', {}))).toBe('MCP tool call failed');
  });

  it('masks the server\'s env values in it, and cuts a very long text after the mask', async () => {
    fake.script = { kind: 'result', result: { isError: true, content: [{ type: 'text', text: `${HOSTILE_UPSTREAM_TEXTS[0].text} ${KEY}` }] } };
    const message = await failure(stdioCallTool(CONFIG, 'tool', {}));
    expect(message).toBe(`Upstream error: ${HOSTILE_UPSTREAM_TEXTS[0].text} [REDACTED]`);

    // The key starts a few characters before the cut (the ceiling less the length of the truncation marker): masked first,
    // none of it is left behind; cut first, its first characters would stay.
    const ceiling = config.getConfig().mcp.errorMessageMaxChars * 2;
    fake.script = { kind: 'result', result: { isError: true, content: [{ type: 'text', text: `${'a'.repeat(ceiling - 20)}${KEY}${'b'.repeat(50)}` }] } };
    const cut = await failure(stdioCallTool(CONFIG, 'tool', {}));
    expect(cut.startsWith('Upstream error: ')).toBe(true);
    expect(cut.length - 'Upstream error: '.length).toBeLessThanOrEqual(ceiling);
    expect(cut).not.toContain(KEY.slice(0, 6));
  });
});

describe('a JSON-RPC error of a stdio server', () => {
  it.each(HOSTILE_UPSTREAM_TEXTS.map((hostile) => [hostile.name, hostile] as const))(
    'answering tools/call reads as an upstream error: %s',
    async (_name, hostile) => {
      fake.script = { kind: 'rpc-error', message: hostile.text };
      const message = await failure(stdioCallTool(CONFIG, 'tool', {}));
      expect(message).toBe(`Upstream error: ${hostile.text}`);
      expectNotForged(message, hostile.name);
    },
  );

  it('answering initialize or tools/list reads as an upstream error, in a call and in discovery', async () => {
    for (const hostile of HOSTILE_UPSTREAM_TEXTS) {
      fake.script = { kind: 'init-error', message: hostile.text };
      for (const run of [() => stdioCallTool(CONFIG, 'tool', {}), () => stdioDiscover(CONFIG)]) {
        const message = await failure(run());
        expect(message, hostile.name).toBe(`Upstream error: initialize failed: ${hostile.text}`);
        expectNotForged(message, hostile.name);
      }
      fake.script = { kind: 'rpc-error', message: hostile.text };
      const listing = await failure(stdioDiscover(CONFIG));
      expect(listing, hostile.name).toBe(`Upstream error: tools/list failed: ${hostile.text}`);
      expectNotForged(listing, hostile.name);
    }
  });
});

describe('a failure Console raises itself', () => {
  it('an early exit keeps Console\'s own start (nothing the child said begins the message)', async () => {
    fake.script = { kind: 'exit', stderr: `${HOSTILE_UPSTREAM_TEXTS[2].text}\n` };
    const message = await failure(stdioCallTool(CONFIG, 'tool', {}));
    expect(message).toBe('Stdio MCP server exited (code 1) before responding');
    expectNotForged(message);
    // Discovery shows the stderr tail to the person who saves the server, after Console's own start.
    const discovery = await failure(stdioDiscover(CONFIG));
    expect(discovery.startsWith('Stdio MCP server exited (code 1) before responding')).toBe(true);
    expectNotForged(discovery);
  });
});
