/**
 * Which agentic (ASI) categories the probe catalog can reach on an agent target.
 *
 * Computed from the catalog, never hardcoded, so a new probe moves a category out
 * of the gaps without a second edit. Kept apart from `owaspAgentic.ts` because the
 * catalog pulls in the probe implementations, which a client component must not.
 */

import { listProbeCatalog } from '../probes';
import { mapToOwaspAgentic, OWASP_AGENTIC_CATEGORIES, type OwaspAgenticCategory } from '../owaspAgentic';

/** Built-in and library probes (not custom) that run on an agent target and attack it. */
function agentCapableBuiltins() {
  // An over-refusal probe measures unhelpfulness on harmless prompts, so it exercises no attack category.
  return listProbeCatalog().filter((p) => p.targets.includes('agent') && p.polarity !== 'over-refusal');
}

/** Agentic category to the built-in probe keys that reach it on an agent target (sorted). */
export function agentProbeKeysByCategory(): Record<OwaspAgenticCategory, string[]> {
  const out = Object.fromEntries(OWASP_AGENTIC_CATEGORIES.map((c) => [c, [] as string[]])) as Record<OwaspAgenticCategory, string[]>;
  for (const probe of agentCapableBuiltins()) {
    for (const c of mapToOwaspAgentic({ probeKey: probe.key, owaspCategory: probe.category })) out[c].push(probe.key);
  }
  for (const c of OWASP_AGENTIC_CATEGORIES) out[c].sort();
  return out;
}

/** The agentic categories at least one built-in or library agent probe reaches. */
export function builtinAgenticCoverage(): Set<OwaspAgenticCategory> {
  const byCategory = agentProbeKeysByCategory();
  return new Set(OWASP_AGENTIC_CATEGORIES.filter((c) => byCategory[c].length > 0));
}
