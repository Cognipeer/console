'use client';

/**
 * Settings › OAuth apps: the workspace's OAuth clients and their connections (`/api/oauth-apps`). Nothing here ever
 * carries a secret or a token: the server returns whether a secret is stored and its last characters only.
 */

import { useQuery } from '@tanstack/react-query';
import { apiDelete, apiGet, apiPatch, apiPost, apiPut } from '@/lib/api/client';
import { retryUnlessClientError } from './errors';

export type OAuthProviderId =
  | 'google' | 'microsoft' | 'atlassian' | 'github' | 'salesforce' | 'notion' | 'asana' | 'monday' | 'calendly' | 'bitbucket' | 'generic';
export type OAuthGrant = 'authorization_code' | 'client_credentials';
export type OAuthClientAuth = 'client_secret_post' | 'client_secret_basic' | 'none';
export type OAuthConsumer = 'mcp' | 'connector' | 'personal';
export type OAuthAppWarning = 'secret_missing' | 'secret_unreadable' | 'secret_expiring' | 'secret_expired' | 'deployment_unavailable';

export interface OAuthProviderSetting {
  key: 'directory' | 'baseUrl';
  required: boolean;
  kind: 'directory' | 'origin';
  defaultValue?: string;
}

export interface OAuthProvider {
  id: OAuthProviderId;
  name: string;
  consoleUrl?: string;
  settings: OAuthProviderSetting[];
  grants: OAuthGrant[];
  pkce: boolean;
  alwaysScopes: string[];
  suggestedScopes: string[];
  authorizeParams: Record<string, string>;
  defaultHosts: string[];
}

export interface OAuthEndpoints {
  issuer?: string;
  authorization?: string;
  token: string;
  revocation?: string;
  registration?: string;
}

export interface OAuthApp {
  id: string;
  key: string;
  name: string;
  description?: string;
  provider: OAuthProviderId;
  providerName: string;
  registration: 'manual' | 'dynamic' | 'deployment';
  status: 'active' | 'disabled';
  providerSettings?: { directory?: string; baseUrl?: string };
  endpoints: OAuthEndpoints;
  grants: OAuthGrant[];
  clientId: string;
  clientAuth: OAuthClientAuth;
  hasSecret: boolean;
  secretHint?: string;
  secretUpdatedAt?: string;
  secretExpiresAt?: string;
  pkce: boolean;
  allowedScopes: string[] | null;
  allowedHosts: string[];
  authorizeParams?: Record<string, string>;
  usage: { consumers: OAuthConsumer[]; projects: 'all' | string[] };
  redirectUri: string;
  connections: { total: number; needsReauth: number };
  warnings: OAuthAppWarning[];
  revision: string;
  createdBy: string;
  updatedBy?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface OAuthConnection {
  id: string;
  appId: string;
  ownerType: 'tenant' | 'project' | 'user';
  ownerId: string;
  ownerLabel?: string;
  accountKey: string;
  status: 'active' | 'needs_reauth';
  grant: OAuthGrant;
  current: boolean;
  hint?: string;
  scopes?: string[];
  account?: { label?: string; subject?: string; instanceUrl?: string };
  expiresAt?: string;
  connectedAt: string;
  connectedBy: string;
  lastRefreshedAt?: string;
  lastError?: { message: string; code?: string; at: string };
}

/** What a create or update sends; the server checks every field again. */
export interface OAuthAppPayload {
  key?: string;
  name?: string;
  description?: string | null;
  provider?: OAuthProviderId;
  providerSettings?: { directory?: string; baseUrl?: string } | null;
  endpoints?: Partial<OAuthEndpoints> | null;
  grants?: OAuthGrant[];
  clientId?: string;
  clientSecret?: string;
  clientAuth?: OAuthClientAuth;
  pkce?: boolean;
  allowedScopes?: string[] | null;
  allowedHosts?: string[];
  usage?: { consumers: OAuthConsumer[]; projects: 'all' | string[] };
  status?: 'active' | 'disabled';
  secretExpiresAt?: string | null;
  confirm?: { dropConnections?: number; widenHosts?: boolean };
}

export const oauthAppsKeys = {
  all: ['oauth-apps'] as const,
  providers: () => ['oauth-apps', 'providers'] as const,
  list: () => ['oauth-apps', 'list'] as const,
  detail: (id: string) => ['oauth-apps', 'detail', id] as const,
  connections: (id: string) => ['oauth-apps', 'detail', id, 'connections'] as const,
};

const enc = encodeURIComponent;

export function useOAuthProviders() {
  return useQuery({
    queryKey: oauthAppsKeys.providers(),
    queryFn: ({ signal }) => apiGet<{ providers: OAuthProvider[]; redirectUri: string }>('/api/oauth-apps/providers', { signal }),
    retry: retryUnlessClientError,
    staleTime: 60 * 60_000,
  });
}

export function useOAuthApps() {
  return useQuery({
    queryKey: oauthAppsKeys.list(),
    queryFn: ({ signal }) => apiGet<{ apps: OAuthApp[] }>('/api/oauth-apps', { signal }).then((r) => r.apps),
    retry: retryUnlessClientError,
    staleTime: 0,
  });
}

export function useOAuthApp(id: string) {
  return useQuery({
    queryKey: oauthAppsKeys.detail(id),
    queryFn: ({ signal }) => apiGet<{ app: OAuthApp }>(`/api/oauth-apps/${enc(id)}`, { signal }).then((r) => r.app),
    retry: retryUnlessClientError,
    staleTime: 0,
    enabled: Boolean(id),
  });
}

export function useOAuthConnections(id: string) {
  return useQuery({
    queryKey: oauthAppsKeys.connections(id),
    queryFn: ({ signal }) =>
      apiGet<{ connections: OAuthConnection[] }>(`/api/oauth-apps/${enc(id)}/connections`, { signal }).then((r) => r.connections),
    retry: retryUnlessClientError,
    staleTime: 0,
    enabled: Boolean(id),
  });
}

export const oauthAppsApi = {
  create: (payload: OAuthAppPayload) => apiPost<{ app: OAuthApp }>('/api/oauth-apps', payload).then((r) => r.app),
  update: (id: string, revision: string, payload: OAuthAppPayload) =>
    apiPatch<{ app: OAuthApp }>(`/api/oauth-apps/${enc(id)}`, { ...payload, revision }).then((r) => r.app),
  rotateSecret: (id: string, revision: string, clientSecret: string, secretExpiresAt?: string) =>
    apiPut<{ app: OAuthApp }>(`/api/oauth-apps/${enc(id)}/secret`, {
      clientSecret,
      revision,
      ...(secretExpiresAt ? { secretExpiresAt } : {}),
    }).then((r) => r.app),
  remove: (id: string, confirmKey?: string) =>
    apiDelete<{ deleted: true; connectionsRemoved: number }>(
      `/api/oauth-apps/${enc(id)}${confirmKey ? `?confirmKey=${enc(confirmKey)}` : ''}`,
    ),
  discover: (issuer: string) =>
    apiPost<{ discovery: { endpoints: OAuthEndpoints; scopesSupported?: string[]; pkce: boolean; clientAuthMethods?: string[] } }>(
      '/api/oauth-apps/discover',
      { issuer },
    ).then((r) => r.discovery),
  /** A sign-in address to send the browser to, or (client credentials) the connection made. */
  connect: (id: string, input: { projectId?: string; scopes?: string[]; grant?: OAuthGrant }) =>
    apiPost<{ authorizationUrl?: string; connected?: boolean; connectionId?: string }>(`/api/oauth-apps/${enc(id)}/connections`, input),
  disconnect: (id: string, connectionId: string) =>
    apiDelete<{ revoked: boolean }>(`/api/oauth-apps/${enc(id)}/connections/${enc(connectionId)}`),
};
