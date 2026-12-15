'use client';

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import {
  ActionIcon,
  Alert,
  Badge,
  Button,
  Code,
  CopyButton,
  Divider,
  Drawer,
  Group,
  Pagination,
  Paper,
  Select,
  Stack,
  Text,
  TextInput,
  Tooltip,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconCheck, IconCopy, IconList } from '@tabler/icons-react';
import DataGrid, { type DataGridColumn } from '@/components/common/ui/DataGrid';
import { useTranslations } from '@/lib/i18n';
import {
  classifyMcpLogOutcome,
  MCP_LOG_OUTCOMES,
  MCP_LOG_OUTCOME_LABELS,
  type McpLogOutcome,
} from '@/lib/services/mcp/logOutcome';

interface LogRow {
  _id?: string;
  id?: string;
  serverKey: string;
  toolName: string;
  status: string;
  latencyMs?: number;
  errorMessage?: string;
  requestPayload?: Record<string, unknown>;
  responsePayload?: Record<string, unknown>;
  callerTokenId?: string;
  callerUserId?: string;
  callerType?: string;
  transport?: string;
  createdAt?: string;
  /** Set by the server when the row's content is withheld from this viewer. */
  restricted?: boolean;
  /** Set (with `restricted`) when the call ran with another person's own connection: only that person and MCP admins see its content. */
  personal?: boolean;
}

interface LogCallers {
  users: Record<string, { name?: string; email?: string }>;
  tokens: Record<string, { label: string }>;
}

const OUTCOME_COLORS: Record<McpLogOutcome, string> = {
  success: 'teal',
  error: 'red',
  blocked: 'orange',
  rate_limited: 'yellow',
  auth_required: 'grape',
  not_allowed: 'gray',
};

/** The `mcpHeaderAuth` translator (the labels of calls that came in through a header credential). */
type HeaderAuthText = (key: string, values?: Record<string, string | number>) => string;

const CALLER_TYPE_OPTIONS = [
  { value: 'agent', label: 'Agent' },
  { value: 'dashboard', label: 'Playground' },
  { value: 'api', label: 'API token / MCP client' },
  { value: 'public', label: 'Public' },
];

const OUTCOME_OPTIONS = MCP_LOG_OUTCOMES.map((value) => ({ value, label: MCP_LOG_OUTCOME_LABELS[value] }));

/** A personal-data token as the PII round trip writes it, e.g. `[EMAIL_kqzvtmwb]`. */
const PII_TOKEN = /\[[A-Z][A-Z0-9_]*_[a-z]{8,16}\]/;

const PAGE_SIZE = 20;

interface Filters {
  tool: string;
  outcome: string;
  callerType: string;
  keyword: string;
  from: string;
  to: string;
}

const FILTER_PARAMS: Array<[keyof Filters, string]> = [
  ['tool', 'tool'],
  ['outcome', 'outcome'],
  ['callerType', 'callerType'],
  ['keyword', 'q'],
  ['from', 'from'],
  ['to', 'to'],
];

function rowId(log: LogRow): string {
  return log._id ?? log.id ?? `${log.toolName}-${log.createdAt ?? ''}`;
}

function channelOf(log: LogRow, tHeader: HeaderAuthText): string {
  const viaMcp = log.transport === 'jsonrpc' || log.transport === 'sse';
  switch (log.callerType) {
    case 'agent': return 'Agent';
    case 'dashboard': return 'Playground';
    case 'public': return 'Public';
    case 'connector': return tHeader('logs.channelConnector');
    case 'api': return viaMcp ? 'MCP client' : 'API token';
    default: return log.transport ?? '—';
  }
}

function agentIdOf(log: LogRow): string | undefined {
  const agent = log.requestPayload?._agent as { agentId?: string } | undefined;
  return agent?.agentId;
}

function callerOf(log: LogRow, callers: LogCallers, tHeader: HeaderAuthText): string {
  const user = log.callerUserId ? callers.users[log.callerUserId] : undefined;
  const person = user?.name || user?.email;
  if (person) return person;
  const token = log.callerTokenId ? callers.tokens[log.callerTokenId] : undefined;
  if (token) return token.label;
  if (log.callerType === 'public') return 'Public';
  if (log.callerType === 'connector') return tHeader('logs.callerConnector');
  if (log.callerType === 'agent') {
    const agentId = agentIdOf(log);
    if (agentId) return `Agent ${agentId}`;
  }
  return log.callerUserId ?? log.callerTokenId ?? 'Unknown';
}

/** The call's arguments without the gateway's own bookkeeping keys. */
function argumentsOf(payload: Record<string, unknown> | undefined): unknown {
  if (!payload) return undefined;
  if ('arguments' in payload) return payload.arguments;
  const visible = Object.fromEntries(Object.entries(payload).filter(([key]) => !key.startsWith('_')));
  return Object.keys(visible).length ? visible : undefined;
}

/** How the call authenticated when it came in through a header (`_credential`, names and numbers only): a sentence, or null. */
function credentialOf(payload: Record<string, unknown> | undefined, tHeader: HeaderAuthText): string | null {
  const credential = payload?._credential as { channel?: unknown; kind?: unknown; header?: unknown; generation?: unknown } | undefined;
  if (!credential || credential.channel !== 'header' || typeof credential.header !== 'string') return null;
  if (credential.kind === 'server_secret') {
    return typeof credential.generation === 'number'
      ? tHeader('logs.credentialSecretGeneration', { name: credential.header, generation: credential.generation })
      : tHeader('logs.credentialSecret', { name: credential.header });
  }
  return tHeader('logs.credentialToken', { name: credential.header });
}

function clientMetaOf(payload: Record<string, unknown> | undefined): unknown {
  const client = payload?._client as { meta?: unknown } | undefined;
  return client?.meta;
}

function formatJson(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

function OutcomeBadge({ log }: { log: LogRow }) {
  const outcome = classifyMcpLogOutcome(log);
  const auth = log.requestPayload?._runtimeAuth as { headerKeys?: string[]; source?: string } | undefined;
  return (
    <Group gap={4} wrap="nowrap">
      <Badge size="sm" variant="light" color={OUTCOME_COLORS[outcome]}>
        {MCP_LOG_OUTCOME_LABELS[outcome]}
      </Badge>
      {auth?.headerKeys?.length ? (
        <Tooltip label={`Runtime headers: ${auth.headerKeys.join(', ')}${auth.source ? ` (${auth.source})` : ''}`}>
          <Badge size="xs" variant="outline" color="orange">
            runtime auth
          </Badge>
        </Tooltip>
      ) : null}
    </Group>
  );
}

function JsonBlock({ title, value, emptyText }: { title: string; value: unknown; emptyText: string }) {
  const text = value === undefined ? '' : formatJson(value);
  return (
    <div>
      <Group justify="space-between" mb={4}>
        <Text size="xs" fw={600} c="dimmed">{title}</Text>
        {text ? (
          <CopyButton value={text} timeout={1500}>
            {({ copied, copy }) => (
              <Tooltip label={copied ? 'Copied' : `Copy ${title.toLowerCase()}`}>
                <ActionIcon variant="subtle" size="sm" color={copied ? 'teal' : 'gray'} onClick={copy} aria-label={`Copy ${title.toLowerCase()}`}>
                  {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
                </ActionIcon>
              </Tooltip>
            )}
          </CopyButton>
        ) : null}
      </Group>
      <Code block style={{ maxHeight: 320, overflow: 'auto', fontSize: 12 }}>
        {text || emptyText}
      </Code>
    </div>
  );
}

function SummaryRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Group gap="sm" align="flex-start" wrap="nowrap">
      <Text size="xs" c="dimmed" w={84} style={{ flexShrink: 0 }}>{label}</Text>
      <div style={{ minWidth: 0 }}>{children}</div>
    </Group>
  );
}

export interface McpRequestLogsPanelProps {
  serverId: string;
  /** Names of the server's tools, for the tool filter. */
  toolNames: string[];
  /** In an agent's drawer the page URL is not the panel's to change. */
  embedded?: boolean;
}

/** The Request Logs tab of an MCP server: filters (kept in the URL), the list and a detail drawer. */
export default function McpRequestLogsPanel({ serverId, toolNames, embedded }: McpRequestLogsPanelProps) {
  const tHeader = useTranslations('mcpHeaderAuth');
  const tSecurity = useTranslations('mcpSecurity');
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams()!;

  const [filters, setFilters] = useState<Filters>(() => ({
    tool: embedded ? '' : searchParams.get('tool') ?? '',
    outcome: embedded ? '' : searchParams.get('outcome') ?? '',
    callerType: embedded ? '' : searchParams.get('callerType') ?? '',
    keyword: embedded ? '' : searchParams.get('q') ?? '',
    from: embedded ? '' : searchParams.get('from') ?? '',
    to: embedded ? '' : searchParams.get('to') ?? '',
  }));
  const [keywordInput, setKeywordInput] = useState(filters.keyword);
  const [page, setPage] = useState(1);
  const [logs, setLogs] = useState<LogRow[]>([]);
  const [callers, setCallers] = useState<LogCallers>({ users: {}, tokens: {} });
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<LogRow | null>(null);

  const applyFilters = (patch: Partial<Filters>) => {
    const next = { ...filters, ...patch };
    setFilters(next);
    setPage(1);
    if (embedded) return;
    const params = new URLSearchParams(searchParams.toString());
    params.set('tab', 'logs');
    for (const [field, param] of FILTER_PARAMS) {
      if (next[field]) params.set(param, next[field]);
      else params.delete(param);
    }
    router.replace(`${pathname}?${params.toString()}`, { scroll: false });
  };

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      setLoading(true);
      try {
        const query = new URLSearchParams({ page: String(page), limit: String(PAGE_SIZE) });
        if (filters.tool) query.set('toolName', filters.tool);
        if (filters.outcome) query.set('outcome', filters.outcome);
        if (filters.callerType) query.set('callerType', filters.callerType);
        if (filters.keyword.trim()) query.set('keyword', filters.keyword.trim());
        if (filters.from) query.set('from', filters.from);
        if (filters.to) query.set('to', filters.to);
        const res = await fetch(`/api/mcp/${serverId}/logs?${query.toString()}`, { cache: 'no-store' });
        if (!res.ok) throw new Error('Failed to load request logs');
        const data = await res.json();
        if (cancelled) return;
        setLogs(data.logs ?? []);
        setCallers(data.callers ?? { users: {}, tokens: {} });
        setTotal(data.total ?? 0);
        setTotalPages(data.totalPages ?? 1);
      } catch (err) {
        if (!cancelled) {
          notifications.show({
            title: 'Error',
            message: err instanceof Error ? err.message : 'Failed to load request logs',
            color: 'red',
          });
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void load();
    return () => { cancelled = true; };
  }, [serverId, page, filters]);

  const toolOptions = useMemo(() => {
    const names = new Set(toolNames);
    if (filters.tool) names.add(filters.tool);
    return [...names].sort().map((name) => ({ value: name, label: name }));
  }, [toolNames, filters.tool]);

  const callerTypeOptions = useMemo(
    () => [...CALLER_TYPE_OPTIONS, { value: 'connector', label: tHeader('logs.callerConnector') }],
    [tHeader],
  );

  const activeFilters = useMemo(() => {
    const out: string[] = [];
    if (filters.tool) out.push(`tool "${filters.tool}"`);
    if (filters.outcome && filters.outcome in MCP_LOG_OUTCOME_LABELS) {
      out.push(`outcome "${MCP_LOG_OUTCOME_LABELS[filters.outcome as McpLogOutcome]}"`);
    }
    if (filters.callerType) {
      out.push(`caller type "${callerTypeOptions.find((o) => o.value === filters.callerType)?.label ?? filters.callerType}"`);
    }
    if (filters.keyword) out.push(`keyword "${filters.keyword}"`);
    if (filters.from) out.push(`from ${filters.from}`);
    if (filters.to) out.push(`to ${filters.to}`);
    return out;
  }, [filters, callerTypeOptions]);

  const columns: DataGridColumn<LogRow>[] = [
    {
      key: 'time',
      label: 'Time',
      render: (log) => (
        <Text size="xs" c="dimmed" style={{ whiteSpace: 'nowrap' }}>
          {log.createdAt ? new Date(log.createdAt).toLocaleString() : '—'}
        </Text>
      ),
    },
    { key: 'tool', label: 'Tool', render: (log) => <Code>{log.toolName}</Code> },
    { key: 'outcome', label: 'Outcome', render: (log) => <OutcomeBadge log={log} /> },
    {
      key: 'caller',
      label: 'Caller',
      render: (log) => (
        <div style={{ minWidth: 0 }}>
          <Text size="sm" lineClamp={1}>{callerOf(log, callers, tHeader)}</Text>
          {log.callerType ? <Text size="xs" c="dimmed">{log.callerType}</Text> : null}
        </div>
      ),
    },
    { key: 'channel', label: 'Channel', render: (log) => <Text size="sm">{channelOf(log, tHeader)}</Text> },
    {
      key: 'latency',
      label: 'Latency',
      render: (log) => <Text size="sm">{log.latencyMs !== undefined ? `${log.latencyMs}ms` : '—'}</Text>,
    },
    {
      key: 'error',
      label: 'Error',
      render: (log) => <Text size="xs" c="dimmed" lineClamp={1}>{log.errorMessage || '—'}</Text>,
    },
  ];

  const selectedOutcome = selected ? classifyMcpLogOutcome(selected) : null;
  const hasPiiTokens = selected
    ? PII_TOKEN.test(JSON.stringify(selected.requestPayload ?? {}) + JSON.stringify(selected.responsePayload ?? {}))
      || JSON.stringify(selected.responsePayload ?? {}).includes('PII protection is on')
    : false;
  const selectedMeta = selected ? clientMetaOf(selected.requestPayload) : undefined;
  const selectedCredential = selected ? credentialOf(selected.requestPayload, tHeader) : null;

  return (
    <Stack gap="md">
      <Paper withBorder radius="md" p="md">
        <Group align="flex-end" gap="sm" wrap="wrap">
          <Select
            label="Tool"
            placeholder="All tools"
            data={toolOptions}
            value={filters.tool || null}
            onChange={(value) => applyFilters({ tool: value ?? '' })}
            clearable
            searchable
            style={{ minWidth: 180 }}
          />
          <Select
            label="Outcome"
            placeholder="All outcomes"
            data={OUTCOME_OPTIONS}
            value={filters.outcome || null}
            onChange={(value) => applyFilters({ outcome: value ?? '' })}
            clearable
            style={{ minWidth: 160 }}
          />
          <Select
            label="Caller type"
            placeholder="All callers"
            data={callerTypeOptions}
            value={filters.callerType || null}
            onChange={(value) => applyFilters({ callerType: value ?? '' })}
            clearable
            style={{ minWidth: 170 }}
          />
          <TextInput
            label="Keyword"
            placeholder="Tool name or error message"
            value={keywordInput}
            onChange={(event) => setKeywordInput(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') applyFilters({ keyword: keywordInput.trim() });
            }}
            style={{ flex: 1, minWidth: 200 }}
          />
          <TextInput
            label="From"
            type="date"
            value={filters.from}
            onChange={(event) => applyFilters({ from: event.currentTarget.value })}
          />
          <TextInput
            label="To"
            type="date"
            value={filters.to}
            onChange={(event) => applyFilters({ to: event.currentTarget.value })}
          />
          <Button variant="light" onClick={() => applyFilters({ keyword: keywordInput.trim() })}>
            Search
          </Button>
          <Button
            variant="default"
            onClick={() => {
              setKeywordInput('');
              applyFilters({ tool: '', outcome: '', callerType: '', keyword: '', from: '', to: '' });
            }}
          >
            Reset
          </Button>
        </Group>
      </Paper>

      <DataGrid<LogRow>
        records={logs}
        rowKey={rowId}
        columns={columns}
        loading={loading}
        onRowClick={(log) => setSelected(log)}
        empty={{
          icon: <IconList size={20} />,
          title: activeFilters.length ? 'No request logs match' : 'No request logs yet',
          description: activeFilters.length
            ? `Nothing found for ${activeFilters.join(', ')}. Reset the filters or widen the date range.`
            : 'Logs will appear here once tools are executed via the API endpoint',
        }}
      />

      <Group justify="space-between" align="center">
        <Text size="sm" c="dimmed">
          {total > 0
            ? `${(page - 1) * PAGE_SIZE + 1}-${Math.min(page * PAGE_SIZE, total)} / ${total}`
            : '0 records'}
        </Text>
        <Pagination total={totalPages} value={page} onChange={setPage} size="sm" disabled={totalPages <= 1} />
      </Group>

      <Drawer
        opened={!!selected}
        onClose={() => setSelected(null)}
        position="right"
        size="xl"
        title="Request details"
      >
        {selected && selectedOutcome && (
          <Stack gap="md">
            <Stack gap={6}>
              <SummaryRow label="Tool"><Code>{selected.toolName}</Code></SummaryRow>
              <SummaryRow label="Outcome"><OutcomeBadge log={selected} /></SummaryRow>
              <SummaryRow label="Caller">
                <Text size="sm">{callerOf(selected, callers, tHeader)}</Text>
                {selected.callerType ? <Text size="xs" c="dimmed">{selected.callerType}</Text> : null}
              </SummaryRow>
              <SummaryRow label="Channel"><Text size="sm">{channelOf(selected, tHeader)}</Text></SummaryRow>
              {selectedCredential ? (
                <SummaryRow label={tHeader('logs.credential')}><Text size="sm">{selectedCredential}</Text></SummaryRow>
              ) : null}
              <SummaryRow label="Latency">
                <Text size="sm">{selected.latencyMs !== undefined ? `${selected.latencyMs} ms` : '—'}</Text>
              </SummaryRow>
              <SummaryRow label="Time">
                <Text size="sm">{selected.createdAt ? new Date(selected.createdAt).toLocaleString() : '—'}</Text>
              </SummaryRow>
              <SummaryRow label="Log id"><Code>{rowId(selected)}</Code></SummaryRow>
            </Stack>

            {selected.errorMessage ? (
              <Alert color={OUTCOME_COLORS[selectedOutcome]} variant="light" title={MCP_LOG_OUTCOME_LABELS[selectedOutcome]}>
                <Text size="sm" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{selected.errorMessage}</Text>
              </Alert>
            ) : null}

            {selected.restricted ? (
              <Alert color="gray" variant="light" data-testid="log-withheld-notice">
                {selected.personal ? tSecurity('logs.personalWithheld') : 'The content of this call is withheld from you.'}
              </Alert>
            ) : null}

            {hasPiiTokens ? (
              <Text size="xs" c="dimmed">Personal data is shown as tokens.</Text>
            ) : null}

            <Divider />
            <JsonBlock title="Arguments" value={argumentsOf(selected.requestPayload)} emptyText="No arguments logged" />
            <JsonBlock title="Result" value={selected.responsePayload} emptyText="No result logged" />
            {selectedMeta !== undefined ? (
              <JsonBlock title="Client metadata" value={selectedMeta} emptyText="" />
            ) : null}
          </Stack>
        )}
      </Drawer>
    </Stack>
  );
}
