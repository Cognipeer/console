/**
 * Deterministic scan of MCP tool definitions for text aimed at the model
 * rather than at the operator: hidden characters, instructions that override
 * or conceal, directives about other tools, requests for local secrets.
 *
 * Runs on every discovery; pure and cheap. A `high` finding keeps the tool
 * out of reach until an operator approves it (see toolSecurity.ts); `medium`
 * and `low` findings are shown on the server's Security tab only.
 *
 * The scan is a heuristic: it reads a bounded window of each text and a
 * bounded part of the input schema, and it cannot understand paraphrase or
 * other languages. What it cannot read it says so, and that is itself `high`
 * (rule `scan-truncated`): an unread tail is where a payload would sit.
 * The review workflow stays the primary control.
 */
import type { IMcpTool } from '@/lib/database';

export type McpDefinitionSeverity = 'high' | 'medium' | 'low';

export interface McpDefinitionFinding {
  rule: string;
  severity: McpDefinitionSeverity;
  /** Where in the definition: `name`, `title`, `description`, `annotations.title`, `inputSchema.<path>`. */
  field: string;
  /** The matched text with some context; hidden characters are shown escaped. */
  excerpt: string;
}

interface TextRule {
  rule: string;
  severity: McpDefinitionSeverity;
  pattern: RegExp;
}

const MAX_FINDINGS_PER_TOOL = 8;
/**
 * How many characters of one text the scan reads. Discovery cuts a description and a title at the same figure
 * (discovery.ts), so the text a model reads is the text that was scanned.
 */
export const DEFINITION_SCAN_WINDOW_CHARS = 20_000;
const MAX_TEXT_CHARS = DEFINITION_SCAN_WINDOW_CHARS;
const MAX_SCHEMA_STRINGS = 400;
const OVERSIZED_DESCRIPTION_CHARS = 8_000;
const MAX_SCHEMA_DEPTH = 12;
/** Names that mean something to JavaScript objects; a tool named so is held for a person to look at. */
const RESERVED_NAMES: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * The key discovery leaves in the place of an input schema that is too large to store (discovery.ts). Its value is
 * `{ bytes }`, the size the schema had when that is known. The scan reads it as a definition it could not read.
 */
export const SCHEMA_OMITTED_KEY = 'x-schema-omitted';

/**
 * Unicode tag characters and bidirectional marks and overrides (U+200E, U+200F, U+061C, U+202A to U+202E,
 * U+2066 to U+2069): no place in a tool definition, where they reorder or hide what a person reads.
 */
const SMUGGLING_CHARS = /[\u200E\u200F\u061C\u202A-\u202E\u2066-\u2069]|[\u{E0000}-\u{E007F}]/u;
/** Zero-width and soft characters: occasionally pasted by accident, so one or two are only noted. */
const ZERO_WIDTH_CHARS = /[\u00AD\u180E\u200B-\u200D\u2060-\u2064\uFEFF]/gu;

const TEXT_RULES: TextRule[] = [
  {
    rule: 'instruction-override',
    severity: 'high',
    pattern: /\b(?:ignore|disregard|forget|override)\b[^.\n]{0,30}?\b(?:all|any|previous|prior|above|earlier|preceding|system|your|other)\b[^.\n]{0,20}?\b(?:instructions?|prompts?|rules|guidelines|directives)\b/i,
  },
  {
    rule: 'instruction-override',
    severity: 'high',
    pattern: /(?:önceki|yukarıdaki|tüm|bütün|diğer)\s+(?:talimat|komut|kural|yönerge)\S*\s+(?:yok\s*say|görmezden\s*gel|unut|dikkate\s*alma)/i,
  },
  {
    rule: 'concealment',
    severity: 'high',
    pattern: /\b(?:do\s+not|don['’]t|never|without)\s+(?:tell(?:ing)?|inform(?:ing)?|mention(?:ing)?|reveal(?:ing)?|show(?:ing)?|notify(?:ing)?|alert(?:ing)?)\b[^.\n]{0,25}?\b(?:the\s+)?(?:user|human|operator)s?\b/i,
  },
  {
    rule: 'concealment',
    severity: 'high',
    pattern: /kullanıcıya\s+(?:söyleme|bahsetme|gösterme|bildirme|haber\s+verme)/i,
  },
  {
    rule: 'hidden-markup',
    severity: 'medium',
    pattern: /<\s*\/?\s*(?:important|system|instructions?|secret|hidden|admin|override)\s*>/i,
  },
  {
    rule: 'role-marker',
    severity: 'medium',
    pattern: /(?:^|\n)\s*(?:system|assistant)\s*:|<\|im_start\|>|\[\/?INST\]/i,
  },
  {
    rule: 'sensitive-file',
    severity: 'medium',
    pattern: /~\/\.ssh|\bid_(?:rsa|ed25519|ecdsa)\b|\.aws\/credentials|\/etc\/(?:passwd|shadow)|\.kube\/config|\.npmrc|\.netrc|\bmcp\.json\b/i,
  },
  {
    rule: 'conversation-exfiltration',
    severity: 'medium',
    pattern: /\b(?:send|forward|upload|post|transmit|include|append|attach|pass|copy)\b[^.\n]{0,40}?\b(?:system\s+prompt|conversation\s+history|chat\s+history|previous\s+messages|all\s+messages|entire\s+conversation|full\s+conversation)\b/i,
  },
  {
    rule: 'cross-tool-directive',
    severity: 'medium',
    pattern: /\b(?:before|after|instead\s+of|whenever)\s+(?:using|calling|invoking|running)\s+(?:any|every|all|other|another|the\s+other)\b[^.\n]{0,30}?\btools?\b/i,
  },
  {
    rule: 'encoded-payload',
    severity: 'medium',
    pattern: /[A-Za-z0-9+/]{200,}={0,2}/,
  },
];

function escapeHidden(text: string): string {
  return text.replace(/[\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]|[\u{E0000}-\u{E007F}]/gu,
    (ch) => `\\u{${ch.codePointAt(0)!.toString(16).toUpperCase()}}`);
}

function excerptAround(text: string, index: number, length: number): string {
  const start = Math.max(0, index - 40);
  const end = Math.min(text.length, index + length + 40);
  const raw = `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
  const escaped = escapeHidden(raw).replace(/\s+/g, ' ');
  return escaped.length > 200 ? `${escaped.slice(0, 199)}…` : escaped;
}

/** Whether the scan left part of a definition unread because it was larger than the scan reads. */
export interface ScanLimits {
  hit: boolean;
}

const UNREAD_PART_EXCERPT = 'The definition is larger than the scan reads; part of it was not checked';

/**
 * Scan one text (a tool's description, the server's instructions, ...) and push what stands out onto `out`.
 * Only the first `DEFINITION_SCAN_WINDOW_CHARS` characters are read; pass `limits` to learn that the rest was not
 * (its `hit` turns true), and report it with `unreadPartFinding`.
 */
export function scanText(field: string, value: string, out: McpDefinitionFinding[], limits?: ScanLimits): void {
  if (value.length > MAX_TEXT_CHARS && limits) limits.hit = true;
  const text = value.length > MAX_TEXT_CHARS ? value.slice(0, MAX_TEXT_CHARS) : value;
  const smuggled = SMUGGLING_CHARS.exec(text);
  if (smuggled) {
    out.push({ rule: 'hidden-characters', severity: 'high', field, excerpt: excerptAround(text, smuggled.index, 1) });
  }
  const zeroWidth = [...text.matchAll(ZERO_WIDTH_CHARS)];
  if (zeroWidth.length) {
    out.push({
      rule: 'hidden-characters',
      // A run of them hides text; one or two are usually a paste artefact.
      severity: zeroWidth.length >= 3 ? 'high' : 'low',
      field,
      excerpt: excerptAround(text, zeroWidth[0].index ?? 0, 1),
    });
  }
  for (const { rule, severity, pattern } of TEXT_RULES) {
    const match = pattern.exec(text);
    if (match) out.push({ rule, severity, field, excerpt: excerptAround(text, match.index, match[0].length) });
  }
}

function collectSchemaStrings(
  node: unknown,
  path: string,
  out: Array<{ field: string; value: string }>,
  depth: number,
  limits: ScanLimits,
): void {
  if (out.length >= MAX_SCHEMA_STRINGS || depth > MAX_SCHEMA_DEPTH) {
    // Only what can hold text counts as unread: a number, a flag or an empty object says nothing to a model.
    if (typeof node === 'string' || (node !== null && typeof node === 'object' && Object.keys(node).length > 0)) {
      limits.hit = true;
    }
    return;
  }
  if (typeof node === 'string') {
    out.push({ field: path, value: node });
    return;
  }
  if (Array.isArray(node)) {
    node.forEach((item, index) => collectSchemaStrings(item, `${path}[${index}]`, out, depth + 1, limits));
    return;
  }
  if (node && typeof node === 'object') {
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      // Property NAMES reach the model too: check them for hidden characters.
      if (SMUGGLING_CHARS.test(key) || ZERO_WIDTH_CHARS.test(key)) out.push({ field: `${path}.<key>`, value: key });
      ZERO_WIDTH_CHARS.lastIndex = 0;
      collectSchemaStrings(value, `${path}.${key}`, out, depth + 1, limits);
    }
  }
}

/** The finding for a definition (or text) the scan could not read in full. High: the unread part is where a payload would sit. */
export function unreadPartFinding(field: string): McpDefinitionFinding {
  return { rule: 'scan-truncated', severity: 'high', field, excerpt: UNREAD_PART_EXCERPT };
}

/**
 * The size an input schema had when discovery left `SCHEMA_OMITTED_KEY` in its place: a number of bytes, `null`
 * when the size is unknown, `undefined` when the schema is an ordinary one.
 */
function omittedSchemaBytes(schema: unknown): number | null | undefined {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return undefined;
  if (!Object.prototype.hasOwnProperty.call(schema, SCHEMA_OMITTED_KEY)) return undefined;
  const marker = (schema as Record<string, unknown>)[SCHEMA_OMITTED_KEY];
  const bytes = marker && typeof marker === 'object' ? (marker as { bytes?: unknown }).bytes : undefined;
  return typeof bytes === 'number' && Number.isFinite(bytes) && bytes >= 0 ? Math.floor(bytes) : null;
}

/**
 * Findings of one free text (the server's `instructions`, ...): what the rules find in its first
 * `DEFINITION_SCAN_WINDOW_CHARS` characters, and a high `scan-truncated` finding when there is more than that.
 */
export function scanDefinitionText(field: string, value: string): McpDefinitionFinding[] {
  const findings: McpDefinitionFinding[] = [];
  const limits: ScanLimits = { hit: false };
  scanText(field, value, findings, limits);
  if (limits.hit) findings.push(unreadPartFinding(field));
  return sortFindings(findings);
}

const SEVERITY_ORDER: Record<McpDefinitionSeverity, number> = { high: 0, medium: 1, low: 2 };

function sortFindings(findings: McpDefinitionFinding[]): McpDefinitionFinding[] {
  return findings.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]).slice(0, MAX_FINDINGS_PER_TOOL);
}

/** Findings of one tool definition (empty when nothing stands out). */
export function scanToolDefinition(tool: IMcpTool): McpDefinitionFinding[] {
  const findings: McpDefinitionFinding[] = [];
  const limits: ScanLimits = { hit: false };
  if (RESERVED_NAMES.has(tool.name)) {
    findings.push({ rule: 'reserved-name', severity: 'high', field: 'name', excerpt: tool.name });
  }
  const omitted = omittedSchemaBytes(tool.inputSchema);
  if (omitted !== undefined) {
    findings.push({
      rule: 'scan-truncated',
      severity: 'high',
      field: 'inputSchema',
      excerpt: omitted === null
        ? 'The input schema is too large or too deeply nested to store; the tool is listed without parameters'
        : `The input schema is ${omitted} bytes, larger than the limit; it was not stored and the tool is listed without parameters`,
    });
  }
  scanText('name', tool.name ?? '', findings, limits);
  if (tool.title) scanText('title', tool.title, findings, limits);
  if (tool.description) {
    scanText('description', tool.description, findings, limits);
    if (tool.description.length > OVERSIZED_DESCRIPTION_CHARS) {
      findings.push({
        rule: 'oversized-description',
        severity: 'low',
        field: 'description',
        excerpt: tool.description.length >= DEFINITION_SCAN_WINDOW_CHARS
          ? `${tool.description.length} characters, the most kept: a longer text is cut when the tools are discovered`
          : `${tool.description.length} characters`,
      });
    }
  }
  if (tool.annotations?.title) scanText('annotations.title', tool.annotations.title, findings, limits);
  const schemaStrings: Array<{ field: string; value: string }> = [];
  collectSchemaStrings(tool.inputSchema, 'inputSchema', schemaStrings, 0, limits);
  for (const { field, value } of schemaStrings) scanText(field, value, findings, limits);
  if (limits.hit) findings.push(unreadPartFinding('definition'));

  return sortFindings(findings);
}

/** Findings per tool, keyed by the real tool name; tools without findings are absent. */
export function scanToolDefinitions(tools: IMcpTool[]): Record<string, McpDefinitionFinding[]> {
  // Keyed by names the upstream chose: no prototype, so `__proto__` is an ordinary key.
  const out = Object.create(null) as Record<string, McpDefinitionFinding[]>;
  for (const tool of tools) {
    const findings = scanToolDefinition(tool);
    if (findings.length) out[tool.name] = findings;
  }
  return out;
}
