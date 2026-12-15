/**
 * latestBatchTime: the redaction cursor moves only to an instant every cleared row's time reads back as exactly (ISO
 * 8601, as written); any other form leaves it where it was.
 */
import { describe, expect, it } from 'vitest';

import { latestBatchTime } from '@/lib/database/provider/retentionCursor';

describe('latestBatchTime', () => {
  it('returns the latest of ISO 8601 strings and dates', () => {
    expect(latestBatchTime(['2026-10-01T00:00:00.000Z', new Date('2026-10-03T00:00:00.000Z'), '2026-10-02T00:00:00.000Z'])
      ?.toISOString()).toBe('2026-10-03T00:00:00.000Z');
  });

  it('returns nothing for an empty batch or a value in another form', () => {
    expect(latestBatchTime([])).toBeUndefined();
    expect(latestBatchTime(['2026-10-01T00:00:00.000Z', '2026-10-02 00:00:00'])).toBeUndefined();
    expect(latestBatchTime(['2026-10-01T00:00:00Z'])).toBeUndefined();
    expect(latestBatchTime(['2026-10-01T00:00:00.000Z', null])).toBeUndefined();
    expect(latestBatchTime([1_790_000_000_000])).toBeUndefined();
    expect(latestBatchTime(['not a date'])).toBeUndefined();
  });
});
