/**
 * The OAuth form of a remote MCP server (McpOAuthFields): the server signs in with a workspace OAuth app, or a client
 * is registered for it when it is saved; no client, secret or endpoint is typed here. What "Discover from the server"
 * fills in, and which apps are offered.
 */
import { describe, expect, it } from 'vitest';
import {
  EMPTY_MCP_OAUTH_VALUES,
  appChoicesFor,
  appFitsUrl,
  connectionModeOptions,
  mcpOAuthBodyOf,
  mcpOAuthErrors,
  mcpOAuthValuesFrom,
  withDiscovery,
  type DiscoveryAnswer,
  type McpOAuthAppChoice,
} from '@/components/mcp/McpOAuthFields';

const found: DiscoveryAnswer = {
  issuer: 'https://auth.example.test',
  authorizationEndpoint: 'https://auth.example.test/authorize',
  tokenEndpoint: 'https://auth.example.test/token',
  revocationEndpoint: 'https://auth.example.test/revoke',
  registrationEndpoint: 'https://auth.example.test/register',
  scopes: ['mcp_api', 'refresh_token'],
  resource: 'https://mcp.example.test/mcp',
  clientAuth: 'client_secret_basic',
  dynamicRegistration: true,
  grantTypes: ['authorization_code', 'refresh_token'],
  discoveredAt: '2026-11-16T10:00:00.000Z',
};

const choice = (over: Partial<McpOAuthAppChoice>): McpOAuthAppChoice => ({
  id: 'app-1', name: 'Salesforce', providerName: 'Salesforce', registration: 'manual', grants: ['authorization_code'],
  allowedHosts: ['*.salesforce.com'], allowedScopes: null, ...over,
});

describe('McpOAuthFields', () => {
  it('starts with no app chosen, and asks for one (or a registration) before saving', () => {
    expect(mcpOAuthBodyOf(EMPTY_MCP_OAUTH_VALUES)).toEqual({ grant: 'authorization_code' });
    const t = (key: string) => key;
    expect(mcpOAuthErrors(EMPTY_MCP_OAUTH_VALUES, t)).toEqual({ appId: 'fields.required.app' });
    expect(mcpOAuthErrors({ ...EMPTY_MCP_OAUTH_VALUES, appId: 'app-1' }, t)).toEqual({});
    expect(mcpOAuthErrors({ ...EMPTY_MCP_OAUTH_VALUES, register: true }, t)).toEqual({});
  });

  it('sends the chosen app, or a registration, never both and never a client', () => {
    expect(mcpOAuthBodyOf({ ...EMPTY_MCP_OAUTH_VALUES, appId: 'app-1', scopes: 'api  refresh_token', resource: ' https://mcp.example.test/mcp ' }))
      .toEqual({ grant: 'authorization_code', appId: 'app-1', scopes: ['api', 'refresh_token'], resource: 'https://mcp.example.test/mcp' });
    expect(mcpOAuthBodyOf({ ...EMPTY_MCP_OAUTH_VALUES, appId: 'app-1', register: true })).toEqual({ grant: 'authorization_code', register: true });
  });

  it('reads a stored config back: the app, scopes and resource; an old client in it is not carried', () => {
    const values = mcpOAuthValuesFrom({ grant: 'authorization_code', appId: 'app-1', scopes: ['api'], resource: 'https://r.example.test', clientId: 'c', tokenEndpoint: 'https://t.example.test' });
    expect(values).toEqual({ ...EMPTY_MCP_OAUTH_VALUES, appId: 'app-1', scopes: 'api', resource: 'https://r.example.test' });
    expect(mcpOAuthBodyOf(values)).toEqual({ grant: 'authorization_code', appId: 'app-1', scopes: ['api'], resource: 'https://r.example.test' });
  });

  it('fills the scopes and resource discovery found, and registers a client when no app is chosen and the server offers it', () => {
    expect(withDiscovery(EMPTY_MCP_OAUTH_VALUES, found)).toEqual({
      ...EMPTY_MCP_OAUTH_VALUES, register: true, scopes: 'mcp_api refresh_token', resource: found.resource,
    });
    // A chosen app stays chosen; what the administrator typed is kept.
    const typed = { ...EMPTY_MCP_OAUTH_VALUES, appId: 'app-1', scopes: 'api', resource: 'https://typed.example.test' };
    expect(withDiscovery(typed, found)).toEqual(typed);
  });

  it('prefers a workspace app that serves this server to registering a client', () => {
    const fitting = [choice({ id: 'mine', allowedHosts: ['mcp.example.test'] })];
    // One app fits: it is chosen, and no client is registered although the server offers it.
    expect(withDiscovery(EMPTY_MCP_OAUTH_VALUES, found, fitting)).toMatchObject({ appId: 'mine', register: false });
    // Several fit: the administrator chooses; nothing is registered behind their back.
    expect(withDiscovery(EMPTY_MCP_OAUTH_VALUES, found, [...fitting, choice({ id: 'other', allowedHosts: ['*.example.test'] })]))
      .toMatchObject({ appId: '', register: false });
    // Only apps of the other grant, or automatic ones, fit: a client is registered as before.
    expect(withDiscovery(EMPTY_MCP_OAUTH_VALUES, found, [choice({ id: 'machine', grants: ['client_credentials'] }), choice({ id: 'auto', registration: 'dynamic' })]))
      .toMatchObject({ appId: '', register: true });
    // A choice already made stays.
    expect(withDiscovery({ ...EMPTY_MCP_OAUTH_VALUES, register: true }, found, fitting)).toMatchObject({ appId: '', register: true });
  });

  it('tells which apps may send their tokens to the server, by the same host rule as the server', () => {
    const app = (allowedHosts: string[]) => ({ allowedHosts });
    expect(appFitsUrl(app(['mcp.linear.app']), 'https://mcp.linear.app/mcp')).toBe(true);
    expect(appFitsUrl(app(['*.salesforce.com']), 'https://acme.my.salesforce.com/mcp')).toBe(false); // one label only
    expect(appFitsUrl(app(['*.salesforce.com']), 'https://acme.salesforce.com/mcp')).toBe(true);
    expect(appFitsUrl(app(['*.salesforce.com']), 'https://salesforce.com/mcp')).toBe(false);
    expect(appFitsUrl(app(['mcp.example.test']), 'https://MCP.Example.Test/mcp')).toBe(true);
    expect(appFitsUrl(app(['mcp.example.test']), 'not a url')).toBeNull();
    expect(appFitsUrl(app(['mcp.example.test']), '')).toBeNull();
  });

  it('follows the server when it supports only the other grant, and registers nothing without a registration endpoint', () => {
    const machine = withDiscovery(EMPTY_MCP_OAUTH_VALUES, { ...found, grantTypes: ['client_credentials'], dynamicRegistration: false, registrationEndpoint: undefined });
    expect(machine.grant).toBe('client_credentials');
    expect(machine.register).toBe(false);
  });

  it('offers the workspace apps with the grant chosen, and of the automatic ones only the one this server uses', () => {
    const apps = [
      choice({ id: 'sf' }),
      choice({ id: 'machine', grants: ['client_credentials'] }),
      choice({ id: 'auto-mine', registration: 'dynamic' }),
      choice({ id: 'auto-other', registration: 'dynamic' }),
    ];
    expect(appChoicesFor(apps, { grant: 'authorization_code', appId: '' }).map((a) => a.id)).toEqual(['sf']);
    expect(appChoicesFor(apps, { grant: 'client_credentials', appId: '' }).map((a) => a.id)).toEqual(['machine']);
    expect(appChoicesFor(apps, { grant: 'authorization_code', appId: 'auto-mine' }).map((a) => a.id)).toEqual(['sf', 'auto-mine']);
  });
});

describe('whose account a server uses', () => {
  it('reads the stored mode back, and an unknown or absent one as "the deployment default"', () => {
    expect(mcpOAuthValuesFrom({ grant: 'authorization_code', connectionMode: 'user' }).connectionMode).toBe('user');
    expect(mcpOAuthValuesFrom({ grant: 'authorization_code', connectionMode: 'user_then_tenant' }).connectionMode).toBe('user_then_tenant');
    expect(mcpOAuthValuesFrom({ grant: 'authorization_code', connectionMode: 'everyone' }).connectionMode).toBe('');
    expect(mcpOAuthValuesFrom({ grant: 'authorization_code' }).connectionMode).toBe('');
  });

  it('sends a chosen mode for the authorization code grant only, and nothing for the deployment default', () => {
    expect(mcpOAuthBodyOf({ ...EMPTY_MCP_OAUTH_VALUES, connectionMode: 'user' })).toMatchObject({ connectionMode: 'user' });
    expect(mcpOAuthBodyOf({ ...EMPTY_MCP_OAUTH_VALUES, connectionMode: '' })).not.toHaveProperty('connectionMode');
    // A client-credentials client acts as itself: the server refuses any mode but the shared one.
    expect(mcpOAuthBodyOf({ ...EMPTY_MCP_OAUTH_VALUES, grant: 'client_credentials', connectionMode: 'user' })).not.toHaveProperty('connectionMode');
  });

  it('offers "own, else shared" only where the deployment allows it, or where the server already has it', () => {
    expect(connectionModeOptions('', false)).toEqual(['tenant', 'user']);
    expect(connectionModeOptions('', undefined)).toEqual(['tenant', 'user']);
    expect(connectionModeOptions('', true)).toEqual(['tenant', 'user', 'user_then_tenant']);
    expect(connectionModeOptions('user_then_tenant', false)).toEqual(['tenant', 'user', 'user_then_tenant']);
  });
});
