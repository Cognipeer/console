'use client';

/**
 * One OAuth app: its client (never the secret, only its last characters), where its tokens may go, who may use it,
 * and its connections. An administrator connects it for the workspace or a project here; the provider sends the
 * browser back to this page with the outcome in `?oauth=`.
 */
import { useEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Alert, Badge, Button, Group, Menu } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconAlertTriangle, IconChevronDown, IconEdit, IconKey, IconPlugConnected, IconTrash, IconUnlink } from '@tabler/icons-react';
import { useQueryClient } from '@tanstack/react-query';
import DataGrid, { type DataGridColumn } from '@/components/common/ui/DataGrid';
import DetailShell from '@/components/common/ui/DetailShell';
import StatusBadge from '@/components/common/ui/StatusBadge';
import { useConfirm } from '@/components/common/confirm';
import {
  oauthAppsApi,
  oauthAppsKeys,
  useOAuthApp,
  useOAuthConnections,
  useOAuthProviders,
  type OAuthApp,
  type OAuthConnection,
} from '@/lib/api/queries/oauthApps';
import { useLocale, useTranslations } from '@/lib/i18n';
import OAuthAppForm from './OAuthAppForm';
import { ConnectProjectForm, RotateSecretForm } from './OAuthAppActions';
import { AppWarnings, CopyValue, OAUTH_NS, formatDate, formatDateTime, useErrorText } from './shared';

const CODE = /^[a-z0-9_]{1,64}$/;

function Facts({ rows }: { rows: Array<{ label: string; value: React.ReactNode }> }) {
  return (
    <dl style={{ display: 'grid', gridTemplateColumns: 'minmax(140px, 220px) 1fr', gap: '8px 16px', margin: 0, fontSize: 13 }}>
      {rows.map((row) => (
        <div key={row.label} style={{ display: 'contents' }}>
          <dt className="ds-muted">{row.label}</dt>
          <dd style={{ margin: 0, minWidth: 0 }}>{row.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="ds-card" style={{ padding: 16, marginBottom: 16 }}>
      <h2 className="ds-h3" style={{ margin: '0 0 12px', fontSize: 14 }}>{title}</h2>
      {children}
    </section>
  );
}

export default function OAuthAppDetail({ id }: { id: string }) {
  const t = useTranslations(OAUTH_NS);
  const locale = useLocale();
  const router = useRouter();
  const search = useSearchParams();
  const queryClient = useQueryClient();
  const errorText = useErrorText();
  const { confirm } = useConfirm();
  const appQuery = useOAuthApp(id);
  const connections = useOAuthConnections(id);
  const providers = useOAuthProviders();
  const [form, setForm] = useState<'edit' | 'rotate' | 'project' | null>(null);
  const [busy, setBusy] = useState(false);
  const shown = useRef(false);

  const refresh = () => void queryClient.invalidateQueries({ queryKey: oauthAppsKeys.all });

  // The outcome of a sign-in the provider sent the browser back with: said once, then taken out of the address.
  useEffect(() => {
    if (shown.current || !search) return;
    const outcome = search.get('oauth');
    if (outcome !== 'connected' && outcome !== 'error') return;
    shown.current = true;
    const code = search.get('code');
    if (outcome === 'connected') notifications.show({ color: 'teal', title: t('notify.connected'), message: appQuery.data?.name ?? '' });
    else notifications.show({ color: 'red', title: t('notify.connectFailed'), message: errorText(null, code && CODE.test(code) ? code : undefined) });
    router.replace(`/dashboard/oauth-apps/${encodeURIComponent(id)}`);
  }, [search, router, id, t, errorText, appQuery.data?.name]);

  const app = appQuery.data;
  if (appQuery.isError) {
    return (
      <DetailShell backHref="/dashboard/oauth-apps" backLabel={t('actions.back')} title={t('title')}>
        <Alert color="red" variant="light" icon={<IconAlertTriangle size={16} aria-hidden />}>{t('detail.notFound')}</Alert>
      </DetailShell>
    );
  }
  if (!app) {
    return <DetailShell backHref="/dashboard/oauth-apps" backLabel={t('actions.back')} title="…"><div /></DetailShell>;
  }

  const connectWorkspace = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const result = await oauthAppsApi.connect(app.id, app.grants.includes('authorization_code') ? {} : { grant: 'client_credentials' });
      if (result.authorizationUrl) {
        window.location.assign(result.authorizationUrl);
        return;
      }
      notifications.show({ color: 'teal', title: t('notify.connected'), message: app.name });
      refresh();
    } catch (error) {
      notifications.show({ color: 'red', title: t('notify.connectFailed'), message: errorText(error) });
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    const inUse = app.connections.total > 0;
    const ok = await confirm({
      title: t('confirm.deleteTitle', { name: app.name }),
      message: inUse ? t('confirm.deleteInUse', { count: app.connections.total, key: app.key }) : t('confirm.deleteMessage'),
      confirmLabel: t('confirm.deleteConfirm'),
      cancelLabel: t('confirm.cancel'),
      tone: 'danger',
      ...(inUse ? { requireTypedText: app.key } : {}),
    });
    if (!ok) return;
    try {
      await oauthAppsApi.remove(app.id, inUse ? app.key : undefined);
      notifications.show({ color: 'teal', title: t('notify.deleted'), message: app.name });
      refresh();
      router.push('/dashboard/oauth-apps');
    } catch (error) {
      notifications.show({ color: 'red', title: t('errors.save'), message: errorText(error) });
    }
  };

  const disconnect = async (connection: OAuthConnection) => {
    const ok = await confirm({
      title: t('confirm.disconnectTitle'),
      message: t('confirm.disconnectMessage'),
      confirmLabel: t('confirm.disconnectConfirm'),
      cancelLabel: t('confirm.cancel'),
      tone: 'danger',
    });
    if (!ok) return;
    try {
      const { revoked } = await oauthAppsApi.disconnect(app.id, connection.id);
      notifications.show({ color: 'teal', title: t('notify.disconnected'), message: revoked ? t('notify.revokedNote') : app.name });
      refresh();
    } catch (error) {
      notifications.show({ color: 'red', title: t('errors.save'), message: errorText(error) });
    }
  };

  const ownerText = (c: OAuthConnection) => {
    if (c.ownerType === 'tenant') return t('detail.ownerTenant');
    const name = c.ownerLabel ?? c.ownerId;
    return c.ownerType === 'project' ? t('detail.ownerProject', { name }) : t('detail.ownerUser', { name });
  };

  const connectionColumns: DataGridColumn<OAuthConnection>[] = [
    { key: 'owner', label: t('detail.owner'), render: (c) => ownerText(c) },
    { key: 'account', label: t('detail.account'), render: (c) => c.account?.label ?? (c.hint ? `…${c.hint}` : '—') },
    {
      key: 'state',
      label: t('detail.state'),
      render: (c) => (
        !c.current
          ? <Badge size="sm" color="gray" variant="light">{t('detail.stale')}</Badge>
          : c.status === 'needs_reauth'
            ? <Badge size="sm" color="orange" variant="light">{t('detail.needsReauth')}</Badge>
            : <Badge size="sm" color="teal" variant="light">{t('detail.ok')}</Badge>
      ),
    },
    { key: 'connected', label: t('detail.connectedAt'), render: (c) => formatDateTime(c.connectedAt, locale) },
    { key: 'expires', label: t('detail.expires'), render: (c) => formatDateTime(c.expiresAt, locale) },
  ];

  const hasProjects = app.usage.consumers.length > 0;

  return (
    <DetailShell
      backHref="/dashboard/oauth-apps"
      backLabel={t('actions.back')}
      icon={<IconKey size={18} aria-hidden />}
      title={app.name}
      meta={(
        <Group gap={8} wrap="wrap">
          <span className="ds-muted">{app.providerName}</span>
          <span className="ds-muted ds-mono">{app.key}</span>
          <StatusBadge status={app.status === 'active' ? 'active' : 'disabled'} label={t(`status.${app.status}`)} />
          <AppWarnings app={app} />
        </Group>
      )}
      actions={(
        <Group gap="xs">
          <Menu position="bottom-end" withinPortal>
            <Menu.Target>
              <Button size="xs" color="teal" leftSection={<IconPlugConnected size={13} aria-hidden />} rightSection={<IconChevronDown size={12} aria-hidden />} loading={busy} disabled={app.status !== 'active'}>
                {t('actions.connectNow')}
              </Button>
            </Menu.Target>
            <Menu.Dropdown>
              <Menu.Item onClick={() => void connectWorkspace()}>{t('actions.connectWorkspace')}</Menu.Item>
              {hasProjects ? <Menu.Item onClick={() => setForm('project')}>{t('actions.connectProject')}</Menu.Item> : null}
            </Menu.Dropdown>
          </Menu>
          <Button size="xs" variant="default" leftSection={<IconEdit size={13} aria-hidden />} onClick={() => setForm('edit')} disabled={!providers.data}>
            {t('actions.edit')}
          </Button>
          {app.clientAuth !== 'none' && app.registration !== 'deployment' ? (
            <Button size="xs" variant="default" leftSection={<IconKey size={13} aria-hidden />} onClick={() => setForm('rotate')}>
              {t('actions.rotate')}
            </Button>
          ) : null}
          {/* The deployment's app comes back at the next listing: a workspace turns it off instead. */}
          {app.registration !== 'deployment' ? (
            <Button size="xs" variant="default" color="red" leftSection={<IconTrash size={13} aria-hidden />} onClick={() => void remove()}>
              {t('actions.delete')}
            </Button>
          ) : null}
        </Group>
      )}
    >
      {app.description ? <p className="ds-muted" style={{ marginTop: 0 }}>{app.description}</p> : null}

      <Section title={t('detail.client')}>
        <Facts
          rows={[
            { label: t('detail.clientId'), value: <code className="ds-mono" style={{ fontSize: 12 }}>{app.clientId}</code> },
            {
              label: t('table.secret'),
              value: app.clientAuth === 'none'
                ? t('secret.none')
                : app.registration === 'deployment'
                  ? t('secret.deployment')
                  : (
                  <span>
                    {app.secretHint ? t('secret.stored', { hint: app.secretHint }) : '—'}
                    {app.secretExpiresAt ? <span className="ds-muted"> · {t('secret.endsOn', { date: formatDate(app.secretExpiresAt, locale) })}</span> : null}
                  </span>
                ),
            },
            {
              label: t('detail.redirectUri'),
              value: (
                <div>
                  <CopyValue value={app.redirectUri} label={t('detail.redirectUri')} />
                  <div className="ds-muted" style={{ fontSize: 12 }}>{t('detail.redirectHint')}</div>
                </div>
              ),
            },
            { label: t('detail.grants'), value: app.grants.map((g) => t(`grants.${g}`)).join(', ') },
            { label: t('detail.pkce'), value: app.pkce ? t('detail.yes') : t('detail.no') },
            {
              label: t('detail.endpoints'),
              value: (
                <div className="ds-mono" style={{ fontSize: 12, wordBreak: 'break-all' }}>
                  {(['authorization', 'token', 'revocation'] as const).filter((kind) => app.endpoints[kind]).map((kind) => (
                    // A server may answer two of them at one address (Linear revokes at its token endpoint): keyed by kind.
                    <div key={kind}>
                      <span className="ds-muted">{t(`form.${kind}`)}: </span>
                      {app.endpoints[kind]}
                    </div>
                  ))}
                </div>
              ),
            },
          ]}
        />
      </Section>

      <Section title={t('detail.access')}>
        <Facts
          rows={[
            { label: t('detail.scopes'), value: app.allowedScopes === null ? t('detail.anyScope') : app.allowedScopes.join(' ') || '—' },
            { label: t('detail.hosts'), value: <span className="ds-mono" style={{ fontSize: 12 }}>{app.allowedHosts.join(', ')}</span> },
            {
              label: t('detail.usage'),
              value: `${app.usage.consumers.map((c) => t(`consumers.${c}`)).join(', ') || '—'} · ${
                app.usage.projects === 'all' ? t('detail.projectsAll') : t('detail.projectsSome', { count: app.usage.projects.length })
              }`,
            },
          ]}
        />
      </Section>

      <h2 className="ds-h3" style={{ fontSize: 14, margin: '8px 0' }}>{t('detail.connections')}</h2>
      <DataGrid<OAuthConnection>
        records={connections.data ?? []}
        loading={connections.isLoading}
        rowKey={(c) => c.id}
        columns={connectionColumns}
        onRefresh={() => void connections.refetch()}
        refreshing={connections.isFetching}
        empty={{ icon: <IconPlugConnected size={20} aria-hidden />, title: t('detail.connectionsEmpty') }}
        rowActions={(c) => [
          { id: 'disconnect', label: t('actions.disconnect'), icon: <IconUnlink size={14} aria-hidden />, color: 'red', onClick: () => void disconnect(c) },
        ]}
      />

      {form === 'edit' && providers.data ? (
        <OAuthAppForm
          providers={providers.data.providers}
          app={app}
          redirectUri={providers.data.redirectUri}
          onClose={() => setForm(null)}
          onSaved={(saved: OAuthApp) => {
            setForm(null);
            queryClient.setQueryData(oauthAppsKeys.detail(id), saved);
            refresh();
          }}
        />
      ) : null}
      {form === 'rotate' ? (
        <RotateSecretForm
          app={app}
          onClose={() => setForm(null)}
          onSaved={(saved) => {
            setForm(null);
            queryClient.setQueryData(oauthAppsKeys.detail(id), saved);
            refresh();
          }}
        />
      ) : null}
      {form === 'project' ? (
        <ConnectProjectForm
          app={app}
          onClose={() => setForm(null)}
          onConnected={() => {
            setForm(null);
            refresh();
          }}
        />
      ) : null}
    </DetailShell>
  );
}
