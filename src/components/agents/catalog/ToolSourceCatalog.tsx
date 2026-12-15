'use client';

/**
 * Configure → Tools → "Add from hub / library": the project's tool sources as cards — MCP servers, connectors, OpenAPI
 * tools, flows — to add to the agent, several at once. Sources are usually added whole, so a ticked source comes with
 * all its tools (`*`: the tools it gains later too); the tray on the right narrows one to its read-only tools or to the
 * tools picked in its drawer. Search finds a source by its tools' names too. One "Add" saves them all.
 *
 * A source the agent already has is marked on its card; its drawer changes its tools at once. The agent's own MCP
 * servers are not listed (they have their own rows), nor are switched-off sources it does not use.
 */

import { useEffect, useMemo, useState } from 'react';
import {
  ActionIcon,
  Alert,
  Badge,
  Box,
  Button,
  Center,
  Checkbox,
  Chip,
  Group,
  Loader,
  Paper,
  SegmentedControl,
  Stack,
  Switch,
  Text,
  TextInput,
  Tooltip,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import {
  IconAlertTriangle,
  IconBooks,
  IconInfinity,
  IconPlug,
  IconRoute,
  IconSearch,
  IconServer,
  IconTool,
  IconUser,
  IconUsers,
  IconX,
} from '@tabler/icons-react';
import FormShell, { SummaryGroup } from '@/components/common/ui/FormShell';
import { useFlowToolSource } from '@/components/enterprise/EnterpriseFlowAgentUi';
import { useTranslations } from '@/lib/i18n';
import type { ToolKind } from '@/lib/services/tools/actionAnnotations';
import { isCapabilityBinding } from '@/lib/services/agents/agentCapabilities';
import { sourceIdOf, type ToolBinding, type ToolSourceGroup } from '../toolSources';
import {
  bindingFor,
  bindsAllTools,
  followsSource,
  kindCounts,
  readToolNames,
  selectedToolNames,
  selectionForAddMode,
  selectionOf,
  usedToolNames,
  withBinding,
  withoutSource,
  type AddMode,
  type SourceSelection,
} from '../toolBindingModel';
import SourceToolsDrawer from './SourceToolsDrawer';

/** Above this many tools the tray suggests narrowing the large sources. */
export const MANY_TOOLS = 40;

type SourceType = 'mcp' | 'connector' | 'openapi' | 'flow' | 'other';
const TYPE_ORDER: SourceType[] = ['mcp', 'connector', 'openapi', 'flow', 'other'];

export function sourceTypeOf(group: Pick<ToolSourceGroup, 'source' | 'managed' | 'typeLabel'>): SourceType {
  if (group.source === 'mcp') return 'mcp';
  if (group.source === 'flow') return 'flow';
  if (group.source === 'system') return 'other';
  if (group.managed || group.typeLabel === 'Connector') return 'connector';
  if (group.typeLabel === 'OpenAPI') return 'openapi';
  return 'mcp';
}

function SourceIcon({ type, size = 16 }: { type: SourceType; size?: number }) {
  if (type === 'mcp') return <IconServer size={size} />;
  if (type === 'connector') return <IconPlug size={size} />;
  if (type === 'flow') return <IconRoute size={size} />;
  return <IconTool size={size} />;
}

const KIND_COLOR: Record<ToolKind, string> = { reads: 'teal', writes: 'orange', destructive: 'red', nohints: 'gray' };

/** "3 read · 2 write · 1 destructive": the kinds a source's tools have. */
function KindSummary({ tools }: { tools: ToolSourceGroup['tools'] }) {
  const t = useTranslations('agentToolCatalog.kinds');
  const counts = kindCounts(tools);
  const kinds = (['reads', 'writes', 'destructive', 'nohints'] as const).filter((kind) => counts[kind] > 0);
  if (kinds.length === 0) return null;
  return (
    <Group gap={4} wrap="wrap">
      {kinds.map((kind) => (
        <Badge key={kind} size="xs" variant="dot" color={KIND_COLOR[kind]} style={{ textTransform: 'none' }}>
          {t(kind, { count: counts[kind] })}
        </Badge>
      ))}
    </Group>
  );
}

interface PendingSource {
  mode: AddMode;
  /** The tools picked (mode `pick`). */
  picked: string[];
}

/**
 * The source whose tools drawer is open. `pick`: opened by "Pick…", so it starts on a list of tools to untick from;
 * otherwise ("View tools") it shows the choice as it is, and "All tools" stays all tools.
 */
interface DrawerTarget {
  id: string;
  context: 'agent' | 'pending';
  pick?: boolean;
}

const sameSelection = (a: SourceSelection, b: SourceSelection) => {
  if (a.mode === 'all' || b.mode === 'all') return a.mode === b.mode;
  const names = new Set(a.names);
  return a.names.length === b.names.length && b.names.every((name) => names.has(name));
};

export interface ToolSourceCatalogProps {
  opened: boolean;
  onClose: () => void;
  /** The agent's bindings as they are. */
  bindings: ToolBinding[];
  /** Every source (`useToolSources`). */
  sources: ToolSourceGroup[];
  loaded: boolean;
  /** What a flow binding is rebuilt from (`useToolSources`). */
  flowsByKey: Record<string, unknown>;
  /** Saves the agent's new bindings: the added sources, or one added source's new tools. */
  onSave: (bindings: ToolBinding[]) => void | Promise<void>;
  /** Called when the catalog opens: the sources are loaded again (one may have been created meanwhile). */
  onOpen?: () => void;
}

export default function ToolSourceCatalog({
  opened,
  onClose,
  bindings,
  sources,
  loaded,
  flowsByKey,
  onSave,
  onOpen,
}: ToolSourceCatalogProps) {
  const t = useTranslations('agentToolCatalog');
  const flowTools = useFlowToolSource();

  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState<'all' | SourceType>('all');
  const [hideAdded, setHideAdded] = useState(false);
  // In the order they were ticked: the tray lists them so.
  const [pending, setPending] = useState<Map<string, PendingSource>>(new Map());
  // The source whose tools drawer is open; kept while it closes, so its content does not switch during the animation.
  const [drawer, setDrawerState] = useState<DrawerTarget | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  const setDrawer = (next: DrawerTarget | null) => {
    if (next) setDrawerState(next);
    setDrawerOpen(next !== null);
  };

  useEffect(() => {
    if (!opened) return;
    setSearch('');
    setTypeFilter('all');
    setPending(new Map());
    setDrawer(null);
    onOpen?.();
    // Once per opening.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opened]);

  const bindingById = useMemo(() => new Map(bindings.map((binding) => [sourceIdOf(binding), binding])), [bindings]);
  const groupById = useMemo(() => new Map(sources.map((group) => [sourceIdOf(group), group])), [sources]);

  // The agent's own servers have rows of their own; a switched-off source is offered only while the agent uses it.
  const offered = useMemo(
    () => sources.filter((group) => !group.ownedByAgent && (!group.inactive || bindingById.has(sourceIdOf(group)))),
    [sources, bindingById],
  );

  const query = search.trim().toLowerCase();
  /** The tools whose name or description matches the search, for a source matched by them only. */
  const matchOf = (group: ToolSourceGroup): { visible: boolean; tools: string[] } => {
    if (!query) return { visible: true, tools: [] };
    const own = [group.name, group.description ?? '', group.sourceKey].some((text) => text.toLowerCase().includes(query));
    const tools = group.tools
      .filter((tool) => tool.name.toLowerCase().includes(query) || tool.description.toLowerCase().includes(query))
      .map((tool) => tool.name);
    return { visible: own || tools.length > 0, tools: own ? [] : tools };
  };

  const typeCounts = useMemo(() => {
    const counts = new Map<SourceType, number>();
    for (const group of offered) counts.set(sourceTypeOf(group), (counts.get(sourceTypeOf(group)) ?? 0) + 1);
    return counts;
  }, [offered]);

  const visible = offered
    .filter((group) => typeFilter === 'all' || sourceTypeOf(group) === typeFilter)
    .filter((group) => !(hideAdded && bindingById.has(sourceIdOf(group))))
    .map((group) => ({ group, match: matchOf(group) }))
    .filter(({ match }) => match.visible);

  // ── Pending ──────────────────────────────────────────────────────

  /** A source that names its tools (flow, channel tools) and has none cannot be added. */
  const addable = (group: ToolSourceGroup) => !group.inactive && (followsSource(group) || group.tools.length > 0);

  const togglePending = (group: ToolSourceGroup) => {
    const id = sourceIdOf(group);
    setPending((prev) => {
      const next = new Map(prev);
      if (next.has(id)) next.delete(id);
      else next.set(id, { mode: 'all', picked: [] });
      return next;
    });
  };

  const setPendingSource = (id: string, value: PendingSource | null) => {
    setPending((prev) => {
      const next = new Map(prev);
      if (value) next.set(id, value);
      else next.delete(id);
      return next;
    });
  };

  const pendingRows = [...pending.entries()]
    .map(([id, value]) => ({ id, value, group: groupById.get(id) }))
    .filter((row): row is { id: string; value: PendingSource; group: ToolSourceGroup } => Boolean(row.group));

  const pendingSelection = (group: ToolSourceGroup, value: PendingSource): SourceSelection =>
    selectionForAddMode(group, value.mode, value.picked);

  const pendingTools = pendingRows.flatMap(({ group, value }) => {
    const names = new Set(selectedToolNames(group, pendingSelection(group, value)));
    return group.tools.filter((tool) => names.has(tool.name));
  });
  const currentToolCount = bindings
    .filter((binding) => !isCapabilityBinding(binding) && !pending.has(sourceIdOf(binding)))
    .reduce((sum, binding) => sum + usedToolNames(binding, groupById.get(sourceIdOf(binding))).length, 0);
  const totalAfter = currentToolCount + pendingTools.length;
  const destructiveCount = pendingTools.filter((tool) => tool.kind === 'destructive').length;
  const personal = pendingRows.filter(({ group }) => group.accountMode === 'user').map(({ group }) => group.name);

  // ── Save ─────────────────────────────────────────────────────────

  /** A flow binding keeps what the Flows tab set (description, wait time, version); a new one is built the same way. */
  const finish = (binding: ToolBinding, base: ToolBinding[]) =>
    binding.source === 'flow' && flowTools ? flowTools.rebuildBinding(binding, base, flowsByKey) : binding;

  const save = async (next: ToolBinding[]) => {
    setSaving(true);
    try {
      await onSave(next);
    } finally {
      setSaving(false);
    }
  };

  const addAll = async () => {
    let next = bindings;
    let added = 0;
    for (const { group, value } of pendingRows) {
      const binding = bindingFor(group, pendingSelection(group, value), bindingById.get(sourceIdOf(group)));
      if (!binding) continue;
      next = withBinding(next, finish(binding, next));
      added += 1;
    }
    if (added === 0) return;
    await save(next);
    notifications.show({ title: t('footer.added'), message: t('footer.addedMessage', { count: added }), color: 'teal' });
    onClose();
  };

  // ── Drawer ───────────────────────────────────────────────────────

  const drawerGroup = drawer ? groupById.get(drawer.id) ?? null : null;
  const drawerValue: SourceSelection | null = (() => {
    if (!drawer || !drawerGroup) return null;
    if (drawer.context === 'agent') return selectionOf(bindingById.get(drawer.id), drawerGroup);
    const value = pending.get(drawer.id);
    const selection: SourceSelection = value ? pendingSelection(drawerGroup, value) : { mode: 'all' };
    // "View tools" shows the choice as it is: "All tools" stays all tools, the ones the source gains later included.
    if (selection.mode === 'all' && !drawer.pick) return selection;
    // "Pick…" opens on the tools the current choice gives, to untick from.
    return { mode: 'pick', names: selectedToolNames(drawerGroup, selection) };
  })();

  const onDrawerSave = async (selection: SourceSelection) => {
    if (!drawer || !drawerGroup) return;
    if (drawer.context === 'pending') {
      // Viewed and applied as it opened: the source keeps its choice ("Read-only" stays "Read-only"). After "Pick…"
      // the tools ticked are the choice, even when they are all of them.
      if (!drawer.pick && pending.has(drawer.id) && drawerValue && sameSelection(selection, drawerValue)) {
        setDrawer(null);
        return;
      }
      setPendingSource(drawer.id, selection.mode === 'all'
        ? { mode: 'all', picked: [] }
        : { mode: 'pick', picked: selection.names });
      setDrawer(null);
      return;
    }
    const binding = bindingFor(drawerGroup, selection, bindingById.get(drawer.id));
    if (!binding) return;
    setDrawer(null);
    await save(withBinding(bindings, finish(binding, bindings)));
  };

  const onDrawerRemove = async () => {
    if (!drawer || drawer.context !== 'agent' || !drawerGroup) return;
    setDrawer(null);
    await save(withoutSource(bindings, drawerGroup));
  };

  // ── Render ───────────────────────────────────────────────────────

  const typeLabel = (type: 'all' | SourceType) => ({
    all: t('catalog.typeAll'),
    mcp: t('catalog.typeMcp'),
    connector: t('catalog.typeConnector'),
    openapi: t('catalog.typeOpenapi'),
    flow: t('catalog.typeFlow'),
    other: t('catalog.typeOther'),
  })[type];

  const renderCard = ({ group, match }: { group: ToolSourceGroup; match: { tools: string[] } }) => {
    const id = sourceIdOf(group);
    const type = sourceTypeOf(group);
    const binding = bindingById.get(id);
    const isPending = pending.has(id);
    const canAdd = !binding && addable(group);
    const used = usedToolNames(binding, group).length;

    const header = (
      <Group gap="sm" wrap="nowrap" align="flex-start">
        {binding ? null : <Checkbox.Indicator checked={isPending} disabled={!canAdd} mt={2} />}
        <Box c="dimmed" mt={1} style={{ flexShrink: 0 }}><SourceIcon type={type} /></Box>
        <Stack gap={4} style={{ minWidth: 0, flex: 1 }}>
          {/* The name has the card's whole width and up to two lines; the full name shows on hover. */}
          <Text size="sm" fw={600} lineClamp={2} title={group.name} style={{ overflowWrap: 'anywhere' }}>{group.name}</Text>
          {group.description ? <Text size="xs" c="dimmed" lineClamp={2}>{group.description}</Text> : null}
          <Group gap={4} wrap="wrap">
            <Badge size="xs" variant="light" color="gray">{group.typeLabel}</Badge>
            {group.accountMode === 'user' ? (
              <Tooltip label={t('catalog.accountPersonalHint')} withArrow>
                <Badge size="xs" variant="light" color="violet" leftSection={<IconUser size={10} />} style={{ textTransform: 'none' }}>
                  {t('catalog.accountPersonal')}
                </Badge>
              </Tooltip>
            ) : group.accountMode === 'org' ? (
              <Badge size="xs" variant="light" color="gray" leftSection={<IconUsers size={10} />} style={{ textTransform: 'none' }}>
                {t('catalog.accountShared')}
              </Badge>
            ) : null}
            {group.inactive ? <Badge size="xs" variant="light" color="gray">{t('catalog.inactive')}</Badge> : null}
          </Group>
          <KindSummary tools={group.tools} />
          {match.tools.length > 0 ? (
            <Text size="xs" c="teal.7" truncate data-testid="catalog-card-match">
              {t('catalog.matches', { names: match.tools.slice(0, 3).join(', ') + (match.tools.length > 3 ? '…' : '') })}
            </Text>
          ) : null}
        </Stack>
      </Group>
    );

    return (
      <Paper
        key={id}
        withBorder
        radius="md"
        data-testid={`catalog-card-${id}`}
        data-pending={isPending || undefined}
        style={{
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          borderColor: isPending ? 'var(--mantine-color-teal-6)' : undefined,
          boxShadow: isPending ? '0 0 0 1px var(--mantine-color-teal-6)' : undefined,
        }}
      >
        {binding ? (
          <Box p="sm" style={{ flex: 1 }}>{header}</Box>
        ) : (
          <Checkbox.Card
            checked={isPending}
            onClick={() => canAdd && togglePending(group)}
            disabled={!canAdd}
            radius={0}
            p="sm"
            withBorder={false}
            aria-label={t('catalog.selectSource', { name: group.name })}
            style={{ flex: 1, background: 'transparent' }}
          >
            {header}
          </Checkbox.Card>
        )}
        <Group
          justify="space-between"
          wrap="nowrap"
          px="sm"
          py={6}
          style={{ borderTop: '1px solid var(--mantine-color-default-border)' }}
        >
          {binding ? (
            <Badge
              size="sm"
              variant="light"
              color="teal"
              leftSection={bindsAllTools(binding) ? <IconInfinity size={12} /> : undefined}
              style={{ textTransform: 'none' }}
            >
              {bindsAllTools(binding) ? t('catalog.addedAll') : t('catalog.addedSome', { used, total: group.tools.length })}
            </Badge>
          ) : (
            <Text size="xs" c="dimmed">
              {group.tools.length > 0 ? t('catalog.toolCount', { count: group.tools.length }) : t('catalog.noTools')}
            </Text>
          )}
          {binding ? (
            <Button size="compact-xs" variant="subtle" onClick={() => setDrawer({ id, context: 'agent' })}>
              {t('catalog.editTools')}
            </Button>
          ) : group.tools.length > 0 && canAdd ? (
            <Button size="compact-xs" variant="subtle" onClick={() => setDrawer({ id, context: 'pending' })}>
              {t('catalog.viewTools')}
            </Button>
          ) : null}
        </Group>
      </Paper>
    );
  };

  const renderTrayRow = ({ id, group, value }: { id: string; group: ToolSourceGroup; value: PendingSource }) => {
    const reads = readToolNames(group);
    const selection = pendingSelection(group, value);
    const count = selectedToolNames(group, selection).length;
    const hint = value.mode === 'all'
      ? (followsSource(group) ? t('tray.modeAllHint', { count: group.tools.length }) : t('tray.modeAllHintFixed', { count: group.tools.length }))
      : value.mode === 'reads'
        ? t('tray.modeReadsHint', { count })
        : t('tray.modePickHint', { count, total: group.tools.length });
    return (
      <Paper key={id} withBorder radius="sm" p="xs" data-testid={`catalog-tray-${id}`}>
        <Stack gap={6}>
          <Group justify="space-between" wrap="nowrap" gap="xs">
            <Group gap={6} wrap="nowrap" style={{ minWidth: 0 }}>
              <Box c="dimmed" style={{ flexShrink: 0 }}><SourceIcon type={sourceTypeOf(group)} size={14} /></Box>
              <Text size="sm" fw={600} truncate title={group.name}>{group.name}</Text>
            </Group>
            <ActionIcon
              size="sm"
              variant="subtle"
              color="gray"
              aria-label={t('tray.remove', { name: group.name })}
              onClick={() => setPendingSource(id, null)}
            >
              <IconX size={14} />
            </ActionIcon>
          </Group>
          <SegmentedControl
            size="xs"
            fullWidth
            aria-label={t('tray.modeLabel', { name: group.name })}
            value={value.mode}
            onChange={(next) => {
              const mode = next as AddMode;
              if (mode === 'pick') {
                setDrawer({ id, context: 'pending', pick: true });
                return;
              }
              setPendingSource(id, { mode, picked: [] });
            }}
            data={[
              { value: 'all', label: t('tray.modeAll') },
              { value: 'reads', label: t('tray.modeReads'), disabled: reads.length === 0 },
              { value: 'pick', label: t('tray.modePick'), disabled: group.tools.length === 0 },
            ]}
          />
          <Group gap={4} wrap="nowrap">
            {value.mode === 'all' && followsSource(group) ? <IconInfinity size={12} color="var(--mantine-color-dimmed)" /> : null}
            <Text size="xs" c="dimmed" data-testid={`catalog-tray-hint-${id}`}>{hint}</Text>
          </Group>
          {value.mode === 'reads' && reads.length === 0 ? <Text size="xs" c="orange">{t('tray.modeReadsNone')}</Text> : null}
          {value.mode === 'pick' ? (
            <Button size="compact-xs" variant="subtle" style={{ alignSelf: 'flex-start' }} onClick={() => setDrawer({ id, context: 'pending', pick: true })}>
              {t('catalog.editTools')}
            </Button>
          ) : null}
        </Stack>
      </Paper>
    );
  };

  const summary = (
    <Stack gap="sm" data-testid="catalog-tray">
      <SummaryGroup title={t('tray.title')}>
        {pendingRows.length === 0 ? (
          <Text size="xs" c="dimmed">{t('tray.empty')}</Text>
        ) : (
          <Stack gap="xs">{pendingRows.map(renderTrayRow)}</Stack>
        )}
      </SummaryGroup>
      {personal.length > 0 ? (
        <Alert variant="light" color="violet" p="xs" icon={<IconUser size={16} />} data-testid="catalog-notice-personal">
          <Text size="xs">{t('tray.noticePersonal', { names: personal.join(', ') })}</Text>
        </Alert>
      ) : null}
      {destructiveCount > 0 ? (
        <Alert variant="light" color="red" p="xs" icon={<IconAlertTriangle size={16} />} data-testid="catalog-notice-destructive">
          <Text size="xs">{t('tray.noticeDestructive', { count: destructiveCount })}</Text>
        </Alert>
      ) : null}
      {pendingRows.length > 0 && totalAfter > MANY_TOOLS ? (
        <Alert variant="light" color="orange" p="xs" icon={<IconAlertTriangle size={16} />} data-testid="catalog-notice-many">
          <Text size="xs">{t('tray.noticeMany', { count: totalAfter })}</Text>
        </Alert>
      ) : null}
    </Stack>
  );

  const types = TYPE_ORDER.filter((type) => (typeCounts.get(type) ?? 0) > 0);

  return (
    <>
      <FormShell
        open={opened}
        onClose={onClose}
        title={t('catalog.title')}
        subtitle={t('catalog.subtitle')}
        icon={<IconBooks size={18} />}
        summary={summary}
        footerStatus={pendingRows.length > 0
          ? t('footer.status', { sources: pendingRows.length, tools: pendingTools.length })
          : undefined}
        primaryAction={{
          label: t('footer.add', { count: pendingRows.length }),
          onClick: () => void addAll(),
          disabled: pendingRows.length === 0,
          disabledReason: t('footer.addNothing'),
          loading: saving,
        }}
      >
        <Stack gap="md" data-testid="tool-source-catalog">
          <Group gap="sm" wrap="wrap" align="center">
            <TextInput
              style={{ flex: 1, minWidth: 220 }}
              placeholder={t('catalog.searchPlaceholder')}
              aria-label={t('catalog.searchLabel')}
              leftSection={<IconSearch size={14} />}
              value={search}
              onChange={(event) => setSearch(event.currentTarget.value)}
              data-autofocus
            />
            <Switch
              size="xs"
              label={t('catalog.hideAdded')}
              checked={hideAdded}
              onChange={(event) => setHideAdded(event.currentTarget.checked)}
            />
          </Group>
          {types.length > 1 ? (
            <Chip.Group value={typeFilter} onChange={(next) => setTypeFilter(next as 'all' | SourceType)}>
              <Group gap={6} wrap="wrap" role="radiogroup" aria-label={t('catalog.typeFilterLabel')}>
                {(['all', ...types] as const).map((type) => (
                  <Chip key={type} value={type} size="xs" variant="light">
                    {typeLabel(type)} · {type === 'all' ? offered.length : typeCounts.get(type) ?? 0}
                  </Chip>
                ))}
              </Group>
            </Chip.Group>
          ) : null}

          {!loaded ? (
            <Center py="xl"><Group gap="xs"><Loader size="sm" /><Text size="sm" c="dimmed">{t('catalog.loading')}</Text></Group></Center>
          ) : offered.length === 0 ? (
            <Center py="xl"><Text size="sm" c="dimmed">{t('catalog.emptyProject')}</Text></Center>
          ) : visible.length === 0 ? (
            <Center py="xl">
              <Text size="sm" c="dimmed">
                {query ? t('catalog.emptySearch', { query: search.trim() }) : t('catalog.emptyFilter')}
              </Text>
            </Center>
          ) : (
            // As many columns as the catalog's own width fits (the summary column narrows it): a card stays readable.
            <Box
              data-testid="catalog-grid"
              style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 280px), 1fr))', gap: 'var(--mantine-spacing-sm)' }}
            >
              {visible.map(renderCard)}
            </Box>
          )}
        </Stack>
      </FormShell>

      <SourceToolsDrawer
        opened={opened && drawerOpen && drawerGroup !== null}
        onClose={() => setDrawer(null)}
        group={drawerGroup}
        value={drawerValue}
        onSave={(selection) => void onDrawerSave(selection)}
        onRemove={drawer?.context === 'agent' ? () => void onDrawerRemove() : undefined}
        saveLabel={drawer?.context === 'pending' ? t('drawer.apply') : t('drawer.save')}
      />
    </>
  );
}
