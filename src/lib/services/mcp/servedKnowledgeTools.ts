/**
 * The knowledge base tools of an MCP server as they are served (tools/list).
 *
 * A server stores the tool definitions it was created or refreshed with, and a composite stores copies of its members'.
 * The `filter` description of a knowledge base search lists the module's filterable keys and, for a module without
 * document access control, the values of its list columns. Whether the module has access control can change after the
 * definition was stored, so a stored definition of a module that has it is written again here, from the module as it is
 * now: keys, types and labels, no values taken from records. Anything else is served as stored.
 */

import { runWithTenantScope, type IMcpServer, type IMcpTool } from '@/lib/database';
import { getRagModule } from '@/lib/services/rag/ragService';
import { describableFieldGuide } from '@/lib/services/rag/table/fieldGuide';
import { searchFilterDescription } from './internal/knowledgeFilterDescription';

const KNOWLEDGE_BASE_PROVIDER = 'knowledge-base';

function filterOf(tool: IMcpTool): { description?: unknown } | undefined {
  const properties = tool.inputSchema?.properties as Record<string, unknown> | undefined;
  const filter = properties?.filter;
  return filter && typeof filter === 'object' ? filter as { description?: unknown } : undefined;
}

/** The knowledge base a stored server publishes, by the instance it is bound to. */
function knowledgeInstanceOf(server: Pick<IMcpServer, 'metadata'>): string | undefined {
  const internal = (server.metadata as Record<string, unknown> | undefined)?.internal as
    | { provider?: string; instanceKey?: string }
    | undefined;
  return internal?.provider === KNOWLEDGE_BASE_PROVIDER ? internal.instanceKey : undefined;
}

/** `server` with the filter descriptions of its knowledge base tools made current; the same object when nothing changes. */
export async function withCurrentKnowledgeFilters(tenantDbName: string, server: IMcpServer): Promise<IMcpServer> {
  const tools = server.tools ?? [];
  if (!tools.some((tool) => typeof filterOf(tool)?.description === 'string')) return server;

  const ownInstance = knowledgeInstanceOf(server);
  const members = new Map<string, Promise<IMcpServer | null>>();
  const memberOf = (serverId: string) => {
    let found = members.get(serverId);
    if (!found) {
      found = runWithTenantScope(tenantDbName, (db) => db.findMcpServerById(serverId));
      members.set(serverId, found);
    }
    return found;
  };
  const modules = new Map<string, Promise<Awaited<ReturnType<typeof getRagModule>>>>();
  const moduleOf = (instanceKey: string, projectId: string | undefined) => {
    const cacheKey = `${projectId ?? ''}/${instanceKey}`;
    let found = modules.get(cacheKey);
    if (!found) {
      found = getRagModule(tenantDbName, instanceKey, projectId);
      modules.set(cacheKey, found);
    }
    return found;
  };

  let changed = false;
  const served = await Promise.all(tools.map(async (tool) => {
    const filter = filterOf(tool);
    if (typeof filter?.description !== 'string') return tool;

    let instanceKey = ownInstance;
    let projectId = server.projectId;
    if (tool.origin?.serverId) {
      // A composite's tool: the knowledge base is the member's.
      const member = await memberOf(tool.origin.serverId);
      instanceKey = member ? knowledgeInstanceOf(member) : undefined;
      projectId = member?.projectId;
    }
    if (!instanceKey) return tool;

    const ragModule = await moduleOf(instanceKey, projectId);
    if (!ragModule || ragModule.access?.enabled !== true || !ragModule.filterableFields?.length) return tool;
    const description = searchFilterDescription(ragModule.filterableFields, describableFieldGuide(ragModule));
    if (description === filter.description) return tool;

    changed = true;
    const properties = tool.inputSchema.properties as Record<string, unknown>;
    return { ...tool, inputSchema: { ...tool.inputSchema, properties: { ...properties, filter: { ...filter, description } } } };
  }));
  return changed ? { ...server, tools: served } : server;
}
