/**
 * Rotating the at-rest encryption secret (`PROVIDER_ENCRYPTION_SECRET_PREVIOUS`) and the production warning for a payload
 * that only the JWT secret opens, through the REAL `utils/crypto` and the REAL configuration parser (a config source
 * stands in for the environment). Nothing is mocked but the log sink.
 *
 *   rotation   earlier secrets are tried after the current one (and before the JWT secret) to DECRYPT; new payloads are
 *              always sealed under the current secret; bound payloads (OAuth) rotate the same way
 *   warning    in production, once per process, when only the JWT secret opens a payload: no secret, payload or id in it
 *   digests    the keyed digests of MCP connector secrets do not widen: they are checked against the current and the
 *              JWT secret only, as before
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('@/lib/core/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/core/logger')>();
  return {
    ...actual,
    createLogger: (scope: string) => (scope === 'crypto'
      ? ({ warn: hoisted.warn, info: () => undefined, error: () => undefined, debug: () => undefined } as never)
      : actual.createLogger(scope)),
  };
});

import { getConfigSource, setConfigSource, type ConfigSource } from '@/lib/core/config';
import {
  decryptObject,
  decryptObjectBound,
  encryptObject,
  encryptObjectBound,
  keyedDigest,
  keyedDigestCandidates,
  resetCryptoWarningsForTests,
} from '@/lib/utils/crypto';

const A = 'a-secret-'.padEnd(40, 'a');
const B = 'b-secret-'.padEnd(40, 'b');
const C = 'c-secret-'.padEnd(40, 'c');
const JWT = 'jwt-secret-'.padEnd(40, 'j');

const originalSource = getConfigSource();

function configure(values: Record<string, string | undefined>): void {
  const source: ConfigSource = { name: 'test', get: (key) => values[key] };
  setConfigSource(source);
  resetCryptoWarningsForTests();
}

const PROD = { NODE_ENV: 'production' } as const;
const payload = { apiKey: 'sk-live-0123456789', region: 'eu' };

beforeEach(() => {
  hoisted.warn.mockClear();
});
afterEach(() => {
  setConfigSource(originalSource);
});

describe('rotating the provider secret', () => {
  it('opens a payload sealed under an earlier secret once that secret is listed, and not before', () => {
    configure({ ...PROD, PROVIDER_ENCRYPTION_SECRET: A, JWT_SECRET: JWT });
    const sealed = encryptObject(payload);

    configure({ ...PROD, PROVIDER_ENCRYPTION_SECRET: B, JWT_SECRET: JWT });
    expect(() => decryptObject(sealed)).toThrow();

    configure({ ...PROD, PROVIDER_ENCRYPTION_SECRET: B, PROVIDER_ENCRYPTION_SECRET_PREVIOUS: A, JWT_SECRET: JWT });
    expect(decryptObject(sealed)).toEqual(payload);
  });

  it('seals new payloads under the current secret only: the earlier one cannot open them', () => {
    configure({ ...PROD, PROVIDER_ENCRYPTION_SECRET: B, PROVIDER_ENCRYPTION_SECRET_PREVIOUS: A, JWT_SECRET: JWT });
    const sealed = encryptObject(payload);

    configure({ ...PROD, PROVIDER_ENCRYPTION_SECRET: B, JWT_SECRET: JWT });
    expect(decryptObject(sealed)).toEqual(payload);

    configure({ ...PROD, PROVIDER_ENCRYPTION_SECRET: A, JWT_SECRET: JWT });
    expect(() => decryptObject(sealed)).toThrow();
  });

  it('tries every listed secret, spaces and blank entries around them ignored', () => {
    configure({ ...PROD, PROVIDER_ENCRYPTION_SECRET: A, JWT_SECRET: JWT });
    const underA = encryptObject({ n: 'a' });
    configure({ ...PROD, PROVIDER_ENCRYPTION_SECRET: B, JWT_SECRET: JWT });
    const underB = encryptObject({ n: 'b' });

    configure({ ...PROD, PROVIDER_ENCRYPTION_SECRET: C, PROVIDER_ENCRYPTION_SECRET_PREVIOUS: ` ${B} , ,${A},${B}`, JWT_SECRET: JWT });
    expect(decryptObject(underA)).toEqual({ n: 'a' });
    expect(decryptObject(underB)).toEqual({ n: 'b' });
  });

  it('rotates sealed (bound) payloads the same way, and still refuses another binding', () => {
    configure({ ...PROD, PROVIDER_ENCRYPTION_SECRET: A, JWT_SECRET: JWT });
    const sealed = encryptObjectBound(payload, 'tenant-1:server-1:token');

    configure({ ...PROD, PROVIDER_ENCRYPTION_SECRET: B, JWT_SECRET: JWT });
    expect(() => decryptObjectBound(sealed, 'tenant-1:server-1:token')).toThrow();

    configure({ ...PROD, PROVIDER_ENCRYPTION_SECRET: B, PROVIDER_ENCRYPTION_SECRET_PREVIOUS: A, JWT_SECRET: JWT });
    expect(decryptObjectBound(sealed, 'tenant-1:server-1:token')).toEqual(payload);
    expect(() => decryptObjectBound(sealed, 'tenant-2:server-1:token')).toThrow();
  });

  it('is not a way to read garbage: a damaged payload still fails with the earlier secrets listed', () => {
    configure({ ...PROD, PROVIDER_ENCRYPTION_SECRET: B, PROVIDER_ENCRYPTION_SECRET_PREVIOUS: A, JWT_SECRET: JWT });
    const sealed = encryptObject(payload);
    const bytes = Buffer.from(sealed, 'base64');
    bytes[bytes.length - 1] ^= 0xff;
    expect(() => decryptObject(bytes.toString('base64'))).toThrow();
    expect(hoisted.warn).not.toHaveBeenCalled();
  });

  it('keeps production from sealing under the JWT secret, with or without an earlier secret listed', () => {
    configure({ ...PROD, JWT_SECRET: JWT });
    expect(() => encryptObject(payload)).toThrow(/Encryption secret is not configured/);
    configure({ ...PROD, PROVIDER_ENCRYPTION_SECRET_PREVIOUS: A, JWT_SECRET: JWT });
    expect(() => encryptObject(payload)).toThrow(/Encryption secret is not configured/);
  });
});

describe('a payload that only the JWT secret opens', () => {
  /** Sealed the way an earlier version did: before the dedicated secret existed (outside production). */
  function legacySealed(): string {
    configure({ JWT_SECRET: JWT });
    return encryptObject(payload);
  }

  it('is opened, and in production says so once per process', () => {
    const sealed = legacySealed();
    configure({ ...PROD, PROVIDER_ENCRYPTION_SECRET: A, JWT_SECRET: JWT });
    expect(decryptObject(sealed)).toEqual(payload);
    expect(decryptObject(sealed)).toEqual(payload);
    expect(hoisted.warn).toHaveBeenCalledTimes(1);
    expect(String(hoisted.warn.mock.calls[0]![0])).toMatch(/opened with JWT_SECRET instead of PROVIDER_ENCRYPTION_SECRET/);
  });

  it('says it for a sealed (bound) payload as well, and only once across both kinds', () => {
    configure({ JWT_SECRET: JWT });
    const bound = encryptObjectBound(payload, 'tenant-1:server-1:token');
    const plain = encryptObject(payload);
    configure({ ...PROD, PROVIDER_ENCRYPTION_SECRET: A, PROVIDER_ENCRYPTION_SECRET_PREVIOUS: B, JWT_SECRET: JWT });
    expect(decryptObjectBound(bound, 'tenant-1:server-1:token')).toEqual(payload);
    expect(decryptObject(plain)).toEqual(payload);
    expect(hoisted.warn).toHaveBeenCalledTimes(1);
  });

  it('says it again after the warning is re-armed (a new process)', () => {
    const sealed = legacySealed();
    configure({ ...PROD, PROVIDER_ENCRYPTION_SECRET: A, JWT_SECRET: JWT });
    decryptObject(sealed);
    resetCryptoWarningsForTests();
    decryptObject(sealed);
    expect(hoisted.warn).toHaveBeenCalledTimes(2);
  });

  it('is silent outside production', () => {
    const sealed = legacySealed();
    configure({ PROVIDER_ENCRYPTION_SECRET: A, JWT_SECRET: JWT });
    expect(decryptObject(sealed)).toEqual(payload);
    expect(hoisted.warn).not.toHaveBeenCalled();
  });

  it('is silent when the current or an earlier secret opens the payload', () => {
    configure({ ...PROD, PROVIDER_ENCRYPTION_SECRET: A, JWT_SECRET: JWT });
    const underA = encryptObject(payload);
    expect(decryptObject(underA)).toEqual(payload);
    configure({ ...PROD, PROVIDER_ENCRYPTION_SECRET: B, PROVIDER_ENCRYPTION_SECRET_PREVIOUS: A, JWT_SECRET: JWT });
    expect(decryptObject(underA)).toEqual(payload);
    expect(hoisted.warn).not.toHaveBeenCalled();
  });

  it('is silent when the operator lists the JWT secret as an earlier secret: it is then a handled rotation, not a leftover', () => {
    const sealed = legacySealed();
    configure({ ...PROD, PROVIDER_ENCRYPTION_SECRET: A, PROVIDER_ENCRYPTION_SECRET_PREVIOUS: JWT, JWT_SECRET: JWT });
    expect(decryptObject(sealed)).toEqual(payload);
    expect(hoisted.warn).not.toHaveBeenCalled();
  });

  it('is silent when the JWT secret is the very value of the provider secret (one key, nothing to move)', () => {
    configure({ ...PROD, PROVIDER_ENCRYPTION_SECRET: JWT, JWT_SECRET: JWT });
    const sealed = encryptObject(payload);
    expect(decryptObject(sealed)).toEqual(payload);
    expect(hoisted.warn).not.toHaveBeenCalled();
  });

  it('puts nothing in the warning but the sentence: no secret, no payload, no field', () => {
    const sealed = legacySealed();
    configure({ ...PROD, PROVIDER_ENCRYPTION_SECRET: A, PROVIDER_ENCRYPTION_SECRET_PREVIOUS: B, JWT_SECRET: JWT });
    decryptObject(sealed);
    expect(hoisted.warn).toHaveBeenCalledTimes(1);
    expect(hoisted.warn.mock.calls[0]).toHaveLength(1);
    const text = JSON.stringify(hoisted.warn.mock.calls);
    for (const secret of [A, B, JWT, 'sk-live-0123456789']) expect(text).not.toContain(secret);
  });

  it('does not fail the decryption when the log sink throws', () => {
    const sealed = legacySealed();
    configure({ ...PROD, PROVIDER_ENCRYPTION_SECRET: A, JWT_SECRET: JWT });
    hoisted.warn.mockImplementationOnce(() => {
      throw new Error('log sink down');
    });
    expect(decryptObject(sealed)).toEqual(payload);
  });
});

describe('keyed digests (MCP connector secrets) do not follow the earlier secrets', () => {
  it('are checked against the current and the JWT secret, as before', () => {
    configure({ ...PROD, PROVIDER_ENCRYPTION_SECRET: A, JWT_SECRET: JWT });
    const storedUnderA = keyedDigest('mcp-header-secret', 'tenant-1:server-1:salt:value');

    configure({ ...PROD, PROVIDER_ENCRYPTION_SECRET: B, PROVIDER_ENCRYPTION_SECRET_PREVIOUS: A, JWT_SECRET: JWT });
    const candidates = keyedDigestCandidates('mcp-header-secret', 'tenant-1:server-1:salt:value');
    expect(candidates).toHaveLength(2);
    expect(candidates).not.toContain(storedUnderA);
    expect(candidates[0]).toBe(keyedDigest('mcp-header-secret', 'tenant-1:server-1:salt:value'));
  });
});
