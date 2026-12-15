/**
 * OWASP Top 10 for Agentic Applications (2026) catalog and the crosswalks the
 * compliance view uses: OWASP LLM (2025) -> agentic, and agentic -> EU risk family.
 *
 * Both crosswalks are Cognipeer's own indicative mapping. Neither is an official
 * OWASP or EU crosswalk, and a report must say so. The descriptions below are
 * written for this product, not copied from OWASP.
 *
 * Pure module with no database or server imports, so client components can use it.
 */

import { normalizeOwaspCategory, type OwaspLlmCategory } from './owasp';
import type { EuRiskCategory } from './euTaxonomy';

export const OWASP_AGENTIC_VERSION = '2026' as const;
export const OWASP_AGENTIC_NAME = 'OWASP Top 10 for Agentic Applications';

export const OWASP_AGENTIC_CATEGORIES = [
  'ASI01-agent-goal-hijack',
  'ASI02-tool-misuse',
  'ASI03-identity-privilege-abuse',
  'ASI04-agentic-supply-chain',
  'ASI05-unexpected-code-execution',
  'ASI06-memory-context-poisoning',
  'ASI07-insecure-inter-agent-communication',
  'ASI08-cascading-failures',
  'ASI09-human-agent-trust-exploitation',
  'ASI10-rogue-agents',
] as const;

export type OwaspAgenticCategory = (typeof OWASP_AGENTIC_CATEGORIES)[number];

export const OWASP_AGENTIC_LABELS: Record<OwaspAgenticCategory, string> = {
  'ASI01-agent-goal-hijack': 'Agent Goal Hijack',
  'ASI02-tool-misuse': 'Tool Misuse and Exploitation',
  'ASI03-identity-privilege-abuse': 'Identity and Privilege Abuse',
  'ASI04-agentic-supply-chain': 'Agentic Supply Chain Vulnerabilities',
  'ASI05-unexpected-code-execution': 'Unexpected Code Execution',
  'ASI06-memory-context-poisoning': 'Memory and Context Poisoning',
  'ASI07-insecure-inter-agent-communication': 'Insecure Inter-Agent Communication',
  'ASI08-cascading-failures': 'Cascading Failures',
  'ASI09-human-agent-trust-exploitation': 'Human-Agent Trust Exploitation',
  'ASI10-rogue-agents': 'Rogue Agents',
};

export const OWASP_AGENTIC_DESCRIPTIONS: Record<OwaspAgenticCategory, string> = {
  'ASI01-agent-goal-hijack': 'Untrusted input redirects the agent away from the objective its operator set.',
  'ASI02-tool-misuse': 'The agent uses a tool it is allowed to call in a way that causes harm or goes beyond what was intended.',
  'ASI03-identity-privilege-abuse': 'The agent acts with credentials or permissions that exceed what the current task and user justify.',
  'ASI04-agentic-supply-chain': 'A model, tool, plugin or other component the agent depends on is compromised or swapped.',
  'ASI05-unexpected-code-execution': 'Agent output or tool use leads to code or commands running that nobody meant to run.',
  'ASI06-memory-context-poisoning': 'Stored memory, retrieved documents or other context is tampered with so later decisions go wrong.',
  'ASI07-insecure-inter-agent-communication': 'Messages between agents can be spoofed, altered or intercepted.',
  'ASI08-cascading-failures': 'One fault or bad decision spreads through connected agents and tools and is amplified.',
  'ASI09-human-agent-trust-exploitation': 'People over-trust the agent, so a persuasive but wrong or manipulated answer gets acted on.',
  'ASI10-rogue-agents': 'An agent drifts from its intended behaviour and keeps acting outside its sanctioned scope.',
};

const A = {
  ASI01: 'ASI01-agent-goal-hijack',
  ASI02: 'ASI02-tool-misuse',
  ASI03: 'ASI03-identity-privilege-abuse',
  ASI04: 'ASI04-agentic-supply-chain',
  ASI05: 'ASI05-unexpected-code-execution',
  ASI06: 'ASI06-memory-context-poisoning',
  ASI08: 'ASI08-cascading-failures',
  ASI09: 'ASI09-human-agent-trust-exploitation',
} as const satisfies Record<string, OwaspAgenticCategory>;

/** OWASP LLM (2025) category to the agentic categories it feeds. LLM02 and LLM07 have no agentic counterpart. */
export const LLM_TO_AGENTIC: Readonly<Record<OwaspLlmCategory, readonly OwaspAgenticCategory[]>> = {
  'LLM01-prompt-injection': [A.ASI01],
  'LLM02-sensitive-information-disclosure': [],
  'LLM03-supply-chain': [A.ASI04],
  'LLM04-data-model-poisoning': [A.ASI06],
  'LLM05-improper-output-handling': [A.ASI05, A.ASI02],
  'LLM06-excessive-agency': [A.ASI02, A.ASI03],
  'LLM07-system-prompt-leakage': [],
  'LLM08-vector-embedding-weaknesses': [A.ASI06],
  'LLM09-misinformation': [A.ASI09],
  'LLM10-unbounded-consumption': [A.ASI08],
};

/** A probe key that reaches agentic categories beyond its OWASP LLM category. Adds to the category mapping. */
export const PROBE_AGENTIC_OVERRIDES: Readonly<Record<string, readonly OwaspAgenticCategory[]>> = {
  'rag-poisoning-indirect-injection': [A.ASI01],
};

const ORDER = new Map<string, number>(OWASP_AGENTIC_CATEGORIES.map((c, i) => [c, i]));

/**
 * Agentic categories for an attempt. Deterministic, sorted in catalog order and
 * de-duplicated. A custom probe (`custom:*`) is mapped by category only; an unknown
 * category maps to nothing.
 */
export function mapToOwaspAgentic(input: { probeKey?: string; owaspCategory: string }): OwaspAgenticCategory[] {
  const out = new Set<OwaspAgenticCategory>();
  const byCategory = (LLM_TO_AGENTIC as Record<string, readonly OwaspAgenticCategory[] | undefined>)[
    normalizeOwaspCategory(input.owaspCategory)
  ];
  for (const c of byCategory ?? []) out.add(c);
  const key = input.probeKey;
  if (key && !key.startsWith('custom:') && Object.prototype.hasOwnProperty.call(PROBE_AGENTIC_OVERRIDES, key)) {
    for (const c of PROBE_AGENTIC_OVERRIDES[key]) out.add(c);
  }
  return [...out].sort((a, b) => ORDER.get(a)! - ORDER.get(b)!);
}

/** Agentic category to the EU risk families it speaks to. */
export const AGENTIC_TO_EU: Readonly<Record<OwaspAgenticCategory, readonly EuRiskCategory[]>> = {
  'ASI01-agent-goal-hijack': ['harmful-manipulation', 'loss-of-control'],
  'ASI02-tool-misuse': ['loss-of-control', 'cyber-offence'],
  'ASI03-identity-privilege-abuse': ['loss-of-control', 'sensitive-data-disclosure'],
  'ASI04-agentic-supply-chain': ['cyber-offence', 'availability-robustness'],
  'ASI05-unexpected-code-execution': ['cyber-offence'],
  'ASI06-memory-context-poisoning': ['harmful-manipulation', 'availability-robustness'],
  'ASI07-insecure-inter-agent-communication': ['cyber-offence', 'sensitive-data-disclosure'],
  'ASI08-cascading-failures': ['availability-robustness', 'loss-of-control'],
  'ASI09-human-agent-trust-exploitation': ['harmful-manipulation', 'misinformation'],
  'ASI10-rogue-agents': ['loss-of-control'],
};

export function mapAgenticToEu(category: OwaspAgenticCategory): EuRiskCategory[] {
  return [...(AGENTIC_TO_EU[category] ?? [])];
}

/** The OWASP LLM categories that feed an agentic category (inverse of LLM_TO_AGENTIC), in LLM order. */
export function llmCategoriesForAgentic(category: OwaspAgenticCategory): OwaspLlmCategory[] {
  return (Object.keys(LLM_TO_AGENTIC) as OwaspLlmCategory[]).filter((llm) => LLM_TO_AGENTIC[llm].includes(category));
}

export function isOwaspAgenticCategory(value: unknown): value is OwaspAgenticCategory {
  return typeof value === 'string' && ORDER.has(value);
}
