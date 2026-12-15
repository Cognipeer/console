import { Select } from '@mantine/core';
import { FormField, FormSection } from '@/components/common/ui/FormShell';
import { useTranslations } from '@/lib/i18n';
import { UPSTREAM_APIS, type UpstreamApi } from '@/lib/services/models/upstreamApi';

/** `default` = no choice saved: the model follows the default of its provider. */
export type UpstreamApiChoice = UpstreamApi | 'default';

interface UpstreamApiSectionProps {
  number: number;
  value: UpstreamApiChoice;
  /** What `default` means for the chosen provider (its driver, base URL and Azure api-version). */
  defaultApi: UpstreamApi;
  onChange: (next: UpstreamApiChoice) => void;
}

/**
 * Section "Upstream API": which OpenAI endpoint the console calls for this model. The first option is the
 * provider's default and says which API that is; picking Chat Completions or Responses saves the choice
 * for this model. Only rendered for the OpenAI-schema drivers (openai, azure, openai-compatible, together);
 * the gateway endpoints keep speaking their clients' wire format either way.
 */
export default function UpstreamApiSection({ number, value, defaultApi, onChange }: UpstreamApiSectionProps) {
  const t = useTranslations('modelUpstreamApi');
  const hintKey = value === 'default' ? (defaultApi === 'responses' ? 'defaultResponses' : 'defaultChat') : value;
  return (
    <FormSection number={number} title={t('title')} description={t('description')} done>
      <FormField label={t('label')} hint={t(`hint.${hintKey}`)}>
        <Select
          data={[
            { value: 'default', label: t(defaultApi === 'responses' ? 'option.defaultResponses' : 'option.defaultChat') },
            ...UPSTREAM_APIS.map((api) => ({ value: api, label: t(`option.${api}`) })),
          ]}
          value={value}
          allowDeselect={false}
          onChange={(next) => onChange(next === 'responses' ? 'responses' : next === 'chat' ? 'chat' : 'default')}
        />
      </FormField>
    </FormSection>
  );
}
