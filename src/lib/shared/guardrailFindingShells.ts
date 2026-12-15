/**
 * What a guardrail evaluation log keeps of its findings once retention removes its content.
 *
 * A finding's `message` can quote the text that was checked (a webhook's reason, an LLM judge's explanation, a matched
 * word), and its `value` keeps the first characters of a matched value: both are content. The rest of a finding says
 * what was found and what happened (type, category, severity, action), which the evaluation history and its counts by
 * type and severity read. When the retention `content` class clears `findings`, the same batch first stores
 * `findingShellsOf(findings)` in `findingShells` (`RetentionRedactField.keepAs`), and the providers read the shells
 * back once the findings are gone.
 *
 * Leaf module, no imports: the providers' retention batches use it.
 */

/** Finding keys that hold no content: what was found, by which policy, and what was done. */
const FINDING_SHELL_KEYS = [
  'type', 'category', 'severity', 'action', 'block', 'family', 'hook', 'policyId', 'code', 'critical', 'confidence', 'path',
] as const;

/** Longest text value kept: a longer one is more likely a sentence than a label. */
const SHELL_TEXT_MAX = 120;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function keptScalar(value: unknown): value is string | number | boolean {
  if (typeof value === 'string') return value.length <= SHELL_TEXT_MAX;
  return typeof value === 'number' || typeof value === 'boolean';
}

function findingShellOf(finding: Record<string, unknown>): Record<string, unknown> {
  const shell: Record<string, unknown> = {};
  for (const key of FINDING_SHELL_KEYS) {
    if (keptScalar(finding[key])) shell[key] = finding[key];
  }
  const span = finding.span;
  if (isRecord(span) && typeof span.start === 'number' && typeof span.end === 'number') {
    shell.span = { start: span.start, end: span.end };
  }
  return shell;
}

/**
 * The findings without their content: one shell per finding object (a non-object element is dropped), holding only
 * the keys in `FINDING_SHELL_KEYS` (a text longer than `SHELL_TEXT_MAX` is dropped too) and the span offsets. Not an
 * array → `[]`.
 */
export function findingShellsOf(findings: unknown): Record<string, unknown>[] {
  if (!Array.isArray(findings)) return [];
  return findings.filter(isRecord).map(findingShellOf);
}

/**
 * The findings a reader gets: the stored findings while they are there, else the shells kept when retention cleared
 * them (each with an empty `message`, the field readers expect), else none.
 */
export function readFindings<T>(findings: T[] | null | undefined, shells: unknown): T[] {
  if (Array.isArray(findings)) return findings;
  if (!Array.isArray(shells)) return [];
  return shells.filter(isRecord).map((shell) => ({ message: '', ...shell }) as unknown as T);
}
