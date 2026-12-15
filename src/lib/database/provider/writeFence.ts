/**
 * Two stored timestamps (a Date, ISO text, or missing) name the same instant. Two missing ones do too; an unreadable
 * one never matches. Used by fenced writes ("not written since it was read"), whatever text form a provider keeps.
 */
export function sameInstant(a: unknown, b: unknown): boolean {
  const time = (value: unknown): number | null => {
    if (value === null || value === undefined || value === '') return null;
    return new Date(value as string | number | Date).getTime();
  };
  const x = time(a);
  const y = time(b);
  if (x === null || y === null) return x === y;
  return Number.isFinite(x) && x === y;
}

/**
 * The `updatedAt` of a write that replaces `previous`: now, but always after `previous`, so two writes within one
 * millisecond (or under a clock that lags) never leave the same value. A fenced write ("not written since it was
 * read") relies on every write changing it.
 */
export function nextWriteTime(previous: unknown): Date {
  const before = previous === null || previous === undefined || previous === ''
    ? Number.NaN
    : new Date(previous as string | number | Date).getTime();
  return new Date(Number.isFinite(before) ? Math.max(Date.now(), before + 1) : Date.now());
}
