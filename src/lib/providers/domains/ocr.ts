import type { ModelRuntimeConfig } from './model';

export type OcrDocumentSource =
  | { kind: 'bytes'; data: Buffer; contentType?: string; fileName?: string }
  | { kind: 'url'; url: string; contentType?: string };

export type OcrFeature =
  | 'text'
  | 'tables'
  | 'kv_pairs'
  | 'layout'
  | 'reading_order'
  | 'handwriting';

export interface OcrExtractInput {
  document: OcrDocumentSource;
  /** Restrict extraction to these 1-based page numbers (when supported). */
  pages?: number[];
  /** ISO language hint (e.g. "tr", "en"). */
  language?: string;
  /** Requested feature set. Providers may ignore unsupported features. */
  features?: OcrFeature[];
  /** Free-text instruction to a VLM mode (ignored by native OCR providers). */
  prompt?: string;
  /** Max PDF pages to rasterize for VLM OCR; 0/undefined = unlimited. */
  pdfMaxPages?: number;
  extra?: Record<string, unknown>;
}

export interface OcrBoundingBox {
  /** Normalized to [0,1] when source dimensions are known; else absolute pixel coords. */
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface OcrBlock {
  type: 'paragraph' | 'line' | 'word' | 'table' | 'figure' | 'kv' | 'other';
  text: string;
  bbox?: OcrBoundingBox;
  confidence?: number;
}

export interface OcrPageResult {
  pageNumber: number;
  text: string;
  blocks?: OcrBlock[];
  language?: string;
  width?: number;
  height?: number;
  /** The page's reply was cut off at the output limit (VLM extraction): its text is partial. */
  truncated?: boolean;
}

export interface OcrTableCell {
  rowIndex: number;
  colIndex: number;
  rowSpan?: number;
  colSpan?: number;
  text: string;
}

export interface OcrTable {
  pageNumber?: number;
  rows: number;
  cols: number;
  cells: OcrTableCell[];
}

export interface OcrKeyValuePair {
  key: string;
  value: string;
  pageNumber?: number;
  confidence?: number;
}

export interface OcrUsage {
  pages?: number;
  inputBytes?: number;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  /** Subset of inputTokens served from the prompt cache (VLM OCR). */
  cachedInputTokens?: number;
  /** Subset of inputTokens written to the prompt cache (VLM OCR). */
  cachedWriteTokens?: number;
  /** Subset of outputTokens spent on reasoning (VLM OCR). */
  reasoningTokens?: number;
}

export interface OcrResult {
  text: string;
  pages?: OcrPageResult[];
  tables?: OcrTable[];
  keyValuePairs?: OcrKeyValuePair[];
  language?: string;
  usage?: OcrUsage;
  /** Set when extracted via VLM rather than a native OCR provider. */
  invokedVia?: 'native' | 'vlm';
  raw?: unknown;
}

/** A read the service accepted and then reported as failed: nothing was read, and it is treated as not billed. */
export class OcrJobFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OcrJobFailedError';
  }
}

/**
 * A submission whose outcome is unknown: the document was handed to the network and no usable answer came back (no
 * answer at all, or an acceptance without a job handle), so the service may have accepted it. Never sent again.
 */
export class OcrSubmissionUnknownError extends Error {
  readonly retryable = false;
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'OcrSubmissionUnknownError';
  }
}

export interface OcrSubmitOptions {
  signal?: AbortSignal;
  /** Called when the document is handed to the network: from then on the service may have accepted it. */
  onSent?: () => void;
}

/** A read the service has accepted, and bills from then on: it is waited for, never sent again. */
export interface OcrJob {
  /**
   * Waits for the read. The signal stops the waiting, not the read. Rejects with `OcrJobFailedError` when the service
   * reports that the read failed; any other rejection leaves the read's outcome unknown.
   */
  result(options?: { signal?: AbortSignal }): Promise<OcrResult>;
}

export interface OcrRuntime {
  extract(input: OcrExtractInput): Promise<OcrResult>;
  /**
   * The two steps of `extract`, for a service that runs a read as a job it bills once accepted: resolves once the
   * service has accepted the document, and the job is then waited for, never resubmitted. Throws
   * `OcrSubmissionUnknownError` when the document was sent but the outcome is unknown; any other error means the
   * service did not accept it. Managed (credit-paid) OCR requires it, so that a retry or a caller giving up cannot
   * lose or double a billed read.
   */
  submitExtract?(input: OcrExtractInput, options?: OcrSubmitOptions): Promise<OcrJob>;
}

export type { ModelRuntimeConfig };
