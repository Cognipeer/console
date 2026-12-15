'use client';

import { useEffect, useState } from 'react';
import { ActionIcon, Button, Center, CopyButton, Group, Stack, Text, ThemeIcon } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconAlertTriangle, IconCheck, IconCopy, IconLifebuoy, IconRefresh } from '@tabler/icons-react';
import { isApiError } from '@/lib/api/client';
import { useLocale, useTranslations } from '@/lib/i18n';
import { isSupportAvailable, openSupport } from '@/lib/support/openSupport';

type DashboardErrorProps = {
  error: Error & { digest?: string };
  reset: () => void;
};

export default function DashboardError({ error, reset }: DashboardErrorProps) {
  const t = useTranslations('help');
  const locale = useLocale();
  const [supportEnabled, setSupportEnabled] = useState(false);
  const [reporting, setReporting] = useState(false);

  // What Support or an administrator can look up: the request id of a failed API call, else Next's digest of a
  // server-side render error.
  const requestId = isApiError(error) ? error.requestId : undefined;
  const reference = requestId ?? error.digest;

  useEffect(() => {
    let active = true;
    void isSupportAvailable().then((enabled) => {
      if (active) setSupportEnabled(enabled);
    });
    return () => {
      active = false;
    };
  }, []);

  const reportToSupport = async () => {
    setReporting(true);
    try {
      const opened = await openSupport(locale === 'tr' ? 'tr' : 'en', {
        summary: error.message || 'Cognipeer dashboard error',
        category: 'dashboard_error',
        requestId,
        error: {
          name: error.name,
          message: error.message,
          stack: error.stack,
          digest: error.digest,
        },
      });
      if (!opened) notifications.show({ message: t('errorPage.reportFailed'), color: 'red' });
    } catch {
      // The support handoff is best-effort; a failure must not surface as an unhandled rejection.
    } finally {
      setReporting(false);
    }
  };

  return (
    <Center mih={360} px="md">
      <Stack gap="sm" align="center" maw={420} ta="center">
        <ThemeIcon size={52} radius="xl" variant="light" color="red">
          <IconAlertTriangle size={24} stroke={1.7} />
        </ThemeIcon>
        <Stack gap={4}>
          <Text fw={600}>{t('errorPage.title')}</Text>
          <Text size="sm" c="dimmed">
            {supportEnabled ? t('errorPage.body') : t('errorPage.bodyNoSupport')}
          </Text>
        </Stack>
        {reference ? (
          <Group gap={4} wrap="nowrap" justify="center" data-testid="dashboard-error-reference">
            <Text
              component="span"
              size="xs"
              c="dimmed"
              ff="monospace"
              style={{ userSelect: 'text', wordBreak: 'break-all' }}
            >
              {t('reference')}: {reference}
            </Text>
            <CopyButton value={reference} timeout={1500}>
              {({ copied, copy }) => (
                <ActionIcon
                  variant="subtle"
                  color={copied ? 'teal' : 'gray'}
                  size="sm"
                  onClick={copy}
                  aria-label={copied ? t('copied') : t('copyReference')}
                  title={copied ? t('copied') : t('copyReference')}
                >
                  {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
                </ActionIcon>
              )}
            </CopyButton>
          </Group>
        ) : null}
        <Group gap="xs">
          <Button leftSection={<IconRefresh size={16} />} variant="light" onClick={reset}>
            {t('errorPage.retry')}
          </Button>
          {supportEnabled ? (
            <Button
              leftSection={<IconLifebuoy size={16} />}
              variant="subtle"
              loading={reporting}
              onClick={() => void reportToSupport()}
            >
              {t('errorPage.report')}
            </Button>
          ) : null}
        </Group>
      </Stack>
    </Center>
  );
}
