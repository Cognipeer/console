'use client';

/**
 * Model Hub's side of personal-device models (provider driver `device`), community code: the read-only notice
 * ("Manage in Personal Devices"), and the "Served by" column / filter / attempts of the model's Logs tab. A device model
 * is published by the enterprise Personal Devices module; here it is only shown, so this file imports the seam's types
 * (`@/enterprise/device-models`) and nothing else from the module.
 */
import Link from 'next/link';
import { Alert, Button, Stack, Text } from '@mantine/core';
import { IconDeviceLaptop } from '@tabler/icons-react';
// Types only: the seam file loads `node:async_hooks`, which a browser bundle must not pull in.
import type { ServedAttempt, ServedInfo } from '@/enterprise/device-models';
import { useTranslations } from '@/lib/i18n';

/** The provider driver of every model the Personal Devices module publishes (`DEVICE_MODEL_DRIVER` of the seam). */
const DEVICE_MODEL_DRIVER = 'device';

/** Where a device model is managed. */
export const PERSONAL_DEVICE_MODELS_HREF = '/dashboard/device-models/models';

/** A model or provider published by Personal Devices: read-only here. */
export function isDeviceManaged(driver: string | undefined | null): boolean {
  return driver === DEVICE_MODEL_DRIVER;
}

/** The fields of a usage-log row this file reads. */
export interface ServedLogFields {
  served?: ServedInfo;
  servedFor?: string;
  /** The model the row was written for (a fallback row carries the fallback model's key). */
  modelKey?: string;
}

export type ServedFilter = 'all' | 'device' | 'fallback';

/** The Logs tab's "Served by" filter: rows answered by a device, rows answered by the fallback model, or all. */
export function matchesServedFilter(log: ServedLogFields, filter: ServedFilter): boolean {
  if (filter === 'all') return true;
  const route = log.served?.route ?? (log.servedFor ? 'fallback' : undefined);
  return route === filter;
}

export type ServedKind = 'device' | 'fallback' | 'none';

/** What a row's "Served by" cell says, before translation: the kind, the device or fallback model, the reason. */
export function describeServed(log: ServedLogFields): { kind: ServedKind; device?: string; model?: string; reason?: string; attempts: number } {
  const served = log.served;
  if (!served && !log.servedFor) return { kind: 'none', attempts: 0 };
  const attempts = served?.attempts?.length ?? 0;
  if (served?.route === 'device') return { kind: 'device', device: served.deviceName ?? served.deviceId, attempts };
  return { kind: 'fallback', model: log.modelKey, reason: served?.reason, attempts };
}

type Translate = ReturnType<typeof useTranslations>;

function reasonText(reason: string | undefined, t: Translate): string | undefined {
  if (!reason) return undefined;
  const key = `device.reasons.${reason}`;
  const text = t(key);
  return text === `modelDetail.${key}` ? reason : text;
}

/** The text of the cell: the device's name, or "Fallback: <model> · <reason>". */
export function servedText(log: ServedLogFields, t: Translate): string {
  const d = describeServed(log);
  if (d.kind === 'none') return '—';
  if (d.kind === 'device') {
    const base = d.device ?? t('device.unknownDevice');
    return d.attempts > 1 ? `${base} · ${t('device.retried')}` : base;
  }
  const label = d.model ? t('device.fallbackModel', { model: d.model }) : t('device.fallback');
  const reason = reasonText(d.reason, t);
  return reason ? `${label} · ${reason}` : label;
}

/** The "Served by" cell of a log row. */
export function ServedCell({ log }: { log: ServedLogFields }) {
  const t = useTranslations('modelDetail');
  const d = describeServed(log);
  return (
    <span data-testid="served-cell" data-kind={d.kind} className={d.kind === 'none' ? 'ds-faint' : undefined}>
      {servedText(log, t)}
    </span>
  );
}

function attemptOutcome(a: ServedAttempt, t: Translate): string {
  const outcome = t(`device.outcome.${a.outcome}`);
  const phase = a.phase ? t(`device.phase.${a.phase}`) : undefined;
  return [outcome, phase && phase !== `modelDetail.device.phase.${a.phase}` ? phase : undefined, a.code].filter(Boolean).join(' · ');
}

/** The tries that did not answer, for the row's detail modal. */
export function ServedAttempts({ log }: { log: ServedLogFields }) {
  const t = useTranslations('modelDetail');
  const attempts = log.served?.attempts ?? [];
  if (attempts.length === 0) return null;
  return (
    <Stack gap={2} data-testid="served-attempts">
      <Text size="sm" fw={600}>{t('device.attempts')}</Text>
      <ol style={{ margin: 0, paddingLeft: 18 }}>
        {attempts.map((a, i) => (
          <li key={`${a.deviceId ?? 'x'}-${i}`}>
            <Text size="sm" component="span">
              {a.deviceName ?? a.deviceId ?? t('device.unknownDevice')}: {attemptOutcome(a, t)}
              {a.ms !== undefined ? ` · ${(a.ms / 1000).toFixed(1)} s` : ''}
            </Text>
          </li>
        ))}
      </ol>
    </Stack>
  );
}

/** The notice on a device model's or provider's page: read-only, with the link to where it is managed. */
export function DeviceManagedNotice({ kind = 'model', href = PERSONAL_DEVICE_MODELS_HREF }: { kind?: 'model' | 'provider'; href?: string }) {
  const t = useTranslations('modelDetail');
  return (
    <Alert variant="light" color="blue" icon={<IconDeviceLaptop size={16} />} title={t('device.managedTitle')} mb="md" data-testid="device-managed-notice">
      <Stack gap="xs" align="flex-start">
        <Text size="sm">{t(kind === 'provider' ? 'device.managedProvider' : 'device.managedMessage')}</Text>
        <Button component={Link} href={href} size="xs" variant="default">{t('device.manage')}</Button>
      </Stack>
    </Alert>
  );
}
