/**
 * The policy of an MCP server's header secret, the pure part a screen and the server share: which typed values are
 * refused (and why), which weak shapes are reported as warnings (the store refuses a typed value that has any unless
 * the caller confirms it), how a generated value is formatted, what the log mask
 * pattern finds, and that the module stays free of server code (a client component imports it by path).
 */
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  GENERATED_HEADER_SECRET_BYTES,
  HEADER_SECRET_GRACE_MAX_SECONDS,
  HEADER_SECRET_HINT_LENGTH,
  HEADER_SECRET_MAX_LENGTH,
  HEADER_SECRET_MIN_DISTINCT,
  HEADER_SECRET_WARNING_CODES,
  HEADER_SECRET_MIN_LENGTH,
  MCP_SECRET_PREFIX,
  MCP_SECRET_SHAPE,
  createMcpSecretScanPattern,
  formatGeneratedHeaderSecret,
  containsApiTokenShape,
  headerSecretHint,
  headerSecretProblem,
  headerSecretProblemCode,
  headerSecretProblemKind,
  headerSecretProblemMessage,
  headerSecretWarnings,
  isHeaderSecretWarning,
  isMcpSecretShaped,
  isPresentableHeaderSecret,
  isValidHeaderSecretGrace,
} from '@/lib/services/mcp/headerSecretPolicy';
import { API_TOKEN_PREFIX, API_TOKEN_SHAPE } from '@/lib/services/apiTokens/tokenShape';

const POLICY_FILE = new URL('../../lib/services/mcp/headerSecretPolicy.ts', import.meta.url);
const TOKEN_SHAPE_FILE = new URL('../../lib/services/apiTokens/tokenShape.ts', import.meta.url);

/** A value shaped like an API token the way the platform issues one: `cpeer_` and 64 hex characters. */
const API_TOKEN = `${API_TOKEN_PREFIX}${'0123456789abcdef'.repeat(4)}`;

/** A value of `n` characters that passes every rule and draws no warning. */
const sturdy = (n: number) => `Kq7!${'x2Vb9#mTp4&Rw8@Jd5$Nc3%Fh6^Gy1*'.repeat(10)}`.slice(0, n);

describe('the limits are the ones the screens and the docs state', () => {
  it('12 to 256 characters, an overlap of up to 24 hours', () => {
    expect(HEADER_SECRET_MIN_LENGTH).toBe(12);
    expect(HEADER_SECRET_MAX_LENGTH).toBe(256);
    expect(HEADER_SECRET_GRACE_MAX_SECONDS).toBe(86_400);
  });
});

describe('headerSecretProblemKind: which typed values are refused', () => {
  it.each([
    [11, 'short'],
    [12, null],
    [13, null],
    [255, null],
    [256, null],
    [257, 'long'],
  ] as const)('a value of %i characters: %s', (length, kind) => {
    expect(headerSecretProblemKind(sturdy(length))).toBe(kind);
  });

  it('an empty value is too short', () => {
    expect(headerSecretProblemKind('')).toBe('short');
  });

  it.each([
    ['a line feed', 'abcdefgh\nijkl'],
    ['a carriage return', 'abcdefgh\rijkl'],
    ['a tab', 'abcdefgh\tijkl'],
    ['a NUL', 'abcdefgh\0ijkl'],
    ['DEL', 'abcdefgh\x7fijkl'],
    ['a letter with an accent', 'abcdefghijklé'],
    ['a Turkish letter', 'abcdefghijkıl'],
    ['an emoji', 'abcdefghijkl\u{1F512}'],
    ['a no-break space', 'abcdefgh ijkl'],
  ])('refuses %s (charset)', (_label, value) => {
    expect(headerSecretProblemKind(value)).toBe('charset');
  });

  it.each([
    ['a space at the start', ' abcdefghijkl'],
    ['a space at the end', 'abcdefghijkl '],
    ['spaces at both ends', '  abcdefghijkl  '],
    ['twelve spaces', ' '.repeat(12)],
  ])('refuses %s (edges)', (_label, value) => {
    expect(headerSecretProblemKind(value)).toBe('edges');
  });

  it('allows a space inside, and every printable punctuation character', () => {
    expect(headerSecretProblemKind('two words inside')).toBeNull();
    expect(headerSecretProblemKind('!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~')).toBeNull();
    expect(headerSecretProblemKind('abc def ghi jkl')).toBeNull();
  });

  it.each([null, undefined, 12, {}, [], ['abcdefghijkl'], true])('refuses a non-string (%s)', (value) => {
    expect(headerSecretProblemKind(value)).toBe('type');
    expect(headerSecretProblem(value)).not.toBeNull();
  });

  it('never trims or changes what was typed: edge whitespace is refused, not removed', () => {
    const typed = ' abcdefghijkl';
    expect(headerSecretProblemKind(typed)).toBe('edges');
    expect(typed).toBe(' abcdefghijkl');
  });

  it('the message never repeats the value', () => {
    const value = 'Sup3r!SecretValue\n';
    const message = headerSecretProblem(value)!;
    expect(message).toBeTruthy();
    expect(message).not.toContain('Sup3r');
    for (const kind of ['type', 'charset', 'short', 'long', 'edges', 'api_token'] as const) {
      expect(headerSecretProblemMessage(kind).length).toBeGreaterThan(10);
    }
    expect(headerSecretProblem(sturdy(20))).toBeNull();
  });
});

describe('an API token is never a typed secret (a hard refusal, not a weak shape)', () => {
  it('the test token has the shape the platform issues', () => {
    expect(API_TOKEN_SHAPE.test(API_TOKEN)).toBe(true);
    expect(API_TOKEN).toHaveLength(70);
  });

  it('a whole API token is refused as api_token', () => {
    expect(headerSecretProblemKind(API_TOKEN)).toBe('api_token');
    // the shape is wider than the issued one on purpose (16 to 200 token characters): the policy follows the shape
    expect(headerSecretProblemKind(`${API_TOKEN_PREFIX}${'Ab_-9'.repeat(4)}`)).toBe('api_token');
    expect(headerSecretProblemKind(`${API_TOKEN_PREFIX}${'a'.repeat(200)}`)).toBe('api_token');
  });

  it.each([
    ['a Bearer prefix', `Bearer ${API_TOKEN}`],
    ['text before', `my-token-${API_TOKEN}`],
    ['text after', `${API_TOKEN}-suffix`],
    ['quotes around it', `"${API_TOKEN}"`],
    ['a header line', `X-API-Key: ${API_TOKEN}`],
    ['a token in the middle of a longer value', `Kq7!Zw2#${API_TOKEN}#Mn5$Tx`],
  ])('a value that merely contains one is refused too: %s', (_label, value) => {
    expect(headerSecretProblemKind(value)).toBe('api_token');
    expect(containsApiTokenShape(value)).toBe(true);
  });

  it('only a real token-shaped run counts: the prefix alone, a short run and a look-alike prefix do not', () => {
    for (const value of [
      `${API_TOKEN_PREFIX}${'a'.repeat(15)}`, // one character short of the shape
      'cpeer-0123456789abcdef0123456789',
      'cpeer0123456789abcdef0123456789',
      `CPEER_${'0123456789abcdef'.repeat(2)}`, // tokens are lower case
      'my cpeer_ is not a token at all!',
    ]) {
      expect(containsApiTokenShape(value), value).toBe(false);
      expect(headerSecretProblemKind(value), value).toBeNull();
    }
  });

  it('a generated secret stays valid, and is not an API token', () => {
    const generated = formatGeneratedHeaderSecret(Uint8Array.from({ length: GENERATED_HEADER_SECRET_BYTES }, (_v, i) => i * 7 + 1));
    expect(generated.startsWith(MCP_SECRET_PREFIX)).toBe(true);
    expect(containsApiTokenShape(generated)).toBe(false);
    expect(headerSecretProblemKind(generated)).toBeNull();
    for (let i = 0; i < 50; i += 1) {
      expect(headerSecretProblemKind(formatGeneratedHeaderSecret(randomBytes(GENERATED_HEADER_SECRET_BYTES)))).toBeNull();
    }
  });

  it('the other problems keep their kind and order: charset, length and edges come before the token check', () => {
    expect(headerSecretProblemKind(`${API_TOKEN}\n`)).toBe('charset');
    expect(headerSecretProblemKind(`${API_TOKEN}é`)).toBe('charset');
    expect(headerSecretProblemKind(` ${API_TOKEN}`)).toBe('edges');
    expect(headerSecretProblemKind(`${API_TOKEN} `)).toBe('edges');
    expect(headerSecretProblemKind(`${API_TOKEN}${'a'.repeat(190)}`)).toBe('long');
  });

  it('the answer code is stable: its own for an API token, the general one for everything else', () => {
    expect(headerSecretProblemCode('api_token')).toBe('header_secret_is_api_token');
    for (const kind of ['type', 'charset', 'short', 'long', 'edges'] as const) {
      expect(headerSecretProblemCode(kind)).toBe('invalid_header_secret');
    }
  });

  it('the message never repeats the value or a piece of it, and names no weak shape', () => {
    const message = headerSecretProblem(API_TOKEN)!;
    expect(message).toBe(headerSecretProblemMessage('api_token'));
    expect(message).toMatch(/API token/);
    expect(message).not.toContain(API_TOKEN_PREFIX);
    expect(message).not.toContain('0123456789abcdef');
  });

  it('it is not a warning: a token has none (nothing to confirm), and a weak value that is not a token still is one', () => {
    expect(headerSecretWarnings(API_TOKEN)).toEqual([]);
    expect(headerSecretWarnings('aaaaaaaaaaaaaaaa')).toEqual(['low_variety', 'common']);
    expect(HEADER_SECRET_WARNING_CODES).not.toContain('api_token');
    expect(isHeaderSecretWarning('api_token')).toBe(false);
  });

  it('the check is the one shared token shape: a fresh pattern each call, no lastIndex state between calls', () => {
    for (let i = 0; i < 4; i += 1) expect(containsApiTokenShape(`x ${API_TOKEN} y`)).toBe(true);
    expect(containsApiTokenShape('')).toBe(false);
  });
});

describe('isPresentableHeaderSecret: whether a value a client sent is worth a digest', () => {
  it('accepts 1 to 256 printable characters, a generated value included', () => {
    expect(isPresentableHeaderSecret('a')).toBe(true);
    expect(isPresentableHeaderSecret(sturdy(256))).toBe(true);
    expect(isPresentableHeaderSecret(`${MCP_SECRET_PREFIX}${'A'.repeat(43)}`)).toBe(true);
    expect(isPresentableHeaderSecret('with inner space')).toBe(true);
  });

  it.each([
    ['empty', ''],
    ['over 256', sturdy(256) + 'x'],
    ['a line break', 'abc\ndef'],
    ['non-ASCII', 'abcédef'],
    ['a number', 5],
    ['null', null],
    ['an array', ['abcdefghijkl']],
  ])('refuses %s', (_label, value) => {
    expect(isPresentableHeaderSecret(value)).toBe(false);
  });
});

describe('headerSecretWarnings: the weak shapes of a typed value', () => {
  it('a sturdy value draws none', () => {
    expect(headerSecretWarnings(sturdy(24))).toEqual([]);
    expect(headerSecretWarnings('correct horse battery staple')).toEqual([]);
    expect(headerSecretWarnings(`${MCP_SECRET_PREFIX}${'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8s9T0u1V'}`)).toEqual([]);
  });

  it('few different characters: low_variety, at the boundary', () => {
    expect(HEADER_SECRET_MIN_DISTINCT).toBe(6);
    // 5 distinct characters (below the floor) and 6 (at it), no pattern, no common word.
    expect(headerSecretWarnings('abxabbaxbaxxab')).toEqual(['low_variety']);
    expect(headerSecretWarnings('abcdeabxdecbaedcxe').includes('low_variety')).toBe(false);
    expect(new Set('abcdeabxdecbaedcxe').size).toBe(6);
  });

  it('one character repeated draws both the variety and the pattern warning', () => {
    expect(headerSecretWarnings('aaaaaaaaaaaa')).toEqual(['low_variety', 'common']);
  });

  it.each([
    ['a short unit repeated', 'ab12ab12ab12ab12'],
    ['an ascending run', 'abcdefghijklmn'],
    ['a descending run', 'zyxwvutsrqpon'],
    ['a run of digits', '123456789'.padEnd(12, '9')],
  ])('%s: common', (_label, value) => {
    // (the digits case is a common word followed by digits)
    expect(headerSecretWarnings(value)).toContain('common');
  });

  it.each(['password1234', 'Password123456', 'PASSWORD-2024', 'qwerty123456', 'letmein0000000', 'change-me-0000', 'admin12345678', 'abc123456789'])(
    'a very common value (%s): common',
    (value) => {
      expect(headerSecretWarnings(value)).toContain('common');
    },
  );

  it('a common word inside something longer and unusual is not "common"', () => {
    expect(headerSecretWarnings('my-password-is-NOT-this-Xq7')).toEqual([]);
    expect(headerSecretWarnings('Tr0ub4dor&3-horse-staple')).toEqual([]);
  });

  it('contains the server key, name or workspace slug (4 characters or more): context', () => {
    const context = { serverKey: 'billing-api', serverName: 'Billing Service', workspaceSlug: 'acme-prod' };
    expect(headerSecretWarnings('x9!billing-api!Zq4', context)).toEqual(['context']);
    expect(headerSecretWarnings('Kq7!BILLING SERVICE!w2', context)).toEqual(['context']);
    expect(headerSecretWarnings('Kq7!acme-prod!w2Zx', context)).toEqual(['context']);
    // Deny: not contained, no context given, or a context too short to prove anything.
    expect(headerSecretWarnings('Kq7!w2Zx9#mTp4&Rw8', context)).toEqual([]);
    expect(headerSecretWarnings('x9!billing-api!Zq4')).toEqual([]);
    expect(headerSecretWarnings('x9!abc!Zq4Kq7!w2Zx', { serverKey: 'abc', workspaceSlug: ' ' })).toEqual([]);
  });

  it('several warnings come in one fixed order', () => {
    expect(headerSecretWarnings('password2024', { serverKey: '2024' })).toEqual(['context', 'common']);
    expect(headerSecretWarnings('aaaaaaaaaaaaaaaaaaaa1234', { serverKey: '1234' })).toEqual(['low_variety', 'context']);
  });

  it('gives no warnings for a value that is refused anyway, and never throws for one', () => {
    for (const bad of ['short', 'with\nnewline-and-more', ' leading space value', 5, null, undefined]) {
      expect(headerSecretWarnings(bad as string)).toEqual([]);
    }
  });
});

describe('the warning codes a screen and the API share', () => {
  it('are the three weak shapes, in the order headerSecretWarnings reports them', () => {
    expect([...HEADER_SECRET_WARNING_CODES]).toEqual(['low_variety', 'context', 'common']);
    const everything = headerSecretWarnings('password2024', { serverKey: '2024' });
    expect(everything).toEqual(['context', 'common']);
    const all = headerSecretWarnings('aaaaaaaaaaaaaaaaaaaa1234', { serverKey: '1234' });
    expect(all).toEqual(['low_variety', 'context']);
    // Whatever headerSecretWarnings can say is a code of the list, and the list is in report order.
    for (const found of [everything, all, headerSecretWarnings('aaaaaaaaaaaa')]) {
      expect(found.every((code) => HEADER_SECRET_WARNING_CODES.includes(code))).toBe(true);
      expect(found.map((code) => HEADER_SECRET_WARNING_CODES.indexOf(code))).toEqual([...found.map((code) => HEADER_SECRET_WARNING_CODES.indexOf(code))].sort());
    }
  });

  it('isHeaderSecretWarning accepts a code and nothing else', () => {
    for (const code of HEADER_SECRET_WARNING_CODES) expect(isHeaderSecretWarning(code)).toBe(true);
    for (const other of ['', 'Common', 'weak', 'toString', 'constructor', 'low_variety ', null, undefined, 1, {}, [], ['common']]) {
      expect(isHeaderSecretWarning(other), String(other)).toBe(false);
    }
  });
});

describe('isValidHeaderSecretGrace', () => {
  it.each([0, 1, 3600, 86_400])('accepts %i seconds', (seconds) => {
    expect(isValidHeaderSecretGrace(seconds)).toBe(true);
  });

  it.each([-1, 86_401, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '60', null, undefined, {}])('refuses %s', (value) => {
    expect(isValidHeaderSecretGrace(value)).toBe(false);
  });
});

describe('the generated value: cpmcp_ and 256 bits in base64url', () => {
  it('formats exactly like node base64url, for fixed and for random bytes', () => {
    const cases = [
      new Uint8Array(32),
      new Uint8Array(32).fill(0xff),
      Uint8Array.from({ length: 32 }, (_, i) => i),
      ...Array.from({ length: 20 }, () => new Uint8Array(randomBytes(32))),
    ];
    for (const bytes of cases) {
      const value = formatGeneratedHeaderSecret(bytes);
      expect(value).toBe(`cpmcp_${Buffer.from(bytes).toString('base64url')}`);
      expect(value).toHaveLength(6 + 43);
      expect(value).toMatch(/^cpmcp_[A-Za-z0-9_-]{43}$/);
      expect(isMcpSecretShaped(value)).toBe(true);
      // A generated value always passes the rules a typed one has to.
      expect(headerSecretProblemKind(value)).toBeNull();
      expect(isPresentableHeaderSecret(value)).toBe(true);
    }
    expect(GENERATED_HEADER_SECRET_BYTES).toBe(32);
  });

  it('different bytes give different values, and the prefix is not the API token prefix', () => {
    const values = new Set(Array.from({ length: 50 }, () => formatGeneratedHeaderSecret(new Uint8Array(randomBytes(32)))));
    expect(values.size).toBe(50);
    expect(MCP_SECRET_PREFIX).toBe('cpmcp_');
    expect(MCP_SECRET_PREFIX).not.toBe(API_TOKEN_PREFIX);
    expect(formatGeneratedHeaderSecret(new Uint8Array(32)).startsWith(API_TOKEN_PREFIX)).toBe(false);
  });

  it.each([0, 16, 31, 33, 64])('refuses %i bytes', (length) => {
    expect(() => formatGeneratedHeaderSecret(new Uint8Array(length))).toThrow(/exactly 32 bytes/);
  });

  it('refuses something that is not bytes', () => {
    expect(() => formatGeneratedHeaderSecret([1, 2, 3] as unknown as Uint8Array)).toThrow();
    expect(() => formatGeneratedHeaderSecret('a'.repeat(32) as unknown as Uint8Array)).toThrow();
  });
});

describe('the hint: the last 4 characters of a generated value only', () => {
  it('generated: the last characters; custom: nothing', () => {
    const generated = formatGeneratedHeaderSecret(Uint8Array.from({ length: 32 }, (_, i) => i * 7));
    expect(HEADER_SECRET_HINT_LENGTH).toBe(4);
    expect(headerSecretHint(generated, 'generated')).toBe(generated.slice(-4));
    expect(headerSecretHint(generated, 'generated')).toHaveLength(4);
    expect(headerSecretHint('a typed secret value', 'custom')).toBeUndefined();
    expect(headerSecretHint(generated, 'custom')).toBeUndefined();
  });
});

describe('the shape of a generated value, for masks and scanners', () => {
  const generated = formatGeneratedHeaderSecret(Uint8Array.from({ length: 32 }, (_, i) => 255 - i * 3));

  it('MCP_SECRET_SHAPE matches a whole generated value (16 to 200 characters after the prefix) and nothing else', () => {
    expect(MCP_SECRET_SHAPE.test(generated)).toBe(true);
    expect(isMcpSecretShaped(`cpmcp_${'a'.repeat(16)}`)).toBe(true);
    expect(isMcpSecretShaped(`cpmcp_${'a'.repeat(200)}`)).toBe(true);
    expect(isMcpSecretShaped(`cpmcp_${'a'.repeat(15)}`)).toBe(false);
    expect(isMcpSecretShaped(`cpmcp_${'a'.repeat(201)}`)).toBe(false);
    expect(isMcpSecretShaped(`CPMCP_${'a'.repeat(32)}`)).toBe(false);
    expect(isMcpSecretShaped(`cpeer_${'a'.repeat(32)}`)).toBe(false);
    expect(isMcpSecretShaped(` ${generated}`)).toBe(false);
    expect(isMcpSecretShaped(`${generated}\n`)).toBe(false);
    expect(isMcpSecretShaped(`${generated}.x`)).toBe(false);
    expect(isMcpSecretShaped(null)).toBe(false);
    expect(isMcpSecretShaped([generated])).toBe(false);
  });

  it('the scan pattern finds generated values inside a text, is global and new every time', () => {
    const text = `calling upstream with ${generated} failed; retry ${generated} then cpeer_${'a'.repeat(40)}`;
    const a = createMcpSecretScanPattern();
    const b = createMcpSecretScanPattern();
    expect(a).not.toBe(b);
    expect(a.flags).toContain('g');
    expect(text.match(a)).toEqual([generated, generated]);
    expect('cpmcp_short'.match(createMcpSecretScanPattern())).toBeNull();
    // An over-long run is matched whole, so it is hidden whole.
    expect(`x cpmcp_${'a'.repeat(300)} y`.match(createMcpSecretScanPattern())![0]).toHaveLength(306);
  });
});

describe('the module is safe in a client bundle', () => {
  const source = readFileSync(POLICY_FILE, 'utf8');

  it('imports nothing but the pure API token shape, and has no require', () => {
    const imports = [...source.matchAll(/^\s*import\s[^;]*?from\s+'([^']+)';/gm)].map((match) => match[1]);
    expect(imports).toEqual(['@/lib/services/apiTokens/tokenShape']);
    expect(source).not.toMatch(/^\s*import\s+['"]/m);
    expect(source).not.toMatch(/\brequire\s*\(/);
    expect(source).not.toMatch(/\bimport\s*\(/);
  });

  it('and that shape file has no import or require at all', () => {
    const shape = readFileSync(TOKEN_SHAPE_FILE, 'utf8');
    expect(shape).not.toMatch(/^\s*import\s/m);
    expect(shape).not.toMatch(/\brequire\s*\(/);
    expect(shape).not.toMatch(/\bimport\s*\(/);
  });

  it('names no Node built-in, no process and no Buffer', () => {
    expect(source).not.toMatch(/node:|from 'crypto'|\bprocess\./);
    expect(source).not.toMatch(/\bBuffer\b/);
    expect(source).not.toMatch(/\brandomBytes\b/);
  });
});
