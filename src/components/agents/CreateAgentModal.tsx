'use client';

import { useMemo, useState, type ReactNode } from 'react';
import { Button, Select, Textarea, TextInput } from '@mantine/core';
import { useForm } from '@mantine/form';
import { notifications } from '@mantine/notifications';
import { IconBolt, IconClockPlay, IconListCheck, IconMessageCircle, IconPlus, IconRobot, IconWorldSearch } from '@tabler/icons-react';
import FormShell, { FormField, FormSection, SourceCard, SourceToggle } from '@/components/common/ui/FormShell';
import { useTranslations } from '@/lib/i18n';
import { useFlowAgentCreate } from '@/components/enterprise/EnterpriseFlowAgentUi';
import InlineModelCreate from '@/components/models/InlineModelCreate';
import { useCanWriteService } from '@/components/layout/launcher/LauncherContext';
import { serverErrorOr, useSaveAgent } from '@/lib/api/queries/agents';
import { resolveModelCapabilities } from '@/lib/services/models/modelCapabilities';
import { AGENT_PURPOSES, DEFAULT_CONTEXT_TOKENS, keepsDefaultContext, purposeRuntime, type AgentPurpose } from './agentPurposes';
import LongRunningNote from './LongRunningNote';

const PURPOSE_ICONS: Record<AgentPurpose, ReactNode> = {
  assistant: <IconMessageCircle size={14} />,
  quickTask: <IconBolt size={14} />,
  multiStep: <IconListCheck size={14} />,
  research: <IconWorldSearch size={14} />,
  longRunning: <IconClockPlay size={14} />,
};

interface ModelOption {
  key: string;
  name: string;
  modelId: string;
  /** As `GET /api/models` resolves them; no `contextWindow` = Model Hub does not know it. */
  capabilities?: { contextWindow?: number };
}

interface CreateAgentModalProps {
  opened: boolean;
  onClose: () => void;
  models: ModelOption[];
  /** `flowId` is set for a FlowBase agent: the page then opens that flow's editor. */
  onCreated: (agentId: string, created?: { flowId?: string }) => void;
}

export default function CreateAgentModal({
  opened,
  onClose,
  models,
  onCreated,
}: CreateAgentModalProps) {
  const t = useTranslations('agents');
  // The FlowBase choice, where Flows are available (Enterprise): null otherwise.
  const flowCreate = useFlowAgentCreate();
  const saveAgent = useSaveAgent();
  const [submitting, setSubmitting] = useState(false);
  // "+ Add model": Model Hub's create form over this one, for someone who can add models.
  const canAddModel = useCanWriteService('models');
  const [addModelOpen, setAddModelOpen] = useState(false);
  const [addedModels, setAddedModels] = useState<ModelOption[]>([]);
  const modelOptions = useMemo(
    () => [...models, ...addedModels.filter((added) => !models.some((m) => m.key === added.key))],
    [models, addedModels],
  );
  const form = useForm({
    initialValues: { name: '', description: '', purpose: 'assistant' as AgentPurpose, modelKey: '' },
    validate: {
      name: (v) => (!v.trim() ? t('validation.nameRequired') : null),
    },
  });
  const contextWindow = modelOptions.find((m) => m.key === form.values.modelKey)?.capabilities?.contextWindow;

  const handleClose = () => {
    form.reset();
    flowCreate?.reset();
    onClose();
  };

  const submit = async () => {
    const validation = form.validate();
    // The model only matters for a Smart Agent, so it is checked here rather than in the form's rules.
    const modelMissing = flowCreate?.kind !== 'flow' && !form.values.modelKey;
    if (modelMissing) form.setFieldError('modelKey', t('validation.modelRequired'));
    if (validation.hasErrors || modelMissing || submitting) return;
    setSubmitting(true);
    const values = form.values;
    try {
      let agentId: string;
      let flowId: string | undefined;
      if (flowCreate?.kind === 'flow') {
        const created = await flowCreate.create({ name: values.name, description: values.description || undefined });
        agentId = created.agentId;
        flowId = created.flowId;
      } else {
        let data: { agent: { _id: string } };
        const runtime = purposeRuntime(values.purpose, contextWindow);
        try {
          data = await saveAgent.mutateAsync({
            body: {
              name: values.name,
              description: values.description || undefined,
              config: { kind: 'native', modelKey: values.modelKey, temperature: 0.7, ...(runtime ? { runtime } : {}) },
            },
          });
        } catch (error) {
          throw new Error(serverErrorOr(error, t('notifications.createFailed')));
        }
        agentId = data.agent._id;
      }
      notifications.show({
        title: t('notifications.created'),
        message: t('notifications.createdDesc', { name: values.name }),
        color: 'teal',
      });
      form.reset();
      flowCreate?.reset();
      onCreated(agentId, flowId ? { flowId } : undefined);
    } catch (error) {
      notifications.show({
        title: t('notifications.error'),
        message: error instanceof Error ? error.message : 'Error',
        color: 'red',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const flowBase = flowCreate?.kind === 'flow';
  const canSubmit = Boolean(form.values.name.trim() && (flowBase || form.values.modelKey));

  return (
    <FormShell
      open={opened}
      onClose={handleClose}
      icon={<IconRobot size={16} />}
      title={t('createModal.title')}
      subtitle={flowBase && flowCreate ? flowCreate.subtitle : t('createModal.subtitle')}
      primaryAction={{
        label: t('createModal.create'),
        icon: <IconPlus size={13} />,
        loading: submitting,
        disabled: !canSubmit,
        onClick: submit,
      }}
      secondaryAction={{ label: t('createModal.cancel'), onClick: handleClose }}
    >
      {flowCreate?.typeSection ?? null}

      <FormSection
        number={flowCreate ? 2 : 1}
        title={t('createModal.identitySection')}
        description={t('createModal.identityDesc')}
        done={Boolean(form.values.name.trim())}
      >
        <FormField label={t('createModal.name')} required>
          <TextInput
            placeholder={t('createModal.namePlaceholder')}
            {...form.getInputProps('name')}
          />
        </FormField>
        <FormField label={t('createModal.description')} optional>
          <Textarea
            placeholder={t('createModal.descriptionPlaceholder')}
            rows={2}
            {...form.getInputProps('description')}
          />
        </FormField>
      </FormSection>

      {flowBase ? null : (
        <FormSection
          number={flowCreate ? 3 : 2}
          title={t('createModal.purposeSection')}
          description={t('createModal.purposeDesc')}
          done
        >
          <SourceToggle>
            {AGENT_PURPOSES.map((purpose) => (
              <SourceCard
                key={purpose}
                selected={form.values.purpose === purpose}
                onClick={() => form.setFieldValue('purpose', purpose)}
                icon={PURPOSE_ICONS[purpose]}
                title={t(`purpose.${purpose}.title`)}
                description={t(`purpose.${purpose}.description`)}
              />
            ))}
          </SourceToggle>
          {form.values.purpose === 'longRunning' ? <LongRunningNote /> : null}
        </FormSection>
      )}

      {flowBase && flowCreate ? (
        flowCreate.startSection
      ) : (
        <FormSection
          number={flowCreate ? 4 : 3}
          title={t('createModal.modelSection')}
          description={t('createModal.modelDesc')}
          done={Boolean(form.values.modelKey)}
        >
          <FormField
            label={t('createModal.model')}
            required
            action={
              canAddModel ? (
                <Button
                  variant="subtle"
                  size="compact-xs"
                  leftSection={<IconPlus size={12} />}
                  onClick={() => setAddModelOpen(true)}
                  data-testid="agent-create-add-model"
                >
                  {t('createModal.addModel')}
                </Button>
              ) : undefined
            }
            hint={
              modelOptions.length === 0
                ? t(canAddModel ? 'createModal.noModels' : 'createModal.noModelsReadOnly')
                : form.values.modelKey && keepsDefaultContext(form.values.purpose, contextWindow)
                  ? t('purpose.windowUnknown', { tokens: DEFAULT_CONTEXT_TOKENS.toLocaleString('en-US') })
                  : undefined
            }
          >
            <Select
              placeholder={t('createModal.modelPlaceholder')}
              data={modelOptions.map((m) => ({ value: m.key, label: `${m.name} (${m.modelId})` }))}
              searchable
              {...form.getInputProps('modelKey')}
            />
          </FormField>
        </FormSection>
      )}

      <InlineModelCreate
        opened={addModelOpen}
        onClose={() => setAddModelOpen(false)}
        category="llm"
        onCreated={(model) => {
          if (model.category && model.category !== 'llm') return;
          setAddedModels((current) => [
            ...current.filter((m) => m.key !== model.key),
            { key: model.key, name: model.name, modelId: model.modelId, capabilities: resolveModelCapabilities(model) },
          ]);
          form.setFieldValue('modelKey', model.key);
        }}
      />
    </FormShell>
  );
}
