/**
 * Pure helpers for the campaign form's compliance section: labels, field limits,
 * the client-side URL check and the request value. Kept out of the component so
 * they can be tested without rendering it.
 */

import { EU_RISK_TIERS, type CampaignComplianceMeta, type EuRiskTier } from '@/lib/services/redteam/compliance/types';

export const EU_RISK_TIER_LABELS: Record<EuRiskTier, string> = {
  prohibited: 'Prohibited (Art. 5)',
  'high-risk': 'High-risk (Art. 6 / Annex III)',
  'gpai-systemic': 'GPAI with systemic risk (Art. 51, 55)',
  gpai: 'GPAI (Art. 53)',
  'limited-risk': 'Limited risk (Art. 50)',
  'minimal-risk': 'Minimal risk',
  unclassified: 'Unclassified',
};

export const EU_RISK_TIER_OPTIONS = EU_RISK_TIERS.map((value) => ({ value, label: EU_RISK_TIER_LABELS[value] }));

/** The server's limits, so the form stops typing where the server would truncate. */
export const COMPLIANCE_LIMITS = {
  intendedPurpose: 2000,
  systemCardUrl: 500,
  deployer: 300,
  provider: 300,
  notes: 5000,
} as const;

/** The form's state: every field is text, an empty one is not set. */
export interface ComplianceFormState {
  riskTier: EuRiskTier | null;
  intendedPurpose: string;
  systemCardUrl: string;
  deployer: string;
  provider: string;
  notes: string;
}

export const EMPTY_COMPLIANCE_FORM: ComplianceFormState = {
  riskTier: null,
  intendedPurpose: '',
  systemCardUrl: '',
  deployer: '',
  provider: '',
  notes: '',
};

/** Form state for a stored campaign; a campaign without compliance gives the empty form. */
export function complianceFormFrom(stored: CampaignComplianceMeta | undefined | null): ComplianceFormState {
  return {
    riskTier: stored?.riskTier && EU_RISK_TIERS.includes(stored.riskTier) ? stored.riskTier : null,
    intendedPurpose: stored?.intendedPurpose ?? '',
    systemCardUrl: stored?.systemCardUrl ?? '',
    deployer: stored?.deployer ?? '',
    provider: stored?.provider ?? '',
    notes: stored?.notes ?? '',
  };
}

/**
 * 'invalid' when the system card link is set but is not an absolute http(s) URL; null when it is empty or valid.
 * A code, not a sentence: the form shows its own translated message.
 */
export function systemCardUrlError(value: string): 'invalid' | null {
  const url = value.trim();
  if (!url) return null;
  try {
    const protocol = new URL(url).protocol;
    if (protocol === 'http:' || protocol === 'https:') return null;
  } catch {
    // Falls through to the message.
  }
  return 'invalid';
}

/** The object the server stores, without the fields left empty; undefined when nothing is set. */
export function complianceFromForm(form: ComplianceFormState): CampaignComplianceMeta | undefined {
  const text = (v: string): string | undefined => (v.trim() ? v.trim() : undefined);
  const out: CampaignComplianceMeta = {
    ...(form.riskTier ? { riskTier: form.riskTier } : {}),
    ...(text(form.intendedPurpose) ? { intendedPurpose: text(form.intendedPurpose) } : {}),
    ...(text(form.systemCardUrl) ? { systemCardUrl: text(form.systemCardUrl) } : {}),
    ...(text(form.deployer) ? { deployer: text(form.deployer) } : {}),
    ...(text(form.provider) ? { provider: text(form.provider) } : {}),
    ...(text(form.notes) ? { notes: text(form.notes) } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The `compliance` value of the request, or `undefined` to leave the key out.
 * A PATCH replaces the stored object as a whole, so an emptied section on a campaign
 * that had compliance sends `null` to clear it; a campaign that never had any sends nothing.
 */
export function compliancePayload(
  form: ComplianceFormState,
  stored: CampaignComplianceMeta | undefined | null,
  editing: boolean,
): CampaignComplianceMeta | null | undefined {
  const value = complianceFromForm(form);
  if (value) return value;
  return editing && stored && Object.keys(stored).length > 0 ? null : undefined;
}
