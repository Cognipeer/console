'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button, Group, Paper, Select, Stack, Switch, Text, Title } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconMail } from '@tabler/icons-react';
import { ApiError, apiRequest } from '@/lib/api/client';
import { useTranslations } from '@/lib/i18n';

const SETTINGS_URL = '/api/usage/emails/settings';

export interface UsageEmailSettingsView {
  alerts: boolean;
  weekly: boolean;
  monthly: boolean;
  timeZone: string;
  locale: 'en' | 'tr';
}

/** The zones the browser knows, with UTC first; the saved zone is kept even when the list lacks it. */
export function timeZoneOptions(current: string): string[] {
  let zones: string[] = [];
  try {
    const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
    zones = intl.supportedValuesOf ? intl.supportedValuesOf('timeZone') : [];
  } catch {
    zones = [];
  }
  const all = new Set<string>(['UTC', ...zones]);
  if (current) all.add(current);
  return [...all];
}

/**
 * The workspace's usage email switches, time zone and default language (owners and admins; the usage page). Renders
 * nothing where the API is absent (the community edition, a self-hosted deployment).
 */
export default function UsageEmailsCard() {
  const t = useTranslations('usageEmails');
  const [settings, setSettings] = useState<UsageEmailSettingsView | null>(null);
  const [saved, setSaved] = useState<UsageEmailSettingsView | null>(null);
  const [hidden, setHidden] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    apiRequest<{ settings: UsageEmailSettingsView }>(SETTINGS_URL, { signal: controller.signal })
      .then((data) => {
        setSettings(data.settings);
        setSaved(data.settings);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && (error.status === 404 || error.status === 403)) {
          setHidden(true);
          return;
        }
        notifications.show({ color: 'red', message: t('settings.loadFailed') });
        setHidden(true);
      });
    return () => controller.abort();
  }, [t]);

  const zones = useMemo(() => timeZoneOptions(settings?.timeZone ?? 'UTC').map((zone) => ({ value: zone, label: zone })), [settings?.timeZone]);
  const dirty = settings !== null && saved !== null && JSON.stringify(settings) !== JSON.stringify(saved);

  const save = useCallback(async () => {
    if (!settings) return;
    setSaving(true);
    try {
      const data = await apiRequest<{ settings: UsageEmailSettingsView }>(SETTINGS_URL, {
        method: 'PUT',
        body: JSON.stringify({
          alerts: settings.alerts,
          weekly: settings.weekly,
          monthly: settings.monthly,
          timeZone: settings.timeZone,
          locale: settings.locale,
        }),
      });
      setSettings(data.settings);
      setSaved(data.settings);
      notifications.show({ color: 'teal', message: t('settings.saved') });
    } catch {
      notifications.show({ color: 'red', message: t('settings.saveFailed') });
    } finally {
      setSaving(false);
    }
  }, [settings, t]);

  if (hidden || !settings) return null;

  const set = <K extends keyof UsageEmailSettingsView>(key: K, value: UsageEmailSettingsView[K]) =>
    setSettings((current) => (current ? { ...current, [key]: value } : current));

  return (
    <Paper withBorder radius="md" p="lg" mt="lg">
      <Stack gap="md">
        <Group gap="xs">
          <IconMail size={18} />
          <Title order={4}>{t('settings.title')}</Title>
        </Group>
        <Text size="sm" c="dimmed">{t('settings.description')}</Text>
        <Switch
          checked={settings.alerts}
          onChange={(event) => set('alerts', event.currentTarget.checked)}
          label={t('settings.alerts')}
          description={t('settings.alertsHint')}
        />
        <Switch
          checked={settings.weekly}
          onChange={(event) => set('weekly', event.currentTarget.checked)}
          label={t('settings.weekly')}
          description={t('settings.weeklyHint')}
        />
        <Switch
          checked={settings.monthly}
          onChange={(event) => set('monthly', event.currentTarget.checked)}
          label={t('settings.monthly')}
          description={t('settings.monthlyHint')}
        />
        <Group grow align="flex-start">
          <Select
            label={t('settings.timeZone')}
            description={t('settings.timeZoneHint')}
            data={zones}
            value={settings.timeZone}
            onChange={(value) => value && set('timeZone', value)}
            searchable
            allowDeselect={false}
          />
          <Select
            label={t('settings.locale')}
            description={t('settings.localeHint')}
            data={[{ value: 'en', label: t('locales.en') }, { value: 'tr', label: t('locales.tr') }]}
            value={settings.locale}
            onChange={(value) => (value === 'en' || value === 'tr') && set('locale', value)}
            allowDeselect={false}
          />
        </Group>
        <Group justify="flex-end">
          <Button onClick={() => void save()} loading={saving} disabled={!dirty}>{t('settings.save')}</Button>
        </Group>
      </Stack>
    </Paper>
  );
}
