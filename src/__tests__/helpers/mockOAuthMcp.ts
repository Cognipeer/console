/**
 * A local OAuth authorization server and a Streamable-HTTP MCP server it protects, for the MCP OAuth tests. Every
 * token is made up here; nothing leaves the machine. Callers set OUTBOUND_HTTP_BLOCK_PRIVATE_NETWORK=false before
 * importing the code under test (the servers listen on 127.0.0.1).
 *
 * Authorization server: `/authorize` is not served (the tests take the code from `issueCode`), `/token` takes
 * authorization_code (with PKCE S256), refresh_token (optionally rotating it) and client_credentials, `/revoke`
 * records what it was sent, and the metadata documents (RFC 8414, RFC 9728) are published.
 * MCP server: `/mcp` answers `initialize`, `tools/list` and `tools/call` for a valid bearer token, 401 with a
 * `WWW-Authenticate` challenge otherwise.
 */
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface MockOAuthOptions {
  /** `expires_in` of new access tokens; null: none is sent. */
  expiresIn: number | null;
  /** Access tokens are JWTs carrying `exp` (now + jwtLifetimeSec). */
  jwtAccessTokens: boolean;
  jwtLifetimeSec: number;
  /** A refresh answers with a new refresh token (and the old one stops working). */
  rotateRefreshTokens: boolean;
  /** A refresh answers without any refresh token (the client keeps the one it has). */
  omitRefreshTokenOnRefresh: boolean;
  /** The token endpoint answers 503. */
  tokenEndpointDown: boolean;
  /** The MCP server answers 500 quoting the bearer token it was sent. */
  mcpEchoTokenInError: boolean;
  /** The MCP server refuses every token with 401 (a token the authorization server still thinks valid). */
  mcpRejectAll: boolean;
  /** `/revoke` answers only after this long (a slow revocation endpoint). */
  revokeDelayMs: number;
  /** `/token` answers only after this long (a slow token endpoint), read when the request arrives. */
  tokenDelayMs: number;
  /** `/register` answers only once this settles (a registration held in flight), read when the request arrives. */
  registerHold: Promise<void> | null;
  /** `tools/list` answers only once this settles (a listing held in flight), read when the request arrives. */
  toolsListHold: Promise<void> | null;
  /** The `scope` a refresh answer grants (a narrower grant than the sign-in's); null: the usual one. */
  refreshScope: string | null;
}

const DEFAULTS: MockOAuthOptions = {
  expiresIn: 3600,
  jwtAccessTokens: false,
  jwtLifetimeSec: 3600,
  rotateRefreshTokens: false,
  omitRefreshTokenOnRefresh: false,
  tokenEndpointDown: false,
  mcpEchoTokenInError: false,
  mcpRejectAll: false,
  revokeDelayMs: 0,
  tokenDelayMs: 0,
  registerHold: null,
  toolsListHold: null,
  refreshScope: null,
};

export const MOCK_CLIENT_ID = 'mock-client-id';
export const MOCK_CLIENT_SECRET = 'mock-client-secret-value';

const b64url = (value: string | Buffer) => Buffer.from(value).toString('base64url');

export interface MockOAuthMcp {
  baseUrl: string;
  mcpUrl: string;
  tokenUrl: string;
  authorizeUrl: string;
  revokeUrl: string;
  options: MockOAuthOptions;
  /** Every request the token endpoint got (form fields; secrets included, the test owns them). */
  tokenRequests: Array<Record<string, string>>;
  revocations: Array<Record<string, string>>;
  /** Client ids `/register` was asked for, in order (each registration gets its own: `mock-registered-client-<n>`). */
  registrations: string[];
  /** Authorization headers the MCP server saw, in order. */
  mcpAuthorizations: string[];
  mcpMethods: string[];
  /** Valid access tokens / refresh tokens right now. */
  accessTokens: Set<string>;
  refreshTokens: Set<string>;
  /** A code for a sign-in with this PKCE challenge, as `/authorize` would redirect with. */
  issueCode(challenge: string, redirectUri: string): string;
  /** Ends an access token early (the MCP server refuses it; its `exp` still says it is good). */
  invalidateAccessToken(token: string): void;
  /** Revokes every refresh token (a password change, an admin revoking the app). */
  revokeAllRefreshTokens(): void;
  reset(options?: Partial<MockOAuthOptions>): void;
  close(): Promise<void>;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => resolve(body));
  });
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

export async function startMockOAuthMcp(initial: Partial<MockOAuthOptions> = {}): Promise<MockOAuthMcp> {
  let counter = 0;
  const codes = new Map<string, { challenge: string; redirectUri: string }>();
  const state: Omit<MockOAuthMcp, 'baseUrl' | 'mcpUrl' | 'tokenUrl' | 'authorizeUrl' | 'revokeUrl' | 'issueCode' | 'invalidateAccessToken' | 'revokeAllRefreshTokens' | 'reset' | 'close'> = {
    options: { ...DEFAULTS, ...initial },
    tokenRequests: [],
    revocations: [],
    registrations: [],
    mcpAuthorizations: [],
    mcpMethods: [],
    accessTokens: new Set(),
    refreshTokens: new Set(),
  };
  let baseUrl = '';

  const newAccessToken = () => {
    counter += 1;
    if (!state.options.jwtAccessTokens) return `mock-access-token-${counter}-${'x'.repeat(16)}`;
    const header = b64url(JSON.stringify({ alg: 'none', typ: 'JWT' }));
    const claims = b64url(JSON.stringify({ sub: 'mock-user', n: counter, exp: Math.floor(Date.now() / 1000) + state.options.jwtLifetimeSec }));
    return `${header}.${claims}.${b64url('mock-signature')}`;
  };
  const newRefreshToken = () => {
    counter += 1;
    return `mock-refresh-token-${counter}-${'y'.repeat(16)}`;
  };
  const tokenAnswer = (withRefresh: boolean) => {
    const accessToken = newAccessToken();
    state.accessTokens.add(accessToken);
    const refreshToken = withRefresh ? newRefreshToken() : undefined;
    if (refreshToken) state.refreshTokens.add(refreshToken);
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      ...(state.options.expiresIn !== null ? { expires_in: state.options.expiresIn } : {}),
      ...(refreshToken ? { refresh_token: refreshToken } : {}),
      scope: 'mcp_api refresh_token',
      instance_url: 'https://acme.my.salesforce.example',
      id: 'https://login.salesforce.example/id/00Dxx0000000001/005xx0000000001',
    };
  };

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', baseUrl);
    const body = await readBody(req);
    if (url.pathname === '/.well-known/oauth-protected-resource/mcp' || url.pathname === '/.well-known/oauth-protected-resource') {
      return send(res, 200, { resource: `${baseUrl}/mcp`, authorization_servers: [baseUrl], scopes_supported: ['mcp_api', 'refresh_token'] });
    }
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return send(res, 200, {
        issuer: baseUrl,
        authorization_endpoint: `${baseUrl}/authorize`,
        token_endpoint: `${baseUrl}/token`,
        revocation_endpoint: `${baseUrl}/revoke`,
        registration_endpoint: `${baseUrl}/register`,
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic', 'none'],
        grant_types_supported: ['authorization_code', 'refresh_token', 'client_credentials'],
      });
    }
    if (url.pathname === '/register' && req.method === 'POST') {
      const doc = JSON.parse(body || '{}') as Record<string, unknown>;
      const clientId = `mock-registered-client-${state.registrations.length + 1}`;
      state.registrations.push(clientId);
      if (state.options.registerHold) await state.options.registerHold;
      return send(res, 201, {
        client_id: clientId,
        ...(doc.token_endpoint_auth_method === 'none' ? {} : { client_secret: 'mock-registered-secret-value' }),
        token_endpoint_auth_method: doc.token_endpoint_auth_method,
        redirect_uris: doc.redirect_uris,
      });
    }
    if (url.pathname === '/revoke' && req.method === 'POST') {
      if (state.options.revokeDelayMs) await new Promise((resolve) => setTimeout(resolve, state.options.revokeDelayMs));
      const form = Object.fromEntries(new URLSearchParams(body));
      state.revocations.push(form);
      state.refreshTokens.delete(form.token);
      state.accessTokens.delete(form.token);
      res.writeHead(200);
      return res.end();
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      if (state.options.tokenDelayMs) await new Promise((resolve) => setTimeout(resolve, state.options.tokenDelayMs));
      const form = Object.fromEntries(new URLSearchParams(body));
      state.tokenRequests.push(form);
      if (state.options.tokenEndpointDown) return send(res, 503, { error: 'temporarily_unavailable' });
      const clientOk = form.client_id === MOCK_CLIENT_ID && form.client_secret === MOCK_CLIENT_SECRET
        || Boolean(form.client_id?.startsWith('mock-registered-client-'));
      if (!clientOk) return send(res, 401, { error: 'invalid_client' });
      if (form.grant_type === 'authorization_code') {
        const issued = codes.get(form.code);
        codes.delete(form.code);
        const challenge = form.code_verifier ? b64url(createHash('sha256').update(form.code_verifier).digest()) : '';
        if (!issued || issued.challenge !== challenge || issued.redirectUri !== form.redirect_uri) {
          return send(res, 400, { error: 'invalid_grant', error_description: 'bad code' });
        }
        return send(res, 200, tokenAnswer(true));
      }
      if (form.grant_type === 'refresh_token') {
        if (!state.refreshTokens.has(form.refresh_token)) {
          return send(res, 400, { error: 'invalid_grant', error_description: `token ${form.refresh_token} expired or revoked` });
        }
        const rotate = state.options.rotateRefreshTokens;
        if (rotate) state.refreshTokens.delete(form.refresh_token);
        const answer = tokenAnswer(rotate && !state.options.omitRefreshTokenOnRefresh);
        return send(res, 200, state.options.refreshScope !== null ? { ...answer, scope: state.options.refreshScope } : answer);
      }
      if (form.grant_type === 'client_credentials') return send(res, 200, tokenAnswer(false));
      return send(res, 400, { error: 'unsupported_grant_type' });
    }
    if (url.pathname === '/mcp' && req.method === 'POST') {
      const authorization = req.headers.authorization ?? '';
      state.mcpAuthorizations.push(authorization);
      const token = /^Bearer (.+)$/.exec(authorization)?.[1] ?? '';
      if (!token || !state.accessTokens.has(token) || state.options.mcpRejectAll) {
        return send(res, 401, { error: 'invalid_token' }, {
          'WWW-Authenticate': `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource/mcp", scope="mcp_api"`,
        });
      }
      if (state.options.mcpEchoTokenInError) return send(res, 500, { error: `upstream failed for ${authorization}` });
      const msg = JSON.parse(body) as { id: number; method: string; params?: { name?: string } };
      state.mcpMethods.push(msg.method);
      if (msg.method === 'tools/list' && state.options.toolsListHold) await state.options.toolsListHold;
      if (msg.method === 'initialize') {
        return send(res, 200, { jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' } } });
      }
      if (msg.method === 'tools/list') {
        return send(res, 200, {
          jsonrpc: '2.0',
          id: msg.id,
          result: { tools: [{ name: 'soql_query', description: 'Run a query', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }] },
        });
      }
      if (msg.method === 'tools/call') {
        return send(res, 200, { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `ran ${msg.params?.name}` }] } });
      }
      return send(res, 200, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
    }
    send(res, 404, { error: 'not_found' });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return Object.assign(state, {
    baseUrl,
    mcpUrl: `${baseUrl}/mcp`,
    tokenUrl: `${baseUrl}/token`,
    authorizeUrl: `${baseUrl}/authorize`,
    revokeUrl: `${baseUrl}/revoke`,
    issueCode(challenge: string, redirectUri: string) {
      counter += 1;
      const code = `mock-code-${counter}`;
      codes.set(code, { challenge, redirectUri });
      return code;
    },
    invalidateAccessToken(token: string) {
      state.accessTokens.delete(token);
    },
    revokeAllRefreshTokens() {
      state.refreshTokens.clear();
    },
    reset(options: Partial<MockOAuthOptions> = {}) {
      state.options = { ...DEFAULTS, ...options };
      state.tokenRequests.length = 0;
      state.revocations.length = 0;
      state.registrations.length = 0;
      state.mcpAuthorizations.length = 0;
      state.mcpMethods.length = 0;
      state.accessTokens.clear();
      state.refreshTokens.clear();
      codes.clear();
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  });
}
