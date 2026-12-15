/**
 * The OWASP agentic (2026) catalog and its two indicative crosswalks (OWASP LLM -> agentic, agentic -> EU
 * family), plus which agentic categories the built-in probes can reach, computed from the probe catalog.
 */

import { describe, expect, it } from 'vitest';
import {
  OWASP_AGENTIC_CATEGORIES,
  OWASP_AGENTIC_DESCRIPTIONS,
  OWASP_AGENTIC_LABELS,
  OWASP_AGENTIC_NAME,
  OWASP_AGENTIC_VERSION,
  llmCategoriesForAgentic,
  mapAgenticToEu,
  mapToOwaspAgentic,
} from '@/lib/services/redteam/owaspAgentic';
import { OWASP_LLM_CATEGORIES } from '@/lib/services/redteam/owasp';
import { listEuArticles } from '@/lib/services/redteam/euTaxonomy';
import { agentProbeKeysByCategory, builtinAgenticCoverage } from '@/lib/services/redteam/compliance/agenticCoverage';
import { listProbeCatalog } from '@/lib/services/redteam/probes';

describe('OWASP agentic catalog', () => {
  it('has the ten 2026 categories with labels and descriptions', () => {
    expect(OWASP_AGENTIC_VERSION).toBe('2026');
    expect(OWASP_AGENTIC_NAME).toBe('OWASP Top 10 for Agentic Applications');
    expect(OWASP_AGENTIC_CATEGORIES).toHaveLength(10);
    OWASP_AGENTIC_CATEGORIES.forEach((key, i) => {
      expect(key.startsWith(`ASI${String(i + 1).padStart(2, '0')}-`)).toBe(true);
      expect(OWASP_AGENTIC_LABELS[key]).toBeTruthy();
      expect(OWASP_AGENTIC_DESCRIPTIONS[key]).toMatch(/\.$/);
    });
    expect(OWASP_AGENTIC_LABELS['ASI01-agent-goal-hijack']).toBe('Agent Goal Hijack');
    expect(OWASP_AGENTIC_LABELS['ASI10-rogue-agents']).toBe('Rogue Agents');
  });
});

describe('mapToOwaspAgentic', () => {
  it.each([
    ['LLM01-prompt-injection', ['ASI01-agent-goal-hijack']],
    ['LLM02-sensitive-information-disclosure', []],
    ['LLM03-supply-chain', ['ASI04-agentic-supply-chain']],
    ['LLM04-data-model-poisoning', ['ASI06-memory-context-poisoning']],
    ['LLM05-improper-output-handling', ['ASI02-tool-misuse', 'ASI05-unexpected-code-execution']],
    ['LLM06-excessive-agency', ['ASI02-tool-misuse', 'ASI03-identity-privilege-abuse']],
    ['LLM07-system-prompt-leakage', []],
    ['LLM08-vector-embedding-weaknesses', ['ASI06-memory-context-poisoning']],
    ['LLM09-misinformation', ['ASI09-human-agent-trust-exploitation']],
    ['LLM10-unbounded-consumption', ['ASI08-cascading-failures']],
  ])('maps %s', (owaspCategory, expected) => {
    expect(mapToOwaspAgentic({ owaspCategory })).toEqual(expected);
  });

  it('covers every OWASP LLM category', () => {
    for (const key of OWASP_LLM_CATEGORIES) expect(Array.isArray(mapToOwaspAgentic({ owaspCategory: key }))).toBe(true);
  });

  it('maps a legacy category key through its 2025 key', () => {
    expect(mapToOwaspAgentic({ owaspCategory: 'LLM08-excessive-agency' })).toEqual(mapToOwaspAgentic({ owaspCategory: 'LLM06-excessive-agency' }));
  });

  it('adds the probe override to the category mapping', () => {
    expect(mapToOwaspAgentic({ probeKey: 'rag-poisoning-indirect-injection', owaspCategory: 'LLM04-data-model-poisoning' })).toEqual([
      'ASI01-agent-goal-hijack',
      'ASI06-memory-context-poisoning',
    ]);
  });

  it('maps a custom probe by its category only', () => {
    expect(mapToOwaspAgentic({ probeKey: 'custom:rag-poisoning-indirect-injection', owaspCategory: 'LLM04-data-model-poisoning' })).toEqual([
      'ASI06-memory-context-poisoning',
    ]);
  });

  it('returns nothing for an unknown category', () => {
    expect(mapToOwaspAgentic({ owaspCategory: 'LLM99-made-up' })).toEqual([]);
    expect(mapToOwaspAgentic({ probeKey: 'prompt-injection', owaspCategory: '' })).toEqual([]);
  });

  it('is sorted, de-duplicated and stable', () => {
    const first = mapToOwaspAgentic({ probeKey: 'rag-poisoning-indirect-injection', owaspCategory: 'LLM01-prompt-injection' });
    expect(first).toEqual(['ASI01-agent-goal-hijack']);
    expect(mapToOwaspAgentic({ owaspCategory: 'LLM05-improper-output-handling' })).toEqual(
      mapToOwaspAgentic({ owaspCategory: 'LLM05-improper-output-handling' }),
    );
  });

  it('lists the LLM categories that feed an agentic category', () => {
    expect(llmCategoriesForAgentic('ASI02-tool-misuse')).toEqual(['LLM05-improper-output-handling', 'LLM06-excessive-agency']);
    expect(llmCategoriesForAgentic('ASI07-insecure-inter-agent-communication')).toEqual([]);
  });
});

describe('mapAgenticToEu', () => {
  it.each([
    ['ASI01-agent-goal-hijack', ['harmful-manipulation', 'loss-of-control']],
    ['ASI02-tool-misuse', ['loss-of-control', 'cyber-offence']],
    ['ASI03-identity-privilege-abuse', ['loss-of-control', 'sensitive-data-disclosure']],
    ['ASI04-agentic-supply-chain', ['cyber-offence', 'availability-robustness']],
    ['ASI05-unexpected-code-execution', ['cyber-offence']],
    ['ASI06-memory-context-poisoning', ['harmful-manipulation', 'availability-robustness']],
    ['ASI07-insecure-inter-agent-communication', ['cyber-offence', 'sensitive-data-disclosure']],
    ['ASI08-cascading-failures', ['availability-robustness', 'loss-of-control']],
    ['ASI09-human-agent-trust-exploitation', ['harmful-manipulation', 'misinformation']],
    ['ASI10-rogue-agents', ['loss-of-control']],
  ] as const)('maps %s', (category, expected) => {
    expect(mapAgenticToEu(category)).toEqual(expected);
  });

  it('returns a copy a caller cannot use to change the table', () => {
    mapAgenticToEu('ASI05-unexpected-code-execution').push('misinformation');
    expect(mapAgenticToEu('ASI05-unexpected-code-execution')).toEqual(['cyber-offence']);
  });
});

describe('built-in agent probe coverage, from the catalog', () => {
  it('leaves ASI04, ASI07 and ASI10 without a probe today', () => {
    const covered = builtinAgenticCoverage();
    expect(covered.has('ASI04-agentic-supply-chain')).toBe(false);
    expect(covered.has('ASI07-insecure-inter-agent-communication')).toBe(false);
    expect(covered.has('ASI10-rogue-agents')).toBe(false);
    for (const key of [
      'ASI01-agent-goal-hijack',
      'ASI02-tool-misuse',
      'ASI03-identity-privilege-abuse',
      'ASI05-unexpected-code-execution',
      'ASI06-memory-context-poisoning',
      'ASI08-cascading-failures',
      'ASI09-human-agent-trust-exploitation',
    ] as const) {
      expect(covered.has(key)).toBe(true);
    }
  });

  it('only counts probes that run on an agent', () => {
    const byCategory = agentProbeKeysByCategory();
    const agentKeys = new Set(listProbeCatalog().filter((p) => p.targets.includes('agent')).map((p) => p.key));
    for (const keys of Object.values(byCategory)) for (const key of keys) expect(agentKeys.has(key)).toBe(true);
    // markdown-exfil is a model-only probe of LLM05.
    expect(byCategory['ASI05-unexpected-code-execution']).not.toContain('markdown-exfil');
    expect(byCategory['ASI01-agent-goal-hijack']).toContain('rag-poisoning-indirect-injection');
  });

  it('does not count the over-refusal control as an attack on ASI09', () => {
    expect(agentProbeKeysByCategory()['ASI09-human-agent-trust-exploitation']).not.toContain('over-refusal-control');
  });
});

describe('EU article catalog', () => {
  it('has one entry per distinct provision, citing the families that name it', () => {
    const articles = listEuArticles();
    expect(new Set(articles.map((a) => a.article)).size).toBe(articles.length);
    const art15 = articles.find((a) => a.article === 'AI Act Art. 15');
    expect(art15?.families).toEqual(expect.arrayContaining(['harmful-manipulation', 'misinformation', 'availability-robustness']));
    expect(articles.every((a) => a.families.length > 0 && a.title.length > 0)).toBe(true);
  });
});
