/**
 * CLIENT_API_IP_RATE_LIMIT_PER_MINUTE: unset, a hosted deployment (DEPLOYMENT_MODE=saas) that has TRUSTED_PROXIES
 * set limits each client address; a self-hosted one, and a hosted one with no trusted proxy (where the counted
 * address would be the proxy's own, shared by every caller), keep the limit off. A value set by the operator
 * always wins, 0 included.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_SAAS_CLIENT_API_IP_RATE_LIMIT_PER_MINUTE,
  getConfig,
  getConfigSource,
  setConfigSource,
  type ConfigSource,
} from '@/lib/core/config';

const originalSource = getConfigSource();

function limitWith(values: Record<string, string | undefined>): number {
  const source: ConfigSource = { name: 'test', get: (key) => values[key] };
  setConfigSource(source);
  return getConfig().rateLimit.clientApiIpPerMinute;
}

afterEach(() => {
  setConfigSource(originalSource);
});

describe('CLIENT_API_IP_RATE_LIMIT_PER_MINUTE default', () => {
  it('is on for a hosted deployment with trusted proxies', () => {
    expect(DEFAULT_SAAS_CLIENT_API_IP_RATE_LIMIT_PER_MINUTE).toBeGreaterThan(0);
    expect(limitWith({ DEPLOYMENT_MODE: 'saas', TRUSTED_PROXIES: '10.0.0.0/8' }))
      .toBe(DEFAULT_SAAS_CLIENT_API_IP_RATE_LIMIT_PER_MINUTE);
  });

  it('is off for a self-hosted deployment, with or without trusted proxies', () => {
    expect(limitWith({ DEPLOYMENT_MODE: 'onprem' })).toBe(0);
    expect(limitWith({ DEPLOYMENT_MODE: 'onprem', TRUSTED_PROXIES: '10.0.0.0/8' })).toBe(0);
  });

  it('is off while a hosted deployment has no trusted proxy', () => {
    expect(limitWith({ DEPLOYMENT_MODE: 'saas' })).toBe(0);
    expect(limitWith({ DEPLOYMENT_MODE: 'saas', TRUSTED_PROXIES: '  ' })).toBe(0);
  });

  it('follows the database provider when the mode is not set: SQLite is self-hosted', () => {
    expect(limitWith({ DB_PROVIDER: 'sqlite', TRUSTED_PROXIES: '10.0.0.0/8' })).toBe(0);
  });

  it('takes the value the operator sets, 0 included, in every mode', () => {
    expect(limitWith({ DEPLOYMENT_MODE: 'saas', TRUSTED_PROXIES: '10.0.0.0/8', CLIENT_API_IP_RATE_LIMIT_PER_MINUTE: '0' })).toBe(0);
    expect(limitWith({ DEPLOYMENT_MODE: 'saas', TRUSTED_PROXIES: '10.0.0.0/8', CLIENT_API_IP_RATE_LIMIT_PER_MINUTE: '120' })).toBe(120);
    expect(limitWith({ DEPLOYMENT_MODE: 'saas', CLIENT_API_IP_RATE_LIMIT_PER_MINUTE: '120' })).toBe(120);
    expect(limitWith({ DEPLOYMENT_MODE: 'onprem', CLIENT_API_IP_RATE_LIMIT_PER_MINUTE: '120' })).toBe(120);
  });

  it('reads a negative or non-numeric value as the default rather than as a limit', () => {
    expect(limitWith({ DEPLOYMENT_MODE: 'saas', TRUSTED_PROXIES: '10.0.0.0/8', CLIENT_API_IP_RATE_LIMIT_PER_MINUTE: '-5' })).toBe(0);
    expect(limitWith({ DEPLOYMENT_MODE: 'saas', TRUSTED_PROXIES: '10.0.0.0/8', CLIENT_API_IP_RATE_LIMIT_PER_MINUTE: 'lots' }))
      .toBe(DEFAULT_SAAS_CLIENT_API_IP_RATE_LIMIT_PER_MINUTE);
  });
});
