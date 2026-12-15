/**
 * Tool Service
 *
 * Business logic for the unified tool system (OpenAPI and MCP sources).
 * Tools are registered centrally and can be bound to agents or called via API.
 */

import { assertServiceEnabled } from '@/lib/services/availability/serviceAvailability';
import { currentTurnSignal } from '@/lib/core/turnSignal';
import slugify from 'slugify';
import { readResponseText, ResponseTooLargeError, safeFetch } from '@/lib/security/outboundFetch';
import { normalizeApiSpec, type SpecFormatHint } from '@/lib/services/specImport';
import { buildOpenApiRequest } from '@/lib/services/mcp/openApiRequest';
import { specDeclaredParameters } from '@/lib/services/mcp/openApiSpecParameters';
import { createLogger } from '@/lib/core/logger';
import { getConfig } from '@/lib/core/config';
import { criticalFireAndForget } from '@/lib/core/asyncTask';
import {
  authConfigSecretValues,
  maskSecretValues,
  redactLogPayload,
  redactLogString,
} from '@/lib/services/logRedaction';
import { recordAuditLog } from '@/lib/services/audit';
import { runWithTenantScope } from '@/lib/database';
import { recordUsageEvent } from '@/lib/services/usage/usageEvents';
import { recordEntityMetric } from '@/lib/services/entityMetrics/entityMetricsRollup';
import { mcpRuntimeHeaderPolicyError, type RuntimeAuthLogInfo } from '@/lib/services/runtimeContext';
import type { IMcpAuthConfig, ITool, IToolAction, IToolAuthConfig } from '@/lib/database';
import type { ConsoleIdentityCaller } from '@/lib/iam/consoleIdentity';
import { contentHasMedia, mcpResultToToolOutput } from '@/lib/services/tools/toolOutput';
import { remoteListTools, remoteRpc } from '@/lib/services/mcp/remoteMcpClient';
import { getToolCredentialResolver } from '@/enterprise/tool-credentials';
import { getToolActionExecutor } from '@/enterprise/tool-actions';
import { effectiveActionAnnotations, openApiActionAnnotations, sanitizeAnnotations } from './actionAnnotations';
import { mergeAuthConfigUpdate, openAuthConfig, openAuthConfigFor, sealAuthConfig } from './secretVault';
import {
  applyToolReview,
  buildToolDefinitionReviewView,
  isReviewedTool,
  metadataForView,
  reconcileToolActions,
  toolActionHold,
  ToolActionHeldError,
  type ToolDefinitionReviewView,
  type ToolReviewOutcome,
  type ToolReviewRequest,
} from './toolDefinitionTrust';
import type {
  CreateToolInput,
  UpdateToolInput,
  ToolView,
  ExecuteToolActionResult,
  ExecuteToolActionOptions,
  ManagedToolInput,
  ManagedToolUpdate,
} from './types';

const logger = createLogger('tool-service');
const SLUG_OPTIONS = { lower: true, strict: true, trim: true };
const MAX_KEY_ATTEMPTS = 50;

// ── Key generation ────────────────────────────────────────────────────────

function normalizeKey(input: string): string {
  const fallback = input?.trim().length ? input.trim() : 'tool';
  return slugify(fallback, SLUG_OPTIONS);
}

async function generateUniqueKey(
  tenantDbName: string,
  projectId: string | undefined,
  desiredKey: string,
): Promise<string> {
  return runWithTenantScope(tenantDbName, async (db) => {
    const base = normalizeKey(desiredKey);
    let attempt = 0;
    let candidate = base;

    while (attempt < MAX_KEY_ATTEMPTS) {
      const existing = await db.findToolByKey(candidate, projectId);
      if (!existing) return candidate;
      attempt++;
      candidate = `${base}-${attempt}`;
    }

    throw new Error(`Could not generate a unique key for tool "${desiredKey}"`);
  });
}

// ── OpenAPI Parsing ───────────────────────────────────────────────────────

interface OpenApiSpec {
  openapi?: string;
  swagger?: string;
  info?: { title?: string; description?: string; version?: string };
  servers?: Array<{ url: string; description?: string }>;
  paths?: Record<string, Record<string, OpenApiOperation>>;
}

interface OpenApiOperation {
  operationId?: string;
  summary?: string;
  description?: string;
  parameters?: Array<{
    name: string;
    in: string;
    required?: boolean;
    description?: string;
    schema?: Record<string, unknown>;
  }>;
  requestBody?: {
    required?: boolean;
    content?: Record<string, { schema?: Record<string, unknown> }>;
  };
  responses?: Record<string, unknown>;
}

export function parseOpenApiToActions(specString: string, format: SpecFormatHint = 'auto'): {
  actions: IToolAction[];
  baseUrl: string;
  /** Canonical OpenAPI JSON string (YAML/Postman inputs are converted). */
  normalizedSpec: string;
} {
  // Accept OpenAPI JSON/YAML or a Postman collection; normalize to OpenAPI JSON.
  const { openApiJson } = normalizeApiSpec(specString, format);

  let spec: OpenApiSpec;
  try {
    spec = JSON.parse(openApiJson);
  } catch {
    throw new Error('Invalid JSON: could not parse OpenAPI specification');
  }

  if (!spec.paths || typeof spec.paths !== 'object') {
    throw new Error('OpenAPI specification must contain a "paths" object');
  }

  let baseUrl = '';
  if (spec.servers && spec.servers.length > 0) {
    baseUrl = spec.servers[0].url;
  }

  const actions: IToolAction[] = [];
  const httpMethods = ['get', 'post', 'put', 'patch', 'delete'];

  for (const [path, pathItem] of Object.entries(spec.paths)) {
    for (const method of httpMethods) {
      const operation = pathItem[method] as OpenApiOperation | undefined;
      if (!operation) continue;

      const opName =
        operation.operationId ||
        `${method}_${path.replace(/[^a-zA-Z0-9]/g, '_')}`;

      const actionKey = slugify(opName, SLUG_OPTIONS);
      const description =
        operation.summary || operation.description || `${method.toUpperCase()} ${path}`;

      // Build input schema from parameters + requestBody
      const properties: Record<string, unknown> = {};
      const required: string[] = [];

      if (operation.parameters) {
        for (const param of operation.parameters) {
          properties[param.name] = {
            type: (param.schema as Record<string, unknown>)?.type || 'string',
            description: param.description || `Parameter: ${param.name} (in ${param.in})`,
            ...(param.schema || {}),
          };
          if (param.required) required.push(param.name);
        }
      }

      if (operation.requestBody?.content) {
        const jsonContent = operation.requestBody.content['application/json'];
        if (jsonContent?.schema) {
          properties['body'] = { ...jsonContent.schema, description: 'Request body' };
          if (operation.requestBody.required) required.push('body');
        }
      }

      const inputSchema: Record<string, unknown> = { type: 'object', properties };
      if (required.length > 0) inputSchema.required = required;

      actions.push({
        key: actionKey,
        name: opName,
        description,
        inputSchema,
        executionType: 'openapi_http',
        httpMethod: method.toUpperCase(),
        httpPath: path,
        annotations: openApiActionAnnotations(method),
      });
    }
  }

  if (actions.length === 0) {
    throw new Error('No operations found in the OpenAPI specification');
  }

  return { actions, baseUrl, normalizedSpec: openApiJson };
}

// ── MCP Tool Discovery ───────────────────────────────────────────────────

/**
 * Discover tools from an MCP server endpoint.
 * For now, fetches tool list via the MCP SSE/streamable-http protocol.
 */
export async function discoverMcpTools(
  endpoint: string,
  transport: 'sse' | 'streamable-http',
  auth?: IToolAuthConfig,
  extraHeaders?: Record<string, string>,
): Promise<IToolAction[]> {
  try {
    const mcpTools = await remoteListTools({
      url: endpoint,
      transport,
      auth: toMcpAuth(auth),
      ...(extraHeaders ? { extraHeaders } : {}),
    });

    return mcpTools.map((t) => {
      // The server's own markings (readOnlyHint, destructiveHint…), kept as sent; the tool's title rides along.
      const annotations = sanitizeAnnotations({ ...(t.annotations ?? {}), ...(t.title ? { title: t.title } : {}) });
      return {
        key: slugify(t.name, SLUG_OPTIONS),
        name: t.name,
        description: t.description || t.name,
        inputSchema: t.inputSchema || { type: 'object', properties: {} },
        executionType: 'mcp_call' as const,
        mcpToolName: t.name,
        ...(annotations ? { annotations } : {}),
      };
    });
  } catch (err) {
    logger.error('Failed to discover MCP tools', { endpoint, error: err });
    throw new Error(`Failed to discover MCP tools: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** A tool credential in the MCP client's shape. `none` and `connector` add no header. */
function toMcpAuth(auth: IToolAuthConfig | undefined): IMcpAuthConfig | undefined {
  if (auth?.type !== 'token' && auth?.type !== 'header' && auth?.type !== 'basic') return undefined;
  return {
    type: auth.type,
    token: auth.token,
    headerName: auth.headerName,
    headerValue: auth.headerValue,
    username: auth.username,
    password: auth.password,
  };
}

// ── CRUD ──────────────────────────────────────────────────────────────────

export async function createTool(
  tenantDbName: string,
  tenantId: string,
  userId: string,
  projectId: string | undefined,
  input: CreateToolInput,
): Promise<ITool> {
  if ((input.upstreamAuth as IToolAuthConfig | undefined)?.type === 'connector') {
    throw new Error(MANAGED_AUTH_ERROR);
  }
  // A `connector` tool is created by the Connectors module (createManagedTool), never from outside.
  if (input.type !== 'openapi' && input.type !== 'mcp') {
    throw new Error('Tool type must be "openapi" or "mcp"');
  }
  const key = await generateUniqueKey(tenantDbName, projectId, input.key?.trim() || input.name);

  let actions: IToolAction[] = [];
  let upstreamBaseUrl = input.upstreamBaseUrl;
  let normalizedSpec = input.openApiSpec;

  if (input.type === 'openapi') {
    if (!input.openApiSpec) {
      throw new Error('OpenAPI specification is required for "openapi" tool type');
    }
    const parsed = parseOpenApiToActions(input.openApiSpec, input.specFormat);
    actions = parsed.actions;
    normalizedSpec = parsed.normalizedSpec;
    if (!upstreamBaseUrl && parsed.baseUrl) upstreamBaseUrl = parsed.baseUrl;
    if (!upstreamBaseUrl) {
      throw new Error('Upstream base URL is required. Provide it explicitly or include a servers array in the spec.');
    }
  } else if (input.type === 'mcp') {
    if (!input.mcpEndpoint) {
      throw new Error('MCP endpoint URL is required for "mcp" tool type');
    }
    actions = await discoverMcpTools(
      input.mcpEndpoint,
      input.mcpTransport || 'streamable-http',
      input.upstreamAuth as IToolAuthConfig,
    );
  }

  // The person creating the tool approves the definitions they are shown; a definition the scan rates high still
  // waits for review (see `toolDefinitionTrust.ts`).
  const trust = input.type === 'mcp'
    ? reconcileToolActions({
      // The hints of an MCP server are not trusted until an admin trusts them (never `undefined`: Mongo stores it as null).
      metadata: { trustServerHints: false },
      previousActions: [],
      nextActions: actions,
      operatorChange: true,
    })
    : undefined;

  return runWithTenantScope(tenantDbName, async (db) => {
    const tool = await db.createTool({
      tenantId,
      projectId: projectId ?? undefined,
      key,
      name: input.name.trim(),
      description: input.description?.trim(),
      type: input.type,
      status: 'active',
      actions,
      openApiSpec: normalizedSpec,
      upstreamBaseUrl,
      upstreamAuth: input.upstreamAuth
        ? sealAuthConfig(
          input.upstreamAuth as IToolAuthConfig,
          toolDestination(input.type, { upstreamBaseUrl, mcpEndpoint: input.mcpEndpoint }),
        )
        : undefined,
      mcpEndpoint: input.mcpEndpoint,
      mcpTransport: input.mcpTransport,
      ...(trust ? { metadata: trust.metadata } : {}),
      createdBy: userId,
    });

    logger.info('Tool created', { key, type: input.type, tenantId, actionCount: actions.length });
    if (trust?.newlyPending.length) warnDefinitionsWaiting(tenantId, key, trust.newlyPending);
    return tool;
  });
}

/** One log line when definitions started waiting for review: counts and bounded names, never a definition's text. */
function warnDefinitionsWaiting(tenantId: string, toolKey: string, names: readonly string[]): void {
  logger.warn('Tool definitions wait for review', {
    tenantId,
    toolKey,
    count: names.length,
    names: names.slice(0, 10).map((name) => name.slice(0, 80)),
  });
}

export async function updateTool(
  tenantDbName: string,
  toolId: string,
  userId: string,
  input: UpdateToolInput,
): Promise<ITool | null> {
  return runWithTenantScope(tenantDbName, async (db) => {
    const updateData: Record<string, unknown> = { updatedBy: userId };

    // Fetched lazily, at most once, by whichever branch below needs the
    // currently-stored tool (existing metadata for the runtime-header merge,
    // or the existing sealed auth config to preserve/re-seal on update).
    let existingTool: ITool | null | undefined;
    const loadExisting = async () => {
      if (existingTool === undefined) existingTool = await db.findToolById(toolId);
      return existingTool;
    };

    if ((input.upstreamAuth as IToolAuthConfig | undefined)?.type === 'connector') {
      throw new Error(MANAGED_AUTH_ERROR);
    }
    if (isManagedTool(await loadExisting())) throw new Error(MANAGED_TOOL_ERROR);

    if (input.name !== undefined) updateData.name = input.name.trim();
    if (input.description !== undefined) updateData.description = input.description.trim();
    if (input.status !== undefined) updateData.status = input.status;
    if (input.upstreamBaseUrl !== undefined) updateData.upstreamBaseUrl = input.upstreamBaseUrl;
    if (input.mcpEndpoint !== undefined) updateData.mcpEndpoint = input.mcpEndpoint;
    if (input.mcpTransport !== undefined) updateData.mcpTransport = input.mcpTransport;

    // Runtime-header passthrough policy lives in the metadata blob (no schema
    // migration needed in either DB tree).
    // A tool that accepts caller headers lists the header names it forwards, as an MCP server does: with no list nothing is
    // passed on, so a policy without one is refused when it is saved.
    if (input.runtimeHeaders !== undefined) {
      const headerError = mcpRuntimeHeaderPolicyError(input.runtimeHeaders);
      if (headerError) throw new Error(headerError);
      const existing = await loadExisting();
      const names = [...new Set((input.runtimeHeaders?.allowedNames ?? []).map((name) => name.trim()).filter(Boolean))];
      const nextMetadata: Record<string, unknown> = { ...(existing?.metadata ?? {}) };
      // Never an `undefined` value: MongoDB would store it as null.
      if (input.runtimeHeaders === null) delete nextMetadata.runtimeHeaders;
      else nextMetadata.runtimeHeaders = {
        allow: input.runtimeHeaders.allow === true,
        ...(names.length ? { allowedNames: names } : {}),
      };
      updateData.metadata = nextMetadata;
    }

    // Trust in the MCP server's own hints (custom tools of type mcp). A new endpoint starts untrusted again, unless
    // the same request sets the value (an admin's call).
    if (input.trustServerHints !== undefined || input.mcpEndpoint !== undefined) {
      const existing = await loadExisting();
      if (existing?.type === 'mcp') {
        const newEndpoint = input.mcpEndpoint !== undefined && !sameDestination(input.mcpEndpoint, existing.mcpEndpoint);
        const nextTrust = input.trustServerHints ?? (newEndpoint ? false : undefined);
        if (nextTrust !== undefined) {
          updateData.metadata = {
            ...((updateData.metadata as Record<string, unknown> | undefined) ?? existing.metadata ?? {}),
            trustServerHints: nextTrust,
          };
        }
      } else if (input.trustServerHints !== undefined) {
        throw new Error('trustServerHints applies to MCP tools');
      }
    }

    // Re-parse spec or re-discover MCP tools if source config changed
    if (input.openApiSpec !== undefined) {
      const { actions, baseUrl: specBaseUrl, normalizedSpec } = parseOpenApiToActions(
        input.openApiSpec,
        input.specFormat,
      );
      updateData.openApiSpec = normalizedSpec;
      updateData.actions = actions;
      if (!input.upstreamBaseUrl && specBaseUrl) {
        updateData.upstreamBaseUrl = specBaseUrl;
      }
    }

    // A stored credential was entered for the server the tool calls: it never follows the
    // upstream address or MCP endpoint to another origin. On such a move only secrets typed
    // in this request are kept; masked (kept) or omitted ones are dropped and must be entered again.
    // Secrets are sealed with the origin of the address as this request sees it (the stored tool
    // it read them from, plus its own changes), and execution refuses a secret stored for another
    // origin, whatever order updates are written in.
    const stored = await loadExisting();
    const destination = toolDestination(stored?.type, {
      upstreamBaseUrl: (updateData.upstreamBaseUrl as string | undefined) ?? stored?.upstreamBaseUrl,
      mcpEndpoint: (updateData.mcpEndpoint as string | undefined) ?? stored?.mcpEndpoint,
    });
    if (input.upstreamAuth !== undefined) {
      updateData.upstreamAuth = mergeAuthConfigUpdate(stored?.upstreamAuth, input.upstreamAuth, destination);
    }
    const moves = (field: 'upstreamBaseUrl' | 'mcpEndpoint') => updateData[field] !== undefined
      && !sameDestination(updateData[field] as string | undefined, stored?.[field]);
    if (hasStoredSecret(stored?.upstreamAuth) && (moves('upstreamBaseUrl') || moves('mcpEndpoint'))) {
      updateData.upstreamAuth = input.upstreamAuth !== undefined
        ? mergeAuthConfigUpdate(undefined, input.upstreamAuth, destination)
        : sealAuthConfig({ ...stored!.upstreamAuth!, token: undefined, headerValue: undefined, password: undefined });
    }

    return db.updateTool(toolId, updateData as Partial<ITool>);
  });
}

// ── Managed tools ─────────────────────────────────────────────────────────

/** The address a tool's credential is used with: the MCP endpoint of an MCP tool, the upstream address otherwise. */
function toolDestination(
  type: ITool['type'] | undefined,
  addresses: Pick<ITool, 'upstreamBaseUrl' | 'mcpEndpoint'>,
): string | undefined {
  return type === 'mcp' ? addresses.mcpEndpoint : addresses.upstreamBaseUrl;
}

/** The same server: the same address, or two addresses that parse to one origin (scheme, host, port). */
function sameDestination(next: string | undefined, previous: string | undefined): boolean {
  const a = (next ?? '').trim();
  const b = (previous ?? '').trim();
  if (a === b) return true;
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/** The stored auth holds a secret (sealed, or a plaintext one from before sealing). */
function hasStoredSecret(auth: IToolAuthConfig | undefined): boolean {
  return Boolean(auth && (auth.sealed || auth.token || auth.headerValue || auth.password));
}

const MANAGED_AUTH_ERROR = 'A connector credential can only be set by the Connectors module';
const MANAGED_TOOL_ERROR = 'This tool is managed by a connector. Change it from the connector.';

/** A tool another module owns. Its credential comes from that module for each call; the Tools API cannot change it. */
export function isManagedTool(tool: Pick<ITool, 'upstreamAuth'> | null | undefined): boolean {
  return tool?.upstreamAuth?.type === 'connector';
}

/**
 * Creates a tool the Connectors module owns. Its actions come from the caller,
 * which discovered them with the connector's credential.
 */
export async function createManagedTool(
  tenantDbName: string,
  tenantId: string,
  userId: string,
  projectId: string | undefined,
  input: ManagedToolInput,
): Promise<ITool> {
  const key = await generateUniqueKey(tenantDbName, projectId, input.key?.trim() || input.name);
  return runWithTenantScope(tenantDbName, async (db) => {
    const tool = await db.createTool({
      tenantId,
      projectId: projectId ?? undefined,
      key,
      name: input.name.trim(),
      description: input.description?.trim(),
      type: input.type,
      status: input.status ?? 'active',
      actions: input.actions,
      openApiSpec: input.openApiSpec,
      upstreamBaseUrl: input.upstreamBaseUrl,
      upstreamAuth: { type: 'connector', connectorId: input.connectorId },
      mcpEndpoint: input.mcpEndpoint,
      mcpTransport: input.mcpTransport,
      metadata: input.metadata,
      createdBy: userId,
    });
    logger.info('Managed tool created', { key, type: input.type, tenantId, actionCount: input.actions.length });
    return tool;
  });
}

/** Updates a tool the given connector owns; refuses any other tool. */
export async function updateManagedTool(
  tenantDbName: string,
  toolId: string,
  connectorId: string,
  userId: string,
  patch: ManagedToolUpdate,
): Promise<ITool | null> {
  return runWithTenantScope(tenantDbName, async (db) => {
    const existing = await db.findToolById(toolId);
    if (!existing) return null;
    if (existing.upstreamAuth?.type !== 'connector' || existing.upstreamAuth.connectorId !== connectorId) {
      throw new Error('The tool is not managed by this connector');
    }
    const update: Partial<ITool> = { updatedBy: userId };
    if (patch.name !== undefined) update.name = patch.name.trim();
    if (patch.description !== undefined) update.description = patch.description.trim();
    if (patch.status !== undefined) update.status = patch.status;
    if (patch.actions !== undefined) update.actions = patch.actions;
    if (patch.mcpEndpoint !== undefined) update.mcpEndpoint = patch.mcpEndpoint;
    if (patch.mcpTransport !== undefined) update.mcpTransport = patch.mcpTransport;
    if (patch.upstreamBaseUrl !== undefined) update.upstreamBaseUrl = patch.upstreamBaseUrl;
    if (patch.openApiSpec !== undefined) update.openApiSpec = patch.openApiSpec;
    if (patch.metadata !== undefined) update.metadata = patch.metadata;
    return db.updateTool(toolId, update);
  });
}

export async function deleteTool(
  tenantDbName: string,
  toolId: string,
): Promise<boolean> {
  return runWithTenantScope(tenantDbName, async (db) => {
    return db.deleteTool(toolId);
  });
}

export async function getTool(
  tenantDbName: string,
  toolId: string,
): Promise<ITool | null> {
  return runWithTenantScope(tenantDbName, async (db) => {
    return db.findToolById(toolId);
  });
}

export async function getToolByKey(
  tenantDbName: string,
  key: string,
  projectId?: string | null,
): Promise<ITool | null> {
  return runWithTenantScope(tenantDbName, async (db) => {
    return db.findToolByKey(key, projectId);
  });
}

export async function listTools(
  tenantDbName: string,
  filters?: {
    projectId?: string;
    type?: ITool['type'];
    status?: ITool['status'];
    search?: string;
  },
): Promise<ITool[]> {
  return runWithTenantScope(tenantDbName, async (db) => {
    return db.listTools(filters);
  });
}

export async function countTools(
  tenantDbName: string,
  projectId?: string,
): Promise<number> {
  return runWithTenantScope(tenantDbName, async (db) => {
    return db.countTools(projectId);
  });
}

/**
 * Re-sync actions from source (re-parse OpenAPI or re-discover MCP tools).
 *
 * What an MCP server now lists is compared with what was approved: a definition that is new, changed or flagged by the
 * scan is stored but waits for review, and its action is neither bound to an agent nor executable until a reviewer approves
 * it (`reviewToolDefinitions`).
 */
export async function syncToolActions(
  tenantDbName: string,
  toolId: string,
  userId: string,
): Promise<ITool | null> {
  return runWithTenantScope(tenantDbName, async (db) => {
    const tool = await db.findToolById(toolId);
    if (!tool) throw new Error('Tool not found');

    // A connector tool's actions are the connector's own: only its owner changes them.
    if (tool.type === 'connector') return tool;

    let actions: IToolAction[] = [];

    if (tool.type === 'openapi' && tool.openApiSpec) {
      const parsed = parseOpenApiToActions(tool.openApiSpec);
      actions = parsed.actions;
    } else if (tool.type === 'mcp' && tool.mcpEndpoint) {
      const upstream = await resolveUpstreamAuth(tool, tool.mcpEndpoint);
      actions = await discoverMcpTools(
        tool.mcpEndpoint,
        tool.mcpTransport || 'streamable-http',
        upstream.auth,
        upstream.headers,
      );
    }

    if (isReviewedTool(tool)) {
      // The discovery waited on the network: what is stored now (a review, a header setting saved meanwhile) is read again,
      // so the comparison and the write start from it.
      const current = (await db.findToolById(toolId)) ?? tool;
      const trust = reconcileToolActions({
        metadata: current.metadata,
        previousActions: current.actions,
        nextActions: actions,
        operatorChange: false,
      });
      if (trust.newlyPending.length) warnDefinitionsWaiting(tool.tenantId, tool.key, trust.newlyPending);
      return db.updateTool(toolId, { actions, metadata: trust.metadata, updatedBy: userId });
    }

    return db.updateTool(toolId, { actions, updatedBy: userId });
  });
}

/**
 * Apply a reviewer's decision on the definitions of an MCP tool and store the result. Returns null when the tool does not
 * exist. Throws `ToolReviewStaleError` (nothing stored) when a decision names a definition other than the one waiting, and
 * a plain error for a tool whose definitions are not reviewed.
 */
export async function reviewToolDefinitions(
  tenantDbName: string,
  toolId: string,
  userId: string,
  request: ToolReviewRequest,
): Promise<{ tool: ITool; outcome: ToolReviewOutcome } | null> {
  return runWithTenantScope(tenantDbName, async (db) => {
    const tool = await db.findToolById(toolId);
    if (!tool) return null;
    if (!isReviewedTool(tool)) throw new Error('Only the actions of an MCP tool are reviewed');
    const outcome = applyToolReview(tool, request);
    const updated = await db.updateTool(toolId, { metadata: outcome.metadata, updatedBy: userId });
    return updated ? { tool: updated, outcome } : null;
  });
}

export interface ToolReviewAuditInput {
  tenantId: string;
  tenantDbName: string;
  actorUserId: string;
  actorEmail?: string;
  actorRole?: string;
  projectId?: string;
  requestId?: string;
  ipAddress?: string;
  userAgent?: string;
  method: string;
  /** Path only; never the query string. */
  path: string;
  tool: Pick<ITool, 'key'> & { _id?: ITool['_id'] };
  request: ToolReviewRequest;
  outcome: ToolReviewOutcome;
}

const MAX_AUDITED_NAMES = 50;

/**
 * One audit row for a review decision, linked to the request by `requestId`. The response-time audit hook records THAT
 * someone called the review route; this row says which definitions were approved, rejected or switched on, by name and
 * hash. Fire-and-forget: the decision has already been stored.
 */
export function recordToolReviewAudit(input: ToolReviewAuditInput): void {
  const hashOf = (list: ToolReviewRequest['approve'], names: readonly string[]) => (list ?? [])
    .filter((item) => names.includes(item.name))
    .slice(0, MAX_AUDITED_NAMES)
    .map((item) => ({ name: item.name.slice(0, 200), hash: item.hash }));
  const { outcome } = input;
  if (!outcome.approved.length && !outcome.rejected.length && !outcome.enabled.length) return;
  criticalFireAndForget('tool-review-audit', () => recordAuditLog(
    { tenantDbName: input.tenantDbName, tenantId: input.tenantId },
    {
      actorType: 'user',
      actorUserId: input.actorUserId,
      actorEmail: input.actorEmail,
      actorRole: input.actorRole,
      projectId: input.projectId,
      requestId: input.requestId,
      service: 'tools',
      action: 'security',
      event: 'tool.definitions.reviewed',
      method: input.method,
      path: input.path,
      statusCode: 200,
      outcome: 'success',
      ipAddress: input.ipAddress,
      userAgent: input.userAgent,
      resourceType: 'tool',
      resourceId: input.tool._id ? String(input.tool._id) : undefined,
      metadata: {
        toolKey: input.tool.key,
        approved: hashOf(input.request.approve, outcome.approved),
        rejected: hashOf(input.request.reject, outcome.rejected),
        enabled: hashOf(input.request.enable, outcome.enabled),
      },
    },
  ));
}

// ── Execution ─────────────────────────────────────────────────────────────

/**
 * Names of the headers that carry a credential for a tool's upstream: the
 * configured auth header and the caller's runtime headers. They are dropped
 * when a redirect leads to another origin (`safeFetch` `sensitiveHeaders`).
 */
function credentialHeaderNames(
  upstream: UpstreamAuth,
  runtimeHeaders?: Record<string, string>,
): string[] {
  const { auth } = upstream;
  return [
    ...(auth.type === 'header' && auth.headerName ? [auth.headerName] : []),
    ...Object.keys(upstream.headers),
    ...Object.keys(runtimeHeaders ?? {}),
  ];
}

interface UpstreamAuth {
  auth: IToolAuthConfig;
  /** Headers the tool's owner adds to every upstream request. */
  headers: Record<string, string>;
}

/**
 * The credential for one upstream call to `destination`. A connector-managed tool gets it from
 * the Connectors module (and fails closed without it); any other tool opens
 * its own sealed config, which is refused when it was stored for another origin.
 */
async function resolveUpstreamAuth(tool: ITool, destination: string | undefined, caller?: ConsoleIdentityCaller): Promise<UpstreamAuth> {
  if (!isManagedTool(tool)) return { auth: openAuthConfigFor(tool.upstreamAuth, destination), headers: {} };
  const resolver = getToolCredentialResolver();
  if (!resolver) {
    throw new Error('This tool is managed by a connector, and the Connectors module is not available');
  }
  const { auth, headers } = await resolver(tool, caller ? { caller } : undefined);
  if (auth.type === 'connector') throw new Error('The connector did not supply a credential');
  return { auth, headers: headers ?? {} };
}

/**
 * Execute a specific action on a tool.
 */
export async function executeToolAction(
  tool: ITool,
  actionKey: string,
  args: Record<string, unknown>,
  runtimeHeaders?: Record<string, string>,
  options?: ExecuteToolActionOptions,
): Promise<ExecuteToolActionResult> {
  await assertServiceEnabled({ tenantId: tool.tenantId }, 'tools');
  const action = tool.actions.find((a) => a.key === actionKey);
  if (!action) {
    throw new Error(`Action "${actionKey}" not found on tool "${tool.name}"`);
  }
  // An action whose definition waits for review (or was rejected) does not run, whoever asks: a binding that is
  // stale, the dashboard and the API all end here.
  const hold = toolActionHold(tool, action);
  if (hold) throw new ToolActionHeldError(tool.key, action.key, hold);

  const start = Date.now();

  // A connector's own action: the Connectors module runs it with the
  // connector's credential, so no credential is resolved (or held) here.
  if (action.executionType === 'connector_action') {
    const executor = getToolActionExecutor();
    if (!executor) {
      throw new Error('This tool is managed by a connector, and the Connectors module is not available');
    }
    const { result, isError } = await executor({
      tool,
      action,
      args,
      ...(options?.caller ? { caller: options.caller } : {}),
      ...(options?.conversationFiles ? { conversationFiles: options.conversationFiles } : {}),
    });
    return { result, latencyMs: Date.now() - start, ...(isError ? { isError } : {}) };
  }

  const upstream = await resolveUpstreamAuth(
    tool,
    action.executionType === 'mcp_call' ? tool.mcpEndpoint : tool.upstreamBaseUrl,
    options?.caller,
  );
  if (isManagedTool(tool)) options?.onSecrets?.(authConfigSecretValues(upstream.auth));

  if (action.executionType === 'openapi_http') {
    return executeOpenApiAction(tool, action, args, start, upstream, runtimeHeaders);
  } else if (action.executionType === 'mcp_call') {
    return executeMcpAction(tool, action, args, start, upstream, runtimeHeaders);
  }

  throw new Error(`Unsupported execution type: ${action.executionType}`);
}

async function executeOpenApiAction(
  tool: ITool,
  action: IToolAction,
  args: Record<string, unknown>,
  start: number,
  upstream: UpstreamAuth,
  runtimeHeaders?: Record<string, string>,
): Promise<ExecuteToolActionResult> {
  if (!tool.upstreamBaseUrl) {
    throw new Error('Tool has no upstream base URL configured');
  }
  if (!action.httpPath) {
    throw new Error(`Action "${action.key}" has no HTTP path`);
  }

  // Path parameters are filled in the action's path template only, and only the
  // arguments the action declares are sent; see `buildOpenApiRequest` for the
  // rules. A problem with the arguments throws `McpToolInputError`.
  const request = buildOpenApiRequest({
    baseUrl: tool.upstreamBaseUrl,
    httpPath: action.httpPath,
    inputSchema: action.inputSchema,
    declaredNames: specDeclaredParameters(tool, action),
    args,
  });

  // Build headers with auth
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };

  const { auth } = upstream;
  if (auth.type === 'token' && auth.token) {
    headers['Authorization'] = `Bearer ${auth.token}`;
  } else if (auth.type === 'header' && auth.headerName && auth.headerValue) {
    headers[auth.headerName] = auth.headerValue;
  } else if (auth.type === 'basic' && auth.username && auth.password) {
    const encoded = Buffer.from(`${auth.username}:${auth.password}`).toString('base64');
    headers['Authorization'] = `Basic ${encoded}`;
  }

  // Caller-supplied runtime headers (already policy-filtered) win over the owner's headers and static auth.
  Object.assign(headers, upstream.headers, runtimeHeaders);

  const fetchOptions: RequestInit = {
    method: action.httpMethod || 'GET',
    headers,
  };

  if (request.body && ['POST', 'PUT', 'PATCH'].includes(action.httpMethod || '')) {
    fetchOptions.body = JSON.stringify(request.body);
  }

  const turnSignal = currentTurnSignal();
  if (turnSignal) fetchOptions.signal = turnSignal;
  const response = await safeFetch(request.url, fetchOptions, {
    sensitiveHeaders: credentialHeaderNames(upstream, runtimeHeaders),
  });
  const latencyMs = Date.now() - start;

  if (!response.ok) {
    // The text of a failed answer goes on to the caller (the model reads it), so it is short and holds none of the
    // credentials this call sent.
    const errorText = await readUpstreamErrorText(response, upstreamSecretValues(upstream, runtimeHeaders), turnSignal);
    throw new Error(`Upstream API error (${response.status}): ${errorText}`);
  }

  const contentType = response.headers.get('content-type') || '';
  const text = await readUpstreamBodyText(response, turnSignal);
  return { result: contentType.includes('application/json') ? JSON.parse(text) : text, latencyMs };
}

/** The error text of a failed upstream answer: read up to this many bytes, kept up to this many characters. */
const UPSTREAM_ERROR_READ_MAX_BYTES = 64 * 1024;
const UPSTREAM_ERROR_TEXT_MAX_CHARS = 500;

/** Every credential value this call sent upstream: the tool's own, the owner's extra headers, the caller's runtime headers. */
function upstreamSecretValues(upstream: UpstreamAuth, runtimeHeaders?: Record<string, string>): string[] {
  return [
    ...authConfigSecretValues(upstream.auth),
    ...Object.values(upstream.headers),
    ...Object.values(runtimeHeaders ?? {}),
  ];
}

/**
 * The body of a successful upstream answer. It is read up to the same figure the MCP client holds an upstream to
 * (`mcp.upstream.maxResponseBytes`): a larger body is refused as soon as it crosses the limit, never fully buffered.
 */
async function readUpstreamBodyText(response: Response, signal?: AbortSignal): Promise<string> {
  const maxBytes = getConfig().mcp.upstream.maxResponseBytes;
  try {
    return await readResponseText(response, { maxBytes, ...(signal ? { signal } : {}) });
  } catch (error) {
    if (error instanceof ResponseTooLargeError) {
      throw new Error(`The upstream answer is larger than the limit of ${maxBytes} bytes and was not read`);
    }
    throw error;
  }
}

/** The text of a failed upstream answer: credentials masked first, then cut, so no part of one survives the cut. */
async function readUpstreamErrorText(
  response: Response,
  secretValues: readonly string[],
  signal?: AbortSignal,
): Promise<string> {
  let text: string;
  try {
    text = await readResponseText(response, {
      maxBytes: Math.min(getConfig().mcp.upstream.maxResponseBytes, UPSTREAM_ERROR_READ_MAX_BYTES),
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    return error instanceof ResponseTooLargeError ? 'The error answer was too large to show' : 'Unknown error';
  }
  return maskSecretValues(text, secretValues, { maxChars: UPSTREAM_ERROR_TEXT_MAX_CHARS });
}

async function executeMcpAction(
  tool: ITool,
  action: IToolAction,
  args: Record<string, unknown>,
  start: number,
  upstream: UpstreamAuth,
  runtimeHeaders?: Record<string, string>,
): Promise<ExecuteToolActionResult> {
  if (!tool.mcpEndpoint) {
    throw new Error('Tool has no MCP endpoint configured');
  }

  const turnSignal = currentTurnSignal();
  // Streamable HTTP: a JSON or SSE answer, and a session when the server requires one.
  const callResult = await remoteRpc({
    url: tool.mcpEndpoint,
    transport: tool.mcpTransport || 'streamable-http',
    auth: toMcpAuth(upstream.auth),
    // Caller-supplied runtime headers (already policy-filtered) win over the owner's headers and static auth.
    extraHeaders: { ...upstream.headers, ...(runtimeHeaders ?? {}) },
    ...(turnSignal ? { signal: turnSignal } : {}),
  }, 'tools/call', {
    name: action.mcpToolName || action.name,
    arguments: args,
  }) as { content?: unknown; isError?: boolean } | undefined;

  const latencyMs = Date.now() - start;

  // MCP tools/call returns the result in result.content
  const content = callResult?.content;
  let result: unknown;
  if (contentHasMedia(content)) {
    // Keep images/audio/resources as a ToolOutput; text-only results keep the legacy unwrap.
    result = mcpResultToToolOutput(callResult);
  } else if (Array.isArray(content)) {
    const textParts = content.filter((c: { type: string }) => c.type === 'text');
    result = textParts.length === 1
      ? textParts[0].text
      : textParts.map((c: { text: string }) => c.text).join('\n');
  } else {
    result = callResult;
  }

  // A tool that failed on the server's side answers 200 with `isError: true`. The text still goes to the
  // caller (the model reads it), but the call is a failure for logs and metrics.
  const isError = callResult?.isError === true;
  return { result, latencyMs, ...(isError ? { isError: true } : {}) };
}

// ── Serialization ─────────────────────────────────────────────────────────

/** A tool as the API shows it. A tool whose MCP definitions are reviewed also carries the review state (`definitionReview`). */
export type ToolViewWithReview = ToolView & { definitionReview?: ToolDefinitionReviewView };

export function serializeTool(tool: ITool): ToolViewWithReview {
  const definitionReview = buildToolDefinitionReviewView(tool);
  return {
    id: String(tool._id),
    tenantId: tool.tenantId,
    projectId: tool.projectId,
    key: tool.key,
    name: tool.name,
    description: tool.description,
    type: tool.type,
    status: tool.status,
    // Read through `effectiveActionAnnotations`, so a record saved before the field existed shows its markings too.
    actions: tool.actions.map((action) => {
      // What the view shows is what the server sent; the approval screens apply the trust (`toolHintsTrusted`) themselves.
      const annotations = effectiveActionAnnotations(action, { trustServerHints: true });
      return Object.keys(annotations).length > 0 ? { ...action, annotations } : action;
    }),
    upstreamBaseUrl: tool.upstreamBaseUrl,
    mcpEndpoint: tool.mcpEndpoint,
    mcpTransport: tool.mcpTransport,
    metadata: metadataForView(tool),
    ...(definitionReview ? { definitionReview } : {}),
    ...(tool.upstreamAuth && tool.upstreamAuth.type !== 'none' ? { upstreamAuthType: tool.upstreamAuth.type } : {}),
    ...(tool.upstreamAuth?.type === 'connector' && tool.upstreamAuth.connectorId
      ? { managedBy: { kind: 'connector' as const, id: tool.upstreamAuth.connectorId } }
      : {}),
    createdBy: tool.createdBy,
    updatedBy: tool.updatedBy,
    createdAt: tool.createdAt,
    updatedAt: tool.updatedAt,
  };
}

// ── Request Logging ───────────────────────────────────────────────────────

/**
 * Outbound secret values that could be echoed back into a logged response for
 * this tool: the caller's applied runtime-header values plus the tool's own
 * static upstream credential. Tool auth is sealed at rest (see
 * `@/lib/services/tools/secretVault`), so it is opened here to get the
 * plaintext values to scrub. Passed to `logToolRequest`.
 */
export function toolRequestSecretValues(
  tool: ITool,
  runtimeHeaders?: Record<string, string>,
): string[] {
  return [
    ...Object.values(runtimeHeaders ?? {}),
    ...authConfigSecretValues(openAuthConfig(tool.upstreamAuth)),
  ];
}

/** Adds values a call resolved (see ExecuteToolActionOptions.onSecrets) to a request log's scrub list, once each. */
export function addSecretValues(target: string[], values: string[]): void {
  for (const value of values) {
    if (value && !target.includes(value)) target.push(value);
  }
}

export async function logToolRequest(
  tenantDbName: string,
  tenantId: string,
  projectId: string | undefined,
  toolKey: string,
  actionKey: string,
  actionName: string,
  status: 'success' | 'error',
  latencyMs: number,
  requestPayload?: Record<string, unknown>,
  responsePayload?: Record<string, unknown>,
  errorMessage?: string,
  callerType?: 'dashboard' | 'api' | 'agent',
  callerTokenId?: string,
  /** Log-safe runtime-auth info: header NAMES only, never values. */
  runtimeAuth?: RuntimeAuthLogInfo,
  /** Outbound secret values to scrub from echoed request/response payloads. */
  secretValues?: string[],
) {
  // Resolve attribution + rollup before any await so the request ALS is in
  // scope. `callerType`/`callerTokenId` stay for compat; the standard
  // userId/apiTokenId/actorType columns are stamped alongside.
  const attribution = recordUsageEvent({
    tenantDbName,
    tenantId,
    projectId,
    service: 'tools',
    refKey: toolKey,
    status,
    latencyMs,
  });
  // Health rollup. Failed calls are logged with latency 0 by the callers; the
  // rollup only records latency for successful calls, so that 0 never lands in
  // the histogram.
  recordEntityMetric({
    tenantDbName,
    tenantId,
    projectId,
    entityType: 'tool',
    entityKey: toolKey,
    source: 'service',
    outcome: status === 'success' ? 'ok' : 'error',
    latencyMs,
  });
  try {
    await runWithTenantScope(tenantDbName, async (db) => {
      await db.createToolRequestLog({
        userId: attribution.userId,
        apiTokenId: attribution.apiTokenId,
        actorType: attribution.actorType,
        tenantId,
        projectId,
        toolKey,
        actionKey,
        actionName,
        status,
        latencyMs,
        // Runtime-auth usage rides inside the payload blob so both DB schemas
        // persist it without a migration. Header names only — values never land here.
        // Scrub echoed secrets / sensitive keys and cap size before persisting.
        requestPayload: redactLogPayload(
          runtimeAuth
            ? { ...(requestPayload ?? {}), _runtimeAuth: runtimeAuth as unknown as Record<string, unknown> }
            : requestPayload,
          { secretValues },
        ),
        responsePayload: redactLogPayload(responsePayload, { secretValues }),
        errorMessage: redactLogString(errorMessage, secretValues),
        callerType,
        callerTokenId,
      });
    });
  } catch (err) {
    logger.error('Failed to log tool request', { toolKey, actionKey, error: err });
  }
}

export async function listToolRequestLogs(
  tenantDbName: string,
  toolKey: string,
  options: {
    limit?: number;
    skip?: number;
    from?: Date;
    to?: Date;
    status?: string;
    actionKey?: string;
    keyword?: string;
    /** Required: tool keys are unique per project, so logs are always read for one project. */
    projectId: string;
  },
) {
  return runWithTenantScope(tenantDbName, async (db) => {
    return db.listToolRequestLogs(toolKey, options);
  });
}

export async function countToolRequestLogs(
  tenantDbName: string,
  toolKey: string,
  options: { from?: Date; to?: Date; status?: string; actionKey?: string; keyword?: string; projectId: string },
) {
  return runWithTenantScope(tenantDbName, async (db) => {
    return db.countToolRequestLogs(toolKey, options);
  });
}

export async function aggregateToolRequestLogs(
  tenantDbName: string,
  toolKey: string,
  options: { from?: Date; to?: Date; groupBy?: 'hour' | 'day' | 'month'; projectId: string },
) {
  return runWithTenantScope(tenantDbName, async (db) => {
    return db.aggregateToolRequestLogs(toolKey, options);
  });
}
