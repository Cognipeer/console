/**
 * Tool-definition trust for an MCP server: which definition of each tool an
 * operator approved, which changed since, and what a definition scan flagged.
 *
 * Stored in `server.metadata`, keyed by the REAL tool name like the other
 * per-tool operator settings, so neither database tree needs a schema change:
 *   · `toolPins`          realName -> hash of the approved definition
 *   · `toolReview`        realName -> a definition waiting for review; the tool
 *                         is neither listed nor callable until it is approved
 *   · `toolScan`          realName -> findings of the last definition scan
 *   · `toolChangePolicy`  'approve' (default) | 'notify'
 *
 * Changes the UPSTREAM makes (a tool refresh) follow the policy. Changes the
 * OPERATOR makes (creating the server, editing its source) are approved by
 * that act, except a definition the scan rates high, which always waits.
 *
 * The server's own `instructions` (the text an `initialize` result carries,
 * which a client may add to the model's system prompt) are third-party text
 * like a tool description, and follow the same rules:
 *   · `discoveredInstructions`   the APPROVED text: the only one that is served
 *   · `instructionsReview`       a text waiting for review (never served)
 *   · `instructionsRejected`     hash of a pending text an operator rejected, so
 *                                the same text is not raised again
 * A server stored before this existed keeps the text it holds (no pin: what was
 * in use counts as approved, as for tool definitions).
 */
import { createHash } from 'crypto';
import type { IMcpTool, McpSourceType } from '@/lib/database';
import { scanDefinitionText, scanToolDefinitions, type McpDefinitionFinding } from './definitionScan';
import { normalizeMcpInstructions } from './discovery';

export type McpToolChangePolicy = 'approve' | 'notify';
export type McpToolReviewReason = 'new' | 'changed' | 'scan';

export interface McpToolReviewEntry {
  reason: McpToolReviewReason;
  /** Hash of the definition waiting for approval. */
  hash: string;
  /** Hash of the definition approved before (absent for a new tool). */
  previousHash?: string;
  /** The approved definition, for the diff view (omitted when large). */
  previous?: { title?: string; description?: string; inputSchema?: Record<string, unknown> };
  /** ISO time the pending definition was first seen. */
  detectedAt: string;
}

/** Sources whose tool definitions come from outside Console and are pinned. */
const PINNED_SOURCES: ReadonlySet<McpSourceType> = new Set(['remote', 'stdio', 'openapi']);
const MAX_PREVIOUS_SNAPSHOT_CHARS = 32_000;

type Metadata = Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A map keyed by tool names. Tool names come from the upstream, so the map has
 * no prototype: a name like `__proto__` or `constructor` is an ordinary key.
 */
function nameMap<T>(entries: Iterable<readonly [string, T]> = []): Record<string, T> {
  const out = Object.create(null) as Record<string, T>;
  for (const [key, value] of entries) out[key] = value;
  return out;
}

/** A name map as stored in metadata: a plain object whose keys are all own data properties. */
function stored<T>(map: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(map));
}

function hasName(map: Record<string, unknown>, name: string): boolean {
  return Object.prototype.hasOwnProperty.call(map, name);
}

export function isPinnedSource(sourceType: McpSourceType): boolean {
  return PINNED_SOURCES.has(sourceType);
}

export function getToolChangePolicy(metadata: Metadata | undefined): McpToolChangePolicy {
  return metadata?.toolChangePolicy === 'notify' ? 'notify' : 'approve';
}

export function getToolPins(metadata: Metadata | undefined): Record<string, string> | undefined {
  const raw = metadata?.toolPins;
  if (!isRecord(raw)) return undefined;
  return nameMap(Object.entries(raw).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

export function getToolReview(metadata: Metadata | undefined): Record<string, McpToolReviewEntry> {
  const raw = metadata?.toolReview;
  if (!isRecord(raw)) return nameMap();
  const out = nameMap<McpToolReviewEntry>();
  for (const [name, entry] of Object.entries(raw)) {
    if (isRecord(entry) && typeof entry.hash === 'string') out[name] = entry as unknown as McpToolReviewEntry;
  }
  return out;
}

export function getToolScan(metadata: Metadata | undefined): Record<string, McpDefinitionFinding[]> {
  const raw = metadata?.toolScan;
  if (!isRecord(raw)) return nameMap();
  return nameMap(Object.entries(raw).filter((entry): entry is [string, McpDefinitionFinding[]] => Array.isArray(entry[1])));
}

/** True when the tool's current definition waits for an operator's approval. */
export function isToolAwaitingReview(metadata: Metadata | undefined, realName: string): boolean {
  return hasName(getToolReview(metadata), realName);
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .filter((key) => value[key] !== undefined)
        .map((key) => [key, canonical(value[key])]),
    );
  }
  return value;
}

/** Stable hash of everything in a definition that tells a model (or a request) what the tool does. */
export function toolDefinitionHash(tool: IMcpTool): string {
  const { name, title, description, inputSchema, annotations, httpMethod, httpPath } = tool;
  return createHash('sha256')
    .update(JSON.stringify(canonical({ name, title, description, inputSchema, annotations, httpMethod, httpPath })))
    .digest('hex');
}

function previousSnapshot(tool: IMcpTool | undefined): McpToolReviewEntry['previous'] {
  if (!tool) return undefined;
  const snapshot = { title: tool.title, description: tool.description, inputSchema: tool.inputSchema };
  return JSON.stringify(snapshot).length <= MAX_PREVIOUS_SNAPSHOT_CHARS ? snapshot : { title: tool.title };
}

export interface ToolDefinitionReconcileInput {
  sourceType: McpSourceType;
  metadata: Metadata | undefined;
  /** The definitions stored before this discovery. */
  previousTools: IMcpTool[];
  /** The definitions just discovered. */
  nextTools: IMcpTool[];
  /** The operator made this change (create, source edit): approved by that act, unless the scan rates it high. */
  operatorChange: boolean;
  /** Findings of the server's definition guardrail per tool (definitionGuardrail.ts), shown with the scan's. */
  guardrailFindings?: Record<string, McpDefinitionFinding[]>;
  /** Tools whose approved definition the definition guardrail now blocks: they wait for review again. */
  heldByGuardrail?: readonly string[];
  now?: Date;
}

export interface ToolDefinitionReconcileResult {
  /** The full metadata to store (input metadata plus the trust fields). */
  metadata: Metadata;
  added: string[];
  removed: string[];
  changed: string[];
  /** Tools that started waiting for review with this discovery. */
  newlyPending: string[];
  /** Tools whose definition the scan rates high. */
  flagged: string[];
}

/** Compare a fresh discovery with what was approved, and record what now waits for review. */
export function reconcileToolDefinitions(input: ToolDefinitionReconcileInput): ToolDefinitionReconcileResult {
  const metadata: Metadata = { ...(input.metadata ?? {}) };
  const previousByName = new Map(input.previousTools.map((tool) => [tool.name, tool]));
  const nextNames = new Set(input.nextTools.map((tool) => tool.name));
  const added = input.nextTools.filter((tool) => !previousByName.has(tool.name)).map((tool) => tool.name);
  const removed = input.previousTools.filter((tool) => !nextNames.has(tool.name)).map((tool) => tool.name);
  const changed = input.nextTools
    .filter((tool) => {
      const before = previousByName.get(tool.name);
      return before !== undefined && toolDefinitionHash(before) !== toolDefinitionHash(tool);
    })
    .map((tool) => tool.name);

  if (!isPinnedSource(input.sourceType)) {
    delete metadata.toolPins;
    delete metadata.toolReview;
    delete metadata.toolScan;
    return { metadata, added, removed, changed, newlyPending: [], flagged: [] };
  }

  const scan = scanToolDefinitions(input.nextTools);
  for (const [name, findings] of Object.entries(input.guardrailFindings ?? {})) {
    if (!findings.length || !nextNames.has(name)) continue;
    scan[name] = [...(hasName(scan, name) ? scan[name] : []), ...findings];
  }
  const heldByGuardrail = new Set(input.heldByGuardrail ?? []);
  const policy = getToolChangePolicy(input.metadata);
  // A server stored before pinning existed: what it holds was in use, so it counts as approved.
  const pins: Record<string, string> = getToolPins(input.metadata)
    ?? nameMap(input.previousTools.map((tool) => [tool.name, toolDefinitionHash(tool)] as const));
  const previousReview = getToolReview(input.metadata);
  const review = nameMap<McpToolReviewEntry>();
  const newlyPending: string[] = [];
  const flagged: string[] = [];
  const now = (input.now ?? new Date()).toISOString();

  for (const tool of input.nextTools) {
    const hash = toolDefinitionHash(tool);
    const high = (hasName(scan, tool.name) ? scan[tool.name] : []).some((finding) => finding.severity === 'high');
    if (high) flagged.push(tool.name);
    // An approved definition the definition guardrail now blocks loses its approval.
    if (high && heldByGuardrail.has(tool.name) && hasName(pins, tool.name) && pins[tool.name] === hash) {
      delete pins[tool.name];
    }
    const pinned = hasName(pins, tool.name) ? pins[tool.name] : undefined;
    if (pinned === hash) continue;

    const mustWait = high || (!input.operatorChange && policy === 'approve');
    if (!mustWait) {
      pins[tool.name] = hash;
      continue;
    }
    const earlier = previousReview[tool.name];
    // The APPROVED definition is the baseline of the diff: an earlier pending entry
    // already holds it; otherwise it is what was stored until this discovery.
    const previous = pinned === undefined
      ? undefined
      : earlier?.previous ?? previousSnapshot(previousByName.get(tool.name));
    review[tool.name] = {
      reason: high ? 'scan' : pinned === undefined ? 'new' : 'changed',
      hash,
      ...(pinned !== undefined ? { previousHash: pinned } : {}),
      ...(previous ? { previous } : {}),
      detectedAt: earlier?.hash === hash ? earlier.detectedAt : now,
    };
    if (earlier?.hash !== hash) newlyPending.push(tool.name);
  }

  // A tool that is gone keeps no pin: if it comes back, it is new again.
  for (const name of Object.keys(pins)) if (!nextNames.has(name)) delete pins[name];

  metadata.toolPins = stored(pins);
  if (Object.keys(review).length) metadata.toolReview = stored(review);
  else delete metadata.toolReview;
  if (Object.keys(scan).length) metadata.toolScan = stored(scan);
  else delete metadata.toolScan;
  return { metadata, added, removed, changed, newlyPending, flagged };
}

/**
 * A tool named in a review decision. With `hash` (the `hash` of its review
 * entry), the decision holds only for the definition the reviewer saw.
 */
export type ToolReviewItem = string | { name: string; hash: string };

export interface ToolReviewDecision {
  approve?: ToolReviewItem[];
  reject?: ToolReviewItem[];
}

/**
 * Apply an operator's review decision. Approving pins the tool's current
 * definition. Rejecting pins it too (so the same definition is not raised
 * again) and disables the tool; enabling it later is a separate, explicit act.
 * Names that are not waiting for review are ignored. A tool whose definition
 * is no longer the one the decision names is left waiting and listed in
 * `stale`.
 */
export function applyToolReviewDecision(
  metadata: Metadata | undefined,
  tools: IMcpTool[],
  decision: ToolReviewDecision,
): { metadata: Metadata; approved: string[]; rejected: string[]; stale: string[] } {
  const next: Metadata = { ...(metadata ?? {}) };
  const review = getToolReview(metadata);
  const pins = getToolPins(metadata)
    ?? nameMap(tools.map((tool) => [tool.name, toolDefinitionHash(tool)] as const));
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const disabled = new Set(Array.isArray(next.disabledTools) ? (next.disabledTools as string[]) : []);
  const approved: string[] = [];
  const rejected: string[] = [];
  const stale = new Set<string>();

  const settle = (item: ToolReviewItem): boolean => {
    const name = typeof item === 'string' ? item : item.name;
    const tool = byName.get(name);
    const entry = hasName(review, name) ? review[name] : undefined;
    if (!entry || !tool) return false;
    const current = toolDefinitionHash(tool);
    if (entry.hash !== current || (typeof item !== 'string' && item.hash !== current)) {
      stale.add(name);
      return false;
    }
    pins[name] = current;
    delete review[name];
    return true;
  };
  for (const item of decision.approve ?? []) {
    if (settle(item)) approved.push(typeof item === 'string' ? item : item.name);
  }
  for (const item of decision.reject ?? []) {
    if (settle(item)) {
      const name = typeof item === 'string' ? item : item.name;
      disabled.add(name);
      rejected.push(name);
    }
  }

  next.toolPins = stored(pins);
  if (Object.keys(review).length) next.toolReview = stored(review);
  else delete next.toolReview;
  if (rejected.length) next.disabledTools = [...disabled];
  return { metadata: next, approved, rejected, stale: [...stale] };
}

// ── Server instructions ───────────────────────────────────────────────────

/** An `instructions` text waiting for an operator's approval. It is never served until approved. */
export interface McpInstructionsReviewEntry {
  /** `scan`: the scan rates the text high (always waits); `new`: nothing was approved before; `changed`: it differs from the approved text. */
  reason: McpToolReviewReason;
  /** sha256 (hex) of the pending text: what a decision names. */
  hash: string;
  /** The pending text, as discovery bounded it. */
  text: string;
  /** ISO time the pending text was first seen. */
  detectedAt: string;
  findings: McpDefinitionFinding[];
}

const REVIEW_REASONS: ReadonlySet<string> = new Set<McpToolReviewReason>(['new', 'changed', 'scan']);
const HASH_PATTERN = /^[a-f0-9]{64}$/;

/** Hash of an instructions text (already trimmed and bounded, see `normalizeMcpInstructions`). */
export function instructionsHash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** The approved text a client is served when the operator wrote none of their own. */
export function getApprovedInstructions(metadata: Metadata | undefined): string | undefined {
  return normalizeMcpInstructions(metadata?.discoveredInstructions);
}

/** The instructions text waiting for review, if any. */
export function getInstructionsReview(metadata: Metadata | undefined): McpInstructionsReviewEntry | undefined {
  const raw = metadata?.instructionsReview;
  if (!isRecord(raw) || typeof raw.hash !== 'string' || typeof raw.text !== 'string') return undefined;
  return {
    // A reason that is not one of the three is read as the strictest.
    reason: typeof raw.reason === 'string' && REVIEW_REASONS.has(raw.reason) ? raw.reason as McpToolReviewReason : 'scan',
    hash: raw.hash,
    text: raw.text,
    detectedAt: typeof raw.detectedAt === 'string' ? raw.detectedAt : '',
    findings: Array.isArray(raw.findings) ? raw.findings as McpDefinitionFinding[] : [],
  };
}

/** True when a changed or new `instructions` text of the server waits for approval. */
export function isInstructionsAwaitingReview(metadata: Metadata | undefined): boolean {
  return getInstructionsReview(metadata) !== undefined;
}

function getRejectedInstructionsHash(metadata: Metadata | undefined): string | undefined {
  const raw = metadata?.instructionsRejected;
  return typeof raw === 'string' && raw ? raw : undefined;
}

export interface InstructionsReconcileInput {
  sourceType: McpSourceType;
  metadata: Metadata | undefined;
  /**
   * What the source said at this discovery: its text, `null` (or blank) when it has none, `undefined` when it said
   * nothing this time (the handshake failed, or the source cannot report it): then nothing changes.
   */
  nextText: string | null | undefined;
  /** The operator made this change (create, source edit): approved by that act, unless the scan rates it high. */
  operatorChange: boolean;
  now?: Date;
}

export interface InstructionsReconcileResult {
  /** The full metadata to store (input metadata plus the instructions fields). */
  metadata: Metadata;
  /** The text a client is served from the source changed (set, replaced or removed). */
  changed: boolean;
  /** Length of the approved text before and after. */
  charsBefore: number;
  charsAfter: number;
  /** A text started waiting for review with this discovery. */
  newlyPending: boolean;
  /** What waits for review now (absent: nothing). The text itself is not here. */
  pending?: { reason: McpToolReviewReason; hash: string; chars: number; rules: string[] };
}

/**
 * Compare the instructions a source reported with the approved ones, and record what now waits for review.
 *
 * Servers whose tools come from outside Console (remote, stdio, OpenAPI) are reviewed: a text that differs from the
 * approved one waits under the `approve` change policy, is accepted under `notify`, and is accepted when the operator
 * made the change; one the scan rates high always waits. Until approved it is not served: the approved text (or none)
 * stays. A source that stops sending instructions removes them (there is nothing to approve). The instructions of a
 * server Console builds itself (internal, composite) are Console's own text and are stored as they come.
 */
export function reconcileInstructions(input: InstructionsReconcileInput): InstructionsReconcileResult {
  const metadata: Metadata = { ...(input.metadata ?? {}) };
  const approved = getApprovedInstructions(input.metadata);

  const finish = (newlyPending = false): InstructionsReconcileResult => {
    const after = getApprovedInstructions(metadata);
    const review = getInstructionsReview(metadata);
    return {
      metadata,
      changed: (after ?? '') !== (approved ?? ''),
      charsBefore: approved?.length ?? 0,
      charsAfter: after?.length ?? 0,
      newlyPending,
      ...(review
        ? { pending: { reason: review.reason, hash: review.hash, chars: review.text.length, rules: [...new Set(review.findings.map((finding) => finding.rule))] } }
        : {}),
    };
  };
  const setApproved = (value: string | undefined) => {
    if (value) metadata.discoveredInstructions = value;
    else delete metadata.discoveredInstructions;
  };
  const clearReview = () => {
    delete metadata.instructionsReview;
    delete metadata.instructionsRejected;
  };

  if (input.nextText === undefined) return finish();
  const text = normalizeMcpInstructions(input.nextText);
  if (!text || !isPinnedSource(input.sourceType)) {
    setApproved(text);
    clearReview();
    return finish();
  }

  const hash = instructionsHash(text);
  if (approved !== undefined && instructionsHash(approved) === hash) {
    // The source says what was approved: whatever waited is moot.
    clearReview();
    return finish();
  }
  if (getRejectedInstructionsHash(input.metadata) === hash) {
    // An operator turned this very text down: it is neither served nor raised again.
    delete metadata.instructionsReview;
    return finish();
  }

  const findings = scanDefinitionText('instructions', text);
  const high = findings.some((finding) => finding.severity === 'high');
  const mustWait = high || (!input.operatorChange && getToolChangePolicy(input.metadata) === 'approve');
  if (!mustWait) {
    setApproved(text);
    clearReview();
    return finish();
  }

  const earlier = getInstructionsReview(input.metadata);
  const entry: McpInstructionsReviewEntry = {
    reason: high ? 'scan' : approved === undefined ? 'new' : 'changed',
    hash,
    text,
    detectedAt: earlier?.hash === hash ? earlier.detectedAt : (input.now ?? new Date()).toISOString(),
    findings,
  };
  metadata.instructionsReview = entry;
  delete metadata.instructionsRejected;
  return finish(earlier?.hash !== hash);
}

/** A decision on the instructions waiting for review. It holds only for the text with that hash. */
export interface InstructionsReviewDecision {
  decision: 'approve' | 'reject';
  hash: string;
}

/** Why a decision from a request is unusable, or null when it is well formed. */
export function instructionsReviewInputError(value: unknown): string | null {
  if (!isRecord(value)) return 'toolReview.instructions must be { "decision": "approve" | "reject", "hash": "..." }';
  if (value.decision !== 'approve' && value.decision !== 'reject') {
    return 'toolReview.instructions.decision must be "approve" or "reject"';
  }
  if (typeof value.hash !== 'string' || !HASH_PATTERN.test(value.hash)) {
    return 'toolReview.instructions.hash must be the hash of the instructions waiting for review';
  }
  return null;
}

export interface InstructionsReviewOutcome {
  metadata: Metadata;
  /** `none`: nothing waits for review (the decision is ignored, as for a tool that is not waiting). */
  outcome: 'approved' | 'rejected' | 'none';
  /** The text waiting is not the one the decision names (it changed since it was shown): nothing was decided. */
  stale: boolean;
  /** The text decided (its hash and length), for the audit row. */
  settled?: { hash: string; chars: number };
}

/**
 * Apply an operator's decision on the pending instructions. Approving makes the pending text the approved one (it is
 * served from then on); rejecting drops it, keeps the approved text, and remembers the rejected hash so the same text
 * is not raised again.
 */
export function applyInstructionsReviewDecision(
  metadata: Metadata | undefined,
  decision: InstructionsReviewDecision,
): InstructionsReviewOutcome {
  const next: Metadata = { ...(metadata ?? {}) };
  const entry = getInstructionsReview(metadata);
  if (!entry) return { metadata: next, outcome: 'none', stale: false };
  if (entry.hash !== decision.hash) return { metadata: next, outcome: 'none', stale: true };
  delete next.instructionsReview;
  delete next.instructionsRejected;
  const settled = { hash: entry.hash, chars: entry.text.length };
  if (decision.decision === 'approve') {
    next.discoveredInstructions = entry.text;
    return { metadata: next, outcome: 'approved', stale: false, settled };
  }
  next.instructionsRejected = entry.hash;
  return { metadata: next, outcome: 'rejected', stale: false, settled };
}
