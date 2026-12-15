import { describe, expect, it } from 'vitest';
import { documentContentDisposition, documentMimeType, documentServing } from '@/lib/services/rag/ragDocumentServe';

describe('documentServing', () => {
  it('opens Markdown, text, PDF and raster images inline', () => {
    expect(documentServing('a.md', 'text/markdown', 'inline')).toEqual({ mimeType: 'text/markdown', disposition: 'inline' });
    expect(documentServing('a.pdf', 'application/pdf', 'inline').disposition).toBe('inline');
    expect(documentServing('a.png', 'image/png', 'inline').disposition).toBe('inline');
    expect(documentServing('a.csv', undefined, 'inline')).toEqual({ mimeType: 'text/csv', disposition: 'inline' });
  });

  it('reads the type from the extension when the stored one is missing or generic', () => {
    expect(documentMimeType('notes.md', 'application/octet-stream')).toBe('text/markdown');
    expect(documentMimeType('notes.unknown', undefined)).toBe('application/octet-stream');
    expect(documentMimeType('x.md', 'not a mime')).toBe('text/markdown');
  });

  it('does not read prototype keys as extensions', () => {
    expect(documentMimeType('document.constructor', undefined)).toBe('application/octet-stream');
    expect(documentMimeType('a.__proto__', undefined)).toBe('application/octet-stream');
  });

  it('never opens HTML, SVG or an unknown type inline', () => {
    expect(documentServing('a.html', 'text/html; charset=utf-8', 'inline').disposition).toBe('attachment');
    expect(documentServing('a.svg', 'image/svg+xml', 'inline').disposition).toBe('attachment');
    expect(documentServing('a.bin', 'application/octet-stream', 'inline').disposition).toBe('attachment');
  });

  it('an attachment is asked for, an attachment it is', () => {
    expect(documentServing('a.md', 'text/markdown', 'attachment').disposition).toBe('attachment');
  });
});

describe('documentContentDisposition', () => {
  it('cuts by code point: a name that splits a surrogate pair does not throw', () => {
    const header = documentContentDisposition('attachment', `${'a'.repeat(199)}😀.pdf`);
    expect(header).toContain("filename*=UTF-8''");
    expect(() => decodeURIComponent(header.split("filename*=UTF-8''")[1]!)).not.toThrow();
    expect(() => documentContentDisposition('inline', `x\ud83dy.pdf`)).not.toThrow();
  });

  it('keeps the header intact for a hostile name and carries the real name', () => {
    const header = documentContentDisposition('attachment', 'Seyahat "Politikası"\r\nX: y.md');
    expect(header).not.toMatch(/[\r\n]/);
    expect(header).toContain('filename*=UTF-8\'\'');
    expect(decodeURIComponent(header.split("filename*=UTF-8''")[1]!)).toBe('Seyahat _Politikası_X: y.md');
  });
});
