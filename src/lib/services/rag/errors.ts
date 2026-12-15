/**
 * Raised when an ingest fenced by its caller (`fence`: the crawler's run, by its claim on the job) lost the right to write
 * before it wrote: nothing of it is written, and the document is left as the caller that took the work over leaves it
 * (a document left mid-way is in the state a crash at that point leaves; re-indexing rebuilds it from its stored source).
 */
export class RagIngestSupersededError extends Error {
  constructor() {
    super('The ingest was given up: its caller no longer owns the work, so nothing was written.');
    this.name = 'RagIngestSupersededError';
  }
}

/**
 * Raised when a Knowledge Engine module exists but an operator switched it off.
 * Routes answer it with a 409 instead of a 500; it is a caller-visible state,
 * not a fault of the knowledge base.
 */
export class RagModuleInactiveError extends Error {
  readonly statusCode = 409;
  constructor() {
    super('Knowledge Engine module is not active');
    this.name = 'RagModuleInactiveError';
  }
}

/**
 * Raised when the document a re-ingest works on is deleted while it runs (reading a scan again takes minutes). Routes
 * answer it with a 404, as for a document that is not there.
 */
export class RagDocumentGoneError extends Error {
  readonly statusCode = 404;
  constructor() {
    super('Document not found');
    this.name = 'RagDocumentGoneError';
  }
}

/**
 * Raised when a re-extract is asked of a document whose original upload was not kept (the module has no file bucket,
 * or the copy could not be stored). Routes answer it with a 409: uploading the file again is the way out.
 */
export class RagOriginalMissingError extends Error {
  readonly statusCode = 409;
  constructor() {
    super('The original file is no longer stored; upload it again.');
    this.name = 'RagOriginalMissingError';
  }
}

/**
 * Raised when a re-index of a document whose text came from OCR cannot read that text back (a storage error, or the
 * extraction never finished). The original is not silently re-converted without OCR; routes answer it with a 409.
 */
export class RagStoredTextUnavailableError extends Error {
  readonly statusCode = 409;
  constructor() {
    super('The extracted text of this document could not be read. Try again, or re-extract the document from its original.');
    this.name = 'RagStoredTextUnavailableError';
  }
}

/**
 * Raised when an explicit re-extract could not finish its OCR (budget, model, time): the document keeps the text it
 * has instead of being replaced by a worse one. Routes answer it with a 409.
 */
export class RagReextractIncompleteError extends Error {
  readonly statusCode = 409;
  constructor(reason: string) {
    super(`The document was not re-extracted: OCR could not finish (${reason}). The previous text was kept.`);
    this.name = 'RagReextractIncompleteError';
  }
}

/**
 * Raised when a file yielded no text because the OCR that should have read it could not run or finish. `warnings` is
 * the report's list, for the record of a failed document (callers store it through `recordedWarnings`).
 */
export class RagOcrIncompleteError extends Error {
  /** The file is there but no text could be read from it: a problem of this upload, not of the server. */
  readonly statusCode = 422;
  readonly code = 'ocr_incomplete';
  constructor(fileName: string, reason: string, readonly warnings: readonly string[]) {
    super(`Failed to convert "${fileName}" to text. OCR could not read it: ${reason}.`);
    this.name = 'RagOcrIncompleteError';
  }
}

/** Why a table document request is refused. */
export type RagTableRefusal =
  /** The module screens what it indexes (`safety.ingest`): records are not screened yet, so tables are not taken. */
  | 'table_screening_unsupported'
  /** An import or an indexing run is working on the table: one at a time. */
  | 'table_busy'
  /** A table document changes by importing its file again, not by sending it new text or a file to convert. */
  | 'table_reimport_required'
  /** The document is not a table. */
  | 'not_a_table'
  /** No row of the sheet became a record. */
  | 'table_no_records'
  /** A re-import has rows that are not records: it would read them as records that left the file, so nothing is changed. */
  | 'table_rows_rejected';

const TABLE_REFUSAL_STATUS: Record<RagTableRefusal, number> = {
  table_rows_rejected: 400,
  table_screening_unsupported: 409,
  table_busy: 409,
  table_reimport_required: 409,
  not_a_table: 400,
  table_no_records: 400,
};

/** A table document request refused for a reason the caller can act on. Routes answer it with its status and code. */
export class RagTableError extends Error {
  readonly statusCode: number;
  constructor(readonly code: RagTableRefusal, message: string) {
    super(message);
    this.name = 'RagTableError';
    this.statusCode = TABLE_REFUSAL_STATUS[code];
  }
}
