/**
 * GET /api/health/ready is public: its body carries the overall status, the process uptime, a timestamp and, per
 * check, `{ status, latencyMs }`. The messages and details of the checks (error text, node names, queue and
 * runtime facts) stay out of it; the HTTP status codes are the ones the orchestrator probes read.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const bootstrap = vi.hoisted(() => ({ ready: true }));
const logged = vi.hoisted(() => ({
  warn: [] as Array<{ message: string; meta?: Record<string, unknown> }>,
  info: [] as string[],
}));

vi.mock('@/server/bootstrap', () => ({ isApplicationReady: () => bootstrap.ready }));
vi.mock('@/lib/database', async () => {
  const { createMockDb } = await import('../helpers/db.mock');
  const db = createMockDb();
  return {
    getDatabase: vi.fn(async () => db),
    runWithTenantScope: async (_tenantDbName: string, fn: (d: unknown) => unknown) => fn(db),
  };
});
// Only the health scope is captured; every other scope keeps the real logger.
vi.mock('@/lib/core/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/core/logger')>();
  return {
    ...actual,
    createLogger: (scope: string) => (scope === 'health'
      ? {
        debug: () => {},
        info: (message: string) => { logged.info.push(message); },
        warn: (message: string, meta?: Record<string, unknown>) => { logged.warn.push({ message, meta }); },
        error: () => {},
      }
      : actual.createLogger(scope)),
  };
});

import type { FastifyInstance } from 'fastify';
import { checkHealth, registerHealthCheck, toPublicHealthReport } from '@/lib/core/health';
import { healthApiPlugin } from '@/server/api/plugins/health';
import { createFastifyApiTestApp } from '../helpers/fastify-api';

const flags = { cache: 'down' as 'ok' | 'down' };

registerHealthCheck('database', async () => ({ status: 'ok' }));
registerHealthCheck('cache', async () => (flags.cache === 'ok'
  ? { status: 'ok' }
  : { status: 'down', message: 'connect ECONNREFUSED 10.9.8.7:6379', details: { host: '10.9.8.7' } }));
registerHealthCheck('cluster', async () => ({
  status: 'ok',
  details: { thisNode: 'node-secret-name', online: 2, total: 3 },
}));
registerHealthCheck('queue', async () => {
  throw new Error('queue broker at broker.internal:5672 refused the connection');
});

let app: FastifyInstance;

beforeEach(async () => {
  bootstrap.ready = true;
  flags.cache = 'down';
  logged.warn.length = 0;
  logged.info.length = 0;
  app = await createFastifyApiTestApp(healthApiPlugin);
});

afterEach(async () => {
  await app.close();
});

const ready = () => app.inject({ method: 'GET', url: '/api/health/ready' });

describe('GET /api/health/ready: public body', () => {
  it('answers 503 for a down check and keeps status, uptime, timestamp and per-check status and latency', async () => {
    const res = await ready();
    expect(res.statusCode).toBe(503);
    const body = res.json() as ReturnType<typeof toPublicHealthReport>;
    expect(Object.keys(body).sort()).toEqual(['checks', 'status', 'timestamp', 'uptime']);
    expect(body.status).toBe('down');
    expect(typeof body.uptime).toBe('number');
    expect(Number.isNaN(Date.parse(body.timestamp))).toBe(false);
    expect(body.checks.database).toEqual({ status: 'ok', latencyMs: expect.any(Number) });
    expect(body.checks.cache).toEqual({ status: 'down', latencyMs: expect.any(Number) });
    expect(body.checks.queue).toEqual({ status: 'down', latencyMs: expect.any(Number) });
    for (const check of Object.values(body.checks)) {
      expect(Object.keys(check).every((key) => key === 'status' || key === 'latencyMs')).toBe(true);
    }
  });

  it('does not carry error text, hosts, node names or any message or details key', async () => {
    const text = (await ready()).body;
    for (const leaked of ['ECONNREFUSED', '10.9.8.7', 'node-secret-name', 'broker.internal', 'refused the connection']) {
      expect(text).not.toContain(leaked);
    }
    expect(text).not.toContain('"message"');
    expect(text).not.toContain('"details"');
  });

  it('toPublicHealthReport keeps the timing only when there is one', () => {
    const view = toPublicHealthReport({
      status: 'degraded',
      uptime: 5,
      timestamp: '2026-01-01T00:00:00.000Z',
      checks: {
        a: { status: 'degraded', message: 'text', details: { x: 1 }, latencyMs: 7 },
        b: { status: 'ok' },
      },
    });
    expect(view).toEqual({
      status: 'degraded',
      uptime: 5,
      timestamp: '2026-01-01T00:00:00.000Z',
      checks: { a: { status: 'degraded', latencyMs: 7 }, b: { status: 'ok' } },
    });
  });

  it('keeps the 503 while the server is still starting, without any check', async () => {
    bootstrap.ready = false;
    const res = await ready();
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: 'down', message: 'Server is still starting up' });
  });

  it('the in-process report still has the messages and details (the authorized view reads it)', async () => {
    const report = await checkHealth();
    expect(report.checks.cache).toMatchObject({ status: 'down', message: 'connect ECONNREFUSED 10.9.8.7:6379', details: { host: '10.9.8.7' } });
    expect(report.checks.queue.message).toContain('broker.internal');
  });
});

describe('checkHealth: a check that is not ok is logged when its state changes', () => {
  it('logs a failing check once, not on every probe, and logs the recovery', async () => {
    const state = { fails: true };
    registerHealthCheck('flappy', async () => (state.fails
      ? { status: 'degraded', message: 'upstream answered 500' }
      : { status: 'ok' }));
    const lines = (list: string[]) => list.filter((line) => line.includes('"flappy"'));

    await checkHealth();
    await checkHealth();
    await checkHealth();
    const warned = logged.warn.filter((line) => line.message.includes('"flappy"'));
    expect(warned).toHaveLength(1);
    expect(warned[0].meta).toMatchObject({ message: 'upstream answered 500' });
    expect(lines(logged.info)).toHaveLength(0);

    state.fails = false;
    await checkHealth();
    await checkHealth();
    expect(lines(logged.info)).toEqual(['Health check "flappy" recovered']);
  });
});
