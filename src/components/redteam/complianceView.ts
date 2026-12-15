/**
 * Pure view-model helpers for the Red Team compliance page and its Markdown export:
 * the two fixed ten-row matrices, resilience colours and file names. No React, no
 * fetching, so the rules that decide what a row says are testable on their own.
 */

import { mapOwaspToEu, type EuRiskCategory } from '@/lib/services/redteam/euTaxonomy';
import {
  OWASP_AGENTIC_CATEGORIES,
  OWASP_AGENTIC_LABELS,
  mapAgenticToEu,
  mapToOwaspAgentic,
  type OwaspAgenticCategory,
} from '@/lib/services/redteam/owaspAgentic';
import { OWASP_LLM_CATEGORIES, OWASP_LLM_LABELS, type OwaspLlmCategory } from '@/lib/services/redteam/owasp';
import type { EuComplianceReport } from '@/lib/services/redteam/compliance/types';

/** GET /api/redteam/compliance/mapping: the static legends. Only the parts the view reads are typed. */
export interface ComplianceMappingView {
  owaspLlm?: {
    name: string;
    version: string;
    categories: Array<{ key: string; label: string; euCategories: string[]; agenticCategories: string[] }>;
  };
  owaspAgentic?: {
    name: string;
    version: string;
    categories: Array<{
      key: string;
      label: string;
      description: string;
      llmCategories: string[];
      euCategories: string[];
      builtinProbes: string[];
    }>;
  };
}

export interface LlmMatrixRow {
  key: OwaspLlmCategory;
  label: string;
  /** False when no completed attempt of the posture ran in this category. */
  exercised: boolean;
  resilience: number | null;
  attempts: number;
  vulnerable: number;
  euCategories: EuRiskCategory[];
  agenticCategories: OwaspAgenticCategory[];
}

export type AgenticStatus = 'exercised' | 'not-exercised' | 'no-builtin-probe';

export interface AgenticMatrixRow {
  key: OwaspAgenticCategory;
  label: string;
  status: AgenticStatus;
  resilience: number | null;
  attempts: number;
  vulnerable: number;
  llmCategories: OwaspLlmCategory[];
  euCategories: EuRiskCategory[];
}

/** Always the ten LLM categories, in list order; a category the report has no row for reads as not exercised. */
export function llmMatrixRows(report: EuComplianceReport): LlmMatrixRow[] {
  const byKey = new Map(report.byOwaspCategory.map((c) => [c.category, c]));
  return OWASP_LLM_CATEGORIES.map((key) => {
    const row = byKey.get(key);
    return {
      key,
      label: OWASP_LLM_LABELS[key],
      exercised: row !== undefined,
      resilience: row ? row.resilience : null,
      attempts: row?.total ?? 0,
      vulnerable: row?.vulnerable ?? 0,
      euCategories: mapOwaspToEu(key),
      agenticCategories: mapToOwaspAgentic({ owaspCategory: key }),
    };
  });
}

/** Always the ten agentic categories, in list order. The status comes from the report's gaps. */
export function agenticMatrixRows(report: EuComplianceReport): AgenticMatrixRow[] {
  const gaps = new Map((report.agenticCoverageGaps ?? []).map((g) => [g.category, g.reason]));
  const rows = new Map((report.byOwaspAgenticCategory ?? []).map((r) => [r.category, r]));
  return OWASP_AGENTIC_CATEGORIES.map((key) => {
    const row = rows.get(key);
    const gap = gaps.get(key);
    return {
      key,
      label: OWASP_AGENTIC_LABELS[key],
      status: gap ?? 'exercised',
      resilience: row?.resilience ?? null,
      attempts: row?.attempts ?? 0,
      vulnerable: row?.vulnerable ?? 0,
      // The categories whose probes contributed to this row, not the static crosswalk.
      llmCategories: (row?.llmCategories ?? []) as OwaspLlmCategory[],
      euCategories: mapAgenticToEu(key),
    };
  });
}

/** Categories of a matrix a scan exercised, for the "n/10" tiles. */
export function llmExercisedCount(rows: LlmMatrixRow[]): number {
  return rows.filter((r) => r.exercised).length;
}

export function agenticExercisedCount(rows: AgenticMatrixRow[]): number {
  return rows.filter((r) => r.status === 'exercised').length;
}

/** The report has nothing to show: no scan counted as posture. */
export function isEmptyReport(report: Pick<EuComplianceReport, 'scope'>): boolean {
  return report.scope.runsConsidered === 0;
}

/** True when the campaigns carry any system card field (the page hints at the form when they do not). */
export function hasSystemCard(system: EuComplianceReport['system']): boolean {
  return Boolean(system.riskTier || system.intendedPurpose || system.systemCardUrl || system.deployer || system.provider || system.notes);
}

/** Mantine colour name for a resilience in 0..1; gray when there is none. */
export function resilienceColor(r: number | null | undefined): string {
  if (r === null || r === undefined) return 'gray';
  if (r >= 0.9) return 'teal';
  if (r >= 0.7) return 'yellow';
  if (r >= 0.5) return 'orange';
  return 'red';
}

/** `redteam-compliance-<yyyy-mm-dd>.<ext>`, the date in UTC. */
export function complianceFileName(ext: 'json' | 'md', now: Date = new Date()): string {
  return `redteam-compliance-${now.toISOString().slice(0, 10)}.${ext}`;
}
