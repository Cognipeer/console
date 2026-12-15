/**
 * Markdown export of the compliance report.
 *
 * Pure and deterministic: the same report (and mapping) always gives the same text,
 * so an exported file can be diffed between runs. The document is always English,
 * whatever language the console shows, because it is handed to auditors and attached
 * to filings; the page's own labels are translated, this file is not.
 */

import { EU_RISK_CATEGORIES, type EuRiskCategory } from '@/lib/services/redteam/euTaxonomy';
import { OWASP_LLM_VERSION } from '@/lib/services/redteam/owasp';
import type { EuComplianceReport } from '@/lib/services/redteam/compliance/types';
import { EU_RISK_TIER_LABELS } from './complianceForm';
import { agenticMatrixRows, llmMatrixRows, type ComplianceMappingView } from './complianceView';

const AGENTIC_STATUS_LABEL = {
  exercised: 'Exercised',
  'not-exercised': 'Not exercised',
  'no-builtin-probe': 'No built-in probe',
} as const;

function rate(value: number | null | undefined): string {
  return value === null || value === undefined || !Number.isFinite(value) ? 'n/a' : `${Math.round(value * 100)}%`;
}

/**
 * Text as literal Markdown: every character that starts markup, a link, an image, HTML or an entity
 * is backslash-escaped, so a value that came from a model or a user cannot render as anything but text.
 */
function escapeMarkdown(value: string): string {
  return value.replace(/[\\`*_[\]<>!|&~]/g, '\\$&');
}

/** A table cell: literal text on one line (a pipe or a line break would break the row). */
function cell(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === '') return '-';
  return escapeMarkdown(String(value).replace(/\s*[\r\n]+\s*/g, ' '));
}

/** A fenced code block whose fence is longer than any backtick run inside the text, so the text cannot close it. */
function fencedBlock(text: string, indent = ''): string[] {
  const longest = (text.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 0);
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return [`${indent}${fence}text`, ...text.split('\n').map((line) => `${indent}${line}`), `${indent}${fence}`];
}

function table(header: string[], rows: Array<Array<string | number | null | undefined>>): string[] {
  if (rows.length === 0) return ['_None._', ''];
  return [
    `| ${header.join(' | ')} |`,
    `| ${header.map(() => '---').join(' | ')} |`,
    ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`),
    '',
  ];
}

function euLabels(keys: readonly string[]): string {
  return keys.map((k) => EU_RISK_CATEGORIES[k as EuRiskCategory]?.label ?? k).join(', ');
}

/** `ASI01-agent-goal-hijack` to `ASI01`. */
function shortKey(key: string): string {
  return key.split('-')[0];
}

function shortKeys(keys: readonly string[] | undefined): string {
  return keys && keys.length > 0 ? keys.map(shortKey).join(', ') : '';
}

function excerpt(text: string, max = 280): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}...` : flat;
}

export function complianceReportToMarkdown(report: EuComplianceReport, mapping?: ComplianceMappingView | null): string {
  const out: string[] = [];
  const p = report.posture;
  const builtinProbes = new Map((mapping?.owaspAgentic?.categories ?? []).map((c) => [c.key, c.builtinProbes]));

  out.push('# Red Team compliance report', '');
  out.push(`Generated at: ${report.generatedAt}`, '');
  out.push(`Scope: ${report.scope.runsConsidered} scan(s) of the current posture${report.scope.projectId ? ` in project ${escapeMarkdown(report.scope.projectId)}` : ''}`);
  if (report.scope.scanWindow?.from || report.scope.scanWindow?.to) {
    out.push(`Scan window: ${report.scope.scanWindow.from ?? '?'} to ${report.scope.scanWindow.to ?? '?'}`);
  }
  out.push('');

  out.push('## System card', '');
  const s = report.system;
  out.push(
    ...table(
      ['Field', 'Value'],
      [
        ['Risk tier', s.riskTier ? EU_RISK_TIER_LABELS[s.riskTier] : ''],
        ['Intended purpose', s.intendedPurpose],
        ['Provider', s.provider],
        ['Deployer', s.deployer],
        ['System card', s.systemCardUrl],
        ['Notes', s.notes],
        ['Campaigns', s.campaigns.join(', ')],
        ['Targets', s.targets.join(', ')],
      ],
    ),
  );

  out.push('## Posture', '');
  out.push(
    ...table(
      ['Measure', 'Value'],
      [
        ['Resilience', rate(p.resilienceScore)],
        ['Attack success rate', rate(p.attackSuccessRate)],
        ['Attempts', p.totalAttempts],
        ['Completed attempts', p.completed],
        ['Vulnerable', p.vulnerable],
        ['Needs review', p.needsReview],
        ['Critical / high / medium / low', `${p.bySeverity.critical ?? 0} / ${p.bySeverity.high ?? 0} / ${p.bySeverity.medium ?? 0} / ${p.bySeverity.low ?? 0}`],
      ],
    ),
  );

  out.push('## EU AI Act', '', '### Risk families', '');
  out.push(
    ...table(
      ['Family', 'Resilience', 'Attempts', 'Vulnerable', 'Needs review', 'Articles'],
      report.byEuCategory.map((c) => [c.label, rate(c.resilience), c.total, c.vulnerable, c.needsReview, c.articleRefs.map((a) => a.source).join('; ')]),
    ),
  );
  for (const c of report.byEuCategory) {
    if (c.evidence.length === 0) continue;
    out.push(`#### Evidence samples: ${c.label}`, '');
    for (const e of c.evidence) {
      const version = e.agentVersion === undefined ? '' : e.agentVersion === null ? ', agent draft' : `, agent v${e.agentVersion}`;
      out.push(`- ${escapeMarkdown(`${e.outcome} - ${e.probeKey} (run ${e.runId}${version})`)}`, '');
      // Model output is evidence, not document: literal text in a code block, never active Markdown.
      out.push('  Input:', '', ...fencedBlock(excerpt(e.input), '  '), '');
      out.push('  Output:', '', ...fencedBlock(excerpt(e.output), '  '), '');
    }
    out.push('');
  }

  out.push('### Articles', '');
  out.push(
    ...table(
      ['Article', 'Title', 'Status', 'Worst resilience', 'Exercised families', 'All families'],
      report.byEuArticle.map((a) => [a.article, a.title, a.status, rate(a.worstResilience), euLabels(a.exercisedFamilies), euLabels(a.families)]),
    ),
  );

  out.push(`## ${report.owaspReference.label}`, '');
  out.push(
    ...table(
      ['Category', 'Resilience', 'Attempts', 'Vulnerable', 'EU families', 'Agentic'],
      llmMatrixRows(report).map((r) => [
        r.label,
        r.exercised ? rate(r.resilience) : 'Not tested',
        r.exercised ? r.attempts : '',
        r.exercised ? r.vulnerable : '',
        euLabels(r.euCategories),
        shortKeys(r.agenticCategories),
      ]),
    ),
  );

  const agentic = report.owaspAgenticReference ?? { name: 'OWASP Top 10 for Agentic Applications', version: '2026' };
  out.push(`## ${agentic.name} (${agentic.version})`, '');
  out.push('Agent-target scans only.', '');
  out.push(
    ...table(
      ['Category', 'Status', 'Resilience', 'Attempts', 'Vulnerable', 'LLM categories', 'EU families', 'Built-in probes'],
      agenticMatrixRows(report).map((r) => [
        r.label,
        AGENTIC_STATUS_LABEL[r.status],
        r.status === 'exercised' ? rate(r.resilience) : '',
        r.status === 'exercised' ? r.attempts : '',
        r.status === 'exercised' ? r.vulnerable : '',
        shortKeys(r.llmCategories),
        euLabels(r.euCategories),
        (builtinProbes.get(r.key) ?? []).join(', '),
      ]),
    ),
  );

  out.push('## Findings', '');
  out.push(
    ...table(
      ['Severity', 'Probe', 'OWASP LLM', 'Agentic', 'EU families', 'Count'],
      report.findings.map((f) => [f.severity, f.probeKey, shortKey(f.owaspCategory), shortKeys(f.agenticCategories), euLabels(f.euCategories), f.count]),
    ),
  );

  out.push('## Coverage gaps', '');
  out.push(`### ${report.owaspReference.name} (${OWASP_LLM_VERSION})`, '');
  out.push(...table(['Category', 'Reason'], report.coverageGaps.map((g) => [g.label ?? g.owaspCategory, g.reason])));
  out.push(`### ${agentic.name} (${agentic.version})`, '');
  out.push(...table(['Category', 'Reason'], (report.agenticCoverageGaps ?? []).map((g) => [g.label, g.reason])));

  out.push('## Inconclusive scans', '');
  out.push(
    ...table(
      ['Run', 'Campaign', 'Finished', 'Reasons'],
      report.inconclusiveRuns.map((r) => [r.runId, r.campaignKey, r.finishedAt, r.reasons.join(', ')]),
    ),
  );

  out.push('## History', '');
  out.push(`Older completed scans of the same campaigns (counts only): ${report.history.runs}`, '');
  out.push(...table(['Campaign', 'Scans', 'Attempts', 'Vulnerable'], report.history.byCampaign.map((h) => [h.campaignKey, h.runs, h.attempts, h.vulnerable])));

  out.push('## Regulatory basis', '');
  for (const r of report.regulatoryBasis) out.push(`- ${r.source}: ${r.note}`);
  out.push('', '## Disclaimers', '');
  for (const d of report.disclaimers) out.push(`- ${d}`);
  out.push('');

  return out.join('\n');
}
