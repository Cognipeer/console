/**
 * The audit rows of an MCP server as they are SHOWN: the address and the launch arguments of a diff masked.
 *
 * Rows written before the masking existed (see `serverAudit.ts`) hold them as they were typed, and there is no
 * migration of old rows, so the mask is applied when a row is listed. Masking is idempotent (`locatorSecrets.ts`), so a
 * row written since, which is masked already, passes through unchanged.
 *
 * A leaf module (it imports only the masking rules): the listing in `requestLog.ts` uses it, and `serverAudit.ts`
 * reaches far more of the service.
 */

import type { IMcpAuditLog } from '@/lib/database';
import { LOCATOR_MASK, maskArgs, maskLocatorUrl } from './locatorSecrets';

function maskUrlEntryValue(value: unknown): unknown {
  return typeof value === 'string' ? maskLocatorUrl(value) : value;
}

function maskRemoteValue(value: unknown): unknown {
  if (!value || typeof value !== 'object') return value;
  const remote = value as Record<string, unknown>;
  return 'url' in remote ? { ...remote, url: typeof remote.url === 'string' ? maskLocatorUrl(remote.url) : LOCATOR_MASK } : remote;
}

function maskStdioValue(value: unknown): unknown {
  if (!value || typeof value !== 'object') return value;
  const stdio = value as Record<string, unknown>;
  if (!('args' in stdio) || stdio.args === undefined || stdio.args === null) return stdio;
  // Anything that is not a list of arguments is hidden whole.
  return { ...stdio, args: Array.isArray(stdio.args) ? maskArgs(stdio.args) : LOCATOR_MASK };
}

function maskSides(change: unknown, mask: (value: unknown) => unknown): unknown {
  if (!change || typeof change !== 'object') return change;
  const sides = change as { from?: unknown; to?: unknown };
  return {
    ...sides,
    ...('from' in sides ? { from: mask(sides.from) } : {}),
    ...('to' in sides ? { to: mask(sides.to) } : {}),
  };
}

/** An audit row as it is shown. Pure: the row itself is not touched. */
export function maskAuditLogForRead<T extends Pick<IMcpAuditLog, 'changes'>>(row: T): T {
  const changes = row.changes;
  if (!changes || typeof changes !== 'object') return row;
  const masked: Record<string, unknown> = { ...changes };
  if ('remoteConfig' in masked) masked.remoteConfig = maskSides(masked.remoteConfig, maskRemoteValue);
  if ('upstreamBaseUrl' in masked) masked.upstreamBaseUrl = maskSides(masked.upstreamBaseUrl, maskUrlEntryValue);
  if ('stdioConfig' in masked) masked.stdioConfig = maskSides(masked.stdioConfig, maskStdioValue);
  return { ...row, changes: masked as NonNullable<IMcpAuditLog['changes']> };
}
