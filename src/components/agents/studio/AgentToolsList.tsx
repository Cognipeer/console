'use client';

/**
 * Configure → Tools: everything connected to the agent that it can call, one row per source. The built-in
 * capabilities (web search, web page fetch, browser) are bindings too, but have Build sections of their own
 * (`agentCapabilities.ts`): they are not listed here, and every change here keeps them as they are.
 *
 * "This agent" lists the MCP servers that belong to the agent (`IAgentResourceOwner`), bound or not: created here,
 * managed in a drawer that shows the same screen as a hub server, deleted here (and with the agent); no other agent
 * can use them. "Shared" lists what the agent uses from the project: hub MCP servers, custom tools, channel tools,
 * flows; a row's remove button takes it off the agent. A row's tool count ("All tools · 14", "4/7 tools") opens the
 * source's tools drawer, where it is narrowed or widened. "+ Add" creates an MCP server for the agent, adds from the
 * hub and the library (the source catalog: several sources at once, each with all its tools unless narrowed), or
 * creates a custom tool; whatever is created is bound with all its tools (`*`: the ones it gains later too).
 */

import { useState } from 'react';
import { ActionIcon, Alert, Anchor, Badge, Button, Drawer, Group, Loader, Menu, Paper, Stack, Text, Tooltip } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import {
  IconBooks,
  IconChevronDown,
  IconInfinity,
  IconInfoCircle,
  IconPlus,
  IconRoute,
  IconServer,
  IconSettings,
  IconTool,
  IconTrash,
  IconX,
} from '@tabler/icons-react';
import CreateMcpModal from '@/components/mcp/CreateMcpModal';
import McpDetailView from '@/components/mcp/McpDetailView';
import CreateToolModal from '@/components/tools/CreateToolModal';
import { useDeleteResource } from '@/components/common/confirm/useDeleteResource';
import { useCanWriteService } from '@/components/layout/launcher/LauncherContext';
import { useFlowToolSource } from '@/components/enterprise/EnterpriseFlowAgentUi';
import { useTranslations } from '@/lib/i18n';
import { apiDelete } from '@/lib/api/client';
import type { ToolView } from '@/lib/services/tools';
import ToolSourceCatalog from '../catalog/ToolSourceCatalog';
import SourceToolsDrawer from '../catalog/SourceToolsDrawer';
import { sourceIdOf, useToolSources, type ToolBinding, type ToolSourceGroup } from '../toolSources';
import {
  ALL_SOURCE_TOOLS,
  bindingFor,
  bindsAllTools,
  selectionOf,
  usedToolNames,
  withBinding,
  type SourceSelection,
} from '../toolBindingModel';
import { capabilityOfBinding, isCapabilityBinding } from '@/lib/services/agents/agentCapabilities';

export interface AgentToolsListProps {
  agentId: string;
  /** The agent's tool bindings as currently edited. */
  bindings: ToolBinding[];
  /** Saves new bindings (every change here is saved at once). */
  onBindingsChange: (bindings: ToolBinding[]) => void | Promise<void>;
  /** One of the agent's own servers was created, changed or deleted: the page reloads what it knows of them. */
  onServersChanged?: () => void;
  readOnly?: boolean;
  /** Scrolls to a Build section (the built-in capability sections the hint points at). */
  onGoToSection?: (section: string) => void;
}

/** What `CreateMcpModal` hands back: enough to bind the server. */
interface CreatedServer {
  key: string;
}

type SourceRef = { source: ToolBinding['source']; sourceKey: string };

/** One row: a source the agent has (its own server, or a bound shared source). */
interface Row {
  ref: SourceRef;
  group?: ToolSourceGroup;
  binding?: ToolBinding;
}

/** How many of the source's tools the binding uses (all of them for "All tools"). */
function usedCount(row: Row): number {
  return usedToolNames(row.binding, row.group).length;
}

function iconFor(row: Row) {
  if (row.ref.source === 'mcp') return IconServer;
  if (row.ref.source === 'flow') return IconRoute;
  return IconTool;
}

const without = (bindings: ToolBinding[], ref: SourceRef) =>
  bindings.filter((b) => !(b.source === ref.source && b.sourceKey === ref.sourceKey));

export default function AgentToolsList({
  agentId,
  bindings,
  onBindingsChange,
  onServersChanged,
  readOnly = false,
  onGoToSection,
}: AgentToolsListProps) {
  const t = useTranslations('agents');
  const tc = useTranslations('agentToolCatalog');
  const tNouns = useTranslations('common.confirm.nouns');
  const canWriteMcp = useCanWriteService('mcp') && !readOnly;
  const canWriteTools = useCanWriteService('tools') && !readOnly;
  const deleteResource = useDeleteResource();
  const flowTools = useFlowToolSource();

  // Reloaded when the set of bound sources changes: the catalog can bind one this list has not loaded yet.
  const boundIds = bindings.map(sourceIdOf).sort().join('|');
  const { sources, flowsByKey, loaded, reload } = useToolSources({ agentId, bindings, enabled: true, reloadKey: boundIds });

  const [catalogOpen, setCatalogOpen] = useState(false);
  // The source whose tools drawer is open; kept while it closes, so its content does not switch during the animation.
  const [drawerRef, setDrawerRef] = useState<SourceRef | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [creatingMcp, setCreatingMcp] = useState(false);
  const [creatingTool, setCreatingTool] = useState(false);
  const [managing, setManaging] = useState<{ id: string; ref: SourceRef } | null>(null);

  const openDrawer = (ref: SourceRef) => {
    setDrawerRef(ref);
    setDrawerOpen(true);
  };

  // ── Rows ────────────────────────────────────────────────────────

  const bindingById = new Map(bindings.map((b) => [sourceIdOf(b), b]));
  const groupById = new Map(sources.map((g) => [sourceIdOf(g), g]));
  const ownRows: Row[] = sources
    .filter((g) => g.source === 'mcp' && g.ownedByAgent)
    .map((g) => ({ ref: { source: g.source, sourceKey: g.sourceKey }, group: g, binding: bindingById.get(sourceIdOf(g)) }));
  const ownIds = new Set(ownRows.map((row) => sourceIdOf(row.ref)));
  // Web search, web page fetch and the browser are the agent's built-in capabilities, set in their own sections.
  const capabilityIds = [...new Set(bindings.map((b) => capabilityOfBinding(b)?.id).filter((id): id is NonNullable<typeof id> => Boolean(id)))];
  const sharedRows: Row[] = bindings
    .filter((b) => !ownIds.has(sourceIdOf(b)) && !isCapabilityBinding(b))
    .map((b) => ({ ref: { source: b.source, sourceKey: b.sourceKey }, group: groupById.get(sourceIdOf(b)), binding: b }));
  const drawerGroup = drawerRef ? groupById.get(sourceIdOf(drawerRef)) ?? null : null;
  const drawerBinding = drawerRef ? bindingById.get(sourceIdOf(drawerRef)) : undefined;

  // ── Actions ─────────────────────────────────────────────────────

  const handleMcpCreated = async (server: CreatedServer) => {
    setCreatingMcp(false);
    // Made from inside the agent so the agent can use it: all its tools are bound right away, the ones the server
    // lists only later (after a sign-in) too.
    const ref: SourceRef = { source: 'mcp', sourceKey: server.key };
    await onBindingsChange([...without(bindings, ref), { ...ref, toolNames: [ALL_SOURCE_TOOLS] }]);
    void reload();
    onServersChanged?.();
  };

  const handleToolCreated = async (tool: ToolView) => {
    setCreatingTool(false);
    const ref: SourceRef = { source: 'tool', sourceKey: tool.key };
    if ((tool.actions ?? []).length > 0) await onBindingsChange([...without(bindings, ref), { ...ref, toolNames: [ALL_SOURCE_TOOLS] }]);
    void reload();
  };

  /** The tools drawer of a row saved: the source's binding as chosen (a flow keeps what the Flows tab set). */
  const handleDrawerSave = async (selection: SourceSelection) => {
    const group = drawerRef ? groupById.get(sourceIdOf(drawerRef)) : undefined;
    setDrawerOpen(false);
    if (!group) return;
    const previous = bindingById.get(sourceIdOf(group));
    const binding = bindingFor(group, selection, previous);
    if (!binding) return;
    const finished = binding.source === 'flow' && flowTools ? flowTools.rebuildBinding(binding, bindings, flowsByKey) : binding;
    await onBindingsChange(withBinding(bindings, finished));
  };

  const handleDrawerRemove = async () => {
    setDrawerOpen(false);
    if (drawerRef) await onBindingsChange(without(bindings, drawerRef));
  };

  const afterServerDeleted = async (ref: SourceRef) => {
    const next = without(bindings, ref);
    if (next.length !== bindings.length) await onBindingsChange(next);
    void reload();
    onServersChanged?.();
  };

  const handleDeleteServer = async (row: Row) => {
    const group = row.group;
    if (!group?.recordId) return;
    const deleted = await deleteResource({
      noun: tNouns('mcpServer'),
      name: group.name,
      type: 'mcp-server',
      id: group.recordId,
      extraWarning: t('config.toolsDeleteServerWarning'),
      action: async () => {
        try {
          await apiDelete(`/api/mcp/${encodeURIComponent(group.recordId!)}`);
        } catch {
          throw new Error('The MCP server could not be deleted.');
        }
      },
    });
    if (!deleted) return;
    notifications.show({
      title: t('config.toolsDeleted'),
      message: t('config.toolsDeletedMessage', { name: group.name }),
      color: 'red',
    });
    await afterServerDeleted(row.ref);
  };

  const closeDrawer = () => {
    setManaging(null);
    // The drawer may have renamed the server, changed its tools or switched it off.
    void reload();
    onServersChanged?.();
  };

  // ── Render ──────────────────────────────────────────────────────

  const renderRow = (row: Row, own: boolean) => {
    const { group, binding } = row;
    const Icon = iconFor(row);
    const used = usedCount(row);
    const all = bindsAllTools(binding);
    const countLabel = all
      ? (group ? tc('row.allTools', { count: used }) : tc('row.allToolsUnknown'))
      : group
        ? t('config.toolsCount', { used, total: group.tools.length })
        : t('config.toolsCountBound', { count: binding?.toolNames.length ?? 0 });
    const canPick = !readOnly && Boolean(group);
    const countIcon = all ? <IconInfinity size={12} /> : undefined;

    return (
      <Paper key={sourceIdOf(row.ref)} withBorder radius="sm" px="xs" py={6} data-testid={`agent-tool-row-${sourceIdOf(row.ref)}`}>
        <Group justify="space-between" wrap="nowrap" gap="xs">
          <Group gap="xs" wrap="nowrap" style={{ minWidth: 0 }}>
            <Icon size={16} style={{ flexShrink: 0 }} />
            <Stack gap={0} style={{ minWidth: 0 }}>
              <Group gap={6} wrap="nowrap">
                <Text size="sm" fw={600} truncate>{group?.name ?? row.ref.sourceKey}</Text>
                {group?.inactive ? (
                  <Badge size="xs" variant="light" color="gray">{t('config.toolsDisabled')}</Badge>
                ) : null}
              </Group>
              <Text size="xs" c="dimmed" truncate>{group?.typeLabel ?? row.ref.source.toUpperCase()}</Text>
            </Stack>
          </Group>

          <Group gap={4} wrap="nowrap">
            {canPick ? (
              <Tooltip label={all ? tc('row.allToolsHint') : tc('row.pickHint')} withArrow multiline w={260}>
                <Button
                  size="compact-xs"
                  variant="light"
                  color={used > 0 || all ? (all ? 'teal' : 'blue') : 'gray'}
                  leftSection={countIcon}
                  rightSection={<IconChevronDown size={12} />}
                  onClick={() => openDrawer(row.ref)}
                  data-testid={`agent-tool-count-${sourceIdOf(row.ref)}`}
                >
                  {countLabel}
                </Button>
              </Tooltip>
            ) : (
              <Badge size="sm" variant="light" color={used > 0 || all ? (all ? 'teal' : 'blue') : 'gray'} leftSection={countIcon} style={{ textTransform: 'none' }}>
                {countLabel}
              </Badge>
            )}

            {own ? (
              <>
                <Button
                  size="compact-xs"
                  variant="default"
                  leftSection={<IconSettings size={12} />}
                  onClick={() => group?.recordId && setManaging({ id: group.recordId, ref: row.ref })}
                >
                  {t('config.toolsManage')}
                </Button>
                {canWriteMcp ? (
                  <Tooltip label={t('config.toolsDeleteServer')} withArrow>
                    <ActionIcon
                      size="sm"
                      variant="subtle"
                      color="red"
                      aria-label={`${t('config.toolsDeleteServer')}: ${group?.name ?? row.ref.sourceKey}`}
                      onClick={() => void handleDeleteServer(row)}
                    >
                      <IconTrash size={14} />
                    </ActionIcon>
                  </Tooltip>
                ) : null}
              </>
            ) : readOnly ? null : (
              <Tooltip label={t('config.toolsRemove')} withArrow>
                <ActionIcon
                  size="sm"
                  variant="subtle"
                  color="gray"
                  aria-label={`${t('config.toolsRemove')}: ${group?.name ?? row.ref.sourceKey}`}
                  onClick={() => void onBindingsChange(without(bindings, row.ref))}
                >
                  <IconX size={14} />
                </ActionIcon>
              </Tooltip>
            )}
          </Group>
        </Group>
      </Paper>
    );
  };

  const groupLabel = (label: string, hint?: string) => (
    <Group gap={6} wrap="nowrap">
      <Text size="xs" fw={700} c="dimmed" tt="uppercase">{label}</Text>
      {hint ? <Text size="xs" c="dimmed" truncate>· {hint}</Text> : null}
    </Group>
  );

  return (
    <Stack gap="sm" data-testid="agent-tools">
      <Group justify="space-between" align="flex-start" wrap="nowrap">
        <Text size="xs" c="dimmed">{t('config.toolsDescription')}</Text>
        {readOnly ? null : (
          <Menu position="bottom-end" withinPortal>
            <Menu.Target>
              <Button
                size="xs"
                variant="light"
                leftSection={<IconPlus size={14} />}
                rightSection={<IconChevronDown size={12} />}
                style={{ flexShrink: 0 }}
                data-testid="agent-tools-add"
              >
                {t('config.toolsAdd')}
              </Button>
            </Menu.Target>
            <Menu.Dropdown>
              {canWriteMcp ? (
                <Menu.Item
                  leftSection={<IconServer size={14} />}
                  onClick={() => setCreatingMcp(true)}
                  data-testid="agent-tools-new-mcp"
                >
                  {t('config.toolsAddNewMcp')}
                </Menu.Item>
              ) : null}
              <Menu.Item
                leftSection={<IconBooks size={14} />}
                onClick={() => setCatalogOpen(true)}
                data-testid="agent-tools-from-library"
              >
                {t('config.toolsAddFromLibrary')}
              </Menu.Item>
              {canWriteTools ? (
                <Menu.Item
                  leftSection={<IconTool size={14} />}
                  onClick={() => setCreatingTool(true)}
                  data-testid="agent-tools-new-tool"
                >
                  {t('config.toolsAddNewTool')}
                </Menu.Item>
              ) : null}
            </Menu.Dropdown>
          </Menu>
        )}
      </Group>

      {!loaded ? (
        <Loader size="xs" />
      ) : ownRows.length === 0 && sharedRows.length === 0 ? (
        <Text size="xs" c="dimmed" fs="italic">{t('config.noToolsSelected')}</Text>
      ) : (
        <>
          {ownRows.length > 0 ? (
            <Stack gap={6} data-testid="agent-tools-own">
              {groupLabel(t('config.toolsThisAgent'), t('config.toolsThisAgentHint'))}
              {ownRows.map((row) => renderRow(row, true))}
            </Stack>
          ) : null}
          {sharedRows.length > 0 ? (
            <Stack gap={6} data-testid="agent-tools-shared">
              {groupLabel(t('config.toolsShared'))}
              {sharedRows.map((row) => renderRow(row, false))}
            </Stack>
          ) : null}
        </>
      )}

      {capabilityIds.length > 0 ? (
        <Alert variant="light" color="gray" p="xs" icon={<IconInfoCircle size={16} />} data-testid="agent-tools-capabilities-moved">
          <Group gap={6} wrap="wrap">
            <Text size="xs">{t('capabilities.movedHint')}</Text>
            {onGoToSection ? (
              <Anchor component="button" type="button" size="xs" onClick={() => onGoToSection(capabilityIds[0]!)}>
                {t('capabilities.movedGo')}
              </Anchor>
            ) : null}
          </Group>
        </Alert>
      ) : null}

      {readOnly ? null : (
        <ToolSourceCatalog
          opened={catalogOpen}
          onClose={() => setCatalogOpen(false)}
          bindings={bindings}
          sources={sources}
          loaded={loaded}
          flowsByKey={flowsByKey}
          onSave={onBindingsChange}
          onOpen={() => void reload()}
        />
      )}

      <SourceToolsDrawer
        opened={drawerOpen && drawerGroup !== null}
        onClose={() => setDrawerOpen(false)}
        group={drawerGroup}
        // A source not bound yet (one of the agent's own servers) opens on "All tools", as the catalog adds one.
        value={drawerGroup ? (drawerBinding ? selectionOf(drawerBinding, drawerGroup) : { mode: 'all' }) : null}
        onSave={(selection) => void handleDrawerSave(selection)}
        onRemove={drawerBinding ? () => void handleDrawerRemove() : undefined}
        readOnly={readOnly}
      />

      {canWriteMcp ? (
        <CreateMcpModal
          opened={creatingMcp}
          onClose={() => setCreatingMcp(false)}
          ownerAgentId={agentId}
          onCreated={(server) => void handleMcpCreated(server as unknown as CreatedServer)}
        />
      ) : null}

      {canWriteTools ? (
        <CreateToolModal
          opened={creatingTool}
          onClose={() => setCreatingTool(false)}
          onCreated={(tool) => void handleToolCreated(tool)}
        />
      ) : null}

      <Drawer
        opened={managing !== null}
        onClose={closeDrawer}
        position="right"
        size="85%"
        withCloseButton={false}
        padding={0}
        title={null}
      >
        {managing ? (
          <McpDetailView
            serverId={managing.id}
            embedded={{
              onClose: closeDrawer,
              onDeleted: () => {
                const ref = managing.ref;
                setManaging(null);
                void afterServerDeleted(ref);
              },
            }}
          />
        ) : null}
      </Drawer>
    </Stack>
  );
}
