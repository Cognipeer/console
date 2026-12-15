'use client';

/**
 * "Connected accounts": the MCP servers of the person's project that work with each person's own account, and the
 * person's own connection to each - Connect / Reconnect / Disconnect. Also where a sign-in lands (the callback sends
 * the browser here with `?server=&oauth=connected|error&code=`), where a "connect your account" link points
 * (`?server=`), and the page a sign-in popup starts from (`?connect=&popup=1`, see mcpOAuthPopup.ts).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Alert, Badge, Button, Group, Loader, Paper, Stack, Text } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconAlertTriangle, IconPlugConnected, IconPlugConnectedX } from '@tabler/icons-react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import PageContainer, { PageHeader } from '@/components/common/ui/PageContainer';
import { useConfirm } from '@/components/common/confirm';
import { requestJson } from '@/components/account/accountApi';
import { ACCOUNT_HREF } from '@/components/iam/links';
import { useTranslations } from '@/lib/i18n';
import { leaveForAuthorization, reportPopupOutcome } from './mcpOAuthPopup';

interface MyConnection {
  serverId: string;
  serverKey: string;
  serverName: string;
  personal: boolean;
  connection: {
    connected: boolean;
    status?: 'active' | 'needs_reauth';
    account?: { label?: string };
    expiresAt?: string;
    connectedAt?: string;
  };
}

const when = (value?: string) => (value ? new Date(value).toLocaleString() : '—');

async function startSignIn(serverId: string): Promise<string> {
  const data = await requestJson('POST', `/api/users/me/mcp-connections/${encodeURIComponent(serverId)}/connect`) as { authorizationUrl?: unknown };
  if (typeof data?.authorizationUrl !== 'string') throw new Error('No sign-in address');
  return data.authorizationUrl;
}

export default function McpMyConnections() {
  const t = useTranslations('mcpOAuth');
  const { confirmAction } = useConfirm();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [rows, setRows] = useState<MyConnection[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  /** This window is a sign-in popup that has finished: it says so instead of showing the page. */
  const [popupDone, setPopupDone] = useState<null | 'ok' | 'failed'>(null);
  const handled = useRef(false);
  const focus = searchParams?.get('server') ?? null;

  const load = useCallback(async () => {
    try {
      const data = await requestJson('GET', '/api/users/me/mcp-connections') as { connections?: MyConnection[] };
      setRows(Array.isArray(data?.connections) ? data.connections : []);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);

  // Arrival, once: a popup starting or finishing a sign-in, or the outcome of one shown and taken out of the address.
  useEffect(() => {
    if (handled.current) return;
    handled.current = true;
    const params = new URLSearchParams(searchParams?.toString() ?? '');
    const connect = params.get('connect');
    if (connect && params.get('popup') === '1') {
      void startSignIn(connect)
        .then((url) => leaveForAuthorization(connect, url))
        .catch((error: unknown) => {
          setPopupDone('failed');
          notifications.show({ color: 'red', title: t('mine.connectFailed'), message: error instanceof Error ? error.message : '' });
        });
      return;
    }
    if (reportPopupOutcome(params)) {
      setPopupDone(params.get('oauth') === 'connected' ? 'ok' : 'failed');
      window.setTimeout(() => window.close(), 600);
      return;
    }
    const outcome = params.get('oauth');
    if (outcome === 'connected') {
      notifications.show({ color: 'teal', message: t('callback.connected') });
    } else if (outcome) {
      const code = params.get('code') ?? 'oauth_failed';
      const known = t(`callback.codes.${code}`);
      notifications.show({
        color: 'red',
        title: t('callback.errorTitle'),
        message: known.startsWith('callback.codes.') ? t('callback.codes.oauth_failed') : known,
        autoClose: 10_000,
      });
    }
    if (outcome) {
      params.delete('oauth');
      params.delete('code');
      const rest = params.toString();
      router.replace(`${pathname}${rest ? `?${rest}` : ''}`);
    }
    void load();
    // Once per arrival.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const connect = async (row: MyConnection) => {
    setBusy(row.serverId);
    try {
      // The authorization server's page; the callback brings the browser back here.
      window.location.assign(await startSignIn(row.serverId));
    } catch (error) {
      notifications.show({ color: 'red', title: t('mine.connectFailed'), message: error instanceof Error ? error.message : '' });
      setBusy(null);
    }
  };

  const disconnect = (row: MyConnection) => confirmAction({
    title: t('mine.disconnectTitle', { name: row.serverName }),
    message: t('mine.disconnectMessage'),
    tone: 'danger',
    confirmLabel: t('mine.disconnect'),
    action: async () => {
      setBusy(row.serverId);
      try {
        const data = await requestJson('DELETE', `/api/users/me/mcp-connections/${encodeURIComponent(row.serverId)}`) as { revoked?: boolean };
        notifications.show({ color: 'teal', message: data?.revoked ? t('mine.disconnectedRevoked') : t('mine.disconnected') });
        await load();
      } finally {
        setBusy(null);
      }
    },
  });

  if (popupDone || (searchParams?.get('popup') === '1' && searchParams?.get('connect'))) {
    return (
      <Group justify="center" py="xl" role="status">
        {popupDone === 'ok' ? <Text>{t('mine.popupDone')}</Text>
          : popupDone === 'failed' ? <Text c="red">{t('mine.popupFailed')}</Text>
            : <Loader size="sm" />}
      </Group>
    );
  }

  return (
    <PageContainer>
      <PageHeader eyebrow={t('mine.eyebrow')} title={t('mine.title')} subtitle={t('mine.subtitle')} />
      {failed ? (
        <Alert color="red" icon={<IconAlertTriangle size={16} />} title={t('mine.loadFailed')}>
          <Button size="xs" variant="light" onClick={() => void load()}>{t('mine.retry')}</Button>
        </Alert>
      ) : !rows ? (
        <Group justify="center" py="xl" role="status"><Loader size="sm" /></Group>
      ) : (
        <Stack gap="md" maw={760}>
          {rows.length === 0 ? <Text c="dimmed">{t('mine.empty')}</Text> : null}
          {rows.map((row) => {
            const { connection } = row;
            const needsReauth = connection.connected && connection.status === 'needs_reauth';
            return (
              <Paper
                key={row.serverId}
                withBorder
                p="lg"
                radius="md"
                data-testid="my-mcp-connection"
                style={focus === row.serverId ? { borderColor: 'var(--mantine-color-blue-5)' } : undefined}
              >
                <Group justify="space-between" align="flex-start" wrap="wrap" gap="md">
                  <div style={{ flex: '1 1 320px', minWidth: 0 }}>
                    <Group gap="xs">
                      <Text fw={600}>{row.serverName}</Text>
                      {!connection.connected
                        ? <Badge color="gray" variant="light">{t('card.notConnected')}</Badge>
                        : needsReauth
                          ? <Badge color="orange" variant="light">{t('card.needsReauth')}</Badge>
                          : <Badge color="teal" variant="light">{t('card.connected')}</Badge>}
                    </Group>
                    {connection.connected ? (
                      <Text size="sm" c="dimmed" mt={4}>
                        {connection.account?.label ? `${t('card.connectedAs')}: ${connection.account.label} · ` : ''}
                        {t('card.expires')}: {when(connection.expiresAt)}
                      </Text>
                    ) : null}
                    {!row.personal ? <Text size="xs" c="dimmed" mt={4}>{t('mine.notInUse')}</Text> : null}
                  </div>
                  <Group gap="xs">
                    {row.personal ? (
                      <Button
                        size="xs"
                        variant={connection.connected && !needsReauth ? 'default' : 'filled'}
                        leftSection={<IconPlugConnected size={14} />}
                        loading={busy === row.serverId}
                        onClick={() => { void connect(row); }}
                      >
                        {connection.connected ? t('mine.reconnect') : t('mine.connect')}
                      </Button>
                    ) : null}
                    {connection.connected ? (
                      <Button
                        size="xs"
                        variant="subtle"
                        color="red"
                        leftSection={<IconPlugConnectedX size={14} />}
                        disabled={busy === row.serverId}
                        onClick={() => { void disconnect(row); }}
                      >
                        {t('mine.disconnect')}
                      </Button>
                    ) : null}
                  </Group>
                </Group>
              </Paper>
            );
          })}
          <Group>
            <Button component={Link} href={ACCOUNT_HREF} variant="subtle" size="xs">{t('mine.back')}</Button>
          </Group>
        </Stack>
      )}
    </PageContainer>
  );
}
