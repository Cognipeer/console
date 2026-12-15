/**
 * `serializeMcpServer` / `serializeMcpServerFull` and the `locators` option: the remote URL, the OpenAPI upstream
 * base URL and the stdio launch arguments can carry a credential, so a caller that must not see it asks for
 * `'masked'`. Nothing else in the view changes with the option.
 */

import { describe, expect, it } from 'vitest';
import type { IMcpServer } from '@/lib/database';
import { serializeMcpServer, serializeMcpServerFull } from '@/lib/services/mcp/serialize';
import { LOCATOR_MASK, maskArgs, maskLocatorUrl } from '@/lib/services/mcp/locatorSecrets';
import { MCP_SECRET_MASK } from '@/lib/services/mcp/secretVault';

const M = LOCATOR_MASK;
const SECRETS = ['URLPASSWORD1', 'URLTOKEN2', 'BASEPASSWORD3', 'BASEKEY4', 'ARGSECRET5', 'ARGBEARER6', 'ENVSECRET7', 'SPECKEY8', 'SPECPASSWORD9'];
const SPEC_URL = 'https://svc:SPECPASSWORD9@api.example.com/v1?key=SPECKEY8&region=eu';

function record(patch: Partial<IMcpServer>): IMcpServer {
  return {
    _id: 'srv-1',
    tenantId: 'tenant-1',
    projectId: 'proj-1',
    key: 'srv',
    name: 'Server',
    status: 'active',
    sourceType: 'remote',
    upstreamAuth: { type: 'none' },
    endpointSlug: 'srv',
    createdBy: 'user-1',
    tools: [],
    ...patch,
  } as IMcpServer;
}

const remote = record({
  remoteConfig: { url: 'https://user:URLPASSWORD1@mcp.example.com:8443/v1/mcp?token=URLTOKEN2&mode=sse#frag', transport: 'streamable-http' },
});
const openapi = record({
  sourceType: 'openapi',
  openApiSpec: JSON.stringify({ openapi: '3.0.0', servers: [{ url: SPEC_URL }], paths: {} }),
  upstreamBaseUrl: 'https://svc:BASEPASSWORD3@api.example.com/v1?key=BASEKEY4',
});
const stdio = record({
  sourceType: 'stdio',
  stdioConfig: {
    runtime: 'npx',
    packageName: '@x/files@1.2.3',
    args: ['--api-key=ARGSECRET5', '--header', 'Authorization: Bearer ARGBEARER6', '--port=3000'],
    env: { API_TOKEN: 'ENVSECRET7' },
    executionMode: 'subprocess',
  },
});

const serializers = [
  ['serializeMcpServer', serializeMcpServer],
  ['serializeMcpServerFull', serializeMcpServerFull],
] as const;

describe.each(serializers)('%s locators', (_name, serialize) => {
  it('shows the stored text when asked for full', () => {
    expect(serialize(remote, { locators: 'full' }).remoteConfig?.url).toBe(remote.remoteConfig!.url);
    expect(serialize(openapi, { locators: 'full' }).upstreamBaseUrl).toBe(openapi.upstreamBaseUrl);
    expect(serialize(stdio, { locators: 'full' }).stdioConfig?.args).toEqual(stdio.stdioConfig!.args);
  });

  it('masks when no mode is given, and when the second argument is not an options bag: a caller that says nothing fails safe', () => {
    const view = (rec: IMcpServer, options?: unknown) => serialize(rec, options as never);
    for (const options of [undefined, {}, { locators: undefined }, { locators: 'other' }, 0, 3, 'full', null]) {
      expect(view(remote, options).remoteConfig?.url, String(options)).toBe(serialize(remote, { locators: 'masked' }).remoteConfig?.url);
      expect(view(openapi, options).upstreamBaseUrl, String(options)).toBe(serialize(openapi, { locators: 'masked' }).upstreamBaseUrl);
      expect(view(stdio, options).stdioConfig?.args, String(options)).toEqual(serialize(stdio, { locators: 'masked' }).stdioConfig?.args);
    }
    expect(serialize(remote).remoteConfig?.url).toContain(M);
    expect(serialize(stdio).stdioConfig?.args).toContain(`--api-key=${M}`);
    // `servers.map(serialize)` passes the index as the second argument: it is not an options bag either.
    const mapped = [remote, openapi, stdio].map((rec, index) => view(rec, index));
    expect(mapped).toHaveLength(3);
    expect(mapped[0].remoteConfig?.url).toContain(M);
    expect(mapped[1].upstreamBaseUrl).toContain(M);
    expect(mapped[2].stdioConfig?.args).toContain(`--api-key=${M}`);
    for (const rec of [remote, openapi, stdio]) {
      const text = JSON.stringify(serialize(rec));
      for (const secret of SECRETS) expect(text, secret).not.toContain(secret);
    }
  });

  it('masks the remote URL, keeping scheme, host, port and path', () => {
    const view = serialize(remote, { locators: 'masked' });
    expect(view.remoteConfig).toEqual({
      url: `https://user:${M}@mcp.example.com:8443/v1/mcp?token=${M}&mode=sse#${M}`,
      transport: 'streamable-http',
    });
  });

  it('masks the OpenAPI upstream base URL', () => {
    const view = serialize(openapi, { locators: 'masked' });
    expect(view.upstreamBaseUrl).toBe(`https://svc:${M}@api.example.com/v1?key=${M}`);
  });

  it('masks the stdio launch arguments and still masks the env values', () => {
    const view = serialize(stdio, { locators: 'masked' });
    expect(view.stdioConfig?.args).toEqual([`--api-key=${M}`, '--header', `Authorization: ${M}`, '--port=3000']);
    expect(view.stdioConfig?.env).toEqual({ API_TOKEN: MCP_SECRET_MASK });
    expect(view.stdioConfig).toMatchObject({ runtime: 'npx', packageName: '@x/files@1.2.3', executionMode: 'subprocess' });
  });

  it('leaves no secret anywhere in a masked view', () => {
    for (const rec of [remote, openapi, stdio]) {
      const text = JSON.stringify(serialize(rec, { locators: 'masked' }));
      for (const secret of SECRETS) expect(text, secret).not.toContain(secret);
    }
  });

  it('changes nothing but the locators', () => {
    for (const rec of [remote, openapi, stdio]) {
      const full = serialize(rec, { locators: 'full' }) as unknown as Record<string, unknown>;
      const masked = serialize(rec, { locators: 'masked' }) as unknown as Record<string, unknown>;
      for (const field of ['remoteConfig', 'upstreamBaseUrl', 'stdioConfig', 'openApiSpec']) {
        delete full[field];
        delete masked[field];
      }
      expect(masked).toEqual(full);
    }
  });

  it('does not touch the record it was given', () => {
    const before = JSON.stringify([remote, openapi, stdio]);
    for (const rec of [remote, openapi, stdio]) serialize(rec, { locators: 'masked' });
    expect(JSON.stringify([remote, openapi, stdio])).toBe(before);
  });

  it('serialises a record whose locators are already masked to the same view', () => {
    const view = serialize(remote, { locators: 'masked' });
    const again = serialize(
      record({ remoteConfig: { url: view.remoteConfig!.url, transport: 'streamable-http' } }),
      { locators: 'masked' },
    );
    expect(again.remoteConfig).toEqual(view.remoteConfig);
  });

  it('has nothing to mask on a server without those fields', () => {
    const plain = record({ sourceType: 'internal' });
    const masked = serialize(plain, { locators: 'masked' });
    expect(masked.remoteConfig).toBeUndefined();
    expect(masked.upstreamBaseUrl).toBeUndefined();
    expect(masked.stdioConfig).toBeUndefined();
    const noArgs = record({ sourceType: 'stdio', stdioConfig: { runtime: 'uvx', packageName: 'mcp-server-fetch==1.0.0', executionMode: 'subprocess' } });
    expect(serialize(noArgs, { locators: 'masked' }).stdioConfig?.args).toBeUndefined();
  });

  it('masks stored arguments that are not a list, whole', () => {
    const corrupt = record({
      sourceType: 'stdio',
      stdioConfig: { runtime: 'npx', packageName: 'x@1.0.0', args: '--token=abc' as unknown as string[], executionMode: 'subprocess' },
    });
    expect(serialize(corrupt, { locators: 'masked' }).stdioConfig?.args).toEqual([M]);
  });
});

describe('serializeMcpServerFull and the OpenAPI document', () => {
  it('returns the stored document only when asked for full locators; a caller that says nothing gets it masked', () => {
    expect(serializeMcpServerFull(openapi, { locators: 'full' }).openApiSpec).toBe(openapi.openApiSpec);
    const spec = serializeMcpServerFull(openapi).openApiSpec as string;
    expect(spec).not.toBe(openapi.openApiSpec);
    expect(spec).not.toContain('SPECKEY8');
    expect(spec).not.toContain('SPECPASSWORD9');
  });

  it('masks the server address inside the document, keeping it a document', () => {
    const spec = serializeMcpServerFull(openapi, { locators: 'masked' }).openApiSpec as string;
    expect(spec).not.toContain('SPECKEY8');
    expect(spec).not.toContain('SPECPASSWORD9');
    expect(JSON.parse(spec)).toEqual({ openapi: '3.0.0', servers: [{ url: `https://svc:${M}@api.example.com/v1?key=${M}&region=eu` }], paths: {} });
  });

  it('has no document to mask on a server without one, and the list view never carries it', () => {
    expect(serializeMcpServerFull(remote, { locators: 'masked' }).openApiSpec).toBeUndefined();
    expect('openApiSpec' in serializeMcpServer(openapi, { locators: 'masked' })).toBe(false);
  });
});

describe('the masked view uses the same rules as the helpers', () => {
  it('matches maskLocatorUrl and maskArgs', () => {
    expect(serializeMcpServer(remote, { locators: 'masked' }).remoteConfig?.url).toBe(maskLocatorUrl(remote.remoteConfig!.url));
    expect(serializeMcpServer(stdio, { locators: 'masked' }).stdioConfig?.args).toEqual(maskArgs(stdio.stdioConfig!.args!));
  });
});
