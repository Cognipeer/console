/**
 * RAG Service
 *
 * Orchestrates file ingestion (chunk → embed → vector upsert) and
 * retrieval (query → embed → vector query) using existing services.
 */

import { enforceServiceQuota } from '@/lib/quota/serviceQuota';
import { assertServiceEnabled, ServiceDisabledError, serviceOffReason } from '@/lib/services/availability/serviceAvailability';
import {
  RagDocumentGoneError,
  RagIngestSupersededError,
  RagModuleInactiveError,
  RagOcrIncompleteError,
  RagOriginalMissingError,
  RagReextractIncompleteError,
  RagStoredTextUnavailableError,
  RagTableError,
} from './errors';
import { indexTableRows, tableRunActive } from './table/tableIndex';
import { isPendingRecordRow, isTableRecordRow, recordPartVectorIds, recordPartsText, tableDocumentText } from './table/tableRecords';
import crypto from 'crypto';
import { createLogger } from '@/lib/core/logger';
import {
  VectorFilterError,
  collectFilterFields,
  collectFilterOperators,
  parseVectorFilter,
} from '@/lib/providers';
import { getDatabase, runWithTenantScope, type DatabaseProvider } from '@/lib/database';

const logger = createLogger('rag');
import type {
  IRagModule,
  IRagQueryLog,
  IRagChunk,
  IRagChunkConfig,
  IRagDocument,
  IRagDocumentExtraction,
  RagDocumentAccessFilter,
  RagDocumentStatus,
} from '@/lib/database';
import type { RagQueryLogListOptions } from '@/lib/database/provider/types.domain';
import {
  effectiveOcr,
  extractDocument,
  isOcrActive,
  isOcrCandidate,
  type OcrSettings,
} from '@/lib/services/extraction';
import { handleChatCompletion, handleEmbeddingRequest } from '@/lib/services/models/inferenceService';
import {
  queryVectorIndex,
  upsertVectors,
  deleteVectors,
  vectorFilterOperatorsOf,
} from '@/lib/services/vector/vectorService';
import type { VectorQueryMatch } from '@/lib/providers';
import { storageCapabilityDriverOf } from '@/lib/services/storage/managedStorage';
import {
  anonymousKbCaller,
  isAclPushdownBroken,
  KnowledgeExposure,
  markAclPushdownBroken,
  noteRestrictedDocuments,
  resolveRagAccess,
  restrictedTagOf,
  runWithKnowledgeExposure,
  withKnowledgeExposure,
  type KbCaller,
  type RagAccessScope,
} from './access';
import { runRagAclSearch, type RagAclSearchStats } from './ragAclSearch';
import {
  assertRagDocumentPlacementAllowed,
  commitRagDocumentPlacement,
  deleteRagDocumentAcl,
  deleteRagModuleAccessData,
  hasRagPlacement,
  prepareRagDocumentPlacement,
  ragPlacementRowFields,
  type PreparedRagPlacement,
  type RagDocumentPlacementInput,
} from './ragAccessService';
import { runReranker } from '@/lib/services/reranker';
import { recordUsageEvent } from '@/lib/services/usage/usageEvents';
import { recordEntityMetric } from '@/lib/services/entityMetrics/entityMetricsRollup';
import { fireAndForget } from '@/lib/core/asyncTask';
import { getRagModuleChangeListener, type RagModuleChange } from '@/enterprise/rag-module-changes';
import { chunkConfigRequiresReindex, chunkText, resolveParentWindow, resolveParentWindowFromChunks, type ChunkContext } from './chunking';
import {
  RagSafetyBlockedError,
  ingestSafetyChanged,
  readRagSafetyConfig,
  readRagSafetyInput,
  recordRagQueryRefusal,
  screenDocumentText,
  screenIngestText,
  screenRagQuery,
  screenRetrievedMatches,
} from './ragSafety';
import { publishRagIngestJob } from './ragIngestJob';
import { normalizeRagTopK } from './topK';
import { metadataWithCrawlerMark, type RagSentByCrawler } from './crawlerMark';
import {
  documentExtractionOf,
  EXTRACTION_HEARTBEAT_MS,
  failedExtraction,
  fileHashOf,
  ocrFallbackReason,
  ORIGINAL_MISSING_MESSAGE,
  settledExtraction,
  type ConvertFileContext,
  type ConvertFileResult,
} from './ragExtraction';
import {
  discardDocumentSource,
  hashSourceText,
  loadOriginalFile,
  loadSourceText,
  storeDocumentSource,
} from './ragSource';
import type {
  CreateRagModuleRequest,
  UpdateRagModuleRequest,
  RagIngestRequest,
  RagQueryRequest,
  RagQueryResult,
  RagQueryMatch,
  RagDocumentDeleteRequest,
  RagModule,
  RagDocument,
} from './types';

/* ── Content resolution ──────────────────────────────────────────────── */

/**
 * Chunk text normally lives in `rag_chunks` and is looked up by vectorId. For
 * vectors written by an external pipeline there is no such row, so fall back to
 * the text carried in the vector's own metadata under any common key.
 */
const CONTENT_METADATA_KEYS = [
  '_content',
  'content',
  'text',
  'chunk',
  'chunk_text',
  'page_content',
  'body',
] as const;

function resolveMetadataContent(metadata: Record<string, unknown> | undefined): string | undefined {
  if (!metadata) return undefined;
  for (const key of CONTENT_METADATA_KEYS) {
    const value = metadata[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value;
    }
  }
  return undefined;
}

/* ── Key generation ──────────────────────────────────────────────────── */

function generateKey(name: string, existingKey?: string): string {
  if (existingKey) return existingKey;
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48) + '-' + crypto.randomBytes(4).toString('hex');
}

/* ── Chunking ────────────────────────────────────────────────────────── */

/**
 * Splitting lives in ./chunking so every strategy shares one packer and one
 * set of invariants (offsets quote the source; chunkSize is a hard cap), and
 * so it can be tested without a database. See src/__tests__/unit/rag-chunking.
 */

/**
 * Model access for the strategies that need it. Both calls are lazy — a module
 * on `recursive_character` with no contextual header never reaches either.
 */
function buildChunkContext(
  tenantDbName: string,
  projectId: string,
  ragModule: IRagModule,
): ChunkContext {
  return {
    embed: (texts) => getEmbeddings(tenantDbName, projectId, ragModule.embeddingModelKey, texts),
    describe: async (documentExcerpt, chunk) => {
      const modelKey = ragModule.chunkConfig.contextualHeader?.modelKey;
      if (!modelKey) {
        throw new Error(
          'Contextual headers need chunkConfig.contextualHeader.modelKey to name a chat model.',
        );
      }
      const outcome = await handleChatCompletion({
        tenantDbName,
        projectId,
        modelKey,
        body: {
          messages: [
            {
              role: 'system',
              content:
                'You situate an excerpt inside its document so it can be retrieved on its own. '
                + 'Reply with ONE short sentence naming what the excerpt is about and where it sits. '
                + 'No preamble, no quotes, no markdown.',
            },
            {
              role: 'user',
              content: `<document>\n${documentExcerpt}\n</document>\n\n<excerpt>\n${chunk}\n</excerpt>`,
            },
          ],
          temperature: 0,
          max_tokens: 100,
        },
      });
      const choices = (outcome.response as { choices?: Array<{ message?: { content?: unknown } }> })?.choices;
      const content = choices?.[0]?.message?.content;
      return typeof content === 'string' ? content : '';
    },
  };
}

/** The module's chunk config, unless this document overrides it. */
function chunkConfigFor(ragModule: IRagModule, document?: Pick<IRagDocument, 'chunkConfig'>): IRagChunkConfig {
  return document?.chunkConfig ?? ragModule.chunkConfig;
}

/* ── Embedding helper ────────────────────────────────────────────────── */

async function getEmbeddings(
  tenantDbName: string,
  projectId: string,
  embeddingModelKey: string,
  texts: string[],
  signal?: AbortSignal,
): Promise<number[][]> {
  const result = await handleEmbeddingRequest({
    ...(signal ? { signal } : {}),
    tenantDbName,
    modelKey: embeddingModelKey,
    projectId,
    body: { input: texts },
  });
  const data = result.response?.data as Array<{ embedding?: number[] }> | undefined;
  if (!data || data.length === 0) {
    throw new Error('Failed to generate embeddings');
  }
  return data.map((d) => {
    if (!d.embedding) throw new Error('Missing embedding in response');
    return d.embedding;
  });
}

/* ── Indexing (chunk → embed → upsert → persist) ─────────────────────── */

const EMBED_BATCH_SIZE = 32;

interface IndexDocumentContentParams {
  db: Awaited<ReturnType<typeof getDatabase>>;
  tenantDbName: string;
  tenantId: string;
  projectId: string | undefined;
  ragModule: IRagModule;
  chunkConfig: IRagChunkConfig;
  documentId: string;
  fileName: string;
  text: string;
  metadata?: Record<string, unknown>;
  /**
   * Asked after the embeddings, before the first vector is written, and again once the vectors are written and once the
   * chunk rows are: false gives the run up (RagIngestSupersededError), and the run takes back what it wrote (its own
   * vector ids only, see `newIndexGeneration`).
   */
  fence?: IngestFence;
  /** The run's generation, when the run made it before it began (the re-ingest, which deletes older ones first). */
  generation?: string;
}

/**
 * Whether the caller of an ingest may still write it: the crawler's run asks the database whether it still owns its job.
 * Two runs of one job can ingest one page at once when a job is taken over. Each run writes vector ids of its own
 * generation, so the run that loses cannot overwrite the other's vectors; it gives up at the next check and takes back
 * its own, and the run that publishes the document removes the rows and vectors of older runs (asking first).
 *
 * Runs that no fence orders (a re-ingest from the dashboard and one from a module's re-index, say) are ordered by their
 * generations, which grow with the time a run began: the newest wins. A run removes only the rows and vectors of
 * generations older than its own, so no run removes those of the newest, and two runs that overlap never leave the
 * document with nothing. A fenced run that lost the work has the older generation, or made its generation after the work
 * moved and so writes nothing.
 *
 * Once it answers false it never answers true again: the work does not come back to a run that lost it. A run that reads
 * the document's rows and then deletes some asks it again after the read (removeOtherRuns, the re-ingest's first step),
 * and that is enough because the run that took the work over writes its rows only after it took it.
 *
 * What stays open: a run that loses the work right after its check before publishing still writes the document's
 * status and chunk count, which can then be its own and not those of the chunks the document has. Nothing of the other
 * run's chunks or vectors goes; the next ingest of the document writes both again.
 */
export type IngestFence = () => Promise<boolean>;

async function assertFence(fence: IngestFence | undefined): Promise<void> {
  if (fence && !(await fence())) throw new RagIngestSupersededError();
}

/** What one indexing run wrote: its chunks, under vector ids of its own generation (`vectorIds`, also on its chunk rows). */
interface IndexedRun {
  chunkCount: number;
  vectorIds: string[];
  generation: string;
}

/**
 * The one place a document's text becomes chunks, vectors and rows.
 *
 * ingest and re-ingest used to carry near-verbatim copies of this block, so
 * every fix had to be made twice and they had already drifted.
 *
 * On failure it removes whatever it had already written to the vector store.
 * Without that, a document whose ingest died mid-way left vectors that nothing
 * could ever delete: deletes find a document's vectors through its chunk rows,
 * and a vector whose row was never written has none.
 */
async function indexDocumentContent(params: IndexDocumentContentParams): Promise<IndexedRun> {
  return underDocumentExposure(params, () => indexDocumentText(params));
}

/**
 * Runs `work` on a document's text. A document of a knowledge base with access control that is not open to everyone:
 * the model calls that read its text (contextual headers, embeddings) log their copies under the module's mark, as a
 * conversation's would.
 */
async function underDocumentExposure<T>(
  params: { db: DatabaseProvider; tenantDbName: string; tenantId: string; ragModule: IRagModule; documentId: string },
  work: () => Promise<T>,
): Promise<T> {
  if (params.ragModule.access?.enabled !== true) return work();
  const tag = await restrictedTagOf({
    tenantDbName: params.tenantDbName,
    tenantId: params.tenantId,
    module: params.ragModule,
    documents: [await params.db.findRagDocumentById(params.documentId)],
  });
  if (!tag) return work();
  return runWithKnowledgeExposure(new KnowledgeExposure({ seed: [tag], parent: null }), work);
}

async function indexDocumentText(params: IndexDocumentContentParams): Promise<IndexedRun> {
  const { db, tenantDbName, tenantId, projectId, ragModule, documentId, fileName } = params;

  // PII / guardrail screening of what is indexed (module `safety.ingest`, opt-in): the vectors and chunk rows never hold
  // what it removes.
  const text = await screenIngestText(safetyScopeOf(tenantDbName, tenantId, ragModule, projectId), ragModule, params.text, { documentId });
  // The rows of a document indexed from rewritten text say so: their offsets refer to that text, not to the stored
  // original, so a parent window is built from the rows (applyParentWindows), never from the original.
  const screened = text !== params.text;
  const chunks = await chunkText(
    text,
    params.chunkConfig,
    buildChunkContext(tenantDbName, projectId ?? '', ragModule),
  );
  // What the chunker trimmed between two chunks (line breaks, blank lines), so a window built from the rows keeps it.
  const gapBefore = screened ? trimmedGaps(text, chunks) : new Map<number, string | Array<[string, number]>>();
  // This run's vector ids: no other run of the document writes them, so whatever happens to the other run, this one
  // only ever writes, and takes back, its own.
  const generation = params.generation ?? newIndexGeneration();
  if (chunks.length === 0) return { chunkCount: 0, vectorIds: [], generation };
  const vectors: Array<{ id: string; values: number[]; metadata: Record<string, unknown> }> = [];

  for (let i = 0; i < chunks.length; i += EMBED_BATCH_SIZE) {
    const batch = chunks.slice(i, i + EMBED_BATCH_SIZE);
    const embeddings = await getEmbeddings(
      tenantDbName,
      projectId ?? '',
      ragModule.embeddingModelKey,
      batch.map((c) => c.content),
    );

    batch.forEach((chunk, j) => {
      vectors.push({
        id: vectorIdFor(ragModule.key, documentId, chunk.index, generation),
        values: embeddings[j],
        metadata: {
          ...chunk.metadata,
          ...(params.metadata ?? {}),
          // Reserved keys go LAST: caller-supplied metadata used to be spread
          // over them, so a document carrying its own `_documentId` silently
          // repointed its vectors at another document.
          _ragModule: ragModule.key,
          _documentId: documentId,
          _fileName: fileName,
          _chunkIndex: chunk.index,
        },
      });
    });
  }

  // Embedding can take long; the caller may have lost the work meanwhile. Nothing is written yet, so nothing is undone.
  await assertFence(params.fence);

  const vectorIds = vectors.map((v) => v.id);
  try {
    await upsertVectors(tenantDbName, tenantId, projectId ?? '', {
      providerKey: ragModule.vectorProviderKey,
      indexKey: ragModule.vectorIndexKey,
      vectors,
    });
  } catch (error) {
    // Only this run's ids: rolling them back never touches another run's vectors, whoever owns the work now.
    await removeVectors(tenantDbName, tenantId, projectId, ragModule, vectorIds, 'rollback after a failed index run');
    // A run that lost the work meanwhile gives up instead of failing the document: it is the other run's.
    await assertFence(params.fence);
    throw error;
  }

  // The write can take long too: a run that lost the work while it was on its way takes its vectors back and writes no
  // chunk rows. (Its ids are its own: the vectors of the run that took over are untouched.)
  if (!(await stillOwned(params.fence))) {
    await removeVectors(tenantDbName, tenantId, projectId, ragModule, vectorIds, 'a run that lost the work');
    throw new RagIngestSupersededError();
  }

  // Chunk text lives in the DB, not in vector metadata, which is size-capped on
  // most providers.
  const rows: Omit<IRagChunk, '_id' | 'createdAt'>[] = chunks.map((chunk) => ({
    tenantId,
    projectId,
    ragModuleKey: ragModule.key,
    documentId,
    chunkIndex: chunk.index,
    vectorId: vectorIdFor(ragModule.key, documentId, chunk.index, generation),
    content: chunk.content,
    charStart: chunk.charStart,
    charEnd: chunk.charEnd,
    headingPath: chunk.headingPath,
    tokenCount: chunk.tokenCount,
    // On the row only, after the caller's metadata: the vectors do not carry it.
    metadata: {
      ...chunk.metadata,
      // The screening keys are written only here, from this run: a caller's metadata never carries them onto a row.
      ...withoutScreeningKeys(params.metadata),
      ...(screened ? { [SCREENED_ROW_KEY]: true } : {}),
      ...(gapBefore.has(chunk.index) ? { [GAP_BEFORE_ROW_KEY]: gapBefore.get(chunk.index) } : {}),
    },
  }));

  try {
    await db.bulkInsertRagChunks(rows as IRagChunk[]);
  } catch (error) {
    // Vectors without their text answer nothing, so this cannot stay a warning
    // the way it used to: roll back (this run's own ids and rows) and fail the document.
    await removeIndexedRun(db, tenantDbName, tenantId, projectId, ragModule, documentId, vectorIds, 'rollback after a failed chunk write');
    await assertFence(params.fence);
    throw new Error(
      `Failed to persist chunk text for "${fileName}": ${error instanceof Error ? error.message : 'unknown error'}`,
    );
  }

  return { chunkCount: chunks.length, vectorIds, generation };
}

/**
 * Whether the caller still owns the work (no fence: always). Unlike `assertFence` it leaves the giving up to the caller,
 * which first takes back what it wrote.
 */
async function stillOwned(fence: IngestFence | undefined): Promise<boolean> {
  return !fence || (await fence());
}

/**
 * Removes what one indexing run wrote: its vectors and its chunk rows (ids of its own generation; the rest stay). A row
 * whose vector could not be deleted stays too: it is the one thing that names that vector, and the next cleanup of the
 * document (the publishing run's `removeOtherRuns`, the next re-ingest, or the document's deletion) tries it again.
 */
async function removeIndexedRun(
  db: DatabaseProvider,
  tenantDbName: string,
  tenantId: string,
  projectId: string | undefined,
  ragModule: IRagModule,
  documentId: string,
  vectorIds: string[],
  context: string,
): Promise<void> {
  if (vectorIds.length === 0) return;
  const failed = await removeVectors(tenantDbName, tenantId, projectId, ragModule, vectorIds, context);
  await db.deleteRagChunksByVectorIds(documentId, idsRemoved(vectorIds, failed)).catch((error) => {
    logger.warn(`Failed to delete chunk rows (${context})`, {
      documentId,
      error: error instanceof Error ? error.message : error,
    });
  });
}

/**
 * Before a run publishes the document as indexed: a run that lost the work meanwhile takes back what it wrote and gives
 * up (RagIngestSupersededError), so the run that owns the work is the one whose chunks the document shows.
 */
async function assertStillOwnedBeforePublishing(
  db: DatabaseProvider,
  tenantDbName: string,
  tenantId: string,
  projectId: string | undefined,
  ragModule: IRagModule,
  documentId: string,
  run: IndexedRun,
  fence: IngestFence | undefined,
): Promise<void> {
  if (await stillOwned(fence)) return;
  await removeIndexedRun(db, tenantDbName, tenantId, projectId, ragModule, documentId, run.vectorIds, 'a run that lost the work');
  throw new RagIngestSupersededError();
}

/**
 * After a run published the document: the chunk rows (and their vectors) of older runs of it go, those of a run that
 * lost the work and wrote before it gave up, those of a run this one replaced, and those of the old shape. Best effort:
 * the document is indexed either way. Only rows of generations older than this run's: a newer run's rows are that run's
 * to keep (it may not have published yet, and it removes this run's when it does). Only while the run still owns the
 * work: one that lost it right after it last asked leaves the rows of the run that took over alone.
 */
async function removeOtherRuns(
  db: DatabaseProvider,
  tenantDbName: string,
  tenantId: string,
  projectId: string | undefined,
  ragModule: IRagModule,
  documentId: string,
  run: IndexedRun,
  fence: IngestFence | undefined,
): Promise<void> {
  try {
    if (!(await stillOwned(fence))) return;
    const others = (await db.findRagChunksByDocumentId(documentId))
      .filter((chunk) => isOlderGeneration(generationOfRow(ragModule.key, documentId, chunk), run.generation))
      .map((chunk) => chunk.vectorId);
    // Asked again after the lookup, before anything goes: the work can move while the rows are read, and then the rows
    // read are the run's that took over. That run writes its rows only after it took the work, so when the work is
    // still this run's once the lookup has answered, none of the rows read can be that run's.
    if (others.length === 0 || !(await stillOwned(fence))) return;
    await removeIndexedRun(db, tenantDbName, tenantId, projectId, ragModule, documentId, others, 'chunks of another run of the document');
  } catch (error) {
    logger.warn('Failed to remove the chunks of another run of a document', {
      documentId,
      error: error instanceof Error ? error.message : error,
    });
  }
}

/** Providers cap how many ids a single delete call may carry. */
const VECTOR_DELETE_BATCH_SIZE = 500;

/** Actor recorded on stored objects the cascade removes, where no user asked for that object specifically. */
const CASCADE_ACTOR = 'knowledge-engine';

/**
 * The one place a vector id is written: `moduleKey:documentId:generation:chunkIndex`, the generation being the indexing
 * run's (`newIndexGeneration`). Documents indexed before generations existed keep `moduleKey:documentId:chunkIndex` until
 * they are indexed again; nothing reads an id apart, every id is found through the chunk row that carries it.
 */
function vectorIdFor(ragModuleKey: string, documentId: string, chunkIndex: number, generation?: string): string {
  return generation
    ? `${ragModuleKey}:${documentId}:${generation}:${chunkIndex}`
    : `${ragModuleKey}:${documentId}:${chunkIndex}`;
}

/** The time of the last generation this process made (see newIndexGeneration). */
let lastGenerationMs = 0;

/**
 * A new indexing run's generation: 16 hex characters, the time it is made (milliseconds, 12 hex) and 4 random ones. Two
 * runs of one document (a crawl job taken over while it was ingesting a page, a re-ingest from the dashboard during a
 * module's re-index) never write the same vector id, and as strings generations sort by the time their runs began: the
 * newest run is the one no other run removes (`isOlderGeneration`). Clocks of different replicas can disagree; that
 * decides which run is the newest, never that none is.
 *
 * Within one process the time only grows: a generation made in the same millisecond as the last one (a run can finish
 * within one), or under a clock set back, takes the next millisecond. So of two runs one process begins in turn, the
 * later one is always the newer, not by its random characters.
 */
function newIndexGeneration(): string {
  const ms = Math.max(Date.now(), lastGenerationMs + 1);
  lastGenerationMs = ms;
  return ms.toString(16).padStart(12, '0') + crypto.randomBytes(2).toString('hex');
}

const GENERATION_PATTERN = /^[0-9a-f]{16}$/;

/** Chunk-row metadata key: the row was cut from text ingest screening rewrote (see indexDocumentText). */
const SCREENED_ROW_KEY = '_screenedText';

/**
 * Chunk-row metadata key: the whitespace of the screened text between the previous chunk and this one, lossless. A
 * short gap is stored as it is; a longer one as runs (`[[char, count], …]`), see encodeGap / chunking's decodeGap.
 */
const GAP_BEFORE_ROW_KEY = '_gapBefore';
/** Gaps up to this long are stored as the string itself. */
const PLAIN_GAP_CHARS = 64;

/** A whitespace gap as the row stores it: the string when short, else runs of one character. */
function encodeGap(gap: string): string | Array<[string, number]> {
  if (gap.length <= PLAIN_GAP_CHARS) return gap;
  const runs: Array<[string, number]> = [];
  for (const char of gap) {
    const last = runs[runs.length - 1];
    if (last && last[0] === char) last[1] += 1;
    else runs.push([char, 1]);
  }
  return runs;
}

/** Per chunk index, the whitespace-only text between the chunks before it and its start, encoded for the row. */
function trimmedGaps(
  text: string,
  chunks: Array<{ index: number; charStart: number; charEnd: number }>,
): Map<number, string | Array<[string, number]>> {
  const gaps = new Map<number, string | Array<[string, number]>>();
  let reached = 0;
  for (const chunk of [...chunks].sort((a, b) => a.charStart - b.charStart)) {
    if (chunk.charStart > reached && reached > 0) {
      const gap = text.slice(reached, chunk.charStart);
      // Whitespace only: a gap holding text is not the chunker's trim, and is left to the spaces fallback.
      if (/^\s+$/.test(gap)) gaps.set(chunk.index, encodeGap(gap));
    }
    reached = Math.max(reached, chunk.charEnd);
  }
  return gaps;
}

/** A document's metadata without the row keys screening owns (a caller sending `_gapBefore` / `_screenedText`). */
function withoutScreeningKeys(metadata: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!metadata) return {};
  return Object.fromEntries(
    Object.entries(metadata).filter(([key]) => key !== SCREENED_ROW_KEY && key !== GAP_BEFORE_ROW_KEY),
  );
}

function cutFromScreenedText(row: Pick<IRagChunk, 'metadata'> | undefined): boolean {
  return row?.metadata?.[SCREENED_ROW_KEY] === true;
}

/**
 * The generation in a chunk row's vector id, read with the id's known shape (`vectorIdFor`): the part between
 * `moduleKey:documentId:` and `:chunkIndex`. Null for an id of the old shape, or of any other.
 */
function generationOfRow(ragModuleKey: string, documentId: string, row: Pick<IRagChunk, 'vectorId' | 'chunkIndex'>): string | null {
  const prefix = `${ragModuleKey}:${documentId}:`;
  const suffix = `:${row.chunkIndex}`;
  if (!row.vectorId.startsWith(prefix) || !row.vectorId.endsWith(suffix)) return null;
  const generation = row.vectorId.slice(prefix.length, row.vectorId.length - suffix.length);
  return GENERATION_PATTERN.test(generation) ? generation : null;
}

/** Whether a row's generation (null: none, the old shape) is older than `than`. */
function isOlderGeneration(generation: string | null, than: string): boolean {
  return generation === null || generation < than;
}

/**
 * Every vector id a document owns: the ids on its chunk rows (any generation; with `olderThan`, only those of
 * generations older than it). A document indexed before generations existed also owns the old-shape ids of its chunk
 * count, reconstructed: all of them when its rows are gone, and when only some rows are left (one of them still in the
 * old shape), the vectors of the missing rows too, as before generations. Those are older than any generation.
 *
 * A table document (pass its chunk count as 0: its ids were never of the old shape) owns the ids of its indexed record
 * rows; a pending record row has no vector.
 */
async function documentVectorIds(
  db: DatabaseProvider,
  ragModuleKey: string,
  documentId: string,
  chunkCount: number,
  olderThan?: string,
): Promise<string[]> {
  const rows = (await db.findRagChunksByDocumentId(documentId)).filter((chunk) => !isPendingRecordRow(chunk));
  const ids = new Set(rows
    .filter((chunk) => olderThan === undefined || isOlderGeneration(generationOfRow(ragModuleKey, documentId, chunk), olderThan))
    .map((chunk) => chunk.vectorId));
  const oldShape = rows.length === 0
    || rows.some((chunk) => chunk.vectorId === vectorIdFor(ragModuleKey, documentId, chunk.chunkIndex));
  if (oldShape) for (let i = 0; i < chunkCount; i++) ids.add(vectorIdFor(ragModuleKey, documentId, i));
  return [...ids];
}

/** What a document adds to its module's totals: an indexed document counts once, with its chunks. */
function totalsShare(doc: Pick<IRagDocument, 'status' | 'chunkCount'> | null): { documents: number; chunks: number } {
  return doc?.status === 'indexed' ? { documents: 1, chunks: doc.chunkCount ?? 0 } : { documents: 0, chunks: 0 };
}

/** Add (`sign` 1) or take off (`sign` -1) one document's share of its module's totals. */
async function addModuleTotals(
  db: DatabaseProvider,
  ragModule: IRagModule,
  share: { documents: number; chunks: number },
  sign: 1 | -1,
): Promise<void> {
  if (share.documents === 0 && share.chunks === 0) return;
  await db.incrementRagModuleTotals(String(ragModule._id), {
    documents: sign * share.documents,
    chunks: sign * share.chunks,
  });
}

/** A write that moves a document through its lifecycle: it always sets the status, and an indexed one its chunk count. */
export type LifecycleWrite = Parameters<DatabaseProvider['updateRagDocument']>[1] & (
  | { status: 'indexed'; chunkCount: number }
  | { status: Exclude<IRagDocument['status'], 'indexed'> }
);

/**
 * Write a document's lifecycle fields and move its module's totals by exactly what this write changed.
 *
 * Two re-ingests, an ingest and a delete can overlap on one document, so nothing is decided on a copy of the row read
 * earlier: the row this write replaced is read in the same atomic step as the write. Around the write, the totals move
 * in two steps: what the document adds once the write lands goes on BEFORE the write, and what it added until then
 * comes off AFTER it (or the first step is undone when the document turned out to be gone). The totals can therefore
 * never fall below what the rows hold, not even while writes and their steps interleave, so the clamp at zero never
 * swallows a step and each write's change is kept, whatever order the steps of overlapping writes land in.
 *
 * Answers the row as it was before the write, or null when the document no longer exists (nothing is counted then).
 * Exported for the table documents' service (ragTableService), which moves its documents through the same lifecycle.
 */
export async function writeDocumentLifecycle(
  db: DatabaseProvider,
  ragModule: IRagModule,
  documentId: string,
  data: LifecycleWrite,
): Promise<IRagDocument | null> {
  const coming = totalsShare(data);
  await addModuleTotals(db, ragModule, coming, 1);
  let before: IRagDocument | null;
  try {
    before = await db.updateRagDocumentReturningPrevious(documentId, data);
  } catch (error) {
    // Most likely not written: what was added for it comes off again.
    await addModuleTotals(db, ragModule, coming, -1).catch((err) => {
      logger.warn('Failed to take back a module total after a document write failed', { documentId, error: err });
    });
    throw error;
  }
  await addModuleTotals(db, ragModule, before ? totalsShare(before) : coming, -1);
  return before;
}

/**
 * Best-effort vector removal. The store is a third-party system: a failure here
 * must never block the database-side cleanup that follows it, or a module and
 * its documents become undeletable.
 *
 * Answers the ids whose delete failed. A vector id is a run's own generation and is found again only through the chunk
 * row that carries it, so a caller that keeps the document keeps those ids' rows (`removeIndexedRun`, the re-ingest):
 * the next cleanup of the document tries them again, instead of the vectors staying in the store with nothing that
 * names them. Exported for the table documents' service.
 */
export async function removeVectors(
  tenantDbName: string,
  tenantId: string,
  projectId: string | undefined,
  ragModule: IRagModule,
  ids: string[],
  context: string,
): Promise<string[]> {
  const failed: string[] = [];
  for (let i = 0; i < ids.length; i += VECTOR_DELETE_BATCH_SIZE) {
    const batch = ids.slice(i, i + VECTOR_DELETE_BATCH_SIZE);
    try {
      await deleteVectors(tenantDbName, tenantId, projectId ?? '', {
        providerKey: ragModule.vectorProviderKey,
        indexKey: ragModule.vectorIndexKey,
        ids: batch,
      });
    } catch (error) {
      failed.push(...batch);
      logger.warn(`Failed to delete vectors (${context})`, {
        ragModuleKey: ragModule.key,
        count: batch.length,
        error: error instanceof Error ? error.message : error,
      });
    }
  }
  return failed;
}

/** The ids of `ids` whose vectors went: those not in `failed` (what `removeVectors` answered). */
export function idsRemoved(ids: string[], failed: string[]): string[] {
  if (failed.length === 0) return ids;
  const kept = new Set(failed);
  return ids.filter((id) => !kept.has(id));
}

/**
 * The one number a match is judged on: `minScore`, the query log's
 * topScore/avgScore and the histogram the minScore slider is set against all
 * read this and nothing else.
 *
 * THE RULE: the threshold means what the operator sees. `score` is whatever the
 * module's own pipeline finally produced — a cosine similarity for a plain
 * dense query, the reranker's relevance once a reranker has run, the fused 0..1
 * score under hybrid — and it is both what the caller is handed back and what
 * the tuning histogram is built from, so it is the only scale a configured
 * threshold can have been calibrated against.
 *
 * `denseScore` and `vectorScore` are diagnostics and must never become the
 * threshold. After a successful rerank `vectorScore` is ALWAYS the pre-rerank
 * similarity, so thresholding on it applies the operator's number to a
 * distribution they never saw; and under hybrid only the matches the dense
 * channel found carry a `denseScore` at all, so it would put one threshold
 * against two scales inside a single result list.
 *
 * Hybrid stays coherent because the vector layer maps every fused score back
 * onto 0..1 before it leaves the driver (see providers/domains/vectorHybrid),
 * so every match in a hybrid set is on one scale. Under 'rrf' that scale
 * expresses rank confidence rather than similarity — 'weighted' is the mode to
 * pick when an absolute threshold has to keep meaning cosine.
 */
function rankedScoreOf(match: { score?: number }): number {
  return match.score ?? 0;
}

/* ── Metadata filters ────────────────────────────────────────────────── */

/** Validate a filter document, surfacing DSL errors at configuration time. */
function validateFilterDocument(filter: unknown, label: string): void {
  if (filter === undefined || filter === null) return;
  try {
    parseVectorFilter(filter);
  } catch (error) {
    throw new VectorFilterError(
      `${label}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Reject a query filter that touches a metadata key the module does not
 * expose. Modules that declare no `filterableFields` allow any key. A
 * provider-native `$raw` clause cannot be checked against the list, so a
 * module that declares one does not accept it.
 */
function assertFilterFieldsAllowed(
  filter: unknown,
  filterableFields: string[] | undefined,
): void {
  if (!filterableFields || filterableFields.length === 0) return;
  const parsed = parseVectorFilter(filter);
  if (!parsed) return;

  if (collectFilterOperators(parsed).has('$raw')) {
    throw new VectorFilterError(
      '"$raw" filters are not accepted by a module that lists its filterable fields.',
    );
  }

  const allowed = new Set(filterableFields);
  const rejected = [...collectFilterFields(parsed)].filter((field) => !allowed.has(field));

  if (rejected.length > 0) {
    throw new VectorFilterError(
      `Filtering on ${rejected.join(', ')} is not allowed for this Knowledge Engine module. `
      + `Filterable fields: ${filterableFields.join(', ')}.`,
    );
  }
}

/**
 * Extra limits for filters that did not come from the project itself (MCP
 * callers, model-filled tool arguments): no provider-native clauses, and no
 * filtering at all on a module that does not list its filterable fields.
 */
function assertUntrustedFilterAllowed(
  filter: unknown,
  filterableFields: string[] | undefined,
): void {
  const parsed = parseVectorFilter(filter);
  if (!parsed) return;

  if (!filterableFields || filterableFields.length === 0) {
    throw new VectorFilterError('This knowledge base does not accept filters.');
  }
  if (collectFilterOperators(parsed).has('$raw')) {
    throw new VectorFilterError('"$raw" filters are not accepted from this caller.');
  }
}

/**
 * Combine the module's standing filter, the per-request one and the isolation
 * guard into a single filter document. Isolation goes through here rather than
 * around it so a module with a defaultFilter keeps both constraints.
 */
function mergeFilters(
  defaultFilter: Record<string, unknown> | undefined,
  requestFilter: Record<string, unknown> | undefined,
  isolationFilter?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const parts = [defaultFilter, requestFilter, isolationFilter].filter(
    (part): part is Record<string, unknown> => Boolean(part) && Object.keys(part!).length > 0,
  );

  if (parts.length === 0) return undefined;
  if (parts.length === 1) return parts[0];
  return { $and: parts };
}

/**
 * Whether `_ragModule` is ANDed into this module's queries.
 *
 * An explicit setting wins. With the field unset we have to guess, and the two
 * wrong guesses fail very differently: isolating an index that someone else's
 * pipeline filled returns NOTHING, because its vectors carry no `_ragModule`;
 * not isolating a shared index returns the OTHER module's chunks. So default to
 * on only when the index is demonstrably shared with another module of ours.
 * Every module we create now carries the flag, so this branch only ever runs
 * for modules that predate it.
 */
async function resolveModuleIsolation(
  db: Awaited<ReturnType<typeof getDatabase>>,
  ragModule: IRagModule,
): Promise<boolean> {
  if (typeof ragModule.isolateByModule === 'boolean') return ragModule.isolateByModule;

  try {
    const others = await db.countRagModulesByVectorIndexKey(ragModule.vectorIndexKey, {
      projectId: ragModule.projectId,
      excludeKey: ragModule.key,
    });
    return others > 0;
  } catch (error) {
    logger.warn('Could not tell whether the vector index is shared; leaving isolation off', {
      ragModuleKey: ragModule.key,
      vectorIndexKey: ragModule.vectorIndexKey,
      error: error instanceof Error ? error.message : error,
    });
    return false;
  }
}

/**
 * Whether a module update invalidates the stored vectors, and why.
 *
 * The embedding-model case is the one nothing else would catch: swapping to a
 * different model of the SAME dimension raises no error anywhere — the store
 * accepts the query vector and returns neighbours computed in a different
 * space, so the results are meaningless rather than absent.
 */
export function reindexReasonForUpdate(
  current: Pick<IRagModule, 'chunkConfig' | 'embeddingModelKey'> & Partial<Pick<IRagModule, 'safety'>>,
  update: Pick<UpdateRagModuleRequest, 'chunkConfig' | 'embeddingModelKey'> & Partial<Pick<UpdateRagModuleRequest, 'safety'>>,
): 'chunk-config' | 'embedding-model' | 'ingest-safety' | undefined {
  if (update.embeddingModelKey && update.embeddingModelKey !== current.embeddingModelKey) {
    return 'embedding-model';
  }
  if (update.chunkConfig && chunkConfigRequiresReindex(current.chunkConfig, update.chunkConfig)) {
    return 'chunk-config';
  }
  // What ingest screening removes is not in the vectors: indexed under other settings, they hold something else.
  if (update.safety !== undefined && ingestSafetyChanged(current.safety, update.safety ?? undefined)) {
    return 'ingest-safety';
  }
  return undefined;
}

/* ── Module CRUD ─────────────────────────────────────────────────────── */

/**
 * Where a module's screening looks its policies up: the module's own project, where they were checked when it was
 * saved. A caller's project can be absent (an ingest through the client API carries none).
 */
function safetyScopeOf(tenantDbName: string, tenantId: string, ragModule: IRagModule, projectId: string | undefined) {
  return { tenantDbName, tenantId, projectId: ragModule.projectId ?? projectId };
}

function withSafety(safety: IRagModule['safety'] | null): Pick<IRagModule, 'safety'> | Record<string, never> {
  return safety ? { safety } : {};
}

export async function createRagModule(
  tenantDbName: string,
  tenantId: string,
  projectId: string | undefined,
  request: CreateRagModuleRequest,
): Promise<RagModule> {
  return runWithTenantScope(tenantDbName, async (db) => {
    const key = generateKey(request.name, request.key);

    validateFilterDocument(request.defaultFilter, 'Invalid defaultFilter');

    // Check uniqueness
    const existing = await db.findRagModuleByKey(key, projectId);
    if (existing) {
      throw new Error(`Knowledge Engine module with key "${key}" already exists`);
    }

    return db.createRagModule({
      tenantId,
      projectId,
      key,
      name: request.name,
      description: request.description,
      embeddingModelKey: request.embeddingModelKey,
      vectorProviderKey: request.vectorProviderKey,
      vectorIndexKey: request.vectorIndexKey,
      fileBucketKey: request.fileBucketKey,
      fileProviderKey: request.fileProviderKey,
      chunkConfig: request.chunkConfig,
      ...(request.extraction ? { extraction: request.extraction } : {}),
      status: 'active',
      rerankerKey: request.rerankerKey,
      rerankerOversample: request.rerankerOversample,
      defaultTopK: request.defaultTopK,
      defaultMinScore: request.defaultMinScore,
      defaultFilter: request.defaultFilter,
      filterableFields: request.filterableFields,
      responseDetail: request.responseDetail,
      hybrid: request.hybrid,
      // Our own ingest stamps `_ragModule` on every vector, so isolation is free
      // and stops a shared index from ever answering with another module's text.
      isolateByModule: request.isolateByModule ?? true,
      ...(request.blockChatDownload ? { blockChatDownload: true } : {}),
      // Normalised: a value that turns every stage off is stored as nothing.
      ...(request.safety ? withSafety(readRagSafetyInput(request.safety)) : {}),
      totalDocuments: 0,
      totalChunks: 0,
      metadata: request.metadata,
      createdBy: request.createdBy,
    });
  });
}

export async function updateRagModule(
  tenantDbName: string,
  moduleId: string,
  request: UpdateRagModuleRequest,
): Promise<RagModule | null> {
  return runWithTenantScope(tenantDbName, async (db) => {
    const current = await db.findRagModuleById(moduleId);
    const updates: Record<string, unknown> = {};
    if (request.name !== undefined) updates.name = request.name;
    if (request.description !== undefined) updates.description = request.description;
    if (request.embeddingModelKey !== undefined) updates.embeddingModelKey = request.embeddingModelKey;
    if (request.vectorProviderKey !== undefined) updates.vectorProviderKey = request.vectorProviderKey;
    if (request.vectorIndexKey !== undefined) updates.vectorIndexKey = request.vectorIndexKey;
    if (request.chunkConfig !== undefined) updates.chunkConfig = request.chunkConfig;
    // `null` clears. Changing the OCR settings never flags a re-index: they only apply to what is uploaded or
    // re-extracted from now on, and a re-index does not OCR.
    if (request.extraction !== undefined) updates.extraction = request.extraction ?? undefined;
    if (request.status !== undefined) updates.status = request.status;
    if (request.metadata !== undefined) updates.metadata = request.metadata;
    if (request.rerankerKey !== undefined) updates.rerankerKey = request.rerankerKey ?? undefined;
    if (request.rerankerOversample !== undefined) updates.rerankerOversample = request.rerankerOversample ?? undefined;
    if (request.defaultTopK !== undefined) updates.defaultTopK = request.defaultTopK ?? undefined;
    if (request.defaultMinScore !== undefined) updates.defaultMinScore = request.defaultMinScore ?? undefined;
    if (request.defaultFilter !== undefined) {
      validateFilterDocument(request.defaultFilter, 'Invalid defaultFilter');
      updates.defaultFilter = request.defaultFilter ?? undefined;
    }
    if (request.filterableFields !== undefined) {
      updates.filterableFields = request.filterableFields ?? undefined;
    }
    if (request.responseDetail !== undefined) updates.responseDetail = request.responseDetail ?? undefined;
    if (request.hybrid !== undefined) updates.hybrid = request.hybrid ?? undefined;
    if (request.isolateByModule !== undefined) updates.isolateByModule = request.isolateByModule ?? undefined;
    if (request.blockChatDownload !== undefined) updates.blockChatDownload = request.blockChatDownload ?? undefined;
    if (request.safety !== undefined) {
      // `null`, or a value that turns every stage off, clears it.
      updates.safety = (request.safety ? readRagSafetyInput(request.safety) : null) ?? undefined;
    }
    if (request.access === null) {
      updates.access = undefined;
    } else if (request.access !== undefined) {
      // Merged into the stored setting: what the request leaves out stays, so switching access control off and on
      // again does not give the admin exception back to a module that removed it.
      const adminBypass = request.access.adminBypass ?? current?.access?.adminBypass;
      updates.access = {
        enabled: request.access.enabled === true,
        ...(adminBypass === false ? { adminBypass: false } : {}),
      };
    }

    // The stored vectors keep answering queries against the old settings until a
    // re-index run rebuilds them, so the flag is what tells anyone they are stale.
    const reindexReason = current ? reindexReasonForUpdate(current, request) : undefined;
    if (reindexReason) {
      updates.reindexRequired = true;
      logger.warn('Knowledge Engine module change requires a re-index', {
        moduleId,
        ragModuleKey: current?.key,
        reason: reindexReason,
      });
    }

    updates.updatedBy = request.updatedBy;
    const updated = await db.updateRagModule(moduleId, updates as Partial<IRagModule>);
    if (current && updated && (current.access?.enabled === true) !== (updated.access?.enabled === true)) {
      tellModuleChanged(tenantDbName, current, 'access', request.updatedBy);
    }
    return updated;
  });
}

/** Tells the registered listener (enterprise connectors) that a module's access control changed or the module is gone; in the background. */
function tellModuleChanged(tenantDbName: string, ragModule: IRagModule, change: RagModuleChange['change'], actorId?: string): void {
  const listener = getRagModuleChangeListener();
  if (!listener || !ragModule.tenantId) return;
  const told: RagModuleChange = {
    tenantDbName,
    tenantId: ragModule.tenantId,
    ...(ragModule.projectId ? { projectId: ragModule.projectId } : {}),
    ragModuleKey: ragModule.key,
    change,
    ...(actorId ? { actorId } : {}),
  };
  fireAndForget('rag-module-change', () => listener(told));
}

/** Documents whose rows are torn down at once, so the rare path cannot flood the DB. */
const CASCADE_DELETE_BATCH_SIZE = 25;

/** Two documents belong to the same project only if both name it the same way. */
function sameProject(a: string | undefined, b: string | undefined): boolean {
  return (a ?? '') === (b ?? '');
}

/**
 * Delete a module and everything it owns.
 *
 * This used to delete one row, orphaning every document, chunk and vector: the
 * tenant kept paying for the storage, and the next module pointed at the same
 * index answered out of the dead one's vectors.
 *
 * ── Which rows are "its own" ──────────────────────────────────────────────
 * `deleteRagChunksByModuleKey` / `deleteRagDocumentsByModuleKey` match on
 * ragModuleKey alone, and a module key is unique only WITHIN a project. Firing
 * them for a module named "docs" therefore also wipes project B's "docs" —
 * silent, unrecoverable, cross-project data loss. So the bulk teardown is taken
 * only when this module is the tenant's sole owner of its key; otherwise the
 * rows are deleted one document at a time, and a document that cannot be
 * attributed to either module is left alone. An orphaned row is recoverable,
 * another project's deleted corpus is not.
 *
 * Documents are enumerated with NO project filter on purpose: everything
 * ingested through /client/v1 carries no projectId at all, even when its module
 * has one, and a project-scoped enumeration would delete those rows in bulk
 * while leaving their vectors and their bucket objects behind forever.
 *
 * The external store and the bucket are cleaned up best effort — a provider
 * outage must not make a module undeletable — but the row deletions are
 * allowed to throw, because a module row that disappears while its documents
 * survive recreates exactly the orphaning this fixes.
 */
export async function deleteRagModule(
  tenantDbName: string,
  tenantId: string,
  projectId: string | undefined,
  moduleId: string,
): Promise<boolean> {
  return runWithTenantScope(tenantDbName, async (db) => {
    const ragModule = await db.findRagModuleById(moduleId);
    if (!ragModule) return false;

    const siblings = (await db.listRagModules())
      .filter((m) => m.key === ragModule.key && String(m._id) !== String(ragModule._id));
    const keyIsUnambiguous = siblings.length === 0;

    const candidates = await db.listRagDocuments(ragModule.key);
    const documents = keyIsUnambiguous
      ? candidates
      : candidates.filter((doc) => sameProject(doc.projectId, ragModule.projectId));

    if (!keyIsUnambiguous) {
      logger.warn('Another project owns a module with this key; tearing down only this one', {
        ragModuleKey: ragModule.key,
        siblingCount: siblings.length,
        documentCount: documents.length,
        unattributableCount: candidates.length - documents.length,
      });
    }

    const vectorIds: string[] = [];
    for (let i = 0; i < documents.length; i += CASCADE_DELETE_BATCH_SIZE) {
      const ids = await Promise.all(documents.slice(i, i + CASCADE_DELETE_BATCH_SIZE).map((doc) => documentVectorIds(
        db,
        ragModule.key,
        String(doc._id),
        doc.tableSchema ? 0 : doc.chunkCount ?? 0,
      )));
      vectorIds.push(...ids.flat());
    }
    await removeVectors(
      tenantDbName, tenantId, projectId, ragModule, vectorIds, `teardown of module ${ragModule.key}`,
    );

    await Promise.all(documents.map((doc) => discardDocumentSource(
      tenantDbName, tenantId, projectId, doc, CASCADE_ACTOR,
    )));

    if (keyIsUnambiguous) {
      // Also sweeps chunk rows whose document row is already gone, which the
      // per-document path below cannot reach.
      await db.deleteRagChunksByModuleKey(ragModule.key);
      await db.deleteRagDocumentsByModuleKey(ragModule.key);
    } else {
      for (let i = 0; i < documents.length; i += CASCADE_DELETE_BATCH_SIZE) {
        await Promise.all(documents.slice(i, i + CASCADE_DELETE_BATCH_SIZE).map(async (doc) => {
          await db.deleteRagChunksByDocumentId(String(doc._id));
          await db.deleteRagDocument(String(doc._id));
        }));
      }
    }

    // Folders and permissions are keyed by module key and project; a module
    // without a project that shares its key with another one cannot tell its own
    // apart, so those are left (they match nothing once the module is gone).
    if (keyIsUnambiguous || ragModule.projectId) {
      await deleteRagModuleAccessData(db, tenantDbName, ragModule);
    }

    const deleted = await db.deleteRagModule(moduleId);
    if (deleted) tellModuleChanged(tenantDbName, { ...ragModule, tenantId: ragModule.tenantId ?? tenantId }, 'deleted');
    return deleted;
  });
}

export async function getRagModule(
  tenantDbName: string,
  key: string,
  projectId?: string,
): Promise<RagModule | null> {
  return runWithTenantScope(tenantDbName, async (db) => {
    return db.findRagModuleByKey(key, projectId);
  });
}

export async function getRagModuleById(
  tenantDbName: string,
  id: string,
): Promise<RagModule | null> {
  return runWithTenantScope(tenantDbName, async (db) => {
    return db.findRagModuleById(id);
  });
}

export async function listRagModules(
  tenantDbName: string,
  filters?: { projectId?: string; status?: 'active' | 'disabled'; search?: string },
): Promise<RagModule[]> {
  return runWithTenantScope(tenantDbName, async (db) => {
    return db.listRagModules(filters);
  });
}

/* ── Document CRUD ───────────────────────────────────────────────────── */

/**
 * Drop the inline source from a document before it leaves the service.
 *
 * `sourceText` is up to INLINE_SOURCE_MAX_CHARS of markdown that only the
 * re-index path ever reads; carrying it in a list of a few hundred documents
 * would turn a small JSON response into tens of megabytes.
 */
function withoutInlineSource(document: RagDocument): RagDocument {
  if (document.sourceText === undefined) return document;
  const trimmed = { ...document };
  delete trimmed.sourceText;
  return trimmed;
}

export async function listRagDocuments(
  tenantDbName: string,
  ragModuleKey: string,
  filters?: { projectId?: string; search?: string; access?: RagDocumentAccessFilter },
): Promise<RagDocument[]> {
  return runWithTenantScope(tenantDbName, async (db) => {
    const documents = await db.listRagDocuments(ragModuleKey, filters);
    // Trimmed in place rather than mapped into a second array. Each row carries
    // up to INLINE_SOURCE_MAX_CHARS of sourceText and the DB contract has no
    // projection, so a module's whole corpus arrives in memory whichever way this
    // is written; replacing each row as we go at least keeps ONE copy of it
    // reachable instead of the trimmed set and the untrimmed set at once.
    for (let i = 0; i < documents.length; i += 1) {
      documents[i] = withoutInlineSource(documents[i]);
    }
    return documents;
  });
}

export interface RagDocumentPage {
  documents: RagDocument[];
  total: number;
  limit: number;
  offset: number;
}

/** Page size bounds of a document list; the largest page keeps one response well under a few MB. */
export const RAG_DOCUMENT_PAGE_DEFAULT = 25;
export const RAG_DOCUMENT_PAGE_MAX = 100;

/**
 * One page of a module's documents (newest first) plus the total that matches
 * the same filters, so a caller can render a pager without a second request.
 * Unlike `listRagDocuments` this never loads the whole corpus.
 */
export async function listRagDocumentsPage(
  tenantDbName: string,
  ragModuleKey: string,
  filters: {
    projectId?: string;
    status?: RagDocumentStatus;
    search?: string;
    /** Only documents in this folder; null = only the top level. */
    folderId?: string | null;
    /** Only the documents an access scope lists (`scope.managementFilter()`). */
    access?: RagDocumentAccessFilter;
  },
  page: { limit?: number; offset?: number } = {},
): Promise<RagDocumentPage> {
  const limit = Math.min(
    Math.max(1, Math.floor(page.limit ?? RAG_DOCUMENT_PAGE_DEFAULT)),
    RAG_DOCUMENT_PAGE_MAX,
  );
  const offset = Math.max(0, Math.floor(page.offset ?? 0));
  return runWithTenantScope(tenantDbName, async (db) => {
    const [rows, total] = await Promise.all([
      db.listRagDocuments(ragModuleKey, { ...filters, limit, offset }),
      db.countRagDocuments(ragModuleKey, filters.projectId, {
        status: filters.status,
        search: filters.search,
        ...(filters.folderId !== undefined ? { folderId: filters.folderId } : {}),
        ...(filters.access ? { access: filters.access } : {}),
      }),
    ]);
    return {
      documents: rows.map((row) => withoutInlineSource(row)),
      total,
      limit,
      offset,
    };
  });
}

export async function getRagDocument(
  tenantDbName: string,
  documentId: string,
): Promise<RagDocument | null> {
  return runWithTenantScope(tenantDbName, async (db) => {
    return db.findRagDocumentById(documentId);
  });
}

/* ── Full-text read (two modes: whole document, or a line range) ──────── */

/**
 * Hard ceiling on what "give me the whole document" hands back in one call.
 * A few hundred KB of markdown is still tens of thousands of tokens; beyond
 * this the caller is pointed at the line-range mode instead of silently
 * blowing a model's context window.
 */
const FULL_TEXT_MAX_CHARS = 60_000;

export interface RagDocumentFullTextResult {
  documentId: string;
  fileName: string;
  contentType?: string;
  text: string;
  totalChars: number;
  totalLines: number;
  truncated: boolean;
}

/** Who reads a document's text through getRagDocumentFullText / getRagDocumentTextLines. */
export interface RagDocumentReadOptions {
  /**
   * true (the default): the reader hands the text to a model or an outside client (agent tools, the knowledge base MCP
   * server, the client API), so it gets the text as the module's screening leaves it (see readableDocumentText).
   * false: a person in the dashboard who may already open the original file of the document (`/file`); screening is
   * not applied there, as for the document viewer.
   */
  screened?: boolean;
}

/**
 * A document's text as a reader may get it: the stored original, or, for a module that screens and a screened read,
 * the WHOLE original screened the way the module screens what it indexes and returns (screenDocumentText). Always the
 * whole document, never the part a request asks for: a pattern that needs its context (a value over two lines, a
 * custom pattern anchored on a heading) is found only in the whole text, and every slice, line number, total and
 * continuation of the read is then taken from this one text. Screened texts are kept for a short while
 * (SCREENED_TEXT_TTL_MS), so paging through a document does not screen it again for every page.
 */
async function readableDocumentText(
  tenantDbName: string,
  tenantId: string,
  projectId: string | undefined,
  document: IRagDocument,
  options: RagDocumentReadOptions,
): Promise<string | undefined> {
  // A table document keeps no source text: its text is its records.
  const text = document.tableSchema
    ? tableDocumentText(await runWithTenantScope(tenantDbName, (db) => db.findRagChunksByDocumentId(String(document._id))))
    : await loadSourceText(tenantDbName, tenantId, projectId, document);
  if (text === undefined || options.screened === false) return text;
  const ragModule = await runWithTenantScope(tenantDbName, (db) =>
    db.findRagModuleByKey(document.ragModuleKey, projectId ?? document.projectId));
  if (!ragModule?.safety) return text;
  const key = [
    tenantDbName,
    String(document._id),
    crypto.createHash('sha256').update(text).digest('base64'),
    JSON.stringify({ ingest: ragModule.safety.ingest ?? null, retrieval: ragModule.safety.retrieval ?? null }),
  ].join('\u0000');
  const cached = screenedTextCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.text;
  const screened = await screenDocumentText(
    safetyScopeOf(tenantDbName, tenantId, ragModule, projectId),
    ragModule,
    text,
    { documentId: String(document._id) },
  );
  rememberScreenedText(key, screened);
  return screened;
}

/** A policy edited meanwhile applies to reads after this long at most. */
const SCREENED_TEXT_TTL_MS = 5 * 60_000;
/** Bounds of the screened-text cache: texts kept, and characters kept in all. A larger text is not kept. */
const SCREENED_TEXT_CACHE_ENTRIES = 32;
const SCREENED_TEXT_CACHE_CHARS = 16_000_000;
const screenedTextCache = new Map<string, { text: string; expiresAt: number }>();

function rememberScreenedText(key: string, text: string): void {
  if (text.length > SCREENED_TEXT_CACHE_CHARS / 4) return;
  screenedTextCache.delete(key);
  screenedTextCache.set(key, { text, expiresAt: Date.now() + SCREENED_TEXT_TTL_MS });
  let chars = 0;
  for (const entry of screenedTextCache.values()) chars += entry.text.length;
  for (const oldest of screenedTextCache.keys()) {
    if (screenedTextCache.size <= SCREENED_TEXT_CACHE_ENTRIES && chars <= SCREENED_TEXT_CACHE_CHARS) break;
    chars -= screenedTextCache.get(oldest)!.text.length;
    screenedTextCache.delete(oldest);
  }
}

/** Test seam. */
export function clearScreenedTextCache(): void {
  screenedTextCache.clear();
}

/** The whole document, capped at FULL_TEXT_MAX_CHARS. Use getRagDocumentTextLines for the rest. */
export async function getRagDocumentFullText(
  tenantDbName: string,
  tenantId: string,
  projectId: string | undefined,
  document: IRagDocument,
  options: RagDocumentReadOptions = {},
): Promise<RagDocumentFullTextResult | undefined> {
  const text = await readableDocumentText(tenantDbName, tenantId, projectId, document, options);
  if (text === undefined) return undefined;
  const truncated = text.length > FULL_TEXT_MAX_CHARS;
  return {
    documentId: String(document._id),
    fileName: document.fileName,
    contentType: document.contentType,
    text: truncated ? text.slice(0, FULL_TEXT_MAX_CHARS) : text,
    totalChars: text.length,
    totalLines: text.split('\n').length,
    truncated,
  };
}

const DEFAULT_LINE_LIMIT = 200;
const MAX_LINE_LIMIT = 1000;

export interface RagDocumentLinesResult {
  documentId: string;
  fileName: string;
  contentType?: string;
  totalLines: number;
  /** 1-indexed, inclusive. 0 when the document (or the requested offset) has no lines. */
  startLine: number;
  endLine: number;
  hasMore: boolean;
  /** `${lineNumber}\t${text}` per line, joined by \n — same convention as the Read tool. */
  lines: string;
}

/** A 1-indexed line range, so a caller can page through a document it can't read whole. */
export async function getRagDocumentTextLines(
  tenantDbName: string,
  tenantId: string,
  projectId: string | undefined,
  document: IRagDocument,
  options?: { offset?: number; limit?: number } & RagDocumentReadOptions,
): Promise<RagDocumentLinesResult | undefined> {
  // Lines, numbers, totals and `hasMore` all come from the same (screened, when screening applies) text.
  const text = await readableDocumentText(tenantDbName, tenantId, projectId, document, { screened: options?.screened });
  if (text === undefined) return undefined;

  const allLines = text.split('\n');
  const totalLines = allLines.length;
  const offset = Math.max(1, Math.floor(options?.offset ?? 1));
  const limit = Math.min(MAX_LINE_LIMIT, Math.max(1, Math.floor(options?.limit ?? DEFAULT_LINE_LIMIT)));

  const startIndex = offset - 1;
  const slice = startIndex < totalLines ? allLines.slice(startIndex, startIndex + limit) : [];
  const endLine = startIndex + slice.length;

  return {
    documentId: String(document._id),
    fileName: document.fileName,
    contentType: document.contentType,
    totalLines,
    startLine: slice.length > 0 ? offset : 0,
    endLine,
    hasMore: endLine < totalLines,
    lines: slice.map((line, i) => `${offset + i}\t${line}`).join('\n'),
  };
}

/* ── Ingest (chunk → embed → upsert) ────────────────────────────────── */

/** What an ingest takes: the request, and who is making it. */
export type RagIngestInput = RagIngestRequest & {
  /**
   * The caller's access scope, for a knowledge base with access control. A document the caller may not read is not
   * handed back to them as the unchanged copy of their upload (see `queryRag`'s `access`). An internal caller
   * (crawler, connector, import) passes none and is not held to it.
   */
  access?: RagAccessScope;
  /** Set by the crawler's ingest only: the document is marked as its page (see crawlerMark.ts). */
  sentByCrawler?: RagSentByCrawler;
  /**
   * Asked before the row is written, before the vectors are, and before a failure is written: false gives the ingest up
   * (RagIngestSupersededError).
   */
  fence?: IngestFence;
};

export async function ingestDocument(
  tenantDbName: string,
  tenantId: string,
  projectId: string | undefined,
  request: RagIngestInput,
): Promise<RagDocument> {
  // The crawler's own ingest is background work with no caller to refuse; the crawl has its own quota.
  if (!request.sentByCrawler) {
    await enforceServiceQuota(
      { tenantDbName, tenantId, projectId },
      { domain: 'rag', resourceKey: request.ragModuleKey, cost: { requests: 1, units: 1 } },
    );
  }
  return ingestDocumentUnchecked(tenantDbName, tenantId, projectId, request);
}

/**
 * `ingestDocument` without the quota check, for entries that already counted
 * the call (`ingestFile`, the transfer import) so a document is not counted twice.
 */
export async function ingestDocumentUnchecked(
  tenantDbName: string,
  tenantId: string,
  projectId: string | undefined,
  request: RagIngestInput,
): Promise<RagDocument> {
  await assertServiceEnabled({ tenantDbName, tenantId }, 'rag');
  return runWithTenantScope(tenantDbName, async (db) => {
    const ragModule = await db.findRagModuleByKey(request.ragModuleKey, projectId);
    if (!ragModule) throw new Error(`Knowledge Engine module "${request.ragModuleKey}" not found`);
    if (ragModule.status !== 'active') throw new Error('Knowledge Engine module is not active');
    // A document whose extraction is still to run is persisted by the deferred path whatever the caller asked for.
    if (request.extraction?.stage === 'queued' && !request.deferIndexing) request = { ...request, deferIndexing: true };

    // Only the crawler's own ingest marks a document as its page; the mark in anyone's metadata is dropped.
    const metadata = metadataWithCrawlerMark(request.metadata, request.sentByCrawler);

    // A bad folder or permission entry fails the ingest before anything is stored.
    const placementCtx = { tenantDbName, tenantId, projectId, actor: request.createdBy };
    const callerScope = request.access ?? request.placement?.scope;
    const placement: PreparedRagPlacement | undefined = hasRagPlacement(request.placement)
      ? await prepareRagDocumentPlacement(db, placementCtx, ragModule, request.placement!, callerScope)
      : undefined;

    // Uploading the same file twice used to embed it twice, so every query then
    // answered out of two identical copies and paid for both. The crawler already
    // de-dupes by URL; this covers every other way content arrives.
    const sourceHash = hashSourceText(request.content);
    // (A queued extraction has an empty placeholder as content: its hash says nothing.)
    if (!request.force && request.extraction?.stage !== 'queued') {
      const existing = await db.findRagDocumentByFileName(
        request.ragModuleKey,
        request.fileName,
        projectId,
      );
      // A document the caller may not read is not theirs to be handed back (or re-placed): theirs is a new one. Nothing
      // stops a second document of the same name (stored objects and vector ids are per document), and answering
      // "already there" would tell the caller that a document with this name and text exists.
      const hiddenFromCaller = Boolean(existing && callerScope?.enforced && !callerScope.manage
        && !callerScope.canReadDocument(existing));
      if (existing && !hiddenFromCaller && existing.status === 'indexed' && existing.sourceHash === sourceHash) {
        logger.info('Skipping ingest of unchanged content', {
          ragModuleKey: request.ragModuleKey,
          fileName: request.fileName,
          documentId: String(existing._id),
        });
        if (placement) {
          await commitRagDocumentPlacement(db, placementCtx, ragModule, existing, placement);
          return withoutInlineSource((await db.findRagDocumentById(String(existing._id))) ?? existing);
        }
        return withoutInlineSource(existing);
      }
    }

    // A caller that lost the work since it looked the name up writes no row: the run that took over writes its own.
    await assertFence(request.fence);

    // Stored before the row is written so a single insert carries the result.
    const source = await storeDocumentSource({
      tenantDbName,
      tenantId,
      projectId,
      ragModule,
      fileName: request.fileName,
      contentType: request.contentType,
      text: request.content,
      fileData: request.fileData,
      createdBy: request.createdBy,
    });
    // A queued extraction reads the original in the job: without a stored copy there is nothing for the job to read.
    if (request.extraction?.stage === 'queued' && !source.fileKey) throw new RagOriginalMissingError();

    const docRecord = await db.createRagDocument({
      tenantId,
      projectId,
      ragModuleKey: request.ragModuleKey,
      fileName: request.fileName,
      contentType: request.contentType,
      size: Buffer.byteLength(request.content, 'utf-8'),
      status: request.deferIndexing ? 'pending' : 'processing',
      chunkConfig: request.chunkConfig,
      ...(request.extraction ? { extraction: request.extraction } : {}),
      metadata,
      createdBy: request.createdBy,
      ...source,
      // An own ACL starts closed: nobody reads the row until its entries are written just below.
      ...(placement ? ragPlacementRowFields(placement) : {}),
    });

    const documentId = String(docRecord._id);
    if (placement) {
      try {
        await commitRagDocumentPlacement(db, placementCtx, ragModule, docRecord, placement);
      } catch (error) {
        await writeDocumentLifecycle(db, ragModule, documentId, {
          status: 'failed',
          errorMessage: error instanceof Error ? error.message : 'Could not store the document permissions',
          // A queued extraction will not run: the row must not keep saying it waits to be read.
          ...(request.extraction?.stage ? { extraction: settledExtraction(request.extraction) } : {}),
        });
        throw error;
      }
    }

    // The source is committed above, so publishing after it means a crash in
    // between costs the indexing (recovered by the boot sweep), never the content.
    if (request.deferIndexing) {
      await publishRagIngestJob({
        tenantDbName,
        tenantId,
        projectId,
        ragModuleKey: request.ragModuleKey,
        documentId,
      });
      return withoutInlineSource(docRecord);
    }

    let run: IndexedRun;
    try {
      run = await indexDocumentContent({
        db,
        tenantDbName,
        tenantId,
        projectId,
        ragModule,
        chunkConfig: chunkConfigFor(ragModule, { chunkConfig: request.chunkConfig }),
        documentId,
        fileName: request.fileName,
        text: request.content,
        metadata,
        fence: request.fence,
      });
    } catch (error) {
      // Given up: the row is the other run's to finish (it finds it by its name); marking it failed would undo that.
      if (error instanceof RagIngestSupersededError) throw error;
      // Failed (an embedding call refused, say) after the work was taken over: the same, the failure is not this run's to write.
      await assertFence(request.fence);
      const msg = error instanceof Error ? error.message : 'Ingestion failed';
      await writeDocumentLifecycle(db, ragModule, documentId, {
        status: 'failed',
        errorMessage: msg,
      });
      throw error;
    }
    const { chunkCount } = run;
    // The document shows the chunks of the run that owns the work: one that lost it meanwhile takes its own back.
    await assertStillOwnedBeforePublishing(db, tenantDbName, tenantId, projectId, ragModule, documentId, run, request.fence);

    // Recorded outside the failure handling above: a document whose content is indexed is never marked failed (and
    // uncounted) because writing that down went wrong.
    const lastIndexedAt = new Date();
    await writeDocumentLifecycle(db, ragModule, documentId, {
      status: 'indexed',
      chunkCount,
      lastIndexedAt,
    });
    await removeOtherRuns(db, tenantDbName, tenantId, projectId, ragModule, documentId, run, request.fence);

    return withoutInlineSource({ ...docRecord, status: 'indexed' as const, chunkCount, lastIndexedAt });
  });
}

/* ── Table documents (one row of a sheet = one record, see table/) ─────── */

/**
 * Tables are not taken by a module that screens what it indexes: a record's text and its filter values would go to the
 * index unscreened (screening records is a later step).
 */
export function assertTablesAllowed(ragModule: Pick<IRagModule, 'safety'>): void {
  if (readRagSafetyConfig(ragModule).ingest) {
    throw new RagTableError(
      'table_screening_unsupported',
      'This knowledge base screens what it indexes (PII or guardrail on ingest), which tables do not support yet.',
    );
  }
}

/**
 * Embeds a table document's record rows (`pending`: those an import wrote; `all`: every one, for a re-index) and writes
 * the document indexed. The caller has written it `processing`. Null when the document was deleted meanwhile (nothing
 * this run wrote is left then). A failure marks the document failed and is thrown.
 */
async function indexTableDocument(
  db: DatabaseProvider,
  tenantDbName: string,
  tenantId: string,
  projectId: string | undefined,
  ragModule: IRagModule,
  document: IRagDocument,
  mode: 'pending' | 'all',
): Promise<{ chunkCount: number; lastIndexedAt: Date } | null> {
  const documentId = String(document._id);
  let result: Awaited<ReturnType<typeof indexTableRows>>;
  try {
    assertTablesAllowed(ragModule);
    result = await underDocumentExposure({ db, tenantDbName, tenantId, ragModule, documentId }, () => indexTableRows({
      db,
      ragModule,
      document,
      embed: (texts) => getEmbeddings(tenantDbName, projectId ?? '', ragModule.embeddingModelKey, texts),
      upsertVectors: (vectors) => upsertVectors(tenantDbName, tenantId, projectId ?? '', {
        providerKey: ragModule.vectorProviderKey,
        indexKey: ragModule.vectorIndexKey,
        vectors,
      }),
      removeVectors: (ids, context) => removeVectors(tenantDbName, tenantId, projectId, ragModule, ids, context),
    }, mode));
  } catch (error) {
    // The records embedded so far answer with their new version; the others with the version before, or not yet (a new
    // record). Importing the file again, or re-indexing the document, embeds what is left.
    const msg = error instanceof Error ? error.message : 'Indexing the table failed';
    await writeDocumentLifecycle(db, ragModule, documentId, { status: 'failed', errorMessage: msg });
    throw error;
  }
  if (!result) return null;
  const lastIndexedAt = new Date();
  const indexed = await writeDocumentLifecycle(db, ragModule, documentId, {
    status: 'indexed',
    chunkCount: result.chunkCount,
    lastIndexedAt,
  });
  if (!indexed) {
    // Deleted after the run's last check: what it wrote must not outlive the row.
    await removeVectors(tenantDbName, tenantId, projectId, ragModule, result.vectorIds, `indexing of table ${documentId}, deleted meanwhile`);
    await db.deleteRagChunksByDocumentId(documentId).catch((err) => {
      logger.warn('Failed to delete the records of a table deleted while it was indexed', { documentId, error: err });
    });
    return null;
  }
  return { chunkCount: result.chunkCount, lastIndexedAt };
}

/**
 * Index a document whose source is already stored — the deferred half of
 * `ingestDocument`, run by the ingest queue consumer.
 *
 * Idempotent on the way in: a document another attempt already indexed returns
 * untouched, so a duplicate delivery (or the boot sweep racing a job that
 * survived the restart) cannot embed the same content twice.
 */
export async function indexPendingRagDocument(
  tenantDbName: string,
  tenantId: string,
  projectId: string | undefined,
  ragModuleKey: string,
  documentId: string,
): Promise<void> {
  return runWithTenantScope(tenantDbName, async (db) => {
    const doc = await db.findRagDocumentById(documentId);
    if (!doc) {
      logger.warn('Skipping ingest job for a document that no longer exists', {
        documentId,
        ragModuleKey,
      });
      return;
    }
    if (doc.status === 'indexed') return;

    // A queued document whose service has been switched off is failed, not
    // retried: the job is acknowledged and re-ingesting is the operator's call
    // once the service is back.
    // A queued extraction that will not run must not keep saying it waits to be read.
    const settled = doc.extraction?.stage ? { extraction: settledExtraction(doc.extraction) } : {};
    const ragModule = await db.findRagModuleByKey(ragModuleKey, projectId);
    const off = await serviceOffReason({ tenantDbName, tenantId }, 'rag');
    if (off) {
      const refusal = new ServiceDisabledError(off);
      const failed = { status: 'failed' as const, errorMessage: `${refusal.code}: ${refusal.message}`, ...settled };
      // An overlapping re-ingest may have indexed it since it was read above: the totals follow the row, not that copy.
      if (ragModule) await writeDocumentLifecycle(db, ragModule, documentId, failed);
      else await db.updateRagDocument(documentId, failed);
      logger.warn('Deferred Knowledge Engine ingest refused: service is off', { documentId, ragModuleKey, code: refusal.code });
      return;
    }

    if (!ragModule) {
      await db.updateRagDocument(documentId, {
        status: 'failed',
        errorMessage: `Knowledge Engine module "${ragModuleKey}" not found`,
        ...settled,
      });
      return;
    }

    if (doc.tableSchema) {
      // Another run is on it (a re-index, or an import that queues its own job when it is done): it embeds these rows.
      if (tableRunActive(doc)) return;
      const before = await writeDocumentLifecycle(db, ragModule, documentId, {
        status: 'processing',
        errorMessage: null as unknown as undefined, // clears the last error on every provider
      });
      if (!before || tableRunActive(before)) return;
      try {
        await indexTableDocument(db, tenantDbName, tenantId, projectId, ragModule, doc, 'pending');
      } catch (error) {
        logger.error('Deferred Knowledge Engine table indexing failed', {
          documentId,
          ragModuleKey,
          error: error instanceof Error ? error.message : error,
        });
        throw error;
      }
      return;
    }

    // A document stored before its text exists (a scanned file whose OCR runs here, not in the upload request).
    const extractionPending = doc.extraction?.stage === 'queued' || doc.extraction?.stage === 'running';
    const text = extractionPending
      ? await extractQueuedDocument(db, tenantDbName, tenantId, projectId, ragModule, doc)
      : await loadSourceText(tenantDbName, tenantId, projectId, doc);
    // Nothing more to do for a queued extraction that failed: its row says why.
    if (extractionPending && text === undefined) return;
    if (!text) {
      await writeDocumentLifecycle(db, ragModule, documentId, {
        status: 'failed',
        errorMessage: 'Stored source text is unavailable for this document',
      });
      return;
    }

    // Deleted since the job started (its pages can take minutes to read): nothing is indexed for a row that is gone.
    if (!(await writeDocumentLifecycle(db, ragModule, documentId, { status: 'processing' }))) return;

    let run: IndexedRun;
    try {
      run = await indexDocumentContent({
        db,
        tenantDbName,
        tenantId,
        projectId,
        ragModule,
        chunkConfig: chunkConfigFor(ragModule, { chunkConfig: doc.chunkConfig }),
        documentId,
        fileName: doc.fileName,
        text,
        metadata: doc.metadata,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Ingestion failed';
      await writeDocumentLifecycle(db, ragModule, documentId, { status: 'failed', errorMessage: msg });
      logger.error('Deferred Knowledge Engine ingest failed', {
        documentId,
        ragModuleKey,
        error: msg,
      });
      throw error;
    }

    // Recorded outside the failure handling above, like ingestDocument.
    const indexed = await writeDocumentLifecycle(db, ragModule, documentId, {
      status: 'indexed',
      chunkCount: run.chunkCount,
      lastIndexedAt: new Date(),
    });
    if (!indexed) {
      // Deleted while it was being indexed: what this run wrote must not outlive the row.
      await removeVectors(
        tenantDbName, tenantId, projectId, ragModule,
        run.vectorIds,
        `ingest of document ${documentId}, deleted meanwhile`,
      );
      await db.deleteRagChunksByDocumentId(documentId).catch((err) => {
        logger.warn('Failed to delete the chunks of a document deleted during its ingest', { documentId, error: err });
      });
      return;
    }
    await removeOtherRuns(db, tenantDbName, tenantId, projectId, ragModule, documentId, run, undefined);
  });
}

/* ── File-based ingestion (file → markdown → chunk → embed → upsert) ── */

/** Formats we read as UTF-8 rather than handing to the markdown converter. */
function isPlainTextFile(fileName: string, contentType?: string): boolean {
  return Boolean(
    contentType?.startsWith('text/')
    || /\.(txt|md|csv|json|xml|html|htm)$/i.test(fileName),
  );
}

/**
 * Convert an uploaded file buffer to plain text/markdown without ingesting it.
 * Shares the same conversion rules as `ingestFile` so callers that only need
 * the extracted text (e.g. dataset generation, connectors) don't have to
 * re-implement it.
 *
 * Without a context the file is converted as before: no OCR, and pictures in
 * Word / HTML files become short placeholders instead of base64 data URIs (the
 * text goes to a model or an index, not to a page).
 */
export async function convertFileToText(
  fileName: string,
  fileData: Buffer,
  contentType?: string,
  ctx?: ConvertFileContext,
): Promise<string> {
  return (await convertFileToTextDetailed(fileName, fileData, contentType, ctx)).text;
}

/** `convertFileToText`, with the report of the extraction (pages read by OCR, engine, warnings). */
export async function convertFileToTextDetailed(
  fileName: string,
  fileData: Buffer,
  contentType?: string,
  ctx?: ConvertFileContext,
): Promise<ConvertFileResult> {
  if (isPlainTextFile(fileName, contentType)) {
    return { text: fileData.toString('utf-8'), report: { sourceType: 'converted', warnings: [] } };
  }

  const scope = ctx?.scope;
  // OCR needs a scope to run in; the module's own setting applies unless the caller named one (`null` = off).
  let ocr: OcrSettings | null | undefined = ctx?.ocr;
  if (ocr === undefined && scope) {
    let ragModule = ctx?.ragModule;
    if (!ragModule && ctx?.ragModuleKey) {
      const moduleKey = ctx.ragModuleKey;
      ragModule = (await runWithTenantScope(scope.tenantDbName, (db) => db.findRagModuleByKey(moduleKey, scope.projectId))) ?? undefined;
    }
    ocr = ragModule?.extraction?.ocr;
  }

  const conversion = await extractDocument({
    scope: scope ?? { tenantDbName: '', tenantId: '' },
    source: ctx?.source ?? 'knowledge-engine',
    fileName,
    data: fileData,
    ...(contentType ? { contentType } : {}),
    ...(scope && isOcrActive(ocr) ? { ocr } : {}),
    images: 'placeholder',
    ...(ctx?.signal ? { signal: ctx.signal } : {}),
    ...(ctx?.onProgress ? { onProgress: ctx.onProgress } : {}),
    ...(ctx?.budget ? { budget: ctx.budget } : {}),
    ...(ctx?.deadline !== undefined ? { deadline: ctx.deadline } : {}),
  });
  const markdown = conversion.text;
  if (!markdown || markdown.trim().length === 0) {
    // A scan whose OCR could not run or finish has no native text: say why, not "format not supported".
    const reason = ocrFallbackReason(conversion.report.warnings);
    if (reason) throw new RagOcrIncompleteError(fileName, reason, conversion.report.warnings);
    throw new Error(
      `Failed to convert "${fileName}" to text. The file format may not be supported.`,
    );
  }
  return { text: markdown, report: conversion.report };
}

/** How often the progress of a running extraction is written to its document. */
const EXTRACTION_PROGRESS_INTERVAL_MS = 5_000;

/**
 * The deferred half of an upload whose OCR is slow: reads the stored original, extracts its text and stores it on the
 * EXISTING row (a narrow patch of the source, size and extraction fields; the row itself, its folder and its access
 * stay as `ingestDocument` made them). Returns the text, or `undefined` when the document has been marked failed.
 */
async function extractQueuedDocument(
  db: Awaited<ReturnType<typeof getDatabase>>,
  tenantDbName: string,
  tenantId: string,
  projectId: string | undefined,
  ragModule: IRagModule,
  doc: IRagDocument,
): Promise<string | undefined> {
  const documentId = String(doc._id);
  const base: IRagDocumentExtraction = doc.extraction ?? { sourceType: 'ocr' };

  const original = await loadOriginalFile(tenantDbName, tenantId, projectId, doc);
  if (!original) {
    await writeDocumentLifecycle(db, ragModule, documentId, {
      status: 'failed',
      errorMessage: ORIGINAL_MISSING_MESSAGE,
      extraction: settledExtraction(base),
    });
    logger.warn('Deferred extraction found no stored original', { documentId, ragModuleKey: ragModule.key });
    return undefined;
  }

  await db.updateRagDocument(documentId, { extraction: { ...base, stage: 'running' } });

  // Progress is written at most every few seconds, one write at a time, and never after the run is over. A write
  // fires from a timer or a progress callback, long after this call went into an await: each one opens its own scope.
  const writeExtraction = (extraction: IRagDocumentExtraction) =>
    runWithTenantScope(tenantDbName, (scoped) => scoped.updateRagDocument(documentId, { extraction }));
  let closed = false;
  let lastWrite = 0;
  let latest: { completed: number; total: number } | undefined;
  let writes: Promise<unknown> = Promise.resolve();
  const onProgress = (progress: { completed: number; total: number }) => {
    latest = progress;
    const now = Date.now();
    if (closed || now - lastWrite < EXTRACTION_PROGRESS_INTERVAL_MS) return;
    lastWrite = now;
    writes = writes
      .then(() => (closed
        ? undefined
        : writeExtraction({ ...base, stage: 'running', progress })))
      .catch(() => undefined);
  };

  const heartbeat = setInterval(() => {
    writes = writes
      .then(() => (closed
        ? undefined
        : writeExtraction({ ...base, stage: 'running', ...(latest ? { progress: latest } : {}) })))
      .catch(() => undefined);
  }, EXTRACTION_HEARTBEAT_MS);
  heartbeat.unref?.();

  try {
    const ocr = base.requested !== undefined ? base.requested : ragModule.extraction?.ocr;
    const converted = await convertFileToTextDetailed(
      original.fileName,
      original.data,
      original.contentType ?? doc.contentType,
      {
        scope: { tenantDbName, tenantId, ...(projectId ? { projectId } : {}), userId: doc.createdBy },
        ragModule,
        ocr: isOcrActive(ocr) ? ocr : null,
        source: 'knowledge-engine',
        budget: 'background',
        onProgress,
      },
    );
    closed = true;
    clearInterval(heartbeat);
    await writes;

    // Reading the pages can take minutes: a document deleted in the meantime is not brought back.
    if (!(await db.findRagDocumentById(documentId))) {
      logger.info('Deferred extraction finished for a document deleted meanwhile; not indexing it', {
        documentId,
        ragModuleKey: ragModule.key,
      });
      return undefined;
    }

    const stored = await storeDocumentSource({
      tenantDbName,
      tenantId,
      projectId,
      ragModule,
      fileName: doc.fileName,
      contentType: doc.contentType,
      text: converted.text,
      createdBy: doc.createdBy,
    });
    await db.updateRagDocument(documentId, {
      ...sourceRowFields(stored, doc, true),
      size: Buffer.byteLength(converted.text, 'utf-8'),
      extraction: documentExtractionOf(converted.report, { fileHash: base.fileHash, requested: base.requested }),
    });
    return converted.text;
  } catch (error) {
    closed = true;
    clearInterval(heartbeat);
    await writes;
    const msg = error instanceof Error ? error.message : 'Extraction failed';
    await writeDocumentLifecycle(db, ragModule, documentId, {
      status: 'failed',
      errorMessage: msg,
      extraction: failedExtraction(base, error),
    });
    logger.error('Deferred Knowledge Engine extraction failed', { documentId, ragModuleKey: ragModule.key, error: msg });
    throw error;
  }
}

/**
 * Decides whether (and how) OCR applies to an uploaded file: the request's setting beats the module's, and a file
 * OCR cannot add anything to never costs a module lookup. `deferred` = the extraction runs in the ingest job.
 */
async function planFileExtraction(
  tenantDbName: string,
  projectId: string | undefined,
  request: {
    ragModuleKey: string;
    fileName: string;
    contentType?: string;
    extraction?: { ocr?: OcrSettings | null };
    deferIndexing?: boolean;
    deferExtraction?: boolean;
  },
): Promise<{ ocr?: OcrSettings; deferred: boolean }> {
  const override = request.extraction?.ocr;
  if (override === null || isPlainTextFile(request.fileName, request.contentType)) return { deferred: false };
  // The widest setting there is: is this the kind of file OCR can ever apply to?
  if (!isOcrCandidate(request.fileName, request.contentType, { mode: 'always', images: true })) return { deferred: false };

  return runWithTenantScope(tenantDbName, async (db) => {
    const ragModule = await db.findRagModuleByKey(request.ragModuleKey, projectId);
    // No OCR is spent for a module that is missing or off: `ingestDocument` answers that with its own error.
    if (!ragModule || ragModule.status !== 'active') return { deferred: false };
    const ocr = effectiveOcr(override, ragModule.extraction?.ocr);
    if (!isOcrActive(ocr) || !isOcrCandidate(request.fileName, request.contentType, ocr)) return { deferred: false };

    // The pending row needs the original to be kept: that is the module's bucket.
    const deferred = Boolean(ragModule.fileBucketKey && (request.deferIndexing || request.deferExtraction));
    return { ocr, deferred };
  });
}

/**
 * Ingest a file into a Knowledge Engine module.
 * Converts the file to markdown/text using @cognipeer/to-markdown, then
 * delegates to ingestDocument for chunking + embedding + vector upsert. The
 * bytes travel with it so the module's bucket can keep the original.
 */
export async function ingestFile(
  tenantDbName: string,
  tenantId: string,
  projectId: string | undefined,
  request: {
    ragModuleKey: string;
    fileName: string;
    fileData: Buffer;
    contentType?: string;
    metadata?: Record<string, unknown>;
    chunkConfig?: IRagChunkConfig;
    /**
     * OCR for this file only: a setting replaces the module's, `null` switches it off. Absent = the module's
     * `extraction.ocr`. Without any OCR the file is converted as it always was.
     */
    extraction?: { ocr?: OcrSettings | null };
    force?: boolean;
    /**
     * Defer chunking + embedding to the ingest queue. File→text conversion
     * still runs here, unless OCR applies and `deferExtraction`/`deferIndexing`
     * hands that to the queue too (the module needs a file bucket for the
     * original): the bytes have to become text before the document can be
     * indexed, and the stored text is what the job indexes.
     */
    deferIndexing?: boolean;
    /** Folder and permissions (see RagIngestRequest.placement). */
    placement?: RagDocumentPlacementInput;
    /** The caller's access scope (see RagIngestInput.access). */
    access?: RagAccessScope;
    /**
     * When OCR applies, store the upload and extract its text in the ingest job, so the request does not wait for
     * the pages to be read. The returned document is `pending`.
     */
    deferExtraction?: boolean;
    /** Stops the OCR run of an inline extraction when the caller has gone. */
    signal?: AbortSignal;
    createdBy: string;
  },
): Promise<RagDocument> {
  await assertServiceEnabled({ tenantDbName, tenantId }, 'rag');
  await enforceServiceQuota(
    { tenantDbName, tenantId, projectId },
    { domain: 'rag', resourceKey: request.ragModuleKey, cost: { requests: 1, units: 1 } },
  );
  const isPlainText = isPlainTextFile(request.fileName, request.contentType);

  const plan = await planFileExtraction(tenantDbName, projectId, request);
  // Recorded only: a hash of the bytes never makes an upload return an existing document.
  const fileHash = plan.ocr ? fileHashOf(request.fileData) : undefined;

  const ingest = (
    content: string,
    extraction: IRagDocumentExtraction | undefined,
    deferred: boolean,
  ) => ingestDocumentUnchecked(tenantDbName, tenantId, projectId, {
    ragModuleKey: request.ragModuleKey,
    fileName: request.fileName,
    content,
    fileData: request.fileData,
    contentType: request.contentType,
    chunkConfig: request.chunkConfig,
    ...(extraction ? { extraction } : {}),
    force: request.force,
    deferIndexing: deferred ? true : request.deferIndexing,
    metadata: {
      ...request.metadata,
      _sourceType: isPlainText ? 'text' : 'converted',
    },
    ...(request.placement ? { placement: request.placement } : {}),
    ...(request.access ? { access: request.access } : {}),
    createdBy: request.createdBy,
  });

  const extractInline = async () => {
    try {
      const converted = await convertFileToTextDetailed(request.fileName, request.fileData, request.contentType, {
        scope: { tenantDbName, tenantId, ...(projectId ? { projectId } : {}), userId: request.createdBy },
        ocr: plan.ocr ?? null,
        source: 'knowledge-engine',
        budget: 'inline',
        ...(request.signal ? { signal: request.signal } : {}),
      });
      return {
        text: converted.text,
        extraction: plan.ocr ? documentExtractionOf(converted.report, { fileHash, requested: plan.ocr }) : undefined,
      };
    } catch (error) {
      if (error instanceof Error && error.message.includes('Failed to convert')) {
        throw error;
      }
      throw new Error(
        `File conversion failed for "${request.fileName}": ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  };

  if (plan.deferred) {
    // The row is created by ingestDocument with an empty text; the ingest job extracts it.
    try {
      return await ingest('', { sourceType: 'ocr', stage: 'queued', fileHash, requested: plan.ocr }, true);
    } catch (error) {
      // The original could not be stored, so the job would have nothing to read: extract in this request instead.
      if (!(error instanceof RagOriginalMissingError)) throw error;
      logger.warn('Original upload was not stored; extracting inline instead of deferring', {
        ragModuleKey: request.ragModuleKey,
        fileName: request.fileName,
      });
    }
  }

  // A refused folder or permission entry fails before the pages are read, as on the deferred path (ingestDocument
  // checks it again; a path's folders already exist by then).
  if (plan.ocr && hasRagPlacement(request.placement)) {
    await runWithTenantScope(tenantDbName, async (db) => {
      const ragModule = await db.findRagModuleByKey(request.ragModuleKey, projectId);
      if (ragModule) {
        await prepareRagDocumentPlacement(
          db,
          { tenantDbName, tenantId, projectId, actor: request.createdBy },
          ragModule,
          request.placement!,
          request.access ?? request.placement!.scope,
        );
      }
    });
  }

  const inline = await extractInline();
  return ingest(inline.text, inline.extraction, false);
}

/* ── Query (embed → vector search) ───────────────────────────────────── */

/**
 * A table record that matches is read whole: every part of the matched row's own record (the same document, module,
 * key and version), in order. The parts of shown-only text have no vector of their own, so this is how they reach the
 * reader. The parts of all matches are read in one lookup; each match takes only its own.
 */
async function withTableRecordParts(
  db: Awaited<ReturnType<typeof getDatabase>>,
  matches: RagQueryMatch[],
  chunkByVectorId: Map<string, IRagChunk>,
): Promise<RagQueryMatch[]> {
  const wanted = new Map<string, IRagChunk>();
  for (const match of matches) {
    const row = chunkByVectorId.get(match.id);
    if (row && isTableRecordRow(row) && recordPartVectorIds(row).length > 1) wanted.set(match.id, row);
  }
  if (wanted.size === 0) return matches;
  try {
    const ids = [...new Set([...wanted.values()].flatMap(recordPartVectorIds))];
    const parts = await db.findRagChunksByVectorIds(ids);
    return matches.map((match) => {
      const row = wanted.get(match.id);
      return row ? { ...match, content: recordPartsText(row, parts) } : match;
    });
  } catch (err) {
    logger.warn('Failed to read the other parts of a table record', { error: err });
    return matches;
  }
}

/**
 * Small-to-big retrieval: the small chunk is what got embedded and matched, but
 * what the model reads is a wider window of the document around it, cut from
 * the stored source using the chunk's recorded offsets.
 *
 * The source is read once per document, not once per match — several matches
 * from the same document are the normal case, and each read can be a bucket
 * round trip.
 *
 * The module's `parentWindowSize` is what turns this on; a per-document
 * override only changes the width. Honouring an override on a module that has
 * the feature off would mean fetching every match's document on every query
 * just to discover it usually says nothing.
 */
async function applyParentWindows(params: {
  db: Awaited<ReturnType<typeof getDatabase>>;
  tenantDbName: string;
  tenantId: string;
  projectId: string | undefined;
  ragModule: IRagModule;
  matches: RagQueryMatch[];
  chunkByVectorId: Map<string, IRagChunk>;
}): Promise<RagQueryMatch[]> {
  const { db, ragModule, matches, chunkByVectorId } = params;
  const moduleWindowSize = ragModule.chunkConfig.parentWindowSize;
  if (!moduleWindowSize || moduleWindowSize <= 0 || matches.length === 0) return matches;

  // A document indexed from screened text is windowed from its chunk rows (its offsets do not fit the original, and
  // the original holds what screening removed); every other document from its stored source, as before.
  const fromSource = new Set<string>();
  const fromRows = new Set<string>();
  for (const match of matches) {
    if (!match.documentId) continue;
    // A table record is whole on its own: its neighbours are other records, not its context.
    if (isTableRecordRow(chunkByVectorId.get(match.id))) continue;
    (cutFromScreenedText(chunkByVectorId.get(match.id)) ? fromRows : fromSource).add(match.documentId);
  }
  if (fromSource.size === 0 && fromRows.size === 0) return matches;

  const windowSizes = new Map<string, number>();
  const sources = new Map<string, string>();
  const rowsByDocument = new Map<string, IRagChunk[]>();
  await Promise.all([...new Set([...fromSource, ...fromRows])].map(async (documentId) => {
    const document = await db.findRagDocumentById(documentId);
    if (!document) return;
    windowSizes.set(documentId, chunkConfigFor(ragModule, document).parentWindowSize ?? moduleWindowSize);
    if (fromSource.has(documentId)) {
      const text = await loadSourceText(params.tenantDbName, params.tenantId, params.projectId, document);
      if (text) sources.set(documentId, text);
    }
    if (fromRows.has(documentId)) rowsByDocument.set(documentId, await db.findRagChunksByDocumentId(documentId));
  }));

  if (sources.size === 0 && rowsByDocument.size === 0) {
    logger.warn('Parent windows are configured but no document source could be read', {
      ragModuleKey: ragModule.key,
      documentCount: fromSource.size + fromRows.size,
    });
    return matches;
  }

  return matches.map((match) => {
    const chunk = chunkByVectorId.get(match.id);
    const windowSize = match.documentId ? windowSizes.get(match.documentId) : undefined;
    if (!chunk || !match.documentId || !windowSize) return match;
    if (cutFromScreenedText(chunk)) {
      // Only the rows of the run that wrote this chunk: another run's offsets belong to another cut of the text.
      const generation = generationOfRow(ragModule.key, chunk.documentId, chunk);
      const rows = (rowsByDocument.get(match.documentId) ?? [])
        .filter((row) => generationOfRow(ragModule.key, row.documentId, row) === generation);
      const window = resolveParentWindowFromChunks(rows, chunk, windowSize);
      return window ? { ...match, content: window } : match;
    }
    const source = sources.get(match.documentId);
    if (!source) return match;
    const window = resolveParentWindow(source, chunk, windowSize);
    return window ? { ...match, content: window } : match;
  });
}

export interface RagQueryOptions {
  signal?: AbortSignal;
  /**
   * Who is reading. Only knowledge bases with access control look at it; for
   * those, a query without a caller (and without `access`) sees only what is
   * open to everyone.
   */
  caller?: KbCaller;
  /** A scope already resolved for this module (the answer service resolves one per request). */
  access?: RagAccessScope;
}

/**
 * The access scope a query runs with, or undefined when the module has no
 * access control (the query then runs exactly as it always did).
 */
async function resolveQueryAccess(
  tenantDbName: string,
  tenantId: string,
  ragModule: IRagModule,
  options: RagQueryOptions | undefined,
): Promise<RagAccessScope | undefined> {
  if (ragModule.access?.enabled !== true) return undefined;
  const given = options?.access;
  if (
    given
    && given.enabled
    && given.moduleKey === ragModule.key
    && (given.projectId ?? '') === (ragModule.projectId ?? '')
  ) {
    return given;
  }
  return resolveRagAccess({
    tenantDbName,
    tenantId,
    module: ragModule,
    caller: options?.caller ?? anonymousKbCaller('unknown'),
  });
}

/** The driver behind a vector provider key, for planning a filtered search; undefined when it cannot be read. */
async function vectorDriverOf(
  db: DatabaseProvider,
  tenantId: string,
  providerKey: string,
  projectId: string | undefined,
): Promise<string | undefined> {
  try {
    const record = await db.findProviderByKey(tenantId, providerKey, projectId || undefined);
    return record ? storageCapabilityDriverOf('vector', record) : undefined;
  } catch {
    return undefined;
  }
}

/** Who stored a match: the module key and project its chunk row carries, or only the key its vector names. */
interface MatchOwner {
  key: string;
  /** '' for a row stored without a project; absent when only the vector's `_ragModule` tells. */
  projectId?: string;
}

/**
 * Takes the matches of OTHER modules with access control out of a search that did not check access (a module without
 * it, or a caller who skips it). Two modules on one vector index get each other's vectors back when one of them does
 * not isolate itself, or when a module of another project with the same key keeps its vectors in the same index, and
 * with them text that the other module's checks guard.
 *
 * A match belongs to the module its stored chunk names, in the chunk's project (a project's own module of that key,
 * else the workspace-wide one); a chunk of this module's key stored in another project is another module's. A chunk
 * row written before rows carried a project, and a vector without a chunk row (it has only its `_ragModule`), are
 * judged by key, as such documents are: controlled when any other module of the tenant with that key has access
 * control on. The modules are looked up only when a match may be another module's (never for a module that has its
 * index to itself); when they cannot be looked up, those matches are dropped.
 */
async function withoutControlledOtherModules(
  db: DatabaseProvider,
  ragModule: IRagModule,
  matches: VectorQueryMatch[],
  chunks: ReadonlyMap<string, IRagChunk>,
): Promise<VectorQueryMatch[]> {
  const ownProject = ragModule.projectId ? String(ragModule.projectId) : '';
  const owners = new Map<VectorQueryMatch, MatchOwner>();
  for (const match of matches) {
    const chunk = chunks.get(match.id);
    if (typeof chunk?.ragModuleKey === 'string' && chunk.ragModuleKey !== '') {
      const projectId = chunk.projectId ? String(chunk.projectId) : '';
      // A workspace-wide module stores its rows in whichever project wrote them; a project's module, in its project.
      const own = chunk.ragModuleKey === ragModule.key && (ownProject === '' || projectId === ownProject);
      if (!own) owners.set(match, { key: chunk.ragModuleKey, projectId });
      continue;
    }
    const named = match.metadata?._ragModule;
    if (typeof named === 'string' && named !== '' && named !== ragModule.key) owners.set(match, { key: named });
  }
  if (owners.size === 0) return matches;

  let controlled: (owner: MatchOwner) => boolean;
  try {
    const modules = await db.listRagModules();
    const projectOf = (other: IRagModule) => (other.projectId ? String(other.projectId) : '');
    const isSelf = (other: IRagModule) => other.key === ragModule.key && projectOf(other) === ownProject;
    const controlledKeys = new Set(
      modules.filter((other) => other.access?.enabled === true && !isSelf(other)).map((other) => other.key),
    );
    controlled = (owner) => {
      if (!owner.projectId) return controlledKeys.has(owner.key);
      const owning = modules.find((other) => other.key === owner.key && projectOf(other) === owner.projectId)
        ?? modules.find((other) => other.key === owner.key && projectOf(other) === '');
      return owning ? owning.access?.enabled === true : controlledKeys.has(owner.key);
    };
  } catch (error) {
    logger.warn('Could not tell which modules on this vector index have access control; dropping their matches', {
      ragModuleKey: ragModule.key,
      error: error instanceof Error ? error.message : error,
    });
    controlled = () => true;
  }

  const kept = matches.filter((match) => {
    const owner = owners.get(match);
    return !owner || !controlled(owner);
  });
  if (kept.length < matches.length) {
    logger.debug('Dropped matches of other modules with access control that share the vector index', {
      ragModuleKey: ragModule.key,
      dropped: matches.length - kept.length,
    });
  }
  return kept;
}

/** What `runRagQuery` learned about the module, for the failure path in `queryRag`. */
interface RagQueryState {
  moduleFound: boolean;
  key?: string;
  projectId?: string;
}

/**
 * Runs a knowledge-base query and feeds the health rollup. Success is recorded
 * by `runRagQuery` (it knows the match count); a failure anywhere in the
 * pipeline is recorded here as an error (or cancelled when the caller aborted)
 * plus a usage event, then rethrown unchanged. Failures are deliberately NOT
 * written to `rag_query_logs`: that collection feeds the zero-result panel and
 * the score histogram, which would misread an error row as an empty search.
 */
export async function queryRag(
  tenantDbName: string,
  tenantId: string,
  projectId: string | undefined,
  request: RagQueryRequest,
  options?: RagQueryOptions,
): Promise<RagQueryResult> {
  await assertServiceEnabled({ tenantDbName, tenantId }, 'rag');
  await enforceServiceQuota(
    { tenantDbName, tenantId, projectId },
    { domain: 'rag', resourceKey: request.ragModuleKey, cost: { requests: 1 } },
  );
  const startTime = Date.now();
  const state: RagQueryState = { moduleFound: false };
  try {
    // In the work it is part of, or in its own: the reranker's model calls must know what passages they carry.
    return await withKnowledgeExposure(() => runRagQuery(tenantDbName, tenantId, projectId, request, options, state));
  } catch (err) {
    // An unknown module key and a rejected request filter are caller mistakes,
    // not knowledge-base faults: recording them would mint a health row per
    // mistyped key and push the error rate up for a healthy knowledge base.
    if (state.moduleFound && !(err instanceof VectorFilterError)) {
      const aborted = options?.signal?.aborted === true
        || (err instanceof Error && err.name === 'AbortError');
      const latencyMs = Date.now() - startTime;
      recordEntityMetric({
        tenantDbName,
        tenantId,
        projectId: state.projectId ?? projectId,
        entityType: 'kb',
        entityKey: state.key ?? request.ragModuleKey,
        source: 'service',
        outcome: aborted ? 'cancelled' : 'error',
        latencyMs,
      });
      recordUsageEvent({
        tenantDbName,
        tenantId,
        projectId,
        service: 'rag',
        refKey: request.ragModuleKey,
        status: aborted ? 'cancelled' : 'error',
        latencyMs,
      });
    }
    throw err;
  }
}

async function runRagQuery(
  tenantDbName: string,
  tenantId: string,
  projectId: string | undefined,
  request: RagQueryRequest,
  options: RagQueryOptions | undefined,
  state: RagQueryState,
): Promise<RagQueryResult> {
  const signal = options?.signal;
  const startTime = Date.now();
  return runWithTenantScope(tenantDbName, async (db) => {
    const ragModule = await db.findRagModuleByKey(request.ragModuleKey, projectId);
    if (!ragModule) throw new Error(`Knowledge Engine module "${request.ragModuleKey}" not found`);
    // A switched-off module is not queried. Checked before moduleFound is set so
    // the refusal is not recorded as a health fault of the knowledge base.
    if (ragModule.status !== 'active') throw new RagModuleInactiveError();
    // PII / guardrail screening of the question (module `safety.query`, opt-in), before it is embedded, searched,
    // reranked or logged. Also before moduleFound: a refused question is the caller's, not a fault of the knowledge base.
    const safetyScope = safetyScopeOf(tenantDbName, tenantId, ragModule, projectId);
    let screenedQuery: string;
    try {
      screenedQuery = await screenRagQuery(safetyScope, ragModule, request.query);
    } catch (error) {
      if (error instanceof RagSafetyBlockedError) recordRagQueryRefusal(safetyScope, ragModule, request.query, error);
      throw error;
    }
    if (screenedQuery !== request.query) request = { ...request, query: screenedQuery };
    state.moduleFound = true;
    state.key = ragModule.key;
    state.projectId = ragModule.projectId;

    // 1. Embed the query — and, when the module has access control, work out
    //    meanwhile what the caller may read.
    const embeddingStartedAt = Date.now();
    let embeddingMs = 0;
    const [[queryEmbedding], access] = await Promise.all([
      getEmbeddings(
        tenantDbName,
        projectId ?? '',
        ragModule.embeddingModelKey,
        [request.query],
        signal,
      ).then((embeddings) => {
        embeddingMs = Date.now() - embeddingStartedAt;
        return embeddings;
      }),
      resolveQueryAccess(tenantDbName, tenantId, ragModule, options),
    ]);

    // 2. Build the metadata filter: the module's standing filter ANDed with the
    //    caller's and, when the module is isolated, with its own key — after
    //    validating the request filter and checking it only touches fields the
    //    module exposes.
    validateFilterDocument(request.filter, 'Invalid filter');
    if (request.filterSource === 'untrusted') {
      assertUntrustedFilterAllowed(request.filter, ragModule.filterableFields);
    }
    assertFilterFieldsAllowed(request.filter, ragModule.filterableFields);
    const isolated = await resolveModuleIsolation(db, ragModule);
    const filter = mergeFilters(
      ragModule.defaultFilter,
      request.filter,
      isolated ? { _ragModule: ragModule.key } : undefined,
    );

    // 3. Query vector store. If reranker is configured, oversample candidates
    //    so the reranker has more to work with.
    const topK = normalizeRagTopK(request.topK, normalizeRagTopK(ragModule.defaultTopK, 5));
    const minScore = request.minScore ?? ragModule.defaultMinScore;
    const useReranker = Boolean(ragModule.rerankerKey);
    const oversampleMultiplier = ragModule.rerankerOversample ?? 3;
    const fetchTopK = useReranker ? Math.max(topK, topK * oversampleMultiplier) : topK;
    const hybrid = ragModule.hybrid?.enabled === true;

    const searchStore = (fetch: number, aclFilter?: Record<string, unknown>) => queryVectorIndex(tenantDbName, tenantId, projectId ?? '', {
      providerKey: ragModule.vectorProviderKey,
      indexKey: ragModule.vectorIndexKey,
      query: {
        vector: queryEmbedding,
        topK: fetch,
        // The access part is a system guard: ANDed after the caller's filter was checked against filterableFields.
        filter: aclFilter ? (filter ? { $and: [filter, aclFilter] } : aclFilter) : filter,
        // The keyword half needs the words themselves — an embedding carries no
        // signal for an error code, a SKU or a part number.
        ...(hybrid ? {
          text: request.query,
          hybrid: {
            mode: ragModule.hybrid?.mode,
            alpha: ragModule.hybrid?.alpha,
            k: ragModule.hybrid?.k,
          },
        } : {}),
      },
    }, ...(signal ? [{ signal }] as const : []));

    const vectorStartedAt = Date.now();
    let vectorMatches: VectorQueryMatch[];
    // Keyed by vectorId and holding the whole row, because a parent window needs
    // the chunk's charStart/charEnd as well as its text.
    let chunkByVectorId: Map<string, IRagChunk> = new Map();
    let aclStats: RagAclSearchStats | undefined;
    if (access?.enforced) {
      // Access control: only documents the caller may read reach anything below
      // (hydration, the reranker, the threshold, the logs). See ragAclSearch.ts.
      const driver = await vectorDriverOf(db, tenantId, ragModule.vectorProviderKey, projectId);
      const acl = await runRagAclSearch({
        db,
        scope: access,
        moduleKey: ragModule.key,
        moduleProjectId: ragModule.projectId,
        driver,
        operators: driver ? vectorFilterOperatorsOf(driver) : [],
        pushdownBroken: isAclPushdownBroken(tenantDbName, ragModule.vectorProviderKey),
        fetchTopK,
        topK,
        hybrid,
        search: async (fetch, aclFilter) => searchStore(fetch, aclFilter),
        onPushdownRefused: (error) => {
          markAclPushdownBroken(tenantDbName, ragModule.vectorProviderKey);
          logger.warn('Vector store refused the document-id filter; filtering after the search instead', {
            ragModuleKey: ragModule.key,
            driver,
            error: error instanceof Error ? error.message : String(error),
          });
        },
        signal,
      });
      vectorMatches = acl.matches;
      chunkByVectorId = acl.chunks;
      aclStats = acl.stats;
    } else {
      vectorMatches = (await searchStore(fetchTopK)).matches;
    }

    // Time spent in the vector store alone (with access control: plus the
    // document checks around it). This used to be measured from the very start
    // of the request, which hid where the time actually went.
    const vectorLatencyMs = Date.now() - vectorStartedAt;

    // 4. Hydrate chunk content from MongoDB (done above, and verified, when access control applied)
    const hydrateStartedAt = Date.now();
    const vectorIds = vectorMatches.map((m) => m.id).filter(Boolean);
    if (!aclStats && vectorIds.length > 0) {
      try {
        const storedChunks = await db.findRagChunksByVectorIds(vectorIds);
        chunkByVectorId = new Map(storedChunks.map((c) => [c.vectorId, c]));
      } catch (err) {
        logger.warn('Failed to hydrate chunk content from MongoDB', { error: err });
      }
    }
    const hydrateLatencyMs = Date.now() - hydrateStartedAt;

    // A search that did not check access (the checks above keep to this module's own documents) must not hand on what
    // another module with access control keeps on the same index. Before anything reads the matches: the reranker, the
    // parent windows and the response all work from what is left.
    if (!aclStats) vectorMatches = await withoutControlledOtherModules(db, ragModule, vectorMatches, chunkByVectorId);

    // 5. Map results
    let matches: RagQueryMatch[] = vectorMatches.map((m) => ({
      id: m.id,
      score: m.score,
      denseScore: m.denseScore,
      lexicalScore: m.lexicalScore,
      content: chunkByVectorId.get(m.id)?.content ?? resolveMetadataContent(m.metadata),
      metadata: m.metadata,
      documentId: typeof m.metadata?._documentId === 'string'
        ? m.metadata._documentId
        // with access control every match was verified against its stored chunk, which names the document
        : (aclStats ? chunkByVectorId.get(m.id)?.documentId : undefined),
      fileName: typeof m.metadata?._fileName === 'string' ? m.metadata._fileName : undefined,
      chunkIndex: typeof m.metadata?._chunkIndex === 'number' ? m.metadata._chunkIndex : undefined,
    }));

    // A table record that matches is read whole: the parts of shown-only text have no vector of their own.
    matches = await withTableRecordParts(db, matches, chunkByVectorId);

    // Vectors written outside our ingest pipeline have no rag_chunks row, so their
    // text can only come from vector metadata. Without this warning the empty
    // passages reach the LLM silently and it answers from nothing.
    const contentlessCount = matches.filter((m) => !(m.content ?? '').trim()).length;
    if (contentlessCount > 0) {
      logger.warn('RAG matches resolved with no content', {
        ragModuleKey: request.ragModuleKey,
        contentlessCount,
        totalMatches: matches.length,
        hint: 'Vectors not ingested through this product must carry their text in vector metadata '
          + `(one of: ${CONTENT_METADATA_KEYS.join(', ')}).`,
      });
    }

    // 5a. Passages of documents not open to everyone go on from here: the work this query is part of (an agent turn, an
    //     evaluation item...) is marked before anything below - the reranker's model calls included - can copy them.
    let restricted = false;
    if (ragModule.access?.enabled === true) {
      const handedOn = matches.filter((m) => (m.content ?? '').trim());
      if (handedOn.length > 0) {
        const ids = [...new Set(handedOn.map((m) => m.documentId).filter((id): id is string => typeof id === 'string' && id.length > 0))];
        const rows = ids.length > 0 ? await db.findRagDocumentsByIds(ids) : [];
        const byId = new Map(rows.map((row) => [String(row._id), row]));
        restricted = (await noteRestrictedDocuments({
          tenantDbName,
          tenantId,
          module: ragModule,
          // A passage that names no document cannot be judged: it counts as closed.
          documents: handedOn.map((m) => (m.documentId ? byId.get(m.documentId) : undefined)),
        })) !== null;
      }
    }

    // 5b. Optional reranker pass.
    let rerankLatencyMs: number | undefined;
    if (useReranker && matches.length > 0 && ragModule.rerankerKey) {
      try {
        const rerankerInput = matches
          .map((m) => ({
            id: m.id,
            content: m.content ?? '',
            score: m.score,
            metadata: m.metadata,
          }))
          .filter((d) => d.content.length > 0);
        if (rerankerInput.length > 0) {
          const rerankResult = await runReranker(
            tenantDbName,
            tenantId,
            projectId,
            ragModule.rerankerKey,
            {
              query: request.query,
              documents: rerankerInput,
              topN: topK,
              source: 'rag',
              ragModuleKey: request.ragModuleKey,
            },
            // Part of the query, which the `rag` limits already counted.
            { quota: false },
          );
          rerankLatencyMs = rerankResult.latencyMs;
          // Re-build matches in reranker-determined order. Preserve original
          // vector score under `vectorScore` for inspection.
          const byId = new Map(matches.map((m) => [m.id, m]));
          matches = rerankResult.results
            .map((r) => {
              const original = r.id ? byId.get(r.id) : undefined;
              if (!original) return null;
              return {
                ...original,
                score: r.score,
                vectorScore: r.originalScore,
              } as RagQueryMatch;
            })
            .filter((v): v is RagQueryMatch => v !== null);
        }
      } catch (err) {
        logger.warn('Reranker failed, falling back to vector order', { error: err });
      }
    }

    // What the store actually returned. Recorded because "nothing was retrieved"
    // and "the threshold discarded everything" look identical in matchCount alone
    // and want opposite fixes.
    const preFilterMatchCount = matches.length;
    // The best score BEFORE the threshold ran. Taken here rather than from the
    // survivors because a query the threshold emptied would otherwise be logged
    // with topScore 0 — and the zero-result panel and the score histogram exist
    // precisely to explain those queries and to re-tune the threshold that
    // emptied them, so a zero is the one value that tells them nothing.
    const bestRetrievedScore = matches.length > 0
      ? Math.max(...matches.map(rankedScoreOf))
      : 0;

    // 5c. Apply the minimum score threshold, if configured. See rankedScoreOf for
    //     why the threshold is compared against the pipeline's final score and
    //     never against a preserved retrieval-time similarity.
    if (typeof minScore === 'number' && minScore > 0) {
      matches = matches.filter((m) => rankedScoreOf(m) >= minScore);
    }

    // 5d. Apply final topK (in case reranker skipped or returned more).
    matches = matches.slice(0, topK);

    // 5e. Small-to-big: swap each match's text for the window around it in the
    //     document's source. Deliberately after the slice — the reranker has to
    //     score the passage that was actually retrieved, and only the surviving
    //     matches are worth the source read.
    matches = await applyParentWindows({
      db,
      tenantDbName,
      tenantId,
      projectId,
      ragModule,
      matches,
      chunkByVectorId,
    });

    // 5f. PII / guardrail screening of every passage handed on (module `safety.retrieval`, opt-in): after the parent
    //     window, so the text screened is the text returned.
    const screened = await screenRetrievedMatches(safetyScopeOf(tenantDbName, tenantId, ragModule, projectId), ragModule, matches);
    matches = screened.matches;

    const scores = matches.map((m) => rankedScoreOf(m));
    const latencyMs = Date.now() - startTime;

    // 6. Log the query.
    // No tokens — query embedding flows through the models service.
    const attribution = recordUsageEvent({
      tenantDbName,
      tenantId,
      projectId,
      service: 'rag',
      refKey: request.ragModuleKey,
      status: 'success',
      latencyMs,
      units: { matches: matches.length },
    });
    recordEntityMetric({
      tenantDbName,
      tenantId,
      projectId: ragModule.projectId ?? projectId,
      entityType: 'kb',
      entityKey: ragModule.key,
      source: 'service',
      outcome: 'ok',
      latencyMs,
      emptyResults: matches.length === 0 ? 1 : 0,
    });
    // Where the time actually went. vectorLatencyMs used to be computed and then
    // thrown away unless a reranker ran, which made slow searches undiagnosable.
    logger.debug('RAG query timing', {
      ragModuleKey: request.ragModuleKey,
      totalMs: latencyMs,
      embeddingMs,
      vectorMs: vectorLatencyMs,
      rerankMs: rerankLatencyMs,
      hydrateMs: hydrateLatencyMs,
      matches: matches.length,
    });

    // Telemetry off the critical path — this insert was adding a full DB round
    // trip to every search.
    fireAndForget('rag-query-log', async () => {
      await db.createRagQueryLog({
        userId: attribution.userId,
        apiTokenId: attribution.apiTokenId,
        actorType: attribution.actorType,
        tenantId,
        projectId,
        ragModuleKey: request.ragModuleKey,
        query: request.query,
        topK,
        matchCount: matches.length,
        preFilterMatchCount,
        // topScore describes RETRIEVAL — the best thing the store had, threshold
        // or no threshold — because that is what the histogram tunes the
        // threshold against. avgScore describes the ANSWER: how good the passages
        // that actually reached the caller were. Both on the scale rankedScoreOf
        // defines, so neither can mix rank confidence with similarity.
        topScore: bestRetrievedScore,
        avgScore: scores.length > 0 ? scores.reduce((sum, s) => sum + s, 0) / scores.length : 0,
        ...(typeof minScore === 'number' ? { minScoreApplied: minScore } : {}),
        hybrid,
        latencyMs,
        metadata: {
          embeddingMs,
          vectorLatencyMs,
          // an application's token acted for the person in `userId` (the token is `apiTokenId`)
          ...(attribution.via ? { via: attribution.via } : {}),
          // counts only: which plan ran and how many candidates the checks removed
          ...(aclStats ? {
            acl: {
              mode: aclStats.mode,
              dropped: aclStats.dropped,
              ...(aclStats.retried ? { retried: true } : {}),
              ...(aclStats.fellBack ? { fellBack: true } : {}),
            },
          } : {}),
          ...(screened.dropped > 0 ? { safetyDropped: screened.dropped } : {}),
          ...(useReranker ? {
            reranked: true,
            rerankerKey: ragModule.rerankerKey,
            rerankLatencyMs,
          } : {}),
        },
      });
    });

    return {
      matches,
      query: request.query,
      ragModuleKey: request.ragModuleKey,
      latencyMs,
      // Echoed so the API layer can shape the payload. Internal consumers
      // (answer service, agents, MCP tool) keep the full match set regardless —
      // they need documentId/fileName for citations and grouping.
      responseDetail: ragModule.responseDetail ?? 'full',
      ...(restricted ? { restricted: true } : {}),
    };
  });
}

/**
 * Applies a module's `responseDetail` setting to a query result, producing the
 * JSON payload the public query endpoints return. 'text' strips everything but
 * the chunk text; 'full' (default) is the complete match.
 */
export function shapeRagQueryResponse(result: RagQueryResult): Record<string, unknown> {
  // `restricted` is for the server's own stored copies, not part of the response.
  const { responseDetail, matches, restricted: _restricted, ...rest } = result;
  return {
    ...rest,
    matches: responseDetail === 'text'
      ? matches.map((m) => ({ content: m.content }))
      : matches,
  };
}

/* ── Delete document (remove chunks from vector store) ───────────────── */

export async function deleteRagDocument(
  tenantDbName: string,
  tenantId: string,
  projectId: string | undefined,
  request: RagDocumentDeleteRequest,
): Promise<boolean> {
  return runWithTenantScope(tenantDbName, async (db) => {
    const ragModule = await db.findRagModuleByKey(request.ragModuleKey, projectId);
    if (!ragModule) throw new Error(`Knowledge Engine module "${request.ragModuleKey}" not found`);

    const doc = await db.findRagDocumentById(request.documentId);
    if (!doc) throw new Error('Document not found');

    const chunkCount = doc.tableSchema ? 0 : doc.chunkCount ?? 0;
    await removeVectors(
      tenantDbName, tenantId, projectId, ragModule,
      await documentVectorIds(db, request.ragModuleKey, request.documentId, chunkCount),
      `deletion of document ${request.documentId}`,
    );

    // Delete chunk content from MongoDB
    try {
      await db.deleteRagChunksByDocumentId(request.documentId);
    } catch (err) {
      logger.warn('Failed to delete MongoDB chunks for document', { error: err });
    }

    // The stored source outlives the row unless it is deleted here.
    await discardDocumentSource(tenantDbName, tenantId, projectId, doc, CASCADE_ACTOR);

    // Module stats count indexed documents only. What this document still counts is read from the row in the same
    // step that deletes it, not from the copy fetched above: an overlapping re-ingest can have changed it since.
    const removed = await db.deleteRagDocumentReturningPrevious(request.documentId);
    // Taken off after the row is gone, like every share a write replaces (see writeDocumentLifecycle).
    if (removed) await addModuleTotals(db, ragModule, totalsShare(removed), -1);
    await deleteRagDocumentAcl(db, ragModule, request.documentId);
    return removed !== null;
  });
}

/**
 * The document-row fields describing where its source now lives.
 *
 * The hash is what de-duplication and "has this changed?" compare against, so
 * it is withheld for a reconstruction: the joined text is kept so a later run
 * has something to rebuild from, but re-uploading the real original must never
 * be mistaken for a duplicate of the join — and the stale hash of the true
 * original must not survive next to the join either. Both are passed as an
 * explicit undefined so each provider's partial update clears them.
 */
function sourceRowFields(
  stored: Awaited<ReturnType<typeof storeDocumentSource>>,
  doc: IRagDocument,
  trustworthy: boolean,
): Partial<IRagDocument> {
  return {
    sourceHash: trustworthy ? stored.sourceHash : undefined,
    sourceText: stored.sourceText,
    sourceTextKey: stored.sourceTextKey,
    fileKey: stored.fileKey ?? doc.fileKey,
    fileBucketKey: stored.fileBucketKey ?? doc.fileBucketKey,
    fileProviderKey: stored.fileProviderKey ?? doc.fileProviderKey,
  };
}

/* ── Re-ingest document ───────────────────────────────────────────────── */

/**
 * Where the text for a re-ingest came from, best first.
 *
 * `chunk-join` is the old behaviour and the reason source persistence exists:
 * chunks overlap by design, so joining them repeats every overlap and produces
 * a document that is longer than, and different from, the one that was indexed.
 */
type ReingestOrigin = 'request-content' | 'request-file' | 'stored-file' | 'stored-text' | 'chunk-join';

interface ReingestSource {
  text: string;
  origin: ReingestOrigin;
  /** Bytes that still need storing — only set when they came in with the request. */
  fileData?: Buffer;
  /** How the text was extracted, when this run extracted it (a new upload or an explicit re-extract). */
  extraction?: IRagDocumentExtraction;
}

/**
 * Converts bytes with the module's CURRENT OCR settings (a new upload, or an explicit re-extract) and describes how.
 * The document keeps a record of it when OCR applied, or when it had one that this run replaces.
 */
async function extractWithModuleOcr(
  scope: { tenantDbName: string; tenantId: string; projectId?: string; userId?: string },
  ragModule: IRagModule,
  document: IRagDocument,
  file: { fileName: string; data: Buffer; contentType?: string },
  explicit = false,
): Promise<{ text: string; extraction?: IRagDocumentExtraction }> {
  const ocr = ragModule.extraction?.ocr;
  const converted = await convertFileToTextDetailed(file.fileName, file.data, file.contentType, {
    scope,
    ragModule,
    ocr: ocr ?? null,
    source: 'knowledge-engine',
    // An explicit re-extract has no queue to move to, so a scan gets the long budget of a job.
    budget: explicit ? 'background' : 'inline',
  });
  const applied = isOcrActive(ocr) && isOcrCandidate(file.fileName, file.contentType, ocr);
  if (explicit && applied) {
    // Worse native text must not replace the text a good OCR run gave the document. (A run that read some pages and
    // lost the rest is `mixed`: that is a result, with its warnings, not a fallback.)
    const reason = converted.report.sourceType === 'converted' ? ocrFallbackReason(converted.report.warnings) : undefined;
    if (reason) throw new RagReextractIncompleteError(reason);
  }
  const extraction = applied || document.extraction
    ? documentExtractionOf(converted.report, {
      fileHash: fileHashOf(file.data),
      ...(applied ? { requested: ocr } : {}),
    })
    : undefined;
  return { text: converted.text, ...(extraction ? { extraction } : {}) };
}

async function resolveReingestSource(
  db: Awaited<ReturnType<typeof getDatabase>>,
  tenantDbName: string,
  tenantId: string,
  projectId: string | undefined,
  document: IRagDocument,
  request: {
    documentId: string;
    content?: string;
    fileData?: Buffer;
    fileName?: string;
    contentType?: string;
    reextract?: boolean;
    updatedBy?: string;
  },
  ragModule?: IRagModule,
): Promise<ReingestSource> {
  if (request.content) {
    return { text: request.content, origin: 'request-content' };
  }

  const scope = { tenantDbName, tenantId, ...(projectId ? { projectId } : {}), ...(request.updatedBy ? { userId: request.updatedBy } : {}) };
  const fileName = request.fileName ?? document.fileName;
  if (request.fileData) {
    // A new upload is read with the module's OCR settings, like any upload.
    if (ragModule) {
      const extracted = await extractWithModuleOcr(scope, ragModule, document, {
        fileName, data: request.fileData, contentType: request.contentType,
      });
      return { ...extracted, origin: 'request-file', fileData: request.fileData };
    }
    return {
      text: await convertFileToText(fileName, request.fileData, request.contentType),
      origin: 'request-file',
      fileData: request.fileData,
    };
  }

  const original = await loadOriginalFile(tenantDbName, tenantId, projectId, document);

  // Only an explicit re-extract reads the original with OCR again; a re-index (chunking, embedding model) must not
  // pay for the pages a second time, so a document that was OCR'd keeps the text it has.
  if (request.reextract) {
    if (!original || !ragModule) throw new RagOriginalMissingError();
    const extracted = await extractWithModuleOcr(scope, ragModule, document, original, true);
    return { ...extracted, origin: 'stored-file' };
  }
  if (document.extraction?.sourceType === 'ocr' || document.extraction?.sourceType === 'mixed') {
    const kept = await loadSourceText(tenantDbName, tenantId, projectId, document);
    if (kept) return { text: kept, origin: 'stored-text' };
    // Re-converting the original without OCR would drop the pages OCR read: never silently. A transient storage
    // error is retried; a document without text (its extraction failed) is read again with `reextract`.
    throw new RagStoredTextUnavailableError();
  }

  // The original upload beats our own extraction: a converter improvement only
  // reaches an already-ingested document if the bytes are re-run through it.
  if (original) {
    return {
      text: await convertFileToText(original.fileName, original.data, original.contentType, { scope, ocr: null }),
      origin: 'stored-file',
    };
  }

  const stored = await loadSourceText(tenantDbName, tenantId, projectId, document);
  if (stored) {
    return { text: stored, origin: 'stored-text' };
  }

  const existingChunks = await db.findRagChunksByDocumentId(request.documentId);
  if (existingChunks.length === 0) {
    throw new Error('No content provided and no existing chunks found for re-ingest');
  }
  logger.warn('Rebuilding a document from its own chunks — the result repeats every overlap '
    + 'and is deliberately not stored as the document source', {
    documentId: request.documentId,
    fileName,
    chunkCount: existingChunks.length,
  });
  return { text: existingChunks.map((c) => c.content).join('\n'), origin: 'chunk-join' };
}

/**
 * Re-ingest a document: deletes old chunks (vectors + MongoDB) and
 * re-runs the full ingest pipeline with the provided content / file.
 */
export async function reingestDocument(
  tenantDbName: string,
  tenantId: string,
  projectId: string | undefined,
  request: {
    ragModuleKey: string;
    documentId: string;
    content?: string;
    fileData?: Buffer;
    fileName?: string;
    contentType?: string;
    metadata?: Record<string, unknown>;
    /** Re-chunk this document differently from the rest of the module. */
    chunkConfig?: IRagChunkConfig;
    /** Folder and permissions to apply along with the new content. */
    placement?: RagDocumentPlacementInput;
    /** Set by the crawler's ingest only (see RagIngestInput.sentByCrawler). */
    sentByCrawler?: RagSentByCrawler;
    /**
     * Read the stored original again with the module's current OCR settings. Without it a re-ingest never runs OCR:
     * a document that was OCR'd keeps its text, and any other is re-converted without OCR.
     */
    reextract?: boolean;
    /** Asked before anything of the document is replaced and before the vectors are written (see RagIngestInput.fence). */
    fence?: IngestFence;
    updatedBy: string;
  },
): Promise<RagDocument> {
  await assertServiceEnabled({ tenantDbName, tenantId }, 'rag');
  // This run's generation, made as it begins: it replaces only older runs' chunks (see IngestFence), and a run that
  // began after it is newer, whichever of the two writes first.
  const generation = newIndexGeneration();
  return runWithTenantScope(tenantDbName, async (db) => {
    const ragModule = await db.findRagModuleByKey(request.ragModuleKey, projectId);
    if (!ragModule) throw new Error(`Knowledge Engine module "${request.ragModuleKey}" not found`);
    if (ragModule.status !== 'active') throw new Error('Knowledge Engine module is not active');

    let doc = await db.findRagDocumentById(request.documentId);
    if (!doc) throw new RagDocumentGoneError();

    const placementCtx = { tenantDbName, tenantId, projectId, actor: request.updatedBy };
    const prepared = hasRagPlacement(request.placement)
      ? await prepareRagDocumentPlacement(db, placementCtx, ragModule, request.placement!, request.placement!.scope)
      : undefined;
    // A placement this caller may not make is refused before the document is read again.
    if (prepared) assertRagDocumentPlacementAllowed(ragModule, doc, prepared);

    if (doc.tableSchema) {
      // A table changes by importing its file again (ragTableService); a re-index embeds its records again.
      if (request.content || request.fileData || request.reextract) {
        throw new RagTableError('table_reimport_required', 'A table is updated by importing its file again.');
      }
      await assertFence(request.fence);
      if (prepared) await commitRagDocumentPlacement(db, placementCtx, ragModule, doc, prepared);
      const before = await writeDocumentLifecycle(db, ragModule, request.documentId, {
        status: 'processing',
        errorMessage: null as unknown as undefined, // clears the last error on every provider
        updatedBy: request.updatedBy,
      });
      if (!before) throw new RagDocumentGoneError();
      if (tableRunActive(before)) {
        throw new RagTableError('table_busy', 'This table is being imported or indexed. Try again when it is done.');
      }
      const result = await indexTableDocument(db, tenantDbName, tenantId, projectId, ragModule, before, 'all');
      if (!result) throw new RagDocumentGoneError();
      return withoutInlineSource({ ...before, status: 'indexed' as const, ...result });
    }

    // Read before the placement is written: a re-extract that is refused (409) leaves the folder and permissions as they were.
    const source = await resolveReingestSource(db, tenantDbName, tenantId, projectId, doc, request, ragModule);

    // Reading the pages again can take minutes. From here on the row is the one as it is now (an admin may have moved it
    // or changed its permissions meanwhile), and a row deleted meanwhile is not written again.
    doc = await db.findRagDocumentById(request.documentId);
    if (!doc) throw new RagDocumentGoneError();
    // Nothing of the document is replaced for a caller that lost the work: its source, vectors and chunks may already be
    // the other run's.
    await assertFence(request.fence);
    if (prepared) await commitRagDocumentPlacement(db, placementCtx, ragModule, doc, prepared);
    const textContent = source.text;

    // The re-index job calls this with no metadata at all. Writing
    // `request.metadata` straight through therefore stripped every user- and
    // crawler-supplied key from the rebuilt vectors and chunk rows — and those
    // keys are exactly what defaultFilter/filterableFields filter on, so every
    // filtered query went empty after a re-index. The document's own metadata is
    // the floor; an explicit request only adds to and overrides it.
    // The crawler mark is the document's: nobody's metadata sets or clears it, only the crawler's own re-ingest.
    const requested = metadataWithCrawlerMark(request.metadata, request.sentByCrawler);
    const metadata = requested
      ? { ...doc.metadata, ...requested }
      : doc.metadata;

    // A chunk join is a lossy reconstruction — it repeats every overlap region —
    // so it must never become the document's CANONICAL source: hashing it would
    // make the corruption authoritative, and a later re-upload of the real
    // original would be de-duplicated away against it.
    //
    // It must still be PERSISTED, though. The steps below delete this document's
    // vectors and chunk rows, and for a document with no stored source those rows
    // are the only copy of its text. Keeping the join only in a local variable
    // means an embedding timeout or a SIGKILL between the delete and the rebuild
    // destroys the document outright, with a failure counter as the only trace.
    // So: store the text, withhold the hash, and record where it came from.
    const sourceIsTrustworthy = source.origin !== 'chunk-join';

    // Refresh the stored source so the NEXT re-index reads this run's input
    // rather than the one before it. Unchanged text is left alone — a re-index
    // triggered by a chunkConfig change must not rewrite the bucket.
    const sourceHash = hashSourceText(textContent);
    const sourceIsStored = Boolean(doc.sourceText || doc.sourceTextKey);
    let storedSource: Awaited<ReturnType<typeof storeDocumentSource>> | undefined;
    if (doc.sourceHash !== sourceHash || !sourceIsStored) {
      storedSource = await storeDocumentSource({
        tenantDbName,
        tenantId,
        projectId,
        ragModule,
        fileName: request.fileName ?? doc.fileName,
        contentType: request.contentType ?? doc.contentType,
        text: textContent,
        fileData: source.fileData,
        createdBy: request.updatedBy,
      });

      // COMMIT THE SOURCE BEFORE ANYTHING IS DESTROYED.
      //
      // For text under the inline cap storeDocumentSource only builds an
      // in-memory object — it performs no write at all — and the steps below
      // delete this document's vectors and chunk rows, which for a document with
      // no previously stored source are the ONLY copy of its text. Writing the
      // source fields here rather than in the success branch is what makes a
      // failed re-ingest recoverable instead of destructive.
      await db.updateRagDocument(request.documentId, sourceRowFields(storedSource, doc, sourceIsTrustworthy));

      // Upload keys are random, so a replacement never overwrites what it
      // supersedes — the old objects have to be dropped explicitly. Only drop the
      // ones actually replaced: a failed upload must not take the last copy with
      // it, and a RECONSTRUCTION never supersedes anything. A chunk join is what
      // we fall back to when the real source could not be read — very often
      // because reading it failed transiently — so deleting the object it failed
      // to read would destroy the document's only faithful copy.
      if (sourceIsTrustworthy) {
        await discardDocumentSource(tenantDbName, tenantId, projectId, {
          fileBucketKey: doc.fileBucketKey,
          sourceTextKey: storedSource.sourceText || storedSource.sourceTextKey ? doc.sourceTextKey : undefined,
          fileKey: storedSource.fileKey ? doc.fileKey : undefined,
        }, request.updatedBy);
      }
    }

    // This run extracted the text (a new upload with OCR, or a re-extract): the document records how.
    if (source.extraction) await db.updateRagDocument(request.documentId, { extraction: source.extraction });

    // 1. Delete old vectors: the ids on the document's chunk rows of older generations (and of the old shape). A run that
    // began after this one keeps its rows: it is the newer, and its own cleanup removes this run's.
    const oldChunkCount = doc.chunkCount ?? 0;
    const oldVectorIds = await documentVectorIds(db, request.ragModuleKey, request.documentId, oldChunkCount, generation);
    // Asked again after the lookup, before anything goes (as in removeOtherRuns): storing the source and reading the rows
    // take a while, and a run that took the work over meanwhile may have written the rows just read.
    await assertFence(request.fence);
    const notRemoved = await removeVectors(
      tenantDbName, tenantId, projectId, ragModule,
      oldVectorIds,
      `re-ingest of document ${request.documentId}`,
    );

    // 2. Delete the old chunk rows: those just read, not the document's (a row written since is not this step's), and
    // not those whose vector could not be deleted. Such a row is the one thing that still names its vector, so it stays
    // for the cleanup after this run publishes (removeOtherRuns) or the next re-ingest to try again.
    try {
      await db.deleteRagChunksByVectorIds(request.documentId, idsRemoved(oldVectorIds, notRemoved));
    } catch (err) {
      logger.warn('Reingest: failed to delete old chunk rows', { error: err });
    }

    // Mark document as processing. The module totals count indexed documents only: a document that was indexed stops
    // being counted in this write, and is counted again once it has indexed. Every lifecycle write moves the totals by
    // what it changed on the row as it found it, so re-ingests, ingests and deletes that overlap on one document leave
    // it counted once (or not at all, once deleted), whatever order they land in.
    if (!(await writeDocumentLifecycle(db, ragModule, request.documentId, { status: 'processing', errorMessage: null as unknown as undefined /* clears the last error on every provider */ }))) {
      throw new RagDocumentGoneError();
    }

    let run: IndexedRun;
    try {
      run = await indexDocumentContent({
        db,
        tenantDbName,
        tenantId,
        projectId,
        ragModule,
        chunkConfig: request.chunkConfig ?? chunkConfigFor(ragModule, doc),
        documentId: request.documentId,
        fileName: request.fileName ?? doc.fileName,
        text: textContent,
        metadata,
        fence: request.fence,
        generation,
      });
    } catch (error) {
      // Given up: the document is the other run's now; marking it failed would undo what that run wrote.
      if (error instanceof RagIngestSupersededError) throw error;
      // Failed (an embedding call refused, say) after the work was taken over: the same, the failure is not this run's to write.
      await assertFence(request.fence);
      const msg = error instanceof Error ? error.message : 'Re-ingest failed';
      await writeDocumentLifecycle(db, ragModule, request.documentId, {
        status: 'failed',
        errorMessage: msg,
      });
      throw error;
    }
    const { chunkCount } = run;
    // As in ingestDocument: a run that lost the work meanwhile takes its own chunks back instead of publishing them.
    await assertStillOwnedBeforePublishing(db, tenantDbName, tenantId, projectId, ragModule, request.documentId, run, request.fence);

    // Recorded outside the failure handling above, like ingestDocument.
    const now = new Date();
    // The whole source block is rewritten, not merged: an inline source that
    // outgrew the cap (or the reverse) has to leave the field it moved out of
    // empty, or the document would carry two disagreeing copies of itself.
    // Already committed above, before the destructive steps.
    const sourceFields = {};

    const indexed = await writeDocumentLifecycle(db, ragModule, request.documentId, {
      status: 'indexed',
      chunkCount,
      lastIndexedAt: now,
      fileName: request.fileName ?? doc.fileName,
      size: Buffer.byteLength(textContent, 'utf-8'),
      updatedBy: request.updatedBy,
      // Persisted so the next re-index reproduces these chunks rather than
      // silently reverting to the module's config.
      ...(request.chunkConfig ? { chunkConfig: request.chunkConfig } : {}),
      // Only when the caller supplied keys: the row and the vectors have to
      // agree on what this document is filterable by, and an untouched row
      // already does.
      ...(requested ? { metadata } : {}),
      ...sourceFields,
    });
    if (!indexed) {
      // Deleted while it was being indexed: what this run wrote must not outlive the row.
      await removeVectors(
        tenantDbName, tenantId, projectId, ragModule,
        run.vectorIds,
        `re-ingest of document ${request.documentId}, deleted meanwhile`,
      );
      await db.deleteRagChunksByDocumentId(request.documentId).catch((err) => {
        logger.warn('Failed to delete the chunks of a document deleted during its re-ingest', { documentId: request.documentId, error: err });
      });
      throw new RagDocumentGoneError();
    }
    await removeOtherRuns(db, tenantDbName, tenantId, projectId, ragModule, request.documentId, run, request.fence);

    logger.debug('Re-indexed document', {
      documentId: request.documentId,
      ragModuleKey: request.ragModuleKey,
      origin: source.origin,
      chunkCount,
    });

    return withoutInlineSource({
      ...doc,
      ...sourceFields,
      status: 'indexed' as const,
      chunkCount,
      lastIndexedAt: now,
      fileName: request.fileName ?? doc.fileName,
      ...(source.extraction ? { extraction: source.extraction } : {}),
      ...(request.metadata ? { metadata } : {}),
    });
  });
}

/* ── Query logs ──────────────────────────────────────────────────────── */

export async function listRagQueryLogs(
  tenantDbName: string,
  ragModuleKey: string,
  options?: Parameters<DatabaseProvider['listRagQueryLogs']>[1],
): Promise<IRagQueryLog[]> {
  return runWithTenantScope(tenantDbName, async (db) => {
    return db.listRagQueryLogs(ragModuleKey, options);
  });
}

/** How many queries `listRagQueryLogs` finds under the same filter, all pages together. */
export async function countRagQueryLogEntries(
  tenantDbName: string,
  ragModuleKey: string,
  options?: RagQueryLogListOptions,
): Promise<number> {
  return runWithTenantScope(tenantDbName, async (db) => db.countRagQueryLogEntries(ragModuleKey, options));
}

/** At most this many people are named on one page of the query log (a page holds at most 100 rows). */
const MAX_QUERY_LOG_ASKERS = 100;

/**
 * The names of the people who asked the queries of a page, by user id: one read per person named. Ids that match no
 * user, and users with no name, are absent; emails are never given. Names are a convenience, so a failed read gives
 * none and the ids still identify the people.
 */
export async function ragQueryLogAskerNames(
  tenantDbName: string,
  logs: ReadonlyArray<Pick<IRagQueryLog, 'userId'>>,
): Promise<Map<string, string>> {
  const ids = [...new Set(logs.map((log) => log.userId).filter((id): id is string => typeof id === 'string' && id !== ''))]
    .slice(0, MAX_QUERY_LOG_ASKERS);
  const names = new Map<string, string>();
  if (ids.length === 0) return names;
  try {
    await runWithTenantScope(tenantDbName, async (db) => {
      const users = await Promise.all(ids.map((id) => db.findUserById(id).catch(() => null)));
      users.forEach((user, index) => {
        const name = typeof user?.name === 'string' ? user.name.trim() : '';
        if (name) names.set(ids[index], name);
      });
    });
  } catch (error) {
    logger.warn('Could not read the names of the people in a query log page', { error });
  }
  return names;
}

export async function countRagQueryLogs(
  tenantDbName: string,
  ragModuleKey: string,
  options?: { from?: Date; to?: Date; projectId?: string },
): Promise<Awaited<ReturnType<DatabaseProvider['countRagQueryLogs']>>> {
  return runWithTenantScope(tenantDbName, async (db) => {
    return db.countRagQueryLogs(ragModuleKey, options);
  });
}

/**
 * Distribution of best-score-per-query, so the minScore slider can be set
 * against what this module actually returns rather than guessed at.
 */
export async function aggregateRagQueryScoreDistribution(
  tenantDbName: string,
  ragModuleKey: string,
  options?: { from?: Date; to?: Date; projectId?: string },
): Promise<Array<{ bucket: string; count: number }>> {
  return runWithTenantScope(tenantDbName, async (db) => {
    return db.aggregateRagQueryScoreDistribution(ragModuleKey, options);
  });
}

export { RagModuleInactiveError };
