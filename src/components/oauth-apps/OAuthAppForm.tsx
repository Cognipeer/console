'use client';

/**
 * Add or change a workspace OAuth app, in a full-screen form. The client secret is write-only: an edit leaves it
 * empty to keep the stored one, unless the client or where it signs in changed (then the server asks for it again).
 * When the change would remove connections, or send tokens to new hosts, the server refuses it until confirmed: the
 * form asks, then sends the confirmation.
 */
import { useMemo, useState } from 'react';
import { Alert, Button, Group, MultiSelect, PasswordInput, SegmentedControl, Select, TagsInput, TextInput, Textarea } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconAlertTriangle, IconKey, IconWorldSearch } from '@tabler/icons-react';
import FormShell, { ChipPicker, FormField, FormSection, SummaryGroup, SummaryKV, ToggleList, ToggleRow, useAutoSlug } from '@/components/common/ui/FormShell';
import { useConfirm } from '@/components/common/confirm';
import { useProjects } from '@/lib/api/queries/projects';
import {
  oauthAppsApi,
  type OAuthApp,
  type OAuthAppPayload,
  type OAuthClientAuth,
  type OAuthConsumer,
  type OAuthGrant,
  type OAuthProvider,
  type OAuthProviderId,
} from '@/lib/api/queries/oauthApps';
import { useTranslations } from '@/lib/i18n';
import { CopyValue, OAUTH_NS, refusalOf, useErrorText } from './shared';

export interface OAuthAppFormProps {
  providers: OAuthProvider[];
  /** Absent: a new app. */
  app?: OAuthApp;
  /** The deployment's callback address (from any app view; a new form shows it once the app exists). */
  redirectUri?: string;
  onClose: () => void;
  onSaved: (app: OAuthApp) => void;
}

const CONSUMERS: OAuthConsumer[] = ['mcp', 'connector', 'personal'];
const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

export default function OAuthAppForm({ providers, app, redirectUri, onClose, onSaved }: OAuthAppFormProps) {
  const t = useTranslations(OAUTH_NS);
  const errorText = useErrorText();
  const { confirm } = useConfirm();
  const projects = useProjects();
  const editing = Boolean(app);
  // The deployment's app: its client, name and hosts are the deployment's; the workspace sets only its use.
  const managed = app?.registration === 'deployment';

  const [providerId, setProviderId] = useState<OAuthProviderId>(app?.provider ?? 'google');
  const provider = useMemo(() => providers.find((p) => p.id === providerId) ?? providers[0], [providers, providerId]);
  const [name, setName] = useState(app?.name ?? '');
  const autoKey = useAutoSlug(name);
  const key = editing ? app!.key : autoKey.value;
  const [description, setDescription] = useState(app?.description ?? '');
  const [directory, setDirectory] = useState(app?.providerSettings?.directory ?? '');
  const [baseUrl, setBaseUrl] = useState(app?.providerSettings?.baseUrl ?? '');
  const [clientId, setClientId] = useState(app?.clientId ?? '');
  const [clientSecret, setClientSecret] = useState('');
  const [secretExpiresAt, setSecretExpiresAt] = useState(app?.secretExpiresAt ? app.secretExpiresAt.slice(0, 10) : '');
  const [clientAuth, setClientAuth] = useState<OAuthClientAuth>(app?.clientAuth ?? 'client_secret_post');
  const [pkce, setPkce] = useState(app?.pkce ?? true);
  const [grants, setGrants] = useState<Set<OAuthGrant>>(new Set(app?.grants ?? ['authorization_code']));
  const [issuer, setIssuer] = useState(app?.provider === 'generic' ? app.endpoints.issuer ?? '' : '');
  const [authorization, setAuthorization] = useState(app?.provider === 'generic' ? app.endpoints.authorization ?? '' : '');
  const [token, setToken] = useState(app?.provider === 'generic' ? app.endpoints.token ?? '' : '');
  const [revocation, setRevocation] = useState(app?.provider === 'generic' ? app.endpoints.revocation ?? '' : '');
  const [anyScope, setAnyScope] = useState(app ? app.allowedScopes === null : false);
  const [scopes, setScopes] = useState<string[]>(app?.allowedScopes ?? provider?.suggestedScopes ?? []);
  const [hosts, setHosts] = useState<string[]>(app?.allowedHosts ?? provider?.defaultHosts ?? []);
  const [consumers, setConsumers] = useState<Set<OAuthConsumer>>(new Set(app?.usage.consumers ?? ['mcp', 'connector']));
  const [projectMode, setProjectMode] = useState<'all' | 'some'>(app && app.usage.projects !== 'all' ? 'some' : 'all');
  const [projectIds, setProjectIds] = useState<string[]>(app && app.usage.projects !== 'all' ? app.usage.projects : []);
  const [enabled, setEnabled] = useState(app ? app.status === 'active' : true);
  const [busy, setBusy] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [showProblems, setShowProblems] = useState(false);
  const [fieldError, setFieldError] = useState<{ field: string; message: string } | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const generic = providerId === 'generic';
  const directorySetting = provider?.settings.find((s) => s.key === 'directory');
  const baseUrlSetting = provider?.settings.find((s) => s.key === 'baseUrl');

  const chooseProvider = (id: OAuthProviderId) => {
    if (editing) return;
    const next = providers.find((p) => p.id === id);
    setProviderId(id);
    setScopes(next?.suggestedScopes ?? []);
    setHosts(next?.defaultHosts ?? []);
    setGrants(new Set([next?.grants[0] ?? 'authorization_code']));
    setFieldError(null);
  };

  // What the server would say is missing, said before sending.
  const problems: Record<string, string | undefined> = {
    name: name.trim() ? undefined : t('form.problems.required'),
    key: editing || key ? undefined : t('form.problems.required'),
    clientId: clientId.trim() ? undefined : t('form.problems.required'),
    clientSecret: !editing && clientAuth !== 'none' && !clientSecret.trim() ? t('form.clientSecretNew') : undefined,
    directory: directorySetting?.required && !directory.trim() ? t('form.problems.required') : undefined,
    token: generic && !token.trim() ? t('form.problems.required') : undefined,
    hosts: hosts.length === 0 ? t('form.problems.required') : undefined,
  };
  const errorFor = (field: string) =>
    (fieldError && (fieldError.field === field || fieldError.field.startsWith(`${field}.`)) ? fieldError.message : undefined)
    ?? (showProblems ? problems[field] : undefined);

  const payload = (): OAuthAppPayload => {
    const settings = {
      ...(directory.trim() ? { directory: directory.trim() } : {}),
      ...(baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
    };
    if (managed) {
      return {
        description: description.trim() || null,
        allowedScopes: anyScope ? null : scopes,
        usage: { consumers: [...consumers], projects: projectMode === 'all' ? 'all' : projectIds },
        status: enabled ? 'active' : 'disabled',
      };
    }
    return {
      ...(editing ? {} : { key, provider: providerId }),
      name: name.trim(),
      description: description.trim() || null,
      providerSettings: Object.keys(settings).length ? settings : null,
      ...(generic ? {
        endpoints: {
          token: token.trim(),
          ...(issuer.trim() ? { issuer: issuer.trim() } : {}),
          ...(authorization.trim() ? { authorization: authorization.trim() } : {}),
          ...(revocation.trim() ? { revocation: revocation.trim() } : {}),
        },
        clientAuth,
        pkce,
      } : {}),
      grants: [...grants],
      clientId: clientId.trim(),
      ...(clientSecret.trim() ? { clientSecret: clientSecret.trim() } : {}),
      secretExpiresAt: secretExpiresAt ? new Date(`${secretExpiresAt}T00:00:00Z`).toISOString() : null,
      allowedScopes: anyScope ? null : scopes,
      allowedHosts: hosts,
      usage: { consumers: [...consumers], projects: projectMode === 'all' ? 'all' : projectIds },
      status: enabled ? 'active' : 'disabled',
    };
  };

  const dirty = !app || clientSecret.trim() !== '' || name !== app.name || (description || '') !== (app.description ?? '')
    || clientId !== app.clientId || !same(hosts, app.allowedHosts) || (anyScope ? app.allowedScopes !== null : !same(scopes, app.allowedScopes ?? []))
    || enabled !== (app.status === 'active') || directory !== (app.providerSettings?.directory ?? '') || baseUrl !== (app.providerSettings?.baseUrl ?? '')
    || !same([...grants].sort(), [...app.grants].sort()) || !same([...consumers].sort(), [...app.usage.consumers].sort())
    || (projectMode === 'all') !== (app.usage.projects === 'all') || (projectMode === 'some' && !same(projectIds, app.usage.projects === 'all' ? [] : app.usage.projects))
    || secretExpiresAt !== (app.secretExpiresAt ? app.secretExpiresAt.slice(0, 10) : '')
    || (generic && (token !== (app.endpoints.token ?? '') || authorization !== (app.endpoints.authorization ?? '') || issuer !== (app.endpoints.issuer ?? '')
      || revocation !== (app.endpoints.revocation ?? '') || clientAuth !== app.clientAuth || pkce !== app.pkce));

  const send = async (confirmations: OAuthAppPayload['confirm'] = {}): Promise<void> => {
    const body = { ...payload(), ...(Object.keys(confirmations).length ? { confirm: confirmations } : {}) };
    try {
      const saved = editing ? await oauthAppsApi.update(app!.id, app!.revision, body) : await oauthAppsApi.create(body);
      notifications.show({ color: 'teal', title: t(editing ? 'notify.saved' : 'notify.created'), message: saved.name });
      onSaved(saved);
    } catch (error) {
      const refusal = refusalOf(error);
      if (refusal.code === 'connections_would_drop' && typeof refusal.details?.connections === 'number') {
        const count = refusal.details.connections;
        const ok = await confirm({
          title: t('confirm.dropTitle', { count }),
          message: t('confirm.dropMessage'),
          confirmLabel: t('confirm.dropConfirm'),
          cancelLabel: t('confirm.cancel'),
          tone: 'danger',
        });
        if (ok) return send({ ...confirmations, dropConnections: count });
        return;
      }
      if (refusal.code === 'hosts_widen') {
        const added = Array.isArray(refusal.details?.added) ? (refusal.details.added as string[]).join(', ') : '';
        const ok = await confirm({
          title: t('confirm.widenTitle'),
          message: t('confirm.widenMessage', { hosts: added }),
          confirmLabel: t('confirm.widenConfirm'),
          cancelLabel: t('confirm.cancel'),
          tone: 'warning',
        });
        if (ok) return send({ ...confirmations, widenHosts: true });
        return;
      }
      const message = refusal.code === 'secret_required' && editing ? t('form.clientSecretAgain') : errorText(error);
      if (refusal.field) setFieldError({ field: refusal.field, message });
      else setFormError(message);
    }
  };

  const save = async () => {
    if (busy) return;
    setFormError(null);
    setFieldError(null);
    if (Object.values(problems).some(Boolean)) {
      setShowProblems(true);
      requestAnimationFrame(() => {
        const el = document.querySelector<HTMLElement>('.form-overlay [aria-invalid="true"]');
        el?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
        el?.focus({ preventScroll: true });
      });
      return;
    }
    setBusy(true);
    try {
      await send();
    } finally {
      setBusy(false);
    }
  };

  const discover = async () => {
    if (!issuer.trim() || discovering) return;
    setDiscovering(true);
    setFieldError(null);
    try {
      const found = await oauthAppsApi.discover(issuer.trim());
      setIssuer(found.endpoints.issuer ?? issuer.trim());
      setToken(found.endpoints.token);
      setAuthorization(found.endpoints.authorization ?? '');
      setRevocation(found.endpoints.revocation ?? '');
      setPkce(found.pkce);
      notifications.show({ color: 'teal', message: t('form.discovered') });
    } catch (error) {
      setFieldError({ field: 'issuer', message: errorText(error) });
    } finally {
      setDiscovering(false);
    }
  };

  const requestClose = async () => {
    if (busy) return;
    if (dirty && (editing || name || clientId || clientSecret)) {
      const ok = await confirm({
        title: t('form.discard.title'),
        message: t('form.discard.message'),
        confirmLabel: t('form.discard.confirm'),
        cancelLabel: t('form.discard.keep'),
        tone: 'warning',
      });
      if (!ok) return;
    }
    onClose();
  };

  const projectOptions = (projects.data?.projects ?? []).map((p) => ({ value: String(p._id), label: p.name }));

  const summary = (
    <>
      <SummaryGroup title={t('form.summary.title')}>
        <SummaryKV label={t('form.summary.provider')} value={provider?.name ?? providerId} />
        {key ? <SummaryKV label={t('form.key')} value={key} /> : null}
      </SummaryGroup>
      {redirectUri ? (
        <SummaryGroup title={t('form.summary.redirect')}>
          <CopyValue value={redirectUri} label={t('form.summary.redirect')} />
          <div className="ds-muted" style={{ fontSize: 12.5, marginTop: 4 }}>{t('detail.redirectHint')}</div>
        </SummaryGroup>
      ) : null}
      {provider?.consoleUrl ? (
        <SummaryGroup title={t('form.summary.console')}>
          <a href={provider.consoleUrl} target="_blank" rel="noreferrer noopener" style={{ fontSize: 12.5, wordBreak: 'break-all' }}>
            {provider.consoleUrl}
          </a>
        </SummaryGroup>
      ) : null}
    </>
  );

  return (
    <FormShell
      open
      onClose={() => void requestClose()}
      icon={<IconKey size={18} aria-hidden />}
      title={editing ? t('form.titleEdit', { name: app!.name }) : t('form.titleNew')}
      subtitle={provider?.name}
      summary={summary}
      primaryAction={{
        label: editing ? t('form.save') : t('form.saveAdd'),
        loading: busy,
        disabled: !dirty,
        onClick: () => void save(),
      }}
      secondaryAction={{ label: t('confirm.cancel'), onClick: () => void requestClose() }}
    >
      {formError ? (
        <Alert
          color="red"
          variant="light"
          icon={<IconAlertTriangle size={16} aria-hidden />}
          role="alert"
          title={t('errors.save')}
          withCloseButton
          onClose={() => setFormError(null)}
        >
          {formError}
        </Alert>
      ) : null}
      {managed ? (
        <Alert color="blue" variant="light" icon={<IconKey size={16} aria-hidden />} title={t('registration.deployment')}>
          {t('form.managedNote')}
        </Alert>
      ) : null}

      <FormSection number={1} title={t('form.sections.provider.title')} description={t('form.sections.provider.description')}>
        {editing ? (
          <div className="ds-muted" style={{ fontSize: 13 }}>{provider?.name}</div>
        ) : (
          <ChipPicker<OAuthProviderId>
            options={providers.map((p) => ({ value: p.id, label: p.name }))}
            value={providerId}
            onChange={(next) => chooseProvider(next as OAuthProviderId)}
          />
        )}
        {directorySetting ? (
          <FormField label={t('form.directory')} required={directorySetting.required} hint={t('form.directoryHint')}>
            <TextInput
              value={directory}
              onChange={(e) => setDirectory(e.currentTarget.value)}
              error={errorFor('providerSettings.directory') ?? errorFor('directory')}
              disabled={busy || managed}
              spellCheck={false}
              autoComplete="off"
              aria-label={t('form.directory')}
            />
          </FormField>
        ) : null}
        {baseUrlSetting ? (
          <FormField label={t('form.baseUrl')} optional hint={t('form.baseUrlHint', { value: baseUrlSetting.defaultValue ?? '' })}>
            <TextInput
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.currentTarget.value)}
              placeholder={baseUrlSetting.defaultValue}
              error={errorFor('providerSettings.baseUrl')}
              disabled={busy || managed}
              spellCheck={false}
              autoComplete="off"
              aria-label={t('form.baseUrl')}
            />
          </FormField>
        ) : null}
      </FormSection>

      <FormSection number={2} title={t('form.sections.app.title')} description={t('form.sections.app.description')}>
        <FormField label={t('form.name')} required>
          <TextInput
            value={name}
            onChange={(e) => setName(e.currentTarget.value)}
            error={errorFor('name')}
            disabled={busy || managed}
            data-autofocus
            aria-label={t('form.name')}
          />
        </FormField>
        <FormField label={t('form.key')} required hint={t('form.keyHint')}>
          <TextInput
            value={key}
            onChange={(e) => autoKey.setValue(e.currentTarget.value.toLowerCase())}
            className="ds-mono"
            readOnly={editing}
            disabled={busy || editing}
            error={errorFor('key')}
            spellCheck={false}
            autoComplete="off"
            aria-label={t('form.key')}
          />
        </FormField>
        <FormField label={t('form.description')} optional>
          <Textarea
            value={description}
            onChange={(e) => setDescription(e.currentTarget.value)}
            autosize
            minRows={2}
            maxLength={500}
            disabled={busy}
            aria-label={t('form.description')}
          />
        </FormField>
        <ToggleList>
          <ToggleRow label={t('form.status')} description={t('form.statusHint')} checked={enabled} onChange={setEnabled} disabled={busy} />
        </ToggleList>
      </FormSection>

      {managed ? null : (
      <FormSection number={3} title={t('form.sections.client.title')} description={t('form.sections.client.description')}>
        <FormField label={t('form.clientId')} required>
          <TextInput
            value={clientId}
            onChange={(e) => setClientId(e.currentTarget.value)}
            className="ds-mono"
            error={errorFor('clientId')}
            disabled={busy}
            spellCheck={false}
            autoComplete="off"
            aria-label={t('form.clientId')}
          />
        </FormField>
        {clientAuth !== 'none' ? (
          <FormField
            label={t('form.clientSecret')}
            required={!editing}
            hint={editing && app?.secretHint ? t('form.clientSecretKeep', { hint: app.secretHint }) : undefined}
          >
            <PasswordInput
              value={clientSecret}
              onChange={(e) => setClientSecret(e.currentTarget.value)}
              error={errorFor('clientSecret')}
              disabled={busy}
              autoComplete="new-password"
              placeholder={editing ? app?.secretHint : undefined}
              aria-label={t('form.clientSecret')}
            />
          </FormField>
        ) : null}
        {clientAuth !== 'none' ? (
          <FormField label={t('form.secretExpiresAt')} optional hint={t('form.secretExpiresAtHint')}>
            <TextInput
              type="date"
              value={secretExpiresAt}
              onChange={(e) => setSecretExpiresAt(e.currentTarget.value)}
              disabled={busy}
              aria-label={t('form.secretExpiresAt')}
            />
          </FormField>
        ) : null}
        {provider && provider.grants.length > 1 ? (
          <FormField label={t('form.grants')}>
            <ChipPicker<OAuthGrant>
              multiple
              options={provider.grants.map((g) => ({ value: g, label: t(`grants.${g}`) }))}
              value={grants}
              onChange={(next) => {
                const set = next as Set<OAuthGrant>;
                if (set.size > 0) setGrants(new Set(set));
              }}
            />
          </FormField>
        ) : null}
        {generic ? (
          <>
            <FormField label={t('form.clientAuth')}>
              <Select
                data={(['client_secret_post', 'client_secret_basic', 'none'] as OAuthClientAuth[]).map((v) => ({ value: v, label: t(`clientAuth.${v}`) }))}
                value={clientAuth}
                onChange={(v) => v && setClientAuth(v as OAuthClientAuth)}
                allowDeselect={false}
                disabled={busy}
                aria-label={t('form.clientAuth')}
              />
            </FormField>
            <ToggleList>
              <ToggleRow label={t('form.pkce')} checked={pkce} onChange={setPkce} disabled={busy || clientAuth === 'none'} />
            </ToggleList>
          </>
        ) : null}
      </FormSection>
      )}

      {generic ? (
        <FormSection number={4} title={t('form.sections.endpoints.title')} description={t('form.sections.endpoints.description')}>
          <FormField
            label={t('form.issuer')}
            optional
            action={(
              <Button
                size="compact-xs"
                variant="subtle"
                leftSection={<IconWorldSearch size={12} aria-hidden />}
                loading={discovering}
                disabled={!issuer.trim() || busy}
                onClick={() => void discover()}
              >
                {t('form.discover')}
              </Button>
            )}
          >
            <TextInput
              value={issuer}
              onChange={(e) => setIssuer(e.currentTarget.value)}
              placeholder="https://auth.example.com"
              error={errorFor('issuer') ?? errorFor('endpoints.issuer')}
              disabled={busy}
              spellCheck={false}
              aria-label={t('form.issuer')}
            />
          </FormField>
          <FormField label={t('form.authorization')} required={grants.has('authorization_code')}>
            <TextInput value={authorization} onChange={(e) => setAuthorization(e.currentTarget.value)} error={errorFor('endpoints.authorization')} disabled={busy} spellCheck={false} aria-label={t('form.authorization')} />
          </FormField>
          <FormField label={t('form.token')} required>
            <TextInput value={token} onChange={(e) => setToken(e.currentTarget.value)} error={errorFor('endpoints.token') ?? errorFor('token')} disabled={busy} spellCheck={false} aria-label={t('form.token')} />
          </FormField>
          <FormField label={t('form.revocation')} optional>
            <TextInput value={revocation} onChange={(e) => setRevocation(e.currentTarget.value)} error={errorFor('endpoints.revocation')} disabled={busy} spellCheck={false} aria-label={t('form.revocation')} />
          </FormField>
        </FormSection>
      ) : null}

      <FormSection number={generic ? 5 : managed ? 3 : 4} title={t('form.sections.access.title')} description={t('form.sections.access.description')}>
        <FormField
          label={t('form.scopes')}
          hint={(
            <>
              <div>{t('form.scopesHint')}</div>
              {provider?.alwaysScopes.length ? <div>{t('form.alwaysScopes', { scopes: provider.alwaysScopes.join(' ') })}</div> : null}
            </>
          )}
        >
          <TagsInput
            value={anyScope ? [] : scopes}
            onChange={setScopes}
            disabled={busy || anyScope}
            splitChars={[' ', ',']}
            clearable
            error={errorFor('allowedScopes')}
            aria-label={t('form.scopes')}
          />
        </FormField>
        <ToggleList>
          <ToggleRow label={t('form.anyScope')} description={t('form.anyScopeHint')} checked={anyScope} onChange={setAnyScope} disabled={busy} />
        </ToggleList>
        <FormField
          label={t('form.hosts')}
          required
          hint={(
            <>
              <div>{t('form.hostsHint')}</div>
              {!generic ? <div>{t('form.hostsTemplate', { provider: provider?.name ?? '' })}</div> : null}
            </>
          )}
        >
          <TagsInput
            value={hosts}
            onChange={setHosts}
            disabled={busy || managed}
            splitChars={[' ', ',']}
            error={errorFor('allowedHosts') ?? errorFor('hosts')}
            aria-label={t('form.hosts')}
          />
        </FormField>
      </FormSection>

      <FormSection number={generic ? 6 : managed ? 4 : 5} title={t('form.sections.usage.title')} description={t('form.sections.usage.description')}>
        <FormField label={t('form.consumers')}>
          <ToggleList>
            {CONSUMERS.map((consumer) => (
              <ToggleRow
                key={consumer}
                label={t(`consumers.${consumer}`)}
                checked={consumers.has(consumer)}
                disabled={busy}
                onChange={(checked) => {
                  const next = new Set(consumers);
                  if (checked) next.add(consumer);
                  else next.delete(consumer);
                  setConsumers(next);
                }}
              />
            ))}
          </ToggleList>
        </FormField>
        <FormField label={t('form.projects')}>
          <Group gap="sm" align="flex-start" wrap="wrap">
            <SegmentedControl
              value={projectMode}
              onChange={(v) => setProjectMode(v as 'all' | 'some')}
              data={[{ value: 'all', label: t('form.projectsAll') }, { value: 'some', label: t('form.projectsPick') }]}
              disabled={busy}
              aria-label={t('form.projects')}
            />
          </Group>
          {projectMode === 'some' ? (
            <MultiSelect
              mt="xs"
              data={projectOptions}
              value={projectIds}
              onChange={setProjectIds}
              searchable
              placeholder={t('form.projectsPlaceholder')}
              error={errorFor('usage')}
              disabled={busy}
              aria-label={t('form.projectsPick')}
            />
          ) : null}
        </FormField>
      </FormSection>
    </FormShell>
  );
}
