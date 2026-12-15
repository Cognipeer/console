/**
 * The API's error handler: a refusal below 500 keeps Fastify's default body, a failure of ours is logged with the
 * request id and answered with the stable `internal_error` code.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const h = vi.hoisted(() => ({
  error: vi.fn(),
}));

vi.mock('@/lib/core/logger', () => ({
  createLogger: () => ({ error: h.error, warn: vi.fn(), info: vi.fn(), debug: vi.fn() }),
}));

import { apiErrorHandler } from '@/server/api/apiErrorHandler';

let app: FastifyInstance;

beforeAll(async () => {
  app = Fastify({ logger: false });
  app.addHook('onRequest', async (request) => {
    request.apiRequestId = 'req-123';
  });
  app.setErrorHandler(apiErrorHandler);
  app.get('/plain', async () => {
    throw new Error('database exploded');
  });
  app.get('/unavailable', async () => {
    throw Object.assign(new Error('upstream down'), { statusCode: 503, code: 'UPSTREAM_DOWN' });
  });
  app.get('/bad', async () => {
    throw Object.assign(new Error('name is required'), { statusCode: 400, code: 'BAD_NAME' });
  });
  app.get('/bad-plain', async () => {
    throw Object.assign(new Error('no code here'), { statusCode: 422 });
  });
  // Error classes of libraries that carry `status`, not `statusCode` (http-errors, some SDKs).
  app.get('/status-only-5xx', async () => {
    throw Object.assign(new Error('gateway said no'), { status: 502 });
  });
  app.get('/status-only-4xx', async () => {
    throw Object.assign(new Error('already exists'), { status: 409 });
  });
  app.get('/busy', async () => {
    throw Object.assign(new Error('busy'), { statusCode: 503, headers: { 'retry-after': '7' } });
  });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  h.error.mockClear();
});

describe('apiErrorHandler', () => {
  it('answers a plain error with 500, the stable code and Fastify\'s own fields, and logs the request id', async () => {
    const res = await app.inject({ method: 'GET', url: '/plain?token=secret' });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({
      statusCode: 500,
      error: 'Internal Server Error',
      message: 'database exploded',
      code: 'internal_error',
    });
    expect(h.error).toHaveBeenCalledTimes(1);
    expect(h.error).toHaveBeenCalledWith('Unhandled API error', {
      requestId: 'req-123',
      method: 'GET',
      path: '/plain',
      statusCode: 500,
      error: 'database exploded',
    });
  });

  it('keeps the status of a 5xx error, logs its own code string, and still answers internal_error', async () => {
    const res = await app.inject({ method: 'GET', url: '/unavailable' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({
      statusCode: 503,
      error: 'Service Unavailable',
      message: 'upstream down',
      code: 'internal_error',
    });
    expect(h.error).toHaveBeenCalledWith('Unhandled API error', expect.objectContaining({
      requestId: 'req-123',
      statusCode: 503,
      code: 'UPSTREAM_DOWN',
    }));
  });

  it('answers a 4xx error exactly as Fastify\'s default handler does, and does not log it', async () => {
    const res = await app.inject({ method: 'GET', url: '/bad' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      statusCode: 400,
      code: 'BAD_NAME',
      error: 'Bad Request',
      message: 'name is required',
    });
    expect(h.error).not.toHaveBeenCalled();
  });

  it('does not add a code of its own to a 4xx error that has none', async () => {
    const res = await app.inject({ method: 'GET', url: '/bad-plain' });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ statusCode: 422, error: 'Unprocessable Entity', message: 'no code here' });
    expect(res.json()).not.toHaveProperty('code', 'internal_error');
    expect(h.error).not.toHaveBeenCalled();
  });

  it('reads the status of an error that has only `status`, as Fastify does', async () => {
    const failed = await app.inject({ method: 'GET', url: '/status-only-5xx' });
    expect(failed.statusCode).toBe(502);
    expect(failed.json()).toEqual({ statusCode: 502, error: 'Bad Gateway', message: 'gateway said no', code: 'internal_error' });
    expect(h.error).toHaveBeenCalledWith('Unhandled API error', expect.objectContaining({ statusCode: 502 }));

    h.error.mockClear();
    const refused = await app.inject({ method: 'GET', url: '/status-only-4xx' });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ statusCode: 409, error: 'Conflict', message: 'already exists' });
    expect(h.error).not.toHaveBeenCalled();
  });

  it('sends the headers a 5xx error asks for', async () => {
    const res = await app.inject({ method: 'GET', url: '/busy' });
    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBe('7');
    expect(res.json()).toMatchObject({ statusCode: 503, code: 'internal_error' });
  });
});
