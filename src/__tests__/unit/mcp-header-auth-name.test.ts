/**
 * Header authentication of an MCP server, the pure parts: which header names are usable, how the stored setting is
 * read (strictly: anything but `enabled === true` with a usable name is off), which header a request must carry for a
 * server to accept it, how the exposure object is built and saved (carry-forward, clearing, no `undefined` or `null`
 * inside it), and the shape of an API token that the credential scan and the log redaction share.
 */
import { describe, expect, it } from 'vitest';
import type { IMcpServer } from '@/lib/database';
import { createApiTokenSecret } from '@/lib/services/apiTokens/tokenHashing';
import {
  API_TOKEN_PREFIX,
  API_TOKEN_SHAPE,
  createApiTokenScanPattern,
  isApiTokenShaped,
} from '@/lib/services/apiTokens/tokenShape';
import { McpServerConfigError } from '@/lib/services/mcp/errors';
import {
  MCP_HEADER_NAME_EXAMPLE,
  MCP_HEADER_NAME_MAX_LENGTH,
  MCP_RESERVED_HEADER_NAMES,
  MCP_RESERVED_HEADER_PREFIXES,
  headerAuthAccepts,
  isReservedMcpHeaderName,
  mcpHeaderNameProblem,
  mcpHeaderNameProblemKind,
  publicHeaderAuth,
  readHeaderAuth,
  reservedHeaderReason,
  resolveHeaderAuth,
} from '@/lib/services/mcp/headerAuth';
import { normalizeExposure } from '@/lib/services/mcp/serverValidation';
import { DEFAULT_MCP_EXPOSURE, buildExposure, resolveExposure } from '@/lib/services/mcp/serverView';

const stored = (headerAuth: unknown, extra: Record<string, unknown> = {}) =>
  ({ exposure: { protocols: ['streamable-http', 'sse'], accessMode: 'token', headerAuth, ...extra } }) as unknown as Pick<IMcpServer, 'exposure'>;

/** No `undefined` and no `null` anywhere inside a value (what MongoDB would store as `null`). */
function holes(value: unknown, at = 'exposure'): string[] {
  if (value === undefined || value === null) return [at];
  if (Array.isArray(value)) return value.flatMap((item, i) => holes(item, `${at}[${i}]`));
  if (typeof value === 'object') return Object.entries(value as object).flatMap(([key, item]) => holes(item, `${at}.${key}`));
  return [];
}

describe('mcpHeaderNameProblem: what a usable header name is', () => {
  it.each([
    'X-API-Key', 'x-api-key', 'X-Api-Key', 'Api-Key', 'ApiKey', 'a', 'a1', '9', 'X-Customer-Token', 'x-auth-token', 'token',
    'Acceptable', 'X-User', 'X-Cognip', MCP_HEADER_NAME_EXAMPLE,
  ])('accepts %s', (name) => {
    expect(mcpHeaderNameProblem(name)).toBeNull();
    expect(mcpHeaderNameProblemKind(name)).toBeNull();
  });

  it('x-api-key is not reserved: it is the name an admin is most likely to choose', () => {
    expect(isReservedMcpHeaderName('x-api-key')).toBe(false);
    expect(isReservedMcpHeaderName('X-API-KEY')).toBe(false);
  });

  it('accepts exactly 64 characters and refuses 65', () => {
    expect(MCP_HEADER_NAME_MAX_LENGTH).toBe(64);
    expect(mcpHeaderNameProblem('a'.repeat(64))).toBeNull();
    expect(mcpHeaderNameProblemKind('a'.repeat(65))).toBe('format');
    expect(mcpHeaderNameProblem('a'.repeat(1000))).toMatch(/1 to 64 characters/);
  });

  it('trims the name before judging it', () => {
    expect(mcpHeaderNameProblem('  X-API-Key  ')).toBeNull();
    expect(mcpHeaderNameProblemKind('   ')).toBe('required');
    expect(mcpHeaderNameProblemKind('')).toBe('required');
  });

  it.each([
    ['an underscore (proxies drop it, CGI folds it onto a hyphen)', 'X_API_Key'],
    ['a leading hyphen', '-x-key'],
    ['a trailing hyphen', 'x-key-'],
    ['an inner space', 'X API Key'],
    ['a colon', 'X-Key:'],
    ['a dot', 'x.key'],
    ['RFC punctuation', "x!key"],
    ['a non-ASCII letter', 'X-Clé'],
    ['a line break (header injection)', 'X-Key\r\nSet-Cookie: a=b'],
    ['a NUL', 'X-Key\u0000'],
  ])('refuses %s', (_label, name) => {
    expect(mcpHeaderNameProblemKind(name)).toBe('format');
    expect(mcpHeaderNameProblem(name)).toMatch(/letters, digits and hyphens/);
  });

  it.each([null, undefined, 5, true, {}, ['x-key'], Symbol.for('x')])('refuses a value that is not a string (%s)', (value) => {
    expect(mcpHeaderNameProblemKind(value)).toBe('required');
    expect(mcpHeaderNameProblem(value)).toMatch(/required/);
  });

  it('Authorization gets its own message that points at Bearer, in any case', () => {
    for (const name of ['authorization', 'Authorization', 'AUTHORIZATION', ' Authorization ']) {
      expect(mcpHeaderNameProblemKind(name)).toBe('authorization');
      expect(mcpHeaderNameProblem(name)).toContain('Bearer');
    }
  });

  // Written out by hand (not read back from the module), so removing a name from the list fails here.
  const RESERVED_BY_CLASS: Record<string, string[]> = {
    credentials: ['authorization', 'proxy-authorization', 'proxy-authenticate', 'www-authenticate', 'cookie', 'cookie2', 'set-cookie'],
    http: [
      'host', 'origin', 'referer', 'referrer', 'user-agent', 'connection', 'keep-alive', 'upgrade', 'te', 'trailer', 'transfer-encoding',
      'expect', 'via', 'forwarded', 'date', 'from', 'range', 'vary', 'allow', 'location', 'link', 'prefer', 'pragma', 'dnt', 'max-forwards',
      'retry-after', 'idempotency-key', 'accept', 'accept-version', 'accept-language', 'accept-encoding', 'content-type', 'content-length',
      'content-encoding', 'if-none-match', 'if-match', 'sec-fetch-mode', 'access-control-request-headers',
    ],
    proxy: [
      'x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host', 'x-envoy-internal', 'x-amzn-trace-id', 'x-amz-target', 'x-amz-date',
      'x-ms-client-request-id', 'cf-connecting-ip', 'x-real-ip', 'x-client-ip', 'x-cluster-client-ip', 'true-client-ip', 'x-original-url',
      'x-rewrite-url', 'x-http-method', 'x-http-method-override', 'x-method-override', 'x-requested-with', 'x-csrf-token', 'x-xsrf-token',
      'x-request-id', 'x-correlation-id', 'x-trace-id', 'traceparent', 'tracestate', 'baggage',
    ],
    platform: [
      'x-tenant-id', 'x-tenant-db-name', 'x-user-id', 'x-user-role', 'x-cpr-hdr-tenant', 'x-mcp-toolsets', 'x-middleware-subrequest',
      'x-nextjs-data', 'x-portal-id', 'x-sandbox-tenant', 'x-claude-code-session', 'x-cognipeer-user-token', 'x-cognipeer-identity',
      'x-cognipeer-signature', 'x-cognipeer-token', 'x-cognipeer-api-key', 'webhook-id', 'webhook-signature', 'x-features',
      'x-license-type', 'x-decision-id',
    ],
    'mcp client': ['mcp-session-id', 'mcp-protocol-version', 'last-event-id', 'anthropic-version', 'anthropic-beta'],
  };

  it.each(Object.entries(RESERVED_BY_CLASS).flatMap(([reason, names]) => names.map((name) => [reason, name] as const)))(
    'refuses %s name %s (any case) as reserved',
    (reason, name) => {
      for (const variant of [name, name.toUpperCase(), name.replace(/(^|-)([a-z])/g, (_m, a: string, b: string) => `${a}${b.toUpperCase()}`)]) {
        if (variant.toLowerCase() === 'authorization') continue;
        expect(mcpHeaderNameProblemKind(variant), variant).toBe('reserved');
        expect(mcpHeaderNameProblem(variant)).toContain('used by HTTP or by the platform');
        expect(isReservedMcpHeaderName(variant)).toBe(true);
      }
      expect(reservedHeaderReason(name)).toBe(reason);
    },
  );

  it('the module lists every exact name and prefix it reserves, and each really is refused', () => {
    expect(MCP_RESERVED_HEADER_NAMES.length).toBeGreaterThanOrEqual(55);
    for (const name of MCP_RESERVED_HEADER_NAMES) {
      expect(isReservedMcpHeaderName(name), name).toBe(true);
      expect(['authorization', 'reserved']).toContain(mcpHeaderNameProblemKind(name));
    }
    for (const prefix of MCP_RESERVED_HEADER_PREFIXES) {
      expect(prefix.endsWith('-'), prefix).toBe(true);
      expect(mcpHeaderNameProblemKind(`${prefix}anything`), prefix).toBe('reserved');
    }
  });

  it('a prefix reserves its family only: the bare word and look-alikes stay usable', () => {
    for (const name of ['x-user', 'x-cognipeer', 'x-tenant', 'acceptable', 'ifmatch', 'secure-token', 'cf', 'x-forwarded', 'webhook', 'anthropic']) {
      expect(mcpHeaderNameProblem(name), name).toBeNull();
    }
  });
});

describe('readHeaderAuth / resolveHeaderAuth: the stored setting, read strictly', () => {
  it.each([
    ['no setting at all', undefined],
    ['null (what MongoDB leaves for an undefined)', null],
    ['a string', 'true'],
    ['an array', [{ enabled: true, headerName: 'X-API-Key' }]],
    ['a number', 1],
  ])('%s reads as nothing stored and off', (_label, headerAuth) => {
    expect(readHeaderAuth(stored(headerAuth).exposure)).toBeUndefined();
    expect(resolveHeaderAuth(stored(headerAuth).exposure)).toBeNull();
  });

  it('an exposure that is not an object reads as off', () => {
    for (const exposure of [undefined, null, 'x', 5, []]) {
      expect(readHeaderAuth(exposure)).toBeUndefined();
      expect(resolveHeaderAuth(exposure)).toBeNull();
    }
  });

  it.each([
    ['a string "true"', { enabled: 'true', headerName: 'X-API-Key' }],
    ['the number 1', { enabled: 1, headerName: 'X-API-Key' }],
    ['an object', { enabled: {}, headerName: 'X-API-Key' }],
    ['no flag', { headerName: 'X-API-Key' }],
    ['false', { enabled: false, headerName: 'X-API-Key' }],
  ])('a flag that is %s is off, and the name is remembered', (_label, headerAuth) => {
    expect(readHeaderAuth(stored(headerAuth).exposure)).toEqual({ enabled: false, headerName: 'X-API-Key' });
    expect(resolveHeaderAuth(stored(headerAuth).exposure)).toBeNull();
  });

  it('on without a name, or with a name that is not a string, is nothing', () => {
    expect(readHeaderAuth(stored({ enabled: true }).exposure)).toBeUndefined();
    expect(readHeaderAuth(stored({ enabled: true, headerName: 5 }).exposure)).toBeUndefined();
    expect(readHeaderAuth(stored({ enabled: true, headerName: '   ' }).exposure)).toBeUndefined();
    expect(readHeaderAuth(stored({ enabled: true, headerName: 'a'.repeat(65) }).exposure)).toBeUndefined();
    expect(resolveHeaderAuth(stored({ enabled: true }).exposure)).toBeNull();
  });

  it('a name that is reserved or malformed now reads as off, however it was saved', () => {
    for (const headerName of ['x-cognipeer-token', 'Authorization', 'X_Key', 'bad name', '-x']) {
      expect(resolveHeaderAuth(stored({ enabled: true, headerName }).exposure), headerName).toBeNull();
      expect(readHeaderAuth(stored({ enabled: true, headerName }).exposure)).toEqual({ enabled: false, headerName });
    }
    // Padding is not trimmed away: a stored name with padding does not match any real header either.
    expect(resolveHeaderAuth(stored({ enabled: true, headerName: ' X-API-Key ' }).exposure)).toBeNull();
  });

  it('on with a usable name is on, as stored', () => {
    expect(resolveHeaderAuth(stored({ enabled: true, headerName: 'X-API-Key' }).exposure)).toEqual({ enabled: true, headerName: 'X-API-Key' });
    expect(resolveHeaderAuth({ headerAuth: { enabled: true, headerName: 'Api-Key' } })).toEqual({ enabled: true, headerName: 'Api-Key' });
  });
});

describe('headerAuthAccepts: which header carries the token for this server', () => {
  const on = stored({ enabled: true, headerName: 'X-API-Key' });

  it('allows the stored name, compared without regard to case (Node lower-cases incoming names)', () => {
    expect(headerAuthAccepts(on, 'x-api-key')).toBe(true);
    expect(headerAuthAccepts(on, 'X-API-KEY')).toBe(true);
    expect(headerAuthAccepts(on, 'X-API-Key')).toBe(true);
    expect(headerAuthAccepts(stored({ enabled: true, headerName: 'x-api-key' }), 'X-Api-Key')).toBe(true);
  });

  it('refuses another name, a prefix or an extension of the stored one, and an empty or non-string name', () => {
    for (const presented of ['x-other-key', 'x-api', 'x-api-key-2', 'api-key', '', ' x-api-key', null, undefined, 5, ['x-api-key']]) {
      expect(headerAuthAccepts(on, presented), String(presented)).toBe(false);
    }
  });

  it('refuses when the setting is off, however the name matches', () => {
    for (const headerAuth of [undefined, null, { enabled: false, headerName: 'X-API-Key' }, { enabled: 'true', headerName: 'X-API-Key' }, { enabled: 1, headerName: 'X-API-Key' }]) {
      expect(headerAuthAccepts(stored(headerAuth), 'x-api-key')).toBe(false);
    }
  });

  it('refuses when the stored name is no longer usable, and for no server or a server without exposure', () => {
    expect(headerAuthAccepts(stored({ enabled: true, headerName: 'x-cognipeer-token' }), 'x-cognipeer-token')).toBe(false);
    expect(headerAuthAccepts(stored({ enabled: true, headerName: 'Authorization' }), 'authorization')).toBe(false);
    expect(headerAuthAccepts(null, 'x-api-key')).toBe(false);
    expect(headerAuthAccepts(undefined, 'x-api-key')).toBe(false);
    expect(headerAuthAccepts({}, 'x-api-key')).toBe(false);
    expect(headerAuthAccepts({ exposure: { protocols: ['sse'], accessMode: 'token' } }, 'x-api-key')).toBe(false);
  });

  it('the setting is independent of the access mode', () => {
    const publicServer = { exposure: { protocols: ['sse'], accessMode: 'public', headerAuth: { enabled: true, headerName: 'X-API-Key' } } };
    expect(headerAuthAccepts(publicServer, 'x-api-key')).toBe(true);
  });
});

describe('exposure: built and saved through one builder', () => {
  it('keeps one key order, and leaves headerAuth out when there is none', () => {
    expect(Object.keys(buildExposure(['sse'], 'token'))).toEqual(['protocols', 'accessMode']);
    const withAuth = buildExposure(['sse'], 'token', { enabled: true, headerName: 'X-API-Key' });
    expect(Object.keys(withAuth)).toEqual(['protocols', 'accessMode', 'headerAuth']);
    expect(Object.keys(withAuth.headerAuth!)).toEqual(['enabled', 'headerName']);
    expect(holes(buildExposure(['sse'], 'token'))).toEqual([]);
  });

  it('what is saved and what is read back are the same bytes, so the audit diff sees no phantom change', () => {
    for (const input of [
      { protocols: ['sse'], accessMode: 'token' },
      { protocols: ['streamable-http', 'sse'], accessMode: 'public', headerAuth: { enabled: true, headerName: 'X-API-Key' } },
      { protocols: ['sse'], accessMode: 'token', headerAuth: { enabled: false, headerName: 'X-API-Key' } },
    ] as const) {
      const saved = normalizeExposure(input as never);
      expect(JSON.stringify(resolveExposure({ exposure: saved }))).toBe(JSON.stringify(saved));
      // A save that says nothing new about it keeps the same bytes.
      expect(JSON.stringify(normalizeExposure({ protocols: [...saved.protocols], accessMode: saved.accessMode }, { exposure: saved }))).toBe(JSON.stringify(saved));
    }
  });

  it('create: off unless asked, and never an undefined or null inside', () => {
    expect(normalizeExposure(undefined)).toBe(DEFAULT_MCP_EXPOSURE);
    expect(normalizeExposure({ protocols: ['sse'], accessMode: 'token' })).toEqual({ protocols: ['sse'], accessMode: 'token' });
    expect(holes(normalizeExposure({ protocols: ['sse'], accessMode: 'token', headerAuth: { enabled: false } }))).toEqual([]);
    const created = normalizeExposure({ protocols: ['sse'], accessMode: 'token', headerAuth: { enabled: true, headerName: '  X-API-Key ' } });
    expect(created.headerAuth).toEqual({ enabled: true, headerName: 'X-API-Key' });
    expect(holes(created)).toEqual([]);
  });

  it('create with the setting switched off and no name stores nothing; with a name it remembers it', () => {
    expect(normalizeExposure({ protocols: ['sse'], accessMode: 'token', headerAuth: { enabled: false } }).headerAuth).toBeUndefined();
    expect(normalizeExposure({ protocols: ['sse'], accessMode: 'token', headerAuth: { enabled: false, headerName: 'X-API-Key' } }).headerAuth)
      .toEqual({ enabled: false, headerName: 'X-API-Key' });
    // A name that could not be used is not remembered when off.
    expect(normalizeExposure({ protocols: ['sse'], accessMode: 'token', headerAuth: { enabled: false, headerName: 'bad_name' } }).headerAuth).toBeUndefined();
  });

  it.each<[string, { enabled: boolean; headerName?: string }, RegExp]>([
    ['no name', { enabled: true }, /required/],
    ['an empty name', { enabled: true, headerName: '  ' }, /required/],
    ['an underscore', { enabled: true, headerName: 'X_Key' }, /letters, digits and hyphens/],
    ['too long', { enabled: true, headerName: 'a'.repeat(65) }, /1 to 64 characters/],
    ['a reserved name', { enabled: true, headerName: 'X-Forwarded-For' }, /used by HTTP or by the platform/],
    ['Authorization', { enabled: true, headerName: 'authorization' }, /Bearer/],
  ])('enabling with %s is refused as a configuration error naming the field', (_label, headerAuth, message) => {
    const attempt = () => normalizeExposure({ protocols: ['sse'], accessMode: 'token', headerAuth });
    expect(attempt).toThrow(McpServerConfigError);
    expect(attempt).toThrow(/^exposure\.headerAuth\.headerName: /);
    expect(attempt).toThrow(message);
  });

  it('update: a body that says nothing about it carries the stored setting forward', () => {
    const existing = stored({ enabled: true, headerName: 'X-API-Key' });
    const next = normalizeExposure({ protocols: ['sse'], accessMode: 'token' }, existing);
    expect(next).toEqual({ protocols: ['sse'], accessMode: 'token', headerAuth: { enabled: true, headerName: 'X-API-Key' } });
    expect(holes(next)).toEqual([]);
    // ... and without `existing` (a create) nothing is carried.
    expect(normalizeExposure({ protocols: ['sse'], accessMode: 'token' }).headerAuth).toBeUndefined();
  });

  it('update: null clears it, the remembered name included', () => {
    const next = normalizeExposure({ protocols: ['sse'], accessMode: 'token', headerAuth: null }, stored({ enabled: true, headerName: 'X-API-Key' }));
    expect(next).toEqual({ protocols: ['sse'], accessMode: 'token' });
    expect(Object.keys(next)).not.toContain('headerAuth');
  });

  it('update: off keeps the remembered name, on again can reuse it, and a new name replaces it', () => {
    const existing = stored({ enabled: true, headerName: 'X-API-Key' });
    const off = normalizeExposure({ protocols: ['sse'], accessMode: 'token', headerAuth: { enabled: false } }, existing);
    expect(off.headerAuth).toEqual({ enabled: false, headerName: 'X-API-Key' });
    const again = normalizeExposure({ protocols: ['sse'], accessMode: 'token', headerAuth: { enabled: true } }, { exposure: off });
    expect(again.headerAuth).toEqual({ enabled: true, headerName: 'X-API-Key' });
    const renamed = normalizeExposure({ protocols: ['sse'], accessMode: 'token', headerAuth: { enabled: true, headerName: 'Api-Key' } }, existing);
    expect(renamed.headerAuth).toEqual({ enabled: true, headerName: 'Api-Key' });
  });

  it('update: a blank name is no name (it is not the remembered one), and a blank name when off forgets it', () => {
    const existing = stored({ enabled: true, headerName: 'X-API-Key' });
    expect(() => normalizeExposure({ protocols: ['sse'], accessMode: 'token', headerAuth: { enabled: true, headerName: '' } }, existing)).toThrow(/required/);
    expect(() => normalizeExposure({ protocols: ['sse'], accessMode: 'token', headerAuth: { enabled: true, headerName: '  ' } }, existing)).toThrow(/required/);
    expect(normalizeExposure({ protocols: ['sse'], accessMode: 'token', headerAuth: { enabled: false, headerName: '' } }, existing))
      .toEqual({ protocols: ['sse'], accessMode: 'token' });
    // A name that cannot be used is not remembered either.
    expect(normalizeExposure({ protocols: ['sse'], accessMode: 'token', headerAuth: { enabled: false, headerName: 'bad_name' } }, existing).headerAuth)
      .toBeUndefined();
  });

  it('update: an older setting whose name has become reserved is carried as off, so an unrelated save still works', () => {
    const existing = stored({ enabled: true, headerName: 'x-cognipeer-token' });
    const next = normalizeExposure({ protocols: ['sse'], accessMode: 'token' }, existing);
    expect(next.headerAuth).toEqual({ enabled: false, headerName: 'x-cognipeer-token' });
  });

  it('update: a hand-seeded null or malformed stored value is nothing to carry', () => {
    for (const headerAuth of [null, 'yes', [], { enabled: true }]) {
      const next = normalizeExposure({ protocols: ['sse'], accessMode: 'token' }, stored(headerAuth));
      expect(next).toEqual({ protocols: ['sse'], accessMode: 'token' });
    }
  });

  it('refuses a headerAuth that is neither an object nor null when it reaches the service', () => {
    expect(() => normalizeExposure({ protocols: ['sse'], accessMode: 'token', headerAuth: 'yes' as never })).toThrow(McpServerConfigError);
    expect(() => normalizeExposure({ protocols: ['sse'], accessMode: 'token', headerAuth: [] as never })).toThrow(McpServerConfigError);
  });

  it('does not touch the shared default object', () => {
    const before = JSON.stringify(DEFAULT_MCP_EXPOSURE);
    normalizeExposure({ protocols: [], accessMode: 'token', headerAuth: { enabled: true, headerName: 'X-API-Key' } });
    resolveExposure({ exposure: { headerAuth: { enabled: true, headerName: 'X-API-Key' } } } as never);
    expect(JSON.stringify(DEFAULT_MCP_EXPOSURE)).toBe(before);
    expect(Object.isFrozen(DEFAULT_MCP_EXPOSURE.protocols)).toBe(false);
  });

  it('resolveExposure: a legacy server reads exactly as before, and a stored null is not shown', () => {
    expect(resolveExposure({ exposure: undefined })).toBe(DEFAULT_MCP_EXPOSURE);
    expect(resolveExposure({ exposure: { protocols: ['sse'], accessMode: 'token' } })).toEqual({ protocols: ['sse'], accessMode: 'token' });
    expect(resolveExposure(stored(null))).toEqual({ protocols: ['streamable-http', 'sse'], accessMode: 'token' });
    expect(Object.keys(resolveExposure(stored(null)))).toEqual(['protocols', 'accessMode']);
  });

  it('resolveExposure shows the setting (flag and name) and keeps it for a record whose protocols are missing', () => {
    expect(resolveExposure(stored({ enabled: true, headerName: 'X-API-Key' })).headerAuth).toEqual({ enabled: true, headerName: 'X-API-Key' });
    const noProtocols = resolveExposure({ exposure: { accessMode: 'token', headerAuth: { enabled: true, headerName: 'X-API-Key' } } } as never);
    expect(noProtocols).toEqual({ protocols: ['streamable-http', 'sse'], accessMode: 'token', headerAuth: { enabled: true, headerName: 'X-API-Key' } });
  });
});

describe('only the flag and the name are read, kept and shown', () => {
  // `stray` stands for any other key a hand-edited or newer record might hold in the setting.
  const withStray = (headerAuth: Record<string, unknown> = {}) => stored({ enabled: true, headerName: 'X-API-Key', stray: { b: 2, a: [1, 'x'] }, ...headerAuth });
  const SAVE = { protocols: ['sse'] as Array<'sse'>, accessMode: 'token' as const };

  it('reading returns the flag and the name in one order and drops every other key, nulls and unsafe keys included', () => {
    const exposure = JSON.parse(
      '{"headerAuth":{"headerName":"X-API-Key","enabled":true,"zeta":1,"alpha":{"b":2},"nothing":null,"__proto__":{"polluted":true},"constructor":{"x":1}}}',
    );
    const read = readHeaderAuth(exposure)!;
    expect(Object.keys(read)).toEqual(['enabled', 'headerName']);
    expect(read).toEqual({ enabled: true, headerName: 'X-API-Key' });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(holes(read)).toEqual([]);
    // The strict reading of the gate is the same.
    expect(resolveHeaderAuth(exposure)).toEqual(read);
    expect(headerAuthAccepts({ exposure }, 'x-api-key')).toBe(true);
  });

  it('a save writes the flag and the name only, whatever the flag, so a stray key is not carried', () => {
    for (const headerAuth of [{}, { enabled: false }, { enabled: true, headerName: 'x-cognipeer-token' }]) {
      const next = normalizeExposure({ ...SAVE }, withStray(headerAuth));
      expect(Object.keys(next.headerAuth!)).toEqual(['enabled', 'headerName']);
      expect(JSON.stringify(next)).not.toContain('stray');
      expect(holes(next)).toEqual([]);
    }
    const off = normalizeExposure({ ...SAVE, headerAuth: { enabled: false } }, withStray());
    expect(off.headerAuth).toEqual({ enabled: false, headerName: 'X-API-Key' });
    expect(normalizeExposure({ ...SAVE, headerAuth: null }, withStray())).toEqual(SAVE);
  });

  it('a request cannot add other keys: only the flag and the name are taken from the input', () => {
    const next = normalizeExposure({ ...SAVE, headerAuth: { enabled: true, headerName: 'X-API-Key', stray: 'from the request', secret: 'x' } as never });
    expect(next.headerAuth).toEqual({ enabled: true, headerName: 'X-API-Key' });
  });

  it('clients are shown the flag and the name only: the view, and what the audit trail compares, hold nothing else', () => {
    const server = withStray();
    expect(resolveExposure(server).headerAuth).toEqual({ enabled: true, headerName: 'X-API-Key' });
    expect(Object.keys(resolveExposure(server).headerAuth!)).toEqual(['enabled', 'headerName']);
    expect(publicHeaderAuth(readHeaderAuth(server.exposure))).toEqual({ enabled: true, headerName: 'X-API-Key' });
    expect(publicHeaderAuth(undefined)).toBeUndefined();
    expect(JSON.stringify(resolveExposure(server))).not.toContain('stray');
  });
});

describe('API token shape', () => {
  it('matches every token the generator issues, and the generator still uses the shared prefix', () => {
    for (let i = 0; i < 20; i += 1) {
      const token = createApiTokenSecret();
      expect(token).toMatch(/^cpeer_[0-9a-f]{64}$/);
      expect(isApiTokenShaped(token)).toBe(true);
      expect(API_TOKEN_SHAPE.test(token)).toBe(true);
    }
    expect(createApiTokenSecret().startsWith(API_TOKEN_PREFIX)).toBe(true);
  });

  it('accepts 16 to 200 characters after the prefix and nothing else', () => {
    expect(isApiTokenShaped(`cpeer_${'a'.repeat(16)}`)).toBe(true);
    expect(isApiTokenShaped(`cpeer_${'a'.repeat(200)}`)).toBe(true);
    expect(isApiTokenShaped(`cpeer_${'a'.repeat(15)}`)).toBe(false);
    expect(isApiTokenShaped(`cpeer_${'a'.repeat(201)}`)).toBe(false);
    expect(isApiTokenShaped('cpeer_smoke_secret_value_0123')).toBe(true);
  });

  it.each([
    ['another prefix', `cpeat_${'a'.repeat(32)}`],
    ['upper-case prefix', `CPEER_${'a'.repeat(32)}`],
    ['a Bearer prefix', `Bearer cpeer_${'a'.repeat(32)}`],
    ['the combined form with a user token', `cpeer_${'a'.repeat(32)}~eyJhbGciOi.payload.sig`],
    ['surrounding whitespace', ` cpeer_${'a'.repeat(32)} `],
    ['a newline', `cpeer_${'a'.repeat(32)}\n`],
    ['a dot', `cpeer_${'a'.repeat(16)}.${'a'.repeat(16)}`],
    ['an empty string', ''],
  ])('refuses %s', (_label, value) => {
    expect(isApiTokenShaped(value)).toBe(false);
  });

  it.each([null, undefined, 5, {}, [`cpeer_${'a'.repeat(32)}`]])('refuses a non-string (%s)', (value) => {
    expect(isApiTokenShaped(value)).toBe(false);
  });

  it('the scan pattern finds token-shaped runs inside a text and is a new object every time', () => {
    const token = `cpeer_${'0123456789abcdef'.repeat(4)}`;
    const text = `error calling upstream with ${token} (retry) and again ${token.toUpperCase().replace('CPEER', 'cpeer')}`;
    const a = createApiTokenScanPattern();
    const b = createApiTokenScanPattern();
    expect(a).not.toBe(b);
    expect(a.flags).toContain('g');
    expect(text.match(a)).toHaveLength(2);
    expect('cpeer_short'.match(createApiTokenScanPattern())).toBeNull();
    // An over-long run is matched whole, so it is hidden whole.
    expect(`x cpeer_${'a'.repeat(300)} y`.match(createApiTokenScanPattern())![0]).toHaveLength(306);
  });
});
