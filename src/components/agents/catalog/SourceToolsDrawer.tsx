'use client';

/**
 * The tools of one source, to narrow what the agent gets from it: "All tools" (the source decides, so a tool it gains
 * later comes too) or "Selected tools" (the ones ticked). Unticking a tool while "All tools" is on switches to
 * "Selected tools" with every other tool ticked, and says so.
 *
 * Opened from a row of Configure → Tools (saves the agent's binding) and from the source catalog (sets what will be
 * added). A switched-off source only gives tools up: the ones not bound stay locked.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Badge,
  Box,
  Button,
  Checkbox,
  Drawer,
  Group,
  Radio,
  ScrollArea,
  SegmentedControl,
  Stack,
  Text,
  TextInput,
} from '@mantine/core';
import { IconAlertTriangle, IconInfoCircle, IconSearch } from '@tabler/icons-react';
import { useTranslations } from '@/lib/i18n';
import type { ToolKind } from '@/lib/services/tools/actionAnnotations';
import type { ToolSourceGroup } from '../toolSources';
import { followsSource, readToolNames, type SourceSelection } from '../toolBindingModel';

/** Above the source catalog (a FormShell overlay, z-index 250) and below Mantine's popovers (300). */
export const SOURCE_TOOLS_DRAWER_Z_INDEX = 280;

const KIND_COLOR: Record<ToolKind, string> = { reads: 'teal', writes: 'orange', destructive: 'red', nohints: 'gray' };

type KindFilter = 'all' | ToolKind;

export interface SourceToolsDrawerProps {
  opened: boolean;
  onClose: () => void;
  /** The source; null while none is open. */
  group: ToolSourceGroup | null;
  /** What it is now: the agent's binding, or what the catalog will add. */
  value: SourceSelection | null;
  onSave: (selection: SourceSelection) => void;
  /** Offered when the source can be taken off the agent here. */
  onRemove?: () => void;
  /** The save button: "Save" on the agent, "Apply" in the catalog. */
  saveLabel?: string;
  readOnly?: boolean;
}

export function KindBadge({ kind }: { kind: ToolKind | undefined }) {
  const t = useTranslations('agentToolCatalog.kinds');
  if (!kind) return null;
  return (
    <Badge size="xs" variant="light" color={KIND_COLOR[kind]} style={{ flexShrink: 0 }}>
      {t(`${kind}Label`)}
    </Badge>
  );
}

export default function SourceToolsDrawer({
  opened,
  onClose,
  group,
  value,
  onSave,
  onRemove,
  saveLabel,
  readOnly = false,
}: SourceToolsDrawerProps) {
  const t = useTranslations('agentToolCatalog.drawer');

  const [mode, setMode] = useState<'all' | 'pick'>('all');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [switched, setSwitched] = useState(false);
  const [search, setSearch] = useState('');
  const [kindFilter, setKindFilter] = useState<KindFilter>('all');
  // The selection as it was when the drawer opened: what a switched-off source may keep.
  const [initial, setInitial] = useState<{ mode: 'all' | 'pick'; names: Set<string> }>({ mode: 'all', names: new Set() });

  const groupId = group ? `${group.source}::${group.sourceKey}` : '';
  const valueRef = useRef(value);
  valueRef.current = value;
  useEffect(() => {
    if (!opened || !group) return;
    const current = valueRef.current ?? { mode: 'all' as const };
    const names = current.mode === 'all' ? group.tools.map((tool) => tool.name) : current.names;
    setMode(current.mode);
    setPicked(new Set(names));
    setInitial({ mode: current.mode, names: new Set(names) });
    setSwitched(false);
    setSearch('');
    setKindFilter('all');
    // Seeded when it opens on a source, not on every change of the value it was given.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opened, groupId]);

  const tools = useMemo(() => group?.tools ?? [], [group]);
  const follows = group ? followsSource(group) : false;
  const inactive = Boolean(group?.inactive);
  const kindsPresent = useMemo(() => [...new Set(tools.map((tool) => tool.kind ?? 'nohints'))], [tools]);
  const reads = useMemo(() => (group ? readToolNames(group) : []), [group]);

  const query = search.trim().toLowerCase();
  const shown = tools.filter((tool) => {
    if (kindFilter !== 'all' && (tool.kind ?? 'nohints') !== kindFilter) return false;
    if (!query) return true;
    return tool.name.toLowerCase().includes(query) || tool.description.toLowerCase().includes(query);
  });

  /** A switched-off source cannot gain a tool it did not have. */
  const locked = (name: string) => readOnly || (inactive && !(initial.mode === 'all' || initial.names.has(name)));
  const isOn = (name: string) => mode === 'all' || picked.has(name);

  const toggle = (name: string) => {
    if (locked(name) && !isOn(name)) return;
    if (mode === 'all') {
      // Unticking one tool of "All tools": the others stay, and the source no longer decides.
      setMode('pick');
      setPicked(new Set(tools.map((tool) => tool.name).filter((other) => other !== name)));
      setSwitched(true);
      return;
    }
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const pickOnly = (names: string[]) => {
    setMode('pick');
    setPicked(new Set(names.filter((name) => !locked(name) || picked.has(name) || initial.mode === 'all')));
    setSwitched(false);
  };

  const selectedCount = mode === 'all' ? tools.length : tools.filter((tool) => picked.has(tool.name)).length;
  const invalid = mode === 'pick' && selectedCount === 0;
  const canChooseAll = !readOnly && (!inactive || initial.mode === 'all');

  const save = () => {
    if (invalid || !group) return;
    onSave(mode === 'all' ? { mode: 'all' } : { mode: 'pick', names: tools.filter((tool) => picked.has(tool.name)).map((tool) => tool.name) });
  };

  return (
    <Drawer
      opened={opened}
      onClose={onClose}
      position="right"
      size={480}
      zIndex={SOURCE_TOOLS_DRAWER_Z_INDEX}
      closeButtonProps={{ 'aria-label': t('close') }}
      title={group ? (
        <Stack gap={0}>
          <Text fw={600}>{group.name}</Text>
          <Text size="xs" c="dimmed">{group.typeLabel}</Text>
        </Stack>
      ) : null}
      styles={{ body: { display: 'flex', flexDirection: 'column', height: 'calc(100% - 64px)', paddingBottom: 0 } }}
    >
      {group ? (
        <Stack gap="sm" style={{ flex: 1, minHeight: 0 }} data-testid="source-tools-drawer">
          <Radio.Group
            label={t('modeLabel')}
            value={mode}
            onChange={(next) => {
              if (next === 'all') {
                setMode('all');
                setSwitched(false);
              } else {
                pickOnly(mode === 'all' ? tools.map((tool) => tool.name) : [...picked]);
              }
            }}
          >
            <Stack gap={6} mt={6}>
              <Radio
                value="all"
                disabled={!canChooseAll}
                label={t('modeAll')}
                description={follows ? t('modeAllDescription') : t('modeAllDescriptionFixed')}
                data-testid="source-tools-mode-all"
              />
              <Radio
                value="pick"
                disabled={readOnly}
                label={t('modePick')}
                description={t('modePickDescription')}
                data-testid="source-tools-mode-pick"
              />
            </Stack>
          </Radio.Group>

          {switched ? (
            <Alert variant="light" color="blue" p="xs" icon={<IconInfoCircle size={16} />} data-testid="source-tools-switched">
              <Text size="xs">{t('switchedToPick')}</Text>
            </Alert>
          ) : null}
          {inactive ? (
            <Alert variant="light" color="gray" p="xs" icon={<IconAlertTriangle size={16} />}>
              <Text size="xs">{t('inactiveSource')}</Text>
            </Alert>
          ) : null}
          {group.disabledToolCount ? (
            <Text size="xs" c="dimmed">{t('disabledOnServer', { count: group.disabledToolCount })}</Text>
          ) : null}

          {tools.length === 0 ? (
            <Text size="sm" c="dimmed">{follows ? t('noToolsFollow') : t('noTools')}</Text>
          ) : (
            <>
              <Group gap="xs" wrap="wrap">
                <TextInput
                  size="xs"
                  style={{ flex: 1, minWidth: 160 }}
                  placeholder={t('searchPlaceholder')}
                  aria-label={t('searchLabel')}
                  leftSection={<IconSearch size={14} />}
                  value={search}
                  onChange={(event) => setSearch(event.currentTarget.value)}
                />
                {readOnly ? null : (
                  <Group gap={4} wrap="nowrap">
                    <Button size="compact-xs" variant="subtle" disabled={reads.length === 0} onClick={() => pickOnly(reads)}>
                      {t('selectReads')}
                    </Button>
                    <Button size="compact-xs" variant="subtle" onClick={() => pickOnly(tools.map((tool) => tool.name))}>
                      {t('selectAll')}
                    </Button>
                    <Button size="compact-xs" variant="subtle" onClick={() => pickOnly([])}>
                      {t('selectNone')}
                    </Button>
                  </Group>
                )}
              </Group>
              {kindsPresent.length > 1 ? (
                <SegmentedControl
                  size="xs"
                  aria-label={t('filterLabel')}
                  value={kindFilter}
                  onChange={(next) => setKindFilter(next as KindFilter)}
                  data={[
                    { value: 'all', label: t('filterAll') },
                    ...(['reads', 'writes', 'destructive', 'nohints'] as const)
                      .filter((kind) => kindsPresent.includes(kind))
                      .map((kind) => ({ value: kind, label: <KindLabel kind={kind} /> })),
                  ]}
                />
              ) : null}

              <ScrollArea style={{ flex: 1, minHeight: 0 }} offsetScrollbars>
                <Stack gap={2} pb="sm">
                  {shown.length === 0 ? <Text size="sm" c="dimmed">{t('noMatch')}</Text> : null}
                  {shown.map((tool) => {
                    const on = isOn(tool.name);
                    return (
                      <Box key={tool.name} px={6} py={6} style={{ borderRadius: 6, opacity: locked(tool.name) && !on ? 0.5 : 1 }}>
                        <Checkbox
                          checked={on}
                          disabled={locked(tool.name) && !on}
                          onChange={() => toggle(tool.name)}
                          aria-label={tool.name}
                          label={(
                            <Stack gap={2}>
                              <Group gap={6} wrap="nowrap">
                                <Text size="sm" ff="monospace" truncate>{tool.name}</Text>
                                <KindBadge kind={tool.kind} />
                              </Group>
                              {tool.description ? (
                                <Text size="xs" c="dimmed" lineClamp={2}>{tool.description}</Text>
                              ) : null}
                            </Stack>
                          )}
                        />
                      </Box>
                    );
                  })}
                </Stack>
              </ScrollArea>
            </>
          )}

          <Box
            py="sm"
            style={{ position: 'sticky', bottom: 0, background: 'var(--mantine-color-body)', borderTop: '1px solid var(--mantine-color-default-border)' }}
          >
            <Stack gap={6}>
              {invalid ? (
                <Text size="xs" c="red" role="alert">{t('pickAtLeastOne')}</Text>
              ) : (
                <Text size="xs" c="dimmed" data-testid="source-tools-count">
                  {t('selectedCount', { count: selectedCount, total: tools.length })}
                </Text>
              )}
              <Group justify="space-between" wrap="nowrap">
                {onRemove && !readOnly ? (
                  <Button size="xs" variant="subtle" color="red" onClick={onRemove}>{t('remove')}</Button>
                ) : <span />}
                <Group gap="xs" wrap="nowrap">
                  <Button size="xs" variant="default" onClick={onClose}>{t('cancel')}</Button>
                  {readOnly ? null : (
                    <Button size="xs" onClick={save} disabled={invalid} data-testid="source-tools-save">
                      {saveLabel ?? t('save')}
                    </Button>
                  )}
                </Group>
              </Group>
            </Stack>
          </Box>
        </Stack>
      ) : null}
    </Drawer>
  );
}

function KindLabel({ kind }: { kind: ToolKind }) {
  const t = useTranslations('agentToolCatalog.kinds');
  return <>{t(`${kind}Label`)}</>;
}
