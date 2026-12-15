'use client';

import { useMemo } from 'react';
import { Select, SimpleGrid, Stack, Text, Title } from '@mantine/core';
import { useTranslations } from '@/lib/i18n';
import { usePiiPolicyOptions } from '@/lib/api/queries/pii';
import { useGuardrailPickerRows } from '@/lib/api/queries/models';
import { piiPolicyState } from '@/components/pii/piiProtectionForm';
import {
  RAG_SAFETY_PII_ACTIONS,
  RAG_SAFETY_STAGE_NAMES,
  guardrailRunsOnInput,
  stageIsOn,
  type RagSafetyFormValues,
  type RagSafetyGuardrailRow,
  type RagSafetyStageFormValues,
  type RagSafetyStageName,
} from './ragSafetyForm';

export interface RagSafetyFieldsProps {
  values: RagSafetyFormValues;
  onChange: (next: RagSafetyFormValues) => void;
  /** Load the pickers' rows (the form is open). */
  enabled: boolean;
  /** Edit form: a note that changing the screening needs Knowledge Engine admin. */
  showAdminNote?: boolean;
}

/**
 * PII / guardrail screening of a knowledge base, one block per stage (indexing, questions, returned passages). What
 * to look for lives on the PII policy and the guardrail; here they are only chosen.
 */
export default function RagSafetyFields({ values, onChange, enabled, showAdminNote = false }: RagSafetyFieldsProps) {
  const t = useTranslations('ragSafety');
  // The PII picker's own wording, so the two screens say the same thing about a policy.
  const piiT = useTranslations('piiProtection');
  const piiOptions = usePiiPolicyOptions(enabled);
  const guardrailsQuery = useGuardrailPickerRows<RagSafetyGuardrailRow>(enabled);

  const piiData = useMemo(
    () => piiOptions.policies.map((policy) => ({
      value: policy.key,
      label: policy.enabled ? policy.name : `${policy.name} · ${t('guardrail.disabledSuffix')}`,
    })),
    [piiOptions.policies, t],
  );
  const guardrailRows = useMemo(() => guardrailsQuery.data ?? [], [guardrailsQuery.data]);
  const guardrailData = useMemo(
    () => guardrailRows.filter(guardrailRunsOnInput).map((row) => ({
      value: row.key,
      label: row.enabled === false ? `${row.name || row.key} · ${t('guardrail.disabledSuffix')}` : row.name || row.key,
    })),
    [guardrailRows, t],
  );

  const patch = (name: RagSafetyStageName, next: Partial<RagSafetyStageFormValues>) =>
    onChange({ ...values, [name]: { ...values[name], ...next } });

  return (
    <Stack gap="lg">
      <Text size="sm" c="dimmed">
        {t('description')}
        {showAdminNote ? ` ${t('adminNote')}` : ''}
      </Text>
      {RAG_SAFETY_STAGE_NAMES.map((name) => {
        const stage = values[name];
        const piiState = piiPolicyState(stage.piiPolicyKey, piiOptions);
        const pii = [...piiData];
        if (stage.piiPolicyKey && !pii.some((item) => item.value === stage.piiPolicyKey)) {
          pii.push({ value: stage.piiPolicyKey, label: stage.piiPolicyKey });
        }
        const guardrails = [...guardrailData];
        const guardrailListed = !stage.guardrailKey || guardrails.some((item) => item.value === stage.guardrailKey);
        if (!guardrailListed && stage.guardrailKey) guardrails.push({ value: stage.guardrailKey, label: stage.guardrailKey });
        const guardrailsLoaded = guardrailsQuery.isSuccess;

        return (
          <Stack key={name} gap="xs" data-testid={`rag-safety-stage-${name}`}>
            <Title order={6}>{t(`stages.${name}.label`)}</Title>
            <Text size="xs" c="dimmed">{t(`stages.${name}.hint`)}</Text>
            <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm">
              <Select
                label={t('pii.label')}
                placeholder={piiOptions.loading ? t('loading') : t('pii.placeholder')}
                data={pii}
                value={stage.piiPolicyKey}
                onChange={(next) => patch(name, { piiPolicyKey: next || null })}
                clearable
                searchable
                error={piiState === 'missing'
                  ? piiT('policy.missing', { key: stage.piiPolicyKey ?? '' })
                  : piiState === 'disabled' ? piiT('policy.disabled') : undefined}
                data-testid={`rag-safety-${name}-pii`}
              />
              <Select
                label={t('pii.action')}
                data={RAG_SAFETY_PII_ACTIONS.map((action) => ({ value: action, label: t(`pii.actions.${action}`) }))}
                value={stage.piiAction}
                onChange={(next) => patch(name, { piiAction: (next as RagSafetyStageFormValues['piiAction']) || 'redact' })}
                allowDeselect={false}
                disabled={!stage.piiPolicyKey}
              />
              <Select
                label={t('guardrail.label')}
                description={name === 'retrieval' ? t('guardrail.hint') : undefined}
                placeholder={guardrailsQuery.isPending && enabled ? t('loading') : t('guardrail.placeholder')}
                data={guardrails}
                value={stage.guardrailKey}
                onChange={(next) => patch(name, { guardrailKey: next || null })}
                clearable
                searchable
                error={guardrailsLoaded && !guardrailListed ? t('guardrail.missing', { key: stage.guardrailKey ?? '' }) : undefined}
                data-testid={`rag-safety-${name}-guardrail`}
              />
              {name === 'retrieval' ? (
                <Select
                  label={t('onViolation.label')}
                  data={[
                    { value: 'drop', label: t('onViolation.drop') },
                    { value: 'fail', label: t('onViolation.fail') },
                  ]}
                  value={stage.onViolation}
                  onChange={(next) => patch(name, { onViolation: next === 'fail' ? 'fail' : 'drop' })}
                  allowDeselect={false}
                  disabled={!stageIsOn(stage)}
                />
              ) : null}
            </SimpleGrid>
          </Stack>
        );
      })}
    </Stack>
  );
}
