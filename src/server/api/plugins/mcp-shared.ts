/**
 * Request parsing shared by the dashboard (`mcp.ts`), client (`client-mcp.ts`)
 * and public (`public-mcp.ts`) MCP plugins.
 *
 * Body parsers, the create-body validation steps and the JSON-RPC constants are
 * pure. Who may create what stays in each plugin, which runs its own checks
 * between the steps below and passes the surface's identity in explicitly. The
 * two launch capabilities (a stdio subprocess, serving a sandbox) are decided
 * inside the service (`capabilityGate.ts`): a plugin builds the callbacks with
 * `mcpLaunchCapabilities` (the ONE place that says how a request answers them,
 * for every surface) and answers a refusal with the body
 * `mcpCapabilityForbiddenBody` builds.
 */
import type { FastifyRequest } from 'fastify';
import {
  CONSOLE_IDENTITY_AUTH_TYPE,
} from '@/lib/iam/consoleIdentity';
import { WORKLOAD_GRANT_AUTH_TYPE } from '@/lib/iam/workloadGrant';
import { parseWorkloadGrantConnectionConfig } from '@/lib/oauth/workloadGrantClient';
import { runWithTenantScope } from '@/lib/database';
import type {
  IMcpAuthConfig,
  IMcpGuardrailConfig,
  IMcpRemoteConfig,
  IMcpServer,
  IMcpStdioConfig,
  McpAuthType,
} from '@/lib/database';
import type { McpAuditContext, UpdateMcpServerInput } from '@/lib/services/mcp';
import type { McpCapabilities, McpCapabilityForbiddenError } from '@/lib/services/mcp/capabilityGate';
import { McpServerConfigError, mcpInstructionsInputError, parseRateLimitsInput } from '@/lib/services/mcp';
import { resolveHeaderAuth } from '@/lib/services/mcp/headerAuth';
import { getHeaderSecretStatus } from '@/lib/services/mcp/headerSecret';
import { hasLocatorMask, hasMaskedOpenApiSpecServers } from '@/lib/services/mcp/locatorSecrets';
import { resolveExposure, resolveSourceType } from '@/lib/services/mcp/serverView';
import { defaultAnnotationsForSource } from '@/lib/services/mcp/toolAnnotations';
import { getToolAnnotationOverrides, sanitizeAnnotationOverride } from '@/lib/services/mcp/toolOverrides';
import {
  getInstructionsReview,
  getToolChangePolicy,
  getToolReview,
  instructionsReviewInputError,
} from '@/lib/services/mcp/toolSecurity';
import type { McpExposureInput } from '@/lib/services/mcp/types';
import { lowersCaution, mcpToolMarkings, serverHintsTrusted } from '@/lib/services/tools/actionAnnotations';
import { readPiiProtectionField } from '@/lib/services/pii/protectionConfig';
import { mcpRuntimeHeaderPolicyError } from '@/lib/services/runtimeContext';
import type { SpecFormatHint } from '@/lib/services/specImport';
import {
  type ApiSessionContext,
  authorizeServiceForRequest,
  getClientIp,
  resolveSessionRbacContext,
  serviceActionAllowedForRequest,
} from '../fastify-utils';
import { requestHasSandboxWrite } from './sandbox-permission';

export const VALID_AUTH_TYPES: McpAuthType[] = ['none', 'token', 'header', 'basic', CONSOLE_IDENTITY_AUTH_TYPE, 'oauth2', WORKLOAD_GRANT_AUTH_TYPE];

export const INVALID_AUTH_TYPE_ERROR =
  'upstreamAuth.type must be "none", "token", "header", "basic", "console_identity", "oauth2" or "workload_grant"';

export const PUBLIC_EXPOSURE_FORBIDDEN_ERROR =
  'Serving an MCP server at its public URL requires elevated "mcp" permission (admin level).';

/** The 403 text of a stdio subprocess server refused for want of MCP admin access (dashboard session callers). */
export const STDIO_SUBPROCESS_FORBIDDEN_ERROR =
  'Creating or editing a stdio MCP server with subprocess execution requires elevated "mcp" '
  + 'admin permission. Ask a tenant owner/admin, or have one grant your account admin-level MCP permission.';

/**
 * Serving a sandbox over MCP hands its callers the right to run code in it, so a server on a sandbox provider is
 * created, or pointed at another template or sandbox, only by someone who may work in the project's sandboxes
 * (Sandbox write). Re-saving other settings asks nothing.
 */
export const SANDBOX_MCP_WRITE_REQUIRED_BODY = {
  error: 'Serving a sandbox over MCP needs write access to Sandbox in this project.',
  type: 'sandbox_write_required',
  code: 'sandbox_write_required',
  field: 'internalConfig',
} as const;

/** The same refusal for a stdio server that runs in a sandbox. */
export const SANDBOX_STDIO_WRITE_REQUIRED_BODY = {
  error: 'Running an MCP server in a sandbox needs write access to Sandbox in this project.',
  type: 'sandbox_write_required',
  code: 'sandbox_write_required',
  field: 'stdioConfig',
} as const;

/**
 * A server on the internal browser provider drives a managed browser that reaches addresses the console itself can
 * reach, so it is created, or pointed at another browser, only by someone who holds MCP admin (the level a stdio
 * subprocess server takes), not by MCP write alone. Re-saving other settings asks nothing.
 */
export const BROWSER_MCP_ADMIN_REQUIRED_BODY = {
  error: 'Serving a browser over MCP needs admin access to MCP.',
  type: 'mcp_admin_required',
  code: 'mcp_admin_required',
  field: 'internalConfig',
} as const;

/**
 * The 403 body for a refused launch capability: the plain `{ error }` of the stdio subprocess refusal (a surface
 * passes its own wording for who may grant it), the structured MCP admin refusal of an internal browser server, and
 * the structured Sandbox refusals otherwise.
 */
export function mcpCapabilityForbiddenBody(
  error: McpCapabilityForbiddenError,
  stdioSubprocessMessage: string = STDIO_SUBPROCESS_FORBIDDEN_ERROR,
): Record<string, unknown> {
  if (error.code === 'stdio_subprocess') {
    return error.field === 'internalConfig' ? { ...BROWSER_MCP_ADMIN_REQUIRED_BODY } : { error: stdioSubprocessMessage };
  }
  return error.field === 'stdioConfig' ? { ...SANDBOX_STDIO_WRITE_REQUIRED_BODY } : { ...SANDBOX_MCP_WRITE_REQUIRED_BODY };
}

/**
 * Does the caller hold admin-level `mcp` permission, asked through the ENFORCED door (`authorizeServiceForRequest`: a
 * service switched off answers "no", a refusal is logged and carries its decision id as `X-Decision-Id`, an engine
 * outage throws the 503)? A stdio 'subprocess' server makes the shared backend spawn npx/uvx with a caller-supplied
 * package name and arguments on this host, unlike every other MCP source type (and unlike 'sandbox'), and the 'mcp'
 * service otherwise only needs 'write', which the 'user' and 'project_admin' roles hold: so this one capability, like
 * public exposure and trusting a server's own hints, additionally takes admin. Pass the dashboard `session` so the
 * user row and groups are read as the dashboard routes always did; a token request passes none (the token's owner,
 * capped by the token's own scope, is decided exactly like the dashboard path: custom forbid policies, group
 * grants, project narrowing).
 */
export async function requestHasMcpAdmin(request: FastifyRequest, session?: ApiSessionContext): Promise<boolean> {
  const rbac = session ? await resolveSessionRbacContext(session) : undefined;
  return (await authorizeServiceForRequest(request, 'mcp', { level: 'admin', ...(rbac ? { rbac } : {}) })).allowed;
}

/**
 * The launch-capability answers a request hands the service (`createMcpServer` / `updateMcpServer`; see
 * `capabilityGate.ts`): MCP admin for a stdio server started as a process of this host, Sandbox write in `projectId`
 * for a server that runs in, or serves, a sandbox. Every entry point builds them HERE, so one change reaches all of
 * them; the services refuse when a callback says no, and a callback that throws (the engine could not decide) answers
 * 503 and writes nothing.
 *
 * Which door the MCP admin question uses is the one thing that differs:
 *  - default, the enforced door (`requestHasMcpAdmin`): the dashboard and token routes, where a refusal is a 403 the
 *    caller can follow up by its decision id;
 *  - `quiet: true` (`serviceActionAllowedForRequest`, no log row, no decision id): an agent import, which asks while
 *    it checks what a document would create and answers with its own 403 bodies.
 * The Sandbox question is always the quiet one (`requestHasSandboxWrite`). `session` is the dashboard session of an
 * enforced-door request (see `requestHasMcpAdmin`); a token request and a quiet one pass none.
 */
export function mcpLaunchCapabilities(
  request: FastifyRequest,
  projectId: string,
  options: { session?: ApiSessionContext; quiet?: boolean } = {},
): McpCapabilities {
  return {
    stdioSubprocess: options.quiet
      ? () => serviceActionAllowedForRequest(request, 'mcp', 'admin', { projectId })
      : () => requestHasMcpAdmin(request, options.session),
    sandboxServing: () => requestHasSandboxWrite(request, projectId),
  };
}

/**
 * Does the caller hold `mcp.write` in `projectId`: the level that may edit a server, and so the level that is shown what
 * it stores (the full URL and launch arguments; see `serialize.ts`) and the connector secret's full status? Asked
 * QUIETLY (`serviceActionAllowedForRequest`: no log row, no decision id), exactly as the gate of a write route asks, for
 * a handler that shapes what it SHOWS: a "no" is not a refusal. Every route that answers with a server goes through
 * here, or hard-codes the mode because its own gate already demands write (`serverCrud` writes, refresh). When the
 * engine cannot decide it throws the 503 the gate would have sent; nothing is shown in full on a guess.
 */
export function requestHasMcpWrite(request: FastifyRequest, projectId: string | null | undefined): Promise<boolean> {
  return serviceActionAllowedForRequest(request, 'mcp', 'write', { projectId: projectId ?? null });
}

/**
 * A create or update body that carries the mask placeholder where an address or an argument list belongs: a masked
 * value is what a READER was shown (`locatorSecrets.ts`), never a credential to store. The importer refuses the same
 * values (`importService.ts`, one predicate: `hasLocatorMask`). The field it is found in, or undefined.
 */
export function maskedLocatorFieldOf(body: Record<string, unknown>): 'remoteConfig.url' | 'upstreamBaseUrl' | 'stdioConfig.args' | 'openApiSpec' | undefined {
  const remoteUrl = body.remoteConfig && typeof body.remoteConfig === 'object' ? (body.remoteConfig as { url?: unknown }).url : undefined;
  if (typeof remoteUrl === 'string' && hasLocatorMask(remoteUrl)) return 'remoteConfig.url';
  if (typeof body.upstreamBaseUrl === 'string' && hasLocatorMask(body.upstreamBaseUrl)) return 'upstreamBaseUrl';
  const stdio = body.stdioConfig;
  const args = stdio && typeof stdio === 'object' ? (stdio as { args?: unknown }).args : undefined;
  // Read the way `parseStdioConfig` reads the list: every entry as text.
  if (Array.isArray(args) && hasLocatorMask(args.map((arg) => String(arg)))) return 'stdioConfig.args';
  if (typeof body.openApiSpec === 'string' && hasMaskedOpenApiSpecServers(body.openApiSpec)) return 'openApiSpec';
  return undefined;
}

/** The 400 body of a refused masked value. */
export function maskedLocatorBody(field: string): Record<string, unknown> {
  return {
    error: `The value of ${field} contains the mask placeholder: it was hidden for display and cannot be saved. `
      + 'Enter the full value, or leave the field out to keep the stored one.',
    code: 'masked_locator',
    field,
  };
}

export const TRUST_SERVER_HINTS_FORBIDDEN_ERROR =
  'Trusting a server\'s own read-only hints requires elevated "mcp" permission (admin level). Turning trust off needs write access.';

/**
 * A per-tool marking that asks for less caution than the tool has now (read-only, non-destructive or closed-world where
 * it was not) lets the tool skip approval, the same effect as trusting the server's hints, so it takes MCP admin too.
 * Marking a tool with more caution, or changing its other markings, needs write access.
 */
export const TOOL_ANNOTATIONS_ADMIN_REQUIRED_BODY = {
  error: 'Marking a tool as read-only, non-destructive or closed-world, where it was not, requires elevated "mcp" '
    + 'permission (admin level). Marking a tool with more caution needs write access.',
  type: 'mcp_admin_required',
  code: 'mcp_admin_required',
  field: 'toolAnnotations',
} as const;

/**
 * Switching header authentication on while the server keeps a connector secret makes that secret usable again: a
 * credential-bearing way in that the policy engine never sees, like setting one. Switching it off, or on for a server
 * with no stored secret, needs write access.
 */
export const HEADER_AUTH_ON_ADMIN_REQUIRED_BODY = {
  error: 'Switching on header authentication for a server that keeps a connector secret makes that secret usable again, '
    + 'which requires elevated "mcp" permission (admin level). Switching it off needs write access.',
  type: 'mcp_admin_required',
  code: 'mcp_admin_required',
  field: 'exposure.headerAuth',
} as const;

/**
 * The same for the other way a kept connector secret becomes usable again: a server with header authentication on that
 * is switched from public access back to token access (a public server has its public URL, so the secret is not
 * accepted there). Staying public, or switching to public (its own admin gate), is not this.
 */
export const ACCESS_MODE_WITH_SECRET_ADMIN_REQUIRED_BODY = {
  error: 'Switching a server with header authentication from public access to token access makes its connector secret '
    + 'usable again, which requires elevated "mcp" permission (admin level) while the server keeps one.',
  type: 'mcp_admin_required',
  code: 'mcp_admin_required',
  field: 'exposure.accessMode',
} as const;

/**
 * Would a PATCH's `toolAnnotations` (a partial patch keyed by tool name: an entry replaces that tool's override, `null`
 * or an entry with nothing set clears it) ask for less caution for any tool of `server`? Judged on what approval reads
 * (`mcpToolMarkings`: the override over what the server sent, over the source's defaults), before and after the patch,
 * by the one rule in `actionAnnotations.ts` (`lowersCaution`). So an entry that repeats the stored one, or says what a
 * trusted server already says, is a plain write; setting a lowering claim the tool did not have, or clearing an
 * override that was holding a lowering claim back, needs MCP admin. A tool the server does not list yet is judged with
 * no server markings (the same request may re-discover it). `trustServerHints` is the value the same request sets.
 */
export function toolAnnotationPatchLowersCaution(
  server: Pick<IMcpServer, 'tools' | 'metadata' | 'sourceType'>,
  patch: unknown,
  options: { trustServerHints?: boolean } = {},
): boolean {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return false;
  const stored = getToolAnnotationOverrides(server);
  const sourceDefaults = defaultAnnotationsForSource(resolveSourceType(server));
  const trustedBefore = serverHintsTrusted(server);
  const trustedAfter = options.trustServerHints ?? trustedBefore;
  for (const [name, value] of Object.entries(patch)) {
    const sent = server.tools?.find((tool) => tool.name === name) ?? {};
    const before = mcpToolMarkings(sent, Object.hasOwn(stored, name) ? stored[name] : undefined, sourceDefaults, { trustServerHints: trustedBefore });
    // What the service stores: the sanitized entry; `null`, nothing usable or any other value clears the override.
    const after = mcpToolMarkings(sent, sanitizeAnnotationOverride(value) ?? undefined, sourceDefaults, { trustServerHints: trustedAfter });
    if (lowersCaution(before, after)) return true;
  }
  return false;
}

/**
 * Switching the tool change policy to `notify` makes what an upstream sends later (a changed tool definition, a changed
 * `instructions` text) take effect with no review, so it takes MCP admin. Switching back to `approve` is the stricter
 * setting and needs write access.
 */
export const CHANGE_POLICY_ADMIN_REQUIRED_BODY = {
  error: 'Switching the tool change policy to "notify", which accepts upstream changes to tool definitions and '
    + 'instructions without review, requires elevated "mcp" permission (admin level). Switching back to "approve" needs write access.',
  type: 'mcp_admin_required',
  code: 'mcp_admin_required',
  field: 'toolChangePolicy',
} as const;

/**
 * Approving a tool definition or an instructions text that the definition scan rated high is a decision a writer does
 * not make alone: it takes MCP admin. So does approving in the same request as an edit that changes what the server
 * lists (the decision would then be applied to what that edit just stored, which the reviewer has not seen). Rejecting,
 * and approving a new or a changed definition (or text) on its own, need write access.
 */
export const SCAN_FLAGGED_APPROVAL_ADMIN_REQUIRED_BODY = {
  error: 'Approving a definition or an instructions text that the scan flagged, or approving in the same request as an '
    + 'edit that changes what the server lists, requires elevated "mcp" permission (admin level). Rejecting, and '
    + 'approving a new or changed one on its own, need write access.',
  type: 'mcp_admin_required',
  code: 'mcp_admin_required',
  field: 'toolReview',
} as const;

/** The fields of an update body that make the service discover the server's tools again, or check them against a guardrail again, while it saves. */
const DEFINITION_CHANGING_FIELDS = ['openApiSpec', 'remoteConfig', 'stdioConfig', 'definitionGuardrail'] as const;

/** Does this update turn the tool change policy to `notify` where it is not (a change to `notify`; saving `notify` again is not)? */
export function switchesChangePolicyToNotify(
  fields: Pick<UpdateMcpServerInput, 'toolChangePolicy'>,
  existing: Pick<IMcpServer, 'metadata'>,
): boolean {
  return fields.toolChangePolicy === 'notify' && getToolChangePolicy(existing.metadata) !== 'notify';
}

/**
 * Does this update approve a definition or an instructions text that waits for review because the scan rated it high
 * (`reason: 'scan'`), or approve in the same request as an edit that re-discovers the server's tools (the decision is
 * applied after that discovery, to definitions nobody has seen)? `fields` is the parsed `toolReview`
 * (`readMcpSecurityUpdate`), `body` the raw body (which fields it carries). Judged on the stored server; an approval of
 * a tool that does not wait, and a rejection, are neither.
 */
export function approvesScanFlagged(
  body: Record<string, unknown>,
  fields: Pick<UpdateMcpServerInput, 'toolReview'>,
  existing: Pick<IMcpServer, 'metadata'>,
): boolean {
  const approve = fields.toolReview?.approve ?? [];
  const approvesInstructions = fields.toolReview?.instructions?.decision === 'approve';
  if (approve.length === 0 && !approvesInstructions) return false;
  if (DEFINITION_CHANGING_FIELDS.some((field) => body[field] !== undefined)) return true;
  const waiting = getToolReview(existing.metadata);
  for (const item of approve) {
    const name = typeof item === 'string' ? item : item.name;
    // Anything that is not plainly a new or a changed definition is read as the strictest.
    if (Object.hasOwn(waiting, name) && waiting[name].reason !== 'new' && waiting[name].reason !== 'changed') return true;
  }
  return approvesInstructions && getInstructionsReview(existing.metadata)?.reason === 'scan';
}

/**
 * The refusal body of an update that needs MCP admin for a review decision (`CHANGE_POLICY_ADMIN_REQUIRED_BODY`,
 * `SCAN_FLAGGED_APPROVAL_ADMIN_REQUIRED_BODY`), or undefined when it needs none. A route asks `requestHasMcpAdmin` only
 * when this returns a body, so an ordinary edit costs no engine question.
 */
export function reviewAdminRefusalFor(
  body: Record<string, unknown>,
  fields: Pick<UpdateMcpServerInput, 'toolChangePolicy' | 'toolReview'>,
  existing: Pick<IMcpServer, 'metadata'>,
): Record<string, unknown> | undefined {
  if (switchesChangePolicyToNotify(fields, existing)) return { ...CHANGE_POLICY_ADMIN_REQUIRED_BODY };
  if (approvesScanFlagged(body, fields, existing)) return { ...SCAN_FLAGGED_APPROVAL_ADMIN_REQUIRED_BODY };
  return undefined;
}

/** The edit of `exposure` that makes a connector secret usable again, named by the body field it changes. */
export type ConnectorSecretRevival = 'exposure.headerAuth' | 'exposure.accessMode';

/**
 * Does this PATCH body make header authentication effective for the server (so a connector secret kept for it would
 * work again)? Two edits do, and nothing else here:
 *  - `exposure.headerAuth`: header authentication is not live now (off, never set, or stored under a name that is
 *    reserved since) and the body turns it on;
 *  - `exposure.accessMode`: it is live, the server is public (a public server does not take the secret) and the body
 *    switches it back to token access.
 * Switching it off, leaving it out, a rename while it is live, staying public and every other edit is neither. (The
 * server's status and token-only reach, which the connector admission also reads, are not part of this rule.) Throws
 * `McpServerConfigError` for a malformed `exposure.headerAuth`, like the save would.
 */
export function exposureEditRevivesConnector(
  body: Record<string, unknown>,
  existing: Pick<IMcpServer, 'exposure'>,
): ConnectorSecretRevival | undefined {
  const next = body.exposure !== undefined ? parseExposure(body.exposure) : undefined;
  if (!next) return undefined;
  const liveBefore = resolveHeaderAuth(existing.exposure) !== null;
  // The header-authentication setting a save leaves behind: left out keeps the stored one, `null` clears it.
  const liveAfter = next.headerAuth === undefined ? liveBefore : next.headerAuth !== null && next.headerAuth.enabled === true;
  if (!liveAfter) return undefined;
  if (!liveBefore) return 'exposure.headerAuth';
  return resolveExposure(existing).accessMode === 'public' && next.accessMode === 'token' ? 'exposure.accessMode' : undefined;
}

/**
 * Does this PATCH make header authentication effective for a server that keeps a connector secret (see
 * `exposureEditRevivesConnector`)? Such an edit revives the secret, so the caller must hold MCP admin (the route asks
 * with `requestHasMcpAdmin`) and a refusal is `connectorSecretAdminRequiredBody(field)`. The stored secret is read only
 * for such an edit: every other edit costs no read.
 */
export async function connectorSecretRevivedBy(
  body: Record<string, unknown>,
  existing: Pick<IMcpServer, '_id' | 'tenantId' | 'exposure'>,
  tenantDbName: string,
): Promise<ConnectorSecretRevival | undefined> {
  const revival = exposureEditRevivesConnector(body, existing);
  if (!revival) return undefined;
  const status = await runWithTenantScope(tenantDbName, (db) =>
    getHeaderSecretStatus(db, { tenantId: String(existing.tenantId), serverId: String(existing._id) }));
  return status.set ? revival : undefined;
}

/** The 403 body of a refused connector-secret revival. */
export function connectorSecretAdminRequiredBody(revival: ConnectorSecretRevival): Record<string, unknown> {
  return revival === 'exposure.accessMode' ? { ...ACCESS_MODE_WITH_SECRET_ADMIN_REQUIRED_BODY } : { ...HEADER_AUTH_ON_ADMIN_REQUIRED_BODY };
}

/**
 * True when a create or update would start serving the server at its public
 * (unauthenticated) URL, or move that URL. Publishing is a separate, admin-level
 * act: write-level access may create and edit servers reached with an API token.
 */
export function publishesPublicly(
  body: Record<string, unknown>,
  existing?: Pick<IMcpServer, 'exposure' | 'endpointSlug'> | null,
): boolean {
  const next = body.exposure !== undefined ? parseExposure(body.exposure) : undefined;
  const wasPublic = existing?.exposure?.accessMode === 'public';
  // An exposure body that does not name the access mode leaves it as it is (`normalizeExposure`).
  const willBePublic = next?.accessMode !== undefined ? next.accessMode === 'public' : wasPublic;
  if (!willBePublic) return false;
  if (!wasPublic) return true;
  const slug = typeof body.endpointSlug === 'string' ? body.endpointSlug.trim() : '';
  return slug !== '' && slug !== existing?.endpointSlug;
}

type McpSecurityUpdateFields = Pick<
  UpdateMcpServerInput,
  'runtimeHeaders' | 'trustServerHints' | 'piiProtection' | 'piiPassthroughTools' | 'toolChangePolicy' | 'toolReview' | 'definitionGuardrail' | 'rateLimits'
>;

function isNameList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 1000 && value.every((name) => typeof name === 'string');
}

type ReviewItem = string | { name: string; hash: string };
const DEFINITION_HASH = /^[a-f0-9]{64}$/;

/** Tool names, or `{ name, hash }` entries that bind a decision to one definition; null when malformed. */
function readReviewList(value: unknown): ReviewItem[] | null {
  if (!Array.isArray(value) || value.length > 1000) return null;
  const items: ReviewItem[] = [];
  for (const item of value) {
    if (typeof item === 'string') {
      items.push(item);
      continue;
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const { name, hash } = item as { name?: unknown; hash?: unknown };
    if (typeof name !== 'string' || typeof hash !== 'string' || !DEFINITION_HASH.test(hash)) return null;
    items.push({ name, hash });
  }
  return items;
}

/**
 * The security settings an MCP server update may carry, validated (the
 * dashboard and the client API share this parse). Fields absent from the body
 * stay absent.
 */
export async function readMcpSecurityUpdate(
  body: Record<string, unknown>,
  scope: { tenantDbName: string; projectId?: string },
): Promise<{ error: string } | { fields: McpSecurityUpdateFields }> {
  const headerError = mcpRuntimeHeaderPolicyError(body.runtimeHeaders);
  if (headerError) return { error: headerError };
  const fields: McpSecurityUpdateFields = {};
  if (body.runtimeHeaders !== undefined) {
    const raw = body.runtimeHeaders as { allow?: boolean; allowedNames?: string[] } | null;
    fields.runtimeHeaders = raw === null
      ? null
      : { allow: raw.allow === true, allowedNames: (raw.allowedNames ?? []).map((name) => name.trim()).filter(Boolean) };
  }
  if (body.trustServerHints !== undefined) {
    if (typeof body.trustServerHints !== 'boolean') return { error: 'trustServerHints must be true or false' };
    fields.trustServerHints = body.trustServerHints;
  }
  const pii = await readPiiProtectionField(body.piiProtection, scope);
  if (pii.error) return { error: pii.error };
  if (pii.value !== undefined) fields.piiProtection = pii.value ? { policyKey: pii.value.policyKey } : null;
  if (body.piiPassthroughTools !== undefined) {
    if (!isNameList(body.piiPassthroughTools)) return { error: 'piiPassthroughTools must be an array of tool names' };
    fields.piiPassthroughTools = body.piiPassthroughTools;
  }
  if (body.rateLimits !== undefined) {
    const limits = parseRateLimitsInput(body.rateLimits);
    if ('error' in limits) return { error: limits.error };
    fields.rateLimits = limits.value;
  }
  if (body.toolChangePolicy !== undefined) {
    if (body.toolChangePolicy !== 'approve' && body.toolChangePolicy !== 'notify') {
      return { error: 'toolChangePolicy must be "approve" or "notify"' };
    }
    fields.toolChangePolicy = body.toolChangePolicy;
  }
  if (body.toolReview !== undefined) {
    const review = body.toolReview as { approve?: unknown; reject?: unknown; instructions?: unknown } | null;
    const shaped = !!review && typeof review === 'object' && !Array.isArray(review);
    const approve = shaped && review.approve !== undefined ? readReviewList(review.approve) : undefined;
    const reject = shaped && review.reject !== undefined ? readReviewList(review.reject) : undefined;
    if (!shaped || approve === null || reject === null) {
      return {
        error: 'toolReview must be { "approve"?: [...], "reject"?: [...], "instructions"?: { "decision", "hash" } } '
          + 'listing tool names or { "name", "hash" } entries',
      };
    }
    // The decision on the server's `instructions`: the one the reviewer saw (its hash), approve or reject.
    const instructions = review.instructions;
    if (instructions !== undefined) {
      const instructionsError = instructionsReviewInputError(instructions);
      if (instructionsError) return { error: instructionsError };
    }
    const decided = instructions as { decision: 'approve' | 'reject'; hash: string } | undefined;
    fields.toolReview = {
      ...(approve ? { approve } : {}),
      ...(reject ? { reject } : {}),
      ...(decided ? { instructions: { decision: decided.decision, hash: decided.hash } } : {}),
    };
  }
  if (body.definitionGuardrail !== undefined) {
    const raw = body.definitionGuardrail as { guardrailKey?: unknown } | null;
    if (raw === null) {
      fields.definitionGuardrail = null;
    } else if (
      typeof raw === 'object' && !Array.isArray(raw)
      && typeof raw.guardrailKey === 'string' && raw.guardrailKey.trim()
    ) {
      fields.definitionGuardrail = { guardrailKey: raw.guardrailKey.trim() };
    } else {
      return { error: 'definitionGuardrail must be { "guardrailKey": "..." }, or null to turn it off' };
    }
  }
  return { fields };
}

export const JSONRPC_VERSION = '2.0';
export const MCP_PROTOCOL_VERSION = '2025-03-26';
export const SERVER_VERSION = '1.0.0';

export function jsonRpcOk(id: string | number | null, result: unknown) {
  return { id, jsonrpc: JSONRPC_VERSION, result };
}

export function jsonRpcError(id: string | number | null, code: number, message: string) {
  return {
    error: { code, message },
    id,
    jsonrpc: JSONRPC_VERSION,
  };
}

export function auditContextFor(request: FastifyRequest, userId: string): McpAuditContext {
  const ua = request.headers['user-agent'];
  return {
    performedBy: userId,
    ipAddress: getClientIp(request),
    userAgent: typeof ua === 'string' ? ua.slice(0, 300) : undefined,
  };
}

/**
 * The optional header-authentication part of an `exposure` body: absent (keep the stored setting), `null` (clear
 * it) or `{ enabled: boolean, headerName?: string }`. Any other shape is a 400 (`McpServerConfigError`, which every
 * caller maps). Whether the NAME is usable is decided where the setting is saved (`normalizeExposure`).
 */
function parseHeaderAuth(raw: unknown): McpExposureInput['headerAuth'] {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new McpServerConfigError('exposure.headerAuth must be an object or null');
  }
  const { enabled, headerName } = raw as { enabled?: unknown; headerName?: unknown };
  if (typeof enabled !== 'boolean') {
    throw new McpServerConfigError('exposure.headerAuth.enabled must be a boolean');
  }
  if (headerName !== undefined && typeof headerName !== 'string') {
    throw new McpServerConfigError('exposure.headerAuth.headerName must be a string');
  }
  return { enabled, ...(headerName !== undefined ? { headerName } : {}) };
}

/**
 * The `exposure` of a create or update body. A field the body leaves out (or sends as `null`) stays out of the result:
 * `normalizeExposure` gives it the stored value on an update and the default on a create. A field that is there is
 * read as it always was: an access mode that is not `public` is `token`, and protocols with no valid entry are none
 * (which `normalizeExposure` turns into both).
 */
export function parseExposure(raw: unknown): McpExposureInput | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const value = raw as { protocols?: unknown; accessMode?: unknown; headerAuth?: unknown };
  const headerAuth = parseHeaderAuth(value.headerAuth);
  const protocols = value.protocols === undefined || value.protocols === null
    ? undefined
    : Array.isArray(value.protocols)
      ? value.protocols.filter((p): p is 'streamable-http' | 'sse' => p === 'streamable-http' || p === 'sse')
      : [];
  const accessMode = value.accessMode === undefined || value.accessMode === null
    ? undefined
    : value.accessMode === 'public' ? 'public' : 'token';
  return {
    ...(protocols !== undefined ? { protocols } : {}),
    ...(accessMode !== undefined ? { accessMode } : {}),
    ...(headerAuth !== undefined ? { headerAuth } : {}),
  };
}

/**
 * The guardrail binding of an MCP server: the server selects a guardrail by
 * KEY (the tenant-scoped slug, not an id) and the guardrail's own mode governs,
 * stored as `mode: 'enforce'`. `{ mode: 'off' }`, or a body with neither a key
 * nor a mode, clears the binding.
 *
 * A mode sent by an older client is still honoured:
 *   · 'enforce' or 'monitor' without a key — the tenant's default tool guardrail;
 *   · 'monitor' with a key — the server's calls are evaluated, never blocked.
 */
export function parseGuardrail(raw: unknown): IMcpGuardrailConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const value = raw as { guardrailKey?: unknown; mode?: unknown };
  const guardrailKey = typeof value.guardrailKey === 'string' && value.guardrailKey.trim()
    ? value.guardrailKey.trim()
    : undefined;
  if (value.mode === 'off') return { mode: 'off' };
  if (value.mode === 'monitor' || value.mode === 'enforce') {
    return { ...(guardrailKey ? { guardrailKey } : {}), mode: value.mode };
  }
  return guardrailKey ? { guardrailKey, mode: 'enforce' } : { mode: 'off' };
}

export function parseRemoteConfig(raw: unknown): IMcpRemoteConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const value = raw as { url?: unknown; transport?: unknown };
  if (typeof value.url !== 'string' || !value.url.trim()) return undefined;
  return {
    url: value.url.trim(),
    transport: value.transport === 'sse' ? 'sse' : 'streamable-http',
  };
}

export function parseStdioConfig(raw: unknown): IMcpStdioConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const value = raw as {
    runtime?: unknown;
    packageName?: unknown;
    args?: unknown;
    env?: unknown;
    executionMode?: unknown;
    sandbox?: unknown;
  };
  if (typeof value.packageName !== 'string' || !value.packageName.trim()) return undefined;
  const runtime = value.runtime === 'uvx' ? 'uvx' : 'npx';
  const args = Array.isArray(value.args)
    ? value.args.map((a) => String(a)).filter((a) => a.length > 0)
    : undefined;
  const env = value.env && typeof value.env === 'object'
    ? Object.fromEntries(
        Object.entries(value.env as Record<string, unknown>)
          .filter(([k, v]) => k.trim() && typeof v === 'string')
          .map(([k, v]) => [k.trim(), v as string]),
      )
    : undefined;
  const sandboxRaw = value.sandbox && typeof value.sandbox === 'object'
    ? value.sandbox as { templateKey?: unknown; resources?: { cpuCores?: unknown; memoryMb?: unknown }; instanceId?: unknown }
    : undefined;
  return {
    runtime,
    packageName: value.packageName.trim(),
    args,
    env: env && Object.keys(env).length ? env : undefined,
    executionMode: value.executionMode === 'sandbox' ? 'sandbox' : 'subprocess',
    sandbox: sandboxRaw
      ? {
          templateKey: typeof sandboxRaw.templateKey === 'string' ? sandboxRaw.templateKey : undefined,
          resources: sandboxRaw.resources
            ? {
                cpuCores: Number(sandboxRaw.resources.cpuCores) || undefined,
                memoryMb: Number(sandboxRaw.resources.memoryMb) || undefined,
              }
            : undefined,
        }
      : undefined,
  };
}

// ── Create body ───────────────────────────────────────────────────────────

export type McpSourceType = 'openapi' | 'remote' | 'stdio' | 'internal' | 'composite';

export interface McpBodyFailure {
  ok: false;
  status: 400;
  error: string;
}

function failure(error: string): McpBodyFailure {
  return { ok: false, status: 400, error };
}

/** `"a", "b", or "c"` */
function quotedList(values: readonly string[]): string {
  const quoted = values.map((v) => `"${v}"`);
  if (quoted.length <= 1) return quoted.join('');
  if (quoted.length === 2) return `${quoted[0]} or ${quoted[1]}`;
  return `${quoted.slice(0, -1).join(', ')}, or ${quoted[quoted.length - 1]}`;
}

export interface McpCreateHead {
  name: string;
  sourceType: McpSourceType;
  remoteConfig?: IMcpRemoteConfig;
  stdioConfig?: IMcpStdioConfig;
}

export type McpCreateHeadResult = { ok: true; value: McpCreateHead } | McpBodyFailure;

/**
 * First half of the create validation: name, source type and the source
 * configs every surface accepts. `allowedSourceTypes` is the surface's own
 * list. Internal and composite configs are parsed by the surface that allows
 * them.
 */
export function readMcpCreateHead(
  body: Record<string, unknown>,
  options: { allowedSourceTypes: readonly McpSourceType[] },
): McpCreateHeadResult {
  if (typeof body.name !== 'string' || body.name.trim() === '') {
    return failure('name is required');
  }

  const sourceType = typeof body.sourceType === 'string' ? body.sourceType : 'openapi';
  if (!options.allowedSourceTypes.includes(sourceType as McpSourceType)) {
    return failure(`sourceType must be ${quotedList(options.allowedSourceTypes)}`);
  }

  if (sourceType === 'openapi' && typeof body.openApiSpec !== 'string') {
    return failure('openApiSpec is required');
  }

  const remoteConfig = parseRemoteConfig(body.remoteConfig);
  if (sourceType === 'remote' && !remoteConfig) {
    return failure('remoteConfig.url is required');
  }

  const stdioConfig = parseStdioConfig(body.stdioConfig);
  if (sourceType === 'stdio' && !stdioConfig) {
    return failure('stdioConfig.packageName is required');
  }

  return {
    ok: true,
    value: {
      name: body.name.trim(),
      sourceType: sourceType as McpSourceType,
      remoteConfig,
      stdioConfig,
    },
  };
}

/**
 * Second half of the create validation: the upstream credential shape and the
 * instructions text. Fills in `upstreamAuth: { type: 'none' }` on the body for
 * a remote server that sends none.
 */
export function readMcpUpstreamBody(
  body: Record<string, unknown>,
  sourceType: McpSourceType,
): { ok: true; upstreamAuth: IMcpAuthConfig } | McpBodyFailure {
  // A remote server that needs no credential does not have to spell that out.
  if ((body.upstreamAuth === undefined || body.upstreamAuth === null) && sourceType === 'remote') {
    body.upstreamAuth = { type: 'none' };
  }

  if (
    !body.upstreamAuth
    || typeof body.upstreamAuth !== 'object'
    || !('type' in body.upstreamAuth)
  ) {
    return failure('upstreamAuth with type is required');
  }

  const authType = (body.upstreamAuth as { type?: unknown }).type;
  if (!VALID_AUTH_TYPES.includes(authType as McpAuthType)) {
    return failure(INVALID_AUTH_TYPE_ERROR);
  }
  if (authType === CONSOLE_IDENTITY_AUTH_TYPE && sourceType !== 'remote' && sourceType !== 'openapi') {
    return failure('Cognipeer identity is available for remote MCP and OpenAPI servers only');
  }
  if (authType === 'oauth2' && sourceType !== 'remote') {
    return failure('OAuth 2.0 is available for remote MCP servers only');
  }
  if (authType === WORKLOAD_GRANT_AUTH_TYPE) {
    if (sourceType !== 'remote' && sourceType !== 'openapi') {
      return failure('Workload authorization grants are available for remote MCP and OpenAPI servers only');
    }
    const parsed = parseWorkloadGrantConnectionConfig((body.upstreamAuth as { workloadGrant?: unknown }).workloadGrant);
    if (!parsed.ok) return failure(parsed.message);
  }

  const instructionsError = mcpInstructionsInputError(body.instructions);
  if (instructionsError) return failure(instructionsError);

  return { ok: true, upstreamAuth: body.upstreamAuth as IMcpAuthConfig };
}

/** The create-input fields every surface fills the same way. */
export function readMcpCommonCreateFields(
  body: Record<string, unknown>,
  head: McpCreateHead,
  upstreamAuth: IMcpAuthConfig,
) {
  return {
    description: typeof body.description === 'string' ? body.description.trim() : undefined,
    instructions: typeof body.instructions === 'string' ? body.instructions : undefined,
    name: head.name,
    key: typeof body.key === 'string' && body.key.trim() ? body.key.trim() : undefined,
    openApiSpec: typeof body.openApiSpec === 'string' ? body.openApiSpec : undefined,
    specFormat: typeof body.specFormat === 'string' ? body.specFormat as SpecFormatHint : undefined,
    upstreamAuth,
    upstreamBaseUrl: typeof body.upstreamBaseUrl === 'string'
      ? body.upstreamBaseUrl.trim()
      : undefined,
    remoteConfig: head.remoteConfig,
    stdioConfig: head.stdioConfig,
    exposure: parseExposure(body.exposure),
    guardrail: parseGuardrail(body.guardrail),
  };
}
