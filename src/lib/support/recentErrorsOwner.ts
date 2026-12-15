import { createHash } from 'node:crypto';

/**
 * Whose the browser tab's list of recent failed requests is (src/lib/support/recentApiErrors.ts): a SHA-256 digest of
 * the workspace and the account of the session. Two people never share one, and the browser, which stores it with the
 * list, never learns who they are. Server only (node:crypto): the dashboard layout hands it to the page.
 */
export function recentErrorsOwnerOf(tenantId: string, userId: string): string {
  // JSON keeps the two ids apart whatever they contain.
  return createHash('sha256').update(JSON.stringify(['recent-api-errors', tenantId, userId])).digest('hex');
}
