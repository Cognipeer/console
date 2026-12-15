/**
 * The cross-site check of the console API (crossSiteGuard.ts): which requests that only the session cookie vouches
 * for are refused. Pure: the method and the headers decide.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const cfg = vi.hoisted(() => ({
  appUrl: 'https://console.example',
  allowedOrigins: [] as string[],
}));

vi.mock('@/lib/core/config', () => ({
  getConfig: () => ({ app: { url: cfg.appUrl }, cors: { allowedOrigins: cfg.allowedOrigins } }),
}));
vi.mock('@/lib/core/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { crossSiteReason } from '@/server/api/crossSiteGuard';

type Headers = Record<string, string | string[] | undefined>;
const req = (method: string, headers: Headers = {}) =>
  ({ method, headers: { host: 'console.example', ...headers } }) as Parameters<typeof crossSiteReason>[0];

const STATE_CHANGING = ['POST', 'PUT', 'PATCH', 'DELETE'] as const;

beforeEach(() => {
  cfg.appUrl = 'https://console.example';
  cfg.allowedOrigins = [];
});

describe('crossSiteReason', () => {
  it.each(['GET', 'HEAD', 'OPTIONS', 'get'])('never refuses %s, whoever sends it', (method) => {
    expect(crossSiteReason(req(method, { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }))).toBeNull();
  });

  it.each(STATE_CHANGING)('refuses a cross-site %s (what the browser says)', (method) => {
    expect(crossSiteReason(req(method, { 'sec-fetch-site': 'cross-site' }))).toBe('cross-site');
    // also with an Origin that would be fine: the browser's own word wins
    expect(crossSiteReason(req(method, { 'sec-fetch-site': 'cross-site', origin: 'https://console.example' }))).toBe('cross-site');
    expect(crossSiteReason(req(method, { 'sec-fetch-site': 'Cross-Site' }))).toBe('cross-site');
  });

  it.each(STATE_CHANGING)('refuses a %s whose Origin is not the console\'s own or a configured one', (method) => {
    for (const origin of ['https://evil.example', 'https://other.console.example', 'https://console.example:9999', 'null', 'not a url']) {
      expect(crossSiteReason(req(method, { origin })), origin).toBe('foreign-origin');
    }
    // a same-site sibling is not the console either
    expect(crossSiteReason(req(method, { origin: 'https://evil.console.example', 'sec-fetch-site': 'same-site' }))).toBe('foreign-origin');
  });

  it.each(STATE_CHANGING)('lets a %s from the console\'s own page through', (method) => {
    expect(crossSiteReason(req(method, { origin: 'https://console.example', 'sec-fetch-site': 'same-origin' }))).toBeNull();
    expect(crossSiteReason(req(method, { origin: 'https://console.example' }))).toBeNull();
    expect(crossSiteReason(req(method, { origin: 'https://console.example', 'sec-fetch-site': 'same-site' }))).toBeNull();
  });

  it('lets through what only a configured origin can send (APP_URL, CORS_ALLOWED_ORIGINS, a forwarded host)', () => {
    cfg.allowedOrigins = ['https://dash.example', '*.team.example'];
    for (const origin of ['https://dash.example', 'https://a.team.example']) {
      expect(crossSiteReason(req('POST', { origin, host: 'internal:3000', 'sec-fetch-site': 'same-site' })), origin).toBeNull();
    }
    expect(crossSiteReason(req('POST', { origin: 'https://console.example', host: 'internal:3000' }))).toBeNull();
    expect(crossSiteReason(req('POST', { origin: 'https://public.example', host: 'internal:3000', 'x-forwarded-host': 'public.example' }))).toBeNull();
  });

  it('takes Sec-Fetch-Site: same-origin as proof, also behind a proxy that rewrites Host (the page cannot set it)', () => {
    cfg.appUrl = 'http://localhost:3000';
    expect(crossSiteReason(req('POST', { origin: 'https://public.example', host: 'internal:3000', 'sec-fetch-site': 'same-origin' }))).toBeNull();
    // ...but without it, an Origin nothing vouches for is refused
    expect(crossSiteReason(req('POST', { origin: 'https://public.example', host: 'internal:3000' }))).toBe('foreign-origin');
  });

  it.each(STATE_CHANGING)('lets a %s through that sends neither Origin nor Sec-Fetch-Site (curl, an SDK, a server)', (method) => {
    expect(crossSiteReason(req(method))).toBeNull();
    expect(crossSiteReason(req(method, { 'content-type': 'application/json', 'user-agent': 'curl/8' }))).toBeNull();
    expect(crossSiteReason(req(method, { 'sec-fetch-site': 'none' }))).toBeNull();
    expect(crossSiteReason(req(method, { origin: '' }))).toBeNull();
  });

  it.each(STATE_CHANGING)('lets a %s that carries another credential through, from any origin', (method) => {
    const foreign = { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' };
    expect(crossSiteReason(req(method, { ...foreign, authorization: 'Bearer tok' }))).toBeNull();
    expect(crossSiteReason(req(method, { ...foreign, 'x-api-key': 'key' }))).toBeNull();
    // an empty header is no credential
    expect(crossSiteReason(req(method, { ...foreign, authorization: '' }))).toBe('cross-site');
    expect(crossSiteReason(req(method, { ...foreign, authorization: '  ' }))).toBe('cross-site');
  });

  it('reads the first value of a repeated header and ignores the case of the method', () => {
    expect(crossSiteReason(req('post', { origin: ['https://evil.example', 'https://console.example'] }))).toBe('foreign-origin');
    expect(crossSiteReason(req('post', { origin: ['https://console.example'] }))).toBeNull();
    expect(crossSiteReason(req('patch', { 'sec-fetch-site': ['cross-site'] }))).toBe('cross-site');
  });
});
