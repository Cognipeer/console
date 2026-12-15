/**
 * The PII API's call log (`pii_scan_logs`): what a call did, never what it read. A row holds the policy, the
 * operation and action, the input's length, how many findings of each category, whether one blocks, the latency and
 * who called. Never the text, a found value, the output or the vault.
 *
 * Written by the API routes that run a stored policy (client `/client/v1/pii/*`, dashboard `/pii/scan`) and by the
 * two detokenize routes. The dashboard's draft test runs (`/pii/detect|redact|mask|tokenize`, an unsaved policy on
 * sample text) are not logged. The write is fire-and-forget: a failed write never fails the call. The retention
 * engine deletes rows as telemetry (target `pii_scan_logs`).
 */
import { fireAndForget } from '@/lib/core/asyncTask';
import { runWithTenantScope } from '@/lib/database';
import type { IPiiScanLog, PiiScanOperation } from '@/lib/database';
import { resolveUsageAttribution } from '@/lib/services/usage/usageEvents';
import type { PiiFinding, PiiScanResult } from './types';

export interface PiiScanLogScope {
  tenantDbName: string;
  tenantId: string;
  projectId?: string;
  source: IPiiScanLog['source'];
}

/** Longest category id kept as a key; a custom pattern's id is free text. */
const MAX_CATEGORY_KEY = 64;

/**
 * Findings per category id. The id becomes a document key on MongoDB, where `.` and a leading `$` are not allowed:
 * those characters are replaced, and an over-long id is cut.
 */
export function countFindingsByCategory(findings: ReadonlyArray<Pick<PiiFinding, 'category'>>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const finding of findings) {
    const key = (String(finding.category || 'unknown').replace(/[.$]/g, '_').slice(0, MAX_CATEGORY_KEY)) || 'unknown';
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

/** Attribution is read here, in the request: the detached write runs after the request context is gone. */
function write(scope: PiiScanLogScope, row: Omit<IPiiScanLog, '_id' | 'createdAt' | 'tenantId' | 'projectId' | 'source'>): void {
  const attribution = resolveUsageAttribution();
  const log: Omit<IPiiScanLog, '_id' | 'createdAt'> = {
    ...row,
    tenantId: scope.tenantId,
    projectId: scope.projectId ?? attribution.projectId,
    source: scope.source,
    userId: attribution.userId,
    apiTokenId: attribution.apiTokenId,
    actorType: attribution.actorType,
    requestId: attribution.requestId,
  };
  fireAndForget('pii-scan-log', () => runWithTenantScope(scope.tenantDbName, (db) => db.createPiiScanLog(log)));
}

/** Logs one policy call. `startedAt` is the `Date.now()` taken before the scan. */
export function logPiiScan(
  scope: PiiScanLogScope,
  operation: Exclude<PiiScanOperation, 'detokenize'>,
  result: PiiScanResult & { policyId: string; policyKey: string; policyName: string },
  startedAt: number,
): void {
  write(scope, {
    policyId: result.policyId,
    policyKey: result.policyKey,
    policyName: result.policyName,
    operation,
    action: result.action,
    inputLength: result.inputLength,
    findingCount: result.findings.length,
    categories: countFindingsByCategory(result.findings),
    hasBlocking: result.hasBlocking,
    languages: result.languages,
    latencyMs: Date.now() - startedAt,
  });
}

/** A policy's logged calls, newest first. */
export async function listPiiScanLogs(
  tenantDbName: string,
  policyId: string,
  options?: { limit?: number; skip?: number; from?: Date; to?: Date },
): Promise<Array<Omit<IPiiScanLog, '_id'> & { id: string }>> {
  const rows = await runWithTenantScope(tenantDbName, (db) => db.listPiiScanLogs(policyId, options));
  return rows.map(({ _id, ...row }) => ({ ...row, id: String(_id) }));
}

/** Logs one detokenize call: the length of the text and the number of vault entries it was given. */
export function logPiiDetokenize(
  scope: PiiScanLogScope,
  input: { inputLength: number; vaultSize: number },
  startedAt: number,
): void {
  write(scope, {
    operation: 'detokenize',
    inputLength: input.inputLength,
    findingCount: input.vaultSize,
    categories: {},
    hasBlocking: false,
    latencyMs: Date.now() - startedAt,
  });
}
