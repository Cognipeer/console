import { useId, type ReactNode } from 'react';
import { NumberInput, TextInput } from '@mantine/core';
import { FormField, FormRow, FormSection } from '@/components/common/ui/FormShell';
import CatalogPriceFill, { type CatalogFillMeta, type CatalogPricingFill } from '@/components/models/CatalogPriceFill';
import FieldWithAction from './FieldWithAction';
import { PRICING_SECTION_ID } from './promptCachingIds';
import type { FieldProps } from './types';

interface PricingSectionProps {
  number: number;
  done?: boolean;
  description: ReactNode;
  modelId: string;
  /** The model's category: "Fill from catalog" looks the model up among its category's prices. */
  category?: string;
  currencyProps: FieldProps;
  inputProps: FieldProps;
  outputProps: FieldProps;
  cachedProps: FieldProps;
  cacheWriteProps: FieldProps;
  onApplyCatalog: (
    pricing: CatalogPricingFill,
    /** Catalog match details, incl. its token limits (fill an empty context window / max output). */
    meta: CatalogFillMeta,
  ) => void;
  /** Category-specific price fields (per second / character / page / image). */
  children?: ReactNode;
}

/** Section "Pricing": per-unit prices used for accounting and routing. */
export default function PricingSection({
  number,
  done,
  description,
  modelId,
  category,
  currencyProps,
  inputProps,
  outputProps,
  cachedProps,
  cacheWriteProps,
  onApplyCatalog,
  children,
}: PricingSectionProps) {
  const inputPriceId = useId();
  return (
    <FormSection id={PRICING_SECTION_ID} number={number} title="Pricing" description={description} done={done}>
      <FormRow cols={2}>
        <FormField label="Currency">
          <TextInput placeholder="USD" {...currencyProps} />
        </FormField>
        {/* Not FormField's `action`: inside its <label> a click on the label text pressed "Fill from catalog". */}
        <FieldWithAction
          label="Input · per 1M tokens"
          htmlFor={inputPriceId}
          action={<CatalogPriceFill modelId={modelId} {...(category ? { category } : {})} onApply={onApplyCatalog} />}
        >
          <NumberInput id={inputPriceId} min={0} decimalScale={4} {...inputProps} />
        </FieldWithAction>
      </FormRow>
      <FormRow cols={2}>
        <FormField label="Output · per 1M tokens">
          <NumberInput min={0} decimalScale={4} {...outputProps} />
        </FormField>
        <FormField label="Cache read · per 1M tokens" optional hint="Blank = billed at the input price">
          <NumberInput min={0} decimalScale={4} {...cachedProps} />
        </FormField>
      </FormRow>
      <FormRow cols={2}>
        <FormField label="Cache write · per 1M tokens" optional hint="Blank = billed at the input price">
          <NumberInput min={0} decimalScale={4} {...cacheWriteProps} />
        </FormField>
      </FormRow>
      {children}
    </FormSection>
  );
}
