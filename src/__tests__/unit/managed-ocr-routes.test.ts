/**
 * Managed OCR through the operator's routes: one hold before the first upstream call, at the pages the document is
 * expected to have (a PDF's page count, an image is one page, at most the pages asked for); the OCR runtime built from
 * the route's connection; settled at the pages the provider reports (the estimate, flagged, when it reports none); the
 * hold returned on a failure; the next route tried on a capacity fault; a failure reaching the caller as a generic
 * message; a URL document and a vision-LLM read refused before anything is reserved; the usage row honouring
 * `logContent`, `logErrors` and `attribution`; a caller abort (booked after the provider answered, returned before).
 * On the real Azure Document Intelligence adapter: a read the service accepted is never resubmitted and is settled on
 * its own when the caller gives up or times out; the hold returned only when the service refuses the document or
 * reports the read failed; an unknown outcome booked at the estimate, flagged.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleOcrRequest } from '@/lib/services/models/inferenceService';
import { estimateDocumentPages } from '@/lib/services/models/documentPages';
import { PlanLimitError } from '@/lib/limits/errors';
import {
  registerManagedCreditsHost,
  resetManagedCreditsHostForTests,
  type ManagedCallInfo,
  type ManagedCreditLease,
  type ManagedRoute,
} from '@/enterprise/managed-credits';
import { flush } from '../helpers/nativeGateway';

vi.mock('@/lib/services/models/modelService', () => ({ getModelByKey: vi.fn() }));
vi.mock('@/lib/providers/contracts/guardedFetch', async (importOriginal) => {
  const guarded = vi.fn();
  return {
    ...(await importOriginal<typeof import('@/lib/providers/contracts/guardedFetch')>()),
    guardedFetch: guarded,
    // The request is "handed to the network" when the mock is called with a live signal, like the real guard.
    createGuardedFetch: ({ onDispatch }: { onDispatch?: () => void } = {}) =>
      async (input: unknown, init?: RequestInit) => {
        if (!init?.signal?.aborted) onDispatch?.();
        return guarded(input, init);
      },
  };
});
vi.mock('@/lib/services/models/runtimeService', () => ({ buildModelRuntime: vi.fn() }));
vi.mock('@/lib/services/models/usageLogger', () => ({
  logModelUsage: vi.fn().mockResolvedValue(undefined),
  calculateCost: () => ({ currency: 'USD', inputCost: 0, outputCost: 0, cachedCost: 0, cacheWriteCost: 0, totalCost: 0 }),
  costOfCreditQuote: (quote: { credits: number; usd: number; usdPerCredit: number }) => ({
    currency: 'USD', inputCost: 0, outputCost: 0, cachedCost: 0, cacheWriteCost: 0, totalCost: quote.usd, credits: quote.credits,
  }),
}));

import { getModelByKey } from '@/lib/services/models/modelService';
import { buildModelRuntime } from '@/lib/services/models/runtimeService';
import { logModelUsage } from '@/lib/services/models/usageLogger';
import { resetAllCircuits } from '@/lib/core/resilience';
import { guardedFetch } from '@/lib/providers/contracts/guardedFetch';
import { pendingCriticalTaskCount } from '@/lib/core/asyncTask';
import {
  bookOpenAcceptedReads,
  openAcceptedReadCount,
  resetAcceptedReadsForTests,
  trackAcceptedRead,
} from '@/lib/services/models/acceptedReads';
import { AzureDocumentIntelligenceProviderContract } from '@/lib/providers/contracts/azureDocumentIntelligence.contract';

const ocrModel = (over: Record<string, unknown> = {}) => ({
  _id: 'm1',
  tenantId: 'tenant-1',
  projectId: 'proj-1',
  name: 'Read',
  key: 'managed.read',
  providerKey: 'managed',
  providerDriver: 'virtual',
  category: 'ocr' as const,
  modelId: 'read',
  settings: {},
  ...over,
});

const ROUTE_A: ManagedRoute = { id: 'route-a', connectionId: 'conn-a', driver: 'up-a', modelId: 'prebuilt-read' };
const ROUTE_B: ManagedRoute = { id: 'route-b', connectionId: 'conn-b', driver: 'up-b', modelId: 'prebuilt-layout' };

let routes: ManagedRoute[] = [];
let reserveCalls: ManagedCallInfo[] = [];
let lease: ManagedCreditLease & { settle: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn>; quote: ReturnType<typeof vi.fn> };

function installHost(options: { refuse?: Error } = {}) {
  const reserve = vi.fn(async (call: ManagedCallInfo) => {
    reserveCalls.push(call);
    if (options.refuse) throw options.refuse;
    return lease;
  });
  registerManagedCreditsHost({ isManagedProvider: (ref) => ref.key === 'managed', reserve, listRoutes: () => routes });
  return reserve;
}

type Reader = ReturnType<typeof vi.fn> | { extract: unknown; submitExtract: unknown };

/** A runtime whose submission runs `extract` (a failure there = the document was not accepted) and whose job hands over its answer. */
const twoStep = (extract: ReturnType<typeof vi.fn>) => ({
  extract,
  submitExtract: vi.fn(async (input: unknown) => {
    const read = await (extract as (input: unknown) => Promise<unknown>)(input);
    return { result: async () => read };
  }),
});

/** One OCR runtime per connection, so a test can see which route a call went through. */
function wireReaders(readers: Record<string, Reader>) {
  const built: Array<{ connectionId?: string; modelId: string }> = [];
  (buildModelRuntime as ReturnType<typeof vi.fn>).mockImplementation(
    async (_db: string, _tenant: string, _key: string, _project: string, options?: { managedConnectionId?: string; allowManaged?: boolean }) => ({
      record: { key: 'managed', driver: 'virtual', type: 'model' },
      runtime: {
        createOcrRuntime: vi.fn(async (config: { modelId: string }) => {
          if (!options?.allowManaged) throw new Error('managed runtime built without allowManaged');
          built.push({ connectionId: options.managedConnectionId, modelId: config.modelId });
          const reader = readers[options.managedConnectionId ?? ''];
          return typeof reader === 'function' ? twoStep(reader) : reader;
        }),
      },
    }),
  );
  return built;
}

/** A PDF whose page tree says `count` pages (and has that many page objects). */
const pdf = (count: number) => Buffer.from([
  '%PDF-1.4',
  `1 0 obj << /Type /Pages /Kids [${Array.from({ length: count }, (_v, i) => `${i + 2} 0 R`).join(' ')}] /Count ${count} >> endobj`,
  ...Array.from({ length: count }, (_v, i) => `${i + 2} 0 obj << /Type /Page /Parent 1 0 R >> endobj`),
  '%%EOF',
].join('\n'));
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

const bytes = (data: Buffer) => ({ kind: 'bytes' as const, data, contentType: 'application/pdf' });
const call = (over: Record<string, unknown> = {}) => handleOcrRequest({
  tenantDbName: 'tenant_acme', modelKey: 'managed.read', projectId: 'proj-1', input: { document: bytes(pdf(3)) }, ...over,
} as never);
const ok = (reportedPages?: number) => vi.fn().mockResolvedValue({
  text: 'merhaba dünya',
  pages: [{ pageNumber: 1, text: 'merhaba dünya' }],
  ...(reportedPages !== undefined ? { usage: { pages: reportedPages, inputBytes: 99 } } : {}),
  invokedVia: 'native',
  raw: { secret: 'upstream-a' },
});
const fail = (status: number, message: string) => vi.fn().mockRejectedValue(Object.assign(new Error(message), { status }));

beforeEach(() => {
  vi.clearAllMocks();
  resetAllCircuits();
  resetAcceptedReadsForTests();
  routes = [ROUTE_A];
  reserveCalls = [];
  lease = {
    id: 'l1',
    settle: vi.fn(async () => {}),
    release: vi.fn(async () => {}),
    quote: vi.fn((usage: { pages?: number }) => ({ credits: (usage.pages ?? 0) * 0.75, usdPerCredit: 0.002, usd: (usage.pages ?? 0) * 0.75 * 0.002 })),
  };
  (getModelByKey as ReturnType<typeof vi.fn>).mockResolvedValue(ocrModel());
});
afterEach(() => resetManagedCreditsHostForTests());

describe('page estimate of a document', () => {
  it('counts a PDF from its page tree, an image as one page, a multi-page TIFF by its directories', () => {
    expect(estimateDocumentPages(pdf(7))).toBe(7);
    expect(estimateDocumentPages(PNG)).toBe(1);
    expect(estimateDocumentPages(Buffer.alloc(0))).toBe(1);
    // little-endian TIFF with two directories, each with no entries
    const tiff = Buffer.alloc(8 + 6 + 6);
    tiff.write('II', 0, 'latin1');
    tiff.writeUInt16LE(42, 2);
    tiff.writeUInt32LE(8, 4);
    tiff.writeUInt16LE(0, 8);
    tiff.writeUInt32LE(14, 10);
    tiff.writeUInt16LE(0, 14);
    tiff.writeUInt32LE(0, 16);
    expect(estimateDocumentPages(tiff)).toBe(2);
  });

  it('sizes a PDF without a readable page tree from its length, and caps it', () => {
    const opaque = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(120_000, 0x41)]);
    expect(estimateDocumentPages(opaque)).toBe(3);
    expect(estimateDocumentPages(pdf(5000))).toBe(2000);
  });
});

describe('managed OCR through routes', () => {
  it('holds at the PDF page estimate, books the pages the provider reports and prices the call at its credits', async () => {
    const reserve = installHost();
    const extract = ok(2);
    const built = wireReaders({ 'conn-a': extract });

    const result = await call({ attribution: { userId: 'u1' } });
    await flush();

    expect(reserve).toHaveBeenCalledTimes(1);
    expect(reserveCalls[0]).toMatchObject({
      kind: 'ocr', providerKey: 'managed', modelKey: 'managed.read', modelId: 'read', routeId: 'route-a', estimate: { pages: 3 },
    });
    expect(built).toEqual([{ connectionId: 'conn-a', modelId: 'prebuilt-read' }]);
    expect(lease.settle).toHaveBeenCalledWith({ pages: 2 });
    expect(lease.release).not.toHaveBeenCalled();
    expect(result.creditCost).toMatchObject({ totalCost: 2 * 0.75 * 0.002 });
    expect(result.response.text).toBe('merhaba dünya');
    expect(result.response.usage).toEqual({ pages: 2 });
    const row = (logModelUsage as ReturnType<typeof vi.fn>).mock.calls[0][2] as Record<string, unknown>;
    expect(row).toMatchObject({
      route: 'ocr', status: 'success', usage: { pages: 2 }, costOverride: { totalCost: 2 * 0.75 * 0.002 }, attribution: { userId: 'u1' },
    });
    // The operator's route and the provider's raw answer never reach the tenant.
    expect(JSON.stringify([result.response, row])).not.toMatch(/upstream-a|conn-a|route-a|up-a|inputBytes/);
  });

  it('books the estimate, flagged, when the provider reports no pages', async () => {
    installHost();
    wireReaders({ 'conn-a': ok() });
    await call();
    await flush();
    expect(lease.settle).toHaveBeenCalledWith({ pages: 3, estimated: true });
  });

  it('holds one page for an image, and at most the pages asked for', async () => {
    installHost();
    wireReaders({ 'conn-a': ok(1) });
    await call({ input: { document: { kind: 'bytes', data: PNG, contentType: 'image/png' } } });
    await call({ input: { document: bytes(pdf(10)), pages: [1, 2] } });
    await call({ input: { document: bytes(pdf(2)), pages: [1, 2, 3, 4] } });
    expect(reserveCalls.map((c) => c.estimate)).toEqual([{ pages: 1 }, { pages: 2 }, { pages: 2 }]);
  });

  it('does not ask the service for billable add-on features', async () => {
    installHost();
    const extract = ok(1);
    wireReaders({ 'conn-a': extract });
    await call({ input: { document: bytes(pdf(1)), features: ['tables', 'layout'], language: 'tr' } });
    expect(extract).toHaveBeenCalledTimes(1);
    const sent = extract.mock.calls[0][0] as Record<string, unknown>;
    expect(sent.features).toBeUndefined();
    expect(sent.language).toBe('tr');
  });

  it('moves to the next route on a capacity fault under one hold', async () => {
    const reserve = installHost();
    routes = [ROUTE_A, ROUTE_B];
    const built = wireReaders({ 'conn-a': fail(503, 'upstream a down'), 'conn-b': ok(3) });
    await call();
    await flush();
    expect(built).toEqual([
      { connectionId: 'conn-a', modelId: 'prebuilt-read' },
      { connectionId: 'conn-b', modelId: 'prebuilt-layout' },
    ]);
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(lease.settle).toHaveBeenCalledWith({ pages: 3 });
    expect(lease.release).not.toHaveBeenCalled();
  });

  it('returns the hold and hides the upstream text when every route fails', async () => {
    installHost();
    wireReaders({ 'conn-a': fail(401, 'bad key for upstream-a at conn-a') });
    const error = await call().catch((e: unknown) => e);
    await flush();
    expect(error).toMatchObject({ status: 503, message: 'This model is not available right now.' });
    expect(lease.release).toHaveBeenCalledWith('error');
    expect(lease.settle).not.toHaveBeenCalled();
  });

  it('a generic upstream failure keeps its status and nothing else', async () => {
    installHost();
    wireReaders({ 'conn-a': fail(429, 'rate limited by upstream-a') });
    const error = await call({ resilience: { retry: { enabled: false } } }).catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 429, message: 'Managed model provider request failed.' });
  });

  it('logs a failed call as an error row with the generic message when asked to (logErrors)', async () => {
    installHost();
    wireReaders({ 'conn-a': fail(401, 'bad key for upstream-a at conn-a') });
    await call({ logErrors: true, attribution: { userId: 'u1' } }).catch(() => undefined);
    await flush();
    const rows = (logModelUsage as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[2] as Record<string, unknown>);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      route: 'ocr', status: 'error', errorMessage: 'This model is not available right now.', attribution: { userId: 'u1' },
    });
    expect(JSON.stringify(rows[0])).not.toMatch(/upstream-a|conn-a/);
  });

  it('writes no error row without logErrors', async () => {
    installHost();
    wireReaders({ 'conn-a': fail(401, 'nope') });
    await call().catch(() => undefined);
    await flush();
    expect(logModelUsage).not.toHaveBeenCalled();
  });

  it('keeps the text of the pages out of the usage row with logContent=false', async () => {
    installHost();
    wireReaders({ 'conn-a': ok(1) });
    await call({ logContent: false });
    await call();
    await flush();
    const [quiet, loud] = (logModelUsage as ReturnType<typeof vi.fn>).mock.calls.map((c) => JSON.stringify(c[2]));
    expect(quiet).not.toContain('merhaba');
    expect(loud).toContain('merhaba');
  });

  it('a refused hold surfaces as it is, with nothing dialled', async () => {
    const refusal = new PlanLimitError({ code: 'insufficient_credits', message: 'no credits', kind: 'credits' });
    installHost({ refuse: refusal });
    const extract = ok(1);
    const built = wireReaders({ 'conn-a': extract });
    await expect(call()).rejects.toBe(refusal);
    expect(built).toEqual([]);
    expect(extract).not.toHaveBeenCalled();
  });

  it('refuses with nothing reserved when no route is live', async () => {
    const reserve = installHost();
    routes = [];
    await expect(call()).rejects.toMatchObject({ status: 503 });
    expect(reserve).not.toHaveBeenCalled();
  });

  it('refuses a document by URL with nothing reserved or dialled', async () => {
    const reserve = installHost();
    const extract = ok(1);
    const built = wireReaders({ 'conn-a': extract });
    await expect(call({ input: { document: { kind: 'url', url: 'https://example.com/a.pdf' } } }))
      .rejects.toMatchObject({ status: 400, message: expect.stringContaining('send the document bytes') });
    expect(reserve).not.toHaveBeenCalled();
    expect(built).toEqual([]);
    expect(extract).not.toHaveBeenCalled();
  });

  it('refuses a managed vision LLM used as an OCR with nothing reserved or dialled', async () => {
    const reserve = installHost();
    (getModelByKey as ReturnType<typeof vi.fn>).mockResolvedValue(
      ocrModel({ key: 'managed.vision', modelId: 'vision', category: 'llm', isMultimodal: true }),
    );
    const extract = ok(1);
    const built = wireReaders({ 'conn-a': extract });
    await expect(call({ modelKey: 'managed.vision', allowVisionLlm: true }))
      .rejects.toMatchObject({ status: 400, code: 'managed_provider_restricted', message: 'This model can only be used through the model gateway.' });
    expect(reserve).not.toHaveBeenCalled();
    expect(buildModelRuntime).not.toHaveBeenCalled();
    expect(built).toEqual([]);
  });

  it('a managed model of another category is still not an OCR model', async () => {
    const reserve = installHost();
    (getModelByKey as ReturnType<typeof vi.fn>).mockResolvedValue(ocrModel({ category: 'embedding' }));
    await expect(call()).rejects.toThrow('Model is not configured for OCR');
    expect(reserve).not.toHaveBeenCalled();
  });

  it('refuses a caller that has already given up, with nothing reserved', async () => {
    const reserve = installHost();
    wireReaders({ 'conn-a': ok(1) });
    const controller = new AbortController();
    controller.abort();
    await expect(call({ signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(reserve).not.toHaveBeenCalled();
  });

  it('books the pages when the caller stops waiting after the provider has answered, and hands nothing over', async () => {
    installHost();
    const controller = new AbortController();
    const result = vi.fn(async () => {
      controller.abort();
      return { text: 'merhaba', usage: { pages: 3 } };
    });
    wireReaders({ 'conn-a': { extract: vi.fn(), submitExtract: vi.fn(async () => ({ result })) } });
    await expect(call({ signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    await flush();
    expect(lease.settle).toHaveBeenCalledTimes(1);
    expect(lease.settle).toHaveBeenCalledWith({ pages: 3 });
    expect(lease.release).not.toHaveBeenCalled();
    expect(logModelUsage).not.toHaveBeenCalled();
  });

  it('returns the hold as cancelled when the caller aborts while the provider is working', async () => {
    installHost();
    const controller = new AbortController();
    const extract = vi.fn(() => new Promise(() => undefined));
    wireReaders({ 'conn-a': extract });
    const pending = call({ signal: controller.signal, logErrors: true });
    await vi.waitFor(() => expect(extract).toHaveBeenCalled());
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await flush();
    expect(lease.release).toHaveBeenCalledWith('cancelled');
    expect(lease.settle).not.toHaveBeenCalled();
    // A caller that gave up is not an error row.
    expect(logModelUsage).not.toHaveBeenCalled();
  });

  it('an own (unmanaged) OCR model is served as before, with no hold', async () => {
    const reserve = installHost();
    (getModelByKey as ReturnType<typeof vi.fn>).mockResolvedValue(ocrModel({ providerKey: 'mine', providerDriver: 'azure-document-intelligence' }));
    const extract = ok(2);
    (buildModelRuntime as ReturnType<typeof vi.fn>).mockResolvedValue({
      record: { key: 'mine', driver: 'azure-document-intelligence', type: 'ocr' },
      runtime: { createOcrRuntime: vi.fn(async () => ({ extract })) },
    });
    const url = { kind: 'url' as const, url: 'https://example.com/a.pdf' };
    const result = await call({ input: { document: url, features: ['tables'] } });
    expect(reserve).not.toHaveBeenCalled();
    expect(extract).toHaveBeenCalledWith({ document: url, features: ['tables'] });
    expect(result.creditCost).toBeUndefined();
    expect(result.usage).toMatchObject({ pages: 2 });
  });
});

describe('accepted reads at shutdown', () => {
  it('a read that ends within the grace is booked with its outcome, not the fallback', async () => {
    const onEnd = vi.fn(async () => {});
    const fallback = vi.fn(async () => {});
    let finish: ((value: string) => void) | undefined;
    trackAcceptedRead('test-read', new Promise<string>((resolve) => { finish = resolve; }), { onEnd, fallback });
    setTimeout(() => finish!('done'), 20);
    await bookOpenAcceptedReads(1000);
    expect(onEnd).toHaveBeenCalledWith({ status: 'fulfilled', value: 'done' });
    expect(fallback).not.toHaveBeenCalled();
    expect(openAcceptedReadCount()).toBe(0);
  });
});

describe('managed OCR on the real Azure Document Intelligence job (an accepted read is billed)', () => {
  const ENDPOINT = 'https://di.example.test';
  const OPERATION = `${ENDPOINT}/documentintelligence/documentModels/prebuilt-read/analyzeResults/op-1?api-version=2024-11-30`;
  const accepted = () => new Response(null, { status: 202, headers: { 'operation-location': OPERATION } });
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const succeeded = (pages: number) => json(200, {
    status: 'succeeded',
    analyzeResult: { content: 'merhaba', pages: Array.from({ length: pages }, (_v, i) => ({ pageNumber: i + 1, lines: [] })) },
  });
  const fetchMock = () => guardedFetch as unknown as ReturnType<typeof vi.fn>;
  const posts = () => fetchMock().mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST');

  /** The real adapter behind route A, with the network answered by `handler` (the analyze POST, then the polls). */
  async function wireAzure(handler: (init?: RequestInit) => Response | Promise<Response>) {
    fetchMock().mockImplementation(async (_input: unknown, init?: RequestInit) => handler(init));
    const runtime = await AzureDocumentIntelligenceProviderContract.createRuntime({
      credentials: { apiKey: 'test-key' },
      settings: { endpoint: ENDPOINT },
    } as never);
    (buildModelRuntime as ReturnType<typeof vi.fn>).mockResolvedValue({ record: { key: 'managed', driver: 'virtual', type: 'model' }, runtime });
  }

  it('a caller that gives up after the job is accepted keeps the hold, and the read is booked when it ends', async () => {
    installHost();
    await wireAzure((init) => (init?.method === 'POST' ? accepted() : succeeded(2)));
    const controller = new AbortController();
    const pending = call({ signal: controller.signal, logErrors: true });
    // Accepted at once; the first poll comes a second later.
    setTimeout(() => controller.abort(), 50);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(lease.release).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(lease.settle).toHaveBeenCalledWith({ pages: 2 }), { timeout: 4000 });
    expect(lease.settle).toHaveBeenCalledTimes(1);
    expect(lease.release).not.toHaveBeenCalled();
    expect(posts()).toHaveLength(1);
    expect(logModelUsage).not.toHaveBeenCalled();
  }, 10_000);

  it('a timeout while the accepted job runs neither resubmits the document nor loses the booking', async () => {
    installHost();
    await wireAzure((init) => (init?.method === 'POST' ? accepted() : succeeded(2)));
    const error = await call({ resilience: { timeoutMs: 100, retry: { enabled: true, maxAttempts: 2, initialDelayMs: 0 } } })
      .catch((e: unknown) => e);
    expect((error as Error).message).toBe('Managed model provider request failed.');
    expect(posts()).toHaveLength(1);
    await vi.waitFor(() => expect(lease.settle).toHaveBeenCalledWith({ pages: 2 }), { timeout: 4000 });
    expect(lease.settle).toHaveBeenCalledTimes(1);
    expect(lease.release).not.toHaveBeenCalled();
  }, 10_000);

  it('polls the same job again after a poll the service could not answer, and passes the caller signal to the submission', async () => {
    installHost();
    let polls = 0;
    await wireAzure((init) => {
      if (init?.method === 'POST') return accepted();
      polls += 1;
      return polls === 1 ? json(503, { error: { code: 'ServiceUnavailable' } }) : succeeded(3);
    });
    const result = await call();
    expect(result.usage).toMatchObject({ pages: 3 });
    expect(posts()).toHaveLength(1);
    expect((posts()[0][1] as RequestInit).signal).toBeInstanceOf(AbortSignal);
    expect(polls).toBe(2);
    await flush();
    expect(lease.settle).toHaveBeenCalledWith({ pages: 3 });
    expect(lease.release).not.toHaveBeenCalled();
  }, 10_000);

  it('returns the hold when the service reports that the accepted read failed, and hides its text', async () => {
    installHost();
    await wireAzure((init) => (init?.method === 'POST'
      ? accepted()
      : json(200, { status: 'failed', error: { code: 'InvalidContent', message: 'upstream-secret-detail' } })));
    const error = await call().catch((e: unknown) => e);
    expect(String((error as Error).message)).not.toContain('upstream-secret-detail');
    await flush();
    expect(lease.release).toHaveBeenCalledWith('error');
    expect(lease.settle).not.toHaveBeenCalled();
  }, 10_000);

  it('books the estimate, flagged, when the accepted read ends with an unknown outcome', async () => {
    installHost();
    await wireAzure((init) => (init?.method === 'POST' ? accepted() : json(404, { error: { code: 'NotFound' } })));
    await expect(call()).rejects.toBeTruthy();
    await flush();
    expect(lease.settle).toHaveBeenCalledWith({ pages: 3, estimated: true });
    expect(lease.release).not.toHaveBeenCalled();
  }, 10_000);

  it('a submission sent without an answer is not sent again, and is booked at the estimate instead of returned', async () => {
    installHost();
    // The service takes each request, but its answer never arrives before the attempt is cut off.
    await wireAzure((init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
    }));
    const error = await call({ resilience: { timeoutMs: 25, retry: { enabled: true, maxAttempts: 2, initialDelayMs: 0 } } })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    await flush();
    expect(posts()).toHaveLength(1);
    expect(lease.release).not.toHaveBeenCalled();
    expect(lease.settle).toHaveBeenCalledTimes(1);
    expect(lease.settle).toHaveBeenCalledWith({ pages: 3, estimated: true });
  });

  it('an acceptance without a job handle is not sent again, and is booked at the estimate instead of returned', async () => {
    installHost();
    await wireAzure(() => new Response(null, { status: 202 }));
    await expect(call({ resilience: { retry: { enabled: true, maxAttempts: 3, initialDelayMs: 0 } } })).rejects.toBeTruthy();
    await flush();
    expect(posts()).toHaveLength(1);
    expect(lease.release).not.toHaveBeenCalled();
    expect(lease.settle).toHaveBeenCalledTimes(1);
    expect(lease.settle).toHaveBeenCalledWith({ pages: 3, estimated: true });
  });

  it('an accepted read the caller left is tracked lifecycle work, and shutdown books it once at the estimate', async () => {
    installHost();
    let finishPoll: ((response: Response) => void) | undefined;
    await wireAzure((init) => (init?.method === 'POST'
      ? accepted()
      : new Promise<Response>((resolve) => { finishPoll = resolve; })));
    const controller = new AbortController();
    const pending = call({ signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(openAcceptedReadCount()).toBe(1);
    expect(pendingCriticalTaskCount()).toBeGreaterThanOrEqual(1);

    await bookOpenAcceptedReads(10);
    expect(lease.settle).toHaveBeenCalledTimes(1);
    expect(lease.settle).toHaveBeenCalledWith({ pages: 3, estimated: true });
    expect(openAcceptedReadCount()).toBe(0);

    // The read ends after shutdown booked it: not booked again.
    await vi.waitFor(() => expect(finishPoll).toBeDefined(), { timeout: 4000 });
    finishPoll!(succeeded(2));
    await vi.waitFor(() => expect(pendingCriticalTaskCount()).toBe(0), { timeout: 2000 });
    expect(lease.settle).toHaveBeenCalledTimes(1);
    expect(lease.release).not.toHaveBeenCalled();
  }, 10_000);

  it('a read accepted after the shutdown sweep began is booked at the estimate at once, and only once', async () => {
    installHost();
    let acceptPost: (() => void) | undefined;
    let finishPoll: ((response: Response) => void) | undefined;
    await wireAzure((init) => (init?.method === 'POST'
      ? new Promise<Response>((resolve) => { acceptPost = () => resolve(accepted()); })
      : new Promise<Response>((resolve) => { finishPoll = resolve; })));
    const controller = new AbortController();
    const pending = call({ signal: controller.signal });
    await vi.waitFor(() => expect(acceptPost).toBeDefined());
    // The sweep runs while the submission is still in flight: nothing is open yet.
    await bookOpenAcceptedReads(10);
    acceptPost!();
    await vi.waitFor(() => expect(lease.settle).toHaveBeenCalledWith({ pages: 3, estimated: true }));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(openAcceptedReadCount()).toBe(0);

    // The read ends later: not booked again.
    await vi.waitFor(() => expect(finishPoll).toBeDefined(), { timeout: 4000 });
    finishPoll!(succeeded(2));
    await vi.waitFor(() => expect(pendingCriticalTaskCount()).toBe(0), { timeout: 2000 });
    expect(lease.settle).toHaveBeenCalledTimes(1);
    expect(lease.release).not.toHaveBeenCalled();
  }, 10_000);

  it('returns the hold when the service does not accept the document, with no poll', async () => {
    installHost();
    await wireAzure(() => json(400, { error: { code: 'InvalidRequest' } }));
    await expect(call({ resilience: { retry: { enabled: false } } })).rejects.toBeTruthy();
    await flush();
    expect(fetchMock()).toHaveBeenCalledTimes(1);
    expect(lease.release).toHaveBeenCalledWith('error');
    expect(lease.settle).not.toHaveBeenCalled();
  });
});
