/**
 * Field-level coverage of the retention registry: for every engine target with a content phase, each text or JSON
 * column of its table is declared, either as content (cleared at the content days) or in the target's `keeps` (what
 * stays). A new column in neither is reported, so content cannot slip past the redaction unnoticed. Ids, keys and
 * timestamps (`id`, `…Id`, `…Key`, `…At`) are structural and need no entry; numbers are never content.
 *
 * The reference is the migrated SQLite tenant schema: the Postgres tables mirror it, and MongoDB documents carry the
 * same field names.
 */
import type Database from 'better-sqlite3';

import { REDACTED_AT_COLUMN } from '@/lib/database/provider/retentionStamp';
import type { RetentionTarget } from '@/lib/retention/targets';

const STRUCTURAL = /^(id|_id)$|Id$|Key$|At$/;

/** The content fields of a target: what its redact phases clear. */
export function contentFieldsOf(target: RetentionTarget): string[] {
  return target.phases.filter((phase) => phase.action === 'redact').flatMap((phase) => (phase.fields ?? []).map((f) => f.field));
}

/** One line per problem, `<target id>: <problem>`; empty when every content target is fully declared. */
export function fieldCoverageIssues(db: Database.Database, targets: readonly RetentionTarget[]): string[] {
  const issues: string[] = [];
  for (const target of targets) {
    const content = contentFieldsOf(target);
    if (content.length === 0) continue;
    const columns = db.prepare(`PRAGMA table_info(${target.collection})`).all() as Array<{ name: string; type: string }>;
    if (columns.length === 0) {
      issues.push(`${target.id}: table ${target.collection} does not exist`);
      continue;
    }
    const names = new Set(columns.map((column) => column.name));
    const keeps = target.keeps ?? [];
    for (const field of [...content, ...keeps]) {
      if (!names.has(field)) issues.push(`${target.id}: declares ${field}, which ${target.collection} does not have`);
    }
    for (const field of keeps) {
      if (content.includes(field)) issues.push(`${target.id}: ${field} is declared both content and kept`);
    }
    const declared = new Set([...content, ...keeps, REDACTED_AT_COLUMN]);
    for (const column of columns) {
      if (column.type.toUpperCase() !== 'TEXT' || STRUCTURAL.test(column.name) || declared.has(column.name)) continue;
      issues.push(`${target.id}: ${column.name} is neither content nor kept`);
    }
  }
  return issues;
}
