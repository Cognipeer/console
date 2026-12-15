/**
 * How many pages a document has, for the credit hold of a call paid by the pages it reads. The call itself is settled at
 * the pages the provider reports; this only sizes the hold taken before it, so it errs on the high side.
 *
 * - PDF: the page tree's `/Count` (the largest one: the root's) and the page objects (`/Type /Page`) found in the file;
 *   a PDF whose page objects sit in compressed object streams shows neither, so it is estimated from its size (one page
 *   per 50 KB, rounded up).
 * - TIFF: its image directories (a multi-page TIFF is one per page).
 * - Any other document (PNG, JPEG, BMP, ...): one page.
 * Always clamped to [1, MAX_ESTIMATED_PAGES].
 */

/** The most pages a hold is sized for (Azure Document Intelligence reads at most 2000 pages of a document). */
export const MAX_ESTIMATED_PAGES = 2000;
/** A PDF larger than this is not scanned: it is sized from its length. */
const MAX_SCAN_BYTES = 64 * 1024 * 1024;
/** One page per this many bytes, for a PDF whose pages cannot be counted. */
const BYTES_PER_PAGE = 50_000;

const clampPages = (pages: number): number => Math.min(MAX_ESTIMATED_PAGES, Math.max(1, Math.ceil(pages)));

/** True for a PDF: the `%PDF-` marker within the first KB. */
export function isPdfDocument(data: Uint8Array): boolean {
  const head = Buffer.from(data.buffer, data.byteOffset, Math.min(data.byteLength, 1024)).toString('latin1');
  return head.includes('%PDF-');
}

function pdfPages(data: Buffer): number {
  const sizeEstimate = clampPages(data.byteLength / BYTES_PER_PAGE);
  if (data.byteLength > MAX_SCAN_BYTES) return sizeEstimate;
  const text = data.toString('latin1');
  // The page tree nodes: the root's /Count is the whole document's, so the largest one wins.
  let counted = 0;
  for (const match of text.matchAll(/\/Type\s*\/Pages\b[^>]{0,2000}?\/Count\s+(\d{1,6})|\/Count\s+(\d{1,6})[^>]{0,2000}?\/Type\s*\/Pages\b/g)) {
    counted = Math.max(counted, Number(match[1] ?? match[2]));
  }
  // The page objects themselves (not `/Pages`, not `/Parent`-only references).
  const objects = text.match(/\/Type\s*\/Page(?![A-Za-z])/g)?.length ?? 0;
  const pages = Math.max(counted, objects);
  return pages > 0 ? clampPages(pages) : sizeEstimate;
}

function tiffPages(data: Buffer): number {
  const little = data[0] === 0x49 && data[1] === 0x49;
  const big = data[0] === 0x4d && data[1] === 0x4d;
  if (!little && !big) return 1;
  const u16 = (offset: number) => (little ? data.readUInt16LE(offset) : data.readUInt16BE(offset));
  const u32 = (offset: number) => (little ? data.readUInt32LE(offset) : data.readUInt32BE(offset));
  if (data.byteLength < 8 || u16(2) !== 42) return 1;
  let pages = 0;
  let offset = u32(4);
  // Bounded walk: a malformed (looping) chain of directories cannot keep it going.
  while (offset > 0 && offset + 2 <= data.byteLength && pages < MAX_ESTIMATED_PAGES) {
    pages += 1;
    const entries = u16(offset);
    const next = offset + 2 + entries * 12;
    if (next + 4 > data.byteLength) break;
    offset = u32(next);
  }
  return clampPages(pages);
}

/** The pages a document is expected to hold (at least 1, at most MAX_ESTIMATED_PAGES). */
export function estimateDocumentPages(data: Buffer): number {
  if (data.byteLength === 0) return 1;
  if (isPdfDocument(data)) return pdfPages(data);
  return tiffPages(data);
}
