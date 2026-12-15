/**
 * The calls of the "Trusted workloads" section of an API token: read, save and remove which issuer's workload
 * authorization grants are exchanged for this token's access (`/api/tokens/:id/workload-trust`).
 */

import { ApiError, apiDelete, apiGet, apiPut } from '@/lib/api/client';

export type WorkloadTrustKeySource = 'discovery' | 'jwks_url' | 'pem';
export type WorkloadTrustAlgorithm = 'ES256' | 'RS256';

export interface WorkloadTrustView {
  enabled: boolean;
  issuer: string;
  keys: { source: WorkloadTrustKeySource; jwksUrl?: string; pem?: string };
  algorithms: WorkloadTrustAlgorithm[];
  tenant?: string;
  audTenant?: string;
  subjects: string[];
  allowAnyAgent?: boolean;
  scopes: string[];
  accessTokenLifetimeSeconds: number;
  maxGrantLifetimeSeconds: number;
  clockSkewSeconds: number;
  requireSingleUse: boolean;
  updatedAt?: string;
}

export interface WorkloadAuthorizationServerInfo {
  issuer: string;
  tokenEndpoint: string;
  metadataUrl: string;
  mcpUrlTemplate: string;
  clientApiBaseUrl: string;
}

export interface WorkloadTrustState {
  workloadTrust: WorkloadTrustView | null;
  pinned: boolean;
  authorizationServer: WorkloadAuthorizationServerInfo | null;
}

export class WorkloadTrustApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  constructor(status: number, message: string, code: string | null) {
    super(message);
    this.name = 'WorkloadTrustApiError';
    this.status = status;
    this.code = code;
  }
}

function asObject(body: unknown): Record<string, unknown> {
  return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}

function failure(error: unknown): unknown {
  if (!(error instanceof ApiError)) return error;
  const body = asObject(error.payload);
  const problems = Array.isArray(body.problems) ? (body.problems as unknown[]) : [];
  const first = asObject(problems[0]);
  const message = typeof first.message === 'string'
    ? first.message
    : typeof body.error === 'string' ? body.error : `HTTP ${error.status}`;
  return new WorkloadTrustApiError(error.status, message, typeof body.code === 'string' ? body.code : null);
}

function parseState(body: Record<string, unknown>): WorkloadTrustState {
  const trust = body.workloadTrust && typeof body.workloadTrust === 'object' ? (body.workloadTrust as WorkloadTrustView) : null;
  const server = body.authorizationServer && typeof body.authorizationServer === 'object'
    ? (body.authorizationServer as WorkloadAuthorizationServerInfo)
    : null;
  return { workloadTrust: trust, pinned: body.pinned === true, authorizationServer: server };
}

const url = (tokenId: string): string => `/api/tokens/${encodeURIComponent(tokenId)}/workload-trust`;

export const workloadTrustApi = {
  async get(tokenId: string, signal?: AbortSignal): Promise<WorkloadTrustState> {
    try {
      return parseState(asObject(await apiGet<unknown>(url(tokenId), { signal })));
    } catch (error) {
      throw failure(error);
    }
  },

  async save(tokenId: string, payload: Record<string, unknown>): Promise<WorkloadTrustState> {
    try {
      return parseState(asObject(await apiPut<unknown>(url(tokenId), payload)));
    } catch (error) {
      throw failure(error);
    }
  },

  async remove(tokenId: string): Promise<void> {
    try {
      await apiDelete<unknown>(url(tokenId));
    } catch (error) {
      throw failure(error);
    }
  },
};
