import { describe, expect, it } from 'vitest';
import { csvCell } from '@/lib/utils/csvCell';

describe('csvCell', () => {
  it('prefixes cells a spreadsheet would run as a formula', () => {
    for (const lead of ['=', '+', '-', '@', '\t', '\r']) {
      const out = csvCell(`${lead}SUM(A1)`);
      expect(out.replace(/^"/, '').startsWith("'")).toBe(true);
    }
    expect(csvCell('=1+1')).toBe("'=1+1");
    expect(csvCell('@cmd|x')).toBe("'@cmd|x");
  });

  it('leaves ordinary cells alone and quotes separators, quotes and line breaks', () => {
    expect(csvCell('plain')).toBe('plain');
    expect(csvCell(42)).toBe('42');
    expect(csvCell(null)).toBe('');
    expect(csvCell(undefined)).toBe('');
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('l1\nl2')).toBe('"l1\nl2"');
  });

  it('can always quote, after neutralising', () => {
    expect(csvCell('plain', { alwaysQuote: true })).toBe('"plain"');
    expect(csvCell('=HYPERLINK("x")', { alwaysQuote: true })).toBe('"\'=HYPERLINK(""x"")"');
    expect(csvCell(undefined, { alwaysQuote: true })).toBe('""');
  });
});
