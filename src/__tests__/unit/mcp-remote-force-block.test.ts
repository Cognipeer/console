/**
 * A remote MCP server a person added for themselves (`forceBlock` on the target) is called with the private-network
 * block and is not followed through a redirect: it answers at the address that was checked. Other servers keep the
 * deployment's policy and redirect handling.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({ options: [] as Array<Record<string, unknown> | undefined> }));

vi.mock('@/lib/security/outboundFetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/security/outboundFetch')>()),
  safeFetch: vi.fn(async (_url: string, _init: unknown, options?: Record<string, unknown>) => {
    calls.options.push(options);
    return new Response('nope', { status: 503 });
  }),
}));

import { remoteListTools } from '@/lib/services/mcp/remoteMcpClient';

beforeEach(() => { calls.options.length = 0; });

describe('calls to a remote MCP server', () => {
  it("of a person's own server: private networks blocked, no redirect followed", async () => {
    await expect(remoteListTools({ url: 'https://mcp.example.com/mcp', forceBlock: true })).rejects.toThrow();
    expect(calls.options.length).toBeGreaterThan(0);
    for (const options of calls.options) expect(options).toMatchObject({ forceBlock: true, followRedirects: false });
  });

  it('of a shared server: the deployment\'s policy', async () => {
    await expect(remoteListTools({ url: 'https://mcp.example.com/mcp' })).rejects.toThrow();
    expect(calls.options.length).toBeGreaterThan(0);
    for (const options of calls.options) {
      expect(options).not.toHaveProperty('forceBlock');
      expect(options).not.toHaveProperty('followRedirects');
    }
  });
});
