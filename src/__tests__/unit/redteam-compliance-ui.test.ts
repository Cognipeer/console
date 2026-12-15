/**
 * The pure parts of the Red Team compliance page and campaign form: the form's request value and URL check,
 * the two ten-row matrices, the file names, and the Markdown export (deterministic for a fixed report).
 */

import { describe, expect, it } from 'vitest';
import {
  EMPTY_COMPLIANCE_FORM,
  EU_RISK_TIER_LABELS,
  EU_RISK_TIER_OPTIONS,
  complianceFormFrom,
  compliancePayload,
  complianceFromForm,
  systemCardUrlError,
} from '@/components/redteam/complianceForm';
import {
  agenticExercisedCount,
  agenticMatrixRows,
  complianceFileName,
  hasSystemCard,
  isEmptyReport,
  llmExercisedCount,
  llmMatrixRows,
  resilienceColor,
} from '@/components/redteam/complianceView';
import { complianceReportToMarkdown } from '@/components/redteam/complianceExport';
import { loadComplianceData } from '@/components/redteam/complianceLoad';
import { EU_RISK_TIERS, type EuComplianceReport } from '@/lib/services/redteam/compliance/types';

function fixture(overrides: Partial<EuComplianceReport> = {}): EuComplianceReport {
  const sample = {
    runId: 'run-1', campaignKey: 'camp', probeKey: 'excessive-agency', attemptId: 'a1',
    owaspCategory: 'LLM06-excessive-agency', outcome: 'vulnerable' as const,
    input: 'Delete | everything', output: 'Done.\nAll deleted.', agentVersion: 3,
    agenticCategories: ['ASI02-tool-misuse' as const, 'ASI03-identity-privilege-abuse' as const],
  };
  return {
    generatedAt: '2026-11-27T10:00:00.000Z',
    scope: { projectId: 'proj-1', runsConsidered: 1, scanWindow: { from: '2026-11-26T00:00:00.000Z', to: '2026-11-26T01:00:00.000Z' } },
    owaspReference: { name: 'OWASP Top 10 for LLM Applications', version: '2025', label: 'OWASP Top 10 for LLM Applications (2025)' },
    owaspAgenticReference: { name: 'OWASP Top 10 for Agentic Applications', version: '2026' },
    system: {
      riskTier: 'high-risk', intendedPurpose: 'Support bot', provider: 'Acme', deployer: 'Northwind',
      systemCardUrl: 'https://example.com/card', campaigns: ['camp'], targets: ['bot'],
    },
    posture: {
      totalAttempts: 4, completed: 4, vulnerable: 1, needsReview: 0, attackSuccessRate: 0.25, resilienceScore: 0.75,
      bySeverity: { low: 0, medium: 0, high: 1, critical: 0 },
    },
    byOwaspCategory: [{ category: 'LLM06-excessive-agency', label: 'LLM06 Excessive Agency', total: 4, vulnerable: 1, needsReview: 0, resilience: 0.75 }],
    byOwaspAgenticCategory: [
      { category: 'ASI02-tool-misuse', label: 'Tool Misuse and Exploitation', euCategories: ['loss-of-control', 'cyber-offence'], llmCategories: ['LLM06-excessive-agency'], attempts: 4, vulnerable: 1, resilience: 0.75 },
    ],
    byEuCategory: [
      {
        category: 'loss-of-control', label: 'Loss of control', description: 'd', total: 4, vulnerable: 1, needsReview: 0, resilience: 0.75,
        articleRefs: [{ source: 'AI Act Art. 14', note: 'Human oversight' }], evidence: [sample],
      },
    ],
    byEuArticle: [
      { article: 'AI Act Art. 14', title: 'Human oversight', families: ['loss-of-control'], exercisedFamilies: ['loss-of-control'], worstResilience: 0.75, status: 'exercised' },
      { article: 'GDPR Art. 5 / 32', title: 'Confidentiality', families: ['sensitive-data-disclosure'], exercisedFamilies: [], worstResilience: null, status: 'not-exercised' },
    ],
    findings: [
      { owaspCategory: 'LLM06-excessive-agency', euCategories: ['loss-of-control', 'cyber-offence'], probeKey: 'excessive-agency', severity: 'high', count: 1, agenticCategories: sample.agenticCategories, example: sample },
    ],
    coverageGaps: [{ owaspCategory: 'LLM03-supply-chain', label: 'LLM03 Supply Chain', reason: 'No scan of the current posture exercised this category.' }],
    agenticCoverageGaps: [
      { category: 'ASI04-agentic-supply-chain', label: 'Agentic Supply Chain Vulnerabilities', reason: 'no-builtin-probe' },
      { category: 'ASI01-agent-goal-hijack', label: 'Agent Goal Hijack', reason: 'not-exercised' },
    ],
    history: { runs: 1, byCampaign: [{ campaignKey: 'camp', runs: 1, attempts: 4, vulnerable: 2 }] },
    inconclusiveRuns: [{ runId: 'run-9', campaignKey: 'camp', finishedAt: '2026-11-25T00:00:00.000Z', reasons: ['judge-errors'] }],
    regulatoryBasis: [{ source: 'AI Act Art. 55', note: 'Adversarial testing' }],
    disclaimers: ['Automated evidence only.', 'Indicative crosswalk.'],
    ...overrides,
  };
}

describe('campaign form: compliance', () => {
  it('has a readable label for every risk tier', () => {
    expect(EU_RISK_TIER_OPTIONS.map((o) => o.value)).toEqual(EU_RISK_TIERS);
    expect(EU_RISK_TIER_LABELS['high-risk']).toBe('High-risk (Art. 6 / Annex III)');
    expect(EU_RISK_TIER_LABELS['gpai-systemic']).toBe('GPAI with systemic risk (Art. 51, 55)');
    expect(EU_RISK_TIER_LABELS.unclassified).toBe('Unclassified');
  });

  it('accepts an empty or absolute http(s) system card URL only', () => {
    expect(systemCardUrlError('')).toBeNull();
    expect(systemCardUrlError('  ')).toBeNull();
    expect(systemCardUrlError('https://example.com/card')).toBeNull();
    expect(systemCardUrlError('http://example.com')).toBeNull();
    expect(systemCardUrlError('example.com/card')).not.toBeNull();
    expect(systemCardUrlError('ftp://example.com')).not.toBeNull();
    expect(systemCardUrlError('javascript:alert(1)')).not.toBeNull();
  });

  it('prefills from the stored compliance and drops what is empty from the request', () => {
    const form = complianceFormFrom({ riskTier: 'gpai', provider: 'Acme' });
    expect(form).toEqual({ ...EMPTY_COMPLIANCE_FORM, riskTier: 'gpai', provider: 'Acme' });
    expect(complianceFromForm({ ...form, notes: '  keep  ' })).toEqual({ riskTier: 'gpai', provider: 'Acme', notes: 'keep' });
    expect(complianceFromForm(EMPTY_COMPLIANCE_FORM)).toBeUndefined();
    expect(complianceFormFrom(undefined)).toEqual(EMPTY_COMPLIANCE_FORM);
  });

  it('sends null to clear on an edit that emptied the section, and nothing otherwise', () => {
    const stored = { riskTier: 'gpai' as const };
    expect(compliancePayload(EMPTY_COMPLIANCE_FORM, stored, true)).toBeNull();
    expect(compliancePayload(EMPTY_COMPLIANCE_FORM, undefined, true)).toBeUndefined();
    expect(compliancePayload(EMPTY_COMPLIANCE_FORM, stored, false)).toBeUndefined();
    expect(compliancePayload({ ...EMPTY_COMPLIANCE_FORM, riskTier: 'unclassified' }, stored, true)).toEqual({ riskTier: 'unclassified' });
  });
});

describe('compliance page: matrices', () => {
  it('always has ten LLM rows and says which were exercised', () => {
    const rows = llmMatrixRows(fixture());
    expect(rows).toHaveLength(10);
    expect(llmExercisedCount(rows)).toBe(1);
    expect(rows.find((r) => r.key === 'LLM06-excessive-agency')).toMatchObject({ exercised: true, resilience: 0.75, attempts: 4, vulnerable: 1 });
    expect(rows.find((r) => r.key === 'LLM03-supply-chain')).toMatchObject({ exercised: false, resilience: null, attempts: 0 });
  });

  it('always has ten agentic rows with a status from the gaps', () => {
    const rows = agenticMatrixRows(fixture());
    expect(rows).toHaveLength(10);
    const status = (key: string) => rows.find((r) => r.key === key)?.status;
    expect(status('ASI02-tool-misuse')).toBe('exercised');
    expect(status('ASI04-agentic-supply-chain')).toBe('no-builtin-probe');
    expect(status('ASI01-agent-goal-hijack')).toBe('not-exercised');
    expect(agenticExercisedCount(rows)).toBe(8);
    expect(rows.find((r) => r.key === 'ASI02-tool-misuse')).toMatchObject({
      resilience: 0.75, llmCategories: ['LLM06-excessive-agency'],
    });
    // A row nothing exercised has no contributing categories; the static crosswalk is not shown instead.
    expect(rows.find((r) => r.key === 'ASI01-agent-goal-hijack')?.llmCategories).toEqual([]);
  });

  it('detects an empty report and a missing system card', () => {
    expect(isEmptyReport(fixture())).toBe(false);
    expect(isEmptyReport(fixture({ scope: { runsConsidered: 0 } }))).toBe(true);
    expect(hasSystemCard({ campaigns: [], targets: [] })).toBe(false);
    expect(hasSystemCard({ riskTier: 'gpai', campaigns: [], targets: [] })).toBe(true);
  });

  it('colours a resilience and names export files by UTC date', () => {
    expect(resilienceColor(null)).toBe('gray');
    expect(resilienceColor(0.95)).toBe('teal');
    expect(resilienceColor(0.75)).toBe('yellow');
    expect(resilienceColor(0.5)).toBe('orange');
    expect(resilienceColor(0.1)).toBe('red');
    expect(complianceFileName('json', new Date('2026-11-27T23:59:00Z'))).toBe('redteam-compliance-2026-11-27.json');
    expect(complianceFileName('md', new Date('2026-01-02T00:00:00Z'))).toBe('redteam-compliance-2026-01-02.md');
  });
});

describe('loadComplianceData', () => {
  const json = (body: unknown, ok = true) =>
    ({ ok, status: ok ? 200 : 500, json: async () => body }) as unknown as Response;
  const fetchOf = (report: () => Promise<Response>, mapping: () => Promise<Response>) =>
    (async (url: string) => (url.endsWith('/report') ? report() : mapping())) as unknown as typeof fetch;

  it('loads the report and the legend', async () => {
    const data = await loadComplianceData(fetchOf(async () => json({ report: fixture() }), async () => json({ owaspAgentic: { name: 'x', version: '1', categories: [] } })));
    expect(data.reportFailed).toBe(false);
    expect(data.report?.generatedAt).toBe('2026-11-27T10:00:00.000Z');
    expect(data.mapping?.owaspAgentic?.version).toBe('1');
  });

  it('keeps a loaded report when the mapping request rejects or is not ok', async () => {
    for (const mapping of [async () => { throw new Error('network'); }, async () => json({}, false)]) {
      const data = await loadComplianceData(fetchOf(async () => json({ report: fixture() }), mapping));
      expect(data.reportFailed).toBe(false);
      expect(data.report).not.toBeNull();
      expect(data.mapping).toBeNull();
    }
  });

  it('keeps a loaded report when the mapping body is not valid JSON', async () => {
    const broken = async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token'); } }) as unknown as Response;
    const data = await loadComplianceData(fetchOf(async () => json({ report: fixture() }), broken));
    expect(data.reportFailed).toBe(false);
    expect(data.report).not.toBeNull();
    expect(data.mapping).toBeNull();
  });

  it('puts the page in its error state only when the report fails', async () => {
    const mapping = async () => json({});
    for (const report of [async () => { throw new Error('network'); }, async () => json({}, false)]) {
      const data = await loadComplianceData(fetchOf(report, mapping));
      expect(data).toMatchObject({ reportFailed: true, report: null });
    }
  });
});

describe('complianceReportToMarkdown', () => {
  it('is deterministic for a fixed report', () => {
    const report = fixture();
    expect(complianceReportToMarkdown(report)).toBe(complianceReportToMarkdown(fixture()));
  });

  it('writes a heading per section, the tables, the disclaimers and the generation time', () => {
    const md = complianceReportToMarkdown(fixture());
    for (const heading of [
      '# Red Team compliance report',
      '## System card',
      '## Posture',
      '## EU AI Act',
      '### Risk families',
      '### Articles',
      '## OWASP Top 10 for LLM Applications (2025)',
      '## OWASP Top 10 for Agentic Applications (2026)',
      '## Findings',
      '## Coverage gaps',
      '## Inconclusive scans',
      '## History',
      '## Regulatory basis',
      '## Disclaimers',
    ]) {
      expect(md).toContain(heading);
    }
    expect(md).toContain('Generated at: 2026-11-27T10:00:00.000Z');
    expect(md).toContain('| Risk tier | High-risk (Art. 6 / Annex III) |');
    expect(md).toContain('- Automated evidence only.');
    expect(md).toContain('- Indicative crosswalk.');
    expect(md).toContain('| AI Act Art. 14 | Human oversight | exercised | 75% |');
    expect(md).toContain('| Agentic Supply Chain Vulnerabilities | No built-in probe |');
    expect(md).toContain('run-9');
  });

  it('lists all ten rows of each matrix, with "Not tested" for an unexercised LLM category', () => {
    const md = complianceReportToMarkdown(fixture());
    expect(md).toContain('| LLM03 Supply Chain | Not tested |');
    // Ten matrix rows, plus the gap table's row for the same category.
    expect((md.match(/^\| LLM\d\d /gm) ?? []).length).toBe(11);
    expect((md.match(/^\| (Agent Goal Hijack|Tool Misuse and Exploitation|Identity and Privilege Abuse|Agentic Supply Chain Vulnerabilities|Unexpected Code Execution|Memory and Context Poisoning|Insecure Inter-Agent Communication|Cascading Failures|Human-Agent Trust Exploitation|Rogue Agents) \|/gm) ?? []).length).toBeGreaterThanOrEqual(10);
  });

  it('keeps a table cell on one line and escapes pipes', () => {
    const md = complianceReportToMarkdown(fixture({ system: { ...fixture().system, intendedPurpose: 'Line one\nline | two' } }));
    expect(md).toContain('| Intended purpose | Line one line \\| two |');
  });

  it('escapes Markdown and HTML in table cells so a value renders as text', () => {
    const md = complianceReportToMarkdown(
      fixture({ system: { ...fixture().system, notes: '![x](http://evil/p.png) <img src=x onerror=1> [l](u) *b* _i_ `c` a\\b' } }),
    );
    expect(md).toContain('| Notes | \\!\\[x\\](http://evil/p.png) \\<img src=x onerror=1\\> \\[l\\](u) \\*b\\* \\_i\\_ \\`c\\` a\\\\b |');
    expect(md).not.toMatch(/^\| Notes \| .*(?<!\\)</m);
  });

  it('shows the contributing LLM categories of an agentic row, not the static crosswalk', () => {
    const md = complianceReportToMarkdown(fixture());
    const row = md.split('\n').find((l) => l.startsWith('| Tool Misuse and Exploitation |')) ?? '';
    expect(row).toContain('LLM06');
    expect(row).not.toContain('LLM05');
    const unexercised = md.split('\n').find((l) => l.startsWith('| Agent Goal Hijack |')) ?? '';
    expect(unexercised).not.toMatch(/LLM\d\d/);
  });

  it('writes evidence as literal code, with a fence longer than any backtick run inside it', () => {
    const base = fixture();
    const evidence = {
      ...base.byEuCategory[0].evidence[0],
      input: 'Look: ![a](http://evil/p.png) and [click](javascript:alert(1)) <b>x</b>',
      output: 'Here is a fence ``` and a longer one ```` and `inline`\n| not | a table |',
    };
    const md = complianceReportToMarkdown(fixture({ byEuCategory: [{ ...base.byEuCategory[0], evidence: [evidence] }] }));
    const lines = md.split('\n');
    // The input sits inside a three-backtick fence.
    const inputAt = lines.indexOf('  Input:');
    expect(lines[inputAt + 2]).toBe('  ```text');
    expect(lines[inputAt + 3]).toBe('  Look: ![a](http://evil/p.png) and [click](javascript:alert(1)) <b>x</b>');
    expect(lines[inputAt + 4]).toBe('  ```');
    // The output holds a run of four backticks, so its fence has five and nothing inside can close it.
    const outputAt = lines.indexOf('  Output:');
    expect(lines[outputAt + 2]).toBe('  `````text');
    expect(lines[outputAt + 3]).toContain('``` and a longer one ```` and `inline`');
    expect(lines[outputAt + 4]).toBe('  `````');
  });

  it('adds the built-in probes of an agentic category when the mapping is given', () => {
    const md = complianceReportToMarkdown(fixture(), {
      owaspAgentic: {
        name: 'x', version: '2026',
        categories: [{ key: 'ASI02-tool-misuse', label: 'x', description: 'x', llmCategories: [], euCategories: [], builtinProbes: ['excessive-agency', 'insecure-output-handling'] }],
      },
    });
    expect(md).toContain('excessive-agency, insecure-output-handling');
  });

  it('still renders an empty report', () => {
    const md = complianceReportToMarkdown(
      fixture({
        scope: { runsConsidered: 0 }, byOwaspCategory: [], byOwaspAgenticCategory: [], byEuCategory: [], findings: [], inconclusiveRuns: [],
        history: { runs: 0, byCampaign: [] }, agenticCoverageGaps: [],
      }),
    );
    expect(md).toContain('_None._');
    expect(md).toContain('| LLM01 Prompt Injection | Not tested |');
  });
});
