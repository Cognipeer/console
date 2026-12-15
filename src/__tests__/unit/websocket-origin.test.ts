/**
 * The Origin check shared by the cookie-authenticated WebSocket upgrades (terminals, realtime socket, live
 * monitor): the console's own host and the configured origins pass, a request without Origin passes (not a
 * browser), everything else is refused.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const cfg = vi.hoisted(() => ({
  appUrl: 'https://console.example',
  allowedOrigins: [] as string[],
}));

vi.mock('@/lib/core/config', () => ({
  getConfig: () => ({ app: { url: cfg.appUrl }, cors: { allowedOrigins: cfg.allowedOrigins } }),
}));

import { isAllowedBrowserOrigin } from '@/server/api/websocketOrigin';

const req = (headers: Record<string, string | string[] | undefined>) => ({ headers }) as Parameters<typeof isAllowedBrowserOrigin>[0];

beforeEach(() => {
  cfg.appUrl = 'https://console.example';
  cfg.allowedOrigins = [];
});

describe('isAllowedBrowserOrigin', () => {
  it('passes a request without an Origin (CLI, SDK, server)', () => {
    expect(isAllowedBrowserOrigin(req({ host: 'console.example' }))).toBe(true);
    expect(isAllowedBrowserOrigin(req({ origin: '' }))).toBe(true);
  });

  it('passes the host the request was addressed to, also behind a proxy', () => {
    expect(isAllowedBrowserOrigin(req({ origin: 'https://127.0.0.1:3000', host: '127.0.0.1:3000' }))).toBe(true);
    expect(isAllowedBrowserOrigin(req({ origin: 'https://Public.Example', host: 'internal:3000', 'x-forwarded-host': 'public.example, hop.example' }))).toBe(true);
    expect(isAllowedBrowserOrigin(req({ origin: 'https://public.example', host: ['internal:3000'], 'x-forwarded-host': ['public.example'] }))).toBe(true);
  });

  it('passes APP_URL and the configured origins', () => {
    cfg.allowedOrigins = ['https://dash.example', 'https://app.example:8443'];
    expect(isAllowedBrowserOrigin(req({ origin: 'https://console.example', host: 'internal' }))).toBe(true);
    expect(isAllowedBrowserOrigin(req({ origin: 'https://dash.example', host: 'internal' }))).toBe(true);
    expect(isAllowedBrowserOrigin(req({ origin: 'https://app.example:8443', host: 'internal' }))).toBe(true);
  });

  it('passes a *.example.com entry for its subdomains only, and never a bare or TLD-wide wildcard', () => {
    cfg.allowedOrigins = ['*.team.example'];
    expect(isAllowedBrowserOrigin(req({ origin: 'https://a.team.example', host: 'internal' }))).toBe(true);
    expect(isAllowedBrowserOrigin(req({ origin: 'https://team.example', host: 'internal' }))).toBe(false);
    expect(isAllowedBrowserOrigin(req({ origin: 'https://evilteam.example', host: 'internal' }))).toBe(false);
    cfg.allowedOrigins = ['*'];
    expect(isAllowedBrowserOrigin(req({ origin: 'https://evil.example', host: 'internal' }))).toBe(false);
    cfg.allowedOrigins = ['*.com'];
    expect(isAllowedBrowserOrigin(req({ origin: 'https://evil.com', host: 'internal' }))).toBe(false);
  });

  it('refuses a foreign page, a sibling host, another port, the opaque origin and garbage', () => {
    cfg.allowedOrigins = ['https://dash.example'];
    for (const origin of [
      'https://evil.example',
      'https://other.console.example',
      'https://console.example:9999',
      'https://dash.example.evil.example',
      'null',
      'not a url',
      'file://',
    ]) {
      expect(isAllowedBrowserOrigin(req({ origin, host: 'console.example' })), origin).toBe(false);
    }
  });

  it('ignores blank and malformed configured entries', () => {
    cfg.appUrl = '';
    cfg.allowedOrigins = ['', '   ', 'not a url'];
    expect(isAllowedBrowserOrigin(req({ origin: 'https://evil.example', host: 'console.example' }))).toBe(false);
    expect(isAllowedBrowserOrigin(req({ origin: 'https://console.example', host: 'console.example' }))).toBe(true);
  });
});
