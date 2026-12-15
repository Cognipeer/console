/**
 * The guide to a Knowledge Engine module's filterable metadata keys (IRagModule.fieldGuide): what a table import
 * knows about each key it writes (column name, type, the values of a list column, a description), and the one
 * sentence agents and MCP clients are told about the keys they may filter on.
 */

import type { IRagFieldGuideEntry } from '@/lib/database';
import { TABLE_ENUM_MAX_VALUES, isFilterRole, type TableSchemaInput } from './tableSchema';
import type { TableRecord } from './tableRecords';

/** Keys a module's guide keeps at most: the filterable keys of a few tables. */
const MAX_GUIDE_KEYS = 100;
/** Characters of the whole filter description at most, so a tool definition stays small. */
const MAX_DESCRIPTION_CHARS = 2_000;

/** What a table's filterable columns are, from its schema and the values its records hold. */
export function tableFieldGuide(schema: TableSchemaInput, records: TableRecord[]): Record<string, IRagFieldGuideEntry> {
  const guide: Record<string, IRagFieldGuideEntry> = {};
  for (const column of schema.columns) {
    if (!isFilterRole(column.role)) continue;
    const entry: IRagFieldGuideEntry = { label: column.name, type: column.type };
    if (column.description) entry.description = column.description;
    if (column.type === 'enum') {
      const values = new Set<string>();
      for (const record of records) {
        const value = record.filters[column.field];
        if (value !== undefined) values.add(String(value));
        if (values.size > TABLE_ENUM_MAX_VALUES) break;
      }
      // More values than a list may have: told as text rather than as a list that is not the whole.
      if (values.size <= TABLE_ENUM_MAX_VALUES) entry.values = [...values].sort((a, b) => a.localeCompare(b, 'tr'));
      else entry.type = 'text';
    }
    guide[column.field] = entry;
  }
  return guide;
}

/** A module's guide with a table's entries written over it (the newest import names a key last). */
export function mergeFieldGuide(
  current: Record<string, IRagFieldGuideEntry> | undefined,
  update: Record<string, IRagFieldGuideEntry>,
): Record<string, IRagFieldGuideEntry> {
  const merged: Record<string, IRagFieldGuideEntry> = { ...(current ?? {}) };
  for (const [key, entry] of Object.entries(update)) {
    delete merged[key];
    merged[key] = entry;
  }
  const keys = Object.keys(merged);
  // Oldest entries go first when there are too many.
  for (const key of keys.slice(0, Math.max(0, keys.length - MAX_GUIDE_KEYS))) delete merged[key];
  return merged;
}

/**
 * The guide a description may be built from. A module with document access control gives a description that is shared
 * by every caller, whatever they may read, so it names the keys, their types and labels but no value taken from the
 * records (a list column reads as text). A module without access control keeps the values.
 */
export function describableFieldGuide(
  ragModule: { access?: { enabled?: boolean } | null; fieldGuide?: Record<string, IRagFieldGuideEntry> | null },
): Record<string, IRagFieldGuideEntry> | undefined {
  const guide = ragModule.fieldGuide ?? undefined;
  if (!guide || ragModule.access?.enabled !== true) return guide;
  return Object.fromEntries(Object.entries(guide).map(([key, entry]) => {
    const withoutValues = { ...entry };
    delete withoutValues.values;
    return [key, withoutValues];
  }));
}

function typeHint(entry: IRagFieldGuideEntry): string | undefined {
  switch (entry.type) {
    case 'number':
      return 'number';
    case 'date':
      return 'date as YYYY-MM-DD';
    case 'boolean':
      return 'true or false';
    case 'enum':
      return entry.values && entry.values.length > 0 ? `one of: ${entry.values.join(', ')}` : 'text';
    case 'text':
      return 'text';
    default:
      return undefined;
  }
}

/**
 * The filterable keys as an agent is told them: each key, and what the guide knows of it
 * ("fiyat_tl (number; Fiyat (TL))", "kategori (one of: Kablo, Kulaklık)"). Keys without an entry are named alone.
 */
export function describeFilterFields(
  filterableFields: string[],
  guide: Record<string, IRagFieldGuideEntry> | undefined,
): string {
  const described = filterableFields.map((key) => {
    const entry = guide?.[key];
    if (!entry) return key;
    const notes = [typeHint(entry)];
    if (entry.label && entry.label !== key) notes.push(entry.label);
    if (entry.description) notes.push(entry.description);
    const text = notes.filter(Boolean).join('; ');
    return text ? `${key} (${text})` : key;
  });
  let out = '';
  for (const item of described) {
    const next = out ? `${out}, ${item}` : item;
    if (next.length > MAX_DESCRIPTION_CHARS) return `${out}, …`;
    out = next;
  }
  return out;
}
