'use client';

/**
 * The OAuth connection of a remote MCP server on its page: who signed in, when the token ends and how it is renewed,
 * the last renewal error, and Connect / Reconnect / Disconnect / Test. Shows the outcome of a sign-in the
 * authorization server sent the browser back from (`?oauth=connected|error&code=`), once.
 *
 * Whose connection depends on the server's mode: the shared one (`tenant`), or on a server that uses each person's
 * own account the viewer's own (MCP Hub reads the tools with it). Such a server also lists the people's connections
 * (`McpOAuthPeopleCard`), and a "the person's own, else the shared one" server shows the shared one as a second card.
 */
import { useCallback, useEffect, useState } from 'react';
import { Alert, Badge, Button, Group, Paper, SimpleGrid, Text } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconAlertTriangle, IconKey, IconPlugConnected, IconPlugConnectedX, IconRefresh } from '@tabler/icons-react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useConfirm } from '@/components/common/confirm';
import { useTranslations } from '@/lib/i18n';
import McpOAuthPeopleCard from './McpOAuthPeopleCard';

type ConnectionMode = 'tenant' | 'user' | 'user_then_tenant';

interface ConnectionView {
  connected: boolean;
  ownerType: 'tenant' | 'user';
  /** The OAuth app the server signs in with; absent: none chosen yet. */
  app?: { id: string; name: string; automatic: boolean };
  status?: 'active' | 'needs_reauth';
  grant?: 'authorization_code' | 'client_credentials';
  account?: { label?: string; subject?: string; instanceUrl?: string };
  scopes?: string[];
  expiresAt?: string;
  expirySource?: 'expires_in' | 'jwt' | 'default';
  hasRefreshToken?: boolean;
  connectedAt?: string;
  lastRefreshedAt?: string;
  lastError?: { message: string; code?: string; at: string };
}

interface McpOAuthConnectionCardProps {
  serverId: string;
  serverName: string;
  /** After a connect or disconnect: the page reloads the server (its tools changed). */
  onChanged?: () => void;
  /** The shared connection of a "the person's own, else the shared one" server (`?owner=shared`). */
  shared?: boolean;
}

/** The words of the card for whose connection it is (`mcpOAuth.card.*`). */
function cardText(mode: ConnectionMode, shared: boolean) {
  if (shared) {
    return { title: 'sharedTitle', description: 'sharedDescription', notConnectedHelp: 'sharedNotConnectedHelp', disconnectMessage: 'disconnectMessage' };
  }
  if (mode === 'tenant') {
    return { title: 'title', description: 'description', notConnectedHelp: 'notConnectedHelp', disconnectMessage: 'disconnectMessage' };
  }
  return { title: 'ownTitle', description: 'ownDescription', notConnectedHelp: 'ownNotConnectedHelp', disconnectMessage: 'ownDisconnectMessage' };
}

const when = (value?: string) => (value ? new Date(value).toLocaleString() : '—');

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <Text size="xs" c="dimmed" tt="uppercase" fw={600}>{label}</Text>
      <Text size="sm" mt={4} style={{ wordBreak: 'break-word' }}>{children}</Text>
    </div>
  );
}

export default function McpOAuthConnectionCard({ serverId, serverName, onChanged, shared = false }: McpOAuthConnectionCardProps) {
  const t = useTranslations('mcpOAuth');
  const { confirmAction } = useConfirm();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [view, setView] = useState<ConnectionView | null>(null);
  const [mode, setMode] = useState<ConnectionMode>('tenant');
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState<'connect' | 'disconnect' | 'test' | null>(null);
  const owner = shared ? '?owner=shared' : '';

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/mcp/${serverId}/oauth/connection`, { cache: 'no-store' });
      if (!res.ok) throw new Error(String(res.status));
      const data = await res.json();
      if (!data.oauth) return;
      const found = (shared ? data.shared : data.connection) as ConnectionView | undefined;
      if (!found) return;
      setView(found);
      setMode(data.connectionMode === 'user' || data.connectionMode === 'user_then_tenant' ? data.connectionMode : 'tenant');
      setLoadFailed(false);
    } catch {
      setLoadFailed(true);
    }
  }, [serverId, shared]);

  useEffect(() => { void load(); }, [load]);

  // The outcome of a sign-in, once: shown, then taken out of the address (by the main card only).
  useEffect(() => {
    if (shared) return;
    const outcome = searchParams?.get('oauth');
    if (!outcome) return;
    if (outcome === 'connected') {
      notifications.show({ color: 'teal', message: t('callback.connected') });
    } else {
      const code = searchParams?.get('code') ?? 'oauth_failed';
      const known = t(`callback.codes.${code}`);
      notifications.show({
        color: 'red',
        title: t('callback.errorTitle'),
        message: known.startsWith('callback.codes.') ? t('callback.codes.oauth_failed') : known,
        autoClose: 10_000,
      });
    }
    const params = new URLSearchParams(searchParams?.toString() ?? '');
    params.delete('oauth');
    params.delete('code');
    const rest = params.toString();
    router.replace(`${pathname}${rest ? `?${rest}` : ''}`);
    // Once per arrival.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const connect = async () => {
    setBusy('connect');
    try {
      const res = await fetch(`/api/mcp/${serverId}/oauth/connect${owner}`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(typeof data.error === 'string' ? data.error : t('card.connectFailed'));
      if (typeof data.authorizationUrl === 'string') {
        // The authorization server's sign-in page; it sends the browser back to the callback.
        window.location.assign(data.authorizationUrl);
        return;
      }
      notifications.show({ color: 'teal', message: t('card.connectedNow') });
      await load();
      onChanged?.();
    } catch (error) {
      notifications.show({ color: 'red', title: t('card.connectFailed'), message: error instanceof Error ? error.message : '' });
    } finally {
      setBusy(null);
    }
  };

  const disconnect = () => confirmAction({
    title: t('card.disconnectTitle', { name: serverName }),
    message: t(`card.${cardText(mode, shared).disconnectMessage}`),
    tone: 'danger',
    confirmLabel: t('card.disconnectConfirm'),
    action: async () => {
      setBusy('disconnect');
      try {
        const res = await fetch(`/api/mcp/${serverId}/oauth/connection${owner}`, { method: 'DELETE' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(typeof data.error === 'string' ? data.error : '');
        notifications.show({ color: 'teal', message: data.revoked ? t('card.disconnectedRevoked') : t('card.disconnected') });
        await load();
        onChanged?.();
      } finally {
        setBusy(null);
      }
    },
  });

  const test = async () => {
    setBusy('test');
    try {
      const res = await fetch(`/api/mcp/${serverId}/oauth/test${owner}`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok) {
        notifications.show({ color: 'teal', message: t('card.testOk', { count: data.toolCount, ms: data.latencyMs }) });
      } else {
        notifications.show({ color: 'red', title: t('card.testFailed'), message: typeof (data.message ?? data.error) === 'string' ? (data.message ?? data.error) : '' });
      }
      await load();
    } catch (error) {
      // The request itself failed (offline, network): the same failure notice, never an unhandled rejection.
      notifications.show({ color: 'red', title: t('card.testFailed'), message: error instanceof Error ? error.message : '' });
    } finally {
      setBusy(null);
    }
  };

  if (loadFailed) {
    return <Alert color="red" variant="light" mb="md">{t('card.loadFailed')}</Alert>;
  }
  if (!view) return null;

  const needsReauth = view.connected && view.status === 'needs_reauth';
  const statusBadge = !view.connected
    ? <Badge color="gray" variant="light">{t('card.notConnected')}</Badge>
    : needsReauth
      ? <Badge color="orange" variant="light">{t('card.needsReauth')}</Badge>
      : <Badge color="teal" variant="light">{t('card.connected')}</Badge>;
  const renewal = view.grant === 'client_credentials'
    ? t('card.renewalClient')
    : view.hasRefreshToken ? t('card.renewalRefresh') : t('card.renewalNone');
  const text = cardText(mode, shared);
  const personal = !shared && mode !== 'tenant';

  return (
    <>
    <Paper withBorder p="md" radius="md" mb="md" data-testid={shared ? 'mcp-oauth-shared-card' : 'mcp-oauth-card'}>
      <Group justify="space-between" align="flex-start" mb="xs" wrap="nowrap">
        <div>
          <Group gap="xs">
            <IconKey size={16} />
            <Text fw={600}>{t(`card.${text.title}`)}</Text>
            {statusBadge}
            {personal ? <Badge color="violet" variant="outline">{t('card.personalBadge')}</Badge> : null}
          </Group>
          <Text size="xs" c="dimmed" mt={4}>{t(`card.${text.description}`)}</Text>
          {view.app ? (
            <Group gap={6} mt={4}>
              <Text size="xs" c="dimmed">{t('card.app', { name: view.app.name })}</Text>
              {view.app.automatic ? <Badge size="xs" variant="light" color="gray">{t('card.appAutomatic')}</Badge> : null}
            </Group>
          ) : null}
        </div>
        <Group gap="xs">
          {view.connected ? (
            <Button size="xs" variant="default" leftSection={<IconRefresh size={14} />} loading={busy === 'test'} onClick={() => { void test(); }}>
              {t('card.test')}
            </Button>
          ) : null}
          {view.app ? (
            <Button
              size="xs"
              variant={view.connected && !needsReauth ? 'default' : 'filled'}
              leftSection={<IconPlugConnected size={14} />}
              loading={busy === 'connect'}
              onClick={() => { void connect(); }}
            >
              {view.connected ? t('card.reconnect') : t('card.connect')}
            </Button>
          ) : null}
          {view.connected ? (
            <Button size="xs" variant="subtle" color="red" leftSection={<IconPlugConnectedX size={14} />} loading={busy === 'disconnect'} onClick={() => { void disconnect(); }}>
              {t('card.disconnect')}
            </Button>
          ) : null}
        </Group>
      </Group>

      {!view.app ? (
        <Alert color="orange" variant="light" icon={<IconAlertTriangle size={16} />}>{t('card.noApp')}</Alert>
      ) : !view.connected ? (
        <Text size="sm" c="dimmed">{t(`card.${text.notConnectedHelp}`)}</Text>
      ) : (
        <>
          {needsReauth ? (
            <Alert color="orange" variant="light" icon={<IconAlertTriangle size={16} />} mb="sm">
              {t('card.needsReauthHelp')}
            </Alert>
          ) : null}
          <SimpleGrid cols={{ base: 1, sm: 2, md: 3 }} spacing="md" mt="sm">
            {view.account?.label ? <Field label={t('card.connectedAs')}>{view.account.label}</Field> : null}
            {view.account?.instanceUrl ? <Field label={t('card.instance')}>{view.account.instanceUrl}</Field> : null}
            {view.scopes?.length ? <Field label={t('card.scopes')}>{view.scopes.join(' ')}</Field> : null}
            <Field label={t('card.expires')}>
              {view.expiresAt
                ? `${when(view.expiresAt)}${view.expirySource === 'default' ? ` ${t('card.expiresDefault')}` : ''}`
                : t('card.expiresUnknown')}
            </Field>
            <Field label={t('card.renewal')}>{renewal}</Field>
            <Field label={t('card.connectedAt')}>{when(view.connectedAt)}</Field>
            {view.lastRefreshedAt ? <Field label={t('card.lastRefreshed')}>{when(view.lastRefreshedAt)}</Field> : null}
          </SimpleGrid>
          {view.lastError ? (
            <Text size="xs" c="red" mt="sm">
              {t('card.lastError')}: {view.lastError.message} ({when(view.lastError.at)})
            </Text>
          ) : null}
        </>
      )}
      <Text size="xs" c="dimmed" mt="sm">{t(personal ? 'card.ownAdminNote' : 'card.adminOnly')}</Text>
    </Paper>
    {!shared && mode === 'user_then_tenant' ? (
      <McpOAuthConnectionCard serverId={serverId} serverName={serverName} onChanged={onChanged} shared />
    ) : null}
    {personal ? <McpOAuthPeopleCard serverId={serverId} serverName={serverName} /> : null}
    </>
  );
}
