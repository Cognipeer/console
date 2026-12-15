import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const verifyToken = vi.hoisted(() => vi.fn());
vi.mock('@/lib/license/token-manager', () => ({ TokenManager: { verifyToken } }));

import { middleware } from '@/middleware';
import { buildLoginPath, isCanvasLinkPagePath, safeReturnTo } from '@/lib/security/returnTo';

const BASE = 'http://console.test';
const LINK = '/canvas/cnv_0123456789abcdef01234567';

function request(path: string, token?: string): NextRequest {
  return new NextRequest(`${BASE}${path}`, token ? { headers: { cookie: `token=${token}` } } : undefined);
}

describe('isCanvasLinkPagePath', () => {
  it('matches a canvas\'s neutral link only', () => {
    expect(isCanvasLinkPagePath(LINK)).toBe(true);
    expect(isCanvasLinkPagePath(`${LINK}/`)).toBe(true);
    expect(isCanvasLinkPagePath('/canvas')).toBe(false);
    expect(isCanvasLinkPagePath('/canvas/')).toBe(false);
    expect(isCanvasLinkPagePath(`${LINK}/versions`)).toBe(false);
    expect(isCanvasLinkPagePath(`/dashboard${LINK}`)).toBe(false);
    expect(isCanvasLinkPagePath(`/api${LINK}`)).toBe(false);
  });

  it('is a valid returnTo target, and a look-alike off this origin is not', () => {
    expect(safeReturnTo(`${LINK}?v=2`)).toBe(`${LINK}?v=2`);
    expect(safeReturnTo('/p/hr-desk/canvas/cnv_0123456789abcdef01234567')).toBe('/p/hr-desk/canvas/cnv_0123456789abcdef01234567');
    for (const bad of [`//evil.example${LINK}`, `https://evil.example${LINK}`, `/\\evil.example${LINK}`, `/%2Fevil.example${LINK}`]) {
      expect(safeReturnTo(bad), bad).toBe('/dashboard');
      expect(buildLoginPath(bad), bad).toBe('/login');
    }
  });
});

describe('middleware: canvas links', () => {
  beforeEach(() => {
    verifyToken.mockReset();
  });

  it('sends a cookie-less visitor to login with the way back, the version kept', async () => {
    const res = await middleware(request(`${LINK}?v=2`));
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe(`${BASE}/login?returnTo=${encodeURIComponent(`${LINK}?v=2`)}`);
  });

  it('keeps returnTo for an invalid token and clears the cookie', async () => {
    verifyToken.mockResolvedValue(null);
    const res = await middleware(request(LINK, 'garbage'));
    expect(res.headers.get('location')).toBe(`${BASE}/login?returnTo=${encodeURIComponent(LINK)}`);
    expect(res.headers.get('set-cookie')).toMatch(/token=;/);
  });

  it('does not add returnTo to look-alike paths', async () => {
    const res = await middleware(request(`${LINK}/versions`));
    expect(res.headers.get('location')).toBe(`${BASE}/login`);
  });

  it('keeps images on this origin on the canvas page, like on the portal pages', async () => {
    verifyToken.mockResolvedValue({
      userId: 'u1', email: 'u1@x.io', role: 'admin', tenantId: 't1', tenantSlug: 'acme', tenantDbName: 'tenant_acme',
      licenseType: 'ENTERPRISE', features: [],
    });
    expect((await middleware(request(LINK, 'valid'))).headers.get('content-security-policy')).toBe("img-src 'self' data: blob:");
    expect((await middleware(request('/dashboard', 'valid'))).headers.get('content-security-policy')).toBeNull();
  });
});
