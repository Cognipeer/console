import type { IMcpExposureConfig, IMcpServer, McpSourceType } from '@/lib/database';
import type { IMcpHeaderAuthConfig } from '@/lib/database/provider/types';
import type { CreateMcpServerInput, McpExposureInput } from './types';
import { CONSOLE_IDENTITY_AUTH_TYPE } from '@/lib/iam/consoleIdentity';
import { WORKLOAD_GRANT_AUTH_TYPE } from '@/lib/iam/workloadGrant';
import { parseWorkloadGrantConnectionConfig } from '@/lib/oauth/workloadGrantClient';
import { isStdioRunnerEnabled, pinnedPackageSpecError } from './stdioRunner';
import { McpServerConfigError } from './errors';
import { mcpSandboxRunner } from '@/enterprise/registry';
import { assertConsoleIdentitySource, assertWorkloadGrantSource } from './identityAuth';
import { DEFAULT_MCP_EXPOSURE, buildExposure, resolveExposure } from './serverView';
import { mcpHeaderNameProblem, mcpHeaderNameProblemKind, readHeaderAuth } from './headerAuth';

// ── CRUD ──────────────────────────────────────────────────────────────────

export function validateCreateInput(input: CreateMcpServerInput): McpSourceType {
  const sourceType: McpSourceType = input.sourceType ?? 'openapi';
  if (sourceType === 'openapi' && !input.openApiSpec) {
    throw new Error('openApiSpec is required for source type "openapi"');
  }
  if (sourceType === 'remote' && !input.remoteConfig?.url) {
    throw new Error('remoteConfig.url is required for source type "remote"');
  }
  if (sourceType === 'stdio') {
    if (!input.stdioConfig?.packageName?.trim()) {
      throw new Error('stdioConfig.packageName is required for source type "stdio"');
    }
    if (!['npx', 'uvx'].includes(input.stdioConfig.runtime)) {
      throw new Error('stdioConfig.runtime must be "npx" or "uvx"');
    }
    const specError = pinnedPackageSpecError(input.stdioConfig.packageName, input.stdioConfig.runtime);
    if (specError) throw new McpServerConfigError(specError);
    if (input.stdioConfig.executionMode === 'sandbox') {
      if (!mcpSandboxRunner.current) {
        throw new Error('Sandbox execution requires the enterprise sandbox module');
      }
    } else if (!isStdioRunnerEnabled()) {
      throw new Error('Stdio subprocess execution is disabled on this deployment');
    }
  }
  if (sourceType === 'internal') {
    if (!input.internalConfig?.provider?.trim()) {
      throw new Error('internalConfig.provider is required for source type "internal"');
    }
    if (!input.internalConfig?.instanceKey?.trim()) {
      throw new Error('internalConfig.instanceKey is required for source type "internal"');
    }
  }
  if (input.upstreamAuth?.type === CONSOLE_IDENTITY_AUTH_TYPE) assertConsoleIdentitySource(sourceType);
  if (input.upstreamAuth?.type === WORKLOAD_GRANT_AUTH_TYPE) {
    assertWorkloadGrantSource(sourceType);
    normalizeWorkloadGrantAuth(input.upstreamAuth);
  }
  if (input.upstreamAuth?.type === 'oauth2') assertOAuthSource(sourceType);
  if (sourceType === 'composite') {
    if (!input.compositeConfig?.members?.length) {
      throw new Error('compositeConfig.members is required for source type "composite"');
    }
    for (const m of input.compositeConfig.members) {
      if (!m.serverId?.trim()) {
        throw new Error('Every composite member needs a serverId');
      }
    }
  }
  return sourceType;
}

/** OAuth 2.0 connections are for remote MCP servers (an OpenAPI upstream takes a token or a header). */
export function assertOAuthSource(sourceType: McpSourceType): void {
  if (sourceType !== 'remote') {
    throw new McpServerConfigError('OAuth 2.0 is available for remote MCP servers only');
  }
}

/**
 * The header-authentication setting a save leaves behind.
 *  - omitted: the stored setting is carried forward, so an older client that sends only protocols and access mode
 *    cannot switch off a working connector;
 *  - `null`: cleared (the remembered name goes too);
 *  - `{ enabled: true }`: the name must be usable or the save is refused. A name left out (not blank) is the
 *    remembered one; a blank name is no name;
 *  - `{ enabled: false }`: off. A name left out keeps the remembered one; a usable name replaces it; a blank or
 *    unusable one makes it forgotten.
 */
function settleHeaderAuth(
  input: McpExposureInput['headerAuth'],
  stored: IMcpHeaderAuthConfig | undefined,
): IMcpHeaderAuthConfig | undefined {
  if (input === undefined) return stored;
  if (input === null) return undefined;
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new McpServerConfigError('exposure.headerAuth must be an object or null');
  }
  // undefined: not sent at all
  const sent = typeof input.headerName === 'string' ? input.headerName.trim() : undefined;
  if (input.enabled === true) {
    const headerName = sent ?? stored?.headerName ?? '';
    const problem = mcpHeaderNameProblem(headerName);
    if (problem) throw new McpServerConfigError(`exposure.headerAuth.headerName: ${problem}`);
    return { enabled: true, headerName };
  }
  const headerName = sent === undefined ? stored?.headerName : (mcpHeaderNameProblemKind(sent) === null ? sent : undefined);
  return headerName ? { enabled: false, headerName } : undefined;
}

/**
 * The exposure a create or update stores. `existing` is the server being updated (omitted on create). A field the
 * input does not say (left out or `null`) is taken from it, never from the request: on an update the protocols, the
 * access mode and the header authentication stay as they are, so a body that names one setting cannot turn a public
 * server into a token-protected one or the other way round; on a create it is the default. "As they are" means as
 * API clients see them (`resolveExposure`), so a stored value that is missing or malformed reads the same here as
 * everywhere else. A field that is sent is applied as before: an access mode other than `public` is `token`, and
 * protocols with no valid entry are both. Throws `McpServerConfigError` for a header name that cannot be used.
 */
export function normalizeExposure(
  input?: McpExposureInput,
  existing?: Pick<IMcpServer, 'exposure'>,
): IMcpExposureConfig {
  if (!input) return DEFAULT_MCP_EXPOSURE;
  const current = existing ? resolveExposure(existing) : DEFAULT_MCP_EXPOSURE;
  const sentProtocols = input.protocols == null
    ? undefined
    : (Array.isArray(input.protocols) ? input.protocols : []).filter(
      (p): p is IMcpExposureConfig['protocols'][number] => p === 'streamable-http' || p === 'sse',
    );
  const protocols = sentProtocols === undefined
    ? [...current.protocols]
    : sentProtocols.length ? sentProtocols : [...DEFAULT_MCP_EXPOSURE.protocols];
  const accessMode = input.accessMode == null
    ? current.accessMode
    : input.accessMode === 'public' ? 'public' : 'token';
  return buildExposure(
    protocols,
    accessMode,
    settleHeaderAuth(input.headerAuth, readHeaderAuth(existing?.exposure)),
  );
}

/**
 * A `workload_grant` upstream's settings, checked and normalized in place (trimmed, unknown fields refused); every
 * other auth type keeps none. Throws `McpServerConfigError`.
 */
export function normalizeWorkloadGrantAuth(auth: { type?: string; workloadGrant?: unknown }): void {
  if (auth.type !== WORKLOAD_GRANT_AUTH_TYPE) {
    delete auth.workloadGrant;
    return;
  }
  const parsed = parseWorkloadGrantConnectionConfig(auth.workloadGrant);
  if (!parsed.ok) throw new McpServerConfigError(parsed.message);
  if (Object.keys(parsed.config).length > 0) auth.workloadGrant = parsed.config;
  else delete auth.workloadGrant;
}
