'use client';

import { useCallback, useEffect, useState } from 'react';
import { Alert, Badge, Button, Group, List, Loader, Paper, Stack, Table, Text, Title } from '@mantine/core';
import { useLocale, useTranslations } from '@/lib/i18n';
import { fetchCreditRates, type CreditRate } from './creditsApi';
import { formatNumber, formatRate } from './format';

type Translate = ReturnType<typeof useTranslations>;
type TokenRate = Extract<CreditRate, { rule: 'tokens' }>;

/** One row of the "other services" table: a unit and what it costs. */
interface UnitRow {
  id: string;
  rate: CreditRate;
  unit: string;
  credits: number;
}

function rateName(rate: CreditRate, t: Translate): string {
  if (rate.service === 'search') return rate.name ?? t('prices.search');
  return rate.name ?? rate.key;
}

/** The rows priced per unit: embeddings per 1M tokens, the search per search, a per-call model per size tier. */
function unitRows(rates: CreditRate[], t: Translate, locale: string): UnitRow[] {
  const rows: UnitRow[] = [];
  for (const rate of rates) {
    if (rate.rule === 'per_million_tokens') {
      rows.push({ id: rate.key, rate, unit: t('prices.units.perMillionTokens'), credits: rate.perMillionTokens });
    } else if (rate.rule === 'per_minute') {
      const unit = t('prices.units.perAudioMinute', { minimum: formatNumber(rate.minimumPerCall, locale) });
      rows.push({ id: rate.key, rate, unit, credits: rate.perMinute });
    } else if (rate.rule === 'per_1k_characters') {
      const unit = t('prices.units.per1KCharacters', { minimum: formatNumber(rate.minimumPerCall, locale) });
      rows.push({ id: rate.key, rate, unit, credits: rate.per1KCharacters });
    } else if (rate.rule === 'per_page') {
      const unit = t('prices.units.perPage', { minimum: formatNumber(rate.minimumPerCall, locale) });
      rows.push({ id: rate.key, rate, unit, credits: rate.perPage });
    } else if (rate.rule === 'per_unit') {
      rows.push({ id: rate.key, rate, unit: t('prices.units.perSearch'), credits: rate.perUnit });
    } else if (rate.rule === 'per_call') {
      rate.tiers.forEach((tier, index) => {
        const tokens = formatNumber(tier.maxInputTokens, locale);
        const unit = tier.maxOutputTokens !== undefined
          ? t('prices.units.perCallUpToOutput', { tokens, output: formatNumber(tier.maxOutputTokens, locale) })
          : t('prices.units.perCallUpTo', { tokens });
        rows.push({ id: `${rate.key}#${index}`, rate, unit, credits: tier.credits });
      });
    }
  }
  return rows;
}

function NameCell({ rate, t }: { rate: CreditRate; t: Translate }) {
  return (
    <Group gap={6} wrap="nowrap">
      <Text size="sm" fw={500}>{rateName(rate, t)}</Text>
      {rate.deprecated ? <Badge size="xs" variant="light" color="orange">{t('prices.deprecated')}</Badge> : null}
    </Group>
  );
}

/**
 * The credit price list: what each model and the web search the workspace can use costs, exactly as calls are
 * charged (the server reads the same rates the charge uses). Credits only.
 */
export default function UsagePricesTab() {
  const t = useTranslations('usage');
  const locale = useLocale();
  const [rates, setRates] = useState<CreditRate[] | null>(null);
  const [error, setError] = useState(false);

  const load = useCallback(async () => {
    setError(false);
    try {
      setRates(await fetchCreditRates());
    } catch {
      setError(true);
      setRates([]);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const tokenRates = (rates ?? []).filter((rate): rate is TokenRate => rate.rule === 'tokens');
  const others = unitRows(rates ?? [], t, locale);

  return (
    <Stack gap="md">
      <Paper withBorder p="md" radius="md">
        <Stack gap="xs">
          <div>
            <Title order={4}>{t('prices.title')}</Title>
            <Text size="sm" c="dimmed">{t('prices.description')}</Text>
          </div>
          <Text size="sm" fw={600}>{t('prices.howTitle')}</Text>
          <List size="sm" spacing={4}>
            <List.Item>{t('prices.howTokens')}</List.Item>
            <List.Item>{t('prices.howCached')}</List.Item>
            <List.Item>{t('prices.howMinimum')}</List.Item>
            <List.Item>{t('prices.howOther')}</List.Item>
          </List>
        </Stack>
      </Paper>

      {error ? (
        <Alert color="red" title={t('prices.loadError')}>
          <Button variant="light" size="xs" onClick={() => void load()}>{t('retry')}</Button>
        </Alert>
      ) : null}

      {rates === null ? (
        <Group justify="center" py="md"><Loader size="sm" /></Group>
      ) : !error && tokenRates.length === 0 && others.length === 0 ? (
        <Text size="sm" c="dimmed">{t('prices.empty')}</Text>
      ) : null}

      {tokenRates.length > 0 ? (
        <Paper withBorder p="md" radius="md">
          <Stack gap="xs">
            <div>
              <Title order={5}>{t('prices.chatTitle')}</Title>
              <Text size="xs" c="dimmed">{t('prices.chatUnit')}</Text>
            </div>
            <Table.ScrollContainer minWidth={640}>
              <Table verticalSpacing="xs" fz="sm">
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>{t('prices.columns.model')}</Table.Th>
                    <Table.Th ta="right">{t('prices.columns.input')}</Table.Th>
                    <Table.Th ta="right">{t('prices.columns.cachedInput')}</Table.Th>
                    <Table.Th ta="right">{t('prices.columns.output')}</Table.Th>
                    <Table.Th ta="right">{t('prices.columns.minimum')}</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {tokenRates.map((rate) => (
                    <Table.Tr key={rate.key}>
                      <Table.Td><NameCell rate={rate} t={t} /></Table.Td>
                      <Table.Td ta="right">{formatRate(rate.inputPer1K, locale)}</Table.Td>
                      <Table.Td ta="right">{formatRate(rate.cachedInputPer1K, locale)}</Table.Td>
                      <Table.Td ta="right">{formatRate(rate.outputPer1K, locale)}</Table.Td>
                      <Table.Td ta="right">{formatRate(rate.minimumPerCall, locale)}</Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            </Table.ScrollContainer>
          </Stack>
        </Paper>
      ) : null}

      {others.length > 0 ? (
        <Paper withBorder p="md" radius="md">
          <Stack gap="xs">
            <Title order={5}>{t('prices.otherTitle')}</Title>
            <Table.ScrollContainer minWidth={480}>
              <Table verticalSpacing="xs" fz="sm">
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>{t('prices.columns.service')}</Table.Th>
                    <Table.Th>{t('prices.columns.unit')}</Table.Th>
                    <Table.Th ta="right">{t('prices.columns.credits')}</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {others.map((row) => (
                    <Table.Tr key={row.id}>
                      <Table.Td><NameCell rate={row.rate} t={t} /></Table.Td>
                      <Table.Td>{row.unit}</Table.Td>
                      <Table.Td ta="right">{formatRate(row.credits, locale)}</Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            </Table.ScrollContainer>
          </Stack>
        </Paper>
      ) : null}
    </Stack>
  );
}
