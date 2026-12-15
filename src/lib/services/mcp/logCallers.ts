import { runWithTenantScope } from '@/lib/database';
import type { IMcpRequestLog } from '@/lib/database';

/** Who the rows of one log page name: people by id and API tokens by id. Labels only, never a token value. */
export interface McpLogCallers {
  users: Record<string, { name?: string; email?: string }>;
  tokens: Record<string, { label: string }>;
}

/** One log page holds at most a few hundred rows; the distinct callers are far fewer. */
const MAX_LOOKUPS = 100;

/**
 * Resolves `callerUserId` / `callerTokenId` of a page of rows in one batched, tenant-scoped lookup. A caller that
 * is gone (deleted user or token) is simply absent: the row still carries the id.
 */
export async function resolveMcpLogCallers(
  tenantDbName: string,
  tenantId: string,
  logs: Array<Pick<IMcpRequestLog, 'callerUserId' | 'callerTokenId'>>,
): Promise<McpLogCallers> {
  const userIds = [...new Set(logs.map((log) => log.callerUserId).filter((id): id is string => !!id))].slice(0, MAX_LOOKUPS);
  const tokenIds = [...new Set(logs.map((log) => log.callerTokenId).filter((id): id is string => !!id))].slice(0, MAX_LOOKUPS);
  const callers: McpLogCallers = { users: {}, tokens: {} };
  if (userIds.length === 0 && tokenIds.length === 0) return callers;
  try {
    await runWithTenantScope(tenantDbName, async (db) => {
      const [users, tokens] = await Promise.all([
        Promise.all(userIds.map((id) => db.findUserById(id).catch(() => null))),
        Promise.all(tokenIds.map((id) => db.findApiTokenById(id, tenantId).catch(() => null))),
      ]);
      users.forEach((user, index) => {
        if (!user) return;
        const name = typeof user.name === 'string' ? user.name.trim() : '';
        const email = typeof user.email === 'string' ? user.email.trim() : '';
        // The name is what the log shows; the e-mail only stands in for a person who has no name.
        if (name) callers.users[userIds[index]] = { name };
        else if (email) callers.users[userIds[index]] = { email };
      });
      tokens.forEach((token, index) => {
        if (token?.label) callers.tokens[tokenIds[index]] = { label: token.label };
      });
    });
  } catch {
    // Names are a convenience: the ids still identify the callers.
  }
  return callers;
}
