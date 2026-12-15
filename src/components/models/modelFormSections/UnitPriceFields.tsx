/**
 * The prices of a model that is not billed only per token: per second of audio, per character, per page, per image,
 * and the picture tokens of a token-priced image model. Shown in the Pricing section of the model forms, for the
 * categories that have them.
 */

import { NumberInput, type NumberInputProps } from '@mantine/core';
import { FormField, FormRow } from '@/components/common/ui/FormShell';

export const UNIT_PRICE_KEYS = [
  'inputSecondPer1K',
  'outputSecondPer1K',
  'inputCharacterPer1M',
  'pagePer1K',
  'imagePer1K',
  'imageInputTokenPer1M',
  'imageOutputTokenPer1M',
] as const;
export type UnitPriceKey = (typeof UNIT_PRICE_KEYS)[number];

interface UnitPriceField {
  key: UnitPriceKey;
  label: string;
  placeholder: string;
  hint?: string;
}

const FIELDS: Readonly<Record<string, readonly UnitPriceField[]>> = {
  stt: [{ key: 'inputSecondPer1K', label: 'Audio input · per 1K seconds', placeholder: 'e.g., 6.00' }],
  tts: [
    { key: 'inputCharacterPer1M', label: 'Input · per 1M characters', placeholder: 'e.g., 15.00' },
    { key: 'outputSecondPer1K', label: 'Audio output · per 1K seconds', placeholder: 'e.g., 15.00' },
  ],
  image: [
    { key: 'imagePer1K', label: 'Images · per 1K', placeholder: 'e.g., 40.00', hint: 'For a model billed per picture' },
    {
      key: 'imageOutputTokenPer1M',
      label: 'Image output tokens · per 1M',
      placeholder: 'e.g., 30.00',
      hint: 'For a model billed per token. Blank = the output price',
    },
    {
      key: 'imageInputTokenPer1M',
      label: 'Image input tokens · per 1M',
      placeholder: 'e.g., 8.00',
      hint: 'Pictures sent to edit. Blank = the input price',
    },
  ],
  ocr: [{ key: 'pagePer1K', label: 'Pages · per 1K', placeholder: 'e.g., 1.50' }],
};

/** The unit prices a model of this category has (none for a chat, embedding, rerank or moderation model). */
export function unitPriceFieldsFor(category: string | undefined): readonly UnitPriceField[] {
  return (category && FIELDS[category]) || [];
}

interface UnitPriceFieldsProps {
  category: string | undefined;
  /** The input props of one price (`form.getInputProps('pricing.<key>')` or the form's own value/onChange pair). */
  inputProps: (key: UnitPriceKey) => Partial<NumberInputProps>;
}

export default function UnitPriceFields({ category, inputProps }: UnitPriceFieldsProps) {
  const fields = unitPriceFieldsFor(category);
  const rows: UnitPriceField[][] = [];
  for (let i = 0; i < fields.length; i += 2) rows.push(fields.slice(i, i + 2));
  return (
    <>
      {rows.map((row) => (
        <FormRow cols={2} key={row[0].key}>
          {row.map((field) => (
            <FormField key={field.key} label={field.label} optional {...(field.hint ? { hint: field.hint } : {})}>
              <NumberInput min={0} decimalScale={4} placeholder={field.placeholder} {...inputProps(field.key)} />
            </FormField>
          ))}
          {row.length === 1 ? (
            <FormField label=" " optional>
              <span />
            </FormField>
          ) : null}
        </FormRow>
      ))}
    </>
  );
}
