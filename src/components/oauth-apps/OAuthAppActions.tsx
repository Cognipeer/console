'use client';

/**
 * The two small full-screen forms of an app: replacing its client secret (the client stays, its connections keep
 * working), and connecting it for a project.
 */
import { useState } from 'react';
import { Alert, MultiSelect, PasswordInput, Select, TextInput } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconAlertTriangle, IconKey, IconPlugConnected } from '@tabler/icons-react';
import FormShell, { FormField, FormSection } from '@/components/common/ui/FormShell';
import { useProjects } from '@/lib/api/queries/projects';
import { oauthAppsApi, type OAuthApp } from '@/lib/api/queries/oauthApps';
import { useTranslations } from '@/lib/i18n';
import { OAUTH_NS, useErrorText } from './shared';

export function RotateSecretForm({ app, onClose, onSaved }: { app: OAuthApp; onClose: () => void; onSaved: (app: OAuthApp) => void }) {
  const t = useTranslations(OAUTH_NS);
  const errorText = useErrorText();
  const [secret, setSecret] = useState('');
  const [expires, setExpires] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    if (busy || !secret.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const saved = await oauthAppsApi.rotateSecret(app.id, app.revision, secret.trim(), expires ? new Date(`${expires}T00:00:00Z`).toISOString() : undefined);
      notifications.show({ color: 'teal', title: t('notify.rotated'), message: saved.name });
      onSaved(saved);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <FormShell
      open
      onClose={() => !busy && onClose()}
      icon={<IconKey size={18} aria-hidden />}
      title={t('rotate.title', { name: app.name })}
      subtitle={app.providerName}
      primaryAction={{ label: t('rotate.save'), loading: busy, disabled: !secret.trim(), onClick: () => void save() }}
      secondaryAction={{ label: t('confirm.cancel'), onClick: () => !busy && onClose() }}
    >
      {error ? (
        <Alert color="red" variant="light" icon={<IconAlertTriangle size={16} aria-hidden />} role="alert" title={t('errors.save')}>
          {error}
        </Alert>
      ) : null}
      <FormSection number={1} title={t('form.sections.client.title')} description={t('rotate.description')}>
        <FormField label={t('form.clientSecret')} required hint={app.secretHint ? t('secret.stored', { hint: app.secretHint }) : undefined}>
          <PasswordInput
            value={secret}
            onChange={(e) => setSecret(e.currentTarget.value)}
            disabled={busy}
            autoComplete="new-password"
            data-autofocus
            aria-label={t('form.clientSecret')}
          />
        </FormField>
        <FormField label={t('form.secretExpiresAt')} optional hint={t('form.secretExpiresAtHint')}>
          <TextInput type="date" value={expires} onChange={(e) => setExpires(e.currentTarget.value)} disabled={busy} aria-label={t('form.secretExpiresAt')} />
        </FormField>
      </FormSection>
    </FormShell>
  );
}

/**
 * Connects the app for a project: a sign-in in this tab (the provider sends the browser back to the app's page), or
 * with the client credentials grant the connection itself.
 */
export function ConnectProjectForm({ app, onClose, onConnected }: { app: OAuthApp; onClose: () => void; onConnected: () => void }) {
  const t = useTranslations(OAUTH_NS);
  const errorText = useErrorText();
  const projects = useProjects();
  const [projectId, setProjectId] = useState<string | null>(null);
  const [scopes, setScopes] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const clientCredentialsOnly = !app.grants.includes('authorization_code');

  const allowed = (projects.data?.projects ?? []).filter((p) => app.usage.projects === 'all' || app.usage.projects.includes(String(p._id)));
  const scopeOptions = app.allowedScopes ?? [];

  const start = async () => {
    if (busy || !projectId) return;
    setBusy(true);
    setError(null);
    try {
      const result = await oauthAppsApi.connect(app.id, {
        projectId,
        ...(scopes.length ? { scopes } : {}),
        ...(clientCredentialsOnly ? { grant: 'client_credentials' as const } : {}),
      });
      if (result.authorizationUrl) {
        window.location.assign(result.authorizationUrl);
        return;
      }
      notifications.show({ color: 'teal', title: t('notify.connected'), message: app.name });
      onConnected();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <FormShell
      open
      onClose={() => !busy && onClose()}
      icon={<IconPlugConnected size={18} aria-hidden />}
      title={t('connect.projectTitle', { name: app.name })}
      subtitle={app.providerName}
      primaryAction={{
        label: clientCredentialsOnly ? t('connect.clientCredentials') : t('connect.start'),
        loading: busy,
        disabled: !projectId,
        onClick: () => void start(),
      }}
      secondaryAction={{ label: t('confirm.cancel'), onClick: () => !busy && onClose() }}
    >
      {error ? (
        <Alert color="red" variant="light" icon={<IconAlertTriangle size={16} aria-hidden />} role="alert" title={t('notify.connectFailed')}>
          {error}
        </Alert>
      ) : null}
      <FormSection number={1} title={t('connect.project')}>
        <FormField label={t('connect.project')} required>
          <Select
            data={allowed.map((p) => ({ value: String(p._id), label: p.name }))}
            value={projectId}
            onChange={setProjectId}
            searchable
            disabled={busy}
            data-autofocus
            aria-label={t('connect.project')}
          />
        </FormField>
        {scopeOptions.length ? (
          <FormField label={t('connect.scopes')} optional hint={t('connect.scopesHint')}>
            <MultiSelect data={scopeOptions} value={scopes} onChange={setScopes} disabled={busy} aria-label={t('connect.scopes')} />
          </FormField>
        ) : null}
      </FormSection>
    </FormShell>
  );
}
