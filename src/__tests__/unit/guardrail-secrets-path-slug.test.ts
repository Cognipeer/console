/**
 * Some tools name a project folder after the working path with the separators turned into hyphens. Such a name is long
 * and varied, but every part of it is an ordinary word: the generic secret heuristic must not report it (in block mode
 * it would stop every request that carries one), while real secrets are still found.
 */
import { describe, it, expect } from 'vitest';
import { looksLikePathSlug, scanSecrets } from '@/lib/services/guardrail/families/secrets';

const SLUGS = [
  '-Users-jane-Codes-clients-acme-platform-acme-app',
  '-Users-dev-Codes-clients-acme-ai-platform-acme-platform--claude-worktrees-gov-v2',
  '-home-deploy-src-github-com-example-widgets-service-api',
  '-Users-maria-Documents-Projects-northwind-billing-backend',
  'C--Users-bob-source-repos-contoso-orders-web-frontend',
  'home_runner_work_my_company_inventory_service_main',
];

const SECRETS = [
  'k8Jd92Lq0Xv7Nb3Rt5Yw1Zc6Hm4Ps8Ua',
  'Xk2pQ9vL0zRt7YwB4nMc8HdJ3sFa6GuE1o',
  'a3f5c1e9b7d2486f90a1b2c3d4e5f6071829',
  '550e8400-e29b-41d4-a716-446655440000a1b2',
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
  'Zq8-Kd3L-Pw9X-Tn2M-Rv7B-Hy4C-Fs6J-Ua5E',
  'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789',
];

describe('generic secret heuristic and path slugs', () => {
  it.each(SLUGS)('does not report the path slug %s', (slug) => {
    expect(looksLikePathSlug(slug)).toBe(true);
    expect(scanSecrets(`project folder ${slug} opened`)).toEqual([]);
    expect(scanSecrets(slug)).toEqual([]);
  });

  it('does not report a request that only carries a slug among other text', () => {
    const text = 'Contents of /Users/jane/.claude/projects/-Users-jane-Codes-clients-acme-platform-acme-app/memory/MEMORY.md';
    expect(scanSecrets(text)).toEqual([]);
  });

  it.each(SECRETS)('still reports the random-looking token %s', (secret) => {
    expect(looksLikePathSlug(secret)).toBe(false);
    expect(scanSecrets(`token=${secret}`).some((m) => m.generic)).toBe(true);
  });

  it('still reports the vendor patterns, also inside a slug-like neighbourhood', () => {
    const aws = 'AKIAIOSFODNN7EXAMPLE';
    const github = `ghp_${'aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW3xY5'}`;
    expect(scanSecrets(`-Users-jane-Codes-acme ${aws}`).map((m) => m.patternId)).toContain('aws_access_key_id');
    expect(scanSecrets(`path -Users-jane-Codes-acme-platform-app key ${github}`).length).toBeGreaterThan(0);
    expect(scanSecrets('-Users-jane-Codes-clients-acme-platform-acme-app').length).toBe(0);
  });

  it('a short or two-part name is not a slug', () => {
    expect(looksLikePathSlug('Users-jane')).toBe(false);
    expect(looksLikePathSlug('plainwordwithoutseparatorsatallhere')).toBe(false);
  });
});
