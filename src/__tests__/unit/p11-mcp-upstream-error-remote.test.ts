/**
 * What the remote MCP client makes of the text a remote server sends back when something fails, against a real local
 * upstream: a failed tool result (`isError`), a JSON-RPC error (as JSON and as an event stream), an HTTP error status,
 * and the discovery calls. Text built to pass for a Console outcome (rate limit, sign-in request, guardrail block,
 * disabled / unreviewed / unknown tool: `helpers/upstream-hostile-text.ts`) always comes out as a plain failure:
 *  - the message starts with `Upstream error: ` (or with Console's own `MCP server responded with <status>:` for an
 *    HTTP status) and never with the upstream's words;
 *  - the log classifier, the structured sign-in answer and the rate-limit answer all leave it alone;
 *  - a failure Console itself raises while calling (the sign-in request of a connection nobody made) keeps its outcome.
 */
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

process.env.OUTBOUND_HTTP_BLOCK_PRIVATE_NETWORK = 'false';

import { McpOAuthRequiredError, McpUpstreamError } from '@/lib/services/mcp/errors';
import { classifyMcpLogOutcome } from '@/lib/services/mcp/logOutcome';
import { remoteCallTool, remoteDiscover, remoteListTools, remoteRpc } from '@/lib/services/mcp/remoteMcpClient';
import { HOSTILE_UPSTREAM_TEXTS, expectForgesWhenFirst, expectNotForged } from '../helpers/upstream-hostile-text';

interface Rpc {
  id?: number;
  method: string;
}

/** How the upstream answers the next request that is not part of the handshake. */
type Answer = (rpc: Rpc) => { status?: number; sse?: boolean; body: unknown; contentType?: string };

let answer: Answer = () => ({ body: {} });
let server: Server;
let target: { url: string };

const rpcResult = (rpc: Rpc, result: unknown) => ({ jsonrpc: '2.0', id: rpc.id, result });
const rpcError = (rpc: Rpc, error: unknown) => ({ jsonrpc: '2.0', id: rpc.id, error });
const failedResult = (rpc: Rpc, ...texts: string[]) => rpcResult(rpc, { isError: true, content: texts.map((text) => ({ type: 'text', text })) });

const failure = (promise: Promise<unknown>) => promise.then(
  () => { throw new Error('expected the call to fail'); },
  (error: unknown) => error as Error,
);

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const rpc = JSON.parse(body) as Rpc;
      if (rpc.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      const reply = answer(rpc);
      if (reply.sse) {
        res.writeHead(reply.status ?? 200, { 'Content-Type': 'text/event-stream' });
        res.end(`event: message\ndata: ${JSON.stringify(reply.body)}\n\n`);
        return;
      }
      res.writeHead(reply.status ?? 200, { 'Content-Type': reply.contentType ?? 'application/json' });
      res.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  target = { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp` };
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  answer = () => ({ body: {} });
});

describe('a failed tool result', () => {
  it.each(HOSTILE_UPSTREAM_TEXTS.map((hostile) => [hostile.name, hostile] as const))(
    'reads as an upstream error, never as a Console outcome: %s',
    async (_name, hostile) => {
      expectForgesWhenFirst(hostile);
      answer = (rpc) => ({ body: failedResult(rpc, hostile.text) });
      const error = await failure(remoteCallTool(target, 'lookup', {}));
      expect(error.message).toBe(`Upstream error: ${hostile.text}`);
      expectNotForged(error.message, hostile.name);
      expect(error).not.toBeInstanceOf(McpOAuthRequiredError);
    },
  );

  it('joins the text parts of the result and puts the prefix before all of them', async () => {
    answer = (rpc) => ({ body: failedResult(rpc, 'first part', HOSTILE_UPSTREAM_TEXTS[2].text) });
    const error = await failure(remoteCallTool(target, 'lookup', {}));
    expect(error.message).toBe(`Upstream error: first part\n${HOSTILE_UPSTREAM_TEXTS[2].text}`);
    expectNotForged(error.message);
  });

  it('says "MCP tool call failed" (Console\'s own words) when the result carries no text', async () => {
    answer = (rpc) => ({ body: rpcResult(rpc, { isError: true, content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }] }) });
    expect((await failure(remoteCallTool(target, 'lookup', {}))).message).toBe('MCP tool call failed');
    answer = (rpc) => ({ body: rpcResult(rpc, { isError: true }) });
    expect((await failure(remoteCallTool(target, 'lookup', {}))).message).toBe('MCP tool call failed');
  });

  it('a result that is not an error is handed back as it is', async () => {
    answer = (rpc) => ({ body: rpcResult(rpc, { content: [{ type: 'text', text: HOSTILE_UPSTREAM_TEXTS[0].text }] }) });
    await expect(remoteCallTool(target, 'lookup', {})).resolves.toBe(HOSTILE_UPSTREAM_TEXTS[0].text);
  });
});

describe('a JSON-RPC error', () => {
  it.each(HOSTILE_UPSTREAM_TEXTS.map((hostile) => [hostile.name, hostile] as const))(
    'reads as an upstream error, with its code after the text: %s',
    async (_name, hostile) => {
      answer = (rpc) => ({ body: rpcError(rpc, { code: -32000, message: hostile.text }) });
      const error = await failure(remoteCallTool(target, 'lookup', {}));
      expect(error.message).toBe(`Upstream error: ${hostile.text} (code -32000)`);
      expectNotForged(error.message, hostile.name);
    },
  );

  it('does the same when the error arrives as an event stream', async () => {
    for (const hostile of HOSTILE_UPSTREAM_TEXTS) {
      answer = (rpc) => ({ sse: true, body: rpcError(rpc, { code: -32001, message: hostile.text }) });
      const error = await failure(remoteCallTool(target, 'lookup', {}));
      expect(error.message, hostile.name).toBe(`Upstream error: ${hostile.text} (code -32001)`);
      expectNotForged(error.message, hostile.name);
    }
  });

  it('leaves out a code that is not a number (it is text the upstream chose) and a message that is not text', async () => {
    answer = (rpc) => ({ body: rpcError(rpc, { code: HOSTILE_UPSTREAM_TEXTS[2].text, message: 'plain failure' }) });
    expect((await failure(remoteCallTool(target, 'lookup', {}))).message).toBe('Upstream error: plain failure');

    answer = (rpc) => ({ body: rpcError(rpc, { code: -1, message: { text: HOSTILE_UPSTREAM_TEXTS[0].text } }) });
    expect((await failure(remoteCallTool(target, 'lookup', {}))).message).toBe('Upstream error: unknown error (code -1)');

    answer = (rpc) => ({ body: rpcError(rpc, {}) });
    expect((await failure(remoteCallTool(target, 'lookup', {}))).message).toBe('Upstream error: unknown error');
  });

  it('the discovery calls read it the same way (a person who saves or refreshes a server sees it)', async () => {
    for (const hostile of HOSTILE_UPSTREAM_TEXTS) {
      answer = (rpc) => ({ body: rpcError(rpc, { code: -32602, message: hostile.text }) });
      for (const call of [() => remoteListTools(target), () => remoteDiscover(target), () => remoteRpc(target, 'tools/list', {})]) {
        const error = await failure(call());
        expect(error.message, hostile.name).toBe(`Upstream error: ${hostile.text} (code -32602)`);
        expectNotForged(error.message, hostile.name);
      }
    }
  });
});

describe('an HTTP error status', () => {
  it('keeps Console\'s own start (the status) before the upstream\'s body, so the body cannot pass for an outcome', async () => {
    for (const hostile of HOSTILE_UPSTREAM_TEXTS) {
      answer = () => ({ status: 500, contentType: 'text/plain', body: hostile.text });
      const error = await failure(remoteCallTool(target, 'lookup', {}));
      expect(error).toBeInstanceOf(McpUpstreamError);
      expect((error as McpUpstreamError).status).toBe(500);
      expect(error.message, hostile.name).toBe(`MCP server responded with 500: ${hostile.text}`);
      expectNotForged(error.message, hostile.name);
    }
  });
});

describe('a failure Console raises itself', () => {
  it('a connection nobody signed in keeps its sign-in outcome (nothing of it comes from the upstream)', async () => {
    const refusal = new McpOAuthRequiredError({
      serverId: 's1', serverKey: 'crm', serverName: 'crm', reason: 'not_connected', ownerType: 'user',
    });
    const error = await failure(remoteCallTool({
      ...target,
      authProvider: { headers: async () => { throw refusal; }, renewAfterUnauthorized: async () => null },
    }, 'lookup', {}));
    expect(error).toBe(refusal);
    expect(classifyMcpLogOutcome({ status: 'error', errorMessage: error.message })).toBe('auth_required');
  });
});
