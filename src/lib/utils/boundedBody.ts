/**
 * Bounded reads of outside responses. safeFetch's timeout ends when the headers arrive, so a body read needs
 * its own deadline as well as a size cap: a slow or endless body must not hold a request or Console's memory.
 */

export class BodyLimitError extends Error {
  constructor(readonly reason: 'too_large' | 'timeout', message: string) {
    super(message);
    this.name = 'BodyLimitError';
  }
}

/** The body, up to `maxBytes`, read within `deadlineMs` (and until `signal` aborts). */
export async function readBounded(response: Response, maxBytes: number, deadlineMs: number, signal?: AbortSignal): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body.cancel().catch(() => undefined);
    throw new BodyLimitError('too_large', `The response is larger than ${maxBytes} bytes.`);
  }
  const reader = response.body.getReader();
  let stopped = false;
  const stop = () => {
    stopped = true;
    reader.cancel().catch(() => undefined);
  };
  const timer = setTimeout(stop, deadlineMs);
  signal?.addEventListener('abort', stop, { once: true });
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (stopped) throw new BodyLimitError('timeout', 'The response did not arrive in time.');
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new BodyLimitError('too_large', `The response is larger than ${maxBytes} bytes.`);
      }
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    if (stopped && !(error instanceof BodyLimitError)) throw new BodyLimitError('timeout', 'The response did not arrive in time.');
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
  return Buffer.concat(chunks);
}
