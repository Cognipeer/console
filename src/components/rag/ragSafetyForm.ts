/**
 * The "Security" section of a knowledge base's form: PII / guardrail screening at ingest, query and retrieval
 * (`IRagModule.safety`, services/rag/ragSafety.ts). Pure rules, shared by the fields, the create / edit forms and
 * their tests.
 */

import type { IRagSafetyConfig, RagSafetyPiiAction } from '@/lib/database';

export const RAG_SAFETY_STAGE_NAMES = ['ingest', 'query', 'retrieval'] as const;
export type RagSafetyStageName = (typeof RAG_SAFETY_STAGE_NAMES)[number];

export const RAG_SAFETY_PII_ACTIONS: readonly RagSafetyPiiAction[] = ['redact', 'mask', 'block'];

export interface RagSafetyStageFormValues {
  piiPolicyKey: string | null;
  piiAction: RagSafetyPiiAction;
  guardrailKey: string | null;
  /** Retrieval only. */
  onViolation: 'drop' | 'fail';
}

export type RagSafetyFormValues = Record<RagSafetyStageName, RagSafetyStageFormValues>;

/** The stored setting (absent or null = nothing screened) as the form edits it. */
export function ragSafetyFormValues(stored: IRagSafetyConfig | null | undefined): RagSafetyFormValues {
  const out = {} as RagSafetyFormValues;
  for (const name of RAG_SAFETY_STAGE_NAMES) {
    const stage = stored?.[name];
    out[name] = {
      piiPolicyKey: stage?.piiPolicyKey || null,
      piiAction: stage?.piiAction ?? 'redact',
      guardrailKey: stage?.guardrailKey || null,
      onViolation: (name === 'retrieval' && stored?.retrieval?.onViolation) || 'drop',
    };
  }
  return out;
}

/** Whether a stage screens anything. */
export function stageIsOn(stage: RagSafetyStageFormValues): boolean {
  return Boolean(stage.piiPolicyKey || stage.guardrailKey);
}

/**
 * The `safety` a save sends: only what is on, defaults left out, `null` when every stage is off (the server reads
 * `null` as "clear" on update; create leaves a `null` out).
 */
export function buildRagSafety(values: RagSafetyFormValues): IRagSafetyConfig | null {
  const out: IRagSafetyConfig = {};
  for (const name of RAG_SAFETY_STAGE_NAMES) {
    const stage = values[name];
    if (!stageIsOn(stage)) continue;
    out[name] = {
      ...(stage.piiPolicyKey ? { piiPolicyKey: stage.piiPolicyKey } : {}),
      ...(stage.piiPolicyKey && stage.piiAction !== 'redact' ? { piiAction: stage.piiAction } : {}),
      ...(stage.guardrailKey ? { guardrailKey: stage.guardrailKey } : {}),
      ...(name === 'retrieval' && stage.onViolation === 'fail' ? { onViolation: 'fail' as const } : {}),
    };
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** Whether saving changes what is indexed: the server then flags a re-index (reason `ingest-safety`). */
export function ingestSafetyFormChanged(values: RagSafetyFormValues, stored: IRagSafetyConfig | null | undefined): boolean {
  const next = buildRagSafety(values)?.ingest;
  const current = buildRagSafety(ragSafetyFormValues(stored))?.ingest;
  return JSON.stringify(next ?? null) !== JSON.stringify(current ?? null);
}

/** One line for the form's summary: which stages screen. */
export function describeRagSafety(values: RagSafetyFormValues, labels: Record<RagSafetyStageName, string>, off: string): string {
  const on = RAG_SAFETY_STAGE_NAMES.filter((name) => stageIsOn(values[name])).map((name) => labels[name]);
  return on.length > 0 ? on.join(', ') : off;
}

/** A guardrail row as `/api/guardrails` lists it, as far as the picker reads it. */
export interface RagSafetyGuardrailRow {
  key: string;
  name?: string;
  enabled?: boolean;
  hooks?: { bindings?: Partial<Record<string, { enabled?: boolean }>> } | null;
}

/**
 * Whether the guardrail runs where knowledge base screening evaluates it: the input hook (`input.pre`). The server
 * refuses one that does not (it would be attached and run nothing), so the picker leaves it out.
 */
export function guardrailRunsOnInput(row: RagSafetyGuardrailRow): boolean {
  return row.hooks?.bindings?.['input.pre']?.enabled === true;
}
