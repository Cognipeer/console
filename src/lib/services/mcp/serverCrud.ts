import { createLogger } from '@/lib/core/logger';
import { runWithTenantScope } from '@/lib/database';
import type { DatabaseProvider, IMcpAuthConfig, IMcpExposureConfig, IMcpServer, IMcpStdioConfig, IMcpTool, McpSourceType, OwnedResourceListFilter } from '@/lib/database';
import type { CreateMcpServerInput, UpdateMcpServerInput, McpAuditContext } from './types';
import { deleteInstanceAssignment } from '@/lib/core/cluster';
import { mcpEntityId } from './mcpEntityId';
import { isMcpOAuthRequiredError, isMcpServerChangedError, McpServerChangedError, McpServerConfigError } from './errors';
import { sameInstant } from '@/lib/database/provider/writeFence';
import { readMcpOAuthConfigInput } from './oauth/config';
import { mcpOAuthAuthProvider } from './oauth/resolver';
import { mcpOAuthHubOwnerOf } from './oauth/owner';
import { releaseMcpOAuthApp, settleMcpOAuthSettings } from './oauth/settings';
import { mergeAuthConfigUpdate, mergeStdioConfigUpdate, openAuthConfig, sealAuthConfig, sealStdioEnv } from './secretVault';
import { assertMayChooseWorkloadGrant, assertStoredSecretsStayWithDestination, workloadGrantChangeOf } from './storedSecretsGuard';
import {
  assertLaunchCapabilities,
  launchRequirementsForCreate,
  launchRequirementsForUpdate,
  type McpCapabilities,
} from './capabilityGate';
import { remoteDiscover } from './remoteMcpClient';
import { CONSOLE_IDENTITY_AUTH_TYPE } from '@/lib/iam/consoleIdentity';
import { WORKLOAD_GRANT_AUTH_TYPE } from '@/lib/iam/workloadGrant';
import { pinnedPackageSpecError, stdioDiscover } from './stdioRunner';
import { DEFAULT_TOOL_GUARDRAIL_KEY, ensureDefaultToolGuardrail, resolveGuardrail } from '@/lib/services/guardrail/hooks/engine';
import {
  applyInstructionsReviewDecision,
  applyToolReviewDecision,
  getInstructionsReview,
  getToolReview,
  instructionsReviewInputError,
  isPinnedSource,
  reconcileInstructions,
  reconcileToolDefinitions,
  type InstructionsReconcileResult,
  type InstructionsReviewDecision,
  type ToolDefinitionReconcileResult,
  type ToolReviewDecision,
} from './toolSecurity';
import { getMcpRateLimits, metadataWithRateLimits, unknownRateLimitTools } from './rateLimitRules';
import {
  checkInstructionsWithGuardrail,
  checkToolDefinitionsWithGuardrail,
  getDefinitionGuardrail,
  type InstructionsGuardrailCheckResult,
} from './definitionGuardrail';
import { mcpSandboxRunner } from '@/enterprise/registry';
import { invalidateMcpGuardrailBinding } from '@/lib/services/guardrail/hooks/mcpHook';
import { requireInternalMcpProvider } from './internal/registry';
import { getCompositeConfig, metadataWithComposite } from './composite';
import { buildCompositeTools, reconcileCompositesForMember, reconcileOneComposite } from './compositeReconcile';
import { refuseEveryMember, type McpMemberUseCheck } from './serverAccess';
import {
  assertConsoleIdentitySource,
  assertWorkloadGrantSource,
  consoleIdentityAuthFor,
  prepareConsoleIdentityKey,
  pinWorkloadGrantSettings,
  prepareWorkloadGrantKey,
  withConsoleIdentityScrubbed,
} from './identityAuth';
import { revokeHeaderSecret, type HeaderSecretRevokeReason } from './headerSecret';
import { generateUniqueKey, resolveEndpointSlug } from './keys';
import { parseOpenApiSpec } from './openApiSpec';
import { forgetLastErrorWrite, lastErrorRecord, logMcpAuditDurable } from './requestLog';
import { bumpMcpServerRevision } from './serverRevision';
import { ensureDefaultResultCheck, startsWithDefaultResultCheck } from './defaultResultCheck';
import { createAuditChanges, diffForAudit, instructionsAuditChanges, instructionsDecisionAuditChange } from './serverAudit';
import { discoverToolsForServer } from './serverDiscovery';
import { assertOAuthSource, normalizeExposure, normalizeWorkloadGrantAuth, validateCreateInput } from './serverValidation';
import { isTokenOnlyServer, reachedTokenOnlyProvider, resolveExposure, resolveSourceType, tokenOnlyMessage, tokenOnlyProviderOf } from './serverView';
import { getDisabledToolNames, getToolAnnotationOverrides, getToolDescriptionOverrides, getToolNameOverrides, metadataWithDisabledTools, metadataWithInstructions, metadataWithToolAnnotations, metadataWithToolDescriptions, metadataWithToolNames, sanitizeAnnotationOverride, sanitizeToolNameOverride } from './toolOverrides';

const logger = createLogger('mcp-service');

/**
 * A guardrail a server names must exist where the server's calls are evaluated:
 * resolved exactly as the hook plane resolves it at call time (the server's
 * project first, then tenant-wide), so a key that would evaluate nothing is
 * refused when it is saved rather than ignored on every call. The tenant's
 * default tool guardrail is created on first use, so naming it creates it.
 */
async function assertMcpGuardrailExists(
  tenantDbName: string,
  scope: { tenantId: string; projectId?: string },
  guardrailKey: string,
  field: string,
): Promise<void> {
  if (guardrailKey === DEFAULT_TOOL_GUARDRAIL_KEY) {
    await ensureDefaultToolGuardrail(tenantDbName, scope.tenantId);
    return;
  }
  const record = await resolveGuardrail(tenantDbName, guardrailKey, scope.projectId);
  if (!record) {
    throw new McpServerConfigError(`${field}: guardrail "${guardrailKey.slice(0, 120)}" was not found`);
  }
}

/** Audit fields describing what a discovery changed in a server's tool definitions. */
function toolDefinitionAuditChanges(
  trust: ToolDefinitionReconcileResult | undefined,
  instructions?: InstructionsReconcileResult,
): Record<string, { from?: unknown; to?: unknown }> {
  const out: Record<string, { from?: unknown; to?: unknown }> = { ...instructionsAuditChanges(instructions) };
  if (!trust) return out;
  if (trust.added.length) out.toolsAdded = { to: trust.added };
  if (trust.removed.length) out.toolsRemoved = { from: trust.removed };
  if (trust.changed.length) out.toolsChanged = { to: trust.changed };
  if (trust.newlyPending.length) out.toolsAwaitingReview = { to: trust.newlyPending };
  if (trust.flagged.length) out.toolsFlagged = { to: trust.flagged };
  return out;
}

type Metadata = Record<string, unknown>;

/** What a guardrail check did to the waiting instructions text, as audit entries (the scan's own are in `instructionsAuditChanges`). */
function instructionsGuardrailAuditChanges(
  check: InstructionsGuardrailCheckResult | undefined,
): Record<string, { from?: unknown; to?: unknown }> {
  if (!check?.newlyFlagged) return {};
  const waiting = getInstructionsReview(check.metadata);
  return { instructionsFlagged: { to: (waiting?.findings ?? []).map((finding) => finding.rule).slice(0, 20) } };
}

function hasOwnName(map: Record<string, unknown>, name: string): boolean {
  return Object.prototype.hasOwnProperty.call(map, name);
}

/** The tool names a review decision names, approvals and rejections. */
function decidedNames(decision: ToolReviewDecision): string[] {
  return [...(decision.approve ?? []), ...(decision.reject ?? [])].map((item) => (typeof item === 'string' ? item : item.name));
}

/**
 * A review decision is for the definition the reviewer was shown: the one that waited when this request started (the
 * stored server, `before`). A tool whose waiting entry was put there, or replaced, by this very request (it also changed
 * what the server lists, or checked it against a guardrail: `now`) was shown to nobody, so a decision on it is stale and
 * the whole update is refused. Names that wait in neither state are not looked at here: they are ignored, as a tool that
 * is not waiting always was.
 */
function toolsNotShownToReviewer(before: Metadata | undefined, now: Metadata, decision: ToolReviewDecision): string[] {
  const shown = getToolReview(before);
  const waiting = getToolReview(now);
  return [...new Set(decidedNames(decision))].filter((name) => hasOwnName(waiting, name)
    && (!hasOwnName(shown, name)
      || shown[name].hash !== waiting[name].hash
      || heldAsFlagged(shown[name].reason) !== heldAsFlagged(waiting[name].reason)));
}

/**
 * Does the decision approve a definition that waits because the scan or a guardrail flagged it (a reason other than
 * plainly `new` or `changed`), as the stored server has it? Read from the state before this request, the one the reviewer
 * was shown.
 */
function approvesFlaggedDefinition(before: Metadata | undefined, decision: ToolReviewDecision): boolean {
  const shown = getToolReview(before);
  return (decision.approve ?? []).some((item) => {
    const name = typeof item === 'string' ? item : item.name;
    return hasOwnName(shown, name) && heldAsFlagged(shown[name].reason);
  });
}

/** Is a definition or an instructions text held because the scan or a guardrail flagged it (a reason other than plainly `new` or `changed`)? */
function heldAsFlagged(reason: string | undefined): boolean {
  return reason !== undefined && reason !== 'new' && reason !== 'changed';
}

/**
 * A decision on the pending instructions is for the text the reviewer was shown (the stored one, before this request).
 * It is stale when what waits now is another text, or the same text held for another kind of reason (this request's
 * check flagged it).
 */
function instructionsNotShownToReviewer(
  before: Metadata | undefined,
  now: Metadata,
  decision: InstructionsReviewDecision | undefined,
): boolean {
  if (decision === undefined) return false;
  const waiting = getInstructionsReview(now);
  if (!waiting) return false;
  const shown = getInstructionsReview(before);
  return !shown || shown.hash !== waiting.hash || heldAsFlagged(shown.reason) !== heldAsFlagged(waiting.reason);
}

/** Does the decision approve an instructions text that waits flagged, as the stored server had it before this request? */
function approvesFlaggedInstructions(before: Metadata | undefined, decision: InstructionsReviewDecision | undefined): boolean {
  return decision?.decision === 'approve' && heldAsFlagged(getInstructionsReview(before)?.reason);
}

export async function createMcpServer(
  tenantDbName: string,
  tenantId: string,
  userId: string,
  projectId: string | undefined,
  input: CreateMcpServerInput,
  audit?: McpAuditContext,
  options: {
    /**
     * What the caller may do beyond reaching another host (see `capabilityGate.ts`): a stdio server in the default
     * execution mode needs `stdioSubprocess`; a stdio server in a sandbox, or an internal one on a sandbox provider,
     * needs `sandboxServing`. Asked before anything is discovered or stored; an absent answer is a refusal (fails
     * closed), so a caller that creates only remote, OpenAPI or composite servers passes none.
     */
    capabilities?: McpCapabilities;
    /**
     * May the person creating a composite server use this member (`mcp-server.use`, see `serverAccess.ts`)? Asked for
     * every member before anything is stored. An absent answer refuses every member (fails closed), so only a caller
     * that creates no composite server passes none; one that throws (the engine could not decide) propagates.
     */
    canUseCompositeMember?: McpMemberUseCheck;
    /**
     * May the caller choose where Console's workload grants go (MCP admin)? Asked only for a server set to
     * `workload_grant`. Absent = such a server is refused (fails closed).
     */
    canUseWorkloadGrant?: () => Promise<boolean>;
  } = {},
): Promise<IMcpServer> {
  const sourceType = validateCreateInput(input);
  // Before the package is run to list its tools, before the sandbox provider is asked, before anything is stored.
  await assertLaunchCapabilities(launchRequirementsForCreate({ ...input, sourceType }), options.capabilities);
  // Before anything is registered, discovered or stored: an exposure that cannot be saved refuses the whole create.
  const exposure = normalizeExposure(input.exposure);
  await assertMayChooseWorkloadGrant(
    workloadGrantChangeOf(undefined, input.upstreamAuth ? { upstreamAuth: input.upstreamAuth as IMcpAuthConfig } : {}),
    options.canUseWorkloadGrant,
  );
  if (input.upstreamAuth?.type === CONSOLE_IDENTITY_AUTH_TYPE) await prepareConsoleIdentityKey(tenantDbName);
  if (input.upstreamAuth?.type === WORKLOAD_GRANT_AUTH_TYPE) await prepareWorkloadGrantKey(tenantDbName);
  // A server a person adds in a portal: its address (and so its authorization server) was never vetted.
  const workloadGuard = input.owner?.kind === 'person' ? { forceBlock: true } : undefined;
  if (input.guardrail?.guardrailKey) {
    await assertMcpGuardrailExists(tenantDbName, { tenantId, projectId }, input.guardrail.guardrailKey, 'guardrail.guardrailKey');
  }

  const key = await generateUniqueKey(tenantDbName, projectId, input.key?.trim() || input.name);
  const endpointSlug = await resolveEndpointSlug(tenantDbName, input.endpointSlug);

  let tools: IMcpTool[] = [];
  let discoveredInstructions: string | null | undefined;
  let normalizedSpec: string | undefined;
  let upstreamBaseUrl = input.upstreamBaseUrl;
  const openedAuth: IMcpAuthConfig = { ...(input.upstreamAuth as IMcpAuthConfig) };

  if (sourceType === 'openapi') {
    const parsed = parseOpenApiSpec(input.openApiSpec!, input.specFormat);
    tools = parsed.tools;
    normalizedSpec = parsed.normalizedSpec;
    upstreamBaseUrl = upstreamBaseUrl || parsed.baseUrl;
    if (!upstreamBaseUrl) {
      throw new Error('Upstream base URL is required. Provide it explicitly or include a servers array in the spec.');
    }
    if (openedAuth.type === WORKLOAD_GRANT_AUTH_TYPE) {
      openedAuth.workloadGrant = await pinWorkloadGrantSettings(upstreamBaseUrl, openedAuth.workloadGrant, workloadGuard);
    }
  } else if (sourceType === 'remote' && openedAuth.type === 'oauth2') {
    // Nobody has signed in yet: the tools are discovered once the connection is made (Connect, then refresh). The app
    // is checked (or a client registered for the server) before anything is stored.
    const oauthInput = readMcpOAuthConfigInput(openedAuth.oauth);
    openedAuth.oauth = await runWithTenantScope(tenantDbName, (db) => settleMcpOAuthSettings(
      db,
      { tenantId, tenantDbName, userId, ...(audit ? { audit } : {}) },
      { name: input.name, projectId, owner: input.owner, url: input.remoteConfig!.url },
      oauthInput,
    ));
  } else if (sourceType === 'remote') {
    if (openedAuth.type === WORKLOAD_GRANT_AUTH_TYPE) {
      openedAuth.workloadGrant = await pinWorkloadGrantSettings(input.remoteConfig!.url, openedAuth.workloadGrant, workloadGuard);
    }
    // Discovery runs as the person saving the server.
    const identityAuth = await consoleIdentityAuthFor({
      authType: openedAuth.type,
      tenantId,
      tenantDbName,
      projectId,
      audience: input.remoteConfig!.url,
      identity: { userId, source: 'console' },
      ...(openedAuth.workloadGrant ? { workloadGrant: openedAuth.workloadGrant } : {}),
      ...(workloadGuard ? { guard: workloadGuard } : {}),
    });
    ({ tools, instructions: discoveredInstructions } = await withConsoleIdentityScrubbed(identityAuth, () => remoteDiscover({
      url: input.remoteConfig!.url,
      transport: input.remoteConfig!.transport,
      auth: openedAuth,
      ...(identityAuth ? { extraHeaders: identityAuth.headers } : {}),
      // A server a person adds in a portal: its address was never vetted by the workspace.
      ...(input.owner?.kind === 'person' ? { forceBlock: true } : {}),
    })));
  } else if (sourceType === 'stdio' && input.stdioConfig!.executionMode === 'subprocess') {
    // Discover eagerly so the create screen fails fast on a broken package.
    ({ tools, instructions: discoveredInstructions } = await stdioDiscover(input.stdioConfig!, { tenantId }));
  }

  return runWithTenantScope(tenantDbName, async (db) => {

    const stdioConfig = input.stdioConfig ? sealStdioEnv(input.stdioConfig) : undefined;

    let internalMetadata: Record<string, unknown> | undefined;
    let compositeMetadata: Record<string, unknown> | undefined;
    let description = input.description?.trim();
    if (sourceType === 'internal') {
      const ctx = { tenantDbName, tenantId, projectId };
      const provider = requireInternalMcpProvider(input.internalConfig!.provider);
      if (provider.tokenOnly && exposure.accessMode === 'public') {
        throw new McpServerConfigError(tokenOnlyMessage(provider));
      }
      const instanceKey = input.internalConfig!.instanceKey;
      const config = input.internalConfig!.config ?? {};
      await provider.validateInstance(ctx, instanceKey, config);
      const built = await provider.buildTools(ctx, instanceKey, config);
      tools = built.tools;
      discoveredInstructions = built.instructions;
      description = description || built.suggestedDescription;
      internalMetadata = { provider: provider.id, instanceKey, config };
    }
    if (sourceType === 'composite') {
      const memberConfigs = input.compositeConfig!.members.map((m) => ({
        serverId: m.serverId,
        toolPrefix: m.toolPrefix,
        alwaysPrefix: m.alwaysPrefix,
      }));
      const ownerAgentId = input.owner?.kind === 'agent' ? input.owner.agentId : undefined;
      const built = await buildCompositeTools(
        db,
        { tenantId, projectId, ownerAgentId },
        memberConfigs,
        [],
        { mayUseMember: options.canUseCompositeMember ?? refuseEveryMember },
      );
      if (built.tokenOnlyMember && exposure.accessMode === 'public') {
        throw new McpServerConfigError(tokenOnlyMessage(built.tokenOnlyMember));
      }
      tools = built.tools;
      discoveredInstructions = built.instructions;
      compositeMetadata = metadataWithComposite(
        undefined,
        { members: built.members, hasInternalMember: built.hasInternalMember },
        built.memberSummaries,
      );
    }

    let metadata: Record<string, unknown> | undefined = internalMetadata ? { internal: internalMetadata } : compositeMetadata;
    // The hints of a server outside Cognipeer are not trusted until an admin trusts them.
    if (sourceType === 'remote' || sourceType === 'stdio') metadata = { ...(metadata ?? {}), trustServerHints: false };
    // The person creating the server approves the instructions they are shown; a text the scan rates high waits for
    // review (a server whose tools Console builds itself keeps its own text as it is).
    const instructionsTrust = reconcileInstructions({
      sourceType,
      metadata,
      nextText: discoveredInstructions,
      operatorChange: true,
    });
    if (discoveredInstructions !== undefined) metadata = instructionsTrust.metadata;
    if (input.instructions) metadata = metadataWithInstructions(metadata, 'instructions', input.instructions);
    // The person creating the server approves the definitions they are shown; a
    // definition the scan rates high still waits for review.
    if (isPinnedSource(sourceType)) {
      metadata = reconcileToolDefinitions({
        sourceType,
        metadata,
        previousTools: [],
        nextTools: tools,
        operatorChange: true,
      }).metadata;
    }

    // A server that comes from outside Console and was given no guardrail starts with the default result check, which only
    // observes (see `defaultResultCheck.ts`). A caller that wants none sends `guardrail: { mode: 'off' }`.
    const guardrail = startsWithDefaultResultCheck(sourceType, input.guardrail)
      ? await ensureDefaultResultCheck(tenantDbName, tenantId)
      : input.guardrail;

    const server = await db.createMcpServer({
      tenantId,
      projectId: projectId ?? undefined,
      key,
      name: input.name.trim(),
      description,
      sourceType,
      openApiSpec: normalizedSpec,
      remoteConfig: input.remoteConfig,
      stdioConfig,
      tools,
      toolsDiscoveredAt: sourceType === 'openapi' || openedAuth.type === 'oauth2' ? undefined : new Date(),
      upstreamBaseUrl,
      upstreamAuth: sealAuthConfig(openedAuth),
      exposure,
      // Omitted when not given, never `undefined` (BSON null on Mongo).
      ...(guardrail !== undefined ? { guardrail } : {}),
      // Omitted when not given (a record without a list is open), never `undefined` (BSON null on Mongo).
      ...(input.access ? { access: input.access } : {}),
      ...(input.owner
        ? {
          owner: input.owner.kind === 'person'
            ? { kind: 'person' as const, userId: input.owner.userId }
            : { kind: 'agent' as const, agentId: input.owner.agentId },
        }
        : {}),
      status: 'active',
      endpointSlug,
      totalRequests: 0,
      metadata,
      createdBy: userId,
    }).catch(async (error: unknown) => {
      if (openedAuth.type === 'oauth2') {
        await releaseMcpOAuthApp(db, { tenantId, tenantDbName, userId, ...(audit ? { audit } : {}) }, openedAuth.oauth?.appId);
      }
      throw error;
    });

    // Sandbox-backed stdio servers provision after the record exists (the
    // runner needs the server identity); discovery failures are surfaced on
    // the record instead of failing the create.
    let sandboxInstructions: InstructionsReconcileResult | undefined;
    if (sourceType === 'stdio' && input.stdioConfig!.executionMode === 'sandbox') {
      try {
        const { tools: discovered, instructions: discoveredText } = await discoverToolsForServer({ ...server, stdioConfig });
        forgetLastErrorWrite(server);
        // Stored only on the server as it was provisioned with (an edit meanwhile is not overwritten). What the
        // package tells about itself is approved by the create, like its tools, unless the scan rates it high.
        const stored = await storeLearnt(
          db,
          server,
          async (base) => {
            const learnt = reconcileInstructions({
              sourceType,
              metadata: base.metadata,
              nextText: discoveredText,
              operatorChange: true,
            });
            sandboxInstructions = learnt;
            return reconcileToolDefinitions({
              sourceType,
              metadata: learnt.metadata,
              previousTools: base.tools ?? [],
              nextTools: discovered,
              operatorChange: true,
            }).metadata;
          },
          (trusted, base) => db.updateMcpServer(String(server._id), {
            tools: discovered,
            toolsDiscoveredAt: new Date(),
            lastError: null,
            metadata: trusted,
          }, { updatedAt: base.updatedAt }),
        );
        if (stored) {
          server.tools = discovered;
          server.metadata = stored.merged;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!isMcpServerChangedError(error)) {
          await db.updateMcpServer(String(server._id), {
            lastError: lastErrorRecord(server, message),
          }, { updatedAt: server.updatedAt });
        }
        logger.warn('Sandbox MCP provisioning failed at create', { key, error: message });
      }
    }

    bumpMcpServerRevision(tenantDbName);
    logger.info('MCP server created', { key, tenantId, sourceType, toolCount: server.tools.length });
    const createdInstructions = sandboxInstructions ?? instructionsTrust;
    if (createdInstructions.newlyPending) {
      logger.warn('MCP server instructions wait for review', { tenantId, serverKey: key, reason: createdInstructions.pending?.reason });
    }

    await logMcpAuditDurable(tenantDbName, {
      tenantId,
      projectId,
      serverId: String(server._id ?? ''),
      serverKey: key,
      action: 'create',
      // What will run or be called is part of the row: package, mode, masked arguments and addresses, variable names.
      changes: {
        ...createAuditChanges({
          name: input.name.trim(),
          sourceType,
          exposure,
          input,
          upstreamBaseUrl,
          ...(input.endpointSlug ? { customEndpointSlug: endpointSlug } : {}),
        }),
        // Instructions the scan rates high wait for review even at a create: the row says so.
        ...instructionsAuditChanges(createdInstructions, { includeApproved: false }),
        // The binding the server was given when the caller named none (the default result check).
        ...(guardrail !== undefined && input.guardrail === undefined ? { guardrail: { to: { ...guardrail, default: true } } } : {}),
      },
      performedBy: audit?.performedBy ?? userId,
      ipAddress: audit?.ipAddress,
      userAgent: audit?.userAgent,
    });

    return server;
  });
}

/**
 * Removes the server's header secret (a document of its own, see `headerSecret.ts`): when the server is deleted, or
 * when the header-authentication setting is cleared. Best effort and idempotent: the server change it follows is
 * already saved, and with the setting gone (or the server) nothing admits the secret anyway; a failure is logged.
 */
async function revokeServerHeaderSecret(
  db: DatabaseProvider,
  tenantDbName: string,
  server: Pick<IMcpServer, 'tenantId' | 'projectId' | 'key'>,
  serverId: string,
  reason: HeaderSecretRevokeReason,
  performedBy: string,
  audit?: McpAuditContext,
): Promise<void> {
  try {
    await revokeHeaderSecret(
      db,
      { tenantDbName, tenantId: server.tenantId, serverId, serverKey: server.key, ...(server.projectId ? { projectId: server.projectId } : {}) },
      { reason, performedBy, ...(audit ? { audit } : {}) },
    );
  } catch (error) {
    logger.error('Failed to remove the MCP header secret', { serverId, reason, error });
  }
}

/**
 * What an update leaves behind must keep a token-only provider (a browser, a
 * sandbox) off public URLs: the server itself, a composite through its members,
 * and a server that becomes a token-only server while a public composite
 * includes it.
 */
async function assertTokenOnlyStaysTokenOnly(
  db: DatabaseProvider,
  existing: IMcpServer,
  sourceType: McpSourceType,
  updateData: Record<string, unknown>,
): Promise<void> {
  const after = {
    sourceType,
    metadata: (updateData.metadata as IMcpServer['metadata'] | undefined) ?? existing.metadata,
  };
  const exposure = (updateData.exposure as IMcpExposureConfig | undefined) ?? resolveExposure(existing);
  const reached = exposure.accessMode === 'public' ? await reachedTokenOnlyProvider(db, after) : null;
  if (reached) {
    throw new McpServerConfigError(tokenOnlyMessage(reached));
  }
  const becomes = tokenOnlyProviderOf(after);
  if (becomes && !isTokenOnlyServer(existing)) {
    const id = String(existing._id);
    const publicComposite = (await db.listMcpServers({ owned: 'include' })).find((server) => resolveSourceType(server) === 'composite'
      && resolveExposure(server).accessMode === 'public'
      && getCompositeConfig(server).members.some((member) => member.serverId === id));
    if (publicComposite) {
      throw new McpServerConfigError(
        `${tokenOnlyMessage(becomes)} This server is a member of the public composite server "${publicComposite.name}".`,
      );
    }
  }
}

export async function updateMcpServer(
  tenantDbName: string,
  serverId: string,
  userId: string,
  input: UpdateMcpServerInput,
  audit?: McpAuditContext,
  options: {
    /**
     * May the caller send the server's stored credentials to a new destination (MCP admin)? Asked only when the
     * update changes where the server connects while it keeps stored credentials (see `storedSecretsGuard.ts`).
     * Absent = such an update is refused (fails closed).
     */
    canMoveStoredSecrets?: () => Promise<boolean>;
    /**
     * What the caller may do beyond reaching another host (see `capabilityGate.ts`): sending a stdio launch config in
     * the default execution mode needs `stdioSubprocess`; changing how a sandbox-run stdio server launches, or sending
     * an internal config for a sandbox provider, needs `sandboxServing`. Asked before anything is discovered or
     * stored; an absent answer is a refusal (fails closed). An update that sends neither asks nothing.
     */
    capabilities?: McpCapabilities;
    /**
     * May the person saving a new member list of a composite server use each member (`mcp-server.use`, see
     * `serverAccess.ts`)? Asked for every member of the list before anything is stored. An absent answer refuses
     * every member (fails closed); an update that sends no `compositeConfig` asks nothing. One that throws (the
     * engine could not decide) propagates.
     */
    canUseCompositeMember?: McpMemberUseCheck;
    /**
     * May the caller decide what only an administrator of MCP may (MCP admin)? A second line behind the route's own
     * check, asked for a review decision that (a) approves a definition or an instructions text that waits because the
     * scan or a guardrail flagged it, as the stored server had it before this request, or (b) names an entry that this
     * very request put there or replaced (it also re-discovered the tools or checked them against a guardrail), so the
     * reviewer was shown another one. Absent = the caller has decided already (the routes check it before calling, and
     * an administrator may decide both); one that answers no refuses the update.
     */
    canApproveFlagged?: () => Promise<boolean>;
    /**
     * May the caller choose where Console's workload grants go (MCP admin)? Asked only when the update sets
     * `workload_grant`, changes its settings, or moves the address of a server that uses it. Absent = refused.
     */
    canUseWorkloadGrant?: () => Promise<boolean>;
  } = {},
): Promise<IMcpServer | null> {
  return runWithTenantScope(tenantDbName, async (db) => {

    const existing = await db.findMcpServerById(serverId);
    if (!existing) return null;

    // A decision on pending instructions that is not well formed is refused before anything is discovered or stored.
    const instructionsInputError = input.toolReview?.instructions !== undefined
      ? instructionsReviewInputError(input.toolReview.instructions)
      : null;
    if (instructionsInputError) throw new McpServerConfigError(instructionsInputError);

    await assertLaunchCapabilities(launchRequirementsForUpdate(existing, input), options.capabilities);

    // Before anything is registered, discovered or stored; what the input leaves out (header authentication) is
    // carried forward from the stored server.
    const nextExposure = input.exposure !== undefined ? normalizeExposure(input.exposure, existing) : undefined;

    const nextGuardrailKey = input.guardrail?.guardrailKey;
    if (nextGuardrailKey && nextGuardrailKey !== existing.guardrail?.guardrailKey) {
      await assertMcpGuardrailExists(tenantDbName, existing, nextGuardrailKey, 'guardrail.guardrailKey');
    }
    if (input.definitionGuardrail) {
      if (!isPinnedSource(resolveSourceType(existing))) {
        throw new McpServerConfigError(
          'definitionGuardrail applies to servers whose tools come from outside Cognipeer (remote, stdio, OpenAPI)',
        );
      }
      await assertMcpGuardrailExists(
        tenantDbName,
        existing,
        input.definitionGuardrail.guardrailKey,
        'definitionGuardrail.guardrailKey',
      );
    }

    const updateData: Record<string, unknown> = { updatedBy: userId };

    if (input.key !== undefined && input.key.trim()) {
      updateData.key = await generateUniqueKey(tenantDbName, existing.projectId, input.key, serverId);
    }
    if (input.name !== undefined) updateData.name = input.name.trim();
    if (input.description !== undefined) updateData.description = input.description.trim();
    if (input.status !== undefined) updateData.status = input.status;
    if (input.upstreamBaseUrl !== undefined) updateData.upstreamBaseUrl = input.upstreamBaseUrl;
    // The incoming auth as sent (masked values included), OAuth input normalized: what the stored-secrets check reads.
    let incomingAuth: IMcpAuthConfig | undefined;
    if (input.upstreamAuth !== undefined) {
      if (input.upstreamAuth.type === CONSOLE_IDENTITY_AUTH_TYPE) {
        assertConsoleIdentitySource(resolveSourceType(existing));
        await prepareConsoleIdentityKey(tenantDbName);
      }
      if (input.upstreamAuth.type === WORKLOAD_GRANT_AUTH_TYPE) {
        assertWorkloadGrantSource(resolveSourceType(existing));
        await prepareWorkloadGrantKey(tenantDbName);
      }
      normalizeWorkloadGrantAuth(input.upstreamAuth);
    }
    // The OAuth app is checked against the server as it will be (its address, project, scopes), or a client is
    // registered for it now. The connections are the app's: a token goes only to the app's hosts and, for a resource,
    // only to that resource, so a new address or another app never reaches a grant made for the old one.
    const oauthActor = { tenantId: existing.tenantId, tenantDbName, userId, ...(audit ? { audit } : {}) };
    const oauthTarget = {
      name: input.name?.trim() || existing.name,
      projectId: existing.projectId,
      owner: existing.owner,
      url: input.remoteConfig?.url ?? existing.remoteConfig?.url ?? '',
    };
    if (input.upstreamAuth !== undefined) {
      incomingAuth = input.upstreamAuth;
      if (incomingAuth.type === 'oauth2') {
        assertOAuthSource(resolveSourceType(existing));
        const oauthInput = readMcpOAuthConfigInput(incomingAuth.oauth);
        // The stored-secrets check reads the settings as sent: the app named, or none when one is registered now.
        incomingAuth = { ...incomingAuth, oauth: oauthInput.config };
        updateData.upstreamAuth = mergeAuthConfigUpdate(existing.upstreamAuth, {
          ...incomingAuth,
          oauth: await settleMcpOAuthSettings(db, oauthActor, oauthTarget, oauthInput),
        });
      } else {
        updateData.upstreamAuth = mergeAuthConfigUpdate(existing.upstreamAuth, incomingAuth);
      }
    } else if (existing.upstreamAuth?.type === 'oauth2' && existing.upstreamAuth.oauth
      && input.remoteConfig !== undefined && input.remoteConfig.url !== existing.remoteConfig?.url) {
      // A new address with the same OAuth settings: the app must still send its tokens there.
      await settleMcpOAuthSettings(db, oauthActor, oauthTarget, { config: existing.upstreamAuth.oauth, register: false });
    }
    let nextOpenedAuth = openAuthConfig((updateData.upstreamAuth as IMcpAuthConfig | undefined) ?? existing.upstreamAuth);
    const previousAppId = existing.upstreamAuth?.type === 'oauth2' ? existing.upstreamAuth.oauth?.appId : undefined;
    const nextAppId = nextOpenedAuth.type === 'oauth2' ? nextOpenedAuth.oauth?.appId : undefined;
    if (nextExposure) updateData.exposure = nextExposure;
    if (input.access !== undefined) updateData.access = input.access;
    if (input.endpointSlug !== undefined) {
      updateData.endpointSlug = await resolveEndpointSlug(tenantDbName, input.endpointSlug, serverId);
    }
    // A body that names no binding leaves the stored one untouched.
    if (input.guardrail !== undefined) updateData.guardrail = input.guardrail;
    if (input.remoteConfig !== undefined) updateData.remoteConfig = input.remoteConfig;
    if (input.stdioConfig !== undefined) {
      updateData.stdioConfig = mergeStdioConfigUpdate(existing.stdioConfig, input.stdioConfig);
      const merged = updateData.stdioConfig as IMcpStdioConfig;
      // A server saved before exact versions were required stays editable; choosing another package or runtime needs one.
      const packageChanged = merged.packageName !== existing.stdioConfig?.packageName
        || merged.runtime !== existing.stdioConfig?.runtime;
      const specError = packageChanged ? pinnedPackageSpecError(merged.packageName ?? '', merged.runtime) : undefined;
      if (specError) throw new McpServerConfigError(specError);
    }
    // Runtime-header passthrough policy lives in the metadata blob (no schema
    // migration needed in either DB tree).
    if (input.runtimeHeaders !== undefined) {
      updateData.metadata = {
        ...(existing.metadata ?? {}),
        runtimeHeaders: input.runtimeHeaders === null
          ? undefined
          : {
            allow: input.runtimeHeaders.allow === true,
            ...(input.runtimeHeaders.allowedNames?.length
              ? { allowedNames: input.runtimeHeaders.allowedNames.filter((n) => typeof n === 'string' && n.trim()) }
              : {}),
          },
      };
    }

    // Re-parse spec if updated (openapi source only)
    if (input.openApiSpec !== undefined) {
      const { tools, baseUrl: specBaseUrl, normalizedSpec } = parseOpenApiSpec(
        input.openApiSpec,
        input.specFormat,
      );
      updateData.openApiSpec = normalizedSpec;
      updateData.tools = tools;
      if (!input.upstreamBaseUrl && specBaseUrl) {
        updateData.upstreamBaseUrl = specBaseUrl;
      }
    }

    // Before anything is sent anywhere (discovery below runs with the new settings): stored credentials go to a new
    // destination only with MCP admin, else they are re-entered with it.
    const destinationView = {
      ...(incomingAuth ? { upstreamAuth: incomingAuth } : {}),
      ...(input.remoteConfig !== undefined ? { remoteConfig: input.remoteConfig } : {}),
      ...(input.stdioConfig !== undefined ? { stdioConfig: input.stdioConfig } : {}),
      ...(updateData.upstreamBaseUrl !== undefined ? { nextUpstreamBaseUrl: updateData.upstreamBaseUrl as string } : {}),
    };
    const workloadGrantChange = workloadGrantChangeOf(existing, destinationView);
    try {
      await assertStoredSecretsStayWithDestination(existing, destinationView, options.canMoveStoredSecrets);
      await assertMayChooseWorkloadGrant(workloadGrantChange, options.canUseWorkloadGrant);
    } catch (error) {
      // A client registered for this save goes with it.
      if (nextAppId && nextAppId !== previousAppId) await releaseMcpOAuthApp(db, oauthActor, nextAppId);
      throw error;
    }
    // Workload grants: the authorization server is chosen again for what changed (the address, the settings), before
    // discovery below sends the first grant.
    if (workloadGrantChange && nextOpenedAuth.type === WORKLOAD_GRANT_AUTH_TYPE) {
      const nextUrl = resolveSourceType(existing) === 'remote'
        ? (input.remoteConfig?.url ?? existing.remoteConfig?.url)
        : ((updateData.upstreamBaseUrl as string | undefined) ?? existing.upstreamBaseUrl);
      const workloadGrant = await pinWorkloadGrantSettings(
        nextUrl,
        nextOpenedAuth.workloadGrant,
        existing.owner?.kind === 'person' ? { forceBlock: true } : undefined,
      );
      nextOpenedAuth = { ...nextOpenedAuth, workloadGrant };
      updateData.upstreamAuth = {
        ...((updateData.upstreamAuth as IMcpAuthConfig | undefined) ?? existing.upstreamAuth ?? { type: WORKLOAD_GRANT_AUTH_TYPE }),
        workloadGrant,
      };
    }

    // Re-discover tools when the remote/stdio source configuration changed.
    // `undefined` = the source said nothing about instructions this time.
    let discoveredInstructions: string | null | undefined;
    const sourceType = resolveSourceType(existing);
    if (sourceType === 'remote' && input.remoteConfig !== undefined && nextOpenedAuth.type === 'oauth2') {
      // With the connection it has for the new settings (none yet: the tools stay until the next refresh after Connect).
      const target = { ...existing, ...(updateData as Partial<IMcpServer>), remoteConfig: input.remoteConfig } as IMcpServer;
      // The connection of the person saving (the shared one on a `tenant` server, else their own).
      const { owner, fallback } = mcpOAuthHubOwnerOf(target, userId);
      try {
        const discovered = await remoteDiscover({
          url: input.remoteConfig.url,
          transport: input.remoteConfig.transport,
          authProvider: mcpOAuthAuthProvider(target, owner, fallback ? { fallback } : {}),
        });
        updateData.tools = discovered.tools;
        discoveredInstructions = discovered.instructions;
        updateData.toolsDiscoveredAt = new Date();
      } catch (error) {
        if (!isMcpOAuthRequiredError(error)) throw error;
      }
    } else if (sourceType === 'remote' && input.remoteConfig !== undefined) {
      const auth = nextOpenedAuth;
      const remoteConfig = input.remoteConfig;
      // Discovery runs as the person saving the server.
      const identityAuth = await consoleIdentityAuthFor({
        authType: auth.type,
        tenantId: existing.tenantId,
        tenantDbName,
        projectId: existing.projectId,
        audience: remoteConfig.url,
        identity: { userId, source: 'console' },
        ...(auth.workloadGrant ? { workloadGrant: auth.workloadGrant } : {}),
        ...(existing.owner?.kind === 'person' ? { guard: { forceBlock: true } } : {}),
      });
      const discovered = await withConsoleIdentityScrubbed(identityAuth, () => remoteDiscover({
        url: remoteConfig.url,
        transport: remoteConfig.transport,
        auth,
        ...(identityAuth ? { extraHeaders: identityAuth.headers } : {}),
      }));
      updateData.tools = discovered.tools;
      discoveredInstructions = discovered.instructions;
      updateData.toolsDiscoveredAt = new Date();
    }
    if (sourceType === 'stdio' && input.stdioConfig !== undefined
      && (updateData.stdioConfig as IMcpStdioConfig).executionMode === 'subprocess') {
      const discovered = await stdioDiscover(updateData.stdioConfig as IMcpStdioConfig, { tenantId: existing.tenantId });
      updateData.tools = discovered.tools;
      discoveredInstructions = discovered.instructions;
      updateData.toolsDiscoveredAt = new Date();
    }
    if (sourceType === 'internal' && input.internalConfig !== undefined) {
      const existingInternal = (existing.metadata as Record<string, unknown> | undefined)?.internal as
        | { provider?: string; instanceKey?: string; config?: Record<string, unknown> }
        | undefined;
      const providerId = input.internalConfig.provider || existingInternal?.provider;
      const instanceKey = input.internalConfig.instanceKey || existingInternal?.instanceKey;
      if (!providerId || !instanceKey) {
        throw new Error('internalConfig.provider and internalConfig.instanceKey are required');
      }
      const config = { ...(existingInternal?.config ?? {}), ...(input.internalConfig.config ?? {}) };
      const provider = requireInternalMcpProvider(providerId);
      const ctx = { tenantDbName, tenantId: existing.tenantId, projectId: existing.projectId };
      await provider.validateInstance(ctx, instanceKey, config);
      const built = await provider.buildTools(ctx, instanceKey, config);
      updateData.tools = built.tools;
      discoveredInstructions = built.instructions ?? null;
      updateData.toolsDiscoveredAt = new Date();
      updateData.metadata = {
        ...((updateData.metadata as Record<string, unknown> | undefined) ?? existing.metadata),
        internal: { provider: provider.id, instanceKey, config },
      };
    }

    // Composite: an explicit compositeConfig patch replaces the member list
    // and rebuilds the tool snapshot (passing the current tools as the
    // "previous" set keeps stable exposed names across the rebuild — see
    // allocateExposedNames). Omitting compositeConfig leaves the member list
    // untouched (e.g. a PATCH that only renames the server or flips status).
    if (sourceType === 'composite' && input.compositeConfig !== undefined) {
      if (!input.compositeConfig.members.length) {
        throw new Error('compositeConfig.members must include at least one member server');
      }
      const memberConfigs = input.compositeConfig.members.map((m) => ({
        serverId: m.serverId,
        toolPrefix: m.toolPrefix,
        alwaysPrefix: m.alwaysPrefix,
      }));
      const built = await buildCompositeTools(
        db,
        {
          id: serverId,
          tenantId: existing.tenantId,
          projectId: existing.projectId,
          ownerAgentId: existing.owner?.kind === 'agent' ? existing.owner.agentId : undefined,
        },
        memberConfigs,
        existing.tools,
        { mayUseMember: options.canUseCompositeMember ?? refuseEveryMember },
      );
      updateData.tools = built.tools;
      discoveredInstructions = built.instructions;
      updateData.toolsDiscoveredAt = new Date();
      updateData.metadata = metadataWithComposite(
        (updateData.metadata as Record<string, unknown> | undefined) ?? existing.metadata,
        { members: built.members, hasInternalMember: built.hasInternalMember },
        built.memberSummaries,
      );
    }

    // What the source said about its tools at rediscovery, and the operator's own text. A source the operator just
    // changed is approved by that edit; a text the scan rates high waits for review (a server whose tools Console
    // builds itself keeps its own text as it is).
    let instructionsTrust: InstructionsReconcileResult | undefined;
    if (discoveredInstructions !== undefined) {
      instructionsTrust = reconcileInstructions({
        sourceType,
        metadata: (updateData.metadata as Record<string, unknown> | undefined) ?? existing.metadata,
        nextText: discoveredInstructions,
        operatorChange: true,
      });
      updateData.metadata = instructionsTrust.metadata;
    }
    if (input.instructions !== undefined) {
      updateData.metadata = metadataWithInstructions(
        (updateData.metadata as Record<string, unknown> | undefined) ?? existing.metadata,
        'instructions',
        input.instructions,
      );
    }

    // Trust in the server's own hints (remote and stdio only). A new upstream (another address, another package,
    // runtime or arguments: the same package started with other arguments can behave differently) starts untrusted
    // again, unless the same request sets the value (an admin's call). Env values, the execution mode and the remote
    // transport keep it: they change how the same server is reached, not which server answers. `false` is always
    // written explicitly, never left undefined (Mongo stores undefined as null).
    if (input.trustServerHints !== undefined && sourceType !== 'remote' && sourceType !== 'stdio') {
      throw new McpServerConfigError('trustServerHints applies to remote and stdio servers');
    }
    {
      const nextStdio = updateData.stdioConfig as IMcpStdioConfig | undefined;
      const newUpstream = sourceType === 'remote'
        ? input.remoteConfig !== undefined && input.remoteConfig.url !== existing.remoteConfig?.url
        : sourceType === 'stdio' && nextStdio !== undefined
          && (nextStdio.packageName !== existing.stdioConfig?.packageName
            || nextStdio.runtime !== existing.stdioConfig?.runtime
            || JSON.stringify(nextStdio.args ?? []) !== JSON.stringify(existing.stdioConfig?.args ?? []));
      const nextTrust = input.trustServerHints ?? (newUpstream ? false : undefined);
      if (nextTrust !== undefined) {
        updateData.metadata = {
          ...((updateData.metadata as Record<string, unknown> | undefined) ?? existing.metadata ?? {}),
          trustServerHints: nextTrust,
        };
      }
    }

    await assertTokenOnlyStaysTokenOnly(db, existing, sourceType, updateData);

    // Tool enable/disable list (metadata-backed). Runs after tool rediscovery so
    // the incoming names are validated against the tool list being persisted.
    if (input.disabledTools !== undefined) {
      const knownNames = new Set(
        ((updateData.tools as IMcpTool[] | undefined) ?? existing.tools ?? []).map((t) => t.name),
      );
      const disabled = [...new Set(
        input.disabledTools.filter((n) => typeof n === 'string' && knownNames.has(n)),
      )];
      updateData.metadata = metadataWithDisabledTools(
        (updateData.metadata as Record<string, unknown> | undefined) ?? existing.metadata,
        disabled,
      );
    } else if (updateData.tools !== undefined) {
      // Tool list changed without an explicit selection — prune disabled names
      // that no longer exist so stale entries don't linger.
      const knownNames = new Set((updateData.tools as IMcpTool[]).map((t) => t.name));
      const before = getDisabledToolNames(existing);
      const pruned = before.filter((n) => knownNames.has(n));
      if (pruned.length !== before.length) {
        updateData.metadata = metadataWithDisabledTools(
          (updateData.metadata as Record<string, unknown> | undefined) ?? existing.metadata,
          pruned,
        );
      }
    }

    // Per-tool annotation overrides (metadata-backed, partial patch: a null or
    // empty entry clears that tool's override).
    if (input.toolAnnotations !== undefined) {
      const knownNames = new Set(
        ((updateData.tools as IMcpTool[] | undefined) ?? existing.tools ?? []).map((t) => t.name),
      );
      const overrides = { ...getToolAnnotationOverrides(existing) };
      for (const [name, value] of Object.entries(input.toolAnnotations)) {
        if (!knownNames.has(name)) continue;
        const sanitized = value === null ? null : sanitizeAnnotationOverride(value);
        if (sanitized) overrides[name] = sanitized;
        else delete overrides[name];
      }
      updateData.metadata = metadataWithToolAnnotations(
        (updateData.metadata as Record<string, unknown> | undefined) ?? existing.metadata,
        overrides,
      );
    }

    // Per-tool description overrides (metadata-backed, partial patch: null or an
    // empty string restores the discovered description).
    if (input.toolDescriptions !== undefined) {
      const knownNames = new Set(
        ((updateData.tools as IMcpTool[] | undefined) ?? existing.tools ?? []).map((t) => t.name),
      );
      const overrides = { ...getToolDescriptionOverrides(existing) };
      for (const [name, value] of Object.entries(input.toolDescriptions)) {
        if (!knownNames.has(name)) continue;
        const text = typeof value === 'string' ? value.trim() : '';
        if (text) overrides[name] = text;
        else delete overrides[name];
      }
      updateData.metadata = metadataWithToolDescriptions(
        (updateData.metadata as Record<string, unknown> | undefined) ?? existing.metadata,
        overrides,
      );
    }

    // Per-tool name overrides (metadata-backed, partial patch: null or an
    // empty string restores the discovered name). Exposed names must stay
    // unique across the server's effective tool list — callers use them for
    // both tools/list and tools/call, so a collision would strand one tool.
    if (input.toolNames !== undefined) {
      const knownTools = ((updateData.tools as IMcpTool[] | undefined) ?? existing.tools ?? []);
      const knownNames = new Set(knownTools.map((t) => t.name));
      const overrides = { ...getToolNameOverrides(existing) };
      for (const [name, value] of Object.entries(input.toolNames)) {
        if (!knownNames.has(name)) continue;
        const custom = value === null ? null : sanitizeToolNameOverride(value);
        if (custom && custom !== name) overrides[name] = custom;
        else delete overrides[name];
      }

      const claimedBy = new Map<string, string>();
      for (const tool of knownTools) {
        const exposed = overrides[tool.name] ?? tool.name;
        const owner = claimedBy.get(exposed);
        if (owner && owner !== tool.name) {
          throw new Error(`Tool name "${exposed}" collides with another tool on this server`);
        }
        claimedBy.set(exposed, tool.name);
      }

      updateData.metadata = metadataWithToolNames(
        (updateData.metadata as Record<string, unknown> | undefined) ?? existing.metadata,
        overrides,
      );
    }

    // ── Security settings (metadata-backed) ──────────────────────────────────
    const currentMetadata = (): Record<string, unknown> =>
      ({ ...((updateData.metadata as Record<string, unknown> | undefined) ?? existing.metadata ?? {}) });
    const currentTools = (updateData.tools as IMcpTool[] | undefined) ?? existing.tools ?? [];
    // The guardrail that checks tool definitions. Saving it checks every tool
    // again; the same key keeps its earlier results, so a block an operator has
    // already approved through is not raised again.
    if (input.definitionGuardrail !== undefined) {
      const next = currentMetadata();
      if (!input.definitionGuardrail) {
        delete next.definitionGuardrail;
      } else if (getDefinitionGuardrail(next)?.guardrailKey !== input.definitionGuardrail.guardrailKey) {
        next.definitionGuardrail = { guardrailKey: input.definitionGuardrail.guardrailKey };
      }
      updateData.metadata = next;
    }
    let toolTrust: ToolDefinitionReconcileResult | undefined;
    if (updateData.tools !== undefined || input.definitionGuardrail !== undefined) {
      const check = await checkToolDefinitionsWithGuardrail({
        tenantDbName,
        tenantId: existing.tenantId,
        projectId: existing.projectId,
        serverKey: existing.key,
        sourceType,
        metadata: currentMetadata(),
        tools: currentTools,
        all: input.definitionGuardrail !== undefined,
      });
      // A source the operator just changed is approved by that edit; a definition
      // the scan or the definition guardrail rates high still waits for review.
      toolTrust = reconcileToolDefinitions({
        sourceType,
        metadata: check.metadata,
        previousTools: existing.tools ?? [],
        nextTools: currentTools,
        operatorChange: updateData.tools !== undefined,
        guardrailFindings: check.findings,
        heldByGuardrail: check.newlyBlocked,
      });
      updateData.metadata = toolTrust.metadata;
    }
    // The text the source sent as `instructions` and that waits for review is checked with the same guardrail.
    let instructionsCheck: InstructionsGuardrailCheckResult | undefined;
    if (discoveredInstructions !== undefined || input.definitionGuardrail !== undefined) {
      instructionsCheck = await checkInstructionsWithGuardrail({
        tenantDbName,
        tenantId: existing.tenantId,
        projectId: existing.projectId,
        serverKey: existing.key,
        sourceType,
        metadata: currentMetadata(),
        all: input.definitionGuardrail !== undefined,
      });
      updateData.metadata = instructionsCheck.metadata;
    }
    if (input.toolChangePolicy !== undefined) {
      updateData.metadata = { ...currentMetadata(), toolChangePolicy: input.toolChangePolicy };
    }
    let reviewDecision: {
      approved: string[];
      rejected: string[];
      instructions?: { outcome: 'approved' | 'rejected'; settled: { hash: string; chars: number } };
    } | undefined;
    if (input.toolReview !== undefined) {
      const { instructions: instructionsDecision, ...toolDecision } = input.toolReview;
      reviewDecision = { approved: [], rejected: [] };
      // A decision is for what the reviewer was shown: the stored server as this request found it, before it discovered
      // or checked anything. What waits now and did not wait like that then (this request put it there) was shown to
      // nobody: only an administrator may decide it (the route's own rule), so a caller who is not one is refused here,
      // whatever route the request came by. Without an answer the route has decided already.
      if (options.canApproveFlagged) {
        let mayDecide: boolean | undefined;
        const mayDecideUnshown = async (): Promise<boolean> => (mayDecide ??= await options.canApproveFlagged!());
        const notShown = toolsNotShownToReviewer(existing.metadata, currentMetadata(), toolDecision);
        if (notShown.length && !(await mayDecideUnshown())) {
          const names = notShown.slice(0, 5).map((name) => `"${name.slice(0, 80)}"`).join(', ');
          throw new McpServerConfigError(`The definition of ${names} changed since it was shown. Review it again.`);
        }
        if (instructionsNotShownToReviewer(existing.metadata, currentMetadata(), instructionsDecision) && !(await mayDecideUnshown())) {
          throw new McpServerConfigError('The instructions changed since they were shown. Review them again.');
        }
        if ((approvesFlaggedDefinition(existing.metadata, toolDecision) || approvesFlaggedInstructions(existing.metadata, instructionsDecision))
          && !(await mayDecideUnshown())) {
          throw new McpServerConfigError(
            'Approving a definition or an instructions text that the scan or a guardrail flagged needs admin access to MCP.',
          );
        }
      }
      if (toolDecision.approve !== undefined || toolDecision.reject !== undefined) {
        const decided = applyToolReviewDecision(currentMetadata(), currentTools, toolDecision);
        if (decided.stale.length) {
          const names = decided.stale.slice(0, 5).map((name) => `"${name.slice(0, 80)}"`).join(', ');
          throw new McpServerConfigError(`The definition of ${names} changed since it was shown. Review it again.`);
        }
        updateData.metadata = decided.metadata;
        reviewDecision = { approved: decided.approved, rejected: decided.rejected };
      }
      // The instructions an upstream sent are decided the same way: for the text the reviewer saw, or not at all.
      if (instructionsDecision !== undefined) {
        const decided = applyInstructionsReviewDecision(currentMetadata(), instructionsDecision);
        if (decided.stale) {
          throw new McpServerConfigError('The instructions changed since they were shown. Review them again.');
        }
        if (decided.outcome !== 'none' && decided.settled) {
          updateData.metadata = decided.metadata;
          reviewDecision = { ...reviewDecision, instructions: { outcome: decided.outcome, settled: decided.settled } };
        }
      }
    }
    if (input.piiProtection !== undefined) {
      const next = currentMetadata();
      if (input.piiProtection) next.piiProtection = { policyKey: input.piiProtection.policyKey };
      else delete next.piiProtection;
      updateData.metadata = next;
    }
    if (input.piiPassthroughTools !== undefined) {
      const known = new Set(currentTools.map((tool) => tool.name));
      const names = [...new Set(input.piiPassthroughTools.filter((name) => known.has(name)))];
      const next = currentMetadata();
      if (names.length) next.piiPassthroughTools = names;
      else delete next.piiPassthroughTools;
      updateData.metadata = next;
    }
    // Rate limits (metadata-backed, full replacement; null removes them). A composite has none of its own: a call
    // through it is held to its member's limits.
    if (input.rateLimits !== undefined) {
      if (input.rateLimits !== null && sourceType === 'composite') {
        throw new McpServerConfigError('A composite server has no rate limits of its own: set them on its member servers.');
      }
      if (input.rateLimits) {
        const unknown = unknownRateLimitTools(input.rateLimits, currentTools.map((tool) => tool.name));
        if (unknown.length) {
          throw new McpServerConfigError(
            `This server has no tool named ${unknown.slice(0, 5).map((name) => `"${name.slice(0, 80)}"`).join(', ')}: rate limits can only be set on its own tools.`,
          );
        }
      }
      updateData.metadata = metadataWithRateLimits(currentMetadata(), input.rateLimits);
    } else if (updateData.tools !== undefined) {
      // The tool list changed: limits of tools that no longer exist go.
      const stored = getMcpRateLimits({ metadata: currentMetadata() });
      if (stored?.tools) {
        const known = new Set(currentTools.map((tool) => tool.name));
        const kept = Object.fromEntries(Object.entries(stored.tools).filter(([name]) => known.has(name)));
        if (Object.keys(kept).length !== Object.keys(stored.tools).length) {
          updateData.metadata = metadataWithRateLimits(currentMetadata(), { ...(stored.server ? { server: stored.server } : {}), tools: kept });
        }
      }
    }

    // Everything above was worked out from `existing`, some of it with the upstream (discovery, the definition
    // guardrail): it is saved only if the server was not saved meanwhile (a registration, a refresh, another edit),
    // which would otherwise be overwritten with what was read before it. Checked once first (no work for a save that
    // lost already), and again atomically by the save itself.
    const fence = { updatedAt: existing.updatedAt };
    // An app registered for this save that the save did not keep (it lost, or the server is gone) goes again.
    const dropRegistered = () => (nextAppId && nextAppId !== previousAppId ? releaseMcpOAuthApp(db, oauthActor, nextAppId) : Promise.resolve());
    const unchanged = await db.findMcpServerById(serverId);
    if (!unchanged || !sameInstant(unchanged.updatedAt, existing.updatedAt)) {
      await dropRegistered();
      if (!unchanged) return null;
      throw new McpServerChangedError();
    }
    const updated = await db.updateMcpServer(serverId, updateData as Partial<IMcpServer>, fence);
    if (!updated) {
      await dropRegistered();
      if (await db.findMcpServerById(serverId)) throw new McpServerChangedError();
      return null;
    }
    // Saved: an automatic app this server no longer uses goes, with its connections, once nothing else names it.
    if (previousAppId && previousAppId !== nextAppId) await releaseMcpOAuthApp(db, oauthActor, previousAppId);

    // The guardrail bridge caches "which guardrail is this server bound to" for a
    // minute, keyed by server KEY — so a rebinding (or a rename that moves the
    // binding to a new key) would otherwise keep evaluating against the previous
    // guardrail for up to that long. Both old and new keys are dropped because a
    // rename leaves an entry nothing will ever look up again.
    if (updated && (input.guardrail !== undefined || updateData.key !== undefined)) {
      invalidateMcpGuardrailBinding(tenantDbName, existing.key);
      if (updated.key !== existing.key) invalidateMcpGuardrailBinding(tenantDbName, updated.key);
    }

    if (updated) {
      const changes = {
        ...diffForAudit(existing, updateData as Partial<IMcpServer>),
        ...toolDefinitionAuditChanges(toolTrust, instructionsTrust),
        ...instructionsGuardrailAuditChanges(instructionsCheck),
      };
      const isSecretsChange = 'upstreamAuth' in changes || 'stdioConfig' in changes;
      // What the hub catalogs of this node serve is derived from the server: they read it fresh from here on.
      bumpMcpServerRevision(tenantDbName);
      await logMcpAuditDurable(tenantDbName, {
        tenantId: existing.tenantId,
        projectId: existing.projectId,
        serverId,
        serverKey: existing.key,
        action: input.status !== undefined && Object.keys(changes).length === 1 && changes.status
          ? 'status_change'
          : changes.exposure && Object.keys(changes).length === 1
            ? 'exposure_change'
            : isSecretsChange && Object.keys(changes).length === 1
              ? 'secrets_change'
              : 'update',
        changes,
        performedBy: audit?.performedBy ?? userId,
        ipAddress: audit?.ipAddress,
        userAgent: audit?.userAgent,
      });

      // Clearing the header-authentication setting takes its secret with it. Switching it OFF keeps the secret (it is
      // not admitted while the setting is off, and switching it on again restores it).
      if (nextExposure && !nextExposure.headerAuth) {
        await revokeServerHeaderSecret(db, tenantDbName, existing, serverId, 'header_auth_cleared', audit?.performedBy ?? userId, audit);
      }

      if (reviewDecision && (reviewDecision.approved.length || reviewDecision.rejected.length || reviewDecision.instructions)) {
        await logMcpAuditDurable(tenantDbName, {
          tenantId: existing.tenantId,
          projectId: existing.projectId,
          serverId,
          serverKey: existing.key,
          action: 'tools_review',
          changes: {
            ...(reviewDecision.approved.length ? { toolsApproved: { to: reviewDecision.approved } } : {}),
            ...(reviewDecision.rejected.length ? { toolsRejected: { to: reviewDecision.rejected } } : {}),
            ...(reviewDecision.instructions?.outcome === 'approved'
              ? { instructionsApproved: instructionsDecisionAuditChange(reviewDecision.instructions.settled) }
              : {}),
            ...(reviewDecision.instructions?.outcome === 'rejected'
              ? { instructionsRejected: instructionsDecisionAuditChange(reviewDecision.instructions.settled) }
              : {}),
          },
          performedBy: audit?.performedBy ?? userId,
          ipAddress: audit?.ipAddress,
          userAgent: audit?.userAgent,
        });
      }
      if (toolTrust?.newlyPending.length) {
        logger.warn('MCP tool definitions wait for review', {
          tenantId: existing.tenantId,
          serverKey: existing.key,
          tools: toolTrust.newlyPending,
        });
      }
      if (instructionsTrust?.newlyPending) {
        logger.warn('MCP server instructions wait for review', {
          tenantId: existing.tenantId,
          serverKey: existing.key,
          reason: instructionsTrust.pending?.reason,
        });
      }

      // Composites can't nest (assertMemberUsable rejects it), so this never
      // recurses — it only ever touches composites that include `existing`.
      if (sourceType !== 'composite') {
        await reconcileCompositesForMember(tenantDbName, serverId);
        // A composite that includes this server was rebuilt: its catalog entries moved too.
        bumpMcpServerRevision(tenantDbName);
      }
    }

    return updated;
  });
}

/** Re-run tool discovery for remote/stdio servers. */
export async function refreshMcpServerTools(
  tenantDbName: string,
  serverId: string,
  userId: string,
  audit?: McpAuditContext,
  /**
   * `afterOAuthConnect`: an administrator just connected an OAuth server whose tools were never discovered (they
   * cannot be before a sign-in). That first list is the operator's, as a create's discovery is: approved, except
   * what the scan or the definition guardrail rates high. Later refreshes follow the server's change policy.
   */
  options: { afterOAuthConnect?: boolean } = {},
): Promise<IMcpServer | null> {
  return runWithTenantScope(tenantDbName, async (db) => {
    const server = await db.findMcpServerById(serverId);
    if (!server) return null;

    try {
      let updated: IMcpServer | null;
      let definitionTrust: ToolDefinitionReconcileResult | undefined;
      let instructionsTrust: InstructionsReconcileResult | undefined;
      let instructionsCheck: InstructionsGuardrailCheckResult | undefined;
      if (resolveSourceType(server) === 'composite') {
        // Composite tools aren't "rediscovered" from an upstream — they're
        // rebuilt from the current state of each member (which also refreshes
        // the cached member display summary, unlike the incremental reconcile
        // triggered by a member's own update).
        updated = await reconcileOneComposite(db, server);
      } else {
        const { tools, instructions } = await discoverToolsForServer(server, { userId, source: 'console' });
        forgetLastErrorWrite(server);
        // The list is merged into the server as stored (`base`): its disabled names, instructions and definition trust.
        const mergeInto = async (base: IMcpServer) => {
          const refreshUpdate: Partial<IMcpServer> = {
            tools,
            toolsDiscoveredAt: new Date(),
            lastError: null,
            updatedBy: userId,
          };
          // Prune disabled names that vanished from the rediscovered tool list.
          const disabledBefore = getDisabledToolNames(base);
          const disabledKept = disabledBefore.filter((n) => tools.some((t) => t.name === n));
          if (disabledKept.length !== disabledBefore.length) {
            refreshUpdate.metadata = metadataWithDisabledTools(base.metadata, disabledKept);
          }
          // What the upstream says about itself follows the server's change policy like its tools: a text that
          // differs from the approved one waits for review (and is not served) under `approve`.
          const operatorChange = options.afterOAuthConnect === true && !base.toolsDiscoveredAt && !(base.tools ?? []).length;
          const instructionsResult = reconcileInstructions({
            sourceType: resolveSourceType(base),
            metadata: (refreshUpdate.metadata ?? base.metadata) as Record<string, unknown> | undefined,
            nextText: instructions,
            operatorChange,
          });
          refreshUpdate.metadata = instructionsResult.metadata;
          // New and changed definitions go to the definition guardrail, if one is selected.
          const check = await checkToolDefinitionsWithGuardrail({
            tenantDbName,
            tenantId: base.tenantId,
            projectId: base.projectId,
            serverKey: base.key,
            sourceType: resolveSourceType(base),
            metadata: (refreshUpdate.metadata ?? base.metadata) as Record<string, unknown> | undefined,
            tools,
          });
          // What the upstream changed follows the server's change policy.
          const trust = reconcileToolDefinitions({
            sourceType: resolveSourceType(base),
            metadata: check.metadata,
            previousTools: base.tools ?? [],
            nextTools: tools,
            operatorChange,
            guardrailFindings: check.findings,
            heldByGuardrail: check.newlyBlocked,
          });
          refreshUpdate.metadata = trust.metadata;
          // The text that waits for review goes to the same guardrail (a result kept for the same text is reused).
          const instructionsCheck = await checkInstructionsWithGuardrail({
            tenantDbName,
            tenantId: base.tenantId,
            projectId: base.projectId,
            serverKey: base.key,
            sourceType: resolveSourceType(base),
            metadata: refreshUpdate.metadata as Record<string, unknown> | undefined,
          });
          refreshUpdate.metadata = instructionsCheck.metadata;
          return { refreshUpdate, trust, instructionsResult, instructionsCheck };
        };
        const stored = await storeLearnt(db, server, mergeInto, (merged, base) =>
          db.updateMcpServer(serverId, merged.refreshUpdate, { updatedAt: base.updatedAt }));
        if (!stored) return null;
        updated = stored.updated;
        definitionTrust = stored.merged.trust;
        instructionsTrust = stored.merged.instructionsResult;
        instructionsCheck = stored.merged.instructionsCheck;
        if (definitionTrust.newlyPending.length) {
          logger.warn('MCP tool definitions changed upstream and wait for review', {
            tenantId: server.tenantId,
            serverKey: server.key,
            tools: definitionTrust.newlyPending,
          });
        }
        if (instructionsTrust.newlyPending) {
          logger.warn('MCP server instructions changed upstream and wait for review', {
            tenantId: server.tenantId,
            serverKey: server.key,
            reason: instructionsTrust.pending?.reason,
          });
        }
        // Composites that include this server list what it offers now (a tool waiting for review is not offered).
        try {
          await reconcileCompositesForMember(tenantDbName, serverId);
        } catch (error) {
          logger.warn('Composite MCP servers were not updated after a tool refresh', { serverId, error });
        }
      }
      bumpMcpServerRevision(tenantDbName);
      await logMcpAuditDurable(tenantDbName, {
        tenantId: server.tenantId,
        projectId: server.projectId,
        serverId,
        serverKey: server.key,
        action: 'tools_refresh',
        changes: {
          toolCount: { from: server.tools?.length ?? 0, to: updated?.tools?.length ?? 0 },
          ...toolDefinitionAuditChanges(definitionTrust, instructionsTrust),
          ...instructionsGuardrailAuditChanges(instructionsCheck),
        },
        performedBy: audit?.performedBy ?? userId,
        ipAddress: audit?.ipAddress,
        userAgent: audit?.userAgent,
      });
      return updated;
    } catch (error) {
      // The failure is about the server as it was read: not recorded on one saved since (other settings, or the
      // change that made this refresh moot).
      if (!isMcpServerChangedError(error)) {
        const message = error instanceof Error ? error.message : String(error);
        await db.updateMcpServer(serverId, { lastError: lastErrorRecord(server, message) }, { updatedAt: server.updatedAt });
      }
      throw error;
    }
  });
}

/** A stdio configuration without its runtime state (the sandbox instance a listing may start and record). */
function stdioSettings(config: IMcpStdioConfig | undefined): unknown {
  if (!config) return null;
  const { sandbox, ...rest } = config;
  const { instanceId: _runtime, ...sandboxSettings } = sandbox ?? ({} as NonNullable<IMcpStdioConfig['sandbox']>);
  return Object.keys(sandboxSettings).length ? { ...rest, sandbox: sandboxSettings } : rest;
}

/**
 * What a tool listing was asked under: the source, its address, its configuration and its credentials. Absent and
 * null are the same (Mongo stores an undefined field as null).
 */
function discoveryBasis(server: IMcpServer): string {
  const internal = (server.metadata as Record<string, unknown> | undefined)?.internal ?? null;
  return JSON.stringify([
    resolveSourceType(server),
    server.remoteConfig ?? null,
    stdioSettings(server.stdioConfig),
    server.openApiSpec ?? null,
    server.upstreamBaseUrl ?? null,
    server.upstreamAuth ?? null,
    internal,
  ], (_key, value: unknown) => (value === null ? undefined : value));
}

/** Tries of a fenced store when only something else of the server was saved meanwhile. */
const STORE_TRIES = 3;

/**
 * Stores what was learnt from the upstream about `read` (a tool list), fenced: `write` must write only while the
 * server is still the one it was merged into. When the server was saved meanwhile it is read again: under the same
 * settings, the result is merged into what is stored now and stored again; under other settings (another address,
 * source or credentials) it is dropped, never stored ({@link McpServerChangedError}). Null when the server is gone.
 */
async function storeLearnt<M>(
  db: DatabaseProvider,
  read: IMcpServer,
  merge: (base: IMcpServer) => Promise<M>,
  write: (merged: M, base: IMcpServer) => Promise<IMcpServer | null>,
): Promise<{ updated: IMcpServer; merged: M } | null> {
  const serverId = String(read._id);
  const basis = discoveryBasis(read);
  let base = read;
  for (let attempt = 0; attempt < STORE_TRIES; attempt += 1) {
    const merged = await merge(base);
    const updated = await write(merged, base);
    if (updated) return { updated, merged };
    const current = await db.findMcpServerById(serverId);
    if (!current) return null;
    if (discoveryBasis(current) !== basis) {
      throw new McpServerChangedError('The MCP server\'s settings changed while its tools were listed, and the list was not saved. Refresh its tools again.');
    }
    base = current;
  }
  throw new McpServerChangedError();
}

export async function deleteMcpServer(
  tenantDbName: string,
  serverId: string,
  audit?: McpAuditContext,
): Promise<boolean> {
  return runWithTenantScope(tenantDbName, async (db) => {
    const existing = await db.findMcpServerById(serverId);
    const deleted = await db.deleteMcpServer(serverId);
    // The hub catalogs of this node stop offering it from here on.
    if (deleted) bumpMcpServerRevision(tenantDbName);

    if (deleted && existing) {
      // Drop the node-pinning cache entry, keyed by tenantId+key: without this,
      // a server recreated under the same name would silently inherit the
      // deleted server's cluster placement (including a stale "strictly
      // assigned to an offline node" error).
      void deleteInstanceAssignment('mcp', mcpEntityId(existing.tenantId, existing.key))
        .catch((error) => logger.warn('Failed to clear MCP instance assignment', { serverId, error }));

      // Same reasoning one level down: the guardrail binding cache is keyed by
      // server key, so a recreated server would inherit the deleted one's
      // guardrail until the entry expired.
      invalidateMcpGuardrailBinding(tenantDbName, existing.key);

      // The connections are its OAuth app's: an app registered for this server goes with them once nothing else
      // names it (revoked where the authorization server offers it); a workspace app and its connections stay.
      if (existing.upstreamAuth?.type === 'oauth2') {
        await releaseMcpOAuthApp(db, {
          tenantId: existing.tenantId,
          tenantDbName,
          userId: audit?.performedBy ?? existing.updatedBy ?? existing.createdBy,
          ...(audit ? { audit } : {}),
        }, existing.upstreamAuth.oauth?.appId);
      }

      // Release a sandbox-backed runtime if one exists (best-effort).
      if (existing.stdioConfig?.executionMode === 'sandbox' && mcpSandboxRunner.current) {
        void mcpSandboxRunner.current
          .release(
            {
              tenantDbName,
              tenantId: existing.tenantId,
              projectId: existing.projectId,
              serverId,
              serverKey: existing.key,
            },
            existing.stdioConfig.sandbox?.instanceId,
          )
          .catch((error) => logger.warn('Failed to release MCP sandbox', { serverId, error }));
      }
      // The header secret is a document of its own: it goes with the server.
      await revokeServerHeaderSecret(db, tenantDbName, existing, serverId, 'server_deleted', audit?.performedBy ?? existing.updatedBy ?? existing.createdBy, audit);

      await logMcpAuditDurable(tenantDbName, {
        tenantId: existing.tenantId,
        projectId: existing.projectId,
        serverId,
        serverKey: existing.key,
        action: 'delete',
        performedBy: audit?.performedBy ?? existing.updatedBy ?? existing.createdBy,
        ipAddress: audit?.ipAddress,
        userAgent: audit?.userAgent,
      });

      if (resolveSourceType(existing) !== 'composite') {
        await reconcileCompositesForMember(tenantDbName, serverId, { removed: true });
        bumpMcpServerRevision(tenantDbName);
      }
    }
    return deleted;
  });
}

export async function getMcpServer(
  tenantDbName: string,
  serverId: string,
): Promise<IMcpServer | null> {
  return runWithTenantScope(tenantDbName, async (db) => {
    return db.findMcpServerById(serverId);
  });
}

export async function getMcpServerByKey(
  tenantDbName: string,
  key: string,
  projectId?: string | null,
): Promise<IMcpServer | null> {
  return runWithTenantScope(tenantDbName, async (db) => {
    return db.findMcpServerByKey(key, projectId);
  });
}

/** The project's shared servers; an agent's own ones only when `owned` / `ownerAgentId` ask for them. */
export async function listMcpServers(
  tenantDbName: string,
  filters?: { projectId?: string; status?: 'active' | 'disabled'; search?: string } & OwnedResourceListFilter,
): Promise<IMcpServer[]> {
  return runWithTenantScope(tenantDbName, async (db) => {
    return db.listMcpServers(filters);
  });
}
