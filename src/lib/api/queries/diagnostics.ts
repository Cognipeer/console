'use client';

/**
 * React Query hooks of Settings › Diagnostics.
 *
 * - `/api/diagnostics/modules` answers on every deployment: the workspace's module matrix, plus the deployment mode
 *   the page uses to decide whether to ask for the installation report.
 * - `/api/diagnostics/report` answers on a self-hosted deployment only (404 on a hosted one).
 * - The support bundle is the report as a file; downloading it is audited by the server.
 */

import { useQuery } from '@tanstack/react-query';
import { apiGet, apiPost } from '@/lib/api/client';
import { bundleFileName, serializeBundle } from '@/lib/diagnostics/bundle';
import type { LiveCheckRun, LiveCheckScope } from '@/lib/diagnostics/liveChecks';
import type { ModuleMatrix } from '@/lib/diagnostics/moduleMatrix';
import type { DiagnosticsReport } from '@/lib/diagnostics/report';
import { saveBlob } from '@/components/files/shared/saveBlob';
import { retryUnlessClientError } from './errors';

export type DiagnosticsModulesResponse = ModuleMatrix & { deployment: { mode: 'saas' | 'onprem' } };

export const diagnosticsKeys = {
  all: ['diagnostics'] as const,
  modules: () => ['diagnostics', 'modules'] as const,
  report: () => ['diagnostics', 'report'] as const,
};

export function useDiagnosticsModules() {
  return useQuery({
    queryKey: diagnosticsKeys.modules(),
    queryFn: ({ signal }) => apiGet<DiagnosticsModulesResponse>('/api/diagnostics/modules', { signal }),
    retry: retryUnlessClientError,
    staleTime: 0,
  });
}

export function useDiagnosticsReport(enabled: boolean) {
  return useQuery({
    queryKey: diagnosticsKeys.report(),
    queryFn: ({ signal }) => apiGet<DiagnosticsReport>('/api/diagnostics/report', { signal }),
    enabled,
    retry: retryUnlessClientError,
    staleTime: 0,
  });
}

/**
 * "Test now": runs the live checks of one scope (the workspace's own integrations, or the installation on a
 * self-hosted deployment). The server limits runs per workspace and audits each one; a 429 carries the seconds to
 * wait in `retryAfterSeconds`.
 */
export function runDiagnosticsChecks(scope: LiveCheckScope): Promise<LiveCheckRun> {
  return apiPost<LiveCheckRun>('/api/diagnostics/checks', { scope });
}

/** Asks the server for a fresh bundle (the download is audited there) and saves it under its bundle name. */
export async function downloadDiagnosticsBundle(): Promise<string> {
  const report = await apiGet<DiagnosticsReport>('/api/diagnostics/bundle');
  const fileName = bundleFileName(report);
  saveBlob(new Blob([serializeBundle(report)], { type: 'application/json' }), fileName);
  return fileName;
}
