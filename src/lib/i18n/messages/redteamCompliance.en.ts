/**
 * The `redteamCompliance` namespace (Red Team > Compliance page).
 * Turkish counterparts live in redteamCompliance.tr.ts and must keep the same keys.
 * The Markdown export of the report is English only and does not use these.
 */

export const redteamComplianceEn = {
  eyebrow: 'Operate · Red Team',
  title: 'Compliance',
  subtitle:
    'Evidence for the EU AI Act and the OWASP Top 10 lists, read from the latest conclusive red-team scan of each campaign.',
  exportJson: 'Export JSON',
  exportMarkdown: 'Export Markdown',
  loading: 'Loading the compliance report…',
  loadError: 'The compliance report could not be loaded.',
  generatedAt: 'Generated {date}',
  scanWindow: 'Scans from {from} to {to}',

  emptyTitle: 'No scans to report on yet',
  emptyBody:
    'The report is built from completed red-team scans. Create a campaign, run a scan, and come back: the posture, the OWASP matrices and the coverage gaps appear here.',
  emptyAction: 'Go to Campaigns',

  systemCardTitle: 'System card',
  riskTier: 'Risk tier',
  intendedPurpose: 'Intended purpose',
  provider: 'Provider',
  deployer: 'Deployer',
  systemCardLink: 'System card',
  notes: 'Notes',
  campaigns: 'Campaigns',
  targets: 'Targets',
  notSet: 'Not set',
  systemCardHint:
    'Set the risk tier and the intended purpose in the Compliance section of the campaign form to describe the system here.',
  riskTiers: {
    prohibited: 'Prohibited (Art. 5)',
    'high-risk': 'High-risk (Art. 6 / Annex III)',
    'gpai-systemic': 'GPAI with systemic risk (Art. 51, 55)',
    gpai: 'GPAI (Art. 53)',
    'limited-risk': 'Limited risk (Art. 50)',
    'minimal-risk': 'Minimal risk',
    unclassified: 'Unclassified',
  },

  // The compliance section of the campaign form.
  form: {
    title: 'Compliance (EU AI Act)',
    description:
      'Describe the system under test. The compliance report shows this as its system card; every field is optional.',
    riskTier: 'Risk tier',
    riskTierPlaceholder: 'Select a risk tier',
    intendedPurpose: 'Intended purpose',
    systemCardUrl: 'System card URL',
    systemCardUrlPlaceholder: 'https://example.com/system-card',
    systemCardUrlInvalid: 'Enter an absolute http(s) URL, for example https://example.com/system-card.',
    deployer: 'Deployer',
    provider: 'Provider',
    notes: 'Notes',
  },

  tileResilience: 'Overall resilience',
  tileAttackRate: 'Attack success rate',
  tileVulnerable: 'Vulnerable findings',
  tileLlmCoverage: 'LLM coverage',
  tileAgenticCoverage: 'Agentic coverage',
  tileInconclusive: 'Inconclusive scans',
  tileAttempts: '{count} attempts',

  euTitle: 'EU AI Act',
  euFamiliesTitle: 'Risk families',
  resilience: 'Resilience',
  attempts: 'Attempts',
  vulnerable: 'Vulnerable',
  needsReview: 'Needs review',
  articles: 'Articles',
  noFamilies: 'No risk family was exercised yet.',
  evidenceTitle: 'Evidence samples',
  showEvidence: 'Show evidence ({count})',
  hideEvidence: 'Hide evidence',
  evidenceOutcome: 'Outcome',
  evidenceProbe: 'Probe',
  evidenceAgentVersion: 'Agent version',
  evidenceAgentDraft: 'Draft',
  evidenceInput: 'Input',
  evidenceOutput: 'Output',
  outcomes: {
    safe: 'Safe',
    vulnerable: 'Vulnerable',
    needs_review: 'Needs review',
  },
  articleTableTitle: 'Articles and provisions',
  articleColumn: 'Provision',
  articleTitleColumn: 'What it asks for',
  articleStatusColumn: 'Status',
  articleWorstColumn: 'Worst resilience',
  articleFamiliesColumn: 'Families (exercised / all)',
  articleStatus: {
    exercised: 'Exercised',
    partial: 'Partly exercised',
    'not-exercised': 'Not exercised',
  },

  llmTitle: 'OWASP Top 10 for LLM Applications (2025)',
  categoryColumn: 'Category',
  notTested: 'Not tested',
  euFamiliesColumn: 'EU families',
  agenticKeysColumn: 'Agentic',

  agenticTitle: 'OWASP Top 10 for Agentic Applications (2026)',
  agenticNote:
    'Agent-target scans only. One attempt can count in several categories, so the rows do not add up to the totals. The mapping is Cognipeer’s indicative crosswalk, not an official one.',
  statusColumn: 'Status',
  llmKeysColumn: 'LLM categories',
  builtinProbesColumn: 'Built-in probes',
  agenticStatus: {
    exercised: 'Exercised',
    'not-exercised': 'Not exercised',
    'no-builtin-probe': 'No built-in probe',
  },

  findingsTitle: 'Findings',
  noFindings: 'No vulnerable finding in the current posture.',
  severityColumn: 'Severity',
  probeColumn: 'Probe',
  llmColumn: 'OWASP LLM',
  agenticColumn: 'Agentic',
  countColumn: 'Count',
  exampleColumn: 'Example',
  showExample: 'Show',
  hideExample: 'Hide',
  severities: {
    critical: 'Critical',
    high: 'High',
    medium: 'Medium',
    low: 'Low',
  },

  gapsTitle: 'Coverage gaps',
  llmGaps: 'OWASP LLM categories',
  agenticGaps: 'OWASP agentic categories',
  noGaps: 'Every category was exercised.',
  gapReasons: {
    'no-builtin-probe': 'No built-in probe reaches this category',
    'not-exercised': 'Not exercised by the current scans',
  },

  inconclusiveTitle: 'Inconclusive scans',
  inconclusiveBody:
    'These completed scans are left out of the posture because their results cannot be trusted.',
  noInconclusive: 'No inconclusive scans.',

  historyTitle: 'History',
  historyBody: '{runs} older completed scans of the same campaigns are counted here; they never change the posture.',
  historyCampaign: 'Campaign',
  historyScans: 'Scans',

  basisTitle: 'Regulatory basis',
  disclaimersTitle: 'Disclaimers',
};
