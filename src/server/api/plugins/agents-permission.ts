/**
 * What the caller may do with agents, asked from inside the agents routes that
 * serve more than one kind of reader (the Feedback tab shows counts to everyone
 * who can read agents, but the words people wrote only to those who can change
 * them).
 */

import type { FastifyRequest } from 'fastify';
import { createLogger } from '@/lib/core/logger';
import { serviceActionAllowedForRequest } from '../fastify-utils';

const log = createLogger('api:agents-permission');

/**
 * Would the engine let this request change agents in `projectId` (the question the agents write routes put to their
 * gate: project narrowing, custom policies and forbids included)? The question only shapes a response: a "no" is not
 * an error and leaves no denial record, and when the engine cannot answer, so is "no".
 */
export async function requestCanChangeAgents(request: FastifyRequest, projectId: string): Promise<boolean> {
  try {
    return await serviceActionAllowedForRequest(request, 'agents', 'write', { projectId });
  } catch (error) {
    log.warn('agents write could not be decided; the response keeps to counts', { error: error instanceof Error ? error.message : String(error) });
    return false;
  }
}
