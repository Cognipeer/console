'use client';

/** Settings › OAuth apps: the workspace's OAuth clients. A row opens the app; adding one opens the full-screen form. */
import { useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Alert, Badge, Button, Tooltip } from '@mantine/core';
import { IconAlertTriangle, IconEdit, IconExternalLink, IconKey, IconPlus } from '@tabler/icons-react';
import { useQueryClient } from '@tanstack/react-query';
import DataGrid, { type DataGridColumn } from '@/components/common/ui/DataGrid';
import PageContainer, { PageHeader } from '@/components/common/ui/PageContainer';
import StatusBadge from '@/components/common/ui/StatusBadge';
import { oauthAppsKeys, useOAuthApps, useOAuthProviders, type OAuthApp } from '@/lib/api/queries/oauthApps';
import { useLocale, useTranslations } from '@/lib/i18n';
import OAuthAppForm from './OAuthAppForm';
import { AppWarnings, OAUTH_NS, formatDate } from './shared';

export default function OAuthAppsView() {
  const t = useTranslations(OAUTH_NS);
  const locale = useLocale();
  const router = useRouter();
  const queryClient = useQueryClient();
  const apps = useOAuthApps();
  const providers = useOAuthProviders();
  const [query, setQuery] = useState('');
  const [editor, setEditor] = useState<{ app?: OAuthApp } | null>(null);

  const records = useMemo(() => apps.data ?? [], [apps.data]);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return records;
    return records.filter((app) => [app.name, app.key, app.providerName, app.clientId].some((v) => v.toLowerCase().includes(q)));
  }, [records, query]);

  const href = (app: OAuthApp) => `/dashboard/oauth-apps/${encodeURIComponent(app.id)}`;

  const columns: DataGridColumn<OAuthApp>[] = [
    {
      key: 'name',
      label: t('table.name'),
      render: (app) => (
        <div style={{ minWidth: 0 }}>
          <Link href={href(app)} style={{ fontWeight: 600, color: 'inherit', textDecoration: 'none' }}>{app.name}</Link>
          {app.registration === 'dynamic' ? (
            <Tooltip label={t('registration.dynamicHint')} withArrow>
              <Badge size="xs" variant="light" color="gray" ml={6}>{t('registration.dynamic')}</Badge>
            </Tooltip>
          ) : null}
          {app.registration === 'deployment' ? (
            <Tooltip label={t('registration.deploymentHint')} withArrow>
              <Badge size="xs" variant="light" color="blue" ml={6}>{t('registration.deployment')}</Badge>
            </Tooltip>
          ) : null}
          <div className="ds-muted ds-mono" style={{ fontSize: 12 }}>{app.key}</div>
          <AppWarnings app={app} />
        </div>
      ),
    },
    { key: 'provider', label: t('table.provider'), render: (app) => app.providerName },
    {
      key: 'status',
      label: t('table.status'),
      render: (app) => <StatusBadge status={app.status === 'active' ? 'active' : 'disabled'} label={t(`status.${app.status}`)} />,
    },
    {
      key: 'secret',
      label: t('table.secret'),
      render: (app) => (
        <div style={{ fontSize: 12.5 }}>
          <div>{app.clientAuth === 'none' ? t('secret.none') : app.secretHint ? t('secret.stored', { hint: app.secretHint }) : '—'}</div>
          {app.secretExpiresAt ? <div className="ds-muted">{t('secret.endsOn', { date: formatDate(app.secretExpiresAt, locale) })}</div> : null}
        </div>
      ),
    },
    { key: 'connections', label: t('table.connections'), align: 'right', render: (app) => app.connections.total },
  ];

  const openForm = () => setEditor({});

  return (
    <PageContainer>
      <PageHeader
        eyebrow={t('eyebrow')}
        title={t('title')}
        subtitle={t('subtitle')}
      />

      {apps.isError ? (
        <Alert color="red" variant="light" icon={<IconAlertTriangle size={16} aria-hidden />} role="alert" mb="md">
          {t('loadFailed')}
        </Alert>
      ) : null}

      <DataGrid<OAuthApp>
        records={filtered}
        loading={apps.isLoading}
        rowKey={(app) => app.id}
        rowHref={href}
        columns={columns}
        search={{ value: query, onChange: setQuery, placeholder: t('table.search') }}
        onRefresh={() => void apps.refetch()}
        refreshing={apps.isFetching}
        toolbarRight={(
          <Button color="teal" size="xs" leftSection={<IconPlus size={13} aria-hidden />} onClick={openForm} disabled={!providers.data}>
            {t('add')}
          </Button>
        )}
        empty={{
          icon: <IconKey size={20} aria-hidden />,
          title: t('table.empty'),
          description: t('table.emptyDescription'),
          primaryAction: { label: t('add'), icon: <IconPlus size={14} aria-hidden />, onClick: openForm },
        }}
        footerLeft={t('table.showing', { shown: filtered.length, total: records.length })}
        rowActions={(app) => [
          { id: 'open', label: t('actions.open'), icon: <IconExternalLink size={14} aria-hidden />, onClick: () => router.push(href(app)) },
          { id: 'edit', label: t('actions.edit'), icon: <IconEdit size={14} aria-hidden />, onClick: () => setEditor({ app }) },
        ]}
      />

      {editor && providers.data ? (
        <OAuthAppForm
          providers={providers.data.providers}
          {...(editor.app ? { app: editor.app } : {})}
          redirectUri={providers.data.redirectUri}
          onClose={() => setEditor(null)}
          onSaved={(saved) => {
            setEditor(null);
            void queryClient.invalidateQueries({ queryKey: oauthAppsKeys.all });
            if (!editor.app) router.push(href(saved));
          }}
        />
      ) : null}
    </PageContainer>
  );
}
