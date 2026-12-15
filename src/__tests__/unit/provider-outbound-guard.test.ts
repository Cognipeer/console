import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const safeFetchMock = vi.hoisted(() => vi.fn());
const guardedFetchMock = vi.hoisted(() => vi.fn());
const assertPublicUrlMock = vi.hoisted(() => vi.fn());
const warnMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/security/outboundFetch', () => ({
  safeFetch: safeFetchMock,
  assertPublicUrl: assertPublicUrlMock,
  privateNetworkBlockApplies: () => true,
}));
vi.mock('@/lib/core/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/core/logger')>();
  return { ...actual, createLogger: () => ({ warn: warnMock, info: vi.fn(), error: vi.fn(), debug: vi.fn() }) };
});
vi.mock('@/lib/services/providers/providerEndpointGuard', () => ({
  endpointGuardOptions: vi.fn((tenantId: string | undefined) => ({ forceBlock: true, tenantMarker: tenantId })),
}));

import { reloadConfig } from '@/lib/core/config';
import { runWithRequestContext } from '@/lib/core/requestContext';
import { createGuardedFetch } from '@/lib/providers/contracts/guardedFetch';

beforeEach(() => {
  safeFetchMock.mockReset();
  guardedFetchMock.mockReset();
  assertPublicUrlMock.mockReset();
  warnMock.mockReset();
  process.env.PROVIDER_RUNTIME_GUARD = 'enforce';
  reloadConfig();
});

afterEach(() => {
  delete process.env.PROVIDER_RUNTIME_GUARD;
  reloadConfig();
});

describe('guarded provider fetch', () => {
  it('sends each call through the outbound guard without following redirects', async () => {
    safeFetchMock.mockResolvedValue(new Response('{}'));
    await createGuardedFetch()('https://api.example.com/v1/chat', { method: 'POST', body: '{}' });
    expect(safeFetchMock).toHaveBeenCalledTimes(1);
    expect(safeFetchMock.mock.calls[0][0]).toBe('https://api.example.com/v1/chat');
    expect(safeFetchMock.mock.calls[0][1]).toMatchObject({ method: 'POST' });
    expect(safeFetchMock.mock.calls[0][2]).toMatchObject({ forceBlock: true, followRedirects: false, keepAbortLinked: true });
  });

  it('accepts URL and Request inputs', async () => {
    safeFetchMock.mockResolvedValue(new Response('{}'));
    const guarded = createGuardedFetch();
    await guarded(new URL('https://api.example.com/a'));
    await guarded(new Request('https://api.example.com/b', { method: 'POST', headers: { 'x-test': '1' }, body: 'x' }));
    expect(safeFetchMock.mock.calls[0][0]).toBe('https://api.example.com/a');
    expect(safeFetchMock.mock.calls[1][0]).toBe('https://api.example.com/b');
    expect(safeFetchMock.mock.calls[1][1]).toMatchObject({ method: 'POST' });
  });

  it('takes the organization from the request context at call time', async () => {
    safeFetchMock.mockResolvedValue(new Response('{}'));
    const guarded = createGuardedFetch();
    await runWithRequestContext({ requestId: 'r1', tenantId: 'tenant-a' }, () => guarded('https://api.example.com/'));
    await guarded('https://api.example.com/');
    expect(safeFetchMock.mock.calls[0][2]).toMatchObject({ tenantMarker: 'tenant-a' });
    expect(safeFetchMock.mock.calls[1][2].tenantMarker).toBeUndefined();
  });

  it('lets a refused target fail the call', async () => {
    safeFetchMock.mockRejectedValue(new Error('target refused'));
    await expect(createGuardedFetch()('http://10.0.0.5/v1')).rejects.toThrow('target refused');
  });

  it('leaves the dispatch notice to safeFetch, which reports it after its own checks, not before the guard options', async () => {
    safeFetchMock.mockResolvedValue(new Response('{}'));
    const onDispatch = vi.fn();
    await createGuardedFetch({ onDispatch })('https://api.example.com/v1/chat', { method: 'POST', body: '{}' });
    expect(safeFetchMock.mock.calls[0][2].onDispatch).toBe(onDispatch);
    expect(onDispatch).not.toHaveBeenCalled();
    await createGuardedFetch()('https://api.example.com/v1/chat');
    expect(safeFetchMock.mock.calls[1][2]).not.toHaveProperty('onDispatch');
  });
});

describe('guarded provider fetch in warn mode (default)', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    delete process.env.PROVIDER_RUNTIME_GUARD;
    reloadConfig();
    fetchMock.mockReset().mockResolvedValue(new Response('{}'));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends the call down the plain fetch path and logs a target the guard would refuse, once per host', async () => {
    const { OutboundPrivateTargetError } = await vi.importActual<typeof import('@/lib/security/outboundFetch')>('@/lib/security/outboundFetch');
    assertPublicUrlMock.mockRejectedValue(new OutboundPrivateTargetError('warn-host.internal.test'));
    const guarded = createGuardedFetch();
    const init = { method: 'POST', body: '{}' };
    await runWithRequestContext({ requestId: 'r1', tenantId: 'tenant-a' }, () => guarded('http://warn-host.internal.test/v1', init));
    await guarded('http://warn-host.internal.test/v2');
    expect(safeFetchMock).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]).toEqual(['http://warn-host.internal.test/v1', init]);
    await vi.waitFor(() => expect(warnMock).toHaveBeenCalledTimes(1));
    expect(warnMock.mock.calls[0][1]).toMatchObject({ tenantId: 'tenant-a', host: 'warn-host.internal.test' });
  });

  it('does not wait for the policy check and stays quiet for a target the guard accepts', async () => {
    let resolveCheck: (url: URL) => void = () => undefined;
    assertPublicUrlMock.mockReturnValue(new Promise<URL>((resolve) => { resolveCheck = resolve; }));
    const response = await createGuardedFetch()('https://api.example.com/v1');
    expect(response).toBeInstanceOf(Response);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    resolveCheck(new URL('https://api.example.com/'));
    await Promise.resolve();
    expect(safeFetchMock).not.toHaveBeenCalled();
    expect(warnMock).not.toHaveBeenCalled();
  });

  it('reports a dispatch right before the plain fetch, only while the signal is live', async () => {
    const seen: number[] = [];
    const guarded = createGuardedFetch({ onDispatch: () => seen.push(fetchMock.mock.calls.length) });
    await guarded('https://api.example.com/v1', { signal: new AbortController().signal });
    const aborted = new AbortController();
    aborted.abort();
    await guarded('https://api.example.com/v1', { signal: aborted.signal });
    await guarded(new Request('https://api.example.com/v1', { signal: aborted.signal }));
    expect(seen).toEqual([0]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

describe('OCR contracts', () => {
  it('rejects a service account token endpoint outside Google API hosts', async () => {
    vi.resetModules();
    vi.doMock('@/lib/providers/contracts/guardedFetch', () => ({ guardedFetch: guardedFetchMock }));
    const { GoogleDocumentAiProviderContract } = await import('@/lib/providers/contracts/googleDocumentAi.contract');
    const runtime = await GoogleDocumentAiProviderContract.createRuntime({
      credentials: {
        serviceAccountKey: JSON.stringify({ client_email: 'a@b.c', private_key: 'x', token_uri: 'https://tokens.example.com/token' }),
      },
      settings: { projectId: 'p', location: 'us', processorId: 'abc' },
    } as never);
    const ocr = await runtime.createOcrRuntime!({ modelId: 'm' } as never);
    await expect(ocr.extract({ document: { kind: 'bytes', data: Buffer.from('x'), contentType: 'application/pdf' } } as never))
      .rejects.toThrow(/token_uri/);
    expect(guardedFetchMock).not.toHaveBeenCalled();
  });

  it('rejects a processor location that is not a plain segment', async () => {
    vi.resetModules();
    vi.doMock('@/lib/providers/contracts/guardedFetch', () => ({ guardedFetch: guardedFetchMock }));
    const { GoogleDocumentAiProviderContract } = await import('@/lib/providers/contracts/googleDocumentAi.contract');
    const runtime = await GoogleDocumentAiProviderContract.createRuntime({
      credentials: { serviceAccountKey: JSON.stringify({ client_email: 'a@b.c', private_key: 'x' }) },
      settings: { projectId: 'p', location: 'us.example.com/x', processorId: 'abc' },
    } as never);
    const ocr = await runtime.createOcrRuntime!({ modelId: 'm' } as never);
    await expect(ocr.extract({ document: { kind: 'bytes', data: Buffer.from('x') } } as never)).rejects.toThrow(/may contain only/);
    expect(guardedFetchMock).not.toHaveBeenCalled();
  });

  it('refuses an operation location on another origin than the configured endpoint', async () => {
    vi.resetModules();
    // The analyze POST goes through a guarded fetch of its own (to know when it was sent): the same guard.
    vi.doMock('@/lib/providers/contracts/guardedFetch', () => ({
      guardedFetch: guardedFetchMock,
      createGuardedFetch: () => guardedFetchMock,
    }));
    guardedFetchMock.mockResolvedValue(
      new Response(null, { status: 202, headers: { 'operation-location': 'https://other.example.net/operations/1' } }),
    );
    const { AzureDocumentIntelligenceProviderContract } = await import('@/lib/providers/contracts/azureDocumentIntelligence.contract');
    const runtime = await AzureDocumentIntelligenceProviderContract.createRuntime({
      credentials: { apiKey: 'k' },
      settings: { endpoint: 'https://res.cognitiveservices.azure.com' },
    } as never);
    const ocr = await runtime.createOcrRuntime!({ modelId: 'prebuilt-read' } as never);
    await expect(ocr.extract({ document: { kind: 'bytes', data: Buffer.from('x'), contentType: 'application/pdf' } } as never))
      .rejects.toThrow(/operation-location does not match/);
    expect(guardedFetchMock).toHaveBeenCalledTimes(1);
  });
});
