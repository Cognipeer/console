import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';

/**
 * The `errorHandler` for `@fastify/websocket`. Since 11.3 the plugin also routes the errors of an established socket
 * to its handler, and its default handler terminates the socket. `ws` reports a frame over `maxPayload` (or another
 * protocol error) by sending a close frame with the matching code (1009, 1002…) and then emitting `error`:
 * terminating at that point drops the close frame, and the client sees 1006 instead of the reason. So a socket
 * that is already closing is left to finish its close. A handler's own error on an open socket still terminates
 * it, as before.
 */
export function websocketErrorHandler(
  this: FastifyInstance,
  error: Error,
  socket: WebSocket,
  request: FastifyRequest,
): void {
  if (socket.readyState === socket.CLOSING || socket.readyState === socket.CLOSED) {
    request.log.debug({ err: error }, 'WebSocket closed after a socket error');
    return;
  }
  request.log.error(error);
  socket.terminate();
}
