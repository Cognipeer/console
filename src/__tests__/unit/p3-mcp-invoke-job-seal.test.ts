/**
 * Unit tests — the seal on a cross-node MCP invoke job (real crypto, no mock of the seal).
 *
 * ALLOW: a job sealed by a producer opens at the worker with exactly what was sealed; an answer sealed for a call opens
 * for that call. DENY (fail closed, nothing of the job in the refusal): no seal, the plain shapes older nodes sent, an
 * unknown version, a changed id, a changed byte, another key, an expired or future-dated job, content that is not what
 * a producer writes, an answer sealed for another call.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const cfg = vi.hoisted(() => ({
  nodeEnv: 'test',
  auth: { providerEncryptionSecret: '', providerEncryptionSecretPrevious: [] as string[], jwtSecret: '' },
}));

vi.mock('@/lib/core/config', () => ({
  getConfig: () => cfg,
}));

import { encryptObjectBound } from '@/lib/utils/crypto';
import {
  MCP_INVOKE_JOB_MAX_AGE_MS,
  MCP_INVOKE_JOB_MAX_CLOCK_SKEW_MS,
  McpInvokeSealError,
  openMcpInvokeJob,
  openMcpInvokeResult,
  sealMcpInvokeJob,
  sealMcpInvokeResult,
  type McpInvokeJob,
  type McpInvokeEnvelope,
} from '@/lib/services/mcp/mcpJobSeal';

const SECRET_A = 'a'.repeat(40);
const SECRET_B = 'b'.repeat(40);
const JWT_A = 'j'.repeat(40);
const JWT_B = 'k'.repeat(40);

const JOB: McpInvokeJob = {
  tenantId: 'tenant-1',
  serverId: 'server-1',
  serverKey: 'crm-server',
  toolName: 'getUser',
  args: { id: '7', note: 'PRIVATE-ARGUMENT-VALUE' },
  runtimeHeaders: { authorization: 'Bearer PRIVATE-END-USER-TOKEN' },
  identity: { userId: 'person-1', source: 'api', agentKey: 'agent-1' },
  clientIp: '203.0.113.9',
};

const NOW = 1_800_000_000_000;

function seal(job: McpInvokeJob = JOB, now = NOW) {
  return sealMcpInvokeJob(job, now);
}

/** What the queue does to a job on the way: JSON. */
const overTheWire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function refusalOf(data: unknown, now = NOW) {
  const opened = openMcpInvokeJob(data, now);
  expect(opened.ok).toBe(false);
  return opened.ok ? null : opened.reason;
}

beforeEach(() => {
  cfg.nodeEnv = 'test';
  cfg.auth.providerEncryptionSecret = SECRET_A;
  cfg.auth.providerEncryptionSecretPrevious = [];
  cfg.auth.jwtSecret = JWT_A;
});

describe('a sealed job: allow', () => {
  it('opens at the worker with exactly what the producer sealed', () => {
    const { envelope, ref } = seal();
    const opened = openMcpInvokeJob(overTheWire(envelope), NOW + 1_000);
    expect(opened).toEqual({ ok: true, job: JOB, ref });
  });

  it('opens a job of a caller with no person and no headers (a public or connector call)', () => {
    const bare: McpInvokeJob = { tenantId: 't', serverId: 's', serverKey: 'k', toolName: 'x', args: {} };
    const opened = openMcpInvokeJob(overTheWire(seal(bare).envelope), NOW);
    expect(opened).toMatchObject({ ok: true, job: bare });
    expect(opened.ok && opened.job).not.toHaveProperty('identity');
    expect(opened.ok && opened.job).not.toHaveProperty('runtimeHeaders');
  });

  it('leaves only the ids in the clear: no argument, header, person, address or server key in what is queued', () => {
    const text = JSON.stringify(seal().envelope);
    for (const hidden of ['PRIVATE-ARGUMENT-VALUE', 'PRIVATE-END-USER-TOKEN', 'person-1', 'agent-1', '203.0.113.9', 'crm-server', 'authorization']) {
      expect(text, hidden).not.toContain(hidden);
    }
    expect(Object.keys(seal().envelope).sort()).toEqual(['nonce', 'sealed', 'serverId', 'tenantId', 'tool', 'v']);
  });

  it('names the tool `tool`, so a node that does not know the seal finds no `toolName`, `args` or `identity` in it', () => {
    const { envelope } = seal();
    expect(envelope.tool).toBe('getUser');
    for (const old of ['toolName', 'args', 'identity', 'runtimeHeaders', 'serverKey', 'server']) expect(envelope, old).not.toHaveProperty(old);
  });

  it('gives every job its own nonce and its own ciphertext', () => {
    const a = seal().envelope;
    const b = seal().envelope;
    expect(a.nonce).not.toBe(b.nonce);
    expect(a.sealed).not.toBe(b.sealed);
  });

  it('opens at the edge of the age limit and for a producer clock a little ahead', () => {
    const { envelope } = seal();
    expect(openMcpInvokeJob(overTheWire(envelope), NOW + MCP_INVOKE_JOB_MAX_AGE_MS).ok).toBe(true);
    expect(openMcpInvokeJob(overTheWire(envelope), NOW - MCP_INVOKE_JOB_MAX_CLOCK_SKEW_MS).ok).toBe(true);
  });

  it('seals a tool name of any length and any characters', () => {
    const odd = { ...JOB, toolName: `${'x'.repeat(2_000)}:|"\n` };
    const { envelope } = seal(odd);
    expect(openMcpInvokeJob(overTheWire(envelope), NOW)).toMatchObject({ ok: true, job: { toolName: odd.toolName } });
  });
});

describe('a job that is not sealed: refused', () => {
  it.each([
    ['not an object', 'text'],
    ['null', null],
    ['an array', []],
    ['empty', {}],
    ['the ids only (the shape before the full record was dropped)', {
      tenantId: JOB.tenantId, serverId: JOB.serverId, serverKey: JOB.serverKey, toolName: JOB.toolName, args: JOB.args,
    }],
    ['ids only, with a person and headers of the attacker\'s choosing', {
      tenantId: JOB.tenantId, serverId: JOB.serverId, serverKey: JOB.serverKey, toolName: JOB.toolName, args: JOB.args,
      runtimeHeaders: JOB.runtimeHeaders, identity: { userId: 'someone-else' }, clientIp: '198.51.100.1',
    }],
    ['the whole server record (the oldest shape)', { server: { _id: 's', tenantId: 't', key: 'k' }, toolName: 'x', args: {} }],
    ['a version without a seal', { v: 2, tenantId: 't', serverId: 's', tool: 'x', nonce: 'a'.repeat(32) }],
    ['a seal that is not text', { v: 2, tenantId: 't', serverId: 's', tool: 'x', nonce: 'a'.repeat(32), sealed: { a: 1 } }],
    ['a seal that is empty', { v: 2, tenantId: 't', serverId: 's', tool: 'x', nonce: 'a'.repeat(32), sealed: '' }],
  ])('%s', (_label, data) => {
    expect(refusalOf(data)).toBe('unsealed');
  });

  it('a version this node does not know', () => {
    const { envelope } = seal();
    expect(refusalOf({ ...envelope, v: 1 })).toBe('unsupported_version');
    expect(refusalOf({ ...envelope, v: 3 })).toBe('unsupported_version');
    expect(refusalOf({ ...envelope, v: '2' })).toBe('unsupported_version');
  });

  it('an envelope whose ids or nonce are missing or are not what a producer writes', () => {
    const { envelope } = seal();
    for (const broken of [
      { ...envelope, tenantId: '' },
      { ...envelope, tenantId: 7 },
      { ...envelope, serverId: undefined },
      { ...envelope, tool: undefined },
      { ...envelope, nonce: undefined },
      { ...envelope, nonce: 'short' },
      { ...envelope, nonce: 'G'.repeat(32) },
    ]) {
      expect(refusalOf(overTheWire(broken))).toBe('malformed');
    }
  });
});

describe('a sealed job that was changed on the way: refused, and nothing opens', () => {
  const field = (name: 'tenantId' | 'serverId' | 'tool' | 'nonce', value: string) =>
    (envelope: McpInvokeEnvelope) => ({ ...envelope, [name]: value });

  it.each([
    ['another tenant', field('tenantId', 'tenant-2')],
    ['another server', field('serverId', 'server-2')],
    ['another tool', field('tool', 'deleteUser')],
    ['another nonce', field('nonce', 'f'.repeat(32))],
  ])('%s in the clear part', (_label, change) => {
    expect(refusalOf(overTheWire(change(seal().envelope)))).toBe('invalid_seal');
  });

  it('a changed byte of the sealed part (the person, the headers or the arguments inside it)', () => {
    const { envelope } = seal();
    const raw = Buffer.from(envelope.sealed.slice('b1.'.length), 'base64');
    // Flip one bit in the ciphertext (past the IV and the tag), and one in the tag.
    for (const offset of [raw.length - 1, 12 + 3, 5]) {
      const copy = Buffer.from(raw);
      copy[offset] ^= 0x01;
      expect(refusalOf({ ...envelope, sealed: `b1.${copy.toString('base64')}` }), `byte ${offset}`).toBe('invalid_seal');
    }
  });

  it('a sealed part taken from another job (its person and headers on this job\'s ids)', () => {
    const mine = seal({ ...JOB, identity: { userId: 'person-1' } }).envelope;
    const theirs = seal({ ...JOB, identity: { userId: 'admin-1' } }).envelope;
    expect(refusalOf({ ...mine, sealed: theirs.sealed })).toBe('invalid_seal');
    // Another server's job, moved onto this server's ids with its own nonce: the ids it was bound to are not these.
    const elsewhere = seal({ ...JOB, serverId: 'server-2', identity: { userId: 'admin-1' } }).envelope;
    expect(refusalOf({ ...mine, nonce: elsewhere.nonce, sealed: elsewhere.sealed })).toBe('invalid_seal');
  });

  it('a sealed part that was cut short, or is not a seal at all', () => {
    const { envelope } = seal();
    expect(refusalOf({ ...envelope, sealed: envelope.sealed.slice(0, 20) })).toBe('invalid_seal');
    expect(refusalOf({ ...envelope, sealed: 'not-a-seal' })).toBe('invalid_seal');
    expect(refusalOf({ ...envelope, sealed: 'b1.' })).toBe('invalid_seal');
  });

  it('a job sealed for a different kind of use (an answer, an ordinary stored secret) is not a job', () => {
    const { envelope, ref } = seal();
    const asAnswer = sealMcpInvokeResult({ issuedAt: NOW, serverKey: 'k', args: {} }, ref);
    expect(refusalOf({ ...envelope, sealed: asAnswer.sealedResult })).toBe('invalid_seal');
    const stored = encryptObjectBound({ serverKey: 'k', args: {}, issuedAt: NOW }, 'tenant-1:record:field');
    expect(refusalOf({ ...envelope, sealed: stored })).toBe('invalid_seal');
  });
});

describe('another key: refused', () => {
  it('a job sealed under another encryption secret does not open', () => {
    const { envelope } = seal();
    cfg.auth.providerEncryptionSecret = SECRET_B;
    cfg.auth.jwtSecret = JWT_B;
    expect(refusalOf(overTheWire(envelope))).toBe('invalid_seal');
  });

  it('a producer that does not know the secret cannot make a job that opens (a forged seal with the right ids)', () => {
    const forged = (secret: string) => {
      cfg.auth.providerEncryptionSecret = secret;
      cfg.auth.jwtSecret = secret;
      return seal({ ...JOB, identity: { userId: 'admin-1' } }, NOW).envelope;
    };
    const attacker = forged(SECRET_B);
    cfg.auth.providerEncryptionSecret = SECRET_A;
    cfg.auth.jwtSecret = JWT_A;
    expect(refusalOf(overTheWire(attacker))).toBe('invalid_seal');
  });
});

describe('time: a captured job stops working', () => {
  it('is refused after the age limit, by a millisecond', () => {
    const { envelope } = seal();
    expect(refusalOf(overTheWire(envelope), NOW + MCP_INVOKE_JOB_MAX_AGE_MS + 1)).toBe('expired');
    expect(refusalOf(overTheWire(envelope), NOW + 24 * 3_600_000)).toBe('expired');
  });

  it('is refused when it is dated further ahead than clock skew explains', () => {
    const { envelope } = seal();
    expect(refusalOf(overTheWire(envelope), NOW - MCP_INVOKE_JOB_MAX_CLOCK_SKEW_MS - 1)).toBe('not_yet_valid');
  });

  it('cannot be given a later date: the time is inside the seal', () => {
    const { envelope } = seal(JOB, NOW - 2 * MCP_INVOKE_JOB_MAX_AGE_MS);
    expect(refusalOf(overTheWire({ ...envelope, issuedAt: NOW }), NOW)).toBe('expired');
  });
});

describe('content that is not what a producer writes: refused', () => {
  // The producer function seals whatever it is given, so an odd job is sealed with the right key and the right ids.
  it.each([
    ['a non-object argument list', { args: 'text' }],
    ['an argument list that is an array', { args: [] }],
    ['a header that is not text', { runtimeHeaders: { a: 1 } }],
    ['headers that are not a record', { runtimeHeaders: 'x' }],
    ['a person that is not an object', { identity: 'person-1' }],
    ['an address that is not text', { clientIp: 5 }],
    ['a server key that is not text', { serverKey: 5 }],
  ])('%s', (_label, odd) => {
    const { envelope } = seal({ ...JOB, ...(odd as Partial<McpInvokeJob>) } as McpInvokeJob);
    expect(refusalOf(overTheWire(envelope))).toBe('invalid_payload');
  });
});

describe('the answer of a worker', () => {
  const OUTCOME = { result: { email: 'PRIVATE-RESULT-VALUE' }, latencyMs: 12, logSummary: { items: 1 } };

  it('opens for the call it was sealed for, and holds no result in the clear', () => {
    const { ref } = seal();
    const answer = overTheWire(sealMcpInvokeResult(OUTCOME, ref));
    expect(JSON.stringify(answer)).not.toContain('PRIVATE-RESULT-VALUE');
    expect(Object.keys(answer).sort()).toEqual(['sealedResult', 'v']);
    expect(openMcpInvokeResult(answer, ref)).toEqual(OUTCOME);
  });

  it('carries a composite member refusal as data, sealed like any other outcome', () => {
    const { ref } = seal();
    const refusal = { latencyMs: 0, memberAccessRefusal: { kind: 'denied', memberId: 'm-1' } };
    expect(openMcpInvokeResult(overTheWire(sealMcpInvokeResult(refusal, ref)), ref)).toEqual(refusal);
  });

  it.each([
    ['a plain outcome (nobody sealed it)', { result: 'forged', latencyMs: 1 }],
    ['nothing', undefined],
    ['null', null],
    ['text', 'forged'],
    ['a version without a seal', { v: 2 }],
    ['an unknown version', { v: 1, sealedResult: 'b1.AAAA' }],
    ['a seal that is not one', { v: 2, sealedResult: 'forged' }],
  ])('refuses %s', (_label, answer) => {
    const { ref } = seal();
    const error = (() => { try { openMcpInvokeResult(answer, ref); } catch (e) { return e; } return null; })();
    expect(error).toBeInstanceOf(McpInvokeSealError);
    expect(error).toMatchObject({ retryable: false, reason: 'result_refused', message: 'MCP invoke answer was refused' });
  });

  it('refuses the answer to another call, even one of the same server and tool', () => {
    const a = seal().ref;
    const b = seal().ref;
    const answer = overTheWire(sealMcpInvokeResult(OUTCOME, a));
    expect(() => openMcpInvokeResult(answer, b)).toThrow(McpInvokeSealError);
    expect(() => openMcpInvokeResult(answer, { ...a, serverId: 'server-2' })).toThrow(McpInvokeSealError);
    expect(() => openMcpInvokeResult(answer, { ...a, tenantId: 'tenant-2' })).toThrow(McpInvokeSealError);
    expect(() => openMcpInvokeResult(answer, { ...a, toolName: 'other' })).toThrow(McpInvokeSealError);
  });

  it('refuses a changed answer and an answer sealed under another key', () => {
    const { ref } = seal();
    const answer = overTheWire(sealMcpInvokeResult(OUTCOME, ref));
    const raw = Buffer.from(answer.sealedResult.slice('b1.'.length), 'base64');
    raw[raw.length - 1] ^= 0x01;
    expect(() => openMcpInvokeResult({ ...answer, sealedResult: `b1.${raw.toString('base64')}` }, ref)).toThrow(McpInvokeSealError);
    cfg.auth.providerEncryptionSecret = SECRET_B;
    cfg.auth.jwtSecret = JWT_B;
    expect(() => openMcpInvokeResult(answer, ref)).toThrow(McpInvokeSealError);
  });

  it('an answer cannot be taken for a job, nor a job for an answer', () => {
    const { envelope, ref } = seal();
    const answer = sealMcpInvokeResult(OUTCOME, ref);
    expect(() => openMcpInvokeResult({ v: 2, sealedResult: envelope.sealed }, ref)).toThrow(McpInvokeSealError);
    expect(refusalOf({ ...envelope, sealed: answer.sealedResult })).toBe('invalid_seal');
  });
});

describe('a refusal carries nothing of the job', () => {
  it('names a reason only, whatever was wrong', () => {
    const { envelope } = seal();
    const tampered = { ...envelope, sealed: envelope.sealed.slice(0, -4) };
    const opened = openMcpInvokeJob(tampered, NOW);
    expect(JSON.stringify(opened)).toBe('{"ok":false,"reason":"invalid_seal"}');
    expect(JSON.stringify(new McpInvokeSealError('expired'))).not.toContain('PRIVATE');
    expect(new McpInvokeSealError('expired').message).toBe('MCP invoke job was refused');
    expect(new McpInvokeSealError('expired').retryable).toBe(false);
  });
});

describe('sealing needs a secret', () => {
  it('throws instead of sending a job in the clear when no encryption secret is configured', () => {
    cfg.auth.providerEncryptionSecret = '';
    cfg.auth.jwtSecret = '';
    expect(() => seal()).toThrow(/Encryption secret is not configured/);
  });

  it('in production seals under the dedicated secret only: the JWT secret alone is not a key', () => {
    cfg.nodeEnv = 'production';
    cfg.auth.providerEncryptionSecret = '';
    cfg.auth.jwtSecret = JWT_A;
    expect(() => seal()).toThrow(/Encryption secret is not configured/);
  });
});
