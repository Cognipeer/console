/**
 * The content-free skeleton of a traced event's sections, and the part of its
 * error that is not content: what is left of a step once retention removes
 * its content ("the trace stays, the data goes").
 *
 * An event's payload is `sections`, `metadata` and `error`. When the retention
 * `content` class clears them, the same batch first stores `shellsOf(sections)`
 * in `sectionShells` and `errorTypeOf(error)` in `errorType`
 * (`RetentionRedactField.keepAs`), and the providers read those back once the
 * payload is gone, so the timeline still shows each step's kind, actor, tool
 * and human decision. The SQL providers also fill both on write. While the
 * payload is there, MongoDB derives the same shells with the projection built
 * from `SECTION_SHELL_PROJECTION`, and the SQL providers return the full sections.
 *
 * Leaf module (it imports only the guardrail finding shells, another leaf): the
 * providers' retention batches use it, and so may the Mongo → Postgres copier.
 */

import { findingShellsOf } from './guardrailFindingShells';

/** Section keys a timeline reads (kind, who ran the step, which tool, the request side). */
const SHELL_KEYS = ['kind', 'role', 'label', 'tool', 'toolName', 'name', 'direction'] as const;

/** Keys of a `metadata` section's `data` that say who decided a human step (approval, question). */
const SHELL_DATA_KEYS = ['approvalId', 'questionId', 'decision', 'status', 'decidedBy', 'answeredBy'] as const;

/**
 * The same fields as a MongoDB projection (`sections.<path>`), for the event
 * summary read: what MongoDB returns for it is what `shellsOf` keeps.
 */
export const SECTION_SHELL_PROJECTION: Readonly<Record<string, 1>> = Object.fromEntries([
  ...SHELL_KEYS.map((key) => [`sections.${key}`, 1]),
  ['sections.tools.name', 1],
  ...SHELL_DATA_KEYS.map((key) => [`sections.data.${key}`, 1]),
]);

type Scalar = string | number | boolean;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Only scalars survive: a key that holds an object or array could carry content. */
function scalar(value: unknown): value is Scalar {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function shellOf(section: Record<string, unknown>): Record<string, unknown> {
  const shell: Record<string, unknown> = {};
  for (const key of SHELL_KEYS) {
    if (scalar(section[key])) shell[key] = section[key];
  }
  if (Array.isArray(section.tools)) {
    shell.tools = section.tools
      .filter((tool): tool is Record<string, unknown> => isRecord(tool) && typeof tool.name === 'string')
      .map((tool) => ({ name: tool.name }));
  }
  if (isRecord(section.data)) {
    const data: Record<string, unknown> = {};
    for (const key of SHELL_DATA_KEYS) {
      if (scalar(section.data[key])) data[key] = section.data[key];
    }
    if (Object.keys(data).length > 0) shell.data = data;
  }
  return shell;
}

/**
 * The sections without their content: one shell per section object (a
 * non-object element is dropped, as a MongoDB projection drops it), holding
 * only the keys in `SECTION_SHELL_PROJECTION`. Not an array → `[]`.
 */
export function shellsOf(sections: unknown): Record<string, unknown>[] {
  if (!Array.isArray(sections)) return [];
  return sections.filter(isRecord).map(shellOf);
}

/** Longest error type kept on the metadata row; a longer value is likely a message, not a type. */
const ERROR_TYPE_MAX = 120;

/** The error's type or code (`error.type ?? error.code`), never its message. */
export function errorTypeOf(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined;
  const value = error.type ?? error.code;
  if (!scalar(value) || typeof value === 'boolean') return undefined;
  const text = String(value).trim();
  return text.length > 0 && text.length <= ERROR_TYPE_MAX ? text : undefined;
}

/** The derivations a retention redaction can keep (`RetentionRedactField.keepAs.derive`), on parsed values. */
export const RETENTION_KEEP_DERIVATIONS = {
  sectionShells: shellsOf,
  errorType: errorTypeOf,
  // A guardrail evaluation's findings without their messages (./guardrailFindingShells).
  findingShells: findingShellsOf,
} as const satisfies Record<string, (value: unknown) => unknown>;
