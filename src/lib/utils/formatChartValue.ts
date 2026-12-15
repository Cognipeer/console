/**
 * Default number format of the charts (axis ticks and tooltips): thousands separators and at most two
 * decimals, so 256789 reads as 256,789 and 0.4567 as 0.46. Charts with their own unit (USD, ms, %)
 * pass their own `valueFormatter`; this is the fallback the theme installs for the rest.
 */
export function formatChartValue(value: unknown): string {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return '';
    return new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(value);
  }
  return value == null ? '' : String(value);
}
