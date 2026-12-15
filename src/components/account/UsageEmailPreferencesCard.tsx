'use client';

import { useCallback, useEffect, useState } from 'react';
import { Button, Group, Paper, Select, Stack, Switch, Text, Title } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconMail } from '@tabler/icons-react';
import { ApiError, apiRequest } from '@/lib/api/client';
import { useTranslations } from '@/lib/i18n';

const PREFERENCES_URL = '/api/usage/emails/preferences';
const DEFAULT_LOCALE = 'default';

interface PreferencesView {
  alerts: boolean;
  weekly: boolean;
  monthly: boolean;
  locale: 'en' | 'tr' | null;
}

/**
 * The signed-in owner's or admin's own usage email choices (account page). Renders nothing for other roles and
 * where the API is absent (the community edition, a self-hosted deployment).
 */
export default function UsageEmailPreferencesCard() {
  const t = useTranslations('usageEmails');
  const [prefs, setPrefs] = useState<PreferencesView | null>(null);
  const [saved, setSaved] = useState<PreferencesView | null>(null);
  const [defaultLocale, setDefaultLocale] = useState<'en' | 'tr'>('en');
  const [hidden, setHidden] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    apiRequest<{ preferences: PreferencesView; defaultLocale: 'en' | 'tr' }>(PREFERENCES_URL, { signal: controller.signal })
      .then((data) => {
        setPrefs(data.preferences);
        setSaved(data.preferences);
        setDefaultLocale(data.defaultLocale);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        // 403 (not an owner or admin) and 404 (no usage emails here) are expected: no card.
        if (!(error instanceof ApiError) || (error.status !== 403 && error.status !== 404)) {
          notifications.show({ color: 'red', message: t('settings.loadFailed') });
        }
        setHidden(true);
      });
    return () => controller.abort();
  }, [t]);

  const dirty = prefs !== null && saved !== null && JSON.stringify(prefs) !== JSON.stringify(saved);

  const save = useCallback(async () => {
    if (!prefs) return;
    setSaving(true);
    try {
      const data = await apiRequest<{ preferences: PreferencesView }>(PREFERENCES_URL, {
        method: 'PUT',
        body: JSON.stringify({ alerts: prefs.alerts, weekly: prefs.weekly, monthly: prefs.monthly, locale: prefs.locale }),
      });
      setPrefs(data.preferences);
      setSaved(data.preferences);
      notifications.show({ color: 'teal', message: t('preferences.saved') });
    } catch {
      notifications.show({ color: 'red', message: t('preferences.saveFailed') });
    } finally {
      setSaving(false);
    }
  }, [prefs, t]);

  if (hidden || !prefs) return null;

  const set = <K extends keyof PreferencesView>(key: K, value: PreferencesView[K]) =>
    setPrefs((current) => (current ? { ...current, [key]: value } : current));

  return (
    <Paper withBorder radius="md" p="lg">
      <Stack gap="md">
        <Group gap="xs">
          <IconMail size={18} />
          <Title order={4}>{t('preferences.title')}</Title>
        </Group>
        <Text size="sm" c="dimmed">{t('preferences.description')}</Text>
        <Switch checked={prefs.alerts} onChange={(event) => set('alerts', event.currentTarget.checked)} label={t('preferences.alerts')} />
        <Switch checked={prefs.weekly} onChange={(event) => set('weekly', event.currentTarget.checked)} label={t('preferences.weekly')} />
        <Switch checked={prefs.monthly} onChange={(event) => set('monthly', event.currentTarget.checked)} label={t('preferences.monthly')} />
        <Select
          label={t('preferences.locale')}
          maw={320}
          data={[
            { value: DEFAULT_LOCALE, label: t('preferences.localeDefault', { locale: t(`locales.${defaultLocale}`) }) },
            { value: 'en', label: t('locales.en') },
            { value: 'tr', label: t('locales.tr') },
          ]}
          value={prefs.locale ?? DEFAULT_LOCALE}
          onChange={(value) => set('locale', value === 'en' || value === 'tr' ? value : null)}
          allowDeselect={false}
        />
        <Group justify="flex-end">
          <Button onClick={() => void save()} loading={saving} disabled={!dirty}>{t('preferences.save')}</Button>
        </Group>
      </Stack>
    </Paper>
  );
}
