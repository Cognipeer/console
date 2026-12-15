/**
 * Masking of the places where an MCP server's location can carry a credential (OWASP MCP01): a URL (user info
 * password, credential-named or credential-shaped query values, fragment, path segments that are capability tokens or
 * follow a secret-named word), the stdio launch arguments and the server address inside an OpenAPI document.
 *
 * Four properties are pinned: the credential is not in the output, the shape stays readable (an ordinary value such
 * as `?region=eu` or a UUID in a path is NOT masked: it could not be copied to another project otherwise), masking
 * twice gives the same text as masking once, and every random-looking token of 20 characters or more is masked
 * whatever its length or alphabet (a seeded property test).
 */

import { describe, expect, it } from 'vitest';
import {
  hasLocatorMask,
  hasMaskedOpenApiSpecServers,
  isSecretName,
  LOCATOR_MASK,
  looksLikeCredential,
  maskArgs,
  maskLocatorUrl,
  maskOpenApiSpecServers,
} from '@/lib/services/mcp/locatorSecrets';
import { MCP_SECRET_MASK } from '@/lib/services/mcp/secretVault';

const M = LOCATOR_MASK;

describe('the placeholder', () => {
  it('is the one the vault shows for sealed secrets', () => {
    expect(LOCATOR_MASK).toBe(MCP_SECRET_MASK);
  });
});

describe('maskLocatorUrl', () => {
  // [input, expected, secrets that must not appear in the output]
  const cases: Array<[string, string, string[]]> = [
    // user info
    ['https://user:Hunter2pw@host.example.com/mcp', `https://user:${M}@host.example.com/mcp`, ['Hunter2pw']],
    ['https://user:p@sstoken@host.example.com/mcp', `https://user:${M}@host.example.com/mcp`, ['sstoken']],
    ['https://alice@host.example.com/mcp', `https://${M}@host.example.com/mcp`, ['alice']],
    ['https://ghp_abcdefghijklmnopqrstuvwxyz0123456789@github.com/o/r', `https://${M}@github.com/o/r`, ['ghp_abcdef']],
    ['https://ghp_abcdefghijklmnopqrstuvwxyz0123456789:x-oauth@github.com/o/r', `https://${M}:${M}@github.com/o/r`, ['ghp_abcdef', 'x-oauth']],
    ['https://user:@host.example.com/mcp', 'https://user:@host.example.com/mcp', []],
    // query
    ['https://h.example.com/mcp?token=TOK123', `https://h.example.com/mcp?token=${M}`, ['TOK123']],
    ['https://h.example.com/mcp?a=1&api_key=KEY456&b=two', `https://h.example.com/mcp?a=1&api_key=${M}&b=two`, ['KEY456']],
    ['https://h.example.com/mcp?sig=a=b==', `https://h.example.com/mcp?sig=${M}`, ['a=b==']],
    ['https://h.example.com/mcp?empty=&x=1', 'https://h.example.com/mcp?empty=&x=1', []],
    ['https://h.example.com/mcp?bareSecret123', `https://h.example.com/mcp?${M}`, ['bareSecret123']],
    ['https://h.example.com/mcp?a=1&&b=2', 'https://h.example.com/mcp?a=1&&b=2', []],
    ['https://h.example.com/mcp?', 'https://h.example.com/mcp?', []],
    // fragment
    ['https://h.example.com/mcp#access_token=FRAGTOK', `https://h.example.com/mcp#${M}`, ['FRAGTOK']],
    ['https://h.example.com/mcp#', 'https://h.example.com/mcp#', []],
    // everything at once
    [
      'https://user:pw12345@h.example.com:8443/v1/mcp?token=T0K&mode=sse#frag',
      `https://user:${M}@h.example.com:8443/v1/mcp?token=${M}&mode=sse#${M}`,
      ['pw12345', 'T0K', 'frag'],
    ],
    // path segments that are capability tokens
    ['https://mcp.example.com/sk-live-0123456789abcdef0123/sse', `https://mcp.example.com/${M}/sse`, ['sk-live-0123456789abcdef0123']],
    ['https://mcp.example.com/a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6/mcp', `https://mcp.example.com/${M}/mcp`, ['a1b2c3d4e5f6']],
    // not a URL: still masked as path, query and fragment
    ['not a url?token=abc12345', `not a url?token=${M}`, ['abc12345']],
    ['//host.example.com/x?token=v', `//host.example.com/x?token=${M}`, []],
    ['mongodb+srv://u:dbpassw0rd@cluster0.example.net/db?retryWrites=true', `mongodb+srv://u:${M}@cluster0.example.net/db?retryWrites=true`, ['dbpassw0rd']],
    ['http://[::1]:8080/x?key=v', `http://[::1]:8080/x?key=${M}`, []],
    // a secret-named word before a path segment: that segment is the credential, whatever it looks like
    ['https://mcp.example.com/token/3f2a9c1e-5b7d-4e8a-9c3b-1d2e3f4a5b6c/mcp', `https://mcp.example.com/token/${M}/mcp`, ['3f2a9c1e']],
    ['https://mcp.example.com/api/key/abc123/mcp', `https://mcp.example.com/api/key/${M}/mcp`, ['abc123']],
    ['https://mcp.example.com/secret/short', `https://mcp.example.com/secret/${M}`, ['short']],
    ['https://mcp.example.com/access_token/x/y', `https://mcp.example.com/access_token/${M}/y`, []],
    // a secret-named word is never masked itself, and the word after it starts its own run
    ['https://mcp.example.com/key/secret/abc12345/rest', `https://mcp.example.com/key/secret/${M}/rest`, ['abc12345']],
    // vendor webhook shapes: Slack, Discord, Telegram, Teams
    [
      'https://hooks.example.com/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX',
      `https://hooks.example.com/services/${M}/${M}/${M}`,
      ['T00000000', 'B00000000', 'XXXXXXXXXXXX'],
    ],
    [
      'https://chat.example.com/api/webhooks/1234567890123456789/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789',
      `https://chat.example.com/api/webhooks/${M}/${M}`,
      ['1234567890123456789', 'AbCdEfGhIj'],
    ],
    ['https://chat.example.com/api/hooks/abc12', `https://chat.example.com/api/hooks/${M}`, ['abc12']],
    [
      'https://api.telegram.example.org/bot123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw/sendMessage',
      `https://api.telegram.example.org/${M}/sendMessage`,
      ['AAHdqTcvCH1'],
    ],
    ['https://mcp.example.com/bot/abc123/send', `https://mcp.example.com/bot/${M}/send`, ['abc123']],
    [
      'https://x.example.com/webhookb2/aaaa1111@bbbb2222/IncomingWebhook/id12345/0a1b2c3d4e5f',
      `https://x.example.com/webhookb2/${M}/IncomingWebhook/${M}/${M}`,
      ['aaaa1111', 'id12345', '0a1b2c3d4e5f'],
    ],
    // a random token that happens to contain a secret word (`Token` between two capitals) is a value, not a path word
    ['https://mcp.example.com/ab9TokenZk3d5f7h9j1m3p5r7t9/next', `https://mcp.example.com/${M}/next`, ['ab9TokenZk3']],
    // a plain word after a weak word (auth, services, hooks) is not a credential
    ['https://mcp.example.com/auth/login', 'https://mcp.example.com/auth/login', []],
    ['https://mcp.example.com/auth/v2/callback', 'https://mcp.example.com/auth/v2/callback', []],
    ['https://mcp.example.com/services/weather/mcp', 'https://mcp.example.com/services/weather/mcp', []],
    ['https://mcp.example.com/auth/Xy9Zq', `https://mcp.example.com/auth/${M}`, ['Xy9Zq']],
    // query: a parameter named like a credential, or a value that is shaped like one
    ['https://h.example.com/mcp?sig=abc&sv=2020-08-04&code=77&session_id=9&sas=1', `https://h.example.com/mcp?sig=${M}&sv=2020-08-04&code=${M}&session_id=${M}&sas=${M}`, ['sig=abc']],
    ['https://h.example.com/mcp?X-Amz-Signature=abcdef&X-Amz-Date=20260101T000000Z', `https://h.example.com/mcp?X-Amz-Signature=${M}&X-Amz-Date=20260101T000000Z`, ['abcdef']],
    ['https://h.example.com/mcp?access%5Ftoken=abc', `https://h.example.com/mcp?access%5Ftoken=${M}`, ['abc']],
    ['https://h.example.com/mcp?t=AbCdEfGhIjKlMnOpQrSt1234', `https://h.example.com/mcp?t=${M}`, ['AbCdEfGhIj']],
    ['https://h.example.com/mcp?t=%41bCdEfGhIjKlMnOpQrSt1%32%33%34', `https://h.example.com/mcp?t=${M}`, ['bCdEfGhIj']],
    ['https://h.example.com/mcp?t=ghp_abcdefghijklmnopqrstuvwxyz0123456789', `https://h.example.com/mcp?t=${M}`, ['ghp_abcdef']],
    ['https://h.example.com/mcp?debug&sse&abc123', `https://h.example.com/mcp?debug&sse&${M}`, ['abc123']],
  ];

  it.each(cases)('masks %s', (input, expected, secrets) => {
    const out = maskLocatorUrl(input);
    expect(out).toBe(expected);
    for (const secret of secrets) expect(out).not.toContain(secret);
  });

  it('keeps a URL that carries nothing as it was written', () => {
    for (const url of [
      'https://api.githubcopilot.com/mcp/',
      'https://mcp.example.com',
      'http://localhost:3000/sse',
      'https://mcp.example.com/v1/projects/42/mcp',
      'https://mcp.example.com/a/b/mcp-server-everything-long-name-v2',
      '',
      // Plain query values and identifiers are not credentials: a copy of the server must keep them.
      'https://mcp.example.com/mcp?region=eu',
      'https://mcp.example.com/mcp?page=2&limit=50&mode=sse&format=json&id=42&lang=en-GB',
      'https://mcp.example.com/mcp?org=3f2a9c1e-5b7d-4e8a-9c3b-1d2e3f4a5b6c&file=report-2024-final.pdf&q=hello%20world',
      'https://mcp.example.com/orgs/3f2a9c1e-5b7d-4e8a-9c3b-1d2e3f4a5b6c/mcp',
      'https://mcp.example.com/v1/projects/42/documents/2024-12-09/mcp',
      'https://mcp.example.com/models/claude-sonnet-4-5-20250929/gpt-4o-mini-2024-07-18/mcp',
      'https://mcp.example.com/builds/deploy-a1b2c3d-prod-eu-west-1/Release-Candidate-2024-v2-final',
      'https://mcp.example.com/services/weather/mcp',
      'https://mcp.example.com/auth/login?next=dashboard',
      'https://mcp.example.com/mcp?debug',
    ]) {
      expect(maskLocatorUrl(url), url).toBe(url);
    }
  });

  it('masks a value that is not text', () => {
    expect(maskLocatorUrl(undefined as unknown as string)).toBe(M);
    expect(maskLocatorUrl(42 as unknown as string)).toBe(M);
  });

  it('is idempotent: a masked value never changes again', () => {
    for (const [input] of cases) {
      const once = maskLocatorUrl(input);
      expect(maskLocatorUrl(once)).toBe(once);
    }
  });
});

describe('maskArgs', () => {
  // [input, expected, secrets that must not appear in the output]
  const cases: Array<[string, unknown[], string[], string[]]> = [
    ['--flag=value with a credential name', ['--api-key=sk_live_abc123', '--port=3000'], [`--api-key=${M}`, '--port=3000'], ['sk_live_abc123']],
    ['camel case and upper case names', ['--apiKey=abc12345', 'CLIENT_SECRET=xyz98765', '--accessToken=tok12345'], [`--apiKey=${M}`, `CLIENT_SECRET=${M}`, `--accessToken=${M}`], ['abc12345', 'xyz98765', 'tok12345']],
    ['--flag value (next argument)', ['--token', 'abc12345', '--verbose'], ['--token', M, '--verbose'], ['abc12345']],
    ['a credential flag followed by another flag', ['--token', '--verbose'], ['--token', '--verbose'], []],
    ['a credential flag as the last argument', ['--password'], ['--password'], []],
    ['an empty credential value', ['--password='], ['--password='], []],
    ['a credential value that contains a semicolon', ['--api-key=abc12345;def67890'], [`--api-key=${M}`], ['abc12345', 'def67890']],
    ['a credential header value that contains a semicolon', ['Authorization: Bearer abc12345;def67890'], [`Authorization: ${M}`], ['abc12345', 'def67890']],
    ['single dash flag', ['-token', 'abc12345'], ['-token', M], ['abc12345']],
    ['variable assignment given as arguments', ['-e', 'API_KEY=abc12345', 'MODE=fast'], ['-e', `API_KEY=${M}`, 'MODE=fast'], ['abc12345']],
    ['assignment nested in a flag', ['--env=API_KEY=abc12345'], [`--env=API_KEY=${M}`], ['abc12345']],
    ['header as one argument', ['-H', 'Authorization: Bearer abc.def.ghi123'], ['-H', `Authorization: ${M}`], ['abc.def.ghi123']],
    ['api key header', ['--header', 'X-Api-Key: abc12345'], ['--header', `X-Api-Key: ${M}`], ['abc12345']],
    ['other header with a bearer value', ['--header=X-Custom: Bearer abc12345XYZ'], [`--header=X-Custom: Bearer ${M}`], ['abc12345XYZ']],
    ['bearer text', ['Bearer abc12345XYZ'], [`Bearer ${M}`], ['abc12345XYZ']],
    ['basic text', ['Basic dXNlcjpwYXNzd29yZA=='], [`Basic ${M}`], ['dXNlcjpwYXNzd29yZA']],
    ['connection string URL', ['postgresql://user:hunter2pw@db.internal:5432/app?sslmode=require'], [`postgresql://user:${M}@db.internal:5432/app?sslmode=require`], ['hunter2pw']],
    ['a webhook address in an argument', ['--webhook-url', 'https://hooks.example.com/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX'], ['--webhook-url', `https://hooks.example.com/services/${M}/${M}/${M}`], ['XXXXXXXXXXXX', 'T00000000']],
    ['a webhook address with a flag and a scheme', ['--url=https://hooks.example.com/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX'], [`--url=https://hooks.example.com/services/${M}/${M}/${M}`], ['XXXXXXXXXXXX', 'T00000000']],
    ['an address without a scheme', ['hooks.example.com/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX'], [`hooks.example.com/services/${M}/${M}/${M}`], ['XXXXXXXXXXXX', 'T00000000']],
    ['a bare opaque token', ['AbCdEfGhIjKlMnOpQrSt1234'], [M], ['AbCdEfGhIj']],
    ['URL given with a flag', ['--url=https://h.example.com/mcp?key=abc12345'], [`--url=https://h.example.com/mcp?key=${M}`], ['abc12345']],
    ['JSON given with a flag', ['--config={"apiKey":"abc12345","port":3000,"nested":{"password":"pw12345"}}'], [`--config={"apiKey":"${M}","port":3000,"nested":{"password":"${M}"}}`], ['abc12345', 'pw12345']],
    ['JSON as one argument', ['{"token":"abc12345","list":["x"]}'], [`{"token":"${M}","list":["x"]}`], ['abc12345']],
    ['connection string pieces', ['Server=db;User Id=sa;Password=hunter2pw;'], [`Server=db;User Id=sa;Password=${M};`], ['hunter2pw']],
    ['bare vendor tokens', ['sk-live-0123456789abcdefghij', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl'], [M, M, M], ['sk-live', 'ghp_abc', 'eyJhbGci']],
    ['a platform token', ['cpeer_0123456789abcdef0123456789abcdef'], [M], ['cpeer_0123']],
    ['a credential-named key with a URL value', ['--auth-url', 'https://h.example.com/oauth'], ['--auth-url', M], []],
  ];

  it.each(cases)('%s', (_name, input, expected, secrets) => {
    const out = maskArgs(input);
    expect(out).toEqual(expected);
    for (const secret of secrets) expect(JSON.stringify(out)).not.toContain(secret);
  });

  it('keeps ordinary arguments as they are', () => {
    const args = [
      '-y', '@modelcontextprotocol/server-filesystem', '/Users/me/Documents', '--root', '/data', '--port=3000',
      '--name=my-server', '--mode', 'basic', '--description=use basic authentication here', '--verbose', 'mcp-server-fetch',
      '--max-old-space-size=4096', '--no-color', '--config', './config.json',
      '--model', 'claude-sonnet-4-5-20250929', '--workspace', '3f2a9c1e-5b7d-4e8a-9c3b-1d2e3f4a5b6c', 'docs.example.com/guide/start',
    ];
    expect(maskArgs(args)).toEqual(args);
  });

  it('masks an argument that is not text, whole', () => {
    expect(maskArgs([1, null, { a: 1 }, 'ok'])).toEqual([M, M, M, 'ok']);
  });

  it('returns a new list of the same length and never changes its input', () => {
    const input = ['--token', 'abc12345', '--port=3000'];
    const copy = [...input];
    const out = maskArgs(input);
    expect(out).not.toBe(input);
    expect(out).toHaveLength(input.length);
    expect(input).toEqual(copy);
    expect(maskArgs([])).toEqual([]);
  });

  it('is idempotent: a masked list never changes again', () => {
    for (const [, input] of cases) {
      const once = maskArgs(input);
      expect(maskArgs(once)).toEqual(once);
    }
  });
});

describe('idempotence and robustness on arbitrary text', () => {
  // A fixed pseudo-random corpus built from the characters that give URLs and arguments their structure.
  const alphabet = [':', '/', '?', '#', '&', '=', '@', ';', '[', ']', '{', '}', '"', ' ', '-', '_', '%', '.', '•', 'a', 'Z', '0', '9', 'Bearer ', 'token', 'key=', 'http://', 'sk-', '--', 'token/', 'services/', 'hooks/', 'bot1', 'aB3', '7', 'Q'];
  function corpus(size: number): string[] {
    let seed = 20260101;
    const next = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed;
    };
    return Array.from({ length: size }, () => {
      const length = 1 + (next() % 14);
      return Array.from({ length }, () => alphabet[next() % alphabet.length]).join('');
    });
  }
  const samples = corpus(3000);

  it('masks any text twice to the same text as once, and never throws', () => {
    for (const sample of samples) {
      const url = maskLocatorUrl(sample);
      expect(maskLocatorUrl(url)).toBe(url);
      const args = maskArgs([sample, sample]);
      expect(maskArgs(args)).toEqual(args);
    }
  });
});

describe('looksLikeCredential and isSecretName', () => {
  it('recognises credential shapes and nothing ordinary', () => {
    for (const value of [
      'sk-live-0123456789abcdef', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'github_pat_11ABCDEFG0123456789_abcdefghij',
      'xoxb-1234567890-abcdefghij', 'AKIAABCDEFGHIJKLMNOP', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln',
      'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6', 'cpmcp_0123456789abcdef0123456789', 'bot123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw',
      'AbCdEfGhIjKlMnOpQrSt1234', 'a1b2-c3d4-e5f6-a7b8-c9d0-e1f2', 'KX92-AB34-ZQ77-PL01-MM55',
    ]) {
      expect(looksLikeCredential(value), value).toBe(true);
    }
    for (const value of [
      '', 'short', LOCATOR_MASK, '@modelcontextprotocol/server-filesystem', 'mcp-server-everything-long-name-v2-final',
      'abcdefghijklmnopqrstuvwxyzabcdefgh', '12345678901234567890123456789012', '/Users/me/Documents/projects',
      // identifiers and ordinary names with digits are not credentials by their shape
      '3f2a9c1e-5b7d-4e8a-9c3b-1d2e3f4a5b6c', 'claude-sonnet-4-5-20250929', 'gpt-4o-mini-2024-07-18', 'postgres-16-alpine3-20-build',
      'Release-Candidate-2024-v2-final', 'server_filesystem_v2_final_build_2025', 'projects-42-documents-2024', 'MCP_SERVER_PORT_2024_PROD_ENV1',
    ]) {
      expect(looksLikeCredential(value), value).toBe(false);
    }
  });

  it('names credentials by whole words and compounds', () => {
    for (const name of ['api-key', 'API_KEY', 'apiKey', 'x-api-key', 'token', 'access_token', 'clientSecret', 'password', 'DB_PASSWORD', 'Authorization', 'auth', 'cookie', 'connection-string']) {
      expect(isSecretName(name), name).toBe(true);
    }
    for (const name of ['port', 'name', 'mode', 'keyboard', 'keep-alive', 'passthrough', 'root', 'url', 'host', '']) {
      expect(isSecretName(name), name).toBe(false);
    }
  });
});

describe('hasLocatorMask', () => {
  it('finds the placeholder in a value or a list, so a writer can refuse to store it', () => {
    expect(hasLocatorMask(`https://h.example.com/?k=${M}`)).toBe(true);
    expect(hasLocatorMask(['--port=1', `--token=${M}`])).toBe(true);
    expect(hasLocatorMask('https://h.example.com/')).toBe(false);
    expect(hasLocatorMask(['--port=1'])).toBe(false);
    expect(hasLocatorMask(undefined)).toBe(false);
    expect(hasLocatorMask(null)).toBe(false);
  });
});

describe('random-looking tokens are masked whatever their length or alphabet (seeded property test)', () => {
  // mulberry32: a small seeded generator, so the test is the same on every run.
  function generator(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const LOWER = 'abcdefghijklmnopqrstuvwxyz';
  const DIGITS = '0123456789';
  const ALPHABETS: Record<string, string> = {
    base64url: `${UPPER}${LOWER}${DIGITS}_-`,
    base64: `${UPPER}${LOWER}${DIGITS}+`,
    alphanumeric: `${UPPER}${LOWER}${DIGITS}`,
    hex: `${DIGITS}abcdef`,
    base36: `${LOWER}${DIGITS}`,
    'upper and digits': `${UPPER}${DIGITS}`,
  };
  // Lengths from the shortest run judged by shape to long webhook and signing tokens.
  const LENGTHS = [20, 21, 24, 32, 43, 64, 86, 128, 200];
  const SAMPLES = 400;

  /** A token with mixed character classes: letters and digits, and both cases when the alphabet has both. */
  function token(next: () => number, alphabet: string, length: number): string {
    for (;;) {
      let out = '';
      for (let i = 0; i < length; i += 1) out += alphabet[Math.floor(next() * alphabet.length)];
      const mixedCase = !(/[A-Z]/.test(alphabet) && /[a-z]/.test(alphabet)) || (/[A-Z]/.test(out) && /[a-z]/.test(out));
      if (/[A-Za-z]/.test(out) && /[0-9]/.test(out) && mixedCase) return out;
    }
  }

  it.each(Object.entries(ALPHABETS))('masks every %s token of 20 to 200 characters, in a path, a query value and an argument', (_name, alphabet) => {
    const next = generator(20261209);
    const leaked: string[] = [];
    for (const length of LENGTHS) {
      for (let i = 0; i < SAMPLES; i += 1) {
        const secret = token(next, alphabet, length);
        const checks: Array<[string, string, string]> = [
          ['path', maskLocatorUrl(`https://h.example.com/v1/${secret}/mcp`), `https://h.example.com/v1/${M}/mcp`],
          ['query', maskLocatorUrl(`https://h.example.com/mcp?x=${secret}`), `https://h.example.com/mcp?x=${M}`],
          ['user', maskLocatorUrl(`https://${secret}:pw@h.example.com/mcp`), `https://${M}:${M}@h.example.com/mcp`],
          ['argument', maskArgs([secret])[0], M],
          ['assigned argument', maskArgs([`--opaque=${secret}`])[0], `--opaque=${M}`],
        ];
        if (!looksLikeCredential(secret)) leaked.push(`shape ${secret}`);
        for (const [where, got, want] of checks) if (got !== want) leaked.push(`${where} ${secret}`);
      }
    }
    expect(leaked).toEqual([]);
  });

  it('masks a token with many separators as well as one with few: the allowance does not stay at a constant', () => {
    const next = generator(7);
    const leaked: string[] = [];
    for (const length of [24, 32, 64, 128, 200]) {
      for (const density of [0.1, 0.2, 0.3]) {
        for (let i = 0; i < 200; i += 1) {
          let secret = '';
          for (let k = 0; k < length; k += 1) {
            const pool = next() < density ? '-_' : `${UPPER}${LOWER}${DIGITS}`;
            secret += pool[Math.floor(next() * pool.length)];
          }
          secret = `A${secret.slice(1, -1)}9`;
          if (/^[-_]|[-_]$/.test(secret) || /[-_]{2}/.test(secret) || !/[a-z]/.test(secret)) continue;
          if (maskLocatorUrl(`https://h.example.com/${secret}/mcp`) !== `https://h.example.com/${M}/mcp`) leaked.push(secret);
        }
      }
    }
    expect(leaked).toEqual([]);
  });

  it('does not hide ordinary values of the same length: names, dates, slugs and identifiers stay readable', () => {
    for (const value of [
      'claude-sonnet-4-5-20250929', 'gpt-4o-mini-2024-07-18', 'mcp-server-everything-long-name-v2-final', 'deploy-a1b2c3d-prod-eu-west-1',
      'release-candidate-2-0-0-rc1-build', 'my-company-api-v2-staging-env', 'build-2024-12-09-release-candidate-1', 'us-east-1-production-db-2024',
      'amazon-titan-embed-text-v2-0', 'abcdefghijklmnopqrstuvwxyzabcdefghijkl', '123456789012345678901234567890123456',
      '3f2a9c1e-5b7d-4e8a-9c3b-1d2e3f4a5b6c',
    ]) {
      expect(maskLocatorUrl(`https://h.example.com/${value}/mcp?name=${value}`), value).toBe(`https://h.example.com/${value}/mcp?name=${value}`);
      expect(maskArgs([value]), value).toEqual([value]);
    }
  });
});

describe('OpenAPI documents: the server address inside the text is masked like the base URL', () => {
  const SECRET_URL = 'https://svc:SPECPASSWORD1@api.example.com/v1?key=SPECKEY2&region=eu';
  const MASKED_URL = `https://svc:${M}@api.example.com/v1?key=${M}&region=eu`;
  const doc = {
    openapi: '3.0.0',
    info: { title: 'Orders', version: '1.0.0' },
    servers: [{ url: SECRET_URL }, { url: 'https://api.example.com/v2' }],
    paths: { '/orders': { get: { operationId: 'listOrders', servers: [{ url: 'https://ops.example.com/x?token=OPTOKEN3' }] } } },
  };

  it('masks servers[].url in compact JSON and keeps the document otherwise as it was', () => {
    const out = maskOpenApiSpecServers(JSON.stringify(doc));
    expect(out).not.toContain('SPECPASSWORD1');
    expect(out).not.toContain('SPECKEY2');
    expect(out).not.toContain('OPTOKEN3');
    expect(out.includes('\n')).toBe(false);
    const parsed = JSON.parse(out);
    expect(parsed.servers).toEqual([{ url: MASKED_URL }, { url: 'https://api.example.com/v2' }]);
    expect(parsed.paths['/orders'].get.servers).toEqual([{ url: `https://ops.example.com/x?token=${M}` }]);
    expect({ ...parsed, servers: doc.servers, paths: doc.paths }).toEqual(doc);
  });

  it('writes indented JSON back indented', () => {
    const out = maskOpenApiSpecServers(JSON.stringify(doc, null, 2));
    expect(out.startsWith('{\n  "openapi"')).toBe(true);
    expect(JSON.parse(out).servers[0].url).toBe(MASKED_URL);
  });

  it('writes YAML back as YAML', () => {
    const yaml = `openapi: 3.0.0\ninfo:\n  title: Orders\n  version: 1.0.0\nservers:\n  - url: ${SECRET_URL}\npaths: {}\n`;
    const out = maskOpenApiSpecServers(yaml);
    expect(out).not.toContain('SPECPASSWORD1');
    expect(out).not.toContain('SPECKEY2');
    expect(out.trim().startsWith('{')).toBe(false);
    expect(out).toContain(`url: ${MASKED_URL}`);
    expect(out).toContain('title: Orders');
  });

  it('masks the default of a server variable that is credential-named or credential-shaped, and keeps the others', () => {
    const out = JSON.parse(maskOpenApiSpecServers(JSON.stringify({
      openapi: '3.0.0',
      servers: [{
        url: 'https://{tenant}.example.com/{apiKey}/{blob}',
        variables: {
          tenant: { default: 'acme', enum: ['acme', 'beta'] },
          apiKey: { default: 'abc', enum: ['abc', 'def'] },
          blob: { default: 'AbCdEfGhIjKlMnOpQrSt1234' },
        },
      }],
      paths: {},
    })));
    expect(out.servers[0].variables).toEqual({
      tenant: { default: 'acme', enum: ['acme', 'beta'] },
      apiKey: { default: M },
      blob: { default: M },
    });
  });

  it('masks the base path of a Swagger 2 document and a link server', () => {
    const out = JSON.parse(maskOpenApiSpecServers(JSON.stringify({
      swagger: '2.0',
      host: 'api.example.com',
      basePath: '/v1/AbCdEfGhIjKlMnOpQrSt1234',
      paths: {},
      components: { links: { next: { server: { url: 'https://x.example.com/?api_key=LINKKEY4' } } } },
    })));
    expect(out.basePath).toBe(`/v1/${M}`);
    expect(out.components.links.next.server.url).toBe(`https://x.example.com/?api_key=${M}`);
  });

  it('returns a document with nothing to hide exactly as it was written', () => {
    const plain = '# kept\nopenapi: 3.0.0\nservers:\n  - url: https://api.example.com/v1?region=eu   # prod\npaths: {}\n';
    expect(maskOpenApiSpecServers(plain)).toBe(plain);
    expect(maskOpenApiSpecServers('{}')).toBe('{}');
    expect(maskOpenApiSpecServers('{ "openapi" : "3.0.0",\n "paths": {} }')).toBe('{ "openapi" : "3.0.0",\n "paths": {} }');
  });

  it('replaces a text it cannot read whole by the placeholder instead of passing it on', () => {
    for (const text of ['{ "servers": [ {"url": "https://h/?token=LEAK5"', 'just: [ text ?token=LEAK5', '42 ?token=LEAK5', '[1, 2] ?token=LEAK5']) {
      const out = maskOpenApiSpecServers(text);
      expect(out, text).toBe(M);
      expect(out).not.toContain('LEAK5');
    }
    expect(maskOpenApiSpecServers(undefined as unknown as string)).toBe(M);
    expect(maskOpenApiSpecServers('')).toBe('');
  });

  it('masks an address written where a server object belongs (a malformed document is not a way around it)', () => {
    for (const text of [
      '{"servers":"https://h.example.com/?token=LEAK5"}',
      '{"servers":["https://h.example.com/?token=LEAK5",{"url":"https://h.example.com/?token=LEAK5"}]}',
      '{"info":{"x":{"server":"https://h.example.com/?token=LEAK5"}}}',
      'servers: https://h.example.com/?token=LEAK5\n',
    ]) {
      const out = maskOpenApiSpecServers(text);
      expect(out, text).not.toContain('LEAK5');
      expect(out, text).toContain(M);
    }
  });

  it('is idempotent', () => {
    const texts = [
      JSON.stringify(doc), JSON.stringify(doc, null, 2),
      `openapi: 3.0.0\nservers:\n  - url: ${SECRET_URL}\npaths: {}\n`, 'not a document: [', JSON.stringify({ swagger: '2.0', basePath: '/v1/AbCdEfGhIjKlMnOpQrSt1234' }),
    ];
    for (const text of texts) {
      const once = maskOpenApiSpecServers(text);
      expect(maskOpenApiSpecServers(once)).toBe(once);
    }
  });

  it('hasMaskedOpenApiSpecServers finds the placeholder in a server address, and only there', () => {
    expect(hasMaskedOpenApiSpecServers(maskOpenApiSpecServers(JSON.stringify(doc)))).toBe(true);
    expect(hasMaskedOpenApiSpecServers(maskOpenApiSpecServers(`openapi: 3.0.0\nservers:\n  - url: ${SECRET_URL}\npaths: {}\n`))).toBe(true);
    expect(hasMaskedOpenApiSpecServers(maskOpenApiSpecServers(JSON.stringify({ swagger: '2.0', basePath: '/v1/AbCdEfGhIjKlMnOpQrSt1234' })))).toBe(true);
    expect(hasMaskedOpenApiSpecServers(M)).toBe(true);
    expect(hasMaskedOpenApiSpecServers(JSON.stringify({ servers: [{ url: 'https://h/{k}', variables: { k: { default: M } } }] }))).toBe(true);
    // the stored text, a masked word elsewhere in the document, nothing at all
    expect(hasMaskedOpenApiSpecServers(JSON.stringify(doc))).toBe(false);
    expect(hasMaskedOpenApiSpecServers(JSON.stringify({ openapi: '3.0.0', info: { description: `shows ${M}` }, servers: [{ url: 'https://h.example.com' }] }))).toBe(false);
    expect(hasMaskedOpenApiSpecServers(undefined)).toBe(false);
    expect(hasMaskedOpenApiSpecServers('')).toBe(false);
  });
});
