'use client';

import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import {
  IconApi,
  IconCloud,
  IconEdit,
  IconEye,
  IconPlayerPause,
  IconPlayerPlay,
  IconPlugConnected,
  IconPlus,
  IconTool,
  IconTrash,
} from '@tabler/icons-react';
import PageContainer, { PageHeader } from '@/components/common/ui/PageContainer';
import StatTile from '@/components/common/ui/StatTile';
import DataGrid, { type DataGridColumn } from '@/components/common/ui/DataGrid';
import StatusBadge from '@/components/common/ui/StatusBadge';
import { useTranslations } from '@/lib/i18n';
import { useDeleteResource } from '@/components/common/confirm';
import CreateToolModal from '@/components/tools/CreateToolModal';
import type { ToolView } from '@/lib/services/tools';
import { useDeleteTool, useSetToolStatus, useToolList } from '@/lib/api/queries/tools';

const TYPE_LABEL: Record<string, string> = {
  openapi: 'OpenAPI',
  mcp: 'MCP',
};

/** A connector's tool: the Tools API refuses to edit, switch or delete it (409). */
const isManaged = (t: ToolView) => Boolean(t.managedBy);

export default function ToolsPage() {
  const toolsQuery = useToolList();
  const setToolStatus = useSetToolStatus();
  const deleteTool = useDeleteTool();
  const tools = useMemo<ToolView[]>(() => toolsQuery.data ?? [], [toolsQuery.data]);
  // Only the first load shows the table's loading state; a background refetch keeps the rows.
  const loading = toolsQuery.isPending;
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const router = useRouter();
  const tConfirm = useTranslations('common.confirm');
  const tFeedback = useTranslations('navigationFeedback');
  const tm = useTranslations('managedTools');
  const tReview = useTranslations('toolReview');
  const deleteResource = useDeleteResource();

  const { isError: toolsFailed, errorUpdatedAt: toolsFailedAt } = toolsQuery;
  useEffect(() => {
    if (!toolsFailed) return;
    // An empty list would read as "none yet"; say the load failed instead.
    notifications.show({ color: 'red', message: tFeedback('loadFailed') });
  }, [toolsFailed, toolsFailedAt, tFeedback]);

  const handleToggleStatus = async (t: ToolView) => {
    try {
      const newStatus = t.status === 'active' ? 'disabled' : 'active';
      try {
        await setToolStatus.mutateAsync({ id: t.id, status: newStatus });
      } catch {
        throw new Error('Failed to update tool');
      }
      notifications.show({
        title: newStatus === 'active' ? 'Tool enabled' : 'Tool disabled',
        message: `"${t.name}" has been ${newStatus === 'active' ? 'enabled' : 'disabled'}`,
        color: newStatus === 'active' ? 'teal' : 'orange',
      });
    } catch (err) {
      notifications.show({
        title: 'Error',
        message: err instanceof Error ? err.message : 'Failed to update',
        color: 'red',
      });
    }
  };

  const confirmDelete = async (target: ToolView) => {
    const deleted = await deleteResource({
      noun: tConfirm('nouns.tool'),
      name: target.name,
      type: 'tool',
      id: target.id,
      action: async () => {
        try {
          await deleteTool.mutateAsync(target.id);
        } catch {
          throw new Error('Failed to delete');
        }
      },
    });
    if (!deleted) return;
    notifications.show({
      title: 'Tool deleted',
      message: `"${target.name}" was deleted`,
      color: 'red',
    });
  };

  const filtered = useMemo(() => {
    return tools.filter((t) => {
      if (typeFilter !== 'all' && t.type !== typeFilter) return false;
      if (statusFilter !== 'all' && t.status !== statusFilter) return false;
      if (query) {
        const q = query.toLowerCase();
        if (
          !t.name.toLowerCase().includes(q) &&
          !(t.description ?? '').toLowerCase().includes(q) &&
          !t.key.toLowerCase().includes(q)
        ) {
          return false;
        }
      }
      return true;
    });
  }, [tools, query, typeFilter, statusFilter]);

  const totalTools = tools.length;
  const activeTools = tools.filter((t) => t.status === 'active').length;
  const disabledTools = totalTools - activeTools;
  const totalActions = tools.reduce((sum, t) => sum + (t.actions?.length ?? 0), 0);

  const columns: DataGridColumn<ToolView>[] = [
    {
      key: 'name',
      label: 'Name',
      render: (t) => (
        <div className="ds-col" style={{ gap: 2, whiteSpace: 'nowrap' }}>
          <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--ds-text)' }}>
            {t.name}
          </span>
          {t.description ? (
            <span className="ds-faint" style={{ fontSize: 11.5, maxWidth: 320 }}>
              {t.description.length > 60
                ? `${t.description.slice(0, 60)}…`
                : t.description}
            </span>
          ) : (
            <span className="ds-faint ds-mono" style={{ fontSize: 11 }}>
              {t.key}
            </span>
          )}
        </div>
      ),
    },
    {
      key: 'type',
      label: 'Type',
      render: (t) => (
        <span
          className={`ds-badge ${
            t.type === 'openapi' ? 'ds-badge-info' : t.type === 'connector' ? 'ds-badge-grape' : 'ds-badge-teal'
          }`}
        >
          {t.type === 'openapi' ? (
            <IconApi size={10} stroke={2} />
          ) : t.type === 'connector' ? (
            <IconPlugConnected size={10} stroke={2} />
          ) : (
            <IconCloud size={10} stroke={2} />
          )}
          {t.type === 'connector' ? tm('badge') : (TYPE_LABEL[t.type] ?? t.type)}
        </span>
      ),
    },
    {
      key: 'source',
      label: tm('source'),
      render: (t) =>
        isManaged(t) ? (
          <span className="ds-badge ds-badge-grape">
            <IconPlugConnected size={10} stroke={2} />
            {tm('badge')}
          </span>
        ) : (
          <span className="ds-faint" style={{ fontSize: 12 }}>
            {tm('manual')}
          </span>
        ),
    },
    {
      key: 'actions',
      label: 'Actions',
      align: 'right',
      render: (t) => (
        <span
          className="ds-mono"
          style={{ fontSize: 12.5, fontVariantNumeric: 'tabular-nums' }}
        >
          {t.actions?.length ?? 0}
          {(t.definitionReview?.pending.length ?? 0) > 0 ? (
            <span className="ds-badge ds-badge-warn" style={{ marginLeft: 8 }} data-testid="tool-review-badge">
              {tReview('badge', { count: t.definitionReview?.pending.length ?? 0 })}
            </span>
          ) : null}
        </span>
      ),
    },
    {
      key: 'status',
      label: 'Status',
      render: (t) => (
        <StatusBadge status={t.status === 'active' ? 'active' : 'paused'} />
      ),
    },
    {
      key: 'key',
      label: 'Key',
      render: (t) => (
        <span className="ds-mono ds-faint" style={{ fontSize: 12 }}>
          {t.key}
        </span>
      ),
    },
  ];

  return (
    <PageContainer>
      <PageHeader
        eyebrow="Build · Agents · Tools"
        title="Tools"
        subtitle="Manage tools from OpenAPI specs or MCP servers. Tools are available for agents and direct API execution."
        actions={
          <Button
            color="teal"
            size="sm"
            leftSection={<IconPlus size={14} stroke={1.7} />}
            onClick={() => setCreateModalOpen(true)}
          >
            New tool
          </Button>
        }
      />

      <div className="ds-stat-grid" style={{ marginBottom: 16 }}>
        <StatTile label="Total tools" value={totalTools} icon={<IconTool size={14} />} />
        <StatTile label="Active" value={activeTools} />
        <StatTile label="Disabled" value={disabledTools} />
        <StatTile label="Total actions" value={totalActions} />
      </div>

      <DataGrid<ToolView>
        records={filtered}
        loading={loading}
        rowKey={(t) => t.id}
        onRowClick={(t) => router.push(`/dashboard/agents/tools/${t.id}`)}
        columns={columns}
        search={{
          value: query,
          onChange: setQuery,
          placeholder: 'Filter by name, key, or description…',
        }}
        filters={[
          {
            value: typeFilter,
            onChange: setTypeFilter,
            ariaLabel: 'Filter by type',
            width: 140,
            options: [
              { value: 'all', label: 'All types' },
              { value: 'openapi', label: 'OpenAPI' },
              { value: 'mcp', label: 'MCP' },
              { value: 'connector', label: tm('badge') },
            ],
          },
          {
            value: statusFilter,
            onChange: setStatusFilter,
            ariaLabel: 'Filter by status',
            width: 140,
            options: [
              { value: 'all', label: 'All statuses' },
              { value: 'active', label: 'Active' },
              { value: 'disabled', label: 'Disabled' },
            ],
          },
        ]}
        onRefresh={() => void toolsQuery.refetch()}
        refreshing={toolsQuery.isFetching}
        empty={{
          icon: <IconTool size={26} stroke={1.7} />,
          title: 'No tools yet',
          description:
            'Add your first tool by importing an OpenAPI specification or connecting to an MCP server. Tools can be used by agents or called directly via the API.',
          primaryAction: {
            label: 'Create your first tool',
            icon: <IconPlus size={14} stroke={1.7} />,
            onClick: () => setCreateModalOpen(true),
          },
        }}
        footerLeft={`Showing ${filtered.length} of ${totalTools} tools`}
        rowActions={(t) => [
          {
            id: 'view',
            label: 'View',
            icon: <IconEye size={14} />,
            onClick: () => router.push(`/dashboard/agents/tools/${t.id}`),
          },
          {
            id: 'edit',
            label: 'Edit',
            icon: <IconEdit size={14} />,
            hidden: isManaged,
            onClick: () => router.push(`/dashboard/agents/tools/${t.id}`),
          },
          {
            id: 'toggle',
            label: t.status === 'active' ? 'Disable' : 'Enable',
            icon:
              t.status === 'active' ? (
                <IconPlayerPause size={14} />
              ) : (
                <IconPlayerPlay size={14} />
              ),
            hidden: isManaged,
            onClick: () => void handleToggleStatus(t),
          },
          { divider: true, hidden: isManaged },
          {
            id: 'delete',
            label: 'Delete',
            icon: <IconTrash size={14} />,
            color: 'red',
            hidden: isManaged,
            onClick: () => void confirmDelete(t),
          },
        ]}
      />

      <CreateToolModal
        opened={createModalOpen}
        onClose={() => setCreateModalOpen(false)}
        onCreated={(t) => {
          void toolsQuery.refetch();
          router.push(`/dashboard/agents/tools/${t.id}`);
        }}
      />
    </PageContainer>
  );
}
