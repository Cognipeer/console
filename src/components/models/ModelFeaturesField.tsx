'use client';

/**
 * "Where does this model differ from its provider?" — one control per feature of the model's category: Provider
 * default / Yes / No. Only an explicit value is stored (`modelFeatures.ts`).
 */

import { Select } from '@mantine/core';
import { FormRow } from '@/components/common/ui/FormShell';
import { useTranslations } from '@/lib/i18n';
import type { ModelFeatureKey, ModelFeatures } from '@/lib/services/models/modelCapabilities';
import { modelFeatureMessageId, withModelFeature } from './modelFeatures';

type Translate = (key: string, values?: Record<string, string | number>) => string;

/** What "Provider default" amounts to for a feature: "Provider default (yes)", "(not stated)". */
export function providerDefaultText(t: Translate, inherited: unknown): string {
  const said = typeof inherited === 'boolean' ? (inherited ? t('said.yes') : t('said.no')) : t('said.unknown');
  return t('providerDefault', { value: said });
}

export interface ModelFeaturesFieldProps {
  keys: ModelFeatureKey[];
  value: ModelFeatures;
  /** The provider's driver capabilities: what "Provider default" is. */
  providerFlags?: Record<string, unknown>;
  onChange: (next: ModelFeatures) => void;
}

export default function ModelFeaturesField({ keys, value, providerFlags, onChange }: ModelFeaturesFieldProps) {
  const t = useTranslations('modelWizard.fields.features');
  if (keys.length === 0) return null;

  return (
    <FormRow cols={2}>
      {keys.map((key) => {
        const id = modelFeatureMessageId(key);
        const label = t(`keys.${id}.label`);
        const description = t(`keys.${id}.description`);
        const own = value[key];
        const fallback = providerDefaultText(t, providerFlags?.[key]);

        return (
          <Select
            key={key}
            label={label}
            description={description}
            allowDeselect={false}
            data={[
              { value: 'default', label: fallback },
              { value: 'yes', label: t('choice.yes') },
              { value: 'no', label: t('choice.no') },
            ]}
            value={own === true ? 'yes' : own === false ? 'no' : 'default'}
            onChange={(next) =>
              onChange(withModelFeature(value, key, next === 'yes' ? true : next === 'no' ? false : undefined))
            }
          />
        );
      })}
    </FormRow>
  );
}
