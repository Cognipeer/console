/**
 * How a knowledge base document's file is served: what may open in the browser (`inline`) and what is only ever a
 * download. A name and a type come from an upload, so nothing is echoed as it is: an unlisted type (HTML, SVG, XML,
 * anything unknown) is always an attachment, and every response is `nosniff` and sandboxed.
 */

const INLINE_TYPES = new Set([
  'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp',
  'application/pdf',
  'text/markdown', 'text/plain', 'text/csv', 'text/tab-separated-values',
  'application/json',
]);

const TYPE_BY_EXTENSION = new Map<string, string>([
  ['md', 'text/markdown'], ['markdown', 'text/markdown'], ['txt', 'text/plain'], ['log', 'text/plain'],
  ['csv', 'text/csv'], ['tsv', 'text/tab-separated-values'], ['json', 'application/json'], ['pdf', 'application/pdf'],
  ['png', 'image/png'], ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['gif', 'image/gif'], ['webp', 'image/webp'],
  ['avif', 'image/avif'], ['bmp', 'image/bmp'],
]);

const WELL_FORMED = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;

/** The type to serve: the stored one when well formed (and not the generic fallback), else the one the extension says. */
export function documentMimeType(fileName: string, declared: string | undefined): string {
  const type = (declared ?? '').split(';')[0]!.trim().toLowerCase();
  if (WELL_FORMED.test(type) && type !== 'application/octet-stream') return type;
  const extension = /\.([a-z0-9]+)$/i.exec(fileName)?.[1]?.toLowerCase() ?? '';
  return TYPE_BY_EXTENSION.get(extension) ?? 'application/octet-stream';
}

export function documentServing(
  fileName: string,
  declared: string | undefined,
  requested: 'inline' | 'attachment',
): { mimeType: string; disposition: 'inline' | 'attachment' } {
  const mimeType = documentMimeType(fileName, declared);
  return { mimeType, disposition: requested === 'inline' && INLINE_TYPES.has(mimeType) ? 'inline' : 'attachment' };
}

/** A `Content-Disposition` value: an ASCII fallback plus the RFC 5987 name, with nothing that can split the header. */
export function documentContentDisposition(disposition: 'inline' | 'attachment', fileName: string): string {
  // by code point (a cut surrogate pair makes encodeURIComponent throw), lone surrogates dropped
  const clean = Array.from((fileName || 'document').replace(/[\r\n"\\/]+/g, '_'))
    .filter((char) => { const c = char.codePointAt(0)!; return char.length > 1 || c < 0xd800 || c > 0xdfff; })
    .slice(0, 200)
    .join('');
  const ascii = clean.replace(/[^\x20-\x7e]/g, '_');
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(clean)}`;
}
