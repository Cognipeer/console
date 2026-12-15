'use client';

/**
 * The bulk actions of the agents list: change the model, deactivate, activate, delete.
 *
 * Each one is a dry run first (nothing is written), a confirmation that says how many agents change and names the ones
 * that are skipped and why, then the real run for the agents the dry run let through. A delete also says which agents
 * are in use elsewhere, as the single delete does. A model change can publish the agents in the same step; it then says
 * how many are published for the first time and names the ones whose other unpublished changes go live with it.
 */

import { useState, type ReactNode } from 'react';
import { Button, Checkbox, Group, Modal, Select, Stack, Text } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconPlayerPause, IconPlayerPlay, IconReplace, IconTrash } from '@tabler/icons-react';
import { fetchResourceUsage, useConfirm } from '@/components/common/confirm';
import type { DataGridBulkAction } from '@/components/common/ui/DataGrid';
import { tryTranslate } from '@/components/resources/i18nLookup';
import { useTranslations } from '@/lib/i18n';
import { mapLimit } from '@/lib/services/files/concurrency';
import {
  serverErrorOr,
  useBulkAgents,
  type AgentBulkAction,
  type AgentBulkItemResult,
  type AgentListItem,
  type AgentLlmModel,
} from '@/lib/api/queries/agents';
import { resetCoworkStatusCache } from './studio/useCoworkStatus';

/** Above this many agents the confirmation asks to type the number. */
const TYPED_CONFIRMATION_ABOVE = 20;
const USAGE_LOOKUPS_AT_ONCE = 6;

/** Codes of a skipped or failed agent that have a text of their own (`agents.bulk.codes.*`). */
export const AGENT_BULK_CODES = [
  'agent_not_found',
  'owned_by_flow',
  'already_in_state',
  'is_draft',
  'no_model',
  'invalid_config',
  'not_published',
  'failed',
] as const;

interface AgentUse {
  id: string;
  /** Referrer types outside the selection, with how many of each. */
  usedBy: Array<{ type: string; count: number }>;
  /** Referrers the caller may not see. */
  hidden: number;
  /** At least one referrer stops working. */
  breaks: boolean;
}

/**
 * Where the agents are used, leaving out the uses by agents that are deleted with them. `unknown`: for how many the
 * lookup failed; that never blocks a delete.
 */
async function findUses(ids: readonly string[]): Promise<{ uses: AgentUse[]; unknown: number }> {
  const selection = new Set(ids);
  let unknown = 0;
  const found = await mapLimit(ids, USAGE_LOOKUPS_AT_ONCE, async (id): Promise<AgentUse | null> => {
    try {
      const usage = await fetchResourceUsage('agent', id);
      const outside = usage.usedBy.filter(({ other }) => !(other.type === 'agent' && other.id && selection.has(other.id)));
      if (outside.length + usage.hiddenUsedByCount === 0) return null;
      const counts = new Map<string, number>();
      for (const { other } of outside) counts.set(other.type, (counts.get(other.type) ?? 0) + 1);
      // The summary also counts the referrers the caller cannot see.
      const visibleErrors = usage.usedBy.filter((edge) => edge.impact === 'error').length;
      return {
        id,
        usedBy: [...counts].map(([type, count]) => ({ type, count })),
        hidden: usage.hiddenUsedByCount,
        breaks: outside.some((edge) => edge.impact === 'error') || usage.summary.error > visibleErrors,
      };
    } catch {
      unknown += 1;
      return null;
    }
  });
  return { uses: found.filter((use): use is AgentUse => use !== null), unknown };
}

/** Agent names with a remark each, scrolling when there are many. */
function AgentRemarks({ title, rows }: { title: string; rows: Array<{ id: string; name: string; remark?: string }> }) {
  return (
    <Stack gap={4}>
      <Text size="sm" fw={600}>{title}</Text>
      <div style={{ maxHeight: 180, overflowY: 'auto' }}>
        {rows.map((row) => (
          <Group key={row.id} justify="space-between" align="flex-start" wrap="nowrap" gap="md" py={3}>
            <Text size="sm" truncate style={{ flex: '1 1 40%' }}>{row.name}</Text>
            {row.remark ? (
              <Text size="xs" c="dimmed" ta="right" style={{ flex: '1 1 60%', overflowWrap: 'anywhere' }}>{row.remark}</Text>
            ) : null}
          </Group>
        ))}
      </div>
    </Stack>
  );
}

interface Options {
  /** The selected agents that are on screen: exactly the ones an action applies to. */
  selected: AgentListItem[];
  models: AgentLlmModel[];
  /** After a run: the ids that did not go through (they stay selected). */
  onDone: (remaining: string[]) => void;
}

export function useAgentBulkActions({ selected, models, onDone }: Options): {
  actions: Array<DataGridBulkAction<AgentListItem>>;
  /** Render once, near the list: the model picker. */
  dialog: ReactNode;
} {
  const t = useTranslations('agents');
  const tCommon = useTranslations('common.confirm');
  const tResources = useTranslations('resources');
  const { confirmAction } = useConfirm();
  const { mutateAsync: runBulk } = useBulkAgents();
  const [modelTargets, setModelTargets] = useState<AgentListItem[] | null>(null);
  const [modelKey, setModelKey] = useState<string | null>(null);
  const [publish, setPublish] = useState(false);

  const reasonOf = ({ code, message }: AgentBulkItemResult) => {
    if (code === 'invalid_config' && message) return message;
    return t(`bulk.codes.${(AGENT_BULK_CODES as readonly string[]).includes(code ?? '') ? code : 'failed'}`);
  };

  const run = async (action: AgentBulkAction, agents: AgentListItem[], model?: AgentLlmModel, alsoPublish = false) => {
    const byId = new Map(agents.map((agent) => [agent._id, agent]));
    const nameOf = (id: string) => byId.get(id)?.name ?? id;
    const request = { action, ...(model ? { modelKey: model.key } : {}), ...(alsoPublish ? { publish: true } : {}) };
    const failure = (error: unknown) => serverErrorOr(error, t('bulk.requestFailed'));
    // The agents the dry run let through. Empty when there is nothing to do: the dialog then only closes.
    let ready: string[] = [];
    let results: AgentBulkItemResult[] | null = null;

    await confirmAction({
      title: t(`bulk.titles.${action}`),
      message: t('bulk.selected', { count: agents.length }),
      prepareLabel: t('bulk.checking'),
      tone: action === 'delete' ? 'danger' : action === 'deactivate' ? 'warning' : 'neutral',
      confirmLabel: t(`bulk.confirm.${action}`),
      prepare: async () => {
        const dry = await runBulk({ ...request, ids: agents.map((agent) => agent._id), dryRun: true });
        const passed = dry.filter((item) => item.outcome === 'ok').map((item) => item.id);
        const skipped = dry.filter((item) => item.outcome !== 'ok');
        const skippedList = skipped.length > 0 ? (
          <AgentRemarks
            title={t('bulk.skipped', { count: skipped.length })}
            rows={skipped.map((item) => ({ id: item.id, name: nameOf(item.id), remark: reasonOf(item) }))}
          />
        ) : null;
        if (passed.length === 0) {
          return { message: t('bulk.nothing'), details: skippedList, confirmLabel: tCommon('close'), tone: 'neutral' as const };
        }

        const { uses, unknown } = action === 'delete' ? await findUses(passed) : { uses: [], unknown: 0 };
        const goLive = dry.filter((item) => item.outcome === 'ok' && item.published);
        const firstTime = goLive.filter((item) => !byId.get(item.id)?.publishedVersion).length;
        const withOtherChanges = goLive.filter((item) => item.otherChanges);
        const keepVersion = action === 'set-model' && !alsoPublish
          ? passed.filter((id) => byId.get(id)?.publishedVersion).length
          : 0;
        const typed = passed.length > TYPED_CONFIRMATION_ABOVE || uses.some((use) => use.breaks);
        ready = passed;
        return {
          message: t(`bulk.messages.${action}`, { count: passed.length, model: model?.name ?? '' }),
          details: (
            <Stack gap="sm">
              {keepVersion > 0 ? <Text size="sm">{t('bulk.publishedKeep', { count: keepVersion })}</Text> : null}
              {goLive.length > 0 ? <Text size="sm">{t('bulk.publishedNow', { count: goLive.length })}</Text> : null}
              {firstTime > 0 ? <Text size="sm">{t('bulk.publishedFirst', { count: firstTime })}</Text> : null}
              {withOtherChanges.length > 0 ? (
                <AgentRemarks
                  title={t('bulk.otherChanges', { count: withOtherChanges.length })}
                  rows={withOtherChanges.map((item) => ({ id: item.id, name: nameOf(item.id) }))}
                />
              ) : null}
              {uses.length > 0 ? (
                <AgentRemarks
                  title={t('bulk.inUse', { count: uses.length })}
                  rows={uses.map((use) => ({
                    id: use.id,
                    name: nameOf(use.id),
                    remark: [
                      ...use.usedBy.map(({ type, count }) => `${tryTranslate(tResources, `types.${type}`) ?? type} (${count})`),
                      ...(use.hidden > 0 ? [t('bulk.hiddenUses', { count: use.hidden })] : []),
                    ].join(', '),
                  }))}
                />
              ) : null}
              {unknown > 0 ? <Text size="sm" c="dimmed">{t('bulk.usageUnknown', { count: unknown })}</Text> : null}
              {skippedList}
            </Stack>
          ),
          requireTypedText: typed ? String(passed.length) : undefined,
          ...(goLive.length > 0 ? { confirmLabel: t('bulk.confirmPublish') } : {}),
          ...(withOtherChanges.length > 0 ? { tone: 'warning' as const } : {}),
        };
      },
      onPrepareError: (error) => ({ message: failure(error), confirmLabel: tCommon('close'), tone: 'neutral' }),
      action: async () => {
        if (ready.length === 0) return;
        try {
          results = await runBulk({ ...request, ids: ready });
        } catch (error) {
          throw new Error(failure(error));
        }
      },
    });

    // Assigned inside the dialog's action, which the compiler does not follow.
    const finished = results as AgentBulkItemResult[] | null;
    if (!finished) return;
    const problems = finished.filter((item) => item.outcome !== 'ok');
    const done = finished.length - problems.length;
    const published = finished.filter((item) => item.published).length;
    // The studio keeps the agents' Cowork state for the published version: ask again.
    if (published > 0) resetCoworkStatusCache();
    if (done > 0) {
      notifications.show({
        color: 'teal',
        title: t(`bulk.done.${action}`),
        message: t('bulk.doneCount', { count: done }) + (published > 0 ? ` · ${t('bulk.donePublished', { count: published })}` : ''),
      });
    }
    if (problems.length > 0) {
      notifications.show({
        color: 'red',
        title: t('bulk.notDone', { count: problems.length }),
        message: problems.slice(0, 5).map((item) => `${nameOf(item.id)}: ${reasonOf(item)}`).join(' · ')
          + (problems.length > 5 ? ' …' : ''),
        autoClose: false,
      });
    }
    onDone(problems.map((item) => item.id));
  };

  const closePicker = () => {
    setModelTargets(null);
    setModelKey(null);
    setPublish(false);
  };
  const pickedModel = models.find((model) => model.key === modelKey);
  const actions: Array<DataGridBulkAction<AgentListItem>> = [
    ...(selected.some((agent) => agent.config.kind !== 'external' && agent.config.kind !== 'flow') ? [{
      label: t('bulk.buttons.set-model'),
      icon: <IconReplace size={14} />,
      onClick: (rows: AgentListItem[]) => setModelTargets(rows),
    }] : []),
    ...(selected.some((agent) => agent.status === 'active') ? [{
      label: t('bulk.buttons.deactivate'),
      icon: <IconPlayerPause size={14} />,
      onClick: (rows: AgentListItem[]) => void run('deactivate', rows),
    }] : []),
    ...(selected.some((agent) => agent.status === 'inactive') ? [{
      label: t('bulk.buttons.activate'),
      icon: <IconPlayerPlay size={14} />,
      onClick: (rows: AgentListItem[]) => void run('activate', rows),
    }] : []),
    {
      label: t('bulk.buttons.delete'),
      icon: <IconTrash size={14} />,
      color: 'red',
      onClick: (rows: AgentListItem[]) => void run('delete', rows),
    },
  ];

  const dialog = (
    <Modal opened={modelTargets !== null} onClose={closePicker} title={t('bulk.titles.set-model')} centered>
      <Stack gap="md">
        <Select
          label={t('bulk.modelLabel')}
          description={t('bulk.selected', { count: modelTargets?.length ?? 0 })}
          placeholder={t('createModal.modelPlaceholder')}
          nothingFoundMessage={t('bulk.noModels')}
          data={models.map((model) => ({ value: model.key, label: `${model.name} (${model.modelId})` }))}
          value={modelKey}
          onChange={setModelKey}
          searchable
          // Focused when the dialog opens, but closed until asked for: the list lies over the checkbox and the buttons.
          openOnFocus={false}
          data-autofocus
        />
        <Checkbox
          label={t('bulk.publishLabel')}
          description={t('bulk.publishDescription')}
          checked={publish}
          onChange={(event) => setPublish(event.currentTarget.checked)}
        />
        <Group justify="flex-end" gap="sm">
          <Button variant="default" onClick={closePicker}>{tCommon('cancel')}</Button>
          <Button
            color="teal"
            disabled={!pickedModel}
            onClick={() => {
              const targets = modelTargets;
              closePicker();
              if (targets && pickedModel) void run('set-model', targets, pickedModel, publish);
            }}
          >
            {t('bulk.continue')}
          </Button>
        </Group>
      </Stack>
    </Modal>
  );

  return { actions, dialog };
}
