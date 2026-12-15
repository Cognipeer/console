/**
 * The result check a NEW MCP server starts with.
 *
 * What a remote, stdio or OpenAPI server returns, and the text it describes itself with, reaches the model: a result
 * that hides instructions (a web page, a ticket, a mail) is the usual way to steer an agent. Until now a server was
 * checked only when an operator bound a guardrail to it. A server created with no guardrail binding is now bound to a
 * result check that only observes:
 *
 *  - the guardrail is a tenant-wide one of its own (`mcp-result-check-default`), made from the "Injection in tool
 *    results" template (the offline injection classifier and credential detection on tool results, no model, no credits)
 *    and created in monitor mode: findings are recorded in the guardrail views and its evaluation log, nothing is blocked;
 *  - the server's binding says `monitor` too: a binding in that mode is evaluated and never blocks or rewrites a call
 *    (`mcpHook.ts`), whatever the guardrail's own mode becomes, and an evaluation that fails lets the call through.
 *
 * Servers that exist keep what they have; a server created with a binding of its own (`{ mode: 'off' }` included) keeps
 * that one. The tenant's default tool guardrail (`tool-safety-default`) is not used for this: it is created in enforce
 * mode and blocks.
 */
import { runWithTenantScope } from '@/lib/database';
import type { IMcpGuardrailConfig, McpSourceType } from '@/lib/database';
import { createLogger } from '@/lib/core/logger';
import { GUARDRAIL_CONTRACT_VERSION } from '@/lib/services/guardrail/hooks/contract';
import { invalidateGuardrailCache } from '@/lib/services/guardrail/hooks/recordCache';
import { findGuardrailTemplate } from '@/lib/services/guardrail/templates/catalog';

const logger = createLogger('mcp-default-result-check');

/** Pinned: the guardrail is found again by this key (never routed through the unique-key suffixing of a new guardrail). */
export const DEFAULT_MCP_RESULT_CHECK_KEY = 'mcp-result-check-default';

/** The template the check is made from (`guardrail/templates/catalog.ts`). */
const TEMPLATE_KEY = 'indirect-injection';

/** The source types whose tool definitions, instructions and results come from outside Console. */
const CHECKED_SOURCES: ReadonlySet<McpSourceType> = new Set(['remote', 'stdio', 'openapi']);

/** True when a server of this source type, created with no binding of its own, starts with the default result check. */
export function startsWithDefaultResultCheck(sourceType: McpSourceType, requested: IMcpGuardrailConfig | undefined): boolean {
  return requested === undefined && CHECKED_SOURCES.has(sourceType);
}

/** The binding a server starts with: evaluated, never blocking. */
export function defaultResultCheckBinding(): IMcpGuardrailConfig {
  return { mode: 'monitor', guardrailKey: DEFAULT_MCP_RESULT_CHECK_KEY };
}

/** The preparation in progress per tenant: servers created at the same moment on a new workspace share one guardrail. */
const preparing = new Map<string, Promise<IMcpGuardrailConfig | undefined>>();

/**
 * Makes sure the tenant's default result check exists (once, idempotently) and returns the binding to store. Returns
 * undefined when it cannot be made: the server is then created unbound, as before, and the reason is logged: a check
 * that observes must never stop a server from being created. Calls at the same moment on this node share one attempt (the
 * database does not refuse a second tenant-wide row with the same key); on several nodes a first-ever pair of creates can
 * still leave two identical rows, of which the lookup finds the older and the other is never read.
 */
export function ensureDefaultResultCheck(
  tenantDbName: string,
  tenantId: string,
): Promise<IMcpGuardrailConfig | undefined> {
  const running = preparing.get(tenantDbName);
  if (running) return running;
  const attempt = prepareDefaultResultCheck(tenantDbName, tenantId).finally(() => preparing.delete(tenantDbName));
  preparing.set(tenantDbName, attempt);
  return attempt;
}

async function prepareDefaultResultCheck(
  tenantDbName: string,
  tenantId: string,
): Promise<IMcpGuardrailConfig | undefined> {
  try {
    // `null`: the tenant-wide row only.
    const existing = await runWithTenantScope(tenantDbName, (db) => db.findGuardrailByKey(DEFAULT_MCP_RESULT_CHECK_KEY, null));
    if (existing) return defaultResultCheckBinding();

    const template = findGuardrailTemplate(TEMPLATE_KEY);
    if (!template) throw new Error(`The guardrail template "${TEMPLATE_KEY}" does not exist`);
    try {
      await runWithTenantScope(tenantDbName, (db) => db.createGuardrail({
        tenantId,
        // Tenant-wide, like the default tool guardrail: `resolveGuardrail` falls back to it from every project.
        projectId: undefined,
        key: DEFAULT_MCP_RESULT_CHECK_KEY,
        name: 'MCP result check (default)',
        description: 'Created for MCP servers that are added without a guardrail: it checks what a tool returns for hidden instructions and credentials and records what it finds. It never blocks (monitor mode). Bind another guardrail to a server, or turn the check off on it, from the server\'s security settings.',
        type: 'preset',
        // Every policy runs on `tool.post`: the result is what the check reads.
        target: 'output',
        action: 'flag',
        enabled: true,
        // Open: a check that cannot run lets the call through.
        failMode: 'open',
        mode: 'monitor',
        hooksVersion: GUARDRAIL_CONTRACT_VERSION,
        hooks: template.build({}),
        metadata: { managed: 'mcp-default-result-check', template: { key: template.key, version: template.version } },
        createdBy: 'system',
      }));
    } catch (error) {
      // Two servers created at once on a new workspace both reach the create: the loser reads the winner's row.
      const raced = await runWithTenantScope(tenantDbName, (db) => db.findGuardrailByKey(DEFAULT_MCP_RESULT_CHECK_KEY, null));
      if (!raced) throw error;
    }
    invalidateGuardrailCache(tenantDbName, DEFAULT_MCP_RESULT_CHECK_KEY);
    return defaultResultCheckBinding();
  } catch (error) {
    logger.warn('The default result check could not be prepared: the MCP server is created without a guardrail', {
      tenantId,
      error,
    });
    return undefined;
  }
}
