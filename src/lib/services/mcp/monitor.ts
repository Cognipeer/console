import { createLogger } from '@/lib/core/logger';
import { runWithTenantScope } from '@/lib/database';
import type { IMcpAuditLog, IMcpRequestLog, IMcpServer, IMcpToolRequestSummary } from '@/lib/database';
import type { McpServerView } from './types';
import { recordEntityMetric } from '@/lib/services/entityMetrics/entityMetricsRollup';
import { DEFAULT_TOOL_GUARDRAIL_KEY, resolveGuardrail } from '@/lib/services/guardrail/hooks/engine';
import { resolveTenantDbName } from '@/lib/services/guardrail/hooks/recordCache';
import { isStdioRunnerEnabled } from './stdioRunner';
import { mcpSandboxRunner } from '@/enterprise/registry';
import { maskAuditLogForRead } from './auditMask';
import { getCompositeConfig } from './composite';
import { resolveMcpGuardrailBinding } from './guardrailBinding';
import { mcpLogScope } from './requestLog';
import { serializeMcpServer } from './serialize';
import { resolveSourceType } from './serverView';

const logger = createLogger('mcp-service');

// ── Monitor snapshot ──────────────────────────────────────────────────────

/**
 * What checks the calls of a server (OWASP MCP06). A server with no guardrail binding is not checked at all, and one
 * bound to a guardrail that no longer exists is not checked either: the guardrail hook answers "nothing was evaluated"
 * and the call goes through. This says which of the two a server is in. A screen shows "no guardrail" when `bound` is
 * false and "guardrail missing" when `bound` is true and `resolved` is false.
 */
export interface McpServerGuardrailStatus {
  /** The server has a guardrail binding that evaluates its calls. False: unguarded. */
  bound: boolean;
  /**
   * 'off': no binding. 'enforce': the selected guardrail's own mode decides what a finding does. 'monitor': a binding
   * saved before a guardrail could be selected; it evaluates and never blocks.
   */
  mode: 'off' | 'monitor' | 'enforce';
  /** The guardrail that evaluates the calls (the tenant default tool guardrail when the binding names none). Absent when not bound. */
  key?: string;
  /**
   * The key names a stored guardrail now. False for a bound key that does not resolve; always false when `bound` is
   * false. The tenant default counts as resolved: it is created by the first call that needs it.
   */
  resolved: boolean;
}

export interface McpServerMonitorEntry {
  server: McpServerView;
  aggregate: {
    totalRequests: number;
    successCount: number;
    errorCount: number;
    avgLatencyMs: number | null;
    timeseries?: Array<{ period: string; total: number; success: number; errors: number }>;
  };
  /** The same 24 h window, tool by tool (calls, failures, refusals, average latency). */
  toolStats: IMcpToolRequestSummary[];
  guardrail: McpServerGuardrailStatus;
  runtime: {
    kind: 'openapi' | 'remote' | 'stdio-subprocess' | 'stdio-sandbox' | 'internal' | 'composite';
    state: 'ready' | 'disabled' | 'degraded' | 'unavailable';
    detail?: string;
  };
}

/**
 * What checks a server's calls. The lookup of a named guardrail is `resolveGuardrail`, the engine's own cached read
 * (a hit for 60 s, a miss for 5 s): servers that share a key cost one database read between them. The monitor and the
 * server's own page (`GET /api/mcp/:id`) both read it here: the project-scoped guardrail list a screen can load does not
 * hold a tenant-wide guardrail (the default result check), which this lookup does find.
 */
export async function guardrailStatusOf(tenantDbName: string, server: IMcpServer): Promise<McpServerGuardrailStatus> {
  const { mode, guardrailKey } = resolveMcpGuardrailBinding(server);
  if (mode === 'off') return { bound: false, mode, resolved: false };
  // A binding without a key selects the tenant default, which the first call that needs it creates: nothing to miss.
  if (!guardrailKey) return { bound: true, mode, key: DEFAULT_TOOL_GUARDRAIL_KEY, resolved: true };

  // Project first, then tenant-wide, like the hook that runs the guardrail.
  const record = await resolveGuardrail(tenantDbName, guardrailKey, server.projectId ?? undefined);
  return { bound: true, mode, key: guardrailKey, resolved: record !== null };
}

export async function getMcpMonitorSnapshot(
  tenantDbName: string,
  projectId?: string,
): Promise<{
  servers: McpServerMonitorEntry[];
  recentLogs: IMcpRequestLog[];
  recentAudit: IMcpAuditLog[];
}> {
  return runWithTenantScope(tenantDbName, async (db) => {

    const servers = await db.listMcpServers({ projectId });
    const from = new Date(Date.now() - 24 * 60 * 60 * 1000);

    const entries: McpServerMonitorEntry[] = [];
    for (const server of servers) {
      const aggregate = await db.aggregateMcpRequestLogs(mcpLogScope(server), { from, groupBy: 'hour' });
      const toolStats = await db.summarizeMcpRequestLogsByTool(mcpLogScope(server), { from });

      const sourceType = resolveSourceType(server);
      let kind: McpServerMonitorEntry['runtime']['kind'] = 'openapi';
      let state: McpServerMonitorEntry['runtime']['state'] = 'ready';
      let detail: string | undefined;

      if (server.status !== 'active') {
        state = 'disabled';
      }

      if (sourceType === 'remote') {
        kind = 'remote';
      } else if (sourceType === 'stdio') {
        if (server.stdioConfig?.executionMode === 'sandbox') {
          kind = 'stdio-sandbox';
          const runner = mcpSandboxRunner.current;
          if (!runner) {
            state = 'unavailable';
            detail = 'Sandbox module not available';
          } else {
            try {
              const status = await runner.status(
                {
                  tenantDbName,
                  tenantId: server.tenantId,
                  projectId: server.projectId,
                  serverId: String(server._id ?? ''),
                  serverKey: server.key,
                },
                server.stdioConfig.sandbox?.instanceId,
              );
              if (status.state !== 'running') {
                state = status.state === 'failed' ? 'degraded' : 'unavailable';
                detail = status.detail ?? `Sandbox ${status.state}`;
              }
            } catch (error) {
              state = 'degraded';
              detail = error instanceof Error ? error.message : 'Sandbox status probe failed';
            }
          }
        } else {
          kind = 'stdio-subprocess';
          if (!isStdioRunnerEnabled()) {
            state = 'unavailable';
            detail = 'Stdio execution disabled (see MCP_STDIO_ENABLED)';
          }
        }
      } else if (sourceType === 'internal') {
        kind = 'internal';
      } else if (sourceType === 'composite') {
        kind = 'composite';
        const config = getCompositeConfig(server);
        const inactiveMembers = config.members.length
          ? await Promise.all(config.members.map(async (m) => {
            const member = await db.findMcpServerById(m.serverId);
            return !member || member.status !== 'active';
          }))
          : [];
        const inactiveCount = inactiveMembers.filter(Boolean).length;
        if (inactiveCount > 0 && state === 'ready') {
          state = 'degraded';
          detail = `${inactiveCount} of ${config.members.length} member(s) inactive or missing`;
        }
      }

      if (server.lastError && state === 'ready') {
        state = 'degraded';
        detail = server.lastError.message;
      }

      entries.push({
        // The monitor is a read view: locators (URLs, launch arguments) are always masked here, whoever asks.
        server: serializeMcpServer(server, { locators: 'masked' }),
        aggregate: {
          totalRequests: aggregate.totalRequests,
          successCount: aggregate.successCount,
          errorCount: aggregate.errorCount,
          avgLatencyMs: aggregate.avgLatencyMs,
          timeseries: aggregate.timeseries,
        },
        toolStats,
        guardrail: await guardrailStatusOf(tenantDbName, server),
        runtime: { kind, state, detail },
      });
    }

    const [recentLogs, recentAudit] = await Promise.all([
      db.listRecentMcpRequestLogs({ projectId, limit: 50 }),
      db.listMcpAuditLogs({ projectId, limit: 50 }),
    ]);

    // The audit rows are shown masked too (a row written before the masking holds its addresses as typed).
    return { servers: entries, recentLogs, recentAudit: recentAudit.map(maskAuditLogForRead) };
  });
}

/**
 * Records one health observation for an MCP server call. The tenant database
 * name is not in the request context and a routed call may start on a node
 * without one, so it is resolved from the server's tenant (cached). Never
 * throws and is never awaited by the caller.
 */
export function recordMcpServerMetric(
  server: IMcpServer,
  outcome: 'ok' | 'error',
  latencyMs: number,
): void {
  void (async () => {
    try {
      const tenantDbName = await resolveTenantDbName(server.tenantId);
      if (!tenantDbName) return;
      recordEntityMetric({
        tenantDbName,
        tenantId: server.tenantId,
        projectId: server.projectId,
        entityType: 'mcp',
        entityKey: server.key,
        source: 'service',
        outcome,
        latencyMs,
      });
    } catch (error) {
      logger.debug('MCP health metric skipped', { error });
    }
  })();
}
