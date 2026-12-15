import { STATUS_CODES } from 'node:http';
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { createLogger } from '@/lib/core/logger';

const logger = createLogger('api:errors');

/** An error's HTTP status as Fastify's default handler reads it: `status`, then `statusCode`, else 500. */
function statusOf(error: FastifyError & { status?: unknown }): number {
  if (typeof error.status === 'number' && error.status >= 400) return error.status;
  if (typeof error.statusCode === 'number' && error.statusCode >= 400) return error.statusCode;
  return 500;
}

/**
 * The error handler of the whole API (see `fastifyApiPlugin`).
 *
 * A refusal below 500 (a body that does not parse, a validation error, an error class that carries its own `status`) is
 * the caller's to fix: it is answered exactly as Fastify's default handler would. A failure of ours (500 and above) is
 * logged with the request id the console shows next to the failure, so Support can find the line, and is answered with a
 * stable `code`. Fastify's own logger is off, so without this line an unhandled API error would leave no trace at all.
 */
export function apiErrorHandler(error: FastifyError, request: FastifyRequest, reply: FastifyReply) {
  const status = statusOf(error);

  if (status < 500) {
    return reply.send(error);
  }

  logger.error('Unhandled API error', {
    requestId: request.apiRequestId,
    method: request.method,
    // The pathname only: a query string can carry secrets.
    path: request.url.split('?')[0],
    statusCode: status,
    ...(typeof error.code === 'string' ? { code: error.code } : {}),
    error: error.message,
  });

  if (reply.sent) return reply;

  // The headers the error asks for (a Retry-After, say), as the default handler sets them.
  const headers = (error as { headers?: unknown }).headers;
  if (headers && typeof headers === 'object') reply.headers(headers as Record<string, string>);

  return reply.code(status).send({
    statusCode: status,
    error: STATUS_CODES[status] ?? 'Internal Server Error',
    message: error.message,
    code: 'internal_error',
  });
}
