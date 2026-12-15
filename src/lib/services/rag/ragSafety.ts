/**
 * PII and guardrail screening for a Knowledge Engine module, at the three places
 * text crosses a RAG boundary:
 *
 *   1. ingest     — a document's text, before it is chunked and embedded: what
 *                   lands in the vector store and in the chunk rows.
 *   2. query      — the caller's question, before it is embedded and logged
 *                   (`rag_query_logs.query` keeps it verbatim otherwise).
 *   3. retrieval  — every passage a query returns, before it reaches the caller,
 *                   an agent, an MCP client or the answer model. The place for
 *                   indirect prompt injection planted in a document, and for PII
 *                   in documents indexed before ingest screening was turned on.
 *
 * The model calls of `answerWithRag` need nothing here: they go through the
 * gateway, which already applies the answer model's `piiProtection` (reversible
 * round trip) and its input / output guardrails.
 *
 * Each stage is opt-in (`IRagModule.safety`) and names policies that exist in the
 * project: a PII policy and/or a guardrail. A module without `safety` behaves
 * exactly as before. A named policy that no longer exists fails the call
 * (protection was asked for); a disabled policy, or the tenant's PII /
 * guardrails service switched off, passes text through, as the gateway does.
 */

import { createLogger } from '@/lib/core/logger';
import { criticalFireAndForget } from '@/lib/core/asyncTask';
import {
  runWithTenantScope,
  type IRagModule,
  type IRagRetrievalSafetyStage,
  type IRagSafetyConfig,
  type IRagSafetyStage,
  type RagSafetyPiiAction,
} from '@/lib/database';
import type { RagQueryMatch } from './types';

const logger = createLogger('rag-safety');

export type { IRagRetrievalSafetyStage, IRagSafetyConfig, IRagSafetyStage, RagSafetyPiiAction };

/** The stages, in pipeline order. */
export const RAG_SAFETY_STAGES = ['ingest', 'query', 'retrieval'] as const;
export type RagSafetyStageName = (typeof RAG_SAFETY_STAGES)[number];

const PII_ACTIONS: readonly RagSafetyPiiAction[] = ['redact', 'mask', 'block'];
const ON_VIOLATION: readonly NonNullable<IRagRetrievalSafetyStage['onViolation']>[] = ['drop', 'fail'];

/* ── Configuration ───────────────────────────────────────────────────── */

function stageIsOn(stage: IRagSafetyStage | undefined): stage is IRagSafetyStage {
  return Boolean(stage && (stage.piiPolicyKey || stage.guardrailKey));
}

/** The module's screening configuration; a stage that names no policy is left out (off). */
export function readRagSafetyConfig(module: Pick<IRagModule, 'safety'>): IRagSafetyConfig {
  const safety = module.safety;
  if (!safety || typeof safety !== 'object') return {};
  const out: IRagSafetyConfig = {};
  for (const name of RAG_SAFETY_STAGES) {
    const stage = safety[name];
    if (stageIsOn(stage)) out[name] = stage;
  }
  return out;
}

/** Whether a change of `safety` changes what is indexed: the stored vectors then no longer match it. */
export function ingestSafetyChanged(
  current: IRagSafetyConfig | undefined,
  next: IRagSafetyConfig | undefined,
): boolean {
  const a = readRagSafetyConfig({ safety: current }).ingest;
  const b = readRagSafetyConfig({ safety: next }).ingest;
  return (a?.piiPolicyKey ?? '') !== (b?.piiPolicyKey ?? '')
    || (a?.piiAction ?? 'redact') !== (b?.piiAction ?? 'redact')
    || (a?.guardrailKey ?? '') !== (b?.guardrailKey ?? '');
}

/** Whether two settings screen the same way (stages that name nothing, and default actions, compare as absent). */
export function sameRagSafety(a: IRagSafetyConfig | null | undefined, b: IRagSafetyConfig | null | undefined): boolean {
  const canon = (value: IRagSafetyConfig | null | undefined) => {
    const config = readRagSafetyConfig({ safety: value ?? undefined });
    return JSON.stringify(RAG_SAFETY_STAGES.map((name) => {
      const stage = config[name] as IRagRetrievalSafetyStage | undefined;
      return stage
        ? [stage.piiPolicyKey ?? '', stage.piiPolicyKey ? stage.piiAction ?? 'redact' : '', stage.guardrailKey ?? '',
          name === 'retrieval' ? stage.onViolation ?? 'drop' : '']
        : null;
    }));
  };
  return canon(a) === canon(b);
}

/* ── API input ───────────────────────────────────────────────────────── */

function asPlainRecord(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${field} must be an object`);
  return value as Record<string, unknown>;
}

function asKey(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new Error(`${field} must be a string`);
  return value.trim() || undefined;
}

function asOneOf<T extends string>(value: unknown, field: string, allowed: readonly T[]): T | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new Error(`${field} must be one of: ${allowed.join(', ')}`);
  }
  return value as T;
}

function readStageInput(value: unknown, field: string, name: RagSafetyStageName): IRagRetrievalSafetyStage | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = asPlainRecord(value, field);
  const known = name === 'retrieval'
    ? ['piiPolicyKey', 'piiAction', 'guardrailKey', 'onViolation']
    : ['piiPolicyKey', 'piiAction', 'guardrailKey'];
  for (const key of Object.keys(raw)) {
    if (!known.includes(key)) throw new Error(`${field}.${key} is not a known setting`);
  }
  const stage: IRagRetrievalSafetyStage = {};
  const piiPolicyKey = asKey(raw.piiPolicyKey, `${field}.piiPolicyKey`);
  const guardrailKey = asKey(raw.guardrailKey, `${field}.guardrailKey`);
  const piiAction = asOneOf(raw.piiAction, `${field}.piiAction`, PII_ACTIONS);
  const onViolation = name === 'retrieval' ? asOneOf(raw.onViolation, `${field}.onViolation`, ON_VIOLATION) : undefined;
  if (piiPolicyKey) stage.piiPolicyKey = piiPolicyKey;
  if (piiPolicyKey && piiAction) stage.piiAction = piiAction;
  if (guardrailKey) stage.guardrailKey = guardrailKey;
  if (onViolation && (piiPolicyKey || guardrailKey)) stage.onViolation = onViolation;
  return stageIsOn(stage) ? stage : undefined;
}

/**
 * A request body's `safety`, validated. Unknown settings are refused rather than
 * dropped: a misspelt key would otherwise read as "screening on" while nothing
 * runs. A value that turns every stage off comes back as `null` (cleared).
 */
export function readRagSafetyInput(value: unknown, field = 'safety'): IRagSafetyConfig | null {
  if (value === null) return null;
  const raw = asPlainRecord(value, field);
  for (const key of Object.keys(raw)) {
    if (!(RAG_SAFETY_STAGES as readonly string[]).includes(key)) throw new Error(`${field}.${key} is not a known stage`);
  }
  const out: IRagSafetyConfig = {};
  for (const name of RAG_SAFETY_STAGES) {
    const stage = readStageInput(raw[name], `${field}.${name}`, name);
    if (stage) out[name] = stage;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Why `safety` cannot be saved in this project, or undefined when it can: every
 * PII policy and guardrail it names must be found the way the screening will
 * look it up, and a guardrail must run on the input hook (`input.pre`), where
 * every stage evaluates it — one that does not would be attached and run
 * nothing.
 */
export async function ragSafetyProblem(
  scope: { tenantDbName: string; projectId?: string },
  safety: IRagSafetyConfig | null | undefined,
): Promise<string | undefined> {
  if (!safety) return undefined;
  const config = readRagSafetyConfig({ safety });
  const { readHooks } = await import('@/lib/services/guardrail/hooks/contract');
  return runWithTenantScope(scope.tenantDbName, async (db) => {
    for (const name of RAG_SAFETY_STAGES) {
      const stage = config[name];
      if (!stage) continue;
      if (stage.piiPolicyKey) {
        // As scanWithPolicy looks it up.
        const policy = await db.findPiiPolicyByKey(stage.piiPolicyKey, scope.projectId);
        if (!policy) return `safety.${name}.piiPolicyKey: PII policy "${stage.piiPolicyKey}" not found in this project`;
      }
      if (stage.guardrailKey) {
        // As resolveGuardrail looks it up: the project's, then the workspace-wide one.
        const guardrail = await db.findGuardrailByKey(stage.guardrailKey, scope.projectId)
          ?? (scope.projectId !== undefined ? await db.findGuardrailByKey(stage.guardrailKey, null) : null);
        if (!guardrail) return `safety.${name}.guardrailKey: guardrail "${stage.guardrailKey}" not found in this project`;
        if (!readHooks(guardrail).bindings?.['input.pre']?.enabled) {
          return `safety.${name}.guardrailKey: guardrail "${stage.guardrailKey}" does not run on the input hook (input.pre), `
            + 'which is where knowledge base screening evaluates it';
        }
      }
    }
    return undefined;
  });
}

/* ── Errors ──────────────────────────────────────────────────────────── */

/** A stage refused the text. Routes answer it with a 422; the message never echoes the text or a finding's value. */
export class RagSafetyBlockedError extends Error {
  readonly statusCode = 422;
  constructor(
    readonly stage: RagSafetyStageName,
    readonly reason: 'pii' | 'guardrail',
    readonly policyKey: string,
    /**
     * The refused text with every value a policy found masked (`[REDACTED:<category>]`), for the audit trail only.
     * Never in `message`, never sent to the caller. Absent when the scan was incomplete: its findings do not cover it.
     */
    readonly maskedText?: string,
    /**
     * Set when the text was refused because the PII policy could NOT scan all of it (a custom pattern skipped over the
     * scan limit or out of budget, a detection layer that did not run): why, in the detector's words, which name no
     * value of the text. Screening that was asked for and did not run fails closed.
     */
    readonly incomplete?: string,
  ) {
    super(incomplete
      ? `The ${stage} text could not be fully screened by PII policy "${policyKey}" (${incomplete}), so it was refused rather than passed on unscreened.`
      : `The ${stage} text was refused by ${reason === 'pii' ? 'PII policy' : 'guardrail'} "${policyKey}".`);
    this.name = 'RagSafetyBlockedError';
  }
}

/** `text` with every occurrence of each found value masked, longest first (the log-masking rule of redactFindings). */
function maskFound(text: string, findings: Array<{ value?: string; category?: string }>): string {
  const values = [...new Set(findings.map((f) => f.value).filter((v): v is string => Boolean(v)))]
    .sort((a, b) => b.length - a.length);
  let out = text;
  for (const value of values) {
    const category = findings.find((f) => f.value === value)?.category ?? 'pii';
    out = out.split(value).join(`[REDACTED:${category}]`);
  }
  return out;
}

/* ── Core ────────────────────────────────────────────────────────────── */

// Loaded on first use, once: the guardrail registry imports the MCP service, whose knowledge-base tools import
// ragService, which imports this module. One shared promise, so parallel passages do not each start an import.
let piiModule: Promise<typeof import('@/lib/services/pii/piiService')> | undefined;
let detectorModule: Promise<typeof import('@/lib/services/pii/detector')> | undefined;
let guardrailModule: Promise<typeof import('@/lib/services/guardrail/guardrailService')> | undefined;
const loadPii = () => (piiModule ??= import('@/lib/services/pii/piiService'));
const loadDetector = () => (detectorModule ??= import('@/lib/services/pii/detector'));
const loadGuardrails = () => (guardrailModule ??= import('@/lib/services/guardrail/guardrailService'));

export interface RagSafetyScope {
  tenantDbName: string;
  tenantId: string;
  projectId?: string;
}

export interface ScreenedText {
  text: string;
  /** How many PII values were rewritten. */
  piiFindings: number;
  /** Guardrail findings that did not block (warn / monitor mode). */
  guardrailFindings: number;
}

/**
 * One text through one stage: PII first (so the guardrail, and its evaluation
 * log, see the redacted text), then the guardrail. Throws RagSafetyBlockedError
 * on a refusal.
 */
async function screenText(
  scope: RagSafetyScope,
  stageName: RagSafetyStageName,
  stage: IRagSafetyStage,
  text: string,
  requestId?: string,
): Promise<ScreenedText> {
  let out = text;
  let piiFindings = 0;
  let guardrailFindings = 0;

  if (stage.piiPolicyKey && out) {
    const [{ scanWithPolicy }, { withCustomPatternBudget }] = await Promise.all([loadPii(), loadDetector()]);
    // Under a custom-pattern report, as the guardrail PII family scans: a pattern the detector skipped (input over its
    // scan limit, budget spent, a pattern that never finishes) is reported here instead of reading as "nothing found".
    const policyKey = stage.piiPolicyKey;
    const { result: scan, skipped } = await withCustomPatternBudget(() => scanWithPolicy({
      tenantDbName: scope.tenantDbName,
      projectId: scope.projectId,
      policyKey,
      text: out,
      actionOverride: stage.piiAction ?? 'redact',
    }));
    const incomplete = [
      ...skipped.map((entry) => `custom pattern "${entry.categoryId}": ${entry.reason}`),
      ...(scan.degraded ?? []),
    ];
    if (incomplete.length > 0) {
      // No masked text: what the scan missed is exactly what masking by its findings would leave in.
      throw new RagSafetyBlockedError(stageName, 'pii', policyKey, undefined, incomplete[0]);
    }
    if (scan.hasBlocking || (scan.action === 'block' && scan.findings.length > 0)) {
      throw new RagSafetyBlockedError(stageName, 'pii', stage.piiPolicyKey, maskFound(out, scan.findings));
    }
    piiFindings = scan.findings.length;
    out = scan.outputText;
  }

  if (stage.guardrailKey && out) {
    const { evaluateGuardrail } = await loadGuardrails();
    const result = await evaluateGuardrail({
      tenantDbName: scope.tenantDbName,
      tenantId: scope.tenantId,
      projectId: scope.projectId,
      guardrailKey: stage.guardrailKey,
      text: out,
      // Every stage feeds a model's prompt (the embedding model, the answer
      // model, an agent): direction is input. An `output.pre`-only guardrail is
      // the wrong tool here and reports disabled.
      phase: 'input',
      source: `rag.${stageName}`,
      requestId,
    });
    if (result.blocked) {
      throw new RagSafetyBlockedError(stageName, 'guardrail', stage.guardrailKey, maskFound(out, result.findings));
    }
    guardrailFindings = result.findings.length;
    // A guardrail with a redacting policy (pii / secrets / regex in redact mode) hands back the rewritten text.
    if (typeof result.redactedText === 'string') out = result.redactedText;
  }

  return { text: out, piiFindings, guardrailFindings };
}

/* ── Stages ──────────────────────────────────────────────────────────── */

/**
 * Stage 1. The text a document is indexed from. Returns it unchanged when the
 * module screens nothing at ingest.
 *
 * Irreversible by design: what is redacted here is not in the vectors or the
 * chunk rows, so no query can bring it back. The stored source (original file,
 * extracted text) is NOT rewritten — re-indexing after a policy change works
 * from it, and the document viewer still shows it to whoever may open it.
 */
export async function screenIngestText(
  scope: RagSafetyScope,
  module: Pick<IRagModule, 'safety' | 'key'>,
  text: string,
  context: { documentId: string },
): Promise<string> {
  const stage = readRagSafetyConfig(module).ingest;
  if (!stage) return text;
  const screened = await screenText(scope, 'ingest', stage, text, context.documentId);
  if (screened.piiFindings || screened.guardrailFindings) {
    logger.info('Ingest text screened', {
      ragModuleKey: module.key,
      documentId: context.documentId,
      piiFindings: screened.piiFindings,
      guardrailFindings: screened.guardrailFindings,
    });
  }
  return screened.text;
}

/** Stage 2. The question as it is embedded and logged. */
export async function screenRagQuery(
  scope: RagSafetyScope,
  module: Pick<IRagModule, 'safety' | 'key'>,
  query: string,
): Promise<string> {
  const stage = readRagSafetyConfig(module).query;
  if (!stage) return query;
  return (await screenText(scope, 'query', stage, query)).text;
}

/**
 * A part of a document's stored text as a caller reads it whole (an agent's or an MCP client's "read the document"
 * tools): the module's ingest screening first, so what was kept out of the index is kept out here too, then its
 * retrieval screening, as for a passage a search returns. A refusal throws (the caller reports it); the text comes
 * back unchanged when the module screens nothing.
 */
export async function screenDocumentText(
  scope: RagSafetyScope,
  module: Pick<IRagModule, 'safety' | 'key'>,
  text: string,
  context: { documentId: string },
): Promise<string> {
  const config = readRagSafetyConfig(module);
  if (!text || (!config.ingest && !config.retrieval)) return text;
  let out = text;
  if (config.ingest) out = (await screenText(scope, 'ingest', config.ingest, out, context.documentId)).text;
  if (config.retrieval) out = (await screenText(scope, 'retrieval', config.retrieval, out, context.documentId)).text;
  return out;
}

export interface ScreenedMatches {
  matches: RagQueryMatch[];
  /** Passages removed by `onViolation: 'drop'`. Counts only: never which or why. */
  dropped: number;
}

/**
 * Stage 3. Every returned passage, in parallel (topK is small). A passage that
 * is refused is dropped, or fails the query with `onViolation: 'fail'`.
 */
export async function screenRetrievedMatches(
  scope: RagSafetyScope,
  module: Pick<IRagModule, 'safety' | 'key'>,
  matches: RagQueryMatch[],
): Promise<ScreenedMatches> {
  const stage = readRagSafetyConfig(module).retrieval;
  if (!stage || matches.length === 0) return { matches, dropped: 0 };

  const screened = await Promise.all(matches.map(async (match): Promise<RagQueryMatch | null> => {
    if (!match.content) return match;
    try {
      const { text } = await screenText(scope, 'retrieval', stage, match.content, match.id);
      return text === match.content ? match : { ...match, content: text };
    } catch (error) {
      if (error instanceof RagSafetyBlockedError && stage.onViolation !== 'fail') return null;
      throw error;
    }
  }));

  const kept = screened.filter((m): m is RagQueryMatch => m !== null);
  const dropped = matches.length - kept.length;
  if (dropped > 0) logger.info('Retrieved passages dropped by safety screening', { ragModuleKey: module.key, dropped });
  return { matches: kept, dropped };
}

/* ── Audit ───────────────────────────────────────────────────────────── */

/**
 * A refused question goes to the audit log (`rag.query.refused`, outcome `denied`): who asked what, with every value a
 * policy found masked. Not to the query log, whose rows feed the zero-result panel (a content gap worth a document),
 * the zero-match counter and the score distribution: a refused question is none of those. In the background: the
 * caller already has its answer (422).
 */
export function recordRagQueryRefusal(
  scope: RagSafetyScope,
  module: Pick<IRagModule, 'key'>,
  query: string,
  error: RagSafetyBlockedError,
): void {
  criticalFireAndForget('rag-query-refused-audit', async () => {
    const [{ recordAuditLog }, { resolveUsageAttribution }] = await Promise.all([
      import('@/lib/services/audit/auditService'),
      import('@/lib/services/usage/usageEvents'),
    ]);
    const actor = resolveUsageAttribution();
    await recordAuditLog(
      { tenantDbName: scope.tenantDbName, tenantId: scope.tenantId },
      {
        projectId: scope.projectId,
        requestId: actor.requestId,
        actorType: actor.actorType ?? (actor.userId ? 'user' : 'system'),
        ...(actor.userId ? { actorUserId: actor.userId } : {}),
        ...(actor.apiTokenId ? { apiTokenId: actor.apiTokenId } : {}),
        service: 'rag',
        action: 'security',
        event: 'rag.query.refused',
        outcome: 'denied',
        resourceType: 'rag_module',
        resourceId: module.key,
        metadata: {
          stage: error.stage,
          reason: error.reason,
          policyKey: error.policyKey,
          ...(error.incomplete
            // The PII policy could not scan the question in full: none of it is kept, whatever the scan did find.
            ? { incomplete: error.incomplete, queryOmitted: true, queryChars: query.length }
            // A refusal by a guardrail alone has nothing to mask by: the question as asked (the query log keeps it too).
            : { query: error.maskedText ?? query }),
        },
      },
    );
  });
}
