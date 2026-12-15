/**
 * Fetching for the Red Team compliance page, kept out of the component so the rule that decides what
 * a failure means is testable: only the report decides whether the page is in its error state. The
 * mapping legend only adds the built-in probe names, so a failed or malformed mapping response just
 * leaves the legend out and never discards a report that did load.
 */

import type { EuComplianceReport } from '@/lib/services/redteam/compliance/types';
import type { ComplianceMappingView } from './complianceView';

export interface ComplianceData {
  report: EuComplianceReport | null;
  mapping: ComplianceMappingView | null;
  /** True when the report itself could not be loaded. */
  reportFailed: boolean;
}

export async function loadComplianceData(fetchImpl: typeof fetch = fetch): Promise<ComplianceData> {
  const reportRequest = (async () => {
    const res = await fetchImpl('/api/redteam/compliance/report', { cache: 'no-store' });
    if (!res.ok) throw new Error(`report ${res.status}`);
    return ((await res.json()) as { report?: EuComplianceReport }).report ?? null;
  })();
  const mappingRequest = (async (): Promise<ComplianceMappingView | null> => {
    const res = await fetchImpl('/api/redteam/compliance/mapping', { cache: 'no-store' });
    if (!res.ok) return null;
    const body: unknown = await res.json();
    return body && typeof body === 'object' ? (body as ComplianceMappingView) : null;
  })();

  const [report, mapping] = await Promise.allSettled([reportRequest, mappingRequest]);
  return {
    report: report.status === 'fulfilled' ? report.value : null,
    mapping: mapping.status === 'fulfilled' ? mapping.value : null,
    reportFailed: report.status === 'rejected',
  };
}
