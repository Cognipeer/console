/**
 * A Cognipeer credential never reaches a log, whatever the header or key that carried it is called.
 *
 * The admin of a hosted MCP server chooses the NAME of the header that carries the credential (an API token
 * `cpeer_...`, or a generated per-server secret `cpmcp_...`), so a list of sensitive key names cannot know it. The
 * logger and the persisted-log scrub therefore also look at the SHAPE of every string they write: a run of 16 or more
 * token characters after one of the two prefixes is masked, at any depth, in messages, errors, stacks and keys.
 *
 * Goes through the REAL formats (`redactSecretsFormat` -> winston's own `errors({ stack: true })` -> `json()`, and the
 * logger's whole configured pipeline), because what survives to the final serialized line is what matters. Every
 * positive assertion has a control: the same input through an unredacted pipeline DOES leak, so the assertion can fail.
 */
import { describe, expect, it, vi } from 'vitest';
import winston from 'winston';
import { reloadConfig } from '@/lib/core/config';
import { SENSITIVE_KEY_PATTERN, logger, maskCredentialShapes, redactSecretsFormat, resetLogger } from '@/lib/core/logger';
import { LOG_SECRET_MASK, redactLogPayload, redactLogString } from '@/lib/services/logRedaction';

const MESSAGE = Symbol.for('message') as unknown as string;
const REDACTED = '[REDACTED]';
const BUDGET_MS = 1500;

/** An API token as the console issues it: the prefix and 64 hex characters. */
const API_TOKEN = `cpeer_${'9f3a1c5e7b2d48606a1f0c3e5b7d9a2c4e6f8a0b1c3d5e7f9a2b4c6d8e0f1a3b'}`;
const API_TOKEN_2 = `cpeer_${'0a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9'}`;
/** A generated header secret: the prefix and 43 base64url characters (32 random bytes). */
const MCP_SECRET = 'cpmcp_Zk3vQ9xL2mT8bN5rW7yH1cD4fG6jP0sA-e_UiOaB3nM';
const MCP_SECRET_2 = 'cpmcp_Qw8eR2tY6uI0oP4aS9dF3gH7jK1lZ5xC-v_BnMq1WeR';

const KINDS: Array<{ kind: string; secret: string; other: string; prefix: string }> = [
  { kind: 'API token', secret: API_TOKEN, other: API_TOKEN_2, prefix: 'cpeer_' },
  { kind: 'generated MCP secret', secret: MCP_SECRET, other: MCP_SECRET_2, prefix: 'cpmcp_' },
];

/** Names an admin might pick: none is on the sensitive-name list, so only the value's shape can hide the credential. */
const HEADER_NAMES = ['x-anything', 'X-Client-Key', 'X-mIxEd-CaSe-NaMe', 'Acme-Connector-Credential', 'x-1'];

/** The secret's own characters (never the constant prefix): enough of them anywhere in a text counts as a leak. */
function leaks(text: string, secret: string): boolean {
  const body = secret.slice(6);
  return text.includes(secret) || text.includes(body.slice(0, 10));
}

function runPipeline(info: Record<string | symbol, unknown>, withRedaction = true): { line: Record<string, unknown>; raw: string } {
  const pipeline = withRedaction
    ? winston.format.combine(redactSecretsFormat(), winston.format.errors({ stack: true }), winston.format.json())
    : winston.format.combine(winston.format.errors({ stack: true }), winston.format.json());
  const out = pipeline.transform(info as winston.Logform.TransformableInfo, {}) as Record<string, unknown> | false;
  if (!out) throw new Error('format pipeline dropped the log entry');
  const raw = out[MESSAGE] as string;
  return { line: JSON.parse(raw) as Record<string, unknown>, raw };
}

function serialize(message: unknown, meta: Record<string, unknown> = {}, withRedaction = true) {
  return runPipeline({ level: 'info', message, ...meta }, withRedaction);
}

function elapsedMs<T>(run: () => T): { value: T; ms: number } {
  const start = performance.now();
  const value = run();
  return { value, ms: performance.now() - start };
}

describe('preconditions of this file', () => {
  it('the header names used here are NOT on the sensitive-name list (so the shape is what hides the value)', () => {
    for (const name of HEADER_NAMES) expect(SENSITIVE_KEY_PATTERN.test(name), name).toBe(false);
  });

  it('control: without the redaction, the same entries DO leak (the assertions below can fail)', () => {
    for (const { secret } of KINDS) {
      const { raw } = serialize('x', { headers: { 'x-anything': secret } }, false);
      expect(leaks(raw, secret)).toBe(true);
    }
  });
});

describe('logger: a credential under ANY header name', () => {
  for (const { kind, secret, prefix } of KINDS) {
    describe(kind, () => {
      it.each(HEADER_NAMES)('is masked in a header bag under %s, other headers untouched', (name) => {
        const { line, raw } = serialize('request received', {
          headers: { 'content-type': 'application/json', 'user-agent': 'claude-connector/1.0', [name]: secret },
        });
        expect(leaks(raw, secret)).toBe(false);
        const headers = line.headers as Record<string, unknown>;
        expect(headers[name]).toBe(`${prefix}${REDACTED}`);
        expect(headers['content-type']).toBe('application/json');
        expect(headers['user-agent']).toBe('claude-connector/1.0');
      });

      it('is masked in nested objects and arrays, however the keys are named', () => {
        const { line, raw } = serialize('upstream call', {
          request: {
            meta: [{ attempt: 1, echoed: { raw_headers: [`x-whatever: ${secret}`, 'accept: */*'] } }],
            note: `sent with ${secret} and retried`,
          },
        });
        expect(leaks(raw, secret)).toBe(false);
        const request = line.request as { meta: Array<{ echoed: { raw_headers: string[] } }>; note: string };
        expect(request.meta[0].echoed.raw_headers).toEqual([`x-whatever: ${prefix}${REDACTED}`, 'accept: */*']);
        expect(request.note).toBe(`sent with ${prefix}${REDACTED} and retried`);
      });

      it('is masked in a top-level metadata string', () => {
        const { line, raw } = serialize('failed', { detail: `upstream said: ${secret}` });
        expect(leaks(raw, secret)).toBe(false);
        expect(line.detail).toBe(`upstream said: ${prefix}${REDACTED}`);
      });

      it('is masked in the message text', () => {
        const { line, raw } = serialize(`Rejected header value ${secret} for server`);
        expect(leaks(raw, secret)).toBe(false);
        expect(line.message).toBe(`Rejected header value ${prefix}${REDACTED} for server`);
      });

      it('is masked in a message that is an object (logger.info(someObject))', () => {
        const { raw, line } = serialize({ headers: { 'X-Client-Key': secret }, ok: true });
        expect(leaks(raw, secret)).toBe(false);
        expect(line.message).toEqual({ headers: { 'X-Client-Key': `${prefix}${REDACTED}` }, ok: true });
      });

      it('is masked in a stringified JSON line carried as text', () => {
        const text = JSON.stringify({ headers: { 'x-whatever': secret }, nested: { body: `Bearer ${secret}` } });
        const { line, raw } = serialize(`outbound ${text}`, { payloadText: text });
        expect(leaks(raw, secret)).toBe(false);
        // The text is still the same JSON, with the credential replaced.
        const reparsed = JSON.parse(line.payloadText as string);
        expect(reparsed.headers['x-whatever']).toBe(`${prefix}${REDACTED}`);
        expect(reparsed.nested.body).toBe(`Bearer ${prefix}${REDACTED}`);
      });

      it('is masked in an Error nested in the metadata: message, stack, and a non-sensitive property', () => {
        const error = Object.assign(new Error(`handshake failed for ${secret}`), { detail: `header ${secret}` });
        const { line, raw } = serialize('call failed', { error });
        expect(leaks(raw, secret)).toBe(false);
        const logged = line.error as Record<string, string>;
        expect(logged.message).toBe(`handshake failed for ${prefix}${REDACTED}`);
        expect(logged.stack).toContain(`handshake failed for ${prefix}${REDACTED}`);
        expect(logged.detail).toBe(`header ${prefix}${REDACTED}`);
        // The Error the caller owns is untouched.
        expect(error.message).toContain(secret);
        expect(error.detail).toContain(secret);
      });

      it('is masked when the logged entry IS an Error (logger.error(err)): message and stack, caller\'s Error untouched', () => {
        const error = Object.assign(new Error(`bad credential ${secret}`), { level: 'error' });
        const stackBefore = error.stack;
        const { line, raw } = runPipeline(error as unknown as Record<string, unknown>);
        expect(leaks(raw, secret)).toBe(false);
        expect(line.message).toBe(`bad credential ${prefix}${REDACTED}`);
        expect(String(line.stack)).toContain(`bad credential ${prefix}${REDACTED}`);
        expect(error.message).toBe(`bad credential ${secret}`);
        expect(error.stack).toBe(stackBefore);
        // Control: the unredacted pipeline leaks the same Error.
        expect(leaks(runPipeline(error as unknown as Record<string, unknown>, false).raw, secret)).toBe(true);
      });

      it('is masked when an Error is the message of the entry', () => {
        const error = new Error(`inner ${secret}`);
        const { line, raw } = runPipeline({ level: 'error', message: error });
        expect(leaks(raw, secret)).toBe(false);
        expect(line.message).toBe(`inner ${prefix}${REDACTED}`);
        expect(error.message).toBe(`inner ${secret}`);
      });

      it('is masked in the summary of a failed HTTP call (message, stack, url, response body)', () => {
        const error = Object.assign(new Error(`Request failed ${secret}`), {
          isAxiosError: true,
          code: 'ERR_BAD_REQUEST',
          config: { method: 'post', url: `https://idp.example.test/token/${secret}`, headers: { 'x-whatever': secret } },
          response: { status: 401, data: `rejected ${secret}` },
        });
        const { line, raw } = serialize('http failure', { error });
        expect(leaks(raw, secret)).toBe(false);
        const logged = line.error as Record<string, unknown>;
        expect(logged.status).toBe(401);
        expect(logged.url).toBe(`https://idp.example.test/token/${prefix}${REDACTED}`);
        expect(logged.responseBody).toBe(`rejected ${prefix}${REDACTED}`);
      });

      it('is masked in an HTTP response body BEFORE the body is cut, so no fragment survives the cut', () => {
        // The cut is at 2000 characters; the credential starts 16 characters before it, so a cut-first order would
        // keep its prefix and 10 characters of the secret (fewer than the 16 a pattern needs to see).
        const body = `${'a'.repeat(1984)}${secret} ${'b'.repeat(100)}`;
        const error = Object.assign(new Error('failed'), { isAxiosError: true, response: { status: 500, data: body } });
        const { line, raw } = serialize('http failure', { error });
        expect(leaks(raw, secret)).toBe(false);
        expect(String((line.error as Record<string, unknown>).responseBody)).toContain('… [truncated]');
      });

      it('is masked when it is an object KEY', () => {
        const { raw, line } = serialize('by token', { usage: { [secret]: { calls: 3 } } });
        expect(leaks(raw, secret)).toBe(false);
        expect(line.usage).toEqual({ [`${prefix}${REDACTED}`]: { calls: 3 } });
      });

      it('masks EVERY occurrence in one string, not only the first, and both kinds together', () => {
        const kindOther = KINDS.find((k) => k.kind !== kind)!;
        const text = `a ${secret}, b ${secret} "c ${kindOther.secret}" d ${kindOther.other} e ${secret}`;
        const { raw, line } = serialize('many', { text });
        expect(leaks(raw, secret)).toBe(false);
        expect(leaks(raw, kindOther.secret)).toBe(false);
        expect(leaks(raw, kindOther.other)).toBe(false);
        expect(line.text).toBe(
          `a ${prefix}${REDACTED}, b ${prefix}${REDACTED} "c ${kindOther.prefix}${REDACTED}" d ${kindOther.prefix}${REDACTED} e ${prefix}${REDACTED}`,
        );
      });

      it('masks an over-long run whole (nothing of its tail stays) and stops at the first character outside the alphabet', () => {
        const long = `${secret}${'Q'.repeat(300)}`;
        const { line } = serialize('long', { value: `[${long}]`, punct: `(${secret}).`, eq: `k=${secret}&x=1`, quoted: `"${secret}"` });
        expect(line.value).toBe(`[${prefix}${REDACTED}]`);
        expect(line.punct).toBe(`(${prefix}${REDACTED}).`);
        expect(line.eq).toBe(`k=${prefix}${REDACTED}&x=1`);
        expect(line.quoted).toBe(`"${prefix}${REDACTED}"`);
      });

      it('is masked at the deepest level the logger still walks, and nothing deeper than that leaks', () => {
        let nested: Record<string, unknown> = { leaf: secret };
        for (let i = 0; i < 12; i += 1) nested = { level: i, child: nested };
        const { raw } = serialize('deep', { nested });
        expect(leaks(raw, secret)).toBe(false);

        // Strings at depth 6 are still reached (depth 7 and below are cut to a type tag).
        let walked: Record<string, unknown> = { leaf: secret };
        for (let i = 0; i < 5; i += 1) walked = { child: walked };
        const { raw: rawWalked } = serialize('walked', { walked });
        expect(leaks(rawWalked, secret)).toBe(false);
        expect(rawWalked).toContain(`${prefix}${REDACTED}`);
      });

      it('is masked in a cyclic structure, which stays safe to log', () => {
        const root: Record<string, unknown> = { headers: { 'x-whatever': secret } };
        root.self = root;
        const { raw, line } = serialize('cyclic', { root });
        expect(leaks(raw, secret)).toBe(false);
        expect((line.root as Record<string, unknown>).self).toBe('[Circular]');
      });
    });
  }

  it('still hides a value under a sensitive KEY name whole (the key rule is unchanged)', () => {
    const { line } = serialize('auth', { headers: { authorization: `Bearer ${API_TOKEN}`, token: API_TOKEN, 'x-api-key': MCP_SECRET } });
    expect(line.headers).toEqual({ authorization: REDACTED, token: REDACTED, 'x-api-key': REDACTED });

    // The same at the top level of the entry: whole-value masking, not the prefix hint, and for a value of no shape.
    const top = serialize('auth', { token: API_TOKEN, password: 'plain-value-with-no-shape', apiKey: MCP_SECRET });
    expect(top.line.token).toBe(REDACTED);
    expect(top.line.password).toBe(REDACTED);
    expect(top.line.apiKey).toBe(REDACTED);
  });

  it('leaves what is not a credential exactly as it was', () => {
    const when = new Date('2026-07-20T00:00:00.000Z');
    const meta = {
      count: 3,
      ok: true,
      none: null,
      when,
      list: [1, 'two', { three: 3 }],
      headers: { 'content-type': 'application/json', 'x-request-id': 'req-12345' },
      text: 'plain text with no prefix at all',
    };
    const { line } = serialize('plain', meta);
    expect(line).toEqual({ level: 'info', message: 'plain', ...meta, when: when.toISOString() });
  });

  it('does not mask text that merely contains a prefix with fewer than 16 characters after it', () => {
    const lookalikes = [
      'cpeer_',
      'cpmcp_',
      'the cpeer_ prefix and the cpmcp_ prefix are documented',
      `cpeer_${'a'.repeat(15)}`,
      `cpmcp_${'a'.repeat(15)}`,
      `cpeer_${'a'.repeat(15)} ${'a'.repeat(30)}`,
      `cpeer_${'a'.repeat(7)} ${'a'.repeat(8)}`,
      `cpmcp_${'a'.repeat(15)}!${'a'.repeat(20)}`,
      `cpeer-${'a'.repeat(30)}`,
      `cpeer ${'a'.repeat(30)}`,
      'cpeer_short and cpmcp_tiny',
    ];
    for (const text of lookalikes) {
      const { line } = serialize(text, { text, headers: { 'x-anything': text } });
      expect(line.message, text).toBe(text);
      expect(line.text, text).toBe(text);
      expect((line.headers as Record<string, string>)['x-anything'], text).toBe(text);
    }
  });

  it('masks from exactly 16 characters after the prefix (the boundary of both patterns)', () => {
    for (const prefix of ['cpeer_', 'cpmcp_']) {
      const sixteen = `${prefix}${'a'.repeat(16)}`;
      expect(maskCredentialShapes(sixteen)).toBe(`${prefix}${REDACTED}`);
      expect(maskCredentialShapes(`${prefix}${'a'.repeat(15)}`)).toBe(`${prefix}${'a'.repeat(15)}`);
    }
  });

  it('is idempotent: a masked text is not changed by a second pass', () => {
    const once = maskCredentialShapes(`x ${API_TOKEN} y ${MCP_SECRET} z`);
    expect(maskCredentialShapes(once)).toBe(once);
    expect(once).toBe(`x cpeer_${REDACTED} y cpmcp_${REDACTED} z`);
  });

  it('does not write to the objects the caller passed in', () => {
    const headers = { 'x-anything': API_TOKEN, 'X-Client-Key': MCP_SECRET };
    const meta = { headers, list: [API_TOKEN], text: `t ${MCP_SECRET}` };
    const before = structuredClone(meta);
    serialize(`m ${API_TOKEN}`, meta);
    expect(meta).toEqual(before);
    expect(meta.headers).toBe(headers);
    expect(headers['x-anything']).toBe(API_TOKEN);

    // The entry object itself (what logger.info(object) hands over) is not written to either.
    const entry = { level: 'info', message: `m ${API_TOKEN}`, headers: { 'x-anything': MCP_SECRET }, text: API_TOKEN };
    const entryBefore = structuredClone(entry);
    runPipeline(entry);
    expect(entry).toEqual(entryBefore);
  });

  it('goes through the logger\'s own configured pipeline too (request context, redaction, serialization)', () => {
    vi.stubEnv('LOG_LEVEL', 'info');
    vi.stubEnv('LOG_FORMAT', 'json');
    reloadConfig();
    resetLogger();
    try {
      const format = (logger as unknown as winston.Logger).format;
      const out = format.transform(
        { level: 'warn', message: `rejected ${API_TOKEN}`, scope: 'mcp', headers: { 'x-anything': MCP_SECRET, 'X-Client-Key': API_TOKEN_2 } } as winston.Logform.TransformableInfo,
        (format as unknown as { options?: object }).options ?? {},
      ) as Record<string, unknown>;
      const line = String(out[MESSAGE]);
      for (const secret of [API_TOKEN, MCP_SECRET, API_TOKEN_2]) expect(leaks(line, secret)).toBe(false);
      expect(line).toContain(`cpeer_${REDACTED}`);
      expect(line).toContain(`cpmcp_${REDACTED}`);
      expect(JSON.parse(line).headers['x-anything']).toBe(`cpmcp_${REDACTED}`);
    } finally {
      vi.unstubAllEnvs();
      reloadConfig();
      resetLogger();
    }
  });
});

describe('logger: bounded work', () => {
  it('masks every credential in a large nested object within the time budget', () => {
    const branches = 400;
    const perBranch = 60;
    const tree: Record<string, unknown> = {};
    let planted = 0;
    for (let b = 0; b < branches; b += 1) {
      const leaf: Record<string, unknown> = {};
      for (let i = 0; i < perBranch; i += 1) {
        const carries = (b * perBranch + i) % 40 === 0;
        leaf[`h-${i}`] = carries
          ? `Bearer ${(b + i) % 2 ? API_TOKEN : MCP_SECRET} ${'x'.repeat(80)}`
          : `plain value ${b}-${i} ${'y'.repeat(120)} cpeer_short`;
        if (carries) planted += 1;
      }
      tree[`branch-${b}`] = { headers: leaf };
    }
    expect(planted).toBeGreaterThan(500);
    const { value, ms } = elapsedMs(() => serialize('big', { tree }));
    expect(ms).toBeLessThan(BUDGET_MS);
    expect(leaks(value.raw, API_TOKEN)).toBe(false);
    expect(leaks(value.raw, MCP_SECRET)).toBe(false);
    expect(value.raw.split('cpeer_[REDACTED]').length - 1 + value.raw.split('cpmcp_[REDACTED]').length - 1).toBe(planted);
  });

  const LARGE = 400_000;
  const SHAPES: Record<string, string> = {
    'one huge credential run': `cpmcp_${'a'.repeat(LARGE)}`,
    'a prefix and 15 characters, repeated': `cpeer_${'a'.repeat(15)} `.repeat(Math.ceil(LARGE / 22)),
    'bare prefixes, repeated': 'cpeer_ cpmcp_ '.repeat(Math.ceil(LARGE / 14)),
    'prefixes run together': 'cpeer_'.repeat(Math.ceil(LARGE / 6)),
    'text with no prefix': 'z'.repeat(LARGE),
    'many real credentials': `${API_TOKEN} ${MCP_SECRET} `.repeat(Math.ceil(LARGE / 120)),
  };

  it.each(Object.entries(SHAPES))('maskCredentialShapes takes linear time on %s', (_name, text) => {
    const { value, ms } = elapsedMs(() => maskCredentialShapes(text));
    expect(ms).toBeLessThan(BUDGET_MS);
    expect(value.length).toBeLessThanOrEqual(text.length + 40);
  });

  it('does the same through the whole pipeline for a long string held in an object', () => {
    for (const text of Object.values(SHAPES)) {
      const { ms } = elapsedMs(() => runPipeline({ level: 'info', message: 'long', body: { text } }));
      expect(ms).toBeLessThan(BUDGET_MS);
    }
  });
});

describe('persisted-log scrub (logRedaction): a credential under ANY key', () => {
  for (const { kind, secret, prefix } of KINDS) {
    const MASKED = `${prefix}${LOG_SECRET_MASK}`;
    describe(kind, () => {
      it.each(HEADER_NAMES)('is masked in a payload under %s, without the caller listing it as a secret value', (name) => {
        const out = redactLogPayload({ requestHeaders: { accept: '*/*', [name]: secret }, ok: true });
        expect(leaks(JSON.stringify(out), secret)).toBe(false);
        expect(out).toEqual({ requestHeaders: { accept: '*/*', [name]: MASKED }, ok: true });
      });

      it('is masked in nested payloads, arrays, an echoed response and error text', () => {
        const out = redactLogPayload({
          responsePayload: { content: [{ type: 'text', text: `you sent x-whatever: ${secret}` }] },
          trace: [[{ deep: `${secret}` }]],
        }) as { responsePayload: { content: Array<{ text: string }> }; trace: Array<Array<{ deep: string }>> };
        expect(leaks(JSON.stringify(out), secret)).toBe(false);
        expect(out.responsePayload.content[0].text).toBe(`you sent x-whatever: ${MASKED}`);
        expect(out.trace[0][0].deep).toBe(MASKED);

        const text = redactLogString(`Upstream API error (401): header X-Client-Key=${secret}; retry`);
        expect(text).toBe(`Upstream API error (401): header X-Client-Key=${MASKED}; retry`);
      });

      it('is masked in a stringified JSON line carried as text', () => {
        const text = JSON.stringify({ headers: { 'x-whatever': secret } });
        const out = redactLogPayload({ raw: text }) as { raw: string };
        expect(leaks(out.raw, secret)).toBe(false);
        expect(JSON.parse(out.raw).headers['x-whatever']).toBe(MASKED);
      });

      it('is masked in a payload nested past the depth the key scrub walks (no secret list given)', () => {
        let nested: Record<string, unknown> = { leaf: `echo ${secret}`, [secret]: 1 };
        for (let i = 0; i < 14; i += 1) nested = { level: i, child: nested };
        const out = redactLogPayload({ nested });
        expect(leaks(JSON.stringify(out), secret)).toBe(false);
        // And with a secret list too: the list and the shape both apply.
        const listed = redactLogPayload({ nested, other: 'custom-typed-secret-value' }, { secretValues: ['custom-typed-secret-value'] });
        expect(leaks(JSON.stringify(listed), secret)).toBe(false);
        expect(JSON.stringify(listed)).not.toContain('custom-typed-secret-value');
      });

      it('is masked as an object key', () => {
        const out = redactLogPayload({ perToken: { [secret]: { calls: 2 } } });
        expect(out).toEqual({ perToken: { [MASKED]: { calls: 2 } } });
      });

      it('is masked before an error text is cut to its length cap, so no fragment survives the cut', () => {
        // Cut at 68: a cut-first order would keep the prefix and 12 characters of the secret.
        const text = `${'a'.repeat(50)}${secret} ${'b'.repeat(50)}`;
        const out = redactLogString(text, undefined, 68) as string;
        expect(leaks(out, secret)).toBe(false);
        expect(out.endsWith('…[truncated]')).toBe(true);
      });

      it('is masked in the truncation preview of an oversized payload', () => {
        const out = redactLogPayload({ headers: { 'x-whatever': secret }, filler: 'f'.repeat(400) }, { maxBytes: 200 }) as unknown as { preview: string };
        expect(leaks(out.preview, secret)).toBe(false);
        expect(out.preview).toContain(MASKED);
      });

      it('masks every occurrence, not only the first', () => {
        const out = redactLogString(`${secret} and ${secret} and ${secret}`);
        expect(out).toBe(`${MASKED} and ${MASKED} and ${MASKED}`);
      });
    });
  }

  it('still masks a sensitive KEY whole and a listed secret value, as before', () => {
    const typed = 'a-typed-header-secret-value';
    const out = redactLogPayload(
      { authorization: `Bearer ${API_TOKEN}`, echoed: { anything: `got ${typed} and ${MCP_SECRET}` } },
      { secretValues: [typed] },
    );
    expect(out).toEqual({ authorization: LOG_SECRET_MASK, echoed: { anything: `got ${LOG_SECRET_MASK} and cpmcp_${LOG_SECRET_MASK}` } });
  });

  it('leaves non-credential text and values exactly as they were', () => {
    const when = new Date('2026-07-20T00:00:00.000Z');
    const buf = Buffer.from('hi');
    const payload = {
      n: 1,
      ok: false,
      none: null,
      when,
      buf,
      headers: { 'x-request-id': 'req-1' },
      text: 'cpeer_ and cpmcp_ are prefixes; cpeer_short; cpmcp_tiny',
      edge: [`cpeer_${'a'.repeat(15)}`, `cpmcp_${'a'.repeat(15)}`, `cpeer_${'a'.repeat(15)} ${'a'.repeat(30)}`],
    };
    const out = redactLogPayload(payload) as typeof payload;
    expect(out.text).toBe(payload.text);
    expect(out.edge).toEqual(payload.edge);
    expect(out.when).toBeInstanceOf(Date);
    expect(Buffer.isBuffer(out.buf)).toBe(true);
    expect(out).toEqual(payload);
    expect(redactLogString('plain error text')).toBe('plain error text');
    expect(redactLogString(`cpeer_${'a'.repeat(15)}`)).toBe(`cpeer_${'a'.repeat(15)}`);
  });

  it('does not mutate the payload it was given', () => {
    const payload = { headers: { 'x-anything': API_TOKEN, 'X-Client-Key': MCP_SECRET }, list: [API_TOKEN], [MCP_SECRET]: 1 };
    const before = structuredClone(payload);
    const out = redactLogPayload(payload);
    expect(payload).toEqual(before);
    expect(out).not.toBe(payload);
    expect(payload.headers['x-anything']).toBe(API_TOKEN);
  });

  it('keeps a cyclic payload safe and masked', () => {
    const payload: Record<string, unknown> = { headers: { 'x-whatever': API_TOKEN } };
    payload.self = payload;
    const out = redactLogPayload(payload) as Record<string, unknown>;
    // The cycle is cut (the result serializes) and the credential on every lap of it is masked.
    const json = JSON.stringify(out);
    expect(json).toContain('[Circular]');
    expect(leaks(json, API_TOKEN)).toBe(false);
    expect((out.headers as Record<string, unknown>)['x-whatever']).toBe(`cpeer_${LOG_SECRET_MASK}`);
  });

  it('masks every credential in a large nested payload within the time budget', () => {
    const tree: Record<string, unknown> = {};
    let planted = 0;
    for (let b = 0; b < 300; b += 1) {
      const leaf: Record<string, unknown> = {};
      for (let i = 0; i < 50; i += 1) {
        const carries = (b * 50 + i) % 30 === 0;
        leaf[`h-${i}`] = carries ? `Bearer ${(b + i) % 2 ? API_TOKEN : MCP_SECRET}` : `plain ${b}-${i} ${'y'.repeat(100)} cpmcp_short`;
        if (carries) planted += 1;
      }
      tree[`branch-${b}`] = { headers: leaf };
    }
    expect(planted).toBeGreaterThan(400);
    const { value, ms } = elapsedMs(() => redactLogPayload(tree, { maxBytes: 50_000_000 }));
    expect(ms).toBeLessThan(BUDGET_MS);
    const json = JSON.stringify(value);
    expect(leaks(json, API_TOKEN)).toBe(false);
    expect(leaks(json, MCP_SECRET)).toBe(false);
    expect(json.split(`cpeer_${LOG_SECRET_MASK}`).length - 1 + json.split(`cpmcp_${LOG_SECRET_MASK}`).length - 1).toBe(planted);
  });

  it('takes linear time on text shaped to stress the pattern', () => {
    const shapes = [
      `cpmcp_${'a'.repeat(400_000)}`,
      `cpeer_${'a'.repeat(15)} `.repeat(18_000),
      'cpeer_ cpmcp_ '.repeat(28_000),
      'cpeer_'.repeat(66_000),
    ];
    for (const text of shapes) {
      const { ms } = elapsedMs(() => redactLogString(text, undefined, 10_000_000));
      expect(ms).toBeLessThan(BUDGET_MS);
    }
  });
});

describe('the two scrubs agree', () => {
  it('logger and persisted-log scrub mask the same spans (they differ only in the replacement text)', () => {
    const corpus = [
      `Bearer ${API_TOKEN}`,
      `x ${MCP_SECRET} y ${API_TOKEN_2} z`,
      `${API_TOKEN}${'Q'.repeat(300)}`,
      `cpeer_${'a'.repeat(15)}`,
      `cpeer_${'a'.repeat(16)}`,
      `cpmcp_${'-_'.repeat(8)}`,
      `cpmcp_${'a'.repeat(15)} ${MCP_SECRET}`,
      '"cpeer_" is the prefix',
      `(${API_TOKEN}).,;[${MCP_SECRET}]`,
      'nothing to see here',
      '',
    ];
    for (const text of corpus) {
      const persisted = (redactLogString(text) as string | undefined) ?? '';
      expect(persisted.split(LOG_SECRET_MASK).join(REDACTED), text).toBe(maskCredentialShapes(text));
    }
  });
});
