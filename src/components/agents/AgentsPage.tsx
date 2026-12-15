'use client';

import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  Badge,
  Button,
  Group,
  Menu,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import {
  IconChevronDown,
  IconEye,
  IconPlugConnected,
  IconFileImport,
  IconPlus,
  IconRobot,
  IconTemplate,
  IconTrash,
} from '@tabler/icons-react';
import { useTranslations } from '@/lib/i18n';
import { useDeleteResource } from '@/components/common/confirm';
import PageContainer, { PageHeader } from '@/components/common/ui/PageContainer';
import DataGrid, { type DataGridColumn } from '@/components/common/ui/DataGrid';
import StatusBadge from '@/components/common/ui/StatusBadge';
import CreateAgentModal from './CreateAgentModal';
import ConnectAgentModal from './ConnectAgentModal';
import ImportAgentShell from './ImportAgentShell';
import {
  useAgentList,
  useAgentLlmModels,
  useDeleteAgent,
  useTenantProviders,
  type AgentListItem,
} from '@/lib/api/queries/agents';
import { FlowDrivenLabel, FlowKindBadge, useFlowKindFilterOptions } from '@/components/enterprise/EnterpriseFlowAgentUi';
import { boundToolSummary } from './toolBindingModel';
import { useAgentBulkActions } from './useAgentBulkActions';

/** The main model and the additional ones an agent offers. */
function agentModelKeys(config: { modelKey?: string; additionalModels?: Array<{ modelKey: string }> }): string[] {
  return [config.modelKey, ...(config.additionalModels ?? []).map((m) => m.modelKey)].filter((k): k is string => Boolean(k));
}

type Agent = AgentListItem;

type StatusFilter = 'all' | 'active' | 'inactive' | 'draft';
/** The stored `config.kind` values (`flow` only where Flows are available). */
type KindFilter = 'all' | 'native' | 'external' | 'flow';

/** A missing or unknown kind is a native (Smart) agent. */
function matchesKindFilter(filter: KindFilter, config?: { kind?: string } | null): boolean {
  if (filter === 'all') return true;
  return (config?.kind === 'external' || config?.kind === 'flow' ? config.kind : 'native') === filter;
}
type PublishFilter = 'all' | 'published' | 'unpublished';

/**
 * Tools the agent can call by name — the bound ones (knowledge/memory are shown as capability chips) — and the sources
 * bound with all their tools, whose count the list does not know.
 */
function boundToolCount(agent: Agent): { named: number; allSources: number } {
  return boundToolSummary(agent.config.toolBindings);
}

/** A create-menu entry: title over a one-line description. */
function MenuOption({ title, description }: { title: string; description: string }) {
  return (
    <div className="ds-col" style={{ gap: 1 }}>
      <span style={{ fontSize: 13, fontWeight: 500 }}>{title}</span>
      <span className="ds-muted" style={{ fontSize: 11 }}>
        {description}
      </span>
    </div>
  );
}

export default function AgentsPage() {
  const router = useRouter();
  const t = useTranslations('agents');
  const flowKindOptions = useFlowKindFilterOptions();
  const tTemplates = useTranslations('agentTemplates');
  const tConfirm = useTranslations('common.confirm');
  const tFeedback = useTranslations('navigationFeedback');
  const deleteResource = useDeleteResource();
  const agentsQuery = useAgentList();
  const modelsQuery = useAgentLlmModels();
  const providersQuery = useTenantProviders();
  const deleteAgent = useDeleteAgent();
  const agents = useMemo<Agent[]>(() => agentsQuery.data ?? [], [agentsQuery.data]);
  // The pickers read as empty while their lists load or when a load fails.
  const models = useMemo(() => modelsQuery.data ?? [], [modelsQuery.data]);
  const providers = useMemo(() => providersQuery.data ?? [], [providersQuery.data]);
  // Only the first load shows the table's loading state; a background refetch keeps the rows.
  const loading = agentsQuery.isPending;
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [connectModalOpen, setConnectModalOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [kindFilter, setKindFilter] = useState<KindFilter>('all');
  const [publishFilter, setPublishFilter] = useState<PublishFilter>('all');
  const [modelFilter, setModelFilter] = useState('all');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  const { isError: agentsFailed, errorUpdatedAt: agentsFailedAt, refetch: refetchAgents } = agentsQuery;
  useEffect(() => {
    if (!agentsFailed) return;
    // An empty list would read as "none yet"; say the load failed instead.
    notifications.show({ color: 'red', message: tFeedback('loadFailed') });
  }, [agentsFailed, agentsFailedAt, tFeedback]);

  const handleCreated = (agentId: string, created?: { flowId?: string }) => {
    setCreateModalOpen(false);
    setConnectModalOpen(false);
    setImportOpen(false);
    // A new FlowBase agent starts in its flow editor: the flow is what the agent is.
    router.push(created?.flowId
      ? `/dashboard/agents/${agentId}/flows/${created.flowId}?edit=1`
      : `/dashboard/agents/${agentId}`);
  };

  const handleDelete = async (target: Agent) => {
    const deleted = await deleteResource({
      noun: tConfirm('nouns.agent'),
      name: target.name,
      type: 'agent',
      id: String(target._id),
      action: async () => {
        try {
          await deleteAgent.mutateAsync(String(target._id));
        } catch {
          throw new Error(t('notifications.deleteFailed'));
        }
      },
    });
    if (!deleted) return;
    notifications.show({
      title: t('notifications.deleted'),
      message: t('notifications.deletedDesc', { name: target.name }),
      color: 'teal',
    });
  };

  // Model options come from the agents actually listed, so the filter never
  // offers a model no agent uses (an empty result that looks like a bug).
  const modelOptions = useMemo(() => {
    const keys = new Set<string>();
    for (const a of agents) {
      if (a.config.kind === 'external') continue;
      for (const key of agentModelKeys(a.config)) keys.add(key);
    }
    return [...keys].sort();
  }, [agents]);

  const filtered = useMemo(() => agents.filter((a) => {
    const q = query.trim().toLowerCase();
    if (q) {
      // The key is included: it is what API callers put in `model`, so it is
      // what someone reading a log or a trace will paste here.
      const hit =
        a.name.toLowerCase().includes(q) ||
        a.key.toLowerCase().includes(q) ||
        (a.description ?? '').toLowerCase().includes(q) ||
        agentModelKeys(a.config).some((key) => key.toLowerCase().includes(q)) ||
        (a.config.connection?.protocol ?? '').toLowerCase().includes(q);
      if (!hit) return false;
    }
    if (statusFilter !== 'all' && a.status !== statusFilter) return false;
    if (!matchesKindFilter(kindFilter, a.config)) return false;
    // API channels run the PUBLISHED version, so "never published" is the
    // set of agents no external caller can actually reach yet.
    if (publishFilter === 'published' && !a.publishedVersion) return false;
    if (publishFilter === 'unpublished' && a.publishedVersion) return false;
    if (modelFilter !== 'all' && !agentModelKeys(a.config).includes(modelFilter)) return false;
    return true;
  }), [agents, query, statusFilter, kindFilter, publishFilter, modelFilter]);

  // A bulk action applies to what is on screen: an agent the filters hide is not counted and not changed.
  const selectedAgents = useMemo(() => filtered.filter((a) => selectedIds.has(a._id)), [filtered, selectedIds]);
  const visibleSelection = useMemo(() => new Set(selectedAgents.map((a) => a._id)), [selectedAgents]);
  const bulk = useAgentBulkActions({
    selected: selectedAgents,
    models,
    onDone: (remaining) => setSelectedIds(new Set(remaining)),
  });

  const filtersApplied =
    Boolean(query.trim()) || statusFilter !== 'all' || kindFilter !== 'all'
    || publishFilter !== 'all' || modelFilter !== 'all';

  const columns: DataGridColumn<Agent>[] = [
    {
      key: 'name',
      label: t('table.name'),
      render: (agent) => (
        <div className="ds-col" style={{ gap: 2 }}>
          <Group gap={6} wrap="nowrap">
            <span style={{ fontSize: 13, fontWeight: 500 }}>{agent.name}</span>
            {agent.config.kind === 'external' ? (
              <Badge
                size="xs"
                variant="light"
                color="violet"
                leftSection={<IconPlugConnected size={10} />}
              >
                {t('connectedBadge')}
              </Badge>
            ) : null}
            {agent.config.kind === 'flow' ? <FlowKindBadge /> : null}
          </Group>
          {agent.description ? (
            <span
              className="ds-muted"
              style={{
                fontSize: 11.5,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                maxWidth: 360,
              }}
            >
              {agent.description}
            </span>
          ) : null}
        </div>
      ),
    },
    {
      key: 'model',
      label: t('table.model'),
      render: (agent) => (
        <span className="ds-mono" style={{ fontSize: 12 }}>
          {agent.config.kind === 'external'
            ? (agent.config.connection?.protocol ?? 'external')
            : agent.config.kind === 'flow'
              ? <FlowDrivenLabel />
              : (agent.config.modelKey ?? '—')}
          {agent.config.kind !== 'external' && agent.config.additionalModels?.length ? (
            <span className="ds-muted" title={agent.config.additionalModels.map((m) => m.modelKey).join(', ')}>
              {' '}+{agent.config.additionalModels.length}
            </span>
          ) : null}
        </span>
      ),
    },
    {
      key: 'published',
      label: 'Published',
      render: (agent) => (
        agent.config.kind === 'external'
          ? <span className="ds-faint" style={{ fontSize: 12 }}>—</span>
          : agent.publishedVersion
            ? <Badge size="xs" variant="light" color="teal">v{agent.publishedVersion}</Badge>
            : <Badge size="xs" variant="light" color="gray">draft only</Badge>
      ),
    },
    {
      key: 'capabilities',
      label: 'Capabilities',
      render: (agent) => {
        const { named, allSources } = boundToolCount(agent);
        const tools = named + allSources;
        return (
          <Group gap={4} wrap="nowrap">
            {named > 0 ? <Badge size="xs" variant="outline" color="gray">{named} tools</Badge> : null}
            {allSources > 0 ? (
              <Badge size="xs" variant="outline" color="gray">
                all tools · {allSources} source{allSources === 1 ? '' : 's'}
              </Badge>
            ) : null}
            {agent.config.knowledgeEngineKey ? <Badge size="xs" variant="outline" color="blue">knowledge</Badge> : null}
            {agent.config.memory?.enabled ? <Badge size="xs" variant="outline" color="grape">memory</Badge> : null}
            {agent.config.subagents?.length ? (
              <Badge size="xs" variant="outline" color="violet">{agent.config.subagents.length} sub-agents</Badge>
            ) : null}
            {!tools && !agent.config.knowledgeEngineKey && !agent.config.memory?.enabled && !agent.config.subagents?.length
              ? <span className="ds-faint" style={{ fontSize: 12 }}>—</span>
              : null}
          </Group>
        );
      },
    },
    {
      key: 'status',
      label: t('table.status'),
      render: (agent) => (
        <StatusBadge
          status={agent.status === 'active' ? 'active' : 'paused'}
          label={agent.status}
        />
      ),
    },
    {
      key: 'created',
      label: t('table.createdAt'),
      render: (agent) => (
        <span className="ds-faint" style={{ fontSize: 12.5 }}>
          {new Date(agent.createdAt).toLocaleDateString()}
        </span>
      ),
    },
  ];

  return (
    <PageContainer>
      <PageHeader
        eyebrow="Build · Agents"
        title={t('title')}
        subtitle={t('subtitle')}
        actions={
          <>
          <Button variant="default" size="sm" leftSection={<IconTemplate size={14} />} onClick={() => router.push('/dashboard/agents/templates')}>
            {tTemplates('ui.entry.link')}
          </Button>
          <Menu position="bottom-end" withinPortal>
            <Menu.Target>
              <Button
                color="teal"
                size="sm"
                leftSection={<IconPlus size={14} stroke={1.7} />}
                rightSection={<IconChevronDown size={14} />}
              >
                {t('createAgent')}
              </Button>
            </Menu.Target>
            <Menu.Dropdown>
              <Menu.Item
                leftSection={<IconTemplate size={15} />}
                onClick={() => router.push('/dashboard/agents/templates')}
              >
                <MenuOption title={tTemplates('ui.entry.menuTitle')} description={tTemplates('ui.entry.menuDescription')} />
              </Menu.Item>
              <Menu.Item
                leftSection={<IconRobot size={15} />}
                onClick={() => setCreateModalOpen(true)}
              >
                <MenuOption title={t('createAgent')} description={t('createAgentDesc')} />
              </Menu.Item>
              <Menu.Item
                leftSection={<IconPlugConnected size={15} />}
                onClick={() => setConnectModalOpen(true)}
              >
                <MenuOption title={t('connectAgent')} description={t('connectAgentDesc')} />
              </Menu.Item>
              <Menu.Divider />
              <Menu.Item
                leftSection={<IconFileImport size={15} />}
                onClick={() => setImportOpen(true)}
              >
                <MenuOption
                  title="Import"
                  description="From a Claude Managed Agent or an agent manifest (YAML / JSON)"
                />
              </Menu.Item>
            </Menu.Dropdown>
          </Menu>
          </>
        }
      />

      <DataGrid<Agent>
        records={filtered}
        loading={loading}
        rowKey={(a) => a._id}
        onRowClick={(a) => router.push(`/dashboard/agents/${a._id}`)}
        columns={columns}
        selectable
        selected={visibleSelection}
        onSelectionChange={setSelectedIds}
        bulkActions={bulk.actions}
        search={{
          value: query,
          onChange: setQuery,
          placeholder: 'Search name, key, model…',
        }}
        filters={[
          {
            value: statusFilter,
            onChange: (v) => setStatusFilter(v as StatusFilter),
            ariaLabel: 'Filter by status',
            width: 130,
            options: [
              { value: 'all', label: 'All statuses' },
              { value: 'active', label: 'Active' },
              { value: 'draft', label: 'Draft' },
              { value: 'inactive', label: 'Inactive' },
            ],
          },
          {
            value: publishFilter,
            onChange: (v) => setPublishFilter(v as PublishFilter),
            ariaLabel: 'Filter by published version',
            width: 150,
            options: [
              { value: 'all', label: 'Any version' },
              { value: 'published', label: 'Published' },
              { value: 'unpublished', label: 'Never published' },
            ],
          },
          {
            value: kindFilter,
            onChange: (v) => setKindFilter(v as KindFilter),
            ariaLabel: 'Filter by agent kind',
            width: 130,
            options: [
              { value: 'all', label: 'All kinds' },
              { value: 'native', label: t('kindSmart') },
              { value: 'external', label: t('kindConnected') },
              ...flowKindOptions,
            ],
          },
          {
            value: modelFilter,
            onChange: setModelFilter,
            ariaLabel: 'Filter by model',
            width: 170,
            options: [
              { value: 'all', label: 'All models' },
              ...modelOptions.map((key) => ({ value: key, label: key })),
            ],
          },
        ]}
        toolbarRight={filtersApplied ? (
          <Button
            size="xs"
            variant="subtle"
            color="gray"
            onClick={() => {
              setQuery('');
              setStatusFilter('all');
              setKindFilter('all');
              setPublishFilter('all');
              setModelFilter('all');
            }}
          >
            Clear filters
          </Button>
        ) : undefined}
        onRefresh={() => void refetchAgents()}
        refreshing={agentsQuery.isFetching}
        empty={{
          icon: <IconRobot size={26} stroke={1.7} />,
          title: t('empty.title'),
          description: t('empty.description'),
          primaryAction: {
            label: t('createAgent'),
            icon: <IconPlus size={14} stroke={1.7} />,
            onClick: () => setCreateModalOpen(true),
          },
          extra: (
            <Button mt="xs" size="sm" variant="subtle" leftSection={<IconTemplate size={14} />} onClick={() => router.push('/dashboard/agents/templates')}>
              {tTemplates('ui.entry.browse')}
            </Button>
          ),
        }}
        footerLeft={`Showing ${filtered.length} of ${agents.length} agents`}
        rowActions={(agent) => [
          {
            id: 'view',
            label: t('actions.view'),
            icon: <IconEye size={14} />,
            onClick: () => router.push(`/dashboard/agents/${agent._id}`),
          },
          {
            id: 'delete',
            label: t('actions.delete'),
            icon: <IconTrash size={14} />,
            color: 'red',
            onClick: () => void handleDelete(agent),
          },
        ]}
      />

      {bulk.dialog}

      <CreateAgentModal
        opened={createModalOpen}
        onClose={() => setCreateModalOpen(false)}
        models={models}
        onCreated={handleCreated}
      />

      <ImportAgentShell
        opened={importOpen}
        onClose={() => setImportOpen(false)}
        onImported={handleCreated}
      />
      <ConnectAgentModal
        opened={connectModalOpen}
        onClose={() => setConnectModalOpen(false)}
        providers={providers.map((p) => ({ key: p.key, label: p.label || p.name || p.key }))}
        onCreated={handleCreated}
      />

    </PageContainer>
  );
}
