import type { IMcpServer, IMcpStdioConfig } from '@/lib/database';
import type { McpInstructionsReviewView, McpServerView } from './types';
import { readAccessList } from '@/lib/iam/accessList';
import { maskLocatorUrl, maskArgs, maskOpenApiSpecServers } from './locatorSecrets';
import { MCP_SECRET_MASK, maskAuthConfig, maskStdioConfig } from './secretVault';
import { serverHintsTrusted } from '@/lib/services/tools/actionAnnotations';
import { getCompositeMemberSummaries } from './composite';
import { getMcpRateLimits } from './rateLimitRules';
import { mcpRateLimitCounting } from './rateLimits';
import { resolveExposure, resolveSourceType } from './serverView';
import { getDisabledToolNames, getDiscoveredMcpInstructions, getMcpInstructionsOverride, getToolAnnotationOverrides, getToolDescriptionOverrides, getToolNameOverrides } from './toolOverrides';
import { getInstructionsReview } from './toolSecurity';

// ── Serialization ─────────────────────────────────────────────────────────

/**
 * How the server's LOCATORS (the remote URL, the OpenAPI upstream base URL and the stdio launch arguments, which can
 * carry a credential in a query value, user info or a flag) are shown. `'full'` is the stored text, for a caller who
 * may edit them (MCP write); `'masked'` keeps their shape and hides credential parts (`locatorSecrets.ts`), for
 * everyone else. The OpenAPI document that `serializeMcpServerFull` returns carries the same address in
 * `servers[].url`: masked mode masks it there too.
 *
 * Every caller states which one it needs (a drift-guard test lists the call sites). A caller that says nothing, or
 * passes something that is not an options bag, gets `'masked'`: a missed caller fails safe.
 */
export type McpLocatorMode = 'masked' | 'full';

export interface SerializeMcpServerOptions {
  locators?: McpLocatorMode;
}

/** The mode of a caller that does not say. */
const DEFAULT_LOCATOR_MODE: McpLocatorMode = 'masked';

function locatorModeOf(options: SerializeMcpServerOptions | undefined): McpLocatorMode {
  // Not an options bag (for example the array index `servers.map(serializeMcpServer)` passes): the default.
  const asked = typeof options === 'object' && options !== null ? options.locators : undefined;
  return asked === 'masked' || asked === 'full' ? asked : DEFAULT_LOCATOR_MODE;
}

/**
 * Where a workload grant is exchanged (the authorization server and the resource sent with the token request) are
 * addresses too: the resource must be a path prefix of the server's own address, so it can carry the same path token
 * that `remoteConfig.url` hides. A clean address is unchanged by the mask.
 */
function maskedWorkloadGrantAuth(record: IMcpServer): Partial<McpServerView> {
  const auth = record.upstreamAuth;
  if (auth?.type !== 'workload_grant' || !auth.workloadGrant) return {};
  const { authorizationServer, resource } = auth.workloadGrant;
  return {
    upstreamAuth: {
      ...maskAuthConfig(auth),
      workloadGrant: {
        ...auth.workloadGrant,
        ...(typeof authorizationServer === 'string' ? { authorizationServer: maskLocatorUrl(authorizationServer) } : {}),
        ...(typeof resource === 'string' ? { resource: maskLocatorUrl(resource) } : {}),
      },
    },
  };
}

/** Fields to lay over the view in `'masked'` mode: the locators with their credential parts hidden. */
function maskedLocatorFields(record: IMcpServer, stdioConfig: IMcpStdioConfig | undefined): Partial<McpServerView> {
  return {
    ...maskedWorkloadGrantAuth(record),
    ...(record.remoteConfig ? { remoteConfig: { ...record.remoteConfig, url: maskLocatorUrl(record.remoteConfig.url) } } : {}),
    ...(record.upstreamBaseUrl !== undefined && record.upstreamBaseUrl !== null
      ? { upstreamBaseUrl: maskLocatorUrl(record.upstreamBaseUrl) }
      : {}),
    ...(stdioConfig && stdioConfig.args !== undefined
      ? { stdioConfig: { ...stdioConfig, args: Array.isArray(stdioConfig.args) ? maskArgs(stdioConfig.args) : [MCP_SECRET_MASK] } }
      : {}),
  };
}

/**
 * The instructions an upstream sent that wait for review. Their text is third-party text that was never approved:
 * the text, and the excerpts of the findings (parts of it), go only to a caller who may edit the server (`'full'`);
 * everyone else gets the hash, the reason, the length and the rule names. The `metadata` blob holds the same entry,
 * so in `'masked'` mode it is replaced by the same reduced one.
 */
function instructionsReviewFields(record: IMcpServer, mode: McpLocatorMode): Partial<McpServerView> {
  const review = getInstructionsReview(record.metadata as Record<string, unknown> | undefined);
  if (!review) return {};
  const full = mode === 'full';
  const view: McpInstructionsReviewView = {
    reason: review.reason,
    hash: review.hash,
    detectedAt: review.detectedAt,
    chars: review.text.length,
    findings: review.findings
      .filter((finding) => finding && typeof finding.rule === 'string')
      .map((finding) => ({
        rule: finding.rule,
        severity: finding.severity,
        field: finding.field,
        ...(full && typeof finding.excerpt === 'string' ? { excerpt: finding.excerpt } : {}),
      })),
    ...(full ? { text: review.text } : {}),
  };
  return {
    instructionsReview: view,
    ...(full ? {} : { metadata: { ...record.metadata, instructionsReview: { ...view } } }),
  };
}

/** The server's rate limits (as a plain object: the stored tools map has no prototype) and where they are counted. */
function rateLimitFields(record: IMcpServer): Pick<McpServerView, 'rateLimits' | 'rateLimitCounting'> {
  const limits = getMcpRateLimits(record);
  return {
    ...(limits
      ? { rateLimits: { ...(limits.server ? { server: limits.server } : {}), ...(limits.tools ? { tools: { ...limits.tools } } : {}) } }
      : {}),
    rateLimitCounting: mcpRateLimitCounting(),
  };
}

export function serializeMcpServer(record: IMcpServer, options?: SerializeMcpServerOptions): McpServerView {
  const serialized = { ...record } as Record<string, unknown>;
  delete serialized._id;
  delete serialized.openApiSpec;
  const stdioConfig = maskStdioConfig(record.stdioConfig);
  return {
    ...serialized,
    id: typeof record._id === 'string' ? record._id : (record._id?.toString() ?? ''),
    sourceType: resolveSourceType(record),
    exposure: resolveExposure(record),
    access: readAccessList(record.access),
    upstreamAuth: maskAuthConfig(record.upstreamAuth),
    stdioConfig,
    disabledTools: getDisabledToolNames(record),
    ...(typeof record.metadata?.trustServerHints === 'boolean' ? { trustServerHints: record.metadata.trustServerHints } : {}),
    hintsTrusted: serverHintsTrusted(record),
    toolAnnotations: getToolAnnotationOverrides(record),
    toolDescriptions: getToolDescriptionOverrides(record),
    toolNames: getToolNameOverrides(record),
    instructions: getMcpInstructionsOverride(record),
    ...rateLimitFields(record),
    discoveredInstructions: getDiscoveredMcpInstructions(record),
    ...instructionsReviewFields(record, locatorModeOf(options)),
    members: getCompositeMemberSummaries(record),
    ...(locatorModeOf(options) === 'masked' ? maskedLocatorFields(record, stdioConfig) : {}),
  } as McpServerView;
}
export function serializeMcpServerFull(
  record: IMcpServer,
  options?: SerializeMcpServerOptions,
): McpServerView & { openApiSpec?: string } {
  const { _id, ...rest } = record;
  const stdioConfig = maskStdioConfig(record.stdioConfig);
  return {
    ...rest,
    id: typeof _id === 'string' ? _id : (_id?.toString() ?? ''),
    sourceType: resolveSourceType(record),
    exposure: resolveExposure(record),
    access: readAccessList(record.access),
    upstreamAuth: maskAuthConfig(record.upstreamAuth),
    stdioConfig,
    disabledTools: getDisabledToolNames(record),
    ...(typeof record.metadata?.trustServerHints === 'boolean' ? { trustServerHints: record.metadata.trustServerHints } : {}),
    hintsTrusted: serverHintsTrusted(record),
    toolAnnotations: getToolAnnotationOverrides(record),
    toolDescriptions: getToolDescriptionOverrides(record),
    toolNames: getToolNameOverrides(record),
    instructions: getMcpInstructionsOverride(record),
    ...rateLimitFields(record),
    discoveredInstructions: getDiscoveredMcpInstructions(record),
    ...instructionsReviewFields(record, locatorModeOf(options)),
    members: getCompositeMemberSummaries(record),
    ...(locatorModeOf(options) === 'masked'
      ? {
        ...maskedLocatorFields(record, stdioConfig),
        // The document names the server address in `servers[].url`: the same address, so it is masked the same way.
        ...(typeof record.openApiSpec === 'string' ? { openApiSpec: maskOpenApiSpecServers(record.openApiSpec) } : {}),
      }
      : {}),
  } as McpServerView & { openApiSpec?: string };
}
