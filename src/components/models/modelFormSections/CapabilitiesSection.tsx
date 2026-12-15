import { FormField, FormRow, FormSection, ToggleList, ToggleRow } from '@/components/common/ui/FormShell';
import type { ModelInputModality } from '@/lib/services/models/modelCapabilities';
import ModelInputModalitiesField from '@/components/models/ModelInputModalitiesField';
import ModelFeaturesField, { type ModelFeaturesFieldProps } from '@/components/models/ModelFeaturesField';

interface Toggle {
  label: string;
  description?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}

interface CapabilitiesSectionProps {
  number: number;
  toolCalls: Toggle;
  reasoning: Toggle;
  structuredOutputs: Toggle;
  modalities: {
    label: string;
    hint?: string;
    value: ModelInputModality[] | null;
    inferred: ModelInputModality[];
    onChange: (next: ModelInputModality[] | null) => void;
  };
  /** Where this model differs from its provider (edit form; shown when its category has such features). */
  features?: ModelFeaturesFieldProps & { label: string; hint?: string };
}

/** Section "Capabilities": what the model supports (tools, reasoning, structured output, input types). */
export default function CapabilitiesSection({
  number,
  toolCalls,
  reasoning,
  structuredOutputs,
  modalities,
  features,
}: CapabilitiesSectionProps) {
  return (
    <FormSection
      number={number}
      title="Capabilities"
      description="What this model supports — determined by the provider but can be overridden."
    >
      <ToggleList>
        <ToggleRow {...toolCalls} />
        <ToggleRow {...reasoning} />
        <ToggleRow {...structuredOutputs} />
      </ToggleList>
      <FormRow cols={1}>
        <FormField label={modalities.label} hint={modalities.hint}>
          <ModelInputModalitiesField
            hideLabel
            value={modalities.value}
            inferred={modalities.inferred}
            onChange={modalities.onChange}
          />
        </FormField>
      </FormRow>
      {features && features.keys.length > 0 ? (
        <FormRow cols={1}>
          <FormField label={features.label} hint={features.hint}>
            <ModelFeaturesField
              keys={features.keys}
              value={features.value}
              providerFlags={features.providerFlags}
              onChange={features.onChange}
            />
          </FormField>
        </FormRow>
      ) : null}
    </FormSection>
  );
}
