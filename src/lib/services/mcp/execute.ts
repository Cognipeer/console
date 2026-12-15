import { enforceServiceQuota } from '@/lib/quota/serviceQuota';
import { assertServiceEnabled } from '@/lib/services/availability/serviceAvailability';
import { getDatabase } from '@/lib/database';
import type { IMcpServer } from '@/lib/database';
import { maskSecretValues } from '@/lib/services/logRedaction';
import { readResponseText, safeFetch } from '@/lib/security/outboundFetch';
import { routeInstanceCall } from '@/lib/core/cluster';
import type { QueuePayload } from '@/lib/core/queue';
import { mcpEntityId } from './mcpEntityId';
import { McpInvokeSealError, openMcpInvokeResult, sealMcpInvokeJob, type McpInvokeJob, type McpInvokeRef } from './mcpJobSeal';
import { isMcpOAuthRequiredError, isMcpOAuthRequiredMessage, isMcpRateLimitedMessage, isMcpRateLimitedError, isMcpToolInputError, McpUnknownToolError, McpUpstreamError } from './errors';
import { enforceMcpRateLimits } from './rateLimits';
import { getRequestContext } from '@/lib/core/requestContext';
import { mcpOAuthAuthProvider, type McpOAuthAuthProvider } from './oauth/resolver';
import { decideMcpOAuthOwner, noteMcpOAuthRequired, refusalError } from './oauth/owner';
import { usesMcpOAuth } from './oauth/config';
import { responseLogSummaryOf, setResponseLogSummary } from './responseLog';
import { buildOpenApiRequest } from './openApiRequest';
import { specDeclaredParameters } from './openApiSpecParameters';
import { openAuthConfig, stdioEnvSecretValues } from './secretVault';
import { remoteCallTool, withUpstreamLimits } from './remoteMcpClient';
import { isConsoleIdentityRefusal, type ConsoleIdentityCaller } from '@/lib/iam/consoleIdentity';
import { stdioCallTool } from './stdioRunner';
import { ensureMcpGuardrailHook, setMcpGuardrailLogView } from '@/lib/services/guardrail/hooks/mcpHook';
import {
  carryPiiArgumentsView,
  isMcpPiiProtected,
  markPiiArgumentsView,
  markPiiLogView,
  openMcpPiiRoundTrip,
  piiLogOf,
  preparePiiLogView,
  type McpPiiLog,
  type McpPiiRoundTrip,
} from './mcpPii';
import { isToolAwaitingReview } from './toolSecurity';
import { requireInternalMcpProvider } from './internal/registry';
import { assertMemberUsable } from './composite';
import {
  assertCallerMayUseMember,
  isMcpMemberAccessError,
  isMcpMemberAccessRefusal,
  McpMemberAccessError,
  memberAccessData,
  readMemberAccessData,
  type McpMemberAccessData,
} from './serverAccess';
import { sanitizeExecutionError } from './executionError';
import { resolveMcpGuardrailBinding } from './guardrailBinding';
import { noteUpstreamIdentityRefusal, serverConsoleIdentityAuth, withConsoleIdentityHeader } from './identityAuth';
import { recordMcpServerMetric } from './monitor';
import { claimLastErrorWrite, lastErrorRecord, logMcpRequest, mcpRequestSecretValues, upstreamCredentialValues } from './requestLog';
import { ensureSandboxInstance, resolveSandboxRunner } from './sandboxHost';
import { resolveSourceType } from './serverView';
import { isMcpToolEnabled, resolveMcpToolName } from './toolOverrides';

// ── Guardrail seam registration ───────────────────────────────────────────
// The seam is filled by `ensureMcpGuardrailHook()`, called from
// `executeMcpToolLocal` below — NOT here at module scope. This file is pulled
// into `registry.ts`'s own import phase in the enterprise overlay
// (registry -> plugins/realtime -> ... -> agentService -> mcp/index -> here),
// where `mcpGuardrailHook` does not exist yet, so a module-scope read of the
// ref takes the process down at boot. See `ensureMcpGuardrailHook`'s doc for
// the full chain and for why optional-chaining it is the wrong fix.

// ── MCP Proxy ─────────────────────────────────────────────────────────────

/**
 * A disabled tool, a guardrail enforce-mode block and a Console identity
 * refusal (nobody to mint a token for) are policy outcomes, not server faults. They are told apart by message (the same text a routed call
 * carries back from another node) and kept out of the health rollup so they
 * cannot raise the server's error rate.
 */
function isMcpPolicyOutcome(error: unknown): boolean {
  const message = error instanceof Error ? error.message : '';
  return isConsoleIdentityRefusal(error)
    || isMcpOAuthRequiredError(error)
    || isMcpOAuthRequiredMessage(message)
    || isMcpRateLimitedError(error)
    || isMcpRateLimitedMessage(message)
    || /^Tool ".*" is disabled on MCP server /.test(message)
    || /^Tool ".*" is awaiting review on MCP server /.test(message)
    // A person a composite's member refused (or a refusal nobody could decide): by class, never by text (a call routed
    // to another node comes back as data and is thrown again as the same class, see `executeMcpTool`).
    || isMcpMemberAccessRefusal(error)
    || message.startsWith('Blocked by guardrail')
    || message.startsWith('Response blocked by guardrail');
}

/** What a tool call returns; plain data, so it also comes back from another node. */
export interface McpToolOutcome {
  result: unknown;
  latencyMs: number;
  /** Set when the request log keeps this summary of `result` instead of the result (see responseLog.ts). */
  logSummary?: Record<string, unknown>;
  /** Set for a PII-protected call: what the request log keeps instead of the values (see mcpPii.ts). */
  piiLog?: McpPiiLog;
  /**
   * Set INSTEAD of a result when a composite refused one of its members for the person behind the call (typed data
   * the worker returns, never text taken from an error: an upstream's own error text cannot forge it). A call that came
   * back from another node carries the refusal this way; `executeMcpTool` throws it again as `McpMemberAccessError`, so
   * a caller of `executeMcpToolLocal` that does not look at this field must not treat the outcome as an answer.
   */
  memberAccessRefusal?: McpMemberAccessData;
}

/**
 * Marks `args` so that a log row of a PII-protected call holds them withheld
 * until they are tokenized. `executeMcpTool` does this itself; a caller that
 * logs another object than it passes in (the public route) marks that one.
 */
export function preparePiiLogFor(server: IMcpServer, toolName: string, args: unknown): void {
  preparePiiLogView(args, isMcpPiiProtected(server, resolveSourceType(server), resolveMcpToolName(server, toolName)));
}

/**
 * What a cross-node `invoke` job says (the type lives with its seal, `mcpJobSeal.ts`): which server to run, and the
 * call, sealed before it is queued and opened by the node that runs it. The server record never travels.
 */
export type { McpInvokeJob } from './mcpJobSeal';

/**
 * The single choke point for MCP tool execution (dashboard playground, client
 * API, public MCP and agents all come through here), so health is recorded
 * here and nowhere else: not in `logMcpRequest` (composite member rows would
 * double count) and not in `executeMcpToolLocal` (a routed call would be
 * counted on both nodes). A composite call is counted once under the
 * composite's key and its member hop once under the member's key, so
 * tenant-wide MCP totals include member hops. Policy outcomes (disabled tool,
 * guardrail block) are not recorded.
 */
export async function executeMcpTool(
  server: IMcpServer,
  toolName: string,
  args: Record<string, unknown>,
  runtimeHeaders?: Record<string, string>,
  /**
   * Who the call is for: a server set up for Console identity refuses a call without a person,
   * and a knowledge base with access control answers with what that person may read.
   */
  identity?: ConsoleIdentityCaller,
  /**
   * The caller's address, for a call made outside the request-context wrapper (the public route);
   * everywhere else the request context carries it.
   */
  caller?: { clientIp?: string },
): Promise<McpToolOutcome> {
  // Before anything can fail: a failure row of a protected call must not hold the values.
  preparePiiLogFor(server, toolName, args);
  // Refuse before queuing a remote call and before a failure row is logged.
  await assertServiceEnabled({ tenantId: server.tenantId }, 'mcp');
  // One check per call, here: routes, agent tools and flows all arrive through this function.
  const quotaDb = await getDatabase();
  await enforceServiceQuota(
    {
      tenantDbName: quotaDb.getCurrentTenantDbName?.(),
      tenantId: server.tenantId,
      projectId: server.projectId ?? identity?.projectId,
      userId: identity?.userId,
      tokenId: identity?.tokenId,
      clientIp: caller?.clientIp,
    },
    { domain: 'mcp', resourceKey: server.key, cost: { requests: 1 } },
  );
  const startedAt = Date.now();
  // The address a per-caller rate limit counts: the explicit one, else the request's (it travels with a routed call).
  const clientIp = caller?.clientIp ?? getRequestContext()?.clientIp;
  try {
    let outcome: McpToolOutcome;
    if (server._id === undefined || server._id === null) {
      outcome = await executeMcpToolLocal(server, toolName, args, runtimeHeaders, identity, { clientIp });
    } else {
      const job: McpInvokeJob = {
        tenantId: server.tenantId,
        serverId: String(server._id),
        serverKey: server.key,
        toolName,
        args,
        runtimeHeaders,
        ...(identity ? { identity } : {}),
        ...(clientIp ? { clientIp } : {}),
      };
      // What is queued is sealed (only the ids are in the clear), and only when the call really leaves this node: a
      // local call never needs the seal. The answer of another node is accepted only when it is sealed for THIS call;
      // what the local handler returns is this node's own.
      const sent: { ref?: McpInvokeRef; ranHere: boolean } = { ranHere: false };
      const answer = await routeInstanceCall(
        {
          entityType: 'mcp',
          entityId: mcpEntityId(server.tenantId, server.key),
          jobName: 'invoke',
        },
        () => {
          const sealed = sealMcpInvokeJob(job);
          sent.ref = sealed.ref;
          return sealed.envelope as unknown as QueuePayload;
        },
        () => {
          sent.ranHere = true;
          return executeMcpToolLocal(server, toolName, args, runtimeHeaders, identity, { clientIp });
        },
      );
      if (sent.ranHere) {
        outcome = answer as McpToolOutcome;
      } else if (sent.ref) {
        outcome = openMcpInvokeResult<McpToolOutcome>(answer, sent.ref);
      } else {
        // Neither ran here nor was sent by this node: nothing this node made can be answered.
        throw new McpInvokeSealError('result_refused');
      }
    }
    // A refusal the worker made for a composite's member, as data: thrown again here, typed.
    const refusal = readMemberAccessData(outcome.memberAccessRefusal);
    if (refusal) throw new McpMemberAccessError(refusal);
    // The object the caller logs: a result that came back from another node is a new one.
    if (outcome.logSummary) setResponseLogSummary(outcome.result, outcome.logSummary);
    if (outcome.piiLog) markPiiLogView(args, outcome.piiLog, outcome.result);
    recordMcpServerMetric(server, 'ok', Date.now() - startedAt);
    return outcome;
  } catch (error) {
    if (!isMcpPolicyOutcome(error)) {
      recordMcpServerMetric(server, 'error', Date.now() - startedAt);
    }
    throw error;
  }
}

/**
 * The reason a guardrail block gives, as the error carries it. For a call with
 * PII protection the values in it (a deny-listed path, a quoted word) become the
 * call's tokens: the error is kept by the request log and an agent's trace. A
 * reason that cannot be masked is left out.
 */
async function blockReasonFor(reason: string | undefined, pii: McpPiiRoundTrip | null): Promise<string | undefined> {
  if (!reason || !pii) return reason;
  return pii.protectText(reason).catch(() => undefined);
}

/**
 * Run one call on THIS node (also what a worker runs for a call routed to it). Callers go through `executeMcpTool`:
 * a composite's refusal of one of its members is returned here as data (`McpToolOutcome.memberAccessRefusal`) so that
 * it can cross to the node that asked, and only `executeMcpTool` turns it back into the typed error.
 */
export async function executeMcpToolLocal(...args: Parameters<typeof runMcpToolLocal>): Promise<McpToolOutcome> {
  try {
    return await runMcpToolLocal(...args);
  } catch (error) {
    if (isMcpMemberAccessError(error)) {
      return { result: undefined, latencyMs: 0, memberAccessRefusal: memberAccessData(error) };
    }
    throw error;
  }
}

async function runMcpToolLocal(
  server: IMcpServer,
  toolName: string,
  args: Record<string, unknown>,
  /**
   * Caller-supplied, policy-filtered headers merged into upstream HTTP calls.
   * Applies to remote and openapi sources only; stdio/sandbox runs have no
   * upstream HTTP request to attach them to.
   */
  runtimeHeaders?: Record<string, string>,
  /**
   * Who the call is for: a remote / OpenAPI server set up for Console identity gets a token for them,
   * and an internal provider (a knowledge base with access control) is told who is asking.
   */
  identity?: ConsoleIdentityCaller,
  /** The caller's address, for a rate limit counted per caller. */
  caller?: { clientIp?: string },
): Promise<McpToolOutcome> {
  await assertServiceEnabled({ tenantId: server.tenantId }, 'mcp');
  const sourceType = resolveSourceType(server);
  const start = Date.now();
  // A caller may address the tool by its renamed (exposed) name — resolve
  // back to the real, stored name once, up front, so every downstream check
  // and dispatch below operates on the tool's actual identity.
  const realToolName = resolveMcpToolName(server, toolName);
  preparePiiLogView(args, isMcpPiiProtected(server, sourceType, realToolName));

  // A call may only target a tool the server advertises: the stored tool list
  // is exactly what `tools/list` is built from (minus disabled tools, with
  // renames applied), for every source type. A name the upstream happens to
  // serve but the operator never listed is not callable through this server.
  // Checked before anything else runs — guardrail, sandbox, upstream.
  if (!(server.tools ?? []).some((tool) => tool.name === realToolName)) {
    throw new McpUnknownToolError();
  }

  if (isToolAwaitingReview(server.metadata as Record<string, unknown> | undefined, realToolName)) {
    throw new Error(`Tool "${toolName}" is awaiting review on MCP server "${server.name}"`);
  }
  if (!isMcpToolEnabled(server, realToolName)) {
    throw new Error(`Tool "${toolName}" is disabled on MCP server "${server.name}"`);
  }

  // Operator-set rate limits (server and tool): refused before the identity token, PII, the guardrail and the
  // upstream, so a refused call costs none of them. A composite has none of its own: its member's apply.
  await enforceMcpRateLimits(server, realToolName, {
    userId: identity?.userId,
    tokenId: identity?.tokenId,
    clientIp: caller?.clientIp,
    agentKey: identity?.agentKey,
  });

  // Console identity: a token for the person behind this call, minted for this upstream. Refused
  // (nobody behind the call, an unknown or disabled account) before anything else runs.
  const identityAuth = await serverConsoleIdentityAuth(server, sourceType, identity);
  const upstreamHeaders = withConsoleIdentityHeader(runtimeHeaders, identityAuth?.headers);
  const identitySecrets = identityAuth ? [identityAuth.token] : [];
  // OAuth: the access token of the connection this call uses (the shared one, or the person's own: oauth/owner.ts),
  // renewed when it ends or is refused (oauth/resolver.ts). A call no connection may be used for is refused here.
  let oauthProvider: McpOAuthAuthProvider | undefined;
  if (sourceType === 'remote' && usesMcpOAuth(server)) {
    const decision = decideMcpOAuthOwner(server, identity);
    if (decision.kind === 'refused') {
      const refusal = refusalError(server, decision);
      noteMcpOAuthRequired(server, identity, refusal);
      throw refusal;
    }
    oauthProvider = mcpOAuthAuthProvider(server, decision.owner, decision.fallback ? { fallback: decision.fallback } : {});
  }
  const credentialSecrets = () => [...identitySecrets, ...(oauthProvider?.issuedTokens() ?? [])];

  // Guardrail `tool.pre` hook. `ensureMcpGuardrailHook()` fills the seam with
  // the community bridge on first call (an overlay that claimed it first
  // wins), so this is live in every build — and resolving it HERE rather than
  // at module load is what keeps this file importable from inside
  // `registry.ts`'s import phase.
  const guardrail = ensureMcpGuardrailHook();
  const { mode: guardrailMode, guardrailKey } = resolveMcpGuardrailBinding(server);
  // ONE context object for both hooks: the bridge keys its per-call trace id on
  // this object's identity, so splitting it would split the two evaluation-log
  // rows of a single tool call.
  const guardCtx = {
    tenantId: server.tenantId,
    projectId: server.projectId,
    serverKey: server.key,
    toolName: realToolName,
    guardrailKey,
    mode: guardrailMode,
  };

  // PII protection: personal data in the arguments leaves for the upstream as
  // tokens, and the caller gets the result with this call's tokens restored.
  // The guardrail judges the real values on both sides; its evaluation log,
  // like the request log, keeps the tokenized ones. Tokenized up front so that
  // even a call the guardrail blocks is logged without the values.
  const pii = await openMcpPiiRoundTrip(server, sourceType, realToolName);
  const tokenizedArgs = pii ? await pii.protect(args) : undefined;
  if (pii && tokenizedArgs) {
    markPiiArgumentsView(args, tokenizedArgs);
    // Finding messages can quote a value (a deny-listed path): logged with the same tokens.
    setMcpGuardrailLogView(guardCtx, { args: tokenizedArgs, mask: (text) => pii.protectText(text) });
  }

  let effectiveArgs = args;
  if (guardrailMode !== 'off') {
    const verdict = await guardrail.beforeToolCall(guardCtx, args);
    if (!verdict.allowed && guardrailMode === 'enforce') {
      const reason = await blockReasonFor(verdict.reason, pii);
      throw new Error(`Blocked by guardrail${reason ? `: ${reason}` : ''}`);
    }
    if (verdict.args) effectiveArgs = verdict.args;
  }

  // Tokenized again only when the guardrail rewrote the arguments.
  let upstreamArgs = effectiveArgs;
  if (pii && tokenizedArgs) {
    upstreamArgs = effectiveArgs === args ? tokenizedArgs : await pii.protect(effectiveArgs);
    markPiiArgumentsView(args, upstreamArgs);
  } else {
    preparePiiLogView(args, false);
  }

  let result: unknown;
  let logSummary: Record<string, unknown> | undefined;
  try {
    if (sourceType === 'openapi') {
      result = await executeOpenApiTool(server, realToolName, upstreamArgs, upstreamHeaders);
    } else if (sourceType === 'remote') {
      result = await remoteCallTool(
        {
          url: server.remoteConfig!.url,
          transport: server.remoteConfig!.transport,
          auth: openAuthConfig(server.upstreamAuth),
          extraHeaders: upstreamHeaders,
          ...(oauthProvider ? { authProvider: oauthProvider } : {}),
          // A server a person added in a portal: its address was never vetted by the workspace.
          ...(server.owner?.kind === 'person' ? { forceBlock: true } : {}),
        },
        realToolName,
        upstreamArgs,
      );
    } else if (sourceType === 'internal') {
      const internal = (server.metadata as Record<string, unknown> | undefined)?.internal as
        | { provider?: string; instanceKey?: string; config?: Record<string, unknown> }
        | undefined;
      if (!internal?.provider || !internal.instanceKey) {
        throw new Error(`MCP server "${server.name}" has no internal provider configured`);
      }
      const provider = requireInternalMcpProvider(internal.provider);
      const db = await getDatabase();
      const tenant = await db.findTenantById(server.tenantId);
      if (!tenant?.dbName) {
        throw new Error('Could not resolve tenant database for internal MCP execution');
      }
      result = await provider.execute(
        {
          tenantDbName: tenant.dbName,
          tenantId: server.tenantId,
          projectId: server.projectId,
          serverKey: server.key,
          ...(identity ? { identity } : {}),
        },
        internal.instanceKey,
        internal.config ?? {},
        realToolName,
        upstreamArgs,
      );
    } else if (sourceType === 'composite') {
      result = await executeCompositeTool(server, realToolName, upstreamArgs, runtimeHeaders, identity, caller);
    } else if (server.stdioConfig?.executionMode === 'sandbox') {
      const { runner, ref, runnerConfig } = await resolveSandboxRunner(server);
      await ensureSandboxInstance(server, runner, ref, runnerConfig);
      result = await runner.callTool(ref, runnerConfig, realToolName, upstreamArgs);
    } else {
      result = await stdioCallTool(server.stdioConfig!, realToolName, upstreamArgs, { tenantId: server.tenantId });
    }
    // Read before the masking below, which may hand back a copy; a composite's
    // result carries its member's mark.
    logSummary = responseLogSummaryOf(result);
    // The server's own upstream credential (and the identity token minted for
    // it) is never legitimate output: mask it here, before the result reaches
    // the guardrail, the caller or the log. So are the env values a stdio
    // server was started with (a package may echo its environment): every
    // stdio mode, the sandbox one included, and whichever node ran the call.
    result = maskSecretValues(result, [
      ...upstreamCredentialValues(server),
      ...stdioEnvSecretValues(server.stdioConfig),
      ...credentialSecrets(),
    ]);
  } catch (error) {
    // A composite's protected member left its view on the arguments it was handed.
    carryPiiArgumentsView(upstreamArgs, args);
    // A workload access token the upstream refused is not sent again.
    noteUpstreamIdentityRefusal(identityAuth, error);
    const secretValues = [...mcpRequestSecretValues(server, upstreamHeaders), ...credentialSecrets()];
    const safeError = sanitizeExecutionError(error, secretValues);
    // A call the caller got wrong says nothing about the server's health, nor
    // does a connection nobody has signed in yet (the connection card shows it).
    // Anything else is persisted on the record so the monitor can surface it.
    // A member's rate-limit refusal (through a composite) is a policy outcome as well.
    if (!isMcpToolInputError(safeError) && !isMcpOAuthRequiredError(safeError)
      && !isMcpRateLimitedError(safeError) && !isMcpRateLimitedMessage(safeError.message)
      && !isMcpMemberAccessRefusal(error)) {
      void markServerError(server, safeError.message, secretValues);
    }
    // A person's own connection was needed where they could not be asked for it: tell them where to connect.
    if (isMcpOAuthRequiredError(safeError)) noteMcpOAuthRequired(server, identity, safeError);
    throw safeError;
  }

  // The upstream's result, with tokens; the guardrail and the caller get the values back.
  const upstreamResult = result;
  const restored = pii ? pii.restore(upstreamResult) : upstreamResult;
  result = restored;

  // Guardrail `tool.post` hook.
  if (guardrailMode !== 'off') {
    if (pii) setMcpGuardrailLogView(guardCtx, { result: { value: upstreamResult } });
    const verdict = await guardrail.afterToolCall(guardCtx, result);
    if (!verdict.allowed && guardrailMode === 'enforce') {
      const reason = await blockReasonFor(verdict.reason, pii);
      throw new Error(`Response blocked by guardrail${reason ? `: ${reason}` : ''}`);
    }
    if (verdict.result !== undefined) result = verdict.result;
  }

  // The log keeps what crossed (for a composite: what its protected member left
  // on the arguments it was handed). A result the guardrail rewrote is logged as
  // the caller got it, tokenized again: a value gets the same token every time.
  let piiLog: McpPiiLog | undefined;
  if (pii) {
    piiLog = {
      arguments: upstreamArgs,
      result: result === restored ? upstreamResult : await pii.protectValue(result),
    };
  } else {
    piiLog = piiLogOf(upstreamArgs);
  }
  if (piiLog) markPiiLogView(args, piiLog, result);

  return {
    result,
    latencyMs: Date.now() - start,
    ...(logSummary ? { logSummary } : {}),
    ...(piiLog ? { piiLog } : {}),
  };
}

/**
 * Route one composite tool call to its member server and record a
 * member-scoped log entry alongside the caller's own external-facing log
 * (written by whichever route handler called `executeMcpTool` on the
 * composite) — so the member's own Logs tab and per-tool aggregate reflect
 * calls that arrived via this composite, without double-billing usage (see
 * `logMcpRequest`'s `skipUsageEvent`).
 *
 * Runtime-header passthrough: the composite's own opt-in policy already
 * gated which headers reached this function at all (default-deny, resolved
 * by the caller before `executeMcpTool` runs) — the member's own
 * `runtimeHeaders` policy is not independently re-checked for calls that
 * arrive via a composite. This mirrors every other multi-hop MCP source
 * today (there is one policy checkpoint per call, not one per hop).
 *
 * Member access list (`mcp-server.use`): checked here, before the member is
 * called, for a call made for an identified PERSON (a signed-in person, a
 * token's owner, a delegated person). A call made for nobody (the public
 * endpoint, a connector, a `system:` caller) is not checked: the composite's
 * own exposure decides who reaches it. See `serverAccess.ts`.
 */
async function executeCompositeTool(
  server: IMcpServer,
  toolName: string,
  args: Record<string, unknown>,
  runtimeHeaders: Record<string, string> | undefined,
  identity: ConsoleIdentityCaller | undefined,
  caller: { clientIp?: string } | undefined,
): Promise<unknown> {
  const tool = (server.tools ?? []).find((t) => t.name === toolName);
  if (!tool?.origin) {
    throw new Error(
      `Tool "${toolName}" has no member mapping on composite server "${server.name}" — try refreshing its tools`,
    );
  }

  const db = await getDatabase();
  const member = await db.findMcpServerById(tool.origin.serverId);
  assertMemberUsable(
    { id: String(server._id ?? ''), tenantId: server.tenantId, projectId: server.projectId },
    member,
    tool.origin.serverId,
  );
  const m = member!;
  const tenant = await db.findTenantById(server.tenantId);
  const tenantDbName = tenant?.dbName;
  // Before anything else is said about the member (even that it is disabled).
  await assertCallerMayUseMember({ tenantDbName, tenantId: server.tenantId, identity, member: m });
  if (m.status !== 'active') {
    throw new Error(`Member server "${m.name}" is disabled`);
  }

  const start = Date.now();

  // The member's log row is scrubbed with the MEMBER's secrets: its credential
  // and its runtime headers are what its upstream can echo.
  const memberSecrets = mcpRequestSecretValues(m, runtimeHeaders);

  try {
    // A member set up for Console identity mints its own token, for its own URL.
    // The member's own rate limits apply to this hop.
    const { result } = await executeMcpTool(m, tool.origin.realName, args, runtimeHeaders, identity, caller);
    if (tenantDbName) {
      void logMcpRequest(tenantDbName, {
        tenantId: m.tenantId,
        projectId: m.projectId,
        serverId: String(m._id),
        serverKey: m.key,
        toolName: tool.origin.realName,
        status: 'success',
        latencyMs: Date.now() - start,
        requestPayload: { tool: tool.origin.realName, arguments: args },
        responsePayload: typeof result === 'object' && result !== null
          ? result as Record<string, unknown>
          : { value: result },
        viaServerKey: server.key,
        transport: 'internal',
        sourceType: resolveSourceType(m),
      }, memberSecrets, { skipUsageEvent: true });
    }
    return result;
  } catch (error) {
    if (tenantDbName) {
      const message = error instanceof Error ? error.message : 'Execution failed';
      void logMcpRequest(tenantDbName, {
        tenantId: m.tenantId,
        projectId: m.projectId,
        serverId: String(m._id),
        serverKey: m.key,
        toolName: tool.origin.realName,
        status: 'error',
        latencyMs: Date.now() - start,
        requestPayload: { tool: tool.origin.realName, arguments: args },
        errorMessage: message,
        viaServerKey: server.key,
        transport: 'internal',
        sourceType: resolveSourceType(m),
      }, memberSecrets, { skipUsageEvent: true });
    }
    throw error;
  }
}

async function markServerError(
  server: IMcpServer,
  message: string,
  secretValues?: string[],
): Promise<void> {
  try {
    if (!server._id) return;
    const record = lastErrorRecord(server, message, secretValues);
    // The same failure on every call is one write, not one per call.
    if (!claimLastErrorWrite(server, record.message)) return;
    const db = await getDatabase();
    // The caller already bound the tenant context for this request.
    // Not fenced ({ updatedAt }), on purpose: it writes only `lastError`, a status note, never anything read from
    // `server`; and `server` may be a snapshot held for a whole agent run, so a fence would drop most real failures.
    // A note left over from settings saved meanwhile is cleared by the next successful refresh.
    await db.updateMcpServer(String(server._id), { lastError: record });
  } catch {
    // Best-effort only.
  }
}

/** Exported for the response-limit tests; callers go through `executeMcpTool`. */
export async function executeOpenApiTool(
  server: IMcpServer,
  toolName: string,
  args: Record<string, unknown>,
  runtimeHeaders?: Record<string, string>,
): Promise<unknown> {
  const tool = server.tools.find((t) => t.name === toolName);
  if (!tool) {
    throw new McpUnknownToolError();
  }
  if (!tool.httpPath || !tool.httpMethod) {
    throw new Error(`Tool "${toolName}" has no HTTP mapping`);
  }

  // Path parameters are filled in the tool's path template only, from the
  // arguments the tool declares; see `buildOpenApiRequest` for the rules.
  const request = buildOpenApiRequest({
    baseUrl: server.upstreamBaseUrl,
    httpPath: tool.httpPath,
    inputSchema: tool.inputSchema,
    declaredNames: specDeclaredParameters(server, tool),
    args,
  });

  // Build headers with upstream auth (decrypted from the vault)
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
  };

  const auth = openAuthConfig(server.upstreamAuth);
  if (auth?.type === 'token' && auth.token) {
    headers['Authorization'] = `Bearer ${auth.token}`;
  } else if (auth?.type === 'header' && auth.headerName && auth.headerValue) {
    headers[auth.headerName] = auth.headerValue;
  } else if (auth?.type === 'basic' && auth.username && auth.password) {
    const encoded = Buffer.from(`${auth.username}:${auth.password}`).toString('base64');
    headers['Authorization'] = `Basic ${encoded}`;
  }

  // Caller-supplied runtime headers (already policy-filtered) win over static auth.
  Object.assign(headers, runtimeHeaders);

  const fetchOptions: RequestInit = {
    method: tool.httpMethod,
    headers,
  };

  if (request.body && ['POST', 'PUT', 'PATCH'].includes(tool.httpMethod)) {
    fetchOptions.body = JSON.stringify(request.body);
  }

  // The configured auth header and the runtime headers hold credentials meant
  // for this upstream; they do not follow a redirect to another origin.
  return withUpstreamLimits(async ({ signal, maxBytes }) => {
    const response = await safeFetch(request.url, { ...fetchOptions, signal }, {
      keepAbortLinked: true,
      sensitiveHeaders: [
        ...(auth?.type === 'header' && auth.headerName ? [auth.headerName] : []),
        ...Object.keys(runtimeHeaders ?? {}),
      ],
    });

    if (!response.ok) {
      const errorText = await readResponseText(response, { maxBytes: Math.min(maxBytes, 64 * 1024), signal })
        .catch(() => 'Unknown error');
      // The upstream's body follows a start of Console's own (the status), so it cannot pass for a Console outcome
      // (`upstreamError.ts`: text an upstream supplies never starts a message).
      throw new McpUpstreamError(`Upstream API error (${response.status}): ${errorText}`, response.status);
    }

    const contentType = response.headers.get('content-type') || '';
    const text = await readResponseText(response, { maxBytes, signal });
    if (contentType.includes('application/json')) {
      return JSON.parse(text);
    }
    return text;
  });
}
