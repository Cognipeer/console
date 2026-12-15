/**
 * The cursor of a redaction batch (RetentionBatchCursor): the latest time among the rows it cleared. Only values that
 * read back as the same instant in ISO 8601 move it: that is what the providers write, and what Postgres returns for a
 * timestamptz. SQLite compares the time field as text, so a value in another form could sort apart from the instant it
 * names, and the batch then leaves the cursor where it was (the run stays correct, it only reads more).
 */
export function latestBatchTime(values: readonly unknown[]): Date | undefined {
  let latest: Date | undefined;
  for (const value of values) {
    const text = value instanceof Date ? value.toISOString() : typeof value === 'string' ? value : null;
    if (text === null) return undefined;
    const time = new Date(text);
    if (Number.isNaN(time.getTime()) || time.toISOString() !== text) return undefined;
    if (!latest || time > latest) latest = time;
  }
  return latest;
}
