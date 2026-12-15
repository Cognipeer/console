/**
 * What the audit rows of an MCP server say: the field-level diff of an update, the facts of a create, and the read-time
 * mask of rows written before the masking existed.
 *
 * Rules (OWASP MCP Top 10: MCP08 audit and telemetry, MCP01 secret exposure):
 * - A row names every setting that changes what a server runs, reaches, exposes or lets through. A setting nobody
 *   audits is a setting a change to which nobody can reconstruct; `UPDATE_INPUT_AUDIT` says, for every field an update
 *   may send, where its trace is, and a test fails when a field is added without an entry.
 * - A secret is never written. The upstream credential is recorded by its type only; the stdio environment by the
 *   NAMES of its variables (and the names whose value changed), never a value; a URL and the launch arguments only
 *   masked (`locatorSecrets.ts`). Whether something changed is decided on the real values, so a rotated token inside
 *   a URL still leaves an entry, even though both sides read the same once masked.
 * - Long text is recorded by its length, lists by their names (bounded), never as a whole.
 * - Entries omit a side that has no value instead of holding `undefined`: MongoDB stores `undefined` as `null`, SQLite
 *   leaves the key out, and the two must read the same.
 */

import type { IMcpAuditLog, IMcpExposureConfig, IMcpServer, IMcpStdioConfig, IMcpToolAnnotations, IWorkloadGrantConnectionConfig, McpSourceType } from '@/lib/database';
import { readAccessList } from '@/lib/iam/accessList';
import { runtimeHeaderPolicyFromMetadata } from '@/lib/services/runtimeContext';
import { serverHintsTrusted } from '@/lib/services/tools/actionAnnotations';
import { getCompositeConfig } from './composite';
import { getDefinitionGuardrail } from './definitionGuardrail';
import { maskArgs, maskLocatorUrl } from './locatorSecrets';
import { getMcpPiiProtection, getPiiPassthroughTools } from './mcpPii';
import { getMcpRateLimits, describeRateLimitRule, type McpRateLimits } from './rateLimitRules';
import { openStdioEnv } from './secretVault';
import { resolveExposure } from './serverView';
import {
  getDisabledToolNames,
  getMcpInstructionsOverride,
  getToolAnnotationOverrides,
  getToolDescriptionOverrides,
  getToolNameOverrides,
} from './toolOverrides';
import { getToolChangePolicy, type InstructionsReconcileResult } from './toolSecurity';
import type { CreateMcpServerInput, UpdateMcpServerInput } from './types';

export type AuditChange = { from?: unknown; to?: unknown };
export type AuditChanges = Record<string, AuditChange>;

/** The most names or tools a single entry lists; the rest is counted. */
const MAX_LISTED = 50;

// ── Which update field leaves which trace ───────────────────────────────────

/**
 * Where the trace of a field of `UpdateMcpServerInput` is:
 * - `changes`: the keys of the audit row's `changes` that show it (one of them is enough);
 * - `row`: set when the trace is a row of its own action instead of the update row;
 * - `notAudited`: the reason it needs none.
 */
export type UpdateInputAudit =
  | { changes: readonly string[]; row?: IMcpAuditLog['action'] }
  | { notAudited: string };

/**
 * One entry per field of `UpdateMcpServerInput`. Typed as a complete record, so a field added to the input type does
 * not compile until it is classified here; `mcp-audit-diff-drift-guard.test.ts` reads the interface from the source
 * for the same reason, and `mcp-audit-coverage-parity.test.ts` drives every audited field through the real service.
 */
export const UPDATE_INPUT_AUDIT = {
  key: { changes: ['key'] },
  name: { changes: ['name'] },
  description: { changes: ['description'] },
  openApiSpec: { changes: ['openApiSpec'] },
  specFormat: { notAudited: 'a parsing hint with no effect of its own: what it changes is the document and the tools, which `openApiSpec` records' },
  upstreamBaseUrl: { changes: ['upstreamBaseUrl'] },
  upstreamAuth: { changes: ['upstreamAuth'] },
  remoteConfig: { changes: ['remoteConfig'] },
  stdioConfig: { changes: ['stdioConfig'] },
  internalConfig: { changes: ['internalConfig'] },
  compositeConfig: { changes: ['compositeConfig'] },
  exposure: { changes: ['exposure'] },
  endpointSlug: { changes: ['endpointSlug'] },
  guardrail: { changes: ['guardrail'] },
  access: { changes: ['access'] },
  status: { changes: ['status'] },
  runtimeHeaders: { changes: ['runtimeHeaders'] },
  disabledTools: { changes: ['disabledTools'] },
  toolAnnotations: { changes: ['toolAnnotations'] },
  toolDescriptions: { changes: ['toolDescriptions'] },
  toolNames: { changes: ['toolNames'] },
  rateLimits: { changes: ['rateLimits'] },
  piiProtection: { changes: ['piiProtection'] },
  trustServerHints: { changes: ['trustServerHints'] },
  piiPassthroughTools: { changes: ['piiPassthroughTools'] },
  toolChangePolicy: { changes: ['toolChangePolicy'] },
  definitionGuardrail: { changes: ['definitionGuardrail'] },
  toolReview: { changes: ['toolsApproved', 'toolsRejected', 'instructionsApproved', 'instructionsRejected'], row: 'tools_review' },
  instructions: { changes: ['instructions'] },
} as const satisfies Record<keyof UpdateMcpServerInput, UpdateInputAudit>;

// ── Building blocks ─────────────────────────────────────────────────────────

/**
 * An entry with the sides that have a value. A side with none (`undefined`, or the `null` a stored empty field reads
 * as: MongoDB stores `undefined` as `null`, SQLite reads an empty column as `null`) is left out, so the two databases
 * write the same entry.
 */
function entry(from: unknown, to: unknown): AuditChange {
  return {
    ...(from !== undefined && from !== null ? { from } : {}),
    ...(to !== undefined && to !== null ? { to } : {}),
  };
}

/** The object without its `undefined` fields (a stored `undefined` reads back as `null` on MongoDB). */
function defined<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

function bounded<T>(items: T[]): Array<T | string> {
  return items.length > MAX_LISTED ? [...items.slice(0, MAX_LISTED), `(+${items.length - MAX_LISTED} more)`] : items;
}

const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** The settings a workload grant is exchanged with, compared by name: the order of the keys of a stored copy and of a sent one differs. */
const WORKLOAD_GRANT_SETTINGS = ['authorizationServer', 'resource', 'scope', 'audTenant'] as const;
function workloadGrantSettingsChanged(
  before: IWorkloadGrantConnectionConfig | undefined,
  after: IWorkloadGrantConnectionConfig | undefined,
): boolean {
  return WORKLOAD_GRANT_SETTINGS.some((name) => (before?.[name] ?? null) !== (after?.[name] ?? null));
}

const maskedUrl = (value: unknown): unknown => (typeof value === 'string' ? maskLocatorUrl(value) : value);

/** A remote address as an audit row shows it: the credential parts masked. */
function remoteView(config: { url: string; transport?: string } | undefined): Record<string, unknown> | undefined {
  return config && defined({ url: maskedUrl(config.url), transport: config.transport });
}

/** The names of a stdio server's environment variables (the stored map is sealed: opened here for its names only). */
function storedEnvOf(config: IMcpStdioConfig | undefined): Record<string, string> {
  return config ? openStdioEnv(config) : {};
}

interface StdioView {
  runtime: string;
  packageName: string;
  args?: string[];
  executionMode: string;
  sandbox?: IMcpStdioConfig['sandbox'];
  envKeys: string[];
  envValuesChanged?: string[];
}

/** What a stdio config says about what will run: names and arguments, never an environment value. */
function stdioView(config: IMcpStdioConfig, envKeys: string[], envValuesChanged: string[] = []): StdioView {
  // The sandbox instance a launch records is runtime state, not a setting: it is left out (as the refresh basis does).
  const sandbox = config.sandbox
    ? Object.fromEntries(Object.entries(config.sandbox).filter(([name]) => name !== 'instanceId'))
    : undefined;
  return defined({
    runtime: config.runtime,
    packageName: config.packageName,
    args: config.args,
    executionMode: config.executionMode,
    sandbox,
    envKeys: [...envKeys].sort(),
    ...(envValuesChanged.length ? { envValuesChanged: [...envValuesChanged].sort() } : {}),
  });
}

/** The same view with the launch arguments masked: what is written. */
function maskedStdioView(view: StdioView | undefined): StdioView | undefined {
  return view && (view.args ? { ...view, args: maskArgs(view.args) } : view);
}

function internalView(
  internal: { provider?: unknown; instanceKey?: unknown; config?: unknown } | undefined,
  valuesChangedAgainst?: { config?: unknown },
): Record<string, unknown> | undefined {
  if (!internal || typeof internal !== 'object') return undefined;
  const config = internal.config && typeof internal.config === 'object' ? internal.config as Record<string, unknown> : {};
  const previous = valuesChangedAgainst?.config && typeof valuesChangedAgainst.config === 'object'
    ? valuesChangedAgainst.config as Record<string, unknown>
    : {};
  const valuesChanged = valuesChangedAgainst
    ? Object.keys(config).filter((name) => name in previous && !sameValue(previous[name], config[name])).sort()
    : [];
  return defined({
    provider: internal.provider,
    instanceKey: internal.instanceKey,
    // A provider's settings are free-form: the names only.
    configKeys: Object.keys(config).sort(),
    ...(valuesChanged.length ? { configValuesChanged: valuesChanged } : {}),
  });
}

function internalOf(server: Pick<IMcpServer, 'metadata'>): { provider?: unknown; instanceKey?: unknown; config?: unknown } | undefined {
  const raw = (server.metadata as Record<string, unknown> | undefined)?.internal;
  return raw && typeof raw === 'object' ? raw as { provider?: unknown; instanceKey?: unknown; config?: unknown } : undefined;
}

function compositeMembersOf(server: Pick<IMcpServer, 'metadata'>): Array<Record<string, unknown>> {
  return getCompositeConfig(server).members.map((member) => defined({
    serverId: member.serverId,
    toolPrefix: member.toolPrefix,
    alwaysPrefix: member.alwaysPrefix,
  }));
}

/** A server's rate limits as the audit trail shows them: the rules in words per target, or null. */
function rateLimitAuditSummary(limits: McpRateLimits | undefined): Record<string, string[]> | null {
  if (!limits) return null;
  const out: Record<string, string[]> = {};
  if (limits.server) out.server = limits.server.map(describeRateLimitRule);
  for (const [name, rules] of Object.entries(limits.tools ?? {})) out[`tool:${name}`] = rules.map(describeRateLimitRule);
  return out;
}

/** A tool annotation override as shown: the flags, and the title by its length (text is bounded elsewhere). */
function annotationView(value: IMcpToolAnnotations | undefined): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { title, ...flags } = value;
  return defined({ ...flags, ...(typeof title === 'string' && title ? { title: `${title.length} chars` } : {}) });
}

/**
 * The tools whose override differs, as `{ tool, ...view }` lists (a list, not an object keyed by tool name: names are
 * free-form, and a database may treat a dot or a dollar in a key as a path). A side lists the tools that HAVE an
 * override on that side.
 */
function overrideDiff<T>(
  before: Record<string, T>,
  after: Record<string, T>,
  view: (value: T) => Record<string, unknown> | undefined,
): { from: Array<Record<string, unknown> | string>; to: Array<Record<string, unknown> | string> } | null {
  const names = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  const changed = names.filter((name) => !sameValue(before[name], after[name]));
  if (!changed.length) return null;
  const side = (map: Record<string, T>) => bounded(changed
    .filter((name) => Object.prototype.hasOwnProperty.call(map, name))
    .map((name) => ({ tool: name, ...view(map[name]) })));
  return { from: side(before), to: side(after) };
}

// ── The update diff ─────────────────────────────────────────────────────────

/** The fields an update writes, compared with the server as it was: what the audit row of the update records. */
export function diffForAudit(before: IMcpServer, after: Partial<IMcpServer>): AuditChanges {
  const changes: AuditChanges = {};
  const compare = (field: string, from: unknown, to: unknown, shown?: (value: unknown) => unknown) => {
    if (to === undefined) return;
    if (sameValue(from, to)) return;
    changes[field] = shown ? entry(shown(from), shown(to)) : entry(from, to);
  };

  compare('key', before.key, after.key);
  compare('name', before.name, after.name);
  compare('description', before.description, after.description);
  compare('status', before.status, after.status);
  // The address of an upstream can hold a credential: decided on the real values, shown masked.
  compare('upstreamBaseUrl', before.upstreamBaseUrl, after.upstreamBaseUrl, maskedUrl);
  // Both sides as API clients see an exposure: the audit trail shows the same, and nothing more.
  compare('exposure', resolveExposure(before), after.exposure ? resolveExposure({ exposure: after.exposure }) : undefined);
  compare('access', readAccessList(before.access), after.access);
  compare('guardrail', before.guardrail, after.guardrail);
  compare('endpointSlug', before.endpointSlug, after.endpointSlug);
  compare('remoteConfig', before.remoteConfig, after.remoteConfig, (value) => remoteView(value as IMcpServer['remoteConfig']));

  if (after.stdioConfig !== undefined) {
    // The stored environment is sealed (`env` is empty on both sides): its names come from opening it.
    const beforeEnv = storedEnvOf(before.stdioConfig);
    const afterEnv = storedEnvOf(after.stdioConfig);
    const valuesChanged = Object.keys(afterEnv).filter((name) => name in beforeEnv && beforeEnv[name] !== afterEnv[name]);
    const from = before.stdioConfig ? stdioView(before.stdioConfig, Object.keys(beforeEnv)) : undefined;
    const to = stdioView(after.stdioConfig, Object.keys(afterEnv), valuesChanged);
    // Compared with the real arguments, shown with them masked.
    if (!sameValue(from, to)) changes.stdioConfig = entry(maskedStdioView(from), maskedStdioView(to));
  }

  if (after.upstreamAuth !== undefined) {
    const beforeAuth = before.upstreamAuth ?? { type: 'none' };
    if (beforeAuth.type !== after.upstreamAuth.type
      || beforeAuth.headerName !== after.upstreamAuth.headerName
      || beforeAuth.username !== after.upstreamAuth.username
      // The stored OAuth block holds no secret (the client secret is sealed).
      || JSON.stringify(beforeAuth.oauth ?? null) !== JSON.stringify(after.upstreamAuth.oauth ?? null)
      // Where Console's workload grants are exchanged (settings, no secret): moving it is an administrator's decision.
      || workloadGrantSettingsChanged(beforeAuth.workloadGrant, after.upstreamAuth.workloadGrant)
      || (after.upstreamAuth.sealed && after.upstreamAuth.sealed !== beforeAuth.sealed)) {
      changes.upstreamAuth = { from: beforeAuth.type, to: after.upstreamAuth.type };
    }
  }
  if (after.openApiSpec !== undefined && after.openApiSpec !== before.openApiSpec) {
    changes.openApiSpec = { from: '(previous spec)', to: '(updated spec)' };
  }

  if (after.metadata !== undefined) {
    const next = { metadata: after.metadata };

    // Record counts only — the full name list can run to thousands of entries.
    const fromList = getDisabledToolNames(before);
    const toList = getDisabledToolNames(next);
    if (!sameValue(fromList, toList)) {
      changes.disabledTools = { from: `${fromList.length} disabled`, to: `${toList.length} disabled` };
    }
    // Lengths only — the text itself can run to thousands of characters.
    const fromInstructions = getMcpInstructionsOverride(before) ?? '';
    const toInstructions = getMcpInstructionsOverride(next) ?? '';
    if (fromInstructions !== toInstructions) {
      changes.instructions = { from: `${fromInstructions.length} chars`, to: `${toInstructions.length} chars` };
    }
    // The rules in words, per target (at most three each).
    const fromLimits = rateLimitAuditSummary(getMcpRateLimits(before));
    const toLimits = rateLimitAuditSummary(getMcpRateLimits(next));
    if (!sameValue(fromLimits, toLimits)) changes.rateLimits = { from: fromLimits, to: toLimits };
    const fromTrust = serverHintsTrusted(before);
    const toTrust = serverHintsTrusted({ sourceType: before.sourceType, metadata: after.metadata });
    if (fromTrust !== toTrust) changes.trustServerHints = { from: fromTrust, to: toTrust };
    const fromDefinitionGuardrail = getDefinitionGuardrail(before.metadata as Record<string, unknown> | undefined);
    const toDefinitionGuardrail = getDefinitionGuardrail(after.metadata as Record<string, unknown> | undefined);
    if (fromDefinitionGuardrail?.guardrailKey !== toDefinitionGuardrail?.guardrailKey) {
      changes.definitionGuardrail = {
        from: fromDefinitionGuardrail?.guardrailKey ?? null,
        to: toDefinitionGuardrail?.guardrailKey ?? null,
      };
    }

    // What a change to an upstream tool definition does (wait for approval, or only notify).
    const fromPolicy = getToolChangePolicy(before.metadata as Record<string, unknown> | undefined);
    const toPolicy = getToolChangePolicy(after.metadata as Record<string, unknown> | undefined);
    if (fromPolicy !== toPolicy) changes.toolChangePolicy = { from: fromPolicy, to: toPolicy };

    // PII protection: the policy, and the tools that receive real values.
    const fromPii = getMcpPiiProtection(before.metadata as Record<string, unknown> | undefined)?.policyKey ?? null;
    const toPii = getMcpPiiProtection(after.metadata as Record<string, unknown> | undefined)?.policyKey ?? null;
    if (fromPii !== toPii) changes.piiProtection = { from: fromPii, to: toPii };
    const fromPassthrough = [...new Set(getPiiPassthroughTools(before.metadata as Record<string, unknown> | undefined))].sort();
    const toPassthrough = [...new Set(getPiiPassthroughTools(after.metadata as Record<string, unknown> | undefined))].sort();
    if (!sameValue(fromPassthrough, toPassthrough)) {
      changes.piiPassthroughTools = { from: bounded(fromPassthrough), to: bounded(toPassthrough) };
    }

    // Which caller headers are passed on to the upstream (header names only).
    const fromHeaders = runtimeHeaderPolicyFromMetadata(before.metadata as Record<string, unknown> | undefined) ?? null;
    const toHeaders = runtimeHeaderPolicyFromMetadata(after.metadata as Record<string, unknown> | undefined) ?? null;
    if (!sameValue(fromHeaders, toHeaders)) changes.runtimeHeaders = { from: fromHeaders, to: toHeaders };

    // What the model is told about each tool (the operator's overrides): which tools, and what changed.
    const annotations = overrideDiff(getToolAnnotationOverrides(before), getToolAnnotationOverrides(next), annotationView);
    if (annotations) changes.toolAnnotations = annotations;
    const descriptions = overrideDiff(
      getToolDescriptionOverrides(before),
      getToolDescriptionOverrides(next),
      (text) => (typeof text === 'string' ? { chars: text.length } : undefined),
    );
    if (descriptions) changes.toolDescriptions = descriptions;
    const names = overrideDiff(
      getToolNameOverrides(before),
      getToolNameOverrides(next),
      (name) => (typeof name === 'string' ? { name } : undefined),
    );
    if (names) changes.toolNames = names;

    // An internal server's provider, instance and settings (the names of the settings only).
    const fromInternal = internalOf(before);
    const toInternal = internalOf(next);
    if (toInternal && (!fromInternal
      || fromInternal.provider !== toInternal.provider
      || fromInternal.instanceKey !== toInternal.instanceKey
      || !sameValue(fromInternal.config ?? {}, toInternal.config ?? {}))) {
      changes.internalConfig = entry(internalView(fromInternal), internalView(toInternal, fromInternal));
    }

    // A composite server's members.
    const fromMembers = compositeMembersOf(before);
    const toMembers = compositeMembersOf(next);
    if (getCompositeConfig(next).members.length && !sameValue(fromMembers, toMembers)) {
      changes.compositeConfig = { from: bounded(fromMembers), to: bounded(toMembers) };
    }
  }
  return changes;
}

// ── Server instructions an upstream sent ────────────────────────────────────

/** The first characters of a text's hash: enough to tell two texts apart in a row, short enough to read. */
const shortHash = (hash: string): string => hash.slice(0, 12);

/**
 * What a discovery did to the `instructions` text of a server whose tools come from outside Console, as audit
 * entries: the approved text that changed (by length, never the text), and a text that now waits for review (its
 * reason, length, hash and the rules that flagged it). `includeApproved: false` leaves out the first (a create's
 * first text is the operator's act and is not a change).
 */
export function instructionsAuditChanges(
  result: InstructionsReconcileResult | undefined,
  options: { includeApproved?: boolean } = {},
): AuditChanges {
  if (!result) return {};
  const out: AuditChanges = {};
  if (options.includeApproved !== false && result.changed) {
    out.instructionsChanged = { from: `${result.charsBefore} chars`, to: `${result.charsAfter} chars` };
  }
  if (result.newlyPending && result.pending) {
    out.instructionsAwaitingReview = {
      to: { reason: result.pending.reason, chars: result.pending.chars, hash: shortHash(result.pending.hash) },
    };
    if (result.pending.reason === 'scan') out.instructionsFlagged = { to: result.pending.rules };
  }
  return out;
}

/** The audit entry of a decision on pending instructions (`tools_review` row). */
export function instructionsDecisionAuditChange(settled: { hash: string; chars: number }): AuditChange {
  return { to: { chars: settled.chars, hash: shortHash(settled.hash) } };
}

// ── The create row ──────────────────────────────────────────────────────────

/**
 * What a create says about the server it made: the source, what will run or be called (package, runtime, mode, masked
 * arguments, environment variable names, masked addresses, provider, members), who may reach it and how it is guarded.
 */
export function createAuditChanges(server: {
  name: string;
  sourceType: McpSourceType;
  exposure: IMcpExposureConfig;
  input: CreateMcpServerInput;
  /** The address the server will call (an OpenAPI server's may come from its document). */
  upstreamBaseUrl?: string;
  /** The address the server is published on, when the caller chose it. */
  customEndpointSlug?: string;
}): AuditChanges {
  const { input } = server;
  const changes: AuditChanges = {
    name: { to: server.name },
    sourceType: { to: server.sourceType },
    exposure: { to: resolveExposure({ exposure: server.exposure }) },
    ...(input.access ? { access: { to: input.access } } : {}),
  };
  if (server.customEndpointSlug) changes.endpointSlug = { to: server.customEndpointSlug };
  if (server.upstreamBaseUrl) changes.upstreamBaseUrl = { to: maskLocatorUrl(server.upstreamBaseUrl) };
  if (input.remoteConfig) changes.remoteConfig = { to: remoteView(input.remoteConfig) };
  if (input.stdioConfig) {
    // The environment as it was typed, before it is sealed.
    changes.stdioConfig = { to: maskedStdioView(stdioView(input.stdioConfig, Object.keys(input.stdioConfig.env ?? {}))) };
  }
  if (input.upstreamAuth && input.upstreamAuth.type !== 'none') changes.upstreamAuth = { to: input.upstreamAuth.type };
  if (input.internalConfig) changes.internalConfig = { to: internalView(input.internalConfig) };
  if (input.compositeConfig) {
    changes.compositeConfig = {
      to: bounded(input.compositeConfig.members.map((member) => defined({
        serverId: member.serverId,
        toolPrefix: member.toolPrefix,
        alwaysPrefix: member.alwaysPrefix,
      }))),
    };
  }
  if (input.guardrail) changes.guardrail = { to: input.guardrail };
  return changes;
}
