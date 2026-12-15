/**
 * Diagnostics masking (src/lib/diagnostics/configView.ts, redact.ts).
 *
 * The configuration is shown by allowlist: a value appears only when its path is listed as safe, and never when its
 * name names a secret, even inside a listed section. Connection URLs appear as their target only. Free text (health
 * messages, job failures) is scrubbed of credentials, tokens, private keys and e-mail addresses.
 */
import { describe, expect, it } from 'vitest';
import { getConfig, type AppConfig } from '@/lib/core/config';
import { buildConfigView, CONFIG_SHOWN_PATHS } from '@/lib/diagnostics/configView';
import { isSecretName, pathTail, scrubText, scrubValue, strictLineScrub, urlTarget } from '@/lib/diagnostics/redact';

/** Every string leaf of the real configuration replaced by a sentinel naming its path; numbers and booleans kept. */
function sentinelConfig(): { cfg: AppConfig; sentinels: Map<string, string> } {
  const sentinels = new Map<string, string>();
  const walk = (value: unknown, path: string): unknown => {
    if (typeof value === 'string') {
      const sentinel = `SENTINEL_${path.replace(/[^A-Za-z0-9]/g, '_')}_X`;
      sentinels.set(path, sentinel);
      return sentinel;
    }
    if (Array.isArray(value)) return value.map((item, index) => walk(item, `${path}[${index}]`));
    if (value && typeof value === 'object' && !(value instanceof Date)) {
      return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, walk(child, path ? `${path}.${key}` : key)]));
    }
    return value;
  };
  return { cfg: walk(getConfig(), '') as AppConfig, sentinels };
}

const SECRET_PATHS = [
  'auth.jwtSecret',
  'auth.providerEncryptionSecret',
  'registration.bootstrapAdminPassword',
  'support.handoffSecret',
  'smtp.pass',
  'license.offlinePublicKey',
  'systemModels.openai.apiKey',
  'systemModels.bedrock.accessKeyId',
  'systemModels.bedrock.secretAccessKey',
  'systemModels.together.apiKey',
  'systemModels.vertex.serviceAccountKey',
];

describe('configuration view: allowlist', () => {
  it('shows a value only for an allowlisted path whose name is not a secret', () => {
    const { cfg } = sentinelConfig();
    const view = buildConfigView(cfg);
    expect(view.entries.length).toBeGreaterThan(50);
    for (const entry of view.entries) {
      if (entry.display !== 'value') continue;
      const listed = CONFIG_SHOWN_PATHS.some((pattern) =>
        pattern.endsWith('.*') ? entry.path.startsWith(pattern.slice(0, -1)) : entry.path === pattern);
      expect(listed, entry.path).toBe(true);
      // A switch cannot hold a secret; any other shown value must not be named like one.
      if (typeof entry.value !== 'boolean') {
        expect(isSecretName(entry.path.slice(entry.path.lastIndexOf('.') + 1)), entry.path).toBe(false);
      }
    }
  });

  it('never shows the value of a secret setting (keys, passwords, tokens, private keys)', () => {
    const { cfg, sentinels } = sentinelConfig();
    const json = JSON.stringify(buildConfigView(cfg));
    for (const path of SECRET_PATHS) {
      const sentinel = sentinels.get(path);
      if (!sentinel) continue; // not in this edition's config
      expect(json, path).not.toContain(sentinel);
    }
    // Every setting not on the allowlist is reported by presence only.
    const view = buildConfigView(cfg);
    for (const path of SECRET_PATHS) {
      const entry = view.entries.find((candidate) => candidate.path === path);
      if (entry) expect(entry.display, path).toBe('presence');
    }
  });

  it('a secret-named field added later to a listed section stays hidden', () => {
    const { cfg } = sentinelConfig();
    const extended = {
      ...cfg,
      gateway: { ...(cfg as unknown as { gateway: object }).gateway, upstreamApiKey: 'sk-live-SENTINELgatewaykey1234567890', signingKey: 'SENTINELsign' },
      mcp: { ...(cfg as unknown as { mcp: object }).mcp, oauthClientSecret: 'SENTINELmcp' },
    } as unknown as AppConfig;
    const view = buildConfigView(extended);
    const json = JSON.stringify(view);
    expect(json).not.toContain('SENTINELgatewaykey');
    expect(json).not.toContain('SENTINELsign');
    expect(json).not.toContain('SENTINELmcp');
    expect(view.entries.find((entry) => entry.path === 'gateway.upstreamApiKey')).toMatchObject({ display: 'presence', set: true });
  });

  it('shows a connection URL as its target only, never the user, password, path or query', () => {
    const cfg = getConfig();
    const view = buildConfigView({
      ...cfg,
      database: {
        ...cfg.database,
        uri: 'mongodb://admin:SENTINELmongo@db1.internal:27017,db2.internal:27017/cgate?authSource=admin&replicaSet=rs0',
        postgres: { ...cfg.database.postgres, url: 'postgres://app:SENTINELpg@pg.internal:5432/cgate?sslmode=require&password=SENTINELq' },
      },
      cache: { ...cfg.cache, redis: { ...cfg.cache.redis, url: 'rediss://default:SENTINELredis@cache.internal:6380/0' } },
    } as AppConfig);
    const json = JSON.stringify(view);
    expect(json).not.toMatch(/SENTINEL/);
    expect(view.entries.find((entry) => entry.path === 'cache.redis.url')).toMatchObject({ display: 'target', value: 'rediss://cache.internal:6380' });
    const mongo = view.entries.find((entry) => entry.path === 'database.uri');
    expect(mongo?.display).toBe('target');
    expect(String(mongo?.value)).toContain('db1.internal');
  });

  it('shows the locked stdio package registry and index as their target only (an address can hold a credential or a token)', () => {
    const cfg = getConfig();
    const view = buildConfigView({
      ...cfg,
      mcp: {
        ...cfg.mcp,
        stdio: {
          ...cfg.mcp.stdio,
          npmRegistry: 'https://user:SENTINELnpm@registry.internal:8443/npm/SENTINELtoken/?auth=SENTINELq',
          pythonIndexUrl: 'https://__token__:SENTINELpy@pypi.internal/simple/SENTINELpath/',
        },
      },
    } as AppConfig);
    expect(JSON.stringify(view)).not.toMatch(/SENTINEL/);
    expect(view.entries.find((entry) => entry.path === 'mcp.stdio.npmRegistry'))
      .toMatchObject({ display: 'target', set: true, value: 'https://registry.internal:8443' });
    expect(view.entries.find((entry) => entry.path === 'mcp.stdio.pythonIndexUrl'))
      .toMatchObject({ display: 'target', set: true, value: 'https://pypi.internal' });
    // Not set: reported as not set, with no value.
    const unset = buildConfigView(getConfig());
    expect(unset.entries.find((entry) => entry.path === 'mcp.stdio.npmRegistry')).toMatchObject({ display: 'target', set: false, value: null });
  });

  it('reports the previous provider encryption secrets as a count only, never a value', () => {
    const cfg = getConfig();
    const view = buildConfigView({
      ...cfg,
      auth: { ...cfg.auth, providerEncryptionSecretPrevious: ['SENTINELprevious-one-0123456789', 'SENTINELprevious-two-0123456789'] },
    } as AppConfig);
    expect(JSON.stringify(view)).not.toMatch(/SENTINEL/);
    expect(view.entries.find((entry) => entry.path === 'auth.providerEncryptionSecretPrevious'))
      .toEqual({ path: 'auth.providerEncryptionSecretPrevious', display: 'presence', set: true, count: 2 });
  });

  it('no exact allowlist entry names a secret, unless it is a switch', () => {
    const cfg = getConfig() as unknown as Record<string, unknown>;
    const read = (path: string) => path.split('.').reduce<unknown>((node, key) =>
      (node && typeof node === 'object' ? (node as Record<string, unknown>)[key] : undefined), cfg);
    for (const pattern of CONFIG_SHOWN_PATHS) {
      if (pattern.endsWith('.*')) continue;
      if (typeof read(pattern) === 'boolean') continue;
      expect(isSecretName(pattern.slice(pattern.lastIndexOf('.') + 1)), pattern).toBe(false);
    }
  });
});

describe('free text scrubbing', () => {
  it.each([
    ['connect ECONNREFUSED postgres://app:hunter2@pg:5432/db', 'hunter2'],
    ['GET https://api.example.com/v1?api_key=SENTINELq&x=1 failed', 'SENTINELq'],
    ['{"password":"SENTINELjson","user":"x"}', 'SENTINELjson'],
    ['Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.SENTINELsig', 'SENTINELsig'],
    ['openai said: invalid key sk-SENTINELopenai1234567890abcdef', 'SENTINELopenai'],
    ['aws AKIASENTINEL00000000 denied', 'AKIASENTINEL00000000'],
    ['-----BEGIN PRIVATE KEY-----\nMIISENTINELpem\n-----END PRIVATE KEY-----', 'SENTINELpem'],
    ['token=SENTINELtok; path=/', 'SENTINELtok'],
    ['Authorization: Bearer SENTINELopaque_token_value', 'SENTINELopaque'],
    ['proxy said: Basic dXNlcjpTRU5USU5FTA== rejected', 'dXNlcjpTRU5USU5FTA'],
    ['user jane.doe@customer.example could not sign in', 'jane.doe@customer.example'],
  ])('%s', (input, secret) => {
    expect(scrubText(input)).not.toContain(secret);
  });

  // PR #216 review: credential-bearing JSON survived. Each input carries SENTINEL inside the secret; none of it, and
  // no part of the secret after it (the "suffix" of a password with an escaped quote), may be left.
  it.each([
    ['header name with a prefix', '{"headers":{"x-api-key":"SENTINELhdr"}}', ['SENTINELhdr']],
    ['short secret name: auth', '{"auth":"SENTINELauth"}', ['SENTINELauth']],
    ['short secret name: pwd', '{"pwd":"SENTINELpwd"}', ['SENTINELpwd']],
    ['escaped quote inside a password', '{"password":"ab\\"SENTINELsuffix rest"}', ['SENTINELsuffix', 'rest']],
  ])('reviewer bypass: %s', (_name, input, secrets) => {
    const out = scrubText(input);
    for (const secret of secrets) expect(out).not.toContain(secret);
  });

  it.each([
    ['JSON escaped inside a JSON string', `upstream said: ${JSON.stringify(JSON.stringify({ password: 'ab"SENTINELlvl1 x' }))}`, ['SENTINELlvl1', ' x']],
    ['JSON twice escaped', `body=${JSON.stringify(JSON.stringify(JSON.stringify({ token: 'q\\"SENTINELlvl2' })))}`, ['SENTINELlvl2']],
    ['unicode-escaped key', '{"\\u0070assword":"SENTINELuni"}', ['SENTINELuni']],
    ['secret object value', '{"credentials":{"user":"u","note":"SENTINELobj"}}', ['SENTINELobj']],
    ['truncated JSON', '{"user":"u","client_secret":"SENTINELtrunc and the text was cut', ['SENTINELtrunc', 'was cut']],
    ['JS object inspection, single quotes', "{ apiKey: 'ab\\'SENTINELjs', retries: 3 }", ['SENTINELjs']],
    ['session cookie header', 'Cookie: theme=dark; sid=SENTINELcookie; lang=en', ['SENTINELcookie']],
    ['set-cookie header', 'set-cookie: session=SENTINELsetcookie; HttpOnly', ['SENTINELsetcookie']],
    ['proxy authorization digest', 'Proxy-Authorization: Digest username="u", response="SENTINELdigest"', ['SENTINELdigest']],
    ['x-api-key header', 'X-Api-Key: SENTINELxapikey', ['SENTINELxapikey']],
    ['lower-case bearer', 'authorization: bearer SENTINELlowerbearer', ['SENTINELlowerbearer']],
    ['secret key with a bearer value', 'token: Bearer SENTINELtokbearer', ['SENTINELtokbearer']],
    ['connection string with a space in the password', 'Server=db;User Id=sa;Password=pa ss SENTINELmssql;Encrypt=true', ['SENTINELmssql', 'pa ss']],
    ['Azure storage connection string', 'DefaultEndpointsProtocol=https;AccountName=acct;AccountKey=SENTINELazure==;EndpointSuffix=core.windows.net', ['SENTINELazure']],
    ['query string token in a URL', 'GET https://api.example.com/v1/x?access_token=SENTINELqs&page=2 failed', ['SENTINELqs']],
    ['unnamed query parameter in a URL', 'GET https://api.example.com/v1/x?k1=SENTINELunnamed failed', ['SENTINELunnamed']],
    ['URL fragment', 'redirect to https://app.example.com/cb#access_token=SENTINELfrag', ['SENTINELfrag']],
    ['token in a URL path', 'POST https://hooks.example.com/services/T0001/B0002/SENTINELxY9aBcD3eFgH5iJk failed', ['SENTINELxY9aBcD3eFgH5iJk']],
    ['opaque token without a name', 'provider rejected the key 9fK2mQ7xL4pR8sT1vW3yZ6aB', ['9fK2mQ7xL4pR8sT1vW3yZ6aB']],
    ['long hex key without a name', 'decrypt failed with a3f09c7d12e45b6f8a90c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f60718293a4b5c', ['a3f09c7d12e45b6f8a90c1d2e3f4a5b6']],
    ['Google API key', 'key AIzaSyA-SENTINELgoogle_0123456789abcdefgh rejected', ['SENTINELgoogle']],
    ['OpenSSH private key, not closed', '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktSENTINELssh', ['SENTINELssh']],
    ['encrypted private key', '-----BEGIN ENCRYPTED PRIVATE KEY-----\nMIIFSENTINELenc\n-----END ENCRYPTED PRIVATE KEY-----', ['SENTINELenc']],
    ['passphrase key/value', 'passphrase=SENTINELphrase', ['SENTINELphrase']],
    ['YAML-style secret with spaces', 'smtp:\n  password: correct horse SENTINELyaml\n  host: mail', ['SENTINELyaml', 'correct horse']],
  ])('variant: %s', (_name, input, secrets) => {
    const out = scrubText(input, 2000);
    for (const secret of secrets) expect(out, out).not.toContain(secret);
  });

  // PR #216 review round 3: punctuation inside a credential ended the value and the suffix was kept; a value starting
  // with the replacement marker was trusted; JSON past the parse budget fell through. Every input carries `canaryLeak`
  // in the part that must go.
  it.each([
    ['comma (reviewer probe)', 'password=prefix,canaryLeak7'],
    ['semicolon', 'password=prefix;canaryLeak7'],
    ['space', 'password=prefix canaryLeak7'],
    ['ampersand', 'client_secret=prefix&canaryLeak7'],
    ['quote inside an unquoted value', 'password=pre"fix,canaryLeak7'],
    ['text glued to a closing double quote', 'password="prefix"canaryLeak7'],
    ['text glued to a closing single quote', "password='prefix'canaryLeak7"],
    ['same quote right after the closing quote', 'password="prefix""canaryLeak7"'],
    ['quoted key, unquoted value', '"password": prefix, canaryLeak7'],
    ['URL-encoded comma', 'password=prefix%2CcanaryLeak7'],
    ['URL-encoded pair', 'form body: password%3Dprefix%2CcanaryLeak7'],
    ['URL-encoded JSON', 'body %7B%22password%22%3A%22prefix%2CcanaryLeak7%22%7D'],
    ['unicode-escaped name, not JSON', 'pass\\u0077ord=prefix,canaryLeak7'],
    ['API-key header with a semicolon (reviewer probe)', 'X-Api-Key: prefix;canaryLeak7'],
    ['API-key header with a comma and quotes', 'x-goog-api-key: "prefix", canaryLeak7'],
    ['auth-token header', 'X-Auth-Token: prefix; canaryLeak7'],
    ['private-token header', 'Private-Token: prefix canaryLeak7'],
    ['security-token header', 'X-Amz-Security-Token: prefix,canaryLeak7'],
    ['cookie header, quoted first value', 'Cookie: "prefix"; canaryLeak7'],
    ['YAML-style value with a comma', 'password: prefix, canaryLeak7'],
    ['marker prefix, unquoted (reviewer probe)', 'password=[redacted]canaryLeak7'],
    ['marker prefix, comma', 'password=[redacted],canaryLeak7'],
    ['marker prefix, quoted', '"password":"[redacted]canaryLeak7"'],
    ['marker prefix after a quote', 'password="[redacted]"canaryLeak7'],
    ['marker prefix in a header', 'Authorization: [redacted] canaryLeak7'],
    ['JSON-looking value that is not JSON', 'password={prefix},canaryLeak7'],
    ['bearer token followed by a comma', 'upstream said Bearer prefix0123,canaryLeak7'],
    ['digest outside a header', 'challenge answered with Digest username="u", response="canaryLeak7"'],
    ['a secret name longer than 64 characters', `${'a'.repeat(80)}_password=prefix,canaryLeak7`],
    ['a secret name starting with a digit', '2fa_token=prefix,canaryLeak7'],
  ])('round 3 bypass: %s', (_name, input) => {
    const out = scrubText(input, 2000);
    expect(out, out).not.toMatch(/canaryLeak/i);
  });

  it.each([
    ['past the JSON parse budget (reviewer probe)', `${'[x] '.repeat(80)}{"secret value":"prefix,canaryLeak7"}`],
    ['an object that does not parse, key with a space', '{"client secret":"prefix,canaryLeak7"'],
    ['JS inspection, quoted key with a space', "{ 'api key': 'prefix,canaryLeak7' }"],
  ])('falls back to the strict line scrub: %s', (_name, input) => {
    const out = scrubText(input, 4000);
    expect(out, out).not.toMatch(/canaryLeak/i);
  });

  it('the strict line scrub cuts each line after its first secret-named word, and nothing else', () => {
    expect(strictLineScrub('ok line\nthe secret is prefix,canaryLeak7\nlast line')).toBe('ok line\nthe secret [redacted]\nlast line');
  });

  it('a quoted secret that closes cleanly keeps the fields after it', () => {
    expect(scrubText('password="x,y" host=db', 2000)).toBe('password="[redacted]" host=db');
    expect(scrubText('{"password":"a,b;c d","user":"bob"}', 2000)).toBe('{"password":"[redacted]","user":"bob"}');
  });

  it('keeps what support needs from an error message', () => {
    const out = scrubText('connect ECONNREFUSED 10.0.0.5:5432 (postgres://pg.internal:5432/cgate) request 550e8400-e29b-41d4-a716-446655440000 tenant 64b7f0c2a1e4c3b2a1d0e9f8 code=ETIMEDOUT');
    expect(out).toContain('ECONNREFUSED 10.0.0.5:5432');
    expect(out).toContain('postgres://pg.internal:5432/cgate');
    expect(out).toContain('550e8400-e29b-41d4-a716-446655440000');
    expect(out).toContain('64b7f0c2a1e4c3b2a1d0e9f8');
    expect(out).toContain('code=ETIMEDOUT');
    expect(scrubText('E11000 duplicate key error collection: cgate.users index: email_1')).toContain('index: email_1');
  });

  it('is stable: scrubbing scrubbed text changes nothing', () => {
    const once = scrubText('{"password":"x","note":"Bearer abcdefghij12"} token=abc https://u:p@h/x?y=1');
    expect(scrubText(once)).toBe(once);
  });

  it('cuts long text and drops control characters', () => {
    const out = scrubText(`a\u0000b${'x'.repeat(1000)}`);
    expect(out.startsWith('ab')).toBe(true);
    expect(out.length).toBeLessThanOrEqual(301);
  });

  it('scrubValue drops secret-named keys and scrubs strings at any depth', () => {
    const out = JSON.stringify(scrubValue({
      ok: true,
      nested: { apiKey: 'SENTINELa', note: 'redis://u:SENTINELb@h:1', deeper: { token: 'SENTINELc', count: 3 } },
    }));
    expect(out).not.toMatch(/SENTINEL/);
    expect(out).toContain('"count":3');
  });

  it('urlTarget keeps scheme, host and port only', () => {
    expect(urlTarget('https://user:pw@host.example:8443/p?q=1#f')).toBe('https://host.example:8443');
    expect(urlTarget('not a url')).toBeNull();
  });

  it('pathTail keeps the last two segments of a long path', () => {
    expect(pathTail('/home/customer-name/apps/cognipeer/data')).toBe('…/cognipeer/data');
    expect(pathTail('./data')).toBe('./data');
  });
});
