/**
 * Definition trust for the actions of a Tools-service tool of type `mcp`.
 *
 * What such a tool lists comes from a third party (the MCP server its endpoint points at), and the model reads it as
 * instructions: a description or a parameter text can steer the model. An MCP server of the MCP module has a review
 * workflow for that (pins, a scan, a hold). This file gives the Tools service the same workflow by wrapping the same
 * functions (`mcp/toolSecurity.ts`) around a tool record. The state lives in `tool.metadata`, keyed by the REAL
 * upstream name of the action, so neither database tree needs a schema change:
 *   · `toolPins`      realName -> hash of the approved definition
 *   · `toolReview`    realName -> a definition waiting for review
 *   · `toolScan`      realName -> findings of the last definition scan
 *   · `disabledTools` real names an operator rejected
 *
 * Rules:
 *   · What an OPERATOR does (creating the tool) approves the definitions they are shown, except one the scan rates high.
 *   · A SYNC follows the change policy, which for a Tools-service tool is always `approve`: a new, changed or flagged
 *     definition waits for review.
 *   · A waiting action is neither bound to an agent nor executable (`isToolActionUsable`, `executeToolAction`).
 *   · A tool saved before this existed has no pins: what it holds was in use, so it counts as approved.
 *   · Only `mcp` tools of the Tools service are reviewed. An OpenAPI tool's actions come from the spec its author wrote;
 *     a tool another module manages (a connector) has its actions set by that module.
 */
import type { IMcpTool, ITool, IToolAction } from '@/lib/database';
import type { McpDefinitionFinding } from '@/lib/services/mcp/definitionScan';
import {
  applyToolReviewDecision,
  getToolPins,
  getToolReview,
  getToolScan,
  isToolAwaitingReview,
  reconcileToolDefinitions,
  toolDefinitionHash,
  type McpToolReviewReason,
  type ToolDefinitionReconcileResult,
} from '@/lib/services/mcp/toolSecurity';

type Metadata = Record<string, unknown>;
type ReviewedTool = Pick<ITool, 'type' | 'upstreamAuth' | 'metadata'>;

const HASH_PATTERN = /^[a-f0-9]{64}$/;
const MAX_REVIEW_ITEMS = 500;
const MAX_NAME_CHARS = 500;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(map: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(map, key);
}

// ── Which tools and actions are reviewed ──────────────────────────────────

/**
 * True for a tool whose actions come from an MCP server outside Console: a Tools-service tool of type `mcp` that no other
 * module manages. Its actions go through the review workflow.
 */
export function isReviewedTool(tool: Pick<ITool, 'type' | 'upstreamAuth'>): boolean {
  return tool.type === 'mcp' && tool.upstreamAuth?.type !== 'connector';
}

/** The name the upstream server knows an action by (what its definition is pinned under and what a call names). */
export function realActionName(action: Pick<IToolAction, 'name' | 'mcpToolName'>): string {
  return action.mcpToolName || action.name;
}

/** The action in the shape the definition workflow reads. The tool's title travels in its annotations. */
function toDefinition(action: IToolAction): IMcpTool {
  const annotations = action.annotations;
  return {
    name: realActionName(action),
    ...(annotations?.title ? { title: annotations.title } : {}),
    description: action.description,
    inputSchema: action.inputSchema,
    ...(annotations ? { annotations } : {}),
  };
}

/** The actions that come from the upstream server: the ones that are reviewed. */
function reviewedDefinitions(actions: readonly IToolAction[]): IMcpTool[] {
  return actions.filter((action) => action.executionType === 'mcp_call').map(toDefinition);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

// ── Reconcile: create and sync ────────────────────────────────────────────

export interface ReconcileToolActionsInput {
  metadata: Metadata | undefined;
  /** The actions stored before this discovery (empty when the tool is being created). */
  previousActions: readonly IToolAction[];
  /** The actions just discovered. */
  nextActions: readonly IToolAction[];
  /** The operator made this change (creating the tool): approved by that act, unless the scan rates it high. */
  operatorChange: boolean;
  now?: Date;
}

/**
 * Compare a fresh discovery with what was approved and record what now waits for review. Returns the full metadata to
 * store. The change policy of a Tools-service tool is not settable, so any stored `toolChangePolicy` is ignored: a change
 * an upstream makes always waits.
 */
export function reconcileToolActions(input: ReconcileToolActionsInput): ToolDefinitionReconcileResult {
  const metadata: Metadata = { ...(input.metadata ?? {}) };
  delete metadata.toolChangePolicy;
  return reconcileToolDefinitions({
    sourceType: 'remote',
    metadata,
    previousTools: reviewedDefinitions(input.previousActions),
    nextTools: reviewedDefinitions(input.nextActions),
    operatorChange: input.operatorChange,
    ...(input.now ? { now: input.now } : {}),
  });
}

// ── Predicates: is an action in use? ──────────────────────────────────────

/** Why an action is held back: `review` (its definition waits for approval) or `rejected` (a reviewer turned it down). */
export type ToolActionHold = 'review' | 'rejected';

/**
 * True when the definition of this action waits for an operator's approval (or is not the one that was approved). The
 * action is then neither bound to an agent nor executable.
 *
 * Decided from the pin as well as from the review list: an action whose current definition is not the pinned one is held
 * even if the review entry was lost, so the pin, not a list, is what lets a definition through. A tool with no pins
 * (stored before pinning existed) holds nothing.
 *
 * Agent binding (`agentBoundTools.ts`) should use `isToolActionUsable`, which also covers a rejected action.
 */
export function toolActionAwaitsReview(tool: ReviewedTool, action: IToolAction): boolean {
  if (!isReviewedTool(tool) || action.executionType !== 'mcp_call') return false;
  const name = realActionName(action);
  if (isToolAwaitingReview(tool.metadata, name)) return true;
  const pins = getToolPins(tool.metadata);
  if (!pins) return false;
  return !hasOwn(pins, name) || pins[name] !== toolDefinitionHash(toDefinition(action));
}

/** True when a reviewer rejected the action: it stays off until it is enabled again. */
export function toolActionIsRejected(tool: ReviewedTool, action: IToolAction): boolean {
  if (!isReviewedTool(tool) || action.executionType !== 'mcp_call') return false;
  return stringList(tool.metadata?.disabledTools).includes(realActionName(action));
}

/** Why the action may not run, or undefined when it may. */
export function toolActionHold(tool: ReviewedTool, action: IToolAction): ToolActionHold | undefined {
  if (toolActionAwaitsReview(tool, action)) return 'review';
  if (toolActionIsRejected(tool, action)) return 'rejected';
  return undefined;
}

/** True when the action may be bound to an agent and executed: it is not waiting for review and was not rejected. */
export function isToolActionUsable(tool: ReviewedTool, action: IToolAction): boolean {
  return toolActionHold(tool, action) === undefined;
}

/** An action was called (or bound) while it is held back. Not a mistake in the request: the definition must be reviewed. */
export class ToolActionHeldError extends Error {
  readonly code = 'tool_action_awaiting_review';

  constructor(
    readonly toolKey: string,
    readonly actionKey: string,
    readonly hold: ToolActionHold,
  ) {
    super(hold === 'review'
      ? `Action "${actionKey}" of tool "${toolKey}" is waiting for review and cannot be used until it is approved.`
      : `Action "${actionKey}" of tool "${toolKey}" was rejected in review and is switched off.`);
    this.name = 'ToolActionHeldError';
  }
}

export function isToolActionHeldError(error: unknown): error is ToolActionHeldError {
  return error instanceof ToolActionHeldError;
}

// ── The review view ───────────────────────────────────────────────────────

/** An action whose definition waits for approval. */
export interface ToolPendingActionView {
  /** Key of the stored action: what an agent binds and what an execute call names. */
  actionKey: string;
  /** The upstream name of the action: what a review decision names. */
  name: string;
  /** `new`: nothing was approved before; `changed`: it differs from the approved definition; `scan`: the scan rates it high. */
  reason: McpToolReviewReason;
  /** Hash of the waiting definition: a decision must send it, and holds only for that definition. */
  hash: string;
  /** Hash of the approved definition (absent for a new action). */
  previousHash?: string;
  /** The approved definition, for a diff (omitted when large). */
  previous?: { title?: string; description?: string; inputSchema?: Record<string, unknown> };
  detectedAt: string;
  findings: McpDefinitionFinding[];
}

/** An action a reviewer turned down. */
export interface ToolRejectedActionView {
  actionKey: string;
  name: string;
  /** Hash of the rejected definition: enabling it again must send it. */
  hash: string;
}

/** What the tool screen needs to review an MCP tool's actions. Present for a reviewed tool only. */
export interface ToolDefinitionReviewView {
  pending: ToolPendingActionView[];
  rejected: ToolRejectedActionView[];
}

/** The review state of a tool for its view; undefined for a tool that is not reviewed. */
export function buildToolDefinitionReviewView(tool: ReviewedTool & Pick<ITool, 'actions'>): ToolDefinitionReviewView | undefined {
  if (!isReviewedTool(tool)) return undefined;
  const review = getToolReview(tool.metadata);
  const scan = getToolScan(tool.metadata);
  const rejectedNames = new Set(stringList(tool.metadata?.disabledTools));
  const pending: ToolPendingActionView[] = [];
  const rejected: ToolRejectedActionView[] = [];
  for (const action of tool.actions) {
    if (action.executionType !== 'mcp_call') continue;
    const name = realActionName(action);
    const entry = hasOwn(review, name) ? review[name] : undefined;
    if (entry) {
      pending.push({
        actionKey: action.key,
        name,
        reason: entry.reason,
        hash: entry.hash,
        ...(entry.previousHash ? { previousHash: entry.previousHash } : {}),
        ...(entry.previous ? { previous: entry.previous } : {}),
        detectedAt: entry.detectedAt,
        findings: hasOwn(scan, name) ? scan[name] : [],
      });
    } else if (rejectedNames.has(name)) {
      rejected.push({ actionKey: action.key, name, hash: toolDefinitionHash(toDefinition(action)) });
    }
  }
  return { pending, rejected };
}

/** The metadata of a reviewed tool as its view shows it: the trust state is in `definitionReview`, not repeated here. */
export function metadataForView(tool: Pick<ITool, 'type' | 'upstreamAuth' | 'metadata'>): Metadata | undefined {
  if (!tool.metadata || !isReviewedTool(tool)) return tool.metadata;
  const view: Metadata = { ...tool.metadata };
  delete view.toolPins;
  delete view.toolReview;
  delete view.toolScan;
  return view;
}

// ── Decisions ─────────────────────────────────────────────────────────────

/** An action named in a decision, with the hash of the definition the reviewer saw. */
export interface ToolReviewTarget {
  name: string;
  hash: string;
}

export interface ToolReviewRequest {
  /** Pin the waiting definition: the action may be used. Also switches a rejected action on again. */
  approve?: ToolReviewTarget[];
  /** Refuse the waiting definition: it is pinned (not raised again) and the action is switched off. */
  reject?: ToolReviewTarget[];
  /** Switch a rejected action on again, with the definition that was rejected. */
  enable?: ToolReviewTarget[];
}

/** Why a review request from a body is unusable, or null when it is well formed. */
export function toolReviewInputError(value: unknown): string | null {
  const shape = 'body must be { "approve"?: [{ "name", "hash" }], "reject"?: [...], "enable"?: [...] }';
  if (!isRecord(value)) return shape;
  let total = 0;
  for (const field of ['approve', 'reject', 'enable'] as const) {
    const list = value[field];
    if (list === undefined) continue;
    if (!Array.isArray(list)) return `${field} must be an array of { "name", "hash" }`;
    if (list.length > MAX_REVIEW_ITEMS) return `${field} accepts at most ${MAX_REVIEW_ITEMS} entries`;
    for (const item of list) {
      if (!isRecord(item) || typeof item.name !== 'string' || !item.name || item.name.length > MAX_NAME_CHARS) {
        return `${field} entries must be { "name", "hash" } with the name of the action`;
      }
      if (typeof item.hash !== 'string' || !HASH_PATTERN.test(item.hash)) {
        return `${field} entries need the hash of the definition that was reviewed`;
      }
    }
    total += list.length;
  }
  return total === 0 ? shape : null;
}

/** Reads a validated request (call `toolReviewInputError` first). */
export function toolReviewRequestOf(value: unknown): ToolReviewRequest {
  const body = value as Record<string, unknown>;
  const targets = (field: string): ToolReviewTarget[] | undefined => Array.isArray(body[field])
    ? (body[field] as ToolReviewTarget[]).map((item) => ({ name: item.name, hash: item.hash }))
    : undefined;
  const approve = targets('approve');
  const reject = targets('reject');
  const enable = targets('enable');
  return {
    ...(approve ? { approve } : {}),
    ...(reject ? { reject } : {}),
    ...(enable ? { enable } : {}),
  };
}

/**
 * True when the request approves a definition the scan rated high. Approving one needs a higher permission than a plain
 * approval, as for an MCP server.
 */
export function approvesScanFlaggedDefinition(tool: ReviewedTool, request: ToolReviewRequest): boolean {
  const review = getToolReview(tool.metadata);
  return (request.approve ?? []).some((item) => hasOwn(review, item.name) && review[item.name].reason === 'scan');
}

/** A decision names a definition that is not the one waiting (it changed since the reviewer saw it). Nothing was decided. */
export class ToolReviewStaleError extends Error {
  readonly code = 'tool_definition_changed';

  constructor(readonly names: string[]) {
    const shown = names.slice(0, 5).map((name) => `"${name.slice(0, 80)}"`).join(', ');
    super(`The definition of ${shown} changed since it was shown. Review it again.`);
    this.name = 'ToolReviewStaleError';
  }
}

export interface ToolReviewOutcome {
  /** The full metadata to store. */
  metadata: Metadata;
  approved: string[];
  rejected: string[];
  enabled: string[];
}

/**
 * Apply a reviewer's decision to a tool. A name that is not waiting is ignored. A decision for a definition other than the
 * one waiting refuses the whole request (`ToolReviewStaleError`): nothing is applied.
 */
export function applyToolReview(
  tool: Pick<ITool, 'metadata' | 'actions'>,
  request: ToolReviewRequest,
): ToolReviewOutcome {
  const definitions = reviewedDefinitions(tool.actions);
  const decided = applyToolReviewDecision(tool.metadata, definitions, {
    ...(request.approve ? { approve: request.approve } : {}),
    ...(request.reject ? { reject: request.reject } : {}),
  });
  const stale = new Set(decided.stale);

  const metadata: Metadata = decided.metadata;
  const disabled = new Set(stringList(metadata.disabledTools));
  // Approving a definition is the explicit act of switching the action on.
  for (const name of decided.approved) disabled.delete(name);

  const byName = new Map(definitions.map((definition) => [definition.name, definition]));
  const pins = getToolPins(metadata);
  const enabled: string[] = [];
  for (const item of request.enable ?? []) {
    const definition = byName.get(item.name);
    if (!definition || toolDefinitionHash(definition) !== item.hash) {
      stale.add(item.name);
      continue;
    }
    if (!disabled.has(item.name)) continue;
    // Switching an action on never goes around the review: it must be the pinned definition and not be waiting.
    if (isToolAwaitingReview(metadata, item.name) || !pins || !hasOwn(pins, item.name) || pins[item.name] !== item.hash) {
      stale.add(item.name);
      continue;
    }
    disabled.delete(item.name);
    enabled.push(item.name);
  }
  if (stale.size > 0) throw new ToolReviewStaleError([...stale]);

  if (disabled.size > 0) metadata.disabledTools = [...disabled];
  else delete metadata.disabledTools;
  return { metadata, approved: decided.approved, rejected: decided.rejected, enabled };
}
