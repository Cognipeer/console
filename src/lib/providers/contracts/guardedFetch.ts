/**
 * `fetch` for provider runtimes: every call is checked against the outbound guard of the deployment at call time
 * (the target addresses are validated and pinned for the connection, redirects are handed back instead of followed;
 * with `PROVIDER_RUNTIME_GUARD=warn` the call takes the plain `fetch` path and a refused target is only logged, see
 * `runtimeGuard`),
 * so a stored endpoint is vetted on each request and not only when the provider is saved.
 *
 * The organization is read from the request context when the call is made: it decides which private networks the
 * operator has opened (see `endpointGuardOptions`). Without one, none are opened.
 */
import { getRequestContext } from '@/lib/core/requestContext';
import { fetchSelfServed, selfServedUrl } from '@/lib/core/selfCall';
import { safeFetch } from '@/lib/security/outboundFetch';
import {
  observeProviderTarget,
  providerRuntimeGuardObserves,
  providerRuntimeGuardOptions,
} from '@/lib/services/providers/runtimeGuard';

/** Upper bound on the wait for response headers; the provider SDKs and runtimes apply their own, shorter, budgets. */
const PROVIDER_HEADERS_TIMEOUT_MS = 600_000;

export type GuardedFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface GuardedFetchOptions {
  /**
   * Called right before the request is handed to the network, only while its signal is live: after the guard's own
   * asynchronous checks (the guard options, the target's DNS validation and pin), on the plain `fetch` path too.
   */
  onDispatch?: () => void;
}

export function createGuardedFetch({ onDispatch }: GuardedFetchOptions = {}): GuardedFetch {
  return async (input, init) => {
    let url: string;
    let requestInit = init;
    if (typeof input === 'string') {
      url = input;
    } else if (input instanceof URL) {
      url = input.href;
    } else {
      url = input.url;
      requestInit = {
        method: input.method,
        headers: input.headers,
        ...(input.body ? { body: input.body, duplex: 'half' } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
        ...init,
      } as RequestInit;
    }
    // A route of this console itself (a provider served behind one of its own endpoints): over loopback, kept alive,
    // instead of out through the public address and back (see selfCall.ts). The route authenticates it as any call.
    const local = selfServedUrl(url);
    if (local) {
      if (onDispatch && !requestInit?.signal?.aborted) onDispatch();
      try {
        return await fetchSelfServed(local, requestInit);
      } catch (error) {
        // The listener stopped taking connections (this process is going down) before the request reached it:
        // nothing was sent, so it goes out the public way, to another process. Its dispatch was already reported.
        if (!connectionRefused(error) || !replayable(requestInit?.body)) throw error;
        return outbound(input, init, url, requestInit, undefined);
      }
    }
    return outbound(input, init, url, requestInit, onDispatch);
  };
}

/** The call to its address, through the outbound guard (or, in observe mode, plain `fetch`). */
async function outbound(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  url: string,
  requestInit: RequestInit | undefined,
  onDispatch: (() => void) | undefined,
): Promise<Response> {
  const tenantId = getRequestContext()?.tenantId;
  if (providerRuntimeGuardObserves()) {
    observeProviderTarget(url, tenantId);
    if (onDispatch && !requestInit?.signal?.aborted) onDispatch();
    return fetch(input, init);
  }
  return safeFetch(url, requestInit, {
    ...(await providerRuntimeGuardOptions(url, tenantId)),
    timeoutMs: PROVIDER_HEADERS_TIMEOUT_MS,
    keepAbortLinked: true,
    sensitiveHeaders: ['x-api-key', 'api-key', 'openai-organization'],
    ...(onDispatch ? { onDispatch } : {}),
  });
}

/** `fetch` failed to connect at all: the server refused the connection, so no byte of the request was sent. */
function connectionRefused(error: unknown): boolean {
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  return cause?.code === 'ECONNREFUSED';
}

/** A body that can be sent a second time (a stream is read by the first attempt). */
function replayable(body: RequestInit['body'] | undefined): boolean {
  return body == null || typeof body === 'string' || body instanceof ArrayBuffer || ArrayBuffer.isView(body)
    || body instanceof URLSearchParams || body instanceof Blob || body instanceof FormData;
}

/** Shared instance for runtimes that have no transport of their own. */
export const guardedFetch: GuardedFetch = createGuardedFetch();
