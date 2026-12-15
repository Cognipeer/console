/**
 * The indexing half of a Knowledge Engine table document, run by the ingest job (and by a re-index): embeds the record
 * rows an import wrote (`pending`), or every record row (`all`, a re-index after the embedding model changed), writes
 * their vectors under the records' own ids, and writes each pending row again under that id.
 *
 * Per group of rows, in this order, so a run that stops anywhere leaves nothing another run cannot finish:
 *   1. the vectors are written (a record's id: the earlier version's vector is replaced),
 *   2. rows under those ids go (the earlier version, or what a run that stopped after step 3 left),
 *   3. the rows are written under those ids,
 *   4. the pending rows go.
 * A pending row has no vector, so it never answers a query; the earlier version answers until step 3.
 *
 * The ragService callers hand in the embedding, vector and lifecycle calls (`TableIndexDeps`): the job's own module
 * does not import ragService, which imports it.
 */

import type { DatabaseProvider, IRagChunk, IRagDocument, IRagModule } from '@/lib/database';
import {
  embedTextOf,
  indexedRecordRow,
  indexedVectorIdOf,
  isEmbeddedRecordRow,
  isPendingRecordRow,
  isTableRecordRow,
  recordHashOf,
  recordKeyOf,
  recordPartOf,
  recordVectorMetadata,
} from './tableRecords';

/** Texts per embedding call. */
export const TABLE_EMBED_BATCH_SIZE = 32;
/** Rows whose vectors and rows are written together; the document is checked to still exist before each group. */
const TABLE_WRITE_GROUP_SIZE = 256;

export interface TableVector {
  id: string;
  values: number[];
  metadata: Record<string, unknown>;
}

export interface TableIndexDeps {
  db: DatabaseProvider;
  ragModule: IRagModule;
  document: Pick<IRagDocument, '_id' | 'fileName'>;
  /** Embeddings of `texts`, in their order. */
  embed(texts: string[]): Promise<number[][]>;
  upsertVectors(vectors: TableVector[]): Promise<void>;
  /** Answers the ids whose delete failed. */
  removeVectors(ids: string[], context: string): Promise<string[]>;
}

export interface TableIndexResult {
  /** Record rows the document has once the run is done (its chunk count). */
  chunkCount: number;
  /** Rows embedded by this run. */
  embedded: number;
  /** The vector ids this run wrote. */
  vectorIds: string[];
}

/**
 * How long a table document may say `processing` without a sign of the run (its heartbeat, see indexTableRows) before
 * an import or a re-index takes it over: the run died (a restart), and nothing else would ever finish it.
 */
export const TABLE_RUN_STALE_MS = 10 * 60_000;

/** Whether a document is being worked on by an import or an indexing run that is still alive. */
export function tableRunActive(document: Pick<IRagDocument, 'status' | 'updatedAt'>, now = Date.now()): boolean {
  if (document.status !== 'processing') return false;
  const at = document.updatedAt ? new Date(document.updatedAt).getTime() : 0;
  return now - at < TABLE_RUN_STALE_MS;
}

/**
 * Embeds a table document's pending record rows (`pending`), or all of them (`all`). Null when the document was deleted
 * while the run went on: what the run wrote after the deletion is taken back.
 */
export async function indexTableRows(deps: TableIndexDeps, mode: 'pending' | 'all'): Promise<TableIndexResult | null> {
  const { db, ragModule } = deps;
  const documentId = String(deps.document._id);
  const owner = { ragModuleKey: ragModule.key, documentId, fileName: deps.document.fileName };

  const rows = (await db.findRagChunksByDocumentId(documentId)).filter(isTableRecordRow);
  const pending = rows.filter(isPendingRecordRow);
  const replaced = new Set(pending.map(indexedVectorIdOf));
  const indexed = rows.filter((row) => !isPendingRecordRow(row));
  // An indexed row with a pending successor is not embedded again: the successor is.
  const work: IRagChunk[] = mode === 'all'
    ? [...indexed.filter((row) => !replaced.has(row.vectorId)), ...pending]
    : pending;
  const chunkCount = new Set([...indexed.map((row) => row.vectorId), ...replaced]).size;

  const indexedIds = new Set(indexed.map((row) => row.vectorId));

  const written: string[] = [];
  for (let start = 0; start < work.length; start += TABLE_WRITE_GROUP_SIZE) {
    const group = work.slice(start, start + TABLE_WRITE_GROUP_SIZE);
    const vectors: TableVector[] = [];
    // A part of shown-only or filter-only text has no embedding text: it gets no vector (see packParts).
    const embeddable = group.filter(isEmbeddedRecordRow);
    for (let i = 0; i < embeddable.length; i += TABLE_EMBED_BATCH_SIZE) {
      const batch = embeddable.slice(i, i + TABLE_EMBED_BATCH_SIZE);
      const embeddings = await deps.embed(batch.map(embedTextOf));
      if (embeddings.length !== batch.length) throw new Error('The embedding model answered a different number of vectors');
      batch.forEach((row, j) => {
        vectors.push({ id: indexedVectorIdOf(row), values: embeddings[j], metadata: recordVectorMetadata(row, owner) });
      });
    }

    // Embedding takes a while: a document deleted meanwhile gets no more vectors, and loses those this run wrote. The
    // write is also the run's heartbeat (it stamps `updatedAt`): an import tells a working run from one that died by it.
    if (!(await db.updateRagDocument(documentId, {}))) {
      await takeBack(deps, documentId, written);
      return null;
    }

    if (vectors.length > 0) await deps.upsertVectors(vectors);
    written.push(...vectors.map((vector) => vector.id));

    const promoted = group.filter(isPendingRecordRow);
    // A part that was embedded in the earlier version and no longer is: its old vector would keep answering.
    const stale = promoted.filter((row) => !isEmbeddedRecordRow(row) && indexedIds.has(indexedVectorIdOf(row))).map(indexedVectorIdOf);
    if (stale.length > 0) {
      const failed = await deps.removeVectors(stale, `indexing of table ${documentId}`);
      // The pending row stays, so the next run tries again.
      if (failed.length > 0) throw new Error('The earlier vectors of a table record could not be removed');
    }
    if (promoted.length > 0) {
      await db.deleteRagChunksByVectorIds(documentId, promoted.map(indexedVectorIdOf));
      await db.bulkInsertRagChunks(promoted.map(indexedRecordRow) as IRagChunk[]);
      await db.deleteRagChunksByVectorIds(documentId, promoted.map((row) => row.vectorId));
    }
  }

  const obsolete = await removeObsoleteParts(deps, documentId);
  return { chunkCount: chunkCount - obsolete, embedded: work.length, vectorIds: written };
}

/**
 * The parts a record no longer has (it was re-imported with fewer), removed once the new version is whole: its rows are
 * all indexed again, so a row of the record under another hash than its first part's is of the version before. Done
 * after the records are indexed, never at import time, so a run that fails earlier leaves the earlier version complete.
 * Answers how many rows went. Throws when a vector could not be deleted (see below).
 */
async function removeObsoleteParts(deps: TableIndexDeps, documentId: string): Promise<number> {
  const rows = (await deps.db.findRagChunksByDocumentId(documentId)).filter(isTableRecordRow);
  const stillPending = new Set(rows.filter(isPendingRecordRow).map(recordKeyOf));
  const firstHash = new Map<string, string | undefined>();
  for (const row of rows) {
    if (!isPendingRecordRow(row) && recordPartOf(row) === 0) firstHash.set(recordKeyOf(row), recordHashOf(row));
  }
  const obsolete = rows.filter((row) => {
    const key = recordKeyOf(row);
    return !isPendingRecordRow(row) && !stillPending.has(key) && firstHash.has(key) && recordHashOf(row) !== firstHash.get(key);
  });
  if (obsolete.length === 0) return 0;
  const ids = obsolete.map((row) => row.vectorId);
  const failed = new Set(await deps.removeVectors(ids, `parts of table ${documentId} no record has any more`));
  const gone = ids.filter((id) => !failed.has(id));
  if (gone.length > 0) await deps.db.deleteRagChunksByVectorIds(documentId, gone);
  // The document is indexed only once the earlier version is gone: a failure here fails the run. The rows that stay name
  // the vectors, and the next run finds them again by their hash (the work is not lost) and tries once more.
  if (failed.size > 0) throw new Error('The earlier parts of a table record could not be removed');
  return gone.length;
}

/** A run whose document was deleted: the vectors it wrote, and the rows it wrote after the deletion read them, go. */
async function takeBack(deps: TableIndexDeps, documentId: string, written: string[]): Promise<void> {
  if (written.length > 0) await deps.removeVectors(written, `indexing of table ${documentId}, deleted meanwhile`);
  await deps.db.deleteRagChunksByDocumentId(documentId).catch(() => undefined);
}
