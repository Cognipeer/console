'use client';

/**
 * Where an agent's tools come from, as groups: custom tools, MCP servers (the hub's and the agent's own) and, where
 * available, flows and channel tools. The built-in capabilities (web search, web page fetch, browser) are not here:
 * they have Build sections of their own. The agent's Tools list and the tool picker both read these, so
 * a source has the same name and the same tool count in both.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { IAgentToolBinding, IToolAction, IToolActionAnnotations } from '@/lib/database/provider/types.domain';
import type { McpSourceType } from '@/lib/database/provider/types.extended';
import { useFlowToolSource, type FlowToolSource } from '@/components/enterprise/EnterpriseFlowAgentUi';
import { useChannelToolGroup, type ChannelToolGroup } from '@/components/enterprise/EnterpriseChannelToolsUi';
import { useConnectorAccountModes } from '@/components/enterprise/EnterpriseConnectorToolsUi';
import { apiGet } from '@/lib/api/client';
import { classifyTool } from '@/lib/services/agents/agentHumanInTheLoop';
import { effectiveActionAnnotations, mcpToolMarkings, toolHintsTrusted, type ToolKind } from '@/lib/services/tools/actionAnnotations';
import { defaultAnnotationsForSource } from '@/lib/services/mcp/toolAnnotations';

export type ToolBinding = IAgentToolBinding;

/** One tool of a source. */
export interface ToolSourceTool {
  name: string;
  description: string;
  /** What it does as approval reads it (the classification the runtime makes); absent where the source says nothing. */
  kind?: ToolKind;
}

/** One source of tools: what a binding's `source` + `sourceKey` point at. */
export interface ToolSourceGroup {
  /** Discriminator – matches ToolBinding.source */
  source: ToolBinding['source'];
  /** Unique key of the source (e.g. tool key, MCP server key, or system tool key) */
  sourceKey: string;
  /** Human-readable name */
  name: string;
  description?: string;
  /** Source type label (OpenAPI / MCP / System / Flow) */
  typeLabel: string;
  /** A connector's tool (managed by another module): listed with a Connector badge. */
  managed?: boolean;
  /** An MCP server that belongs to this agent (created inside it). */
  ownedByAgent?: boolean;
  /** The record's id, for an MCP server: what its screen and DELETE take. */
  recordId?: string;
  /** Switched off: its bound tools are still listed, but it is not offered for new ones. */
  inactive?: boolean;
  /** Available tools within this source (an MCP server's without the ones switched off on it). */
  tools: ToolSourceTool[];
  /** An MCP server: how many of its tools are switched off on it (not offered, not bound by "All tools"). */
  disabledToolCount?: number;
  /** A connector's tool: the connector it belongs to. */
  connectorId?: string;
  /** A connector's tool: whose account it acts as, where that is known (each person's own, or the project's). */
  accountMode?: 'org' | 'user';
}

/** `source::sourceKey`: one group, one binding. */
export const sourceIdOf = (ref: { source: string; sourceKey: string }) => `${ref.source}::${ref.sourceKey}`;

const isInactive = (status: unknown) => typeof status === 'string' && status !== 'active';

async function getJson<T>(url: string): Promise<T | null> {
  try {
    return await apiGet<T>(url);
  } catch {
    return null;
  }
}

interface LoadInput {
  /** The agent being edited: its own MCP servers are listed with the hub's. */
  agentId?: string;
  bindings: ToolBinding[];
  flowTools: FlowToolSource | null;
  channelToolGroup: ChannelToolGroup | null;
}

/**
 * Every source, switched-off ones included (marked `inactive`). A source that fails to load is left out; the others
 * still are listed.
 */
export async function loadToolSources({ agentId, bindings, flowTools, channelToolGroup }: LoadInput): Promise<{
  sources: ToolSourceGroup[];
  flowsByKey: Record<string, unknown>;
}> {
  type ToolRecord = {
    key: string; name: string; description?: string; type: string; status?: string; managedBy?: { id: string }; metadata?: Record<string, unknown>;
    actions?: Array<{ key: string; name: string; description: string } & Partial<Pick<IToolAction, 'executionType' | 'httpMethod' | 'annotations'>>>;
  };
  type McpRecord = {
    id: string; key: string; name: string; description?: string; status?: string; owner?: unknown;
    tools?: { name: string; description: string; annotations?: IToolActionAnnotations; httpMethod?: string }[];
    disabledTools?: string[];
    /** The operator's annotation overrides by tool name, and the server's source type (the kinds are read from them). */
    toolAnnotations?: Record<string, unknown>;
    sourceType?: string;
    /** Effective trust in the server's own hints (`serverHintsTrusted`, served by `/api/mcp`); absent reads as not trusted. */
    hintsTrusted?: boolean;
  };

  const [toolsData, mcpData] = await Promise.all([
    getJson<{ tools?: ToolRecord[] }>('/api/tools'),
    // The hub's servers and this agent's own ones.
    getJson<{ servers?: McpRecord[] }>(`/api/mcp${agentId ? `?agentId=${encodeURIComponent(agentId)}` : ''}`),
  ]);

  // Web search, web page fetch and the browser are not tools here: they are the agent's built-in capabilities, each
  // with a Build section of its own (`agentCapabilities.ts`).
  const groups: ToolSourceGroup[] = [];
  if (channelToolGroup) groups.push(channelToolGroup);

  for (const t of toolsData?.tools ?? []) {
    groups.push({
      source: 'tool',
      sourceKey: t.key,
      name: t.name,
      description: t.description,
      typeLabel: t.type === 'openapi' ? 'OpenAPI' : t.type === 'connector' ? 'Connector' : 'MCP',
      managed: Boolean(t.managedBy),
      ...(t.managedBy?.id ? { connectorId: t.managedBy.id } : {}),
      inactive: isInactive(t.status),
      tools: (t.actions ?? []).map((a) => ({
        name: a.key,
        description: a.description || a.name,
        // As the approvals table classifies it (`boundToolKinds`): the same rule the runtime applies.
        kind: classifyTool(a.name, effectiveActionAnnotations(a as Pick<IToolAction, 'executionType' | 'httpMethod' | 'annotations'>, { trustServerHints: toolHintsTrusted(t) })),
      })),
    });
  }

  for (const s of mcpData?.servers ?? []) {
    const disabled = new Set(s.disabledTools ?? []);
    const overrides = s.toolAnnotations ?? {};
    const sourceDefaults = defaultAnnotationsForSource(s.sourceType as McpSourceType | undefined);
    const tools = s.tools ?? [];
    groups.push({
      source: 'mcp',
      sourceKey: s.key,
      name: s.name,
      description: s.description,
      typeLabel: 'MCP server',
      ownedByAgent: Boolean(s.owner),
      recordId: s.id,
      inactive: isInactive(s.status),
      tools: tools.filter((t) => !disabled.has(t.name)).map((t) => ({
        name: t.name,
        description: t.description,
        kind: classifyTool(t.name, mcpToolMarkings(t, Object.hasOwn(overrides, t.name) ? overrides[t.name] : undefined, sourceDefaults, { trustServerHints: s.hintsTrusted ?? false })),
      })),
      disabledToolCount: tools.filter((t) => disabled.has(t.name)).length,
    });
  }

  // Flows (headless ones, published or draft). A person without flows access, or an edition
  // without the service, simply gets no group.
  let flowsByKey: Record<string, unknown> = {};
  if (flowTools) {
    try {
      const loaded = await flowTools.load(bindings);
      flowsByKey = loaded.known;
      groups.push(...loaded.groups);
    } catch {
      /* the flows service is optional here */
    }
  }

  return { sources: groups, flowsByKey };
}

/**
 * The tool sources, loaded while `enabled` and again whenever `reloadKey` changes or `reload()` is called. A load
 * started later wins over one still running.
 */
export function useToolSources({
  agentId,
  bindings,
  enabled,
  reloadKey = '',
}: {
  agentId?: string;
  bindings: ToolBinding[];
  enabled: boolean;
  reloadKey?: string;
}) {
  const flowTools = useFlowToolSource();
  const channelToolGroup = useChannelToolGroup();
  const bindingsRef = useRef(bindings);
  bindingsRef.current = bindings;
  const requestRef = useRef(0);
  const [state, setState] = useState<{ sources: ToolSourceGroup[]; flowsByKey: Record<string, unknown>; loaded: boolean }>(
    { sources: [], flowsByKey: {}, loaded: false },
  );
  const [loading, setLoading] = useState(false);

  const reload = useCallback(async () => {
    const request = ++requestRef.current;
    setLoading(true);
    try {
      const loaded = await loadToolSources({ agentId, bindings: bindingsRef.current, flowTools, channelToolGroup });
      if (request === requestRef.current) setState({ ...loaded, loaded: true });
    } finally {
      if (request === requestRef.current) setLoading(false);
    }
  }, [agentId, flowTools, channelToolGroup]);

  useEffect(() => {
    if (enabled) void reload();
  }, [enabled, reload, reloadKey]);

  // Whose account a connector's tool acts as: asked for only once a source is a connector's.
  const accountModes = useConnectorAccountModes(enabled && state.sources.some((group) => group.connectorId));
  const sources = useMemo(
    () => (accountModes
      ? state.sources.map((group) => (group.connectorId && accountModes[group.connectorId]
        ? { ...group, accountMode: accountModes[group.connectorId] }
        : group))
      : state.sources),
    [state.sources, accountModes],
  );

  return { ...state, sources, loading, reload };
}
