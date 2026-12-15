/**
 * An OCR job item that names a stored file (`bucket` source) reads that file, so it is read under the
 * same rules as a Files read: the caller needs read access to Files (decided by the policy engine, with
 * the token scope, groups, project limits and custom policies), a file a session holds is read as the
 * session it belongs to, and a file of a knowledge base with access control is read through the
 * knowledge base. Inline uploads and URLs name no stored file and are not affected.
 */
import type { FastifyRequest } from 'fastify';
import { createLogger } from '@/lib/core/logger';
import { getFileRecord } from '@/lib/services/files';
import { FileServiceError } from '@/lib/services/files/errors';
import type { OcrJobItemInput } from '@/lib/services/ocrJobs/types';
import { ragFileGuard } from '../ragOwnedResources';
import { refuseSessionLinked, type SessionActor, type SessionRefusal } from './agent-session-access';
import { sessionOfFile } from './session-linked-files';

const logger = createLogger('api:ocr-bucket-access');

/**
 * What stops the request: a plain status and message (no Files access, a missing or hidden file, an
 * unexpected failure), or a session refusal to be answered by the session responders (403, or 503 with
 * its decision id and Retry-After).
 */
export type OcrBucketRefusal =
  | { kind: 'plain'; status: 403 | 404 | 500; message: string }
  | { kind: 'session'; refusal: Exclude<SessionRefusal, { status: 404 }> };

export async function refuseOcrBucketItems(
  request: FastifyRequest,
  scope: { tenantDbName: string; tenantId: string; projectId: string },
  items: ReadonlyArray<OcrJobItemInput>,
  caller: {
    /** The engine's answer for Files read; a thrown authorization outage is left to the route's error handling (503). */
    filesRead: () => Promise<boolean>;
    actor?: SessionActor;
  },
): Promise<OcrBucketRefusal | null> {
  const stored = items.flatMap((item) => (item.source.kind === 'bucket' ? [item.source] : []));
  if (stored.length === 0) return null;
  if (!(await caller.filesRead())) {
    return { kind: 'plain', status: 403, message: 'Reading stored files needs read access to Files' };
  }

  const guard = ragFileGuard(request, scope);
  for (const source of stored) {
    let record;
    try {
      record = await getFileRecord(scope.tenantDbName, scope.tenantId, scope.projectId, source.bucketKey, source.objectKey);
      await guard.assertVisible(record);
    } catch (error) {
      if (error instanceof FileServiceError && error.status === 404) {
        return { kind: 'plain', status: 404, message: 'File not found' };
      }
      logger.error('Could not check a stored file for an OCR job', { error });
      return { kind: 'plain', status: 500, message: 'Internal server error' };
    }
    const refusal = await refuseSessionLinked(request, sessionOfFile(record), 'view', caller.actor ? { actor: caller.actor } : {});
    if (refusal) return { kind: 'session', refusal };
  }
  return null;
}
