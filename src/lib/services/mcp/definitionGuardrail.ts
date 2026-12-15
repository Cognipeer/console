/**
 * A guardrail chosen to check an MCP server's tool definitions, next to the
 * deterministic scan (definitionScan.ts). A definition is text from outside
 * that the model reads, so the guardrail's input checks (`input.pre`) and its
 * tool-result checks (`tool.post`) run on each definition: name, title,
 * description and the strings of its input schema. Tool access rules do not
 * run: a definition is not a call.
 *
 * What a finding does follows the guardrail's own mode:
 *   · a block (enforce mode): a high finding, so the tool waits for review,
 *     even an approved one when this definition was not blocked before;
 *   · a block the guardrail only reports (monitor mode): a medium finding;
 *   · any other finding: a low finding.
 * Findings are shown on the server's Security tab; the evaluations are in the
 * guardrail's evaluation log (source `mcp-definition`).
 *
 * Results are kept per tool with the hash of the definition they were made for
 * (`metadata.definitionGuardrail.checked`), so a refresh checks only new and
 * changed definitions. Saving the selection, or a change to the guardrail
 * itself, checks every tool again.
 *
 * The `instructions` text an upstream server sends is text from outside that the
 * model may read as well, and it waits for review like a definition does
 * (`toolSecurity.ts`): the same guardrail checks the text that waits
 * (`checkInstructionsWithGuardrail`), once per text (the result is kept with the
 * text's hash and the guardrail's version, `metadata.definitionGuardrail.instructions`).
 * What the guardrail finds is added to the findings the reviewer is shown, and a
 * block (enforce mode) makes the text wait as one the scan flagged: it takes the
 * admin level to approve it.
 */
import { randomUUID } from 'node:crypto';
import type { IMcpTool, McpSourceType } from '@/lib/database';
import {
  GUARDRAIL_CONTRACT_VERSION,
  POLICY_FAMILIES,
  textSubject,
  toolResultSubject,
} from '@/lib/services/guardrail/hooks/contract';
import type { HookScope, HookSubject, HookVerdict } from '@/lib/services/guardrail/hooks/contract';
import { resolveGuardrail, runHook } from '@/lib/services/guardrail/hooks/engine';
import { createLogger } from '@/lib/core/logger';
import type { McpDefinitionFinding, McpDefinitionSeverity } from './definitionScan';
import { getApprovedInstructions, getInstructionsReview, isPinnedSource, toolDefinitionHash } from './toolSecurity';

const logger = createLogger('mcp-definition-guardrail');

type Metadata = Record<string, unknown>;

const MAX_FINDINGS_PER_TOOL = 4;
const MAX_EXCERPT_CHARS = 200;
/** Definitions checked at once: a guardrail with a model-backed check is a model call per hook. */
const CHECK_CONCURRENCY = 4;
/** Text families only: tool access rules judge calls, not definitions. */
const DEFINITION_FAMILIES = POLICY_FAMILIES.filter((family) => family !== 'tool_access');
const DEFINITION_HOOKS = ['input.pre', 'tool.post'] as const;

export interface McpDefinitionGuardrailCheck {
  /** Hash of the definition this result was made for. */
  hash: string;
  findings: McpDefinitionFinding[];
  /** The guardrail blocked this definition (enforce mode). */
  blocked?: boolean;
}

/** The result of checking the `instructions` text that waits for review. */
export interface McpInstructionsGuardrailCheck {
  /** Hash of the text this result was made for (`instructionsHash`). */
  hash: string;
  /** The guardrail as it was when this result was made (its last change); another one means checking again. */
  version: string;
  findings: McpDefinitionFinding[];
  /** The guardrail blocked this text (enforce mode). */
  blocked?: boolean;
}

export interface McpDefinitionGuardrail {
  guardrailKey: string;
  /** The guardrail as it was when `checked` was made (its last change); another one means checking again. */
  version?: string;
  /** Results of the last check, keyed by the real tool name. */
  checked?: Record<string, McpDefinitionGuardrailCheck>;
  /** The result for the instructions text that waits for review, if one was checked. */
  instructions?: McpInstructionsGuardrailCheck;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Keyed by names the upstream chose: no prototype, so `__proto__` is an ordinary key. */
function nameMap<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

function hasName(map: Record<string, unknown>, name: string): boolean {
  return Object.prototype.hasOwnProperty.call(map, name);
}

/** The guardrail selected to check this server's tool definitions, or undefined when none is. */
export function getDefinitionGuardrail(metadata: Metadata | undefined): McpDefinitionGuardrail | undefined {
  const raw = metadata?.definitionGuardrail;
  if (!isRecord(raw) || typeof raw.guardrailKey !== 'string' || !raw.guardrailKey) return undefined;
  const checked = nameMap<McpDefinitionGuardrailCheck>();
  if (isRecord(raw.checked)) {
    for (const [name, entry] of Object.entries(raw.checked)) {
      if (!isRecord(entry) || typeof entry.hash !== 'string' || !Array.isArray(entry.findings)) continue;
      checked[name] = {
        hash: entry.hash,
        findings: entry.findings as McpDefinitionFinding[],
        ...(entry.blocked === true ? { blocked: true } : {}),
      };
    }
  }
  const stored = raw.instructions;
  const instructions = isRecord(stored)
    && typeof stored.hash === 'string'
    && typeof stored.version === 'string'
    && Array.isArray(stored.findings)
    ? {
      hash: stored.hash,
      version: stored.version,
      findings: stored.findings as McpDefinitionFinding[],
      ...(stored.blocked === true ? { blocked: true } : {}),
    }
    : undefined;
  return {
    guardrailKey: raw.guardrailKey,
    ...(typeof raw.version === 'string' ? { version: raw.version } : {}),
    checked,
    ...(instructions ? { instructions } : {}),
  };
}

/** The guardrail's last change, as `resolveGuardrail` finds it where the server's calls are evaluated. */
async function guardrailVersion(tenantDbName: string, guardrailKey: string, projectId?: string): Promise<string> {
  const record = await resolveGuardrail(tenantDbName, guardrailKey, projectId);
  if (!record) return 'missing';
  const changed = record.updatedAt ?? record.createdAt;
  const stamp = changed ? new Date(changed as Date | string).getTime() : NaN;
  return `${String(record._id ?? '')}@${Number.isNaN(stamp) ? '' : stamp}`;
}

/** What the model reads of a definition, as the strings the guardrail checks. */
function definitionText(tool: IMcpTool): Record<string, unknown> {
  return {
    name: tool.name,
    ...(tool.title ? { title: tool.title } : {}),
    ...(tool.description ? { description: tool.description } : {}),
    ...(tool.annotations?.title ? { annotations: { title: tool.annotations.title } } : {}),
    ...(tool.inputSchema ? { inputSchema: tool.inputSchema } : {}),
  };
}

/** What the model reads of a server's instructions, as the string the guardrail checks. */
function instructionsText(text: string): Record<string, unknown> {
  return { instructions: text };
}

/** `/result/inputSchema/properties/q/description` → `inputSchema.properties.q.description`. */
function fieldOf(path: string | undefined): string {
  if (!path || !path.startsWith('/result/')) return 'definition';
  return path
    .slice('/result/'.length)
    .split('/')
    .map((token) => token.replace(/~1/g, '/').replace(/~0/g, '~'))
    .join('.');
}

function excerptOf(guardrailName: string, message: string): string {
  const text = `${guardrailName}: ${message}`.replace(/\s+/g, ' ').trim();
  return text.length > MAX_EXCERPT_CHARS ? `${text.slice(0, MAX_EXCERPT_CHARS - 1)}…` : text;
}

function findingsOf(verdict: HookVerdict<HookSubject>): { findings: McpDefinitionFinding[]; blocked: boolean } {
  const blocked = verdict.decision === 'block';
  const reported = !blocked && verdict.wouldBeDecision === 'block';
  const name = verdict.guardrailName || verdict.guardrailKey || 'Guardrail';
  const findings = verdict.findings.map((finding): McpDefinitionFinding => {
    const severity: McpDefinitionSeverity = finding.block && blocked ? 'high' : finding.block && reported ? 'medium' : 'low';
    return {
      rule: `guardrail:${finding.category || finding.family}`,
      severity,
      field: fieldOf(finding.path),
      excerpt: excerptOf(name, finding.message),
    };
  });
  return { findings, blocked };
}

/** One text from outside (a definition's strings, the instructions) through the guardrail's text checks. */
async function checkText(
  text: Record<string, unknown>,
  label: string,
  input: { tenantDbName: string; tenantId: string; projectId?: string; serverKey: string; guardrailKey: string },
): Promise<{ findings: McpDefinitionFinding[]; blocked: boolean }> {
  const toolName = `${input.serverKey}/${label}`;
  const providerRef = `mcp:${input.serverKey}`;
  const scope: HookScope = {
    tenantId: input.tenantId,
    tenantDbName: input.tenantDbName,
    projectId: input.projectId,
    actor: { id: 'mcp-definition-check', kind: 'system', roles: ['mcp'] },
    surface: 'mcp',
    source: 'mcp-definition',
    traceId: randomUUID(),
  };
  const resultSubject = toolResultSubject({ toolName, args: {}, result: text, providerRef });
  const subjects: Record<(typeof DEFINITION_HOOKS)[number], HookSubject> = {
    'input.pre': textSubject(resultSubject.text, '/definition'),
    'tool.post': resultSubject,
  };

  const findings: McpDefinitionFinding[] = [];
  let blocked = false;
  for (const hook of DEFINITION_HOOKS) {
    const verdict = await runHook({
      contractVersion: GUARDRAIL_CONTRACT_VERSION,
      hook,
      subject: subjects[hook],
      scope,
      guardrailKeys: [input.guardrailKey],
      only: DEFINITION_FAMILIES,
    });
    const outcome = findingsOf(verdict);
    findings.push(...outcome.findings);
    blocked ||= outcome.blocked;
  }
  const order: Record<McpDefinitionSeverity, number> = { high: 0, medium: 1, low: 2 };
  return {
    findings: findings.sort((a, b) => order[a.severity] - order[b.severity]).slice(0, MAX_FINDINGS_PER_TOOL),
    blocked,
  };
}

async function checkDefinition(
  tool: IMcpTool,
  input: { tenantDbName: string; tenantId: string; projectId?: string; serverKey: string; guardrailKey: string },
): Promise<{ findings: McpDefinitionFinding[]; blocked: boolean }> {
  return checkText(definitionText(tool), tool.name, input);
}

export interface DefinitionGuardrailCheckResult {
  /** The metadata with this check's results stored. */
  metadata: Metadata;
  /** The guardrail's findings per tool, for the current definitions. */
  findings: Record<string, McpDefinitionFinding[]>;
  /** Tools whose current definition the guardrail now blocks and did not block before. */
  newlyBlocked: string[];
}

/**
 * Check the tool definitions with the server's definition guardrail, if one is
 * selected. Only definitions without a result for their hash are checked,
 * unless `all` is set. A definition the guardrail cannot evaluate (the
 * guardrail was deleted) yields no findings.
 */
export async function checkToolDefinitionsWithGuardrail(input: {
  tenantDbName: string;
  tenantId: string;
  projectId?: string;
  serverKey: string;
  sourceType: McpSourceType;
  metadata: Metadata | undefined;
  tools: IMcpTool[];
  /** Check every definition again (the selection was just saved). */
  all?: boolean;
}): Promise<DefinitionGuardrailCheckResult> {
  const metadata: Metadata = { ...(input.metadata ?? {}) };
  const findings = nameMap<McpDefinitionFinding[]>();
  const selection = getDefinitionGuardrail(metadata);
  if (!selection || !isPinnedSource(input.sourceType)) {
    if (!selection) delete metadata.definitionGuardrail;
    return { metadata, findings, newlyBlocked: [] };
  }

  const version = await guardrailVersion(input.tenantDbName, selection.guardrailKey, input.projectId);
  const checkAll = input.all || selection.version !== version;
  const before = selection.checked ?? nameMap<McpDefinitionGuardrailCheck>();
  const rows = input.tools.map((tool) => {
    const hash = toolDefinitionHash(tool);
    const earlier = hasName(before, tool.name) && before[tool.name].hash === hash ? before[tool.name] : undefined;
    return { tool, hash, earlier, entry: checkAll ? undefined : earlier };
  });

  const toCheck = rows.filter((row) => !row.entry);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(CHECK_CONCURRENCY, toCheck.length) }, async () => {
    while (next < toCheck.length) {
      const row = toCheck[next++];
      const outcome = await checkDefinition(row.tool, { ...input, guardrailKey: selection.guardrailKey });
      row.entry = { hash: row.hash, findings: outcome.findings, ...(outcome.blocked ? { blocked: true } : {}) };
    }
  }));

  const checked = nameMap<McpDefinitionGuardrailCheck>();
  const newlyBlocked: string[] = [];
  for (const { tool, earlier, entry } of rows) {
    if (!entry) continue;
    checked[tool.name] = entry;
    if (entry.findings.length) findings[tool.name] = entry.findings;
    if (entry.blocked && !earlier?.blocked) newlyBlocked.push(tool.name);
  }
  if (newlyBlocked.length) {
    logger.warn('Guardrail blocks MCP tool definitions', {
      tenantId: input.tenantId,
      serverKey: input.serverKey,
      guardrailKey: selection.guardrailKey,
      tools: newlyBlocked.slice(0, 20),
    });
  }

  metadata.definitionGuardrail = {
    guardrailKey: selection.guardrailKey,
    version,
    checked: Object.fromEntries(Object.entries(checked)),
    // The result for the waiting instructions text is not about a tool: it stays as it was.
    ...(selection.instructions ? { instructions: selection.instructions } : {}),
  };
  return { metadata, findings, newlyBlocked };
}

export interface InstructionsGuardrailCheckResult {
  /** The metadata with the result stored and the waiting text's findings and reason brought up to date (as given when nothing was checked). */
  metadata: Metadata;
  /** The guardrail blocks the waiting text (enforce mode): it waits as one the scan flagged. */
  blocked: boolean;
  /** The text started to wait as a flagged one because of this check (it did not before). */
  newlyFlagged: boolean;
}

/**
 * Check the `instructions` text that waits for review with the server's definition guardrail, if one is selected. Only
 * the text that waits is checked (an approved text was reviewed), once: the result is kept with the text's hash and the
 * guardrail's version, so a refresh that finds the same text again asks nothing, and `all` (the selection was just
 * saved) checks again. The guardrail's findings are added to the findings the reviewer is shown (earlier ones of the
 * guardrail are replaced), and a block makes the text wait with reason `scan`, like a text the scan rates high: approving
 * it takes the admin level. A text the guardrail no longer blocks goes back to the reason it had (`new` or `changed`).
 * Nothing is checked, and `metadata` is returned as it is, when no guardrail is selected, the source is not reviewed, or
 * no text waits.
 */
export async function checkInstructionsWithGuardrail(input: {
  tenantDbName: string;
  tenantId: string;
  projectId?: string;
  serverKey: string;
  sourceType: McpSourceType;
  metadata: Metadata | undefined;
  /** Check again even when a result for this text and this guardrail is kept. */
  all?: boolean;
}): Promise<InstructionsGuardrailCheckResult> {
  const unchanged: InstructionsGuardrailCheckResult = { metadata: input.metadata ?? {}, blocked: false, newlyFlagged: false };
  const pending = getInstructionsReview(input.metadata);
  const selection = getDefinitionGuardrail(input.metadata);
  if (!pending || !isPinnedSource(input.sourceType)) return unchanged;
  if (!selection) {
    // The guardrail was taken off: what it said about the waiting text goes with it, and the text waits for the reason
    // the scan and the approved text give.
    if (!pending.findings.some((finding) => finding.rule.startsWith('guardrail:'))) return unchanged;
    const scanOnly = pending.findings.filter((finding) => !finding.rule.startsWith('guardrail:'));
    const reason = scanOnly.some((finding) => finding.severity === 'high')
      ? 'scan'
      : getApprovedInstructions(input.metadata) === undefined ? 'new' : 'changed';
    const metadata: Metadata = { ...(input.metadata ?? {}) };
    metadata.instructionsReview = {
      ...(input.metadata?.instructionsReview as Record<string, unknown>),
      reason,
      findings: scanOnly,
    };
    return { metadata, blocked: false, newlyFlagged: false };
  }

  const version = await guardrailVersion(input.tenantDbName, selection.guardrailKey, input.projectId);
  const earlier = selection.instructions;
  const kept = !input.all && earlier !== undefined && earlier.hash === pending.hash && earlier.version === version
    ? earlier
    : undefined;
  const result: McpInstructionsGuardrailCheck = kept ?? await (async () => {
    const outcome = await checkText(instructionsText(pending.text), 'instructions', { ...input, guardrailKey: selection.guardrailKey });
    return {
      hash: pending.hash,
      version,
      findings: outcome.findings,
      ...(outcome.blocked ? { blocked: true } : {}),
    };
  })();
  const blocked = result.blocked === true;

  const scanFindings = pending.findings.filter((finding) => !finding.rule.startsWith('guardrail:'));
  const scanHigh = scanFindings.some((finding) => finding.severity === 'high');
  const reason = blocked || scanHigh ? 'scan' : getApprovedInstructions(input.metadata) === undefined ? 'new' : 'changed';
  const metadata: Metadata = { ...(input.metadata ?? {}) };
  metadata.instructionsReview = {
    ...(input.metadata?.instructionsReview as Record<string, unknown>),
    reason,
    findings: [...scanFindings, ...result.findings],
  };
  metadata.definitionGuardrail = { ...(input.metadata?.definitionGuardrail as Record<string, unknown>), instructions: result };
  if (blocked && !kept) {
    logger.warn('Guardrail blocks the MCP server instructions that wait for review', {
      tenantId: input.tenantId,
      serverKey: input.serverKey,
      guardrailKey: selection.guardrailKey,
    });
  }
  return { metadata, blocked, newlyFlagged: reason === 'scan' && pending.reason !== 'scan' };
}
