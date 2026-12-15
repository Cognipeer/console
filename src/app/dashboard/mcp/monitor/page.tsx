'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Button, SegmentedControl, Tooltip } from '@mantine/core';
import {
  IconActivity,
  IconAlertTriangle,
  IconClock,
  IconGauge,
  IconRefresh,
  IconServer,
  IconShieldOff,
} from '@tabler/icons-react';
import PageContainer, { PageHeader } from '@/components/common/ui/PageContainer';
import StatTile from '@/components/common/ui/StatTile';
import DataGrid, { type DataGridColumn } from '@/components/common/ui/DataGrid';
import StatusBadge from '@/components/common/ui/StatusBadge';
import McpGuardrailBadge from '@/components/mcp/McpGuardrailBadge';
import { McpAuditPeerLine, McpAuditRequestCell } from '@/components/mcp/McpAuditTrace';
import { useTranslations } from '@/lib/i18n';
import { useMcpMonitor, type McpAuditRow, type McpMonitorEntry, type McpRequestLogRow, type McpToolStat } from '@/lib/api/queries/mcp';

type ToolRow = McpToolStat & { rowId: string; serverId: string; serverName: string };

type MonitorEntry = McpMonitorEntry;
type RequestLogRow = McpRequestLogRow;
type AuditRow = McpAuditRow;

const NO_ENTRIES: MonitorEntry[] = [];
const NO_LOGS: RequestLogRow[] = [];
const NO_AUDIT: AuditRow[] = [];

const RUNTIME_LABELS: Record<string, string> = {
  'openapi': 'OpenAPI proxy',
  'remote': 'Remote proxy',
  'stdio-subprocess': 'Subprocess',
  'stdio-sandbox': 'Sandbox',
};

const STATE_BADGE: Record<string, 'active' | 'paused' | 'error' | 'pending'> = {
  ready: 'active',
  disabled: 'paused',
  degraded: 'error',
  unavailable: 'pending',
};

function formatTime(value?: string): string {
  if (!value) return '—';
  try {
    return new Date(value).toLocaleString();
  } catch {
    return value;
  }
}

export default function McpMonitorPage() {
  const tSecurity = useTranslations('mcpSecurity');
  const monitorQuery = useMcpMonitor();
  const entries = monitorQuery.data?.servers ?? NO_ENTRIES;
  const recentLogs = monitorQuery.data?.recentLogs ?? NO_LOGS;
  const recentAudit = monitorQuery.data?.recentAudit ?? NO_AUDIT;
  const loading = monitorQuery.isPending;
  const [activityView, setActivityView] = useState<'requests' | 'audit'>('requests');
  const router = useRouter();
  const load = async () => {
    await monitorQuery.refetch();
  };

  const totals = useMemo(() => {
    const requests = entries.reduce((s, e) => s + e.aggregate.totalRequests, 0);
    const errors = entries.reduce((s, e) => s + e.aggregate.errorCount, 0);
    const latencies = entries
      .map((e) => e.aggregate.avgLatencyMs)
      .filter((l): l is number => typeof l === 'number' && l > 0);
    const avgLatency = latencies.length
      ? Math.round(latencies.reduce((s, l) => s + l, 0) / latencies.length)
      : null;
    const degraded = entries.filter(
      (e) => e.runtime.state === 'degraded' || e.runtime.state === 'unavailable',
    ).length;
    const blocked = entries.reduce((s, e) => s + (e.toolStats ?? []).reduce((n, t) => n + t.blocked, 0), 0);
    const rateLimited = entries.reduce((s, e) => s + (e.toolStats ?? []).reduce((n, t) => n + t.rateLimited, 0), 0);
    return { requests, errors, avgLatency, degraded, blocked, rateLimited };
  }, [entries]);

  const toolRows = useMemo<ToolRow[]>(() => entries
    .flatMap((e) => (e.toolStats ?? []).map((t) => ({
      ...t,
      rowId: `${e.server.id}:${t.toolName}`,
      serverId: e.server.id,
      serverName: e.server.name,
    })))
    .sort((a, b) => (b.blocked + b.rateLimited + b.errors) - (a.blocked + a.rateLimited + a.errors) || b.calls - a.calls), [entries]);

  const logsHref = (row: ToolRow, outcome?: string) => {
    const params = new URLSearchParams({ tab: 'logs', tool: row.toolName });
    if (outcome) params.set('outcome', outcome);
    return `/dashboard/mcp/${row.serverId}?${params.toString()}`;
  };

  const countLink = (row: ToolRow, count: number, outcome: string, color: string) => (
    count > 0 ? (
      <Link
        href={logsHref(row, outcome)}
        onClick={(event) => event.stopPropagation()}
        aria-label={`${count} ${outcome.replace('_', ' ')} calls of ${row.toolName} on ${row.serverName}: open the request log`}
        className="ds-mono"
        style={{ fontSize: 12.5, fontVariantNumeric: 'tabular-nums', color }}
      >
        {count.toLocaleString()}
      </Link>
    ) : (
      <span className="ds-mono ds-faint" style={{ fontSize: 12.5 }}>0</span>
    )
  );

  const toolColumns: DataGridColumn<ToolRow>[] = [
    {
      key: 'server',
      label: 'Server',
      render: (r) => <span style={{ fontSize: 12.5 }}>{r.serverName}</span>,
    },
    {
      key: 'tool',
      label: 'Tool',
      render: (r) => <span className="ds-mono" style={{ fontSize: 12 }}>{r.toolName}</span>,
    },
    {
      key: 'calls',
      label: 'Calls (24h)',
      align: 'right',
      render: (r) => <span className="ds-mono" style={{ fontSize: 12.5, fontVariantNumeric: 'tabular-nums' }}>{r.calls.toLocaleString()}</span>,
    },
    {
      key: 'errorRate',
      label: 'Error %',
      align: 'right',
      render: (r) => (
        <span
          className="ds-mono"
          style={{ fontSize: 12.5, fontVariantNumeric: 'tabular-nums', color: r.errors > 0 ? 'var(--mantine-color-red-6)' : undefined }}
        >
          {r.calls > 0 ? `${((r.errors / r.calls) * 100).toFixed(1)}%` : '—'}
        </span>
      ),
    },
    {
      key: 'blocked',
      label: 'Blocked',
      align: 'right',
      render: (r) => countLink(r, r.blocked, 'blocked', 'var(--mantine-color-orange-7)'),
    },
    {
      key: 'rateLimited',
      label: 'Rate limited',
      align: 'right',
      render: (r) => countLink(r, r.rateLimited, 'rate_limited', 'var(--mantine-color-yellow-8)'),
    },
    {
      key: 'latency',
      label: 'Avg latency',
      align: 'right',
      render: (r) => (
        <span className="ds-mono" style={{ fontSize: 12.5, fontVariantNumeric: 'tabular-nums' }}>
          {r.avgLatencyMs != null ? `${Math.round(r.avgLatencyMs)} ms` : '—'}
        </span>
      ),
    },
  ];

  const serverColumns: DataGridColumn<MonitorEntry>[] = [
    {
      key: 'name',
      label: 'Server',
      render: (e) => (
        <div className="ds-col" style={{ gap: 2, whiteSpace: 'nowrap' }}>
          <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--ds-text)' }}>
            {e.server.name}
          </span>
          <span className="ds-faint ds-mono" style={{ fontSize: 11 }}>
            {e.server.key}
          </span>
        </div>
      ),
    },
    {
      key: 'runtime',
      label: 'Runtime',
      render: (e) => (
        <div className="ds-col" style={{ gap: 2, whiteSpace: 'nowrap' }}>
          <span className="ds-badge">{RUNTIME_LABELS[e.runtime.kind]}</span>
          {e.runtime.detail ? (
            <Tooltip label={e.runtime.detail} multiline maw={360}>
              <span className="ds-faint" style={{ fontSize: 11, maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {e.runtime.detail}
              </span>
            </Tooltip>
          ) : null}
        </div>
      ),
    },
    {
      key: 'state',
      label: 'State',
      render: (e) => <StatusBadge status={STATE_BADGE[e.runtime.state] ?? 'pending'} />,
    },
    {
      key: 'requests24h',
      label: 'Requests (24h)',
      align: 'right',
      render: (e) => (
        <span className="ds-mono" style={{ fontSize: 12.5, fontVariantNumeric: 'tabular-nums' }}>
          {e.aggregate.totalRequests.toLocaleString()}
        </span>
      ),
    },
    {
      key: 'errors24h',
      label: 'Errors (24h)',
      align: 'right',
      render: (e) => (
        <span
          className="ds-mono"
          style={{
            fontSize: 12.5,
            fontVariantNumeric: 'tabular-nums',
            color: e.aggregate.errorCount > 0 ? 'var(--mantine-color-red-6)' : undefined,
          }}
        >
          {e.aggregate.errorCount.toLocaleString()}
        </span>
      ),
    },
    {
      key: 'latency',
      label: 'Avg latency',
      align: 'right',
      render: (e) => (
        <span className="ds-mono" style={{ fontSize: 12.5, fontVariantNumeric: 'tabular-nums' }}>
          {e.aggregate.avgLatencyMs != null ? `${Math.round(e.aggregate.avgLatencyMs)} ms` : '—'}
        </span>
      ),
    },
    {
      key: 'guardrail',
      label: tSecurity('guardrail.column'),
      render: (e) => <McpGuardrailBadge status={e.guardrail} />,
    },
    {
      key: 'access',
      label: 'Access',
      render: (e) => (
        <span className="ds-badge">
          {e.server.exposure?.accessMode === 'public' ? 'Public' : 'Token'}
        </span>
      ),
    },
  ];

  const logColumns: DataGridColumn<RequestLogRow>[] = [
    {
      key: 'time',
      label: 'Time',
      render: (l) => (
        <span className="ds-mono ds-muted" style={{ fontSize: 11.5, whiteSpace: 'nowrap' }}>
          {formatTime(l.createdAt)}
        </span>
      ),
    },
    {
      key: 'server',
      label: 'Server',
      render: (l) => <span className="ds-mono" style={{ fontSize: 12 }}>{l.serverKey}</span>,
    },
    {
      key: 'tool',
      label: 'Tool',
      render: (l) => <span className="ds-mono" style={{ fontSize: 12 }}>{l.toolName}</span>,
    },
    {
      key: 'caller',
      label: 'Caller',
      render: (l) => (
        <span className="ds-badge">
          {l.callerType ?? 'api'}{l.transport ? ` · ${l.transport}` : ''}
        </span>
      ),
    },
    {
      key: 'status',
      label: 'Status',
      render: (l) => (
        <StatusBadge status={l.status === 'success' ? 'active' : 'error'} />
      ),
    },
    {
      key: 'latency',
      label: 'Latency',
      align: 'right',
      render: (l) => (
        <span className="ds-mono" style={{ fontSize: 12 }}>
          {l.latencyMs != null ? `${l.latencyMs} ms` : '—'}
        </span>
      ),
    },
  ];

  const auditColumns: DataGridColumn<AuditRow>[] = [
    {
      key: 'time',
      label: 'Time',
      render: (a) => (
        <span className="ds-mono ds-muted" style={{ fontSize: 11.5, whiteSpace: 'nowrap' }}>
          {formatTime(a.createdAt)}
        </span>
      ),
    },
    {
      key: 'server',
      label: 'Server',
      render: (a) => <span className="ds-mono" style={{ fontSize: 12 }}>{a.serverKey}</span>,
    },
    {
      key: 'action',
      label: 'Action',
      render: (a) => <span className="ds-badge">{a.action.replace(/_/g, ' ')}</span>,
    },
    {
      key: 'actor',
      label: 'By',
      render: (a) => (
        <>
          <span className="ds-mono ds-muted" style={{ fontSize: 11.5 }}>
            {a.performedBy}{a.ipAddress ? ` · ${a.ipAddress}` : ''}
          </span>
          <McpAuditPeerLine metadata={a.metadata} />
        </>
      ),
    },
    {
      key: 'request',
      label: tSecurity('audit.requestColumn'),
      render: (a) => <McpAuditRequestCell metadata={a.metadata} />,
    },
    {
      key: 'changes',
      label: 'Changes',
      render: (a) => {
        const keys = Object.keys(a.changes ?? {});
        return (
          <span className="ds-faint" style={{ fontSize: 11.5 }}>
            {keys.length ? keys.join(', ') : '—'}
          </span>
        );
      },
    },
  ];

  return (
    <PageContainer>
      <PageHeader
        eyebrow="Build · MCP · Monitor"
        title="MCP Monitor"
        subtitle="Runtime health, traffic and audit trail for every MCP server in this project."
        actions={
          <Button
            variant="default"
            size="sm"
            leftSection={<IconRefresh size={14} stroke={1.7} />}
            onClick={() => void load()}
          >
            Refresh
          </Button>
        }
      />

      <div className="ds-stat-grid" style={{ marginBottom: 16 }}>
        <StatTile label="Servers" value={entries.length} icon={<IconServer size={14} />} />
        <StatTile label="Requests (24h)" value={totals.requests.toLocaleString()} icon={<IconActivity size={14} />} />
        <StatTile
          label="Errors (24h)"
          value={totals.errors.toLocaleString()}
          icon={<IconAlertTriangle size={14} />}
        />
        <StatTile
          label="Avg latency"
          value={totals.avgLatency != null ? `${totals.avgLatency} ms` : '—'}
          icon={<IconClock size={14} />}
        />
        <StatTile label="Blocked (24h)" value={totals.blocked.toLocaleString()} icon={<IconShieldOff size={14} />} />
        <StatTile label="Rate limited (24h)" value={totals.rateLimited.toLocaleString()} icon={<IconGauge size={14} />} />
        <StatTile label="Degraded" value={totals.degraded} />
      </div>

      <div style={{ marginBottom: 20 }}>
        <DataGrid<MonitorEntry>
          records={entries}
          loading={loading}
          rowKey={(e) => e.server.id}
          onRowClick={(e) => router.push(`/dashboard/mcp/${e.server.id}`)}
          columns={serverColumns}
          empty={{
            icon: <IconServer size={26} stroke={1.7} />,
            title: 'No MCP servers',
            description: 'Create an MCP server to see runtime health and traffic here.',
          }}
          footerLeft={`${entries.length} servers`}
        />
      </div>

      <div style={{ marginBottom: 20 }}>
        <span style={{ display: 'block', fontSize: 13, fontWeight: 600, color: 'var(--ds-text)', marginBottom: 8 }}>
          Tools (last 24 hours)
        </span>
        <DataGrid<ToolRow>
          records={toolRows}
          loading={loading}
          rowKey={(r) => r.rowId}
          onRowClick={(r) => router.push(logsHref(r))}
          columns={toolColumns}
          empty={{
            icon: <IconActivity size={26} stroke={1.7} />,
            title: 'No tool calls in the last 24 hours',
            description: 'Per-tool traffic, errors and refusals appear here once tools are called.',
          }}
          footerLeft={`${toolRows.length} tools`}
        />
      </div>

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
        <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--ds-text)' }}>
          Recent activity
        </span>
        <SegmentedControl
          size="xs"
          value={activityView}
          onChange={(val) => setActivityView(val as 'requests' | 'audit')}
          data={[
            { value: 'requests', label: 'Tool calls' },
            { value: 'audit', label: 'Audit trail' },
          ]}
        />
      </div>

      {activityView === 'requests' ? (
        <DataGrid<RequestLogRow>
          records={recentLogs}
          loading={loading}
          rowKey={(l) => l._id ?? `${l.serverKey}-${l.toolName}-${l.createdAt ?? ''}`}
          columns={logColumns}
          empty={{
            icon: <IconActivity size={26} stroke={1.7} />,
            title: 'No recent tool calls',
            description: 'Tool calls across all servers in this project appear here.',
          }}
          footerLeft={`${recentLogs.length} recent calls`}
        />
      ) : (
        <DataGrid<AuditRow>
          records={recentAudit}
          loading={loading}
          rowKey={(a) => a._id ?? `${a.serverKey}-${a.action}-${a.createdAt ?? ''}`}
          columns={auditColumns}
          empty={{
            icon: <IconActivity size={26} stroke={1.7} />,
            title: 'No audit entries',
            description: 'Configuration changes (create, update, delete, exposure, secrets) are recorded here.',
          }}
          footerLeft={`${recentAudit.length} audit entries`}
        />
      )}
    </PageContainer>
  );
}
