/**
 * Who reads what an MCP call asked and answered, in the request logs the dashboard shows (the monitor's recent calls,
 * a server's logs tab, `includeLogs` on a server).
 *
 * A server that signs in as each PERSON (OAuth, connection mode `user`, or `user_then_tenant` where a person may have
 * their own connection) fetches data with that person's account: the arguments and the result of such a call are that
 * person's. Whoever holds MCP read may see that these calls happened (tool, outcome, time, caller), but the arguments,
 * the result and the error text are shown only to the person who made the call and to MCP admin. A composite server
 * that includes such a member holds the same results in its own rows, so it counts as one.
 *
 * Every other server is unchanged: read level sees the bodies. The decision is made from the stored server and the
 * row (`callerUserId`), never from anything in a payload. When it cannot be made (the server cannot be read, the engine
 * cannot answer the admin question) the body stays withheld: a list still answers, nothing is shown on a guess.
 * A row that was cut down carries `restricted: true` (the flag the logs screen already shows as "withheld") and
 * `personal: true`, and its payloads read `{ omitted: true, reason: 'personal' }`.
 */

import type { FastifyRequest } from 'fastify';
import { createLogger } from '@/lib/core/logger';
import type { IMcpServer } from '@/lib/database';
import { getCompositeConfig } from '@/lib/services/mcp/composite';
import { usesMcpOAuth } from '@/lib/services/mcp/oauth/config';
import { mcpOAuthConnectionModeOf } from '@/lib/services/mcp/oauth/owner';
import { resolveSourceType } from '@/lib/services/mcp/serverView';
import { serviceActionAllowedForRequest } from './fastify-utils';

const logger = createLogger('api:mcp-log-visibility');

/** The marker a withheld payload carries. */
export const PERSONAL_LOG_REASON = 'personal';

/** How a log row names its server: by id (always on current rows), else by key (older rows). */
export interface McpLogServerRef {
  serverId?: string;
  serverKey?: string;
}

/** Reads the server a row belongs to, or a composite's member by id; null when it no longer exists. */
export type McpLogServerLoader = (ref: McpLogServerRef) => Promise<IMcpServer | null | undefined>;

/** How the loader reads a server: by id, or by key within the project (older rows name the key only). */
export interface McpLogServerFetchers {
  byId(serverId: string): Promise<IMcpServer | null | undefined>;
  byKey(serverKey: string): Promise<IMcpServer | null | undefined>;
}

/**
 * A loader that reads each server once per request. The servers the route already holds (`known`) are answered
 * without a second read.
 */
export function createMcpLogServerLoader(fetchers: McpLogServerFetchers, known: IMcpServer[] = []): McpLogServerLoader {
  const cache = new Map<string, Promise<IMcpServer | null | undefined>>();
  for (const server of known) {
    cache.set(`id:${String(server._id)}`, Promise.resolve(server));
    cache.set(`key:${server.key}`, Promise.resolve(server));
  }
  return ({ serverId, serverKey }) => {
    if (!serverId && !serverKey) return Promise.resolve(null);
    const memo = serverId ? `id:${serverId}` : `key:${serverKey}`;
    let server = cache.get(memo);
    if (!server) {
      server = serverId ? fetchers.byId(serverId) : fetchers.byKey(serverKey!);
      cache.set(memo, server);
    }
    return server;
  };
}

interface McpLogRowLike extends McpLogServerRef {
  requestPayload?: Record<string, unknown>;
  responsePayload?: Record<string, unknown>;
  errorMessage?: string;
  callerUserId?: string;
}

/** Does this server fetch with the connection of the person who calls (OAuth, mode `user` or `user_then_tenant`)? */
export function isPerUserConnectionServer(server: Pick<IMcpServer, 'upstreamAuth'>): boolean {
  return usesMcpOAuth(server) && mcpOAuthConnectionModeOf(server) !== 'tenant';
}

/** Does the server, or a member of a composite, hold results fetched with a person's own connection? */
async function holdsPersonalResults(server: IMcpServer, loadServer: McpLogServerLoader): Promise<boolean> {
  if (isPerUserConnectionServer(server)) return true;
  if (resolveSourceType(server) !== 'composite') return false;
  for (const member of getCompositeConfig(server).members) {
    const memberServer = await loadServer({ serverId: member.serverId });
    // A member that cannot be read is read as the strictest.
    if (!memberServer || isPerUserConnectionServer(memberServer)) return true;
  }
  return false;
}

/**
 * The rows of a list as the viewer may see them: on a server that fetches with each person's own connection, a row of
 * ANOTHER caller loses its arguments, its result and its error text unless the viewer holds MCP admin (asked once per
 * request, and only when such a row is there). The viewer's own rows and every row of any other server are returned as
 * they are. `loadServer` reads the server a row belongs to (the route passes the server it already holds).
 */
export async function withoutPersonalMcpLogBodies<T extends McpLogRowLike>(
  request: FastifyRequest,
  input: { viewerUserId: string | null | undefined; projectId: string | null | undefined },
  rows: T[],
  loadServer: McpLogServerLoader,
): Promise<Array<T | (T & { restricted: true; personal: true })>> {
  const viewer = input.viewerUserId ? String(input.viewerUserId) : '';

  const personalByServer = new Map<string, Promise<boolean>>();
  const isPersonal = (row: T): Promise<boolean> => {
    const memo = row.serverId ? `id:${row.serverId}` : `key:${row.serverKey ?? ''}`;
    let answer = personalByServer.get(memo);
    if (!answer) {
      answer = (async () => {
        const server = await loadServer({ serverId: row.serverId, serverKey: row.serverKey });
        // A server that is gone cannot be told apart: its rows are read as the strictest.
        return server ? await holdsPersonalResults(server, loadServer) : true;
      })().catch((error) => {
        logger.warn('Could not tell whether an MCP server holds personal results, log content withheld', {
          error: error instanceof Error ? error.message : String(error),
        });
        return true;
      });
      personalByServer.set(memo, answer);
    }
    return answer;
  };

  let adminAnswer: Promise<boolean> | undefined;
  const viewerIsAdmin = (): Promise<boolean> => {
    adminAnswer ??= serviceActionAllowedForRequest(request, 'mcp', 'admin', { projectId: input.projectId ?? null })
      .catch((error) => {
        logger.warn('Could not ask whether the viewer holds MCP admin, personal log content withheld', {
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      });
    return adminAnswer;
  };

  const withheld = new Set<T>();
  for (const row of rows) {
    // The person who made the call reads it.
    if (viewer && row.callerUserId && String(row.callerUserId) === viewer) continue;
    if (!(await isPersonal(row))) continue;
    if (await viewerIsAdmin()) continue;
    withheld.add(row);
  }
  if (withheld.size === 0) return rows;

  return rows.map((row) => {
    if (!withheld.has(row)) return row;
    const tool = row.requestPayload?.tool;
    return {
      ...row,
      requestPayload: {
        ...(tool !== undefined ? { tool } : {}),
        arguments: { omitted: true, reason: PERSONAL_LOG_REASON },
      },
      responsePayload: { omitted: true, reason: PERSONAL_LOG_REASON },
      errorMessage: undefined,
      restricted: true as const,
      personal: true as const,
    };
  });
}
