/**
 * Knowledge Engine table documents (dashboard): a spreadsheet (Excel, CSV) imported so that each data row is one
 * record. See lib/services/rag/ragTableService.ts.
 *
 *   POST /rag/modules/:key/tables/preview                   what a file would import as (nothing is stored)
 *   POST /rag/modules/:key/tables                           a new table from a file and a confirmed schema
 *   POST /rag/modules/:key/tables/:documentId/imports       a new version of a table's file
 *   GET  /rag/modules/:key/tables/:documentId/records       a page of a table's records
 *
 * Writes are Knowledge Engine `write`, like any ingest; the records page is `read`. With access control on, a table
 * is a document like any other: hidden from whoever may not read it, managed by whoever manages it.
 */

import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { createLogger } from '@/lib/core/logger';
import { authz } from '@/lib/iam/routeAuthz';
import { isQuotaExceededError, quotaExceededBody } from '@/lib/quota/serviceQuota';
import { RagDocumentGoneError, RagModuleInactiveError } from '@/lib/services/rag/errors';
import {
  TABLE_RECORDS_PAGE_DEFAULT,
  TABLE_RECORDS_PAGE_MAX,
  createTableDocument,
  listTableRecords,
  previewTableImport,
  reimportTableDocument,
  tableRefusalOf,
} from '@/lib/services/rag/ragTableService';
import { readJsonObjectBody, requireProjectContextForRequest, withApiRequestContext } from '../fastify-utils';
import { sendRouteError } from '../routeErrors';
import { sendPlanLimitRefusal } from '../planLimitReply';
import { ragAccessForRequest, sendBadBody, sendRagAccessError } from '../ragAccessRequest';
import { queryLimit, querySkip } from '../utils/pagingQuery';
import {
  decodeFileData,
  documentHiddenFor,
  documentInProjectScope,
  readDocumentPlacement,
  sendRagSafetyRefusal,
  withoutSourceText,
} from './rag';

const logger = createLogger('api:rag-tables');

const READ = { config: authz.service('rag', 'read') } as const;
const WRITE = { config: authz.service('rag', 'write') } as const;

/** The uploaded file of a request body: `fileName` and `data` (base64, or a data: URL). */
function readFile(body: Record<string, unknown>): { fileName: string; data: Buffer; contentType?: string } | string {
  if (typeof body.fileName !== 'string' || body.fileName.trim() === '') return 'fileName is required';
  if (typeof body.data !== 'string' || body.data === '') return 'data (the file, base64) is required';
  const data = decodeFileData(body.data);
  if (data.length === 0) return 'data (the file, base64) is empty';
  return {
    fileName: body.fileName.trim().slice(0, 255),
    data,
    ...(typeof body.contentType === 'string' && body.contentType ? { contentType: body.contentType } : {}),
  };
}

function readExposeFilters(body: Record<string, unknown>): boolean | string {
  if (body.exposeFilters === undefined) return true;
  if (typeof body.exposeFilters !== 'boolean') return 'exposeFilters must be a boolean';
  return body.exposeFilters;
}

/** The answer to an error of a table route: the refusals it knows, else the route's 500. */
function sendTableError(reply: FastifyReply, error: unknown, log: string) {
  const table = tableRefusalOf(error);
  if (table) return reply.code(table.statusCode).send({ error: table.message, code: table.code });
  const refused = sendPlanLimitRefusal(reply, error);
  if (refused) return refused;
  const badBody = sendBadBody(reply, error);
  if (badBody) return badBody;
  if (error instanceof RagModuleInactiveError || error instanceof RagDocumentGoneError) {
    return reply.code(error.statusCode).send({ error: error.message });
  }
  const accessRefusal = sendRagAccessError(reply, error);
  if (accessRefusal) return accessRefusal;
  if (isQuotaExceededError(error)) return reply.code(429).send(quotaExceededBody(error));
  const safetyRefusal = sendRagSafetyRefusal(reply, error);
  if (safetyRefusal) return safetyRefusal;
  return sendRouteError(reply, error, { logger, log });
}

export const ragTablesApiPlugin: FastifyPluginAsync = async (app) => {
  app.post('/rag/modules/:key/tables/preview', WRITE, withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const { key } = request.params as { key: string };
      const body = readJsonObjectBody<Record<string, unknown>>(request);
      const file = readFile(body);
      if (typeof file === 'string') return reply.code(400).send({ error: file });
      if (body.sheet !== undefined && typeof body.sheet !== 'string') return reply.code(400).send({ error: 'sheet must be a string' });
      if (body.headerRow !== undefined && (typeof body.headerRow !== 'number' || !Number.isInteger(body.headerRow) || body.headerRow < 1)) {
        return reply.code(400).send({ error: 'headerRow must be a whole number from 1' });
      }

      const { module: ragModule } = await ragAccessForRequest(request, {
        tenantDbName: session.tenantDbName,
        tenantId: session.tenantId,
        projectId,
        ragModuleKey: key,
      });
      if (!ragModule) return reply.code(404).send({ error: 'Knowledge Engine module not found' });

      const preview = await previewTableImport({
        fileName: file.fileName,
        data: file.data,
        ...(typeof body.sheet === 'string' ? { sheet: body.sheet } : {}),
        ...(typeof body.headerRow === 'number' ? { headerRow: body.headerRow } : {}),
        ...(body.schema !== undefined ? { schema: body.schema } : {}),
      });
      return reply.code(200).send({ preview });
    } catch (error) {
      return sendTableError(reply, error, 'Preview RAG table error');
    }
  }));

  app.post('/rag/modules/:key/tables', WRITE, withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const { key } = request.params as { key: string };
      const body = readJsonObjectBody<Record<string, unknown>>(request);
      const file = readFile(body);
      if (typeof file === 'string') return reply.code(400).send({ error: file });
      if (body.schema === undefined) return reply.code(400).send({ error: 'schema is required' });
      const exposeFilters = readExposeFilters(body);
      if (typeof exposeFilters === 'string') return reply.code(400).send({ error: exposeFilters });

      const { module: ragModule, scope } = await ragAccessForRequest(request, {
        tenantDbName: session.tenantDbName,
        tenantId: session.tenantId,
        projectId,
        ragModuleKey: key,
      });
      if (!ragModule) return reply.code(404).send({ error: 'Knowledge Engine module not found' });
      const { placement, refused } = await readDocumentPlacement(request, reply, body, scope);
      if (refused) return refused;

      const result = await createTableDocument(session.tenantDbName, session.tenantId, projectId, {
        ragModuleKey: key,
        fileName: file.fileName,
        ...(file.contentType ? { contentType: file.contentType } : {}),
        data: file.data,
        schema: body.schema,
        exposeFilters,
        createdBy: session.userId,
        ...(scope ? { access: scope } : {}),
        ...(placement ? { placement } : {}),
      });
      return reply.code(201).send({ ...result, document: withoutSourceText(result.document) });
    } catch (error) {
      return sendTableError(reply, error, 'Create RAG table error');
    }
  }));

  app.post('/rag/modules/:key/tables/:documentId/imports', WRITE, withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const { documentId, key } = request.params as { documentId: string; key: string };
      const existing = await documentInProjectScope(session.tenantDbName, documentId, key, projectId);
      if (!existing) return reply.code(404).send({ error: 'Document not found' });
      if (await documentHiddenFor(request, {
        tenantDbName: session.tenantDbName, tenantId: session.tenantId, projectId, ragModuleKey: key,
      }, existing, 'manage')) {
        return reply.code(404).send({ error: 'Document not found' });
      }

      const body = readJsonObjectBody<Record<string, unknown>>(request);
      const file = readFile(body);
      if (typeof file === 'string') return reply.code(400).send({ error: file });
      const exposeFilters = readExposeFilters(body);
      if (typeof exposeFilters === 'string') return reply.code(400).send({ error: exposeFilters });

      const result = await reimportTableDocument(session.tenantDbName, session.tenantId, projectId, {
        ragModuleKey: key,
        documentId,
        fileName: file.fileName,
        ...(file.contentType ? { contentType: file.contentType } : {}),
        data: file.data,
        ...(body.schema !== undefined ? { schema: body.schema } : {}),
        exposeFilters,
        updatedBy: session.userId,
      });
      return reply.code(200).send({ ...result, document: withoutSourceText(result.document) });
    } catch (error) {
      return sendTableError(reply, error, 'Re-import RAG table error');
    }
  }));

  app.get('/rag/modules/:key/tables/:documentId/records', READ, withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const { documentId, key } = request.params as { documentId: string; key: string };
      const query = (request.query ?? {}) as { limit?: string; offset?: string };
      const document = await documentInProjectScope(session.tenantDbName, documentId, key, projectId);
      if (!document) return reply.code(404).send({ error: 'Document not found' });
      // The records are the document's text: read as its content is.
      if (await documentHiddenFor(request, {
        tenantDbName: session.tenantDbName, tenantId: session.tenantId, projectId, ragModuleKey: key,
      }, document, 'retrieve')) {
        return reply.code(404).send({ error: 'Document not found' });
      }

      const page = await listTableRecords(session.tenantDbName, document, {
        limit: queryLimit(query.limit, TABLE_RECORDS_PAGE_DEFAULT, TABLE_RECORDS_PAGE_MAX),
        offset: querySkip(query.offset),
      });
      return reply.code(200).send(page);
    } catch (error) {
      return sendTableError(reply, error, 'List RAG table records error');
    }
  }));
};
