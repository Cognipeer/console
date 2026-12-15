/**
 * The seal on a cross-node MCP `invoke` job.
 *
 * A call routed to another node travels through the job queue and waits in its store. Two things sit in that job that
 * the worker acts on without asking anybody: WHO the call is for (the worker mints the upstream identity token from
 * it) and the caller's runtime headers (they can hold a bearer token). Neither may be plain data that anybody able to
 * write into the queue can set, and neither belongs readable in the queue store.
 *
 * So the producer seals everything the worker acts on, and the worker refuses what is not sealed:
 *
 *   - the ENVELOPE (`McpInvokeEnvelope`) holds only what the queue and the suspension gate need in the clear: the
 *     version, the tenant, the server, the tool name and a one-time nonce. The tool name is called `tool` there, not
 *     `toolName` as in the shapes before the seal: a node that does not know the seal and takes the envelope for its
 *     own kind of job finds no tool in it and stops at an unknown tool, before anything is run;
 *   - everything else (server key, arguments, runtime headers, the person behind the call, the caller's address and
 *     the time it was made) is one authenticated-encryption payload (`encryptObjectBound`, AES-256-GCM under the
 *     platform's at-rest encryption secret, the helper stored credentials are sealed with). Its additional
 *     authenticated data is a digest of the tenant, server, tool name and nonce: a payload copied into another
 *     envelope, or an envelope whose ids were changed, does not open;
 *   - a job opens only within `MCP_INVOKE_JOB_MAX_AGE_MS` of the moment it was made, which bounds how long a captured
 *     job can be replayed;
 *   - the worker answers with `McpInvokeResultEnvelope`, sealed with the same nonce, so the result that waits in the
 *     queue store is not readable either, and an answer that was not made by a worker for THIS call is not accepted.
 *
 * Anything else is refused (fail closed): a job without a seal (the plain shapes older nodes sent), a seal that does
 * not open (another key, a changed id, a changed byte), a job that is too old, one dated in the future, one whose
 * opened content is not what a producer writes. A refusal never carries the content of the job, in the error or in the
 * log. The authentication tag is checked by the cipher itself (constant time); this file compares no secret.
 *
 * Both ends must run this version: a node that does not know the seal sends plain jobs, which are refused.
 *
 * Community leaf: no enterprise imports.
 */

import { createHash, randomBytes } from 'node:crypto';
import type { ConsoleIdentityCaller } from '@/lib/iam/consoleIdentity';
import { decryptObjectBound, encryptObjectBound } from '@/lib/utils/crypto';

/** The format version of a sealed job and of its answer. */
export const MCP_INVOKE_JOB_VERSION = 2;

/** A job opens within this long after the producer made it (a captured job stops working after it). */
export const MCP_INVOKE_JOB_MAX_AGE_MS = 10 * 60_000;

/** How far ahead of this node's clock a producer's clock may be (nodes of one cluster are not set to the millisecond). */
export const MCP_INVOKE_JOB_MAX_CLOCK_SKEW_MS = 2 * 60_000;

/**
 * What a cross-node `invoke` job says: which server to run (the worker loads the record itself), and the call.
 * The server record, with its sealed credentials and stdio config, never travels through the queue.
 */
export interface McpInvokeJob {
  tenantId: string;
  serverId: string;
  serverKey: string;
  toolName: string;
  args: Record<string, unknown>;
  runtimeHeaders?: Record<string, string>;
  /** Who the call is for (no token): the executing node checks the account and mints the upstream token itself. */
  identity?: ConsoleIdentityCaller;
  /** The caller's address, for a rate limit counted per caller (a public call has no other identity). */
  clientIp?: string;
}

/** What identifies one call: authenticated with the sealed content (see `bindingFor`). */
export interface McpInvokeRef {
  tenantId: string;
  serverId: string;
  toolName: string;
  nonce: string;
}

/** What is put on the queue (and stored there): ids in the clear, the rest sealed. */
export interface McpInvokeEnvelope {
  v: typeof MCP_INVOKE_JOB_VERSION;
  tenantId: string;
  serverId: string;
  /** The tool name (`McpInvokeRef.toolName`), under a name the pre-seal job shape did not use. */
  tool: string;
  nonce: string;
  sealed: string;
}

/** What a worker answers (and what the queue store keeps of it): sealed. */
export interface McpInvokeResultEnvelope {
  v: typeof MCP_INVOKE_JOB_VERSION;
  sealedResult: string;
}

/** The content of the seal of a job. */
interface SealedJobContent {
  serverKey: string;
  args: Record<string, unknown>;
  runtimeHeaders?: Record<string, string>;
  identity?: ConsoleIdentityCaller;
  clientIp?: string;
  /** Epoch milliseconds, producer's clock. */
  issuedAt: number;
}

/** Why a job was not accepted. Only this code is ever logged or returned: never any content of the job. */
export type McpInvokeRefusal =
  | 'unsealed'
  | 'unsupported_version'
  | 'malformed'
  | 'invalid_seal'
  | 'invalid_payload'
  | 'expired'
  | 'not_yet_valid';

/** A job or an answer that was refused. The queue does not retry it (a retry would be refused the same way). */
export class McpInvokeSealError extends Error {
  readonly retryable = false;
  readonly reason: McpInvokeRefusal | 'result_refused';

  constructor(reason: McpInvokeRefusal | 'result_refused') {
    super(reason === 'result_refused' ? 'MCP invoke answer was refused' : 'MCP invoke job was refused');
    this.name = 'McpInvokeSealError';
    this.reason = reason;
  }
}

const NONCE_PATTERN = /^[0-9a-f]{32}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/**
 * The additional authenticated data of a job or of its answer: a fixed-length digest of the call's ids (a tool name
 * may be long, and a JSON array leaves no room for two different calls to read the same). The kind, in the text in
 * front of the digest, keeps a job from ever opening as an answer.
 */
function bindingFor(kind: 'job' | 'result', ref: McpInvokeRef): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([ref.tenantId, ref.serverId, ref.toolName, ref.nonce]))
    .digest('hex');
  return `mcp-invoke-${kind}:v${MCP_INVOKE_JOB_VERSION}:${digest}`;
}

/** Seals a job for the queue. Throws when no encryption secret is configured. */
export function sealMcpInvokeJob(job: McpInvokeJob, now: number = Date.now()): { envelope: McpInvokeEnvelope; ref: McpInvokeRef } {
  const ref: McpInvokeRef = {
    tenantId: job.tenantId,
    serverId: job.serverId,
    toolName: job.toolName,
    nonce: randomBytes(16).toString('hex'),
  };
  const content: SealedJobContent = {
    serverKey: job.serverKey,
    args: job.args,
    ...(job.runtimeHeaders ? { runtimeHeaders: job.runtimeHeaders } : {}),
    ...(job.identity ? { identity: job.identity } : {}),
    ...(job.clientIp ? { clientIp: job.clientIp } : {}),
    issuedAt: now,
  };
  return {
    envelope: {
      v: MCP_INVOKE_JOB_VERSION,
      tenantId: ref.tenantId,
      serverId: ref.serverId,
      tool: ref.toolName,
      nonce: ref.nonce,
      sealed: encryptObjectBound(content, bindingFor('job', ref)),
    },
    ref,
  };
}

function isHeaderRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((entry) => typeof entry === 'string');
}

/** Checks what opened is what a producer writes (a version that wrote more, or less, is refused, not guessed at). */
function readContent(value: unknown): SealedJobContent | null {
  if (!isRecord(value)) return null;
  if (typeof value.serverKey !== 'string') return null;
  if (!isRecord(value.args)) return null;
  if (typeof value.issuedAt !== 'number' || !Number.isFinite(value.issuedAt)) return null;
  if (value.runtimeHeaders !== undefined && !isHeaderRecord(value.runtimeHeaders)) return null;
  if (value.identity !== undefined && !isRecord(value.identity)) return null;
  if (value.clientIp !== undefined && typeof value.clientIp !== 'string') return null;
  return value as unknown as SealedJobContent;
}

export type McpInvokeOpened =
  | { ok: true; job: McpInvokeJob; ref: McpInvokeRef }
  | { ok: false; reason: McpInvokeRefusal };

/**
 * Opens a job taken off the queue. `ok: false` for everything that is not a job a node of this platform sealed a
 * moment ago for this server and tool. Never throws and never returns content of a refused job.
 */
export function openMcpInvokeJob(data: unknown, now: number = Date.now()): McpInvokeOpened {
  if (!isRecord(data)) return { ok: false, reason: 'unsealed' };
  // The plain shapes older nodes sent (the whole server record, or ids only) have no version and no seal.
  if (data.v === undefined) return { ok: false, reason: 'unsealed' };
  if (data.v !== MCP_INVOKE_JOB_VERSION) return { ok: false, reason: 'unsupported_version' };
  if (!isText(data.sealed)) return { ok: false, reason: 'unsealed' };
  const { tenantId, serverId, tool: toolName, nonce } = data;
  if (!isText(tenantId) || !isText(serverId) || !isText(toolName) || typeof nonce !== 'string' || !NONCE_PATTERN.test(nonce)) {
    return { ok: false, reason: 'malformed' };
  }
  const ref: McpInvokeRef = { tenantId, serverId, toolName, nonce };

  let opened: unknown;
  try {
    opened = decryptObjectBound<unknown>(data.sealed, bindingFor('job', ref));
  } catch {
    return { ok: false, reason: 'invalid_seal' };
  }
  const content = readContent(opened);
  if (!content) return { ok: false, reason: 'invalid_payload' };

  const age = now - content.issuedAt;
  if (age > MCP_INVOKE_JOB_MAX_AGE_MS) return { ok: false, reason: 'expired' };
  if (age < -MCP_INVOKE_JOB_MAX_CLOCK_SKEW_MS) return { ok: false, reason: 'not_yet_valid' };

  return {
    ok: true,
    ref,
    job: {
      tenantId,
      serverId,
      serverKey: content.serverKey,
      toolName,
      args: content.args,
      ...(content.runtimeHeaders ? { runtimeHeaders: content.runtimeHeaders } : {}),
      ...(content.identity ? { identity: content.identity } : {}),
      ...(content.clientIp ? { clientIp: content.clientIp } : {}),
    },
  };
}

/** Seals what a worker answers for the job `ref` names. */
export function sealMcpInvokeResult(outcome: unknown, ref: McpInvokeRef): McpInvokeResultEnvelope {
  return { v: MCP_INVOKE_JOB_VERSION, sealedResult: encryptObjectBound(outcome, bindingFor('result', ref)) };
}

/**
 * Opens an answer that came back for the call `ref` names. Throws `McpInvokeSealError` for anything that is not the
 * answer a worker sealed for THIS call (no seal, another call's answer, another key, a changed byte).
 */
export function openMcpInvokeResult<T>(answer: unknown, ref: McpInvokeRef): T {
  if (!isRecord(answer) || answer.v !== MCP_INVOKE_JOB_VERSION || !isText(answer.sealedResult)) {
    throw new McpInvokeSealError('result_refused');
  }
  let opened: unknown;
  try {
    opened = decryptObjectBound<unknown>(answer.sealedResult, bindingFor('result', ref));
  } catch {
    throw new McpInvokeSealError('result_refused');
  }
  if (!isRecord(opened)) throw new McpInvokeSealError('result_refused');
  return opened as T;
}
