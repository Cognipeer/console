/**
 * The store of an MCP server's header secret (`headerSecret.ts`) and the keyed digest it stands on (`crypto.ts`), against an
 * in-memory document store that keeps what a real one keeps (JSON, `null`s a MongoDB write would leave):
 *  - the digest is bound to tenant, server, generation and salt, and the document holds neither the value nor a piece of it;
 *  - verify allows the right value and denies every other (wrong, shaped wrong, other tenant, other server, copied or
 *    edited document, revoked, expired overlap), always doing the same work, with `timingSafeEqual` and a decoy;
 *  - set, replace (with and without an overlap), revoke and the two-admins race;
 *  - a weak typed value is refused unless the caller confirms it (`acceptWeak`), and a confirmation leaves only the
 *    boolean fact `weakAccepted: true` in the audit row;
 *  - nothing sensitive (value, digest, salt, typed characters) in a returned object, an error, a log line or an audit row;
 *  - hand-seeded documents (`null`, absent, wrong types, another version) read as not set or as absent parts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  timingSafeEqual: vi.fn(),
  digest: vi.fn(),
  candidates: vi.fn(),
  logMcpAudit: vi.fn(),
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  hoisted.timingSafeEqual.mockImplementation(actual.timingSafeEqual);
  return { ...actual, timingSafeEqual: hoisted.timingSafeEqual };
});
vi.mock('@/lib/utils/crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/utils/crypto')>();
  hoisted.digest.mockImplementation(actual.keyedDigest);
  hoisted.candidates.mockImplementation(actual.keyedDigestCandidates);
  return { ...actual, keyedDigest: hoisted.digest, keyedDigestCandidates: hoisted.candidates };
});
// The durable writer is the one the store uses for set, rotate and revoke; both record into the same list here.
vi.mock('@/lib/services/mcp/requestLog', () => ({ logMcpAudit: hoisted.logMcpAudit, logMcpAuditDurable: hoisted.logMcpAudit }));
vi.mock('@/lib/core/logger', () => ({ createLogger: () => hoisted.log, logger: hoisted.log }));

import { getConfigSource, setConfigSource } from '@/lib/core/config';
import type { DatabaseProvider } from '@/lib/database';
import { keyedDigest, keyedDigestCandidates } from '@/lib/utils/crypto';
import {
  HEADER_SECRET_DIGEST_PURPOSE,
  HeaderSecretError,
  buildHeaderSecretAuditEntry,
  generateHeaderSecretValue,
  getHeaderSecretStatus,
  headerSecretDocId,
  isHeaderSecretError,
  revokeHeaderSecret,
  setHeaderSecret,
  verifyHeaderSecret,
  writeHeaderSecretAudit,
  type HeaderSecretRef,
  type HeaderSecretTarget,
} from '@/lib/services/mcp/headerSecret';
import { MCP_SECRET_SHAPE } from '@/lib/services/mcp/headerSecretPolicy';

// ── Fixtures ───────────────────────────────────────────────────────────────

const NOW = new Date('2026-12-07T10:00:00.000Z');
const later = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);
/** A typed value with no hex-only five-character window, so a leaked piece of it cannot hide in a hex digest by chance. */
const VALUE = 'Zq!Wr?Xs#Yt$Vu%Pn';
const OTHER = 'Xv4#Lm9$Rt2&Hn7!';
const SERVER = 'srv-1';

const refOf = (tenantId = 'tenant-a', serverId = SERVER): HeaderSecretRef => ({ tenantId, serverId });
const targetOf = (over: Partial<HeaderSecretTarget> = {}): HeaderSecretTarget => ({
  tenantDbName: 'tenant_a_db',
  tenantId: 'tenant-a',
  serverId: SERVER,
  serverKey: 'billing',
  projectId: 'proj-1',
  ...over,
});
const WHO = { performedBy: 'user-1', ipAddress: '10.0.0.1', userAgent: 'test-agent' };
const options = (over: Record<string, unknown> = {}) => ({ setBy: 'user-1', audit: WHO, now: NOW, ...over });

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));

/** What the providers' document store promises, in memory: JSON documents addressed by id, create-if-absent, compare-and-set. */
class FakeIamStore {
  docs = new Map<string, Record<string, unknown> | null>();
  calls: Array<{ op: string; collection: string; id: string }> = [];
  loseNextCreate = false;
  loseNextUpdate = false;

  async iamDocGet(collection: string, id: string) {
    this.calls.push({ op: 'get', collection, id });
    return this.docs.has(id) ? { id, data: clone(this.docs.get(id) as Record<string, unknown>), updatedAt: new Date() } : null;
  }
  async iamDocPut(collection: string, id: string, data: Record<string, unknown>) {
    this.calls.push({ op: 'put', collection, id });
    this.docs.set(id, clone(data));
    return { id, data, updatedAt: new Date() };
  }
  async iamDocCreate(collection: string, id: string, data: Record<string, unknown>) {
    this.calls.push({ op: 'create', collection, id });
    if (this.docs.has(id) || this.loseNextCreate) {
      this.loseNextCreate = false;
      return null;
    }
    this.docs.set(id, clone(data));
    return { id, data, updatedAt: new Date() };
  }
  async iamDocUpdateIf(collection: string, id: string, expect: Record<string, string | number | boolean>, data: Record<string, unknown>) {
    this.calls.push({ op: 'updateIf', collection, id });
    const current = this.docs.get(id);
    if (!current || this.loseNextUpdate || !Object.entries(expect).every(([key, value]) => current[key] === value)) {
      this.loseNextUpdate = false;
      return null;
    }
    this.docs.set(id, clone(data));
    return { id, data, updatedAt: new Date() };
  }
  async iamDocDelete(collection: string, id: string) {
    this.calls.push({ op: 'delete', collection, id });
    return this.docs.delete(id);
  }
  /** The stored data of a server's secret (what a raw read of the provider shows). */
  raw(serverId = SERVER): Record<string, unknown> | null | undefined {
    return this.docs.get(headerSecretDocId(serverId));
  }
  /** Writes a document as it is (a hand-made or legacy value). */
  seed(data: Record<string, unknown> | null, serverId = SERVER) {
    this.docs.set(headerSecretDocId(serverId), data);
  }
}

const dbOf = (store: FakeIamStore) => store as unknown as DatabaseProvider;

/** Everything that is sensitive about a stored secret: its digests and salts. */
function sensitiveOf(store: FakeIamStore): string[] {
  const out: string[] = [];
  for (const data of store.docs.values()) {
    const doc = data as { digest?: string; salt?: string; previous?: { digest?: string; salt?: string } } | null;
    for (const part of [doc?.digest, doc?.salt, doc?.previous?.digest, doc?.previous?.salt]) if (typeof part === 'string') out.push(part);
  }
  return out;
}

/** Every piece of text the logger and the audit writer received. */
const emitted = () =>
  JSON.stringify([
    ...Object.values(hoisted.log).flatMap((fn) => fn.mock.calls),
    ...hoisted.logMcpAudit.mock.calls,
  ]);

/** Every window of `size` characters of `value`. */
const windows = (value: string, size: number) => Array.from({ length: value.length - size + 1 }, (_, i) => value.slice(i, i + size));

const originalSource = getConfigSource();
function useSecrets(secrets: { PROVIDER_ENCRYPTION_SECRET?: string; JWT_SECRET?: string }) {
  setConfigSource({ name: 'test', get: (key) => (secrets as Record<string, string | undefined>)[key] });
}
const PRIMARY = 'p'.repeat(40);
const JWT = 'j'.repeat(40);

let store: FakeIamStore;

beforeEach(() => {
  store = new FakeIamStore();
  hoisted.timingSafeEqual.mockClear();
  hoisted.candidates.mockClear();
  hoisted.digest.mockClear();
  hoisted.logMcpAudit.mockReset();
  for (const fn of Object.values(hoisted.log)) fn.mockClear();
  useSecrets({ PROVIDER_ENCRYPTION_SECRET: PRIMARY, JWT_SECRET: JWT });
});

afterEach(() => {
  setConfigSource(originalSource);
});

// ── The keyed digest ───────────────────────────────────────────────────────

describe('keyedDigest and keyedDigestCandidates', () => {
  it('is a 64-character hex digest, the same for the same input and secret', () => {
    const digest = keyedDigest('purpose-a', 'message');
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(keyedDigest('purpose-a', 'message')).toBe(digest);
  });

  it('differs for another message, another purpose and another secret', () => {
    const base = keyedDigest('purpose-a', 'message');
    expect(keyedDigest('purpose-a', 'message2')).not.toBe(base);
    expect(keyedDigest('purpose-b', 'message')).not.toBe(base);
    useSecrets({ PROVIDER_ENCRYPTION_SECRET: 'q'.repeat(40), JWT_SECRET: JWT });
    expect(keyedDigest('purpose-a', 'message')).not.toBe(base);
  });

  it('is not a plain hash of the message (the key matters)', async () => {
    const { createHash } = await import('node:crypto');
    const plain = createHash('sha256').update('message').digest('hex');
    expect(keyedDigest('purpose-a', 'message')).not.toBe(plain);
  });

  it('candidates: the primary secret first, then the fallback, de-duplicated', () => {
    const [first, second, ...rest] = keyedDigestCandidates('purpose-a', 'message');
    expect(first).toBe(keyedDigest('purpose-a', 'message'));
    expect(second).toMatch(/^[0-9a-f]{64}$/);
    expect(second).not.toBe(first);
    expect(rest).toEqual([]);
    useSecrets({ PROVIDER_ENCRYPTION_SECRET: JWT, JWT_SECRET: JWT });
    expect(keyedDigestCandidates('purpose-a', 'message')).toHaveLength(1);
  });

  it('a digest made under the fallback secret stays checkable after a dedicated secret is introduced', () => {
    useSecrets({ JWT_SECRET: JWT });
    const old = keyedDigest('purpose-a', 'message');
    useSecrets({ PROVIDER_ENCRYPTION_SECRET: PRIMARY, JWT_SECRET: JWT });
    expect(keyedDigest('purpose-a', 'message')).not.toBe(old);
    expect(keyedDigestCandidates('purpose-a', 'message')).toContain(old);
  });

  it('refuses an empty or over-long purpose and an over-long message', () => {
    expect(() => keyedDigest('', 'm')).toThrow(/purpose/);
    expect(() => keyedDigest('p'.repeat(65), 'm')).toThrow(/purpose/);
    expect(() => keyedDigest('p', 'm'.repeat(4097))).toThrow(/message/);
    expect(() => keyedDigestCandidates('', 'm')).toThrow(/purpose/);
    expect(() => keyedDigestCandidates('p', 5 as unknown as string)).toThrow(/message/);
    expect(keyedDigest('p', 'm'.repeat(4096))).toMatch(/^[0-9a-f]{64}$/);
  });
});

// ── Set: the document ──────────────────────────────────────────────────────

describe('setHeaderSecret writes one document of a fixed shape', () => {
  it('a typed value: the document is in iam_meta under the server id, with a fixed key order and no null or undefined', async () => {
    const result = await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options());
    expect(store.calls.filter((c) => c.op === 'create')).toEqual([{ op: 'create', collection: 'iam_meta', id: 'mcp-header-secret:srv-1' }]);
    const data = store.raw()!;
    expect(Object.keys(data)).toEqual(['v', 'tenantId', 'serverId', 'generation', 'digest', 'salt', 'source', 'length', 'setBy', 'setAt']);
    expect(data).toMatchObject({ v: 1, tenantId: 'tenant-a', serverId: SERVER, generation: 1, source: 'custom', length: VALUE.length, setBy: 'user-1', setAt: NOW.toISOString() });
    expect(data.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(data.salt).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.stringify(data)).not.toMatch(/null|undefined/);
    expect(result).toEqual({
      status: { set: true, source: 'custom', length: VALUE.length, generation: 1, setAt: NOW.toISOString(), setBy: 'user-1' },
      replaced: false,
      warnings: [],
    });
    expect('value' in result).toBe(false);
  });

  it('a generated value: returned once, in the cpmcp_ shape, with its last 4 characters kept as the hint', async () => {
    const result = await setHeaderSecret(dbOf(store), targetOf(), { mode: 'generate' }, options());
    expect(result.value).toMatch(MCP_SECRET_SHAPE);
    expect(result.value).toHaveLength(49);
    expect(result.status).toMatchObject({ set: true, source: 'generated', length: 49, hint: result.value!.slice(-4), generation: 1 });
    expect(Object.keys(store.raw()!)).toEqual(['v', 'tenantId', 'serverId', 'generation', 'digest', 'salt', 'source', 'length', 'hint', 'setBy', 'setAt']);
    expect(result.warnings).toEqual([]);
    // It is never stored and never comes back.
    const status = await getHeaderSecretStatus(dbOf(store), refOf(), NOW);
    expect(JSON.stringify(status)).not.toContain(result.value!);
    expect(JSON.stringify(status)).not.toContain(result.value!.slice(0, -4));
    expect(JSON.stringify([...store.docs.values()])).not.toContain(result.value!.slice(0, 8));
  });

  it('two generated values are different and well-formed', () => {
    const values = new Set(Array.from({ length: 30 }, () => generateHeaderSecretValue()));
    expect(values.size).toBe(30);
    for (const value of values) expect(value).toMatch(/^cpmcp_[A-Za-z0-9_-]{43}$/);
  });

  it('the document holds neither the typed value nor a piece of it', async () => {
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options());
    const text = JSON.stringify(store.raw());
    expect(text).not.toContain(VALUE);
    for (const piece of windows(VALUE, 5)) expect(text, `a piece of the value: ${piece}`).not.toContain(piece);
  });

  it('the document holds neither a generated value nor a piece of it (the hint is the one allowed part)', async () => {
    const { value } = await setHeaderSecret(dbOf(store), targetOf(), { mode: 'generate' }, options());
    const text = JSON.stringify(store.raw());
    expect(text).not.toContain(value!);
    for (const piece of windows(value!, 8)) expect(text, `a piece of the value: ${piece}`).not.toContain(piece);
    expect(text).toContain(`"hint":"${value!.slice(-4)}"`);
  });

  it('a typed value gets no hint and no characters in the status', async () => {
    const { status } = await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options());
    expect('hint' in status).toBe(false);
    expect(JSON.stringify(status)).not.toContain(VALUE.slice(-4));
  });

  it('a confirmed weak typed value is saved and comes back with warnings; a generated one has none', async () => {
    const weak = await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: 'password12345' }, options({ acceptWeak: true }));
    expect(weak.status.set).toBe(true);
    expect(weak.warnings).toEqual(['common']);
    const context = await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: 'Kq7!billing!w2Zx' }, options({ acceptWeak: true, warningContext: { serverKey: 'billing' } }));
    expect(context.warnings).toEqual(['context']);
  });
});

// ── Weak typed values: refused unless confirmed ────────────────────────────

describe('a weak typed value is refused unless the caller confirms it', () => {
  const WEAK = [
    ['low_variety', 'aaabbbaaabbbaaa', {}],
    ['common', 'password12345', {}],
    ['context', 'Kq7!billing!w2Zx', { warningContext: { serverKey: 'billing' } }],
  ] as const;

  const attempt = (value: unknown, over: Record<string, unknown> = {}) =>
    setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value } as never, options(over)).then(() => null, (e: unknown) => e as HeaderSecretError);

  it.each(WEAK)('%s: refused with weak_header_secret and its warning codes, and nothing is read, written or audited', async (code, value, over) => {
    const error = await attempt(value, over);
    expect(isHeaderSecretError(error)).toBe(true);
    expect(error).toMatchObject({ code: 'weak_header_secret', warnings: expect.arrayContaining([code]) });
    expect(error!.field).toBeUndefined();
    expect(store.docs.size).toBe(0);
    expect(store.calls).toEqual([]);
    expect(hoisted.logMcpAudit).not.toHaveBeenCalled();
  });

  it('the refusal carries codes only: not the value, a piece of it, or a hex run', async () => {
    const error = await attempt('password12345');
    const text = `${error!.message}${JSON.stringify({ code: error!.code, warnings: error!.warnings, field: error!.field })}${String(error)}${error!.stack ?? ''}`;
    for (const piece of windows('password12345', 5)) expect(text, `a piece: ${piece}`).not.toContain(piece);
    expect(error!.warnings).toEqual(['common']);
    expect(emitted()).not.toContain('password');
  });

  it.each([false, undefined, null, 'true', 'yes', 1, 0, {}, [], [true]])('only the boolean true confirms: %j is not a confirmation', async (acceptWeak) => {
    const error = await attempt('password12345', { acceptWeak });
    expect(error).toMatchObject({ code: 'weak_header_secret' });
    expect(store.docs.size).toBe(0);
  });

  it('a confirmation saves it: the status, the warnings, and the value verifies', async () => {
    const result = await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: 'password12345' }, options({ acceptWeak: true }));
    expect(result.status).toMatchObject({ set: true, source: 'custom', generation: 1, length: 13 });
    expect(result.warnings).toEqual(['common']);
    expect(await verifyHeaderSecret(dbOf(store), refOf(), 'password12345', NOW)).toMatchObject({ ok: true, source: 'custom' });
  });

  it('the audit row of a confirmed weak value says only `weakAccepted: true` (set and replace), never the value or why', async () => {
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: 'password12345' }, options({ acceptWeak: true }));
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: 'aaabbbaaabbbaaa' }, options({ acceptWeak: true, graceSeconds: 60 }));
    const rows = hoisted.logMcpAudit.mock.calls.map(([, entry]) => entry);
    expect(rows.map((row) => row.action)).toEqual(['header_secret_set', 'header_secret_rotate']);
    expect(rows[0].changes).toEqual({ headerSecret: { from: { set: false }, to: { set: true, source: 'custom', generation: 1, length: 13, weakAccepted: true } } });
    expect(rows[1].changes).toEqual({
      headerSecret: {
        from: { set: true, source: 'custom', generation: 1 },
        to: { set: true, source: 'custom', generation: 2, length: 15, graceSeconds: 60, weakAccepted: true },
      },
    });
    const text = JSON.stringify(rows);
    for (const value of ['password12345', 'aaabbbaaabbbaaa']) {
      for (const piece of windows(value, 5)) expect(text, `a piece: ${piece}`).not.toContain(piece);
    }
    for (const word of ['low_variety', 'common', 'context', 'warning']) expect(text).not.toContain(word);
  });

  it('a strong typed value, with or without a confirmation, leaves no `weakAccepted` in the row', async () => {
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options({ acceptWeak: true }));
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: OTHER }, options());
    const text = JSON.stringify(hoisted.logMcpAudit.mock.calls);
    expect(text).not.toContain('weakAccepted');
  });

  it('a generated value is never refused, whatever the flag says, and its row has no `weakAccepted`', async () => {
    for (const acceptWeak of [undefined, false, 'no', true]) {
      store.docs.clear();
      hoisted.logMcpAudit.mockClear();
      const result = await setHeaderSecret(dbOf(store), targetOf(), { mode: 'generate' }, options({ acceptWeak }));
      expect(result.warnings).toEqual([]);
      expect(JSON.stringify(hoisted.logMcpAudit.mock.calls)).not.toContain('weakAccepted');
    }
  });

  it('a refused weak replace leaves the current secret and its audit trail untouched', async () => {
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options());
    const before = JSON.stringify(store.raw());
    hoisted.logMcpAudit.mockClear();
    store.calls.length = 0;
    const error = await attempt('password12345');
    expect(error).toMatchObject({ code: 'weak_header_secret' });
    expect(JSON.stringify(store.raw())).toBe(before);
    expect(store.calls).toEqual([]);
    expect(hoisted.logMcpAudit).not.toHaveBeenCalled();
    expect(await verifyHeaderSecret(dbOf(store), refOf(), VALUE, NOW)).toMatchObject({ ok: true, generation: 1 });
  });

  it('a value the policy refuses outright is still invalid_header_secret, with or without the flag', async () => {
    for (const acceptWeak of [true, undefined]) {
      expect(await attempt('short', { acceptWeak })).toMatchObject({ code: 'invalid_header_secret', field: 'value' });
    }
  });

  it('an API token is refused outright as header_secret_is_api_token: acceptWeak cannot override it, and nothing is read, written or audited', async () => {
    const token = `cpeer_${'0123456789abcdef'.repeat(4)}`;
    for (const value of [token, `Bearer ${token}`, `${token}-x`]) {
      for (const acceptWeak of [true, false, undefined]) {
        const error = await attempt(value, { acceptWeak });
        expect(isHeaderSecretError(error)).toBe(true);
        expect(error).toMatchObject({ code: 'header_secret_is_api_token', field: 'value' });
        expect(error!.warnings).toBeUndefined();
        // codes and a fixed sentence only: not the value, a piece of it, or its prefix
        const text = `${error!.message}${JSON.stringify({ code: error!.code, field: error!.field })}${String(error)}${error!.stack ?? ''}`;
        for (const piece of windows(token, 8)) expect(text, `a piece: ${piece}`).not.toContain(piece);
        expect(text).not.toContain('cpeer_');
      }
    }
    expect(store.docs.size).toBe(0);
    expect(store.calls).toEqual([]);
    expect(hoisted.logMcpAudit).not.toHaveBeenCalled();
    expect(emitted()).not.toContain('cpeer_');
  });

  it('a refused API token leaves the current secret as it was, and a generated secret is never refused for it', async () => {
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options());
    const before = JSON.stringify(store.raw());
    hoisted.logMcpAudit.mockClear();
    store.calls.length = 0;
    expect(await attempt(`cpeer_${'a1b2c3d4'.repeat(8)}`, { acceptWeak: true })).toMatchObject({ code: 'header_secret_is_api_token' });
    expect(JSON.stringify(store.raw())).toBe(before);
    expect(store.calls).toEqual([]);
    expect(hoisted.logMcpAudit).not.toHaveBeenCalled();
    expect(await verifyHeaderSecret(dbOf(store), refOf(), VALUE, NOW)).toMatchObject({ ok: true, generation: 1 });
    const generated = await setHeaderSecret(dbOf(store), targetOf(), { mode: 'generate' }, options({ acceptWeak: true }));
    expect(generated.value).toMatch(MCP_SECRET_SHAPE);
    expect(generated.status).toMatchObject({ set: true, source: 'generated', generation: 2 });
  });
});

describe('setHeaderSecret refuses what cannot be a secret, with nothing of the value in the message', () => {
  const fails = async (input: unknown, opts: Record<string, unknown> = {}) => {
    const error = await setHeaderSecret(dbOf(store), targetOf(), input as never, options(opts)).then(() => null, (e: unknown) => e);
    expect(isHeaderSecretError(error)).toBe(true);
    return error as HeaderSecretError;
  };

  it.each([
    ['too short', 'Zq!Wr?Xs#Y'],
    ['too long', `Zq!${'x'.repeat(256)}`],
    ['non-ASCII', 'Zq!Wr?Xs#Yt$Vu%é'],
    ['a line break', 'Zq!Wr?Xs#Yt$\nVu%Pn'],
    ['a space at the end', 'Zq!Wr?Xs#Yt$Vu%Pn '],
    ['not a string', 123456789012],
  ])('a value that is %s: 400 invalid_header_secret on `value`, nothing stored', async (_label, value) => {
    const error = await fails({ mode: 'custom', value });
    expect(error.code).toBe('invalid_header_secret');
    expect(error.field).toBe('value');
    expect(error.message).not.toContain('Zq!');
    expect(error.message).not.toContain('Wr?');
    expect(store.docs.size).toBe(0);
    expect(hoisted.logMcpAudit).not.toHaveBeenCalled();
  });

  it.each([-1, 86_401, 1.5, Number.NaN, '60'])('an overlap of %s is refused on `graceSeconds`, nothing stored', async (graceSeconds) => {
    const error = await fails({ mode: 'custom', value: VALUE }, { graceSeconds });
    expect(error.code).toBe('invalid_header_secret');
    expect(error.field).toBe('graceSeconds');
    expect(store.docs.size).toBe(0);
  });

  it.each([null, undefined, 'generate', {}, { mode: 'random' }, { mode: 'custom' }])('an input of %j is refused', async (input) => {
    const error = await fails(input);
    expect(error.code).toBe('invalid_header_secret');
    expect(store.docs.size).toBe(0);
  });

  it('12 and 256 characters are accepted', async () => {
    for (const value of ['Zq!Wr?Xs#Yt$', `Zq!Wr?Xs#Yt$Vu%Pn${'Ab1'.repeat(80)}`.slice(0, 256)]) {
      const result = await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value }, options());
      expect(result.status.length).toBe(value.length);
    }
  });

  it('refuses a target without ids', async () => {
    await expect(setHeaderSecret(dbOf(store), targetOf({ serverId: '' }), { mode: 'generate' }, options())).rejects.toThrow(/server id/);
    await expect(setHeaderSecret(dbOf(store), targetOf({ tenantId: 'a\0b' }), { mode: 'generate' }, options())).rejects.toThrow(/tenant id/);
  });
});

// ── The digest binding ─────────────────────────────────────────────────────

describe('the digest is bound to tenant, server, generation and salt', () => {
  const digestOf = (s: FakeIamStore, serverId = SERVER) => (s.raw(serverId) as { digest: string }).digest;

  it('the same value gives another digest for another tenant, another server, another generation and another salt', async () => {
    const storeB = new FakeIamStore();
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options());
    await setHeaderSecret(dbOf(storeB), targetOf({ tenantId: 'tenant-b' }), { mode: 'custom', value: VALUE }, options());
    await setHeaderSecret(dbOf(store), targetOf({ serverId: 'srv-2' }), { mode: 'custom', value: VALUE }, options());
    const first = digestOf(store);
    const salt = (store.raw() as { salt: string }).salt;
    const digests = new Set([first, digestOf(storeB), digestOf(store, 'srv-2')]);
    expect(digests.size).toBe(3);
    // The same value again on the same server: generation 2 and a new salt.
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options());
    expect((store.raw() as { generation: number }).generation).toBe(2);
    expect((store.raw() as { salt: string }).salt).not.toBe(salt);
    expect(digestOf(store)).not.toBe(first);
  });

  it('the stored digest is the keyed digest of tenant, server, generation, salt and value under the purpose label', async () => {
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options());
    const { salt } = store.raw() as { salt: string };
    expect(digestOf(store)).toBe(keyedDigest(HEADER_SECRET_DIGEST_PURPOSE, ['tenant-a', SERVER, '1', salt, VALUE].join('\0')));
  });

  it('the same typed value in two tenants never verifies across them', async () => {
    const storeB = new FakeIamStore();
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options());
    await setHeaderSecret(dbOf(storeB), targetOf({ tenantId: 'tenant-b' }), { mode: 'custom', value: OTHER }, options());
    // Each verifies in its own workspace only.
    expect(await verifyHeaderSecret(dbOf(store), refOf('tenant-a'), VALUE, NOW)).toMatchObject({ ok: true });
    expect(await verifyHeaderSecret(dbOf(storeB), refOf('tenant-b'), OTHER, NOW)).toMatchObject({ ok: true });
    expect(await verifyHeaderSecret(dbOf(storeB), refOf('tenant-b'), VALUE, NOW)).toEqual({ ok: false, reason: 'mismatch' });
    expect(await verifyHeaderSecret(dbOf(store), refOf('tenant-a'), OTHER, NOW)).toEqual({ ok: false, reason: 'mismatch' });
    // The workspace's name is part of what is asked: the right value under another tenant id does not open the record.
    expect(await verifyHeaderSecret(dbOf(store), refOf('tenant-b'), VALUE, NOW)).toEqual({ ok: false, reason: 'no_secret' });
  });

  it('a document carried to another tenant or server (even with its ids rewritten) does not verify', async () => {
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options());
    const copy = clone(store.raw()!);
    // Copied as it is under another server id: its ids no longer match.
    store.seed(copy, 'srv-2');
    expect(await verifyHeaderSecret(dbOf(store), refOf('tenant-a', 'srv-2'), VALUE, NOW)).toEqual({ ok: false, reason: 'no_secret' });
    // Its ids rewritten to the new place: the digest was made for the old one.
    store.seed({ ...copy, serverId: 'srv-2' }, 'srv-2');
    expect(await verifyHeaderSecret(dbOf(store), refOf('tenant-a', 'srv-2'), VALUE, NOW)).toEqual({ ok: false, reason: 'mismatch' });
    const storeB = new FakeIamStore();
    storeB.seed({ ...copy, tenantId: 'tenant-b' });
    expect(await verifyHeaderSecret(dbOf(storeB), refOf('tenant-b'), VALUE, NOW)).toEqual({ ok: false, reason: 'mismatch' });
    // The generation and the salt are part of it too.
    store.seed({ ...copy, generation: 2 });
    expect(await verifyHeaderSecret(dbOf(store), refOf(), VALUE, NOW)).toEqual({ ok: false, reason: 'mismatch' });
    store.seed({ ...copy, salt: 'f'.repeat(32) });
    expect(await verifyHeaderSecret(dbOf(store), refOf(), VALUE, NOW)).toEqual({ ok: false, reason: 'mismatch' });
    // And the original still verifies.
    store.seed(copy);
    expect(await verifyHeaderSecret(dbOf(store), refOf(), VALUE, NOW)).toMatchObject({ ok: true });
  });

  it('a digest made under the fallback secret still verifies after a dedicated secret is introduced', async () => {
    useSecrets({ JWT_SECRET: JWT });
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options());
    useSecrets({ PROVIDER_ENCRYPTION_SECRET: PRIMARY, JWT_SECRET: JWT });
    expect(await verifyHeaderSecret(dbOf(store), refOf(), VALUE, NOW)).toMatchObject({ ok: true, generation: 1 });
    // A digest made under neither secret never does.
    useSecrets({ PROVIDER_ENCRYPTION_SECRET: 'x'.repeat(40), JWT_SECRET: 'y'.repeat(40) });
    expect(await verifyHeaderSecret(dbOf(store), refOf(), VALUE, NOW)).toEqual({ ok: false, reason: 'mismatch' });
  });
});

// ── Verify ─────────────────────────────────────────────────────────────────

describe('verifyHeaderSecret: allow', () => {
  it('the typed value verifies and says which generation and source matched', async () => {
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options());
    expect(await verifyHeaderSecret(dbOf(store), refOf(), VALUE, NOW)).toEqual({ ok: true, generation: 1, source: 'custom', previous: false });
  });

  it('the generated value verifies', async () => {
    const { value } = await setHeaderSecret(dbOf(store), targetOf(), { mode: 'generate' }, options());
    expect(await verifyHeaderSecret(dbOf(store), refOf(), value, NOW)).toEqual({ ok: true, generation: 1, source: 'generated', previous: false });
  });

  it('a value with a space inside and every printable punctuation character verifies', async () => {
    const odd = 'a b!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~';
    // Consecutive characters are a weak shape, confirmed here: this test is about what the digest accepts.
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: odd }, options({ acceptWeak: true }));
    expect(await verifyHeaderSecret(dbOf(store), refOf(), odd, NOW)).toMatchObject({ ok: true });
  });

  it('reads the clock only for the overlap: the current secret has no expiry', async () => {
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options());
    expect(await verifyHeaderSecret(dbOf(store), refOf(), VALUE, later(10 * 365 * 86_400))).toMatchObject({ ok: true });
  });
});

describe('verifyHeaderSecret: deny', () => {
  beforeEach(async () => {
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options());
  });

  it.each([
    ['another value', OTHER],
    ['the value with a character added', `${VALUE}x`],
    ['the value with a character missing', VALUE.slice(0, -1)],
    ['the value with another case', VALUE.toLowerCase()],
    ['the value with a space around it', ` ${VALUE} `],
    ['a prefix of the value', VALUE.slice(0, 12)],
    ['an empty string', ''],
    ['an over-long string', 'x'.repeat(300)],
    ['a value with a line break', `${VALUE}\n`],
    ['a value with an accent', `${VALUE}é`],
    ['two values joined as duplicate headers do', `${VALUE}, ${VALUE}`],
    ['an API token shape', `cpeer_${'a'.repeat(64)}`],
    ['a Bearer line', `Bearer ${VALUE}`],
  ])('%s is a mismatch', async (_label, presented) => {
    expect(await verifyHeaderSecret(dbOf(store), refOf(), presented, NOW)).toEqual({ ok: false, reason: 'mismatch' });
  });

  it.each([undefined, null, 5, {}, [VALUE], true])('a non-string (%s) is a mismatch', async (presented) => {
    expect(await verifyHeaderSecret(dbOf(store), refOf(), presented, NOW)).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('a server with no secret: no_secret', async () => {
    expect(await verifyHeaderSecret(dbOf(store), refOf('tenant-a', 'srv-other'), VALUE, NOW)).toEqual({ ok: false, reason: 'no_secret' });
  });

  it('ids that cannot be real are refused (no_secret) without a lookup of the real record', async () => {
    const before = store.calls.length;
    for (const bad of [{ tenantId: '', serverId: SERVER }, { tenantId: 'tenant-a', serverId: '' }, { tenantId: 'a\0b', serverId: SERVER }, { tenantId: 'tenant-a', serverId: 'x'.repeat(129) }, { tenantId: undefined as unknown as string, serverId: SERVER }]) {
      expect(await verifyHeaderSecret(dbOf(store), bad, VALUE, NOW)).toEqual({ ok: false, reason: 'no_secret' });
    }
    // The real record is never read for them: the lookup is of a fixed decoy.
    expect(store.calls.slice(before).some((c) => c.id === headerSecretDocId(SERVER))).toBe(false);
    expect(store.calls.slice(before)).toHaveLength(5);
  });
});

describe('verifyHeaderSecret: the same work whatever the answer, with timingSafeEqual', () => {
  const scenarios: Array<[string, () => Promise<unknown>]> = [
    ['the right value', () => verifyHeaderSecret(dbOf(store), refOf(), VALUE, NOW)],
    ['a wrong value', () => verifyHeaderSecret(dbOf(store), refOf(), OTHER, NOW)],
    ['a value of the wrong shape', () => verifyHeaderSecret(dbOf(store), refOf(), 'x\ny', NOW)],
    ['no value at all', () => verifyHeaderSecret(dbOf(store), refOf(), undefined, NOW)],
    ['a server with no secret', () => verifyHeaderSecret(dbOf(store), refOf('tenant-a', 'srv-none'), VALUE, NOW)],
    ['ids that cannot be real', () => verifyHeaderSecret(dbOf(store), { tenantId: '', serverId: '' }, VALUE, NOW)],
  ];

  it('every scenario reads the store once, computes both digests and compares each candidate with timingSafeEqual', async () => {
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options());
    const perScenario: Array<{ candidates: number; compares: number; reads: number }> = [];
    for (const [, run] of scenarios) {
      hoisted.timingSafeEqual.mockClear();
      hoisted.candidates.mockClear();
      const before = store.calls.length;
      await run();
      perScenario.push({
        candidates: hoisted.candidates.mock.calls.length,
        compares: hoisted.timingSafeEqual.mock.calls.length,
        reads: store.calls.slice(before).filter((c) => c.op === 'get').length,
      });
    }
    // Two keyed-digest computations (current and previous or their decoys) and two secrets' worth of constant-time compares.
    const expectedCompares = 2 * keyedDigestCandidates('p', 'm').length;
    for (const counts of perScenario) expect(counts).toEqual({ candidates: 2, compares: expectedCompares, reads: 1 });
    // Every compare is of two 32-byte buffers.
    for (const [expected, actual] of hoisted.timingSafeEqual.mock.calls) {
      expect(Buffer.isBuffer(expected) && Buffer.isBuffer(actual)).toBe(true);
      expect(expected.length).toBe(32);
      expect(actual.length).toBe(32);
    }
  });

  it('an overlap that exists or not costs the same', async () => {
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options());
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: OTHER }, options({ graceSeconds: 600 }));
    hoisted.timingSafeEqual.mockClear();
    hoisted.candidates.mockClear();
    await verifyHeaderSecret(dbOf(store), refOf(), VALUE, NOW);
    expect(hoisted.candidates.mock.calls).toHaveLength(2);
    expect(hoisted.timingSafeEqual.mock.calls).toHaveLength(2 * keyedDigestCandidates('p', 'm').length);
  });
});

describe('verifyHeaderSecret fails closed when digests cannot be computed', () => {
  it('answers `unavailable`, logs one error without any value, and keeps refusing', async () => {
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options());
    hoisted.candidates.mockImplementation(() => {
      throw new Error('Encryption secret is not configured.');
    });
    try {
      const results = [];
      for (let i = 0; i < 3; i += 1) results.push(await verifyHeaderSecret(dbOf(store), refOf(), VALUE, later(i * 1000)));
      expect(results).toEqual(Array(3).fill({ ok: false, reason: 'unavailable' }));
      // Logged once for the burst, with nothing but a fixed sentence.
      expect(hoisted.log.error).toHaveBeenCalledTimes(1);
      expect(hoisted.log.error.mock.calls[0]).toEqual(['MCP header secrets cannot be checked: no encryption secret is configured (set PROVIDER_ENCRYPTION_SECRET)']);
      expect(emitted()).not.toContain(VALUE);
    } finally {
      const actual = await vi.importActual<typeof import('@/lib/utils/crypto')>('@/lib/utils/crypto');
      hoisted.candidates.mockImplementation(actual.keyedDigestCandidates);
    }
    expect(await verifyHeaderSecret(dbOf(store), refOf(), VALUE, NOW)).toMatchObject({ ok: true });
  });

  it('setting a secret throws, stores nothing and writes no audit row when no digest can be made', async () => {
    hoisted.digest.mockImplementationOnce(() => {
      throw new Error('Encryption secret is not configured.');
    });
    await expect(setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options())).rejects.toThrow(/not configured/);
    expect(store.docs.size).toBe(0);
    expect(hoisted.logMcpAudit).not.toHaveBeenCalled();
  });
});

// ── Replace, overlap, revoke ───────────────────────────────────────────────

describe('replace', () => {
  it('without an overlap: the new value verifies at once and the old one stops at once', async () => {
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options());
    const result = await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: OTHER }, options({ now: later(60) }));
    expect(result.replaced).toBe(true);
    expect(result.status).toMatchObject({ set: true, generation: 2, source: 'custom' });
    expect('previousValidUntil' in result.status).toBe(false);
    expect('previous' in store.raw()!).toBe(false);
    expect(await verifyHeaderSecret(dbOf(store), refOf(), OTHER, later(60))).toEqual({ ok: true, generation: 2, source: 'custom', previous: false });
    expect(await verifyHeaderSecret(dbOf(store), refOf(), VALUE, later(60))).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('with an overlap: both verify until it ends, then only the new one; the old one reports its own generation', async () => {
    const generated = await setHeaderSecret(dbOf(store), targetOf(), { mode: 'generate' }, options());
    const first = store.raw() as { digest: string; salt: string };
    const result = await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: OTHER }, options({ now: later(60), graceSeconds: 3600 }));
    const until = later(60 + 3600).toISOString();
    expect(result.status.previousValidUntil).toBe(until);
    expect(store.raw()!.previous).toEqual({ digest: first.digest, salt: first.salt, generation: 1, source: 'generated', expiresAt: until });
    expect(Object.keys(store.raw()!.previous as object)).toEqual(['digest', 'salt', 'generation', 'source', 'expiresAt']);
    // The old value (generated) is still good, and says it is the old one; the new one says it is the new one.
    expect(await verifyHeaderSecret(dbOf(store), refOf(), generated.value, later(120))).toEqual({ ok: true, generation: 1, source: 'generated', previous: true });
    expect(await verifyHeaderSecret(dbOf(store), refOf(), OTHER, later(120))).toEqual({ ok: true, generation: 2, source: 'custom', previous: false });
    // One second before it ends: the status still shows it; at the instant it ends: gone.
    expect((await getHeaderSecretStatus(dbOf(store), refOf(), later(60 + 3599))).previousValidUntil).toBe(until);
    expect('previousValidUntil' in (await getHeaderSecretStatus(dbOf(store), refOf(), later(60 + 3600)))).toBe(false);
    expect(await verifyHeaderSecret(dbOf(store), refOf(), OTHER, later(60 + 3600))).toMatchObject({ ok: true, generation: 2 });
    expect(await verifyHeaderSecret(dbOf(store), refOf(), generated.value, later(60 + 3600))).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('the old value works until the overlap ends and not a moment after', async () => {
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options());
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: OTHER }, options({ now: NOW, graceSeconds: 100 }));
    expect(await verifyHeaderSecret(dbOf(store), refOf(), VALUE, later(0))).toEqual({ ok: true, generation: 1, source: 'custom', previous: true });
    expect(await verifyHeaderSecret(dbOf(store), refOf(), VALUE, later(99))).toMatchObject({ ok: true, previous: true });
    expect(await verifyHeaderSecret(dbOf(store), refOf(), VALUE, later(100))).toEqual({ ok: false, reason: 'mismatch' });
    expect(await verifyHeaderSecret(dbOf(store), refOf(), VALUE, later(10_000))).toEqual({ ok: false, reason: 'mismatch' });
    expect(await verifyHeaderSecret(dbOf(store), refOf(), OTHER, later(10_000))).toMatchObject({ ok: true });
  });

  it('an overlap of 24 hours is allowed; one active secret and at most one overlap, never a list', async () => {
    const values = ['Aa1!Bb2@Cc3#Dd4$', 'Ee5%Ff6^Gg7&Hh8*', 'Ii9(Jj0)Kk1-Ll2_'];
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: values[0] }, options());
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: values[1] }, options({ graceSeconds: 86_400 }));
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: values[2] }, options({ graceSeconds: 86_400 }));
    expect((store.raw() as { generation: number }).generation).toBe(3);
    // Only the one before this replace is still good; the first value is gone.
    expect(await verifyHeaderSecret(dbOf(store), refOf(), values[2], NOW)).toMatchObject({ ok: true, generation: 3 });
    expect(await verifyHeaderSecret(dbOf(store), refOf(), values[1], NOW)).toMatchObject({ ok: true, generation: 2, previous: true });
    expect(await verifyHeaderSecret(dbOf(store), refOf(), values[0], NOW)).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('a replace without an overlap after one with an overlap drops the overlap', async () => {
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options());
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: OTHER }, options({ graceSeconds: 600 }));
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: 'Mm3+Nn4=Oo5~Pp6!' }, options());
    expect('previous' in store.raw()!).toBe(false);
    expect(await verifyHeaderSecret(dbOf(store), refOf(), OTHER, NOW)).toEqual({ ok: false, reason: 'mismatch' });
    expect(await verifyHeaderSecret(dbOf(store), refOf(), VALUE, NOW)).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('a first set ignores an overlap (there is nothing to keep)', async () => {
    const result = await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options({ graceSeconds: 600 }));
    expect(result.replaced).toBe(false);
    expect('previous' in store.raw()!).toBe(false);
  });

  it('a generated value can replace a typed one and the other way round', async () => {
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options());
    const generated = await setHeaderSecret(dbOf(store), targetOf(), { mode: 'generate' }, options());
    expect(generated.status).toMatchObject({ source: 'generated', generation: 2 });
    expect(generated.status.hint).toBe(generated.value!.slice(-4));
    const typed = await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: OTHER }, options());
    expect(typed.status).toMatchObject({ source: 'custom', generation: 3 });
    expect('hint' in typed.status).toBe(false);
    expect('hint' in store.raw()!).toBe(false);
  });
});

describe('two admins at once: one wins, the other is told to reload', () => {
  it('two replaces that read the same generation: exactly one is written', async () => {
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options());
    const settled = await Promise.allSettled([
      setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: OTHER }, options({ setBy: 'admin-a' })),
      setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: 'Mm3+Nn4=Oo5~Pp6!' }, options({ setBy: 'admin-b' })),
    ]);
    expect(settled.map((s) => s.status).sort()).toEqual(['fulfilled', 'rejected']);
    const rejected = settled.find((s) => s.status === 'rejected') as PromiseRejectedResult;
    expect(isHeaderSecretError(rejected.reason) && rejected.reason.code).toBe('header_secret_changed');
    expect((store.raw() as { generation: number }).generation).toBe(2);
    // Exactly one new row of audit (the winner's) was written for it.
    const rotates = hoisted.logMcpAudit.mock.calls.filter(([, entry]) => entry.action === 'header_secret_rotate');
    expect(rotates).toHaveLength(1);
  });

  it('two first sets: exactly one is created', async () => {
    const settled = await Promise.allSettled([
      setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options({ setBy: 'admin-a' })),
      setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: OTHER }, options({ setBy: 'admin-b' })),
    ]);
    expect(settled.map((s) => s.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(((settled.find((s) => s.status === 'rejected') as PromiseRejectedResult).reason as HeaderSecretError).code).toBe('header_secret_changed');
    expect((store.raw() as { generation: number }).generation).toBe(1);
  });

  it('a replace that loses to a revoke is refused and writes nothing', async () => {
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options());
    store.loseNextUpdate = true;
    await expect(setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: OTHER }, options())).rejects.toMatchObject({ code: 'header_secret_changed' });
    expect(await verifyHeaderSecret(dbOf(store), refOf(), VALUE, NOW)).toMatchObject({ ok: true, generation: 1 });
    expect(await verifyHeaderSecret(dbOf(store), refOf(), OTHER, NOW)).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('a first set that loses is refused and leaves the other admin\'s secret alone', async () => {
    store.loseNextCreate = true;
    await expect(setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options())).rejects.toMatchObject({ code: 'header_secret_changed' });
    expect(store.docs.size).toBe(0);
    expect(hoisted.logMcpAudit).not.toHaveBeenCalled();
  });
});

describe('revoke', () => {
  const revoke = (reason: 'admin' | 'server_deleted' | 'header_auth_cleared' = 'admin') =>
    revokeHeaderSecret(dbOf(store), targetOf(), { reason, performedBy: 'user-1', audit: WHO, now: NOW });

  it('is immediate: the document is gone and the value stops verifying', async () => {
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options());
    expect(await verifyHeaderSecret(dbOf(store), refOf(), VALUE, NOW)).toMatchObject({ ok: true });
    expect(await revoke()).toEqual({ revoked: true });
    expect(store.docs.size).toBe(0);
    expect(store.calls.some((c) => c.op === 'delete' && c.id === 'mcp-header-secret:srv-1')).toBe(true);
    expect(await verifyHeaderSecret(dbOf(store), refOf(), VALUE, NOW)).toEqual({ ok: false, reason: 'no_secret' });
    expect(await getHeaderSecretStatus(dbOf(store), refOf(), NOW)).toEqual({ set: false });
  });

  it('also ends an overlap: the old value stops with the new one', async () => {
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options());
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: OTHER }, options({ graceSeconds: 3600 }));
    await revoke();
    expect(await verifyHeaderSecret(dbOf(store), refOf(), VALUE, NOW)).toEqual({ ok: false, reason: 'no_secret' });
    expect(await verifyHeaderSecret(dbOf(store), refOf(), OTHER, NOW)).toEqual({ ok: false, reason: 'no_secret' });
  });

  it('is idempotent: nothing to revoke is not an error and writes no audit row', async () => {
    expect(await revoke()).toEqual({ revoked: false });
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options());
    hoisted.logMcpAudit.mockClear();
    expect(await revoke()).toEqual({ revoked: true });
    expect(await revoke()).toEqual({ revoked: false });
    expect(hoisted.logMcpAudit).toHaveBeenCalledTimes(1);
  });

  it('is not conditioned on the generation: it wins over a stale view', async () => {
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options());
    store.loseNextUpdate = true;
    expect(await revoke()).toEqual({ revoked: true });
    expect(store.docs.size).toBe(0);
  });

  it('leaves another server\'s secret alone', async () => {
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options());
    await setHeaderSecret(dbOf(store), targetOf({ serverId: 'srv-2' }), { mode: 'custom', value: OTHER }, options());
    await revoke();
    expect(await verifyHeaderSecret(dbOf(store), refOf('tenant-a', 'srv-2'), OTHER, NOW)).toMatchObject({ ok: true });
  });

  it('a set after a revoke starts again at generation 1, and the old value does not come back', async () => {
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options());
    await revoke();
    const again = await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: OTHER }, options());
    expect(again.replaced).toBe(false);
    expect(again.status.generation).toBe(1);
    expect(await verifyHeaderSecret(dbOf(store), refOf(), VALUE, NOW)).toEqual({ ok: false, reason: 'mismatch' });
  });
});

// ── Status ─────────────────────────────────────────────────────────────────

describe('getHeaderSecretStatus', () => {
  it('not set: { set: false } and nothing else', async () => {
    expect(await getHeaderSecretStatus(dbOf(store), refOf(), NOW)).toEqual({ set: false });
  });

  it('generated and typed: source, length, generation, who and when, and the hint only for a generated one', async () => {
    const { value } = await setHeaderSecret(dbOf(store), targetOf(), { mode: 'generate' }, options());
    expect(await getHeaderSecretStatus(dbOf(store), refOf(), NOW)).toEqual({
      set: true, source: 'generated', hint: value!.slice(-4), length: 49, generation: 1, setAt: NOW.toISOString(), setBy: 'user-1',
    });
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options({ setBy: 'user-2', now: later(5) }));
    expect(await getHeaderSecretStatus(dbOf(store), refOf(), NOW)).toEqual({
      set: true, source: 'custom', length: VALUE.length, generation: 2, setAt: later(5).toISOString(), setBy: 'user-2',
    });
  });

  it('never carries a digest, a salt or a value, in any state', async () => {
    const { value } = await setHeaderSecret(dbOf(store), targetOf(), { mode: 'generate' }, options());
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options({ graceSeconds: 600 }));
    const text = JSON.stringify(await getHeaderSecretStatus(dbOf(store), refOf(), NOW));
    for (const secret of [...sensitiveOf(store), VALUE, value!]) expect(text).not.toContain(secret);
    expect(Object.keys(JSON.parse(text)).sort()).toEqual(['generation', 'length', 'previousValidUntil', 'set', 'setAt', 'setBy', 'source']);
  });
});

// ── Hand-seeded documents ──────────────────────────────────────────────────

describe('a document written by hand or by another provider', () => {
  const stored = async () => {
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options());
    return clone(store.raw()!);
  };

  it('`null`s where optional parts would be (what MongoDB keeps for an undefined) read as absent: it still verifies, with no hint and no overlap', async () => {
    const doc = await stored();
    store.seed({ ...doc, hint: null, previous: null });
    expect(await verifyHeaderSecret(dbOf(store), refOf(), VALUE, NOW)).toMatchObject({ ok: true, generation: 1 });
    const status = await getHeaderSecretStatus(dbOf(store), refOf(), NOW);
    expect(status).toEqual({ set: true, source: 'custom', length: VALUE.length, generation: 1, setAt: NOW.toISOString(), setBy: 'user-1' });
    expect(JSON.stringify(status)).not.toContain('null');
  });

  it('a stored hint on a typed secret is not shown (a typed value never has one)', async () => {
    const doc = await stored();
    store.seed({ ...doc, hint: 'abcd' });
    expect('hint' in (await getHeaderSecretStatus(dbOf(store), refOf(), NOW))).toBe(false);
  });

  it('optional parts absent altogether read the same', async () => {
    const doc = await stored();
    const bare: Record<string, unknown> = { ...doc };
    delete bare.previous;
    delete bare.hint;
    store.seed(bare);
    expect(await verifyHeaderSecret(dbOf(store), refOf(), VALUE, NOW)).toMatchObject({ ok: true });
  });

  it.each([
    ['a null document', null],
    ['an empty document', {}],
    ['another version', { v: 2 }],
    ['no version', { v: undefined }],
    ['a null digest', { digest: null }],
    ['a short digest', { digest: 'abcd' }],
    ['an upper-case digest', { digest: 'A'.repeat(64) }],
    ['a null salt', { salt: null }],
    ['a generation as text', { generation: '1' }],
    ['generation 0', { generation: 0 }],
    ['a fractional generation', { generation: 1.5 }],
    ['an unknown source', { source: 'imported' }],
    ['a null source', { source: null }],
    ['a null length', { length: null }],
    ['length 0', { length: 0 }],
    ['an over-long length', { length: 999 }],
    ['no setter', { setBy: '' }],
    ['a date that is not one', { setAt: 'yesterday' }],
    ['another tenant', { tenantId: 'tenant-z' }],
    ['another server', { serverId: 'srv-z' }],
    ['a null tenant', { tenantId: null }],
  ])('%s: not set, nothing verifies, no throw', async (_label, patch) => {
    const doc = await stored();
    store.seed(patch === null ? null : (Object.keys(patch).length === 0 ? {} : { ...doc, ...patch }));
    expect(await getHeaderSecretStatus(dbOf(store), refOf(), NOW)).toEqual({ set: false });
    expect(await verifyHeaderSecret(dbOf(store), refOf(), VALUE, NOW)).toEqual({ ok: false, reason: 'no_secret' });
  });

  it.each([
    ['a null digest', { digest: null }],
    ['a wrong salt', { salt: 'xyz' }],
    ['a text generation', { generation: 'two' }],
    ['an unknown source', { source: 'x' }],
    ['an expiry that is not a date', { expiresAt: 'soon' }],
    ['a null expiry', { expiresAt: null }],
    ['not an object', 'previous'],
  ])('a malformed overlap (%s) grants nothing and does not break the current secret', async (_label, patch) => {
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options());
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: OTHER }, options({ graceSeconds: 600 }));
    const doc = clone(store.raw()!) as { previous: Record<string, unknown> };
    store.seed({ ...doc, previous: typeof patch === 'string' ? patch : { ...doc.previous, ...patch } });
    expect(await verifyHeaderSecret(dbOf(store), refOf(), VALUE, NOW)).toEqual({ ok: false, reason: 'mismatch' });
    expect(await verifyHeaderSecret(dbOf(store), refOf(), OTHER, NOW)).toMatchObject({ ok: true, generation: 2 });
    expect('previousValidUntil' in (await getHeaderSecretStatus(dbOf(store), refOf(), NOW))).toBe(false);
  });

  it('setting over an unusable document replaces it (generation 1, not a conflict) and the new secret works', async () => {
    store.seed({ v: 1, digest: null });
    const result = await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options());
    expect(result).toMatchObject({ replaced: false, status: { set: true, generation: 1 } });
    expect(store.calls.some((c) => c.op === 'put')).toBe(true);
    expect(await verifyHeaderSecret(dbOf(store), refOf(), VALUE, NOW)).toMatchObject({ ok: true });
    store.seed(null);
    expect((await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: OTHER }, options())).status.generation).toBe(1);
  });

  it('revoking an unusable document removes it without an audit row (there is no secret to describe)', async () => {
    store.seed({ v: 1, digest: null });
    expect(await revokeHeaderSecret(dbOf(store), targetOf(), { reason: 'admin', performedBy: 'user-1', audit: WHO })).toEqual({ revoked: true });
    expect(store.docs.size).toBe(0);
    expect(hoisted.logMcpAudit).not.toHaveBeenCalled();
  });

  it('a document with every part absent (no document) is not set', async () => {
    expect(store.raw()).toBeUndefined();
    expect(await getHeaderSecretStatus(dbOf(store), refOf(), NOW)).toEqual({ set: false });
  });
});

// ── Audit ──────────────────────────────────────────────────────────────────

describe('the audit builder: a fixed shape, and nothing sensitive', () => {
  const target = targetOf();
  const generated = { set: true as const, source: 'generated' as const, hint: 'a1b2', length: 49, generation: 1, setAt: NOW.toISOString(), setBy: 'user-1' };
  const typed = { set: true as const, source: 'custom' as const, length: 18, generation: 2, setAt: NOW.toISOString(), setBy: 'user-1' };

  it('first set: from not set, to the facts (a generated one with its hint)', () => {
    const entry = buildHeaderSecretAuditEntry(target, { kind: 'set', after: generated }, WHO);
    expect(entry).toEqual({
      tenantId: 'tenant-a', projectId: 'proj-1', serverId: SERVER, serverKey: 'billing', action: 'header_secret_set',
      changes: { headerSecret: { from: { set: false }, to: { set: true, source: 'generated', generation: 1, length: 49, hint: 'a1b2' } } },
      performedBy: 'user-1', ipAddress: '10.0.0.1', userAgent: 'test-agent',
    });
    expect(Object.keys(entry)).toEqual(['tenantId', 'projectId', 'serverId', 'serverKey', 'action', 'changes', 'performedBy', 'ipAddress', 'userAgent']);
    expect(Object.keys((entry.changes!.headerSecret as { to: object }).to)).toEqual(['set', 'source', 'generation', 'length', 'hint']);
  });

  it('a typed value shows its length and no hint', () => {
    const entry = buildHeaderSecretAuditEntry(target, { kind: 'set', after: typed }, WHO);
    expect((entry.changes!.headerSecret as { to: Record<string, unknown> }).to).toEqual({ set: true, source: 'custom', generation: 2, length: 18 });
  });

  it('replace: from (set, source, generation) to the new facts and the overlap, in a fixed key order', () => {
    const entry = buildHeaderSecretAuditEntry(target, { kind: 'rotate', before: generated, after: typed, graceSeconds: 3600 }, WHO);
    expect(entry.action).toBe('header_secret_rotate');
    expect(JSON.stringify(entry.changes)).toBe(JSON.stringify({
      headerSecret: {
        from: { set: true, source: 'generated', generation: 1 },
        to: { set: true, source: 'custom', generation: 2, length: 18, graceSeconds: 3600 },
      },
    }));
  });

  it('revoke: from the facts to not set, with the reason', () => {
    for (const reason of ['admin', 'server_deleted', 'header_auth_cleared'] as const) {
      const entry = buildHeaderSecretAuditEntry(target, { kind: 'revoke', before: typed, reason }, WHO);
      expect(entry.action).toBe('header_secret_revoke');
      expect(entry.changes).toEqual({ headerSecret: { from: { set: true, source: 'custom', generation: 2 }, to: { set: false } } });
      expect(entry.metadata).toEqual({ reason });
    }
  });

  it('a refusal: attributed to the connector, with the reason, the count and the address, and nothing else', () => {
    const entry = buildHeaderSecretAuditEntry(target, { kind: 'denied', reason: 'mismatch', attempts: 7, ip: '203.0.113.9' }, WHO);
    expect(entry).toEqual({
      tenantId: 'tenant-a', projectId: 'proj-1', serverId: SERVER, serverKey: 'billing', action: 'header_secret_denied',
      performedBy: 'connector', metadata: { reason: 'mismatch', attempts: 7, ip: '203.0.113.9' },
    });
    expect('changes' in entry).toBe(false);
    expect(buildHeaderSecretAuditEntry(target, { kind: 'denied', reason: 'rate_limited', attempts: 21 }).metadata).toEqual({ reason: 'rate_limited', attempts: 21 });
  });

  it('a target without a project has no projectId key (never undefined)', () => {
    const entry = buildHeaderSecretAuditEntry(targetOf({ projectId: undefined }), { kind: 'set', after: typed }, { performedBy: 'u' });
    expect('projectId' in entry).toBe(false);
    expect('ipAddress' in entry).toBe(false);
    expect('userAgent' in entry).toBe(false);
  });

  it('the writer hands the row to the audit log of the tenant database', async () => {
    await writeHeaderSecretAudit('tenant_a_db', target, { kind: 'set', after: typed }, WHO);
    expect(hoisted.logMcpAudit).toHaveBeenCalledTimes(1);
    expect(hoisted.logMcpAudit.mock.calls[0][0]).toBe('tenant_a_db');
    expect(hoisted.logMcpAudit.mock.calls[0][1]).toMatchObject({ action: 'header_secret_set', serverKey: 'billing' });
  });
});

describe('what a set, a replace and a revoke write to the audit log', () => {
  it('one row each, by the person, with the facts and no value, digest, salt or typed character', async () => {
    const generated = await setHeaderSecret(dbOf(store), targetOf(), { mode: 'generate' }, options());
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options({ graceSeconds: 600, setBy: 'user-2', audit: { performedBy: 'user-2', ipAddress: '10.0.0.2' } }));
    const stored = sensitiveOf(store);
    expect(stored).toHaveLength(4);
    await revokeHeaderSecret(dbOf(store), targetOf(), { reason: 'admin', performedBy: 'user-3', audit: { performedBy: 'user-3' }, now: NOW });

    const rows = hoisted.logMcpAudit.mock.calls.map(([db, entry]) => ({ db, ...entry }));
    expect(rows.map((r) => r.action)).toEqual(['header_secret_set', 'header_secret_rotate', 'header_secret_revoke']);
    expect(rows.map((r) => r.performedBy)).toEqual(['user-1', 'user-2', 'user-3']);
    expect(rows.every((r) => r.db === 'tenant_a_db' && r.serverId === SERVER && r.serverKey === 'billing' && r.tenantId === 'tenant-a')).toBe(true);
    expect(rows[1].changes).toEqual({
      headerSecret: {
        from: { set: true, source: 'generated', generation: 1 },
        to: { set: true, source: 'custom', generation: 2, length: VALUE.length, graceSeconds: 600 },
      },
    });
    expect(rows[2].metadata).toEqual({ reason: 'admin' });

    const text = JSON.stringify(rows);
    expect(text).not.toContain(generated.value!);
    for (const piece of windows(generated.value!, 8)) expect(text).not.toContain(piece);
    for (const piece of windows(VALUE, 5)) expect(text).not.toContain(piece);
    // The digests and salts of both generations were stored (the overlap keeps the old pair); none of them is in a row.
    for (const secret of stored) expect(text).not.toContain(secret);
  });

  it('the row is attributed to the setter when no audit context is given', async () => {
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'generate' }, { setBy: 'user-9', now: NOW });
    expect(hoisted.logMcpAudit.mock.calls[0][1]).toMatchObject({ performedBy: 'user-9' });
  });
});

// ── Nothing sensitive anywhere ─────────────────────────────────────────────

describe('no value, digest, salt or typed character in a result, an error, a log line or an audit row', () => {
  it('over a whole life of a secret: set, verify (right and wrong), replace with an overlap, a refusal, a revoke', async () => {
    const seen: unknown[] = [];
    const typedValue = VALUE;
    const first = await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: typedValue }, options());
    seen.push(first);
    seen.push(await verifyHeaderSecret(dbOf(store), refOf(), typedValue, NOW));
    seen.push(await verifyHeaderSecret(dbOf(store), refOf(), OTHER, NOW));
    const second = await setHeaderSecret(dbOf(store), targetOf(), { mode: 'generate' }, options({ graceSeconds: 600 }));
    seen.push({ ...second, value: undefined });
    seen.push(await verifyHeaderSecret(dbOf(store), refOf(), typedValue, NOW));
    seen.push(await getHeaderSecretStatus(dbOf(store), refOf(), NOW));
    const bad = await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: 'Zq!Wr?Xs#Yt$é' }, options()).then(() => null, (e: unknown) => e as Error);
    seen.push({ message: bad?.message, name: bad?.name, text: String(bad) });
    const sensitive = [...sensitiveOf(store)];
    expect(sensitive).toHaveLength(4);
    seen.push(await revokeHeaderSecret(dbOf(store), targetOf(), { reason: 'admin', performedBy: 'user-1', audit: WHO, now: NOW }));

    const text = `${JSON.stringify(seen)}${emitted()}`;
    for (const piece of windows(typedValue, 5)) expect(text, `typed piece ${piece}`).not.toContain(piece);
    for (const piece of windows(OTHER, 5)) expect(text, `other piece ${piece}`).not.toContain(piece);
    for (const piece of windows(second.value!, 8)) expect(text, `generated piece ${piece}`).not.toContain(piece);
    for (const secret of sensitive) expect(text).not.toContain(secret);
    // No long hex run at all (a digest is 64 hex characters, a salt 32).
    expect(text).not.toMatch(/[0-9a-f]{32}/);
  });

  it('the returned generated value is the only place the value appears, and only in the result of the one call', async () => {
    const result = await setHeaderSecret(dbOf(store), targetOf(), { mode: 'generate' }, options());
    const { value, ...rest } = result;
    expect(JSON.stringify(rest)).not.toContain(value!);
    expect(JSON.stringify(rest)).not.toContain(value!.slice(0, 8));
    expect(emitted()).not.toContain(value!.slice(0, 8));
  });

  it('the module logs nothing for a successful life (no value in a log line because there is no log line)', async () => {
    await setHeaderSecret(dbOf(store), targetOf(), { mode: 'custom', value: VALUE }, options());
    await verifyHeaderSecret(dbOf(store), refOf(), VALUE, NOW);
    await verifyHeaderSecret(dbOf(store), refOf(), OTHER, NOW);
    for (const fn of Object.values(hoisted.log)) expect(fn).not.toHaveBeenCalled();
  });
});
