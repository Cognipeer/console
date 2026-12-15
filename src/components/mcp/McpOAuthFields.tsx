'use client';

/**
 * The OAuth 2.0 settings of a remote MCP server, in the create screen and the edit form. The server signs in with a
 * workspace OAuth app (Settings → OAuth apps), which holds the client, its secret and the authorization server; or a
 * client is registered for it when it is saved (dynamic registration), as an automatic app of its own. Here: the app,
 * the grant, whose account, the scopes its calls ask for and the RFC 8707 resource. "Discover from the server" fills
 * the scopes and the resource the MCP server publishes (RFC 9728 → RFC 8414). No client, secret or token is typed here.
 */
import { useEffect, useState } from 'react';
import { Anchor, Badge, Button, Group, Select, Text, TextInput } from '@mantine/core';
import { IconSearch } from '@tabler/icons-react';
import { FormField, FormRow } from '@/components/common/ui/FormShell';
import { useTranslations } from '@/lib/i18n';

/** Whose connection the server's calls use; `''` = the deployment's default (`MCP_OAUTH_DEFAULT_CONNECTION_MODE`). */
export type McpOAuthConnectionModeValue = '' | 'tenant' | 'user' | 'user_then_tenant';

/** What `/api/mcp/capabilities` says about OAuth on this deployment. */
export interface McpOAuthCapabilities {
  redirectUri?: string;
  /** The mode of a server that has none set (absent on an older API). */
  defaultConnectionMode?: 'tenant' | 'user';
  /** "The person's own, else the shared connection" may be chosen (`MCP_OAUTH_TENANT_FALLBACK`). */
  tenantFallback?: boolean;
}

/** A workspace OAuth app the server may sign in with (`GET /api/mcp/oauth/apps`); nothing secret. */
export interface McpOAuthAppChoice {
  id: string;
  name: string;
  providerName: string;
  registration: 'manual' | 'dynamic';
  grants: Array<'authorization_code' | 'client_credentials'>;
  allowedHosts: string[];
  allowedScopes: string[] | null;
}

export interface McpOAuthFormValues {
  grant: 'authorization_code' | 'client_credentials';
  /** Only for the authorization code grant: a client-credentials client is always the shared connection. */
  connectionMode: McpOAuthConnectionModeValue;
  /** The OAuth app the server signs in with; `''`: none chosen. */
  appId: string;
  /** Register a client for this server when it is saved, as an automatic app of its own. */
  register: boolean;
  /** Space separated. */
  scopes: string;
  resource: string;
}

export const EMPTY_MCP_OAUTH_VALUES: McpOAuthFormValues = {
  grant: 'authorization_code',
  connectionMode: '',
  appId: '',
  register: false,
  scopes: '',
  resource: '',
};

/** The select value that stands for "register a client for this server". */
export const REGISTER_CHOICE = '__register__';

/** The stored `upstreamAuth.oauth` of a server as form values. */
export function mcpOAuthValuesFrom(oauth: Record<string, unknown> | undefined): McpOAuthFormValues {
  if (!oauth) return { ...EMPTY_MCP_OAUTH_VALUES };
  const str = (key: string) => (typeof oauth[key] === 'string' ? (oauth[key] as string) : '');
  const mode = str('connectionMode');
  return {
    grant: oauth.grant === 'client_credentials' ? 'client_credentials' : 'authorization_code',
    connectionMode: mode === 'tenant' || mode === 'user' || mode === 'user_then_tenant' ? mode : '',
    appId: str('appId'),
    register: false,
    scopes: Array.isArray(oauth.scopes) ? (oauth.scopes as string[]).join(' ') : '',
    resource: str('resource'),
  };
}

/** The `upstreamAuth.oauth` body of the form values. */
export function mcpOAuthBodyOf(values: McpOAuthFormValues): Record<string, unknown> {
  const scopes = values.scopes.split(/\s+/).map((s) => s.trim()).filter(Boolean);
  return {
    grant: values.grant,
    // A client-credentials client acts as itself: no person signs in, so no mode is sent (the server refuses one).
    ...(values.grant === 'authorization_code' && values.connectionMode ? { connectionMode: values.connectionMode } : {}),
    ...(values.register ? { register: true } : values.appId ? { appId: values.appId } : {}),
    ...(scopes.length ? { scopes } : {}),
    ...(values.resource.trim() ? { resource: values.resource.trim() } : {}),
  };
}

export type McpOAuthErrors = Partial<Record<keyof McpOAuthFormValues, string>>;

/** What the form must have before saving (the server checks the same and more: the app's hosts and scopes). */
export function mcpOAuthErrors(values: McpOAuthFormValues, t: (key: string) => string): McpOAuthErrors {
  return !values.register && !values.appId ? { appId: t('fields.required.app') } : {};
}

export interface DiscoveryAnswer {
  issuer: string;
  authorizationEndpoint?: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  registrationEndpoint?: string;
  scopes?: string[];
  resource?: string;
  clientAuth?: 'client_secret_post' | 'client_secret_basic' | 'none';
  dynamicRegistration?: boolean;
  grantTypes?: string[];
  discoveredAt: string;
}

/**
 * Whether an app may send its tokens to the server at `url`: its hosts cover the address's host (`*.example.com` is
 * one label under it). `null` while the address is not a URL yet. The same rule as the server's (`hostMatches` in
 * `lib/services/oauth/hosts.ts`, which reads the config and so is not imported here); saving checks it again.
 */
export function appFitsUrl(app: Pick<McpOAuthAppChoice, 'allowedHosts'>, url: string): boolean | null {
  let host: string;
  try {
    host = new URL(url.trim()).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (!host) return null;
  return app.allowedHosts.some((pattern) => {
    if (pattern === host) return true;
    if (!pattern.startsWith('*.')) return false;
    const suffix = pattern.slice(1);
    const head = host.endsWith(suffix) ? host.slice(0, host.length - suffix.length) : '';
    return head.length > 0 && !head.includes('.');
  });
}

/**
 * The form after a discovery: the scopes and the resource the server published fill what is still empty; the grant
 * follows the server when it supports only one of the two. With no app chosen, the one workspace app of `fitting` (the
 * apps whose hosts cover this server) that offers the grant is chosen; with none, a server that offers dynamic
 * registration gets a client registered for it; with several, the administrator chooses.
 */
export function withDiscovery(values: McpOAuthFormValues, found: DiscoveryAnswer, fitting: McpOAuthAppChoice[] = []): McpOAuthFormValues {
  const grants = found.grantTypes ?? [];
  const grant = grants.length && !grants.includes(values.grant)
    ? grants.includes('authorization_code') ? 'authorization_code' : grants.includes('client_credentials') ? 'client_credentials' : values.grant
    : values.grant;
  const usable = values.appId || values.register
    ? []
    : fitting.filter((app) => app.registration === 'manual' && app.grants.includes(grant));
  return {
    ...values,
    grant,
    appId: values.appId || (usable.length === 1 ? usable[0].id : ''),
    register: values.register || (!values.appId && !usable.length && Boolean(found.dynamicRegistration && found.registrationEndpoint)),
    scopes: values.scopes.trim() ? values.scopes : (found.scopes ?? []).join(' '),
    resource: values.resource.trim() ? values.resource : (found.resource ?? ''),
  };
}

/**
 * The apps offered for `values`: those with the grant chosen. An automatic app serves the one server it was registered
 * for, so only the one this server already uses is offered.
 */
export function appChoicesFor(apps: McpOAuthAppChoice[], values: Pick<McpOAuthFormValues, 'grant' | 'appId'>): McpOAuthAppChoice[] {
  return apps.filter((app) => app.id === values.appId || (app.registration === 'manual' && app.grants.includes(values.grant)));
}

export interface McpOAuthFieldsProps {
  values: McpOAuthFormValues;
  onChange: (next: McpOAuthFormValues) => void;
  errors?: McpOAuthErrors;
  /** The MCP server URL in the form, for discovery. */
  remoteUrl: string;
  /** What the deployment says about OAuth (`/api/mcp/capabilities` → `oauth`): the default mode, the fallback. */
  capabilities?: McpOAuthCapabilities;
  /** Editing a saved server: say that another app disconnects it. */
  editing?: boolean;
}

/**
 * The connection modes the form offers. "The person's own, else the shared one" only where the deployment allows it,
 * or when the server already has it (so the stored value still shows).
 */
export function connectionModeOptions(
  current: McpOAuthConnectionModeValue,
  tenantFallback: boolean | undefined,
): Array<Exclude<McpOAuthConnectionModeValue, ''>> {
  return tenantFallback || current === 'user_then_tenant' ? ['tenant', 'user', 'user_then_tenant'] : ['tenant', 'user'];
}

export default function McpOAuthFields({ values, onChange, errors = {}, remoteUrl, capabilities, editing }: McpOAuthFieldsProps) {
  const t = useTranslations('mcpOAuth');
  const [discovering, setDiscovering] = useState(false);
  const [discovery, setDiscovery] = useState<{ ok: true; issuer: string } | { ok: false; message: string } | null>(null);
  const [apps, setApps] = useState<McpOAuthAppChoice[] | null>(null);
  const [appsFailed, setAppsFailed] = useState(false);
  const set = <K extends keyof McpOAuthFormValues>(key: K, value: McpOAuthFormValues[K]) => onChange({ ...values, [key]: value });

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const res = await fetch('/api/mcp/oauth/apps', { cache: 'no-store' });
        if (!res.ok) throw new Error(String(res.status));
        const data = await res.json();
        if (live) setApps(Array.isArray(data.apps) ? (data.apps as McpOAuthAppChoice[]) : []);
      } catch {
        if (live) setAppsFailed(true);
      }
    })();
    return () => { live = false; };
  }, []);

  const discover = async () => {
    // The MCP server URL entered above (the "Server URL" field of this form).
    const url = remoteUrl.trim();
    if (!url) {
      setDiscovery({ ok: false, message: t('fields.discoverNeedsUrl') });
      return;
    }
    setDiscovering(true);
    setDiscovery(null);
    try {
      const res = await fetch('/api/mcp/oauth/discover', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(typeof data.error === 'string' ? data.error : t('fields.discoverFailed'));
      const found = data.discovery as DiscoveryAnswer;
      onChange(withDiscovery(values, found, (apps ?? []).filter((app) => appFitsUrl(app, url) === true)));
      setDiscovery({ ok: true, issuer: found.issuer });
    } catch (error) {
      setDiscovery({ ok: false, message: error instanceof Error ? error.message : t('fields.discoverFailed') });
    } finally {
      setDiscovering(false);
    }
  };

  const offered = appChoicesFor(apps ?? [], values);
  const chosen = apps?.find((app) => app.id === values.appId) ?? null;
  let serverHost = '';
  try {
    serverHost = new URL(remoteUrl.trim()).hostname;
  } catch {
    /* not a URL yet: every app is listed as it is */
  }
  // An app whose hosts do not cover this server could not send it a token (saving refuses it): listed after the others,
  // not choosable, with the reason, so an app added under Settings is never missing without one.
  const fits = offered.filter((app) => appFitsUrl(app, remoteUrl) !== false);
  const misfits = offered.filter((app) => appFitsUrl(app, remoteUrl) === false);
  const appData = [
    ...(offered.length ? [{
      group: t('fields.appGroupWorkspace'),
      items: [
        ...fits.map((app) => ({ value: app.id, label: app.name })),
        ...misfits.map((app) => ({
          value: app.id,
          label: `${app.name} · ${t('fields.appNotForHost', { host: serverHost })}`,
          disabled: app.id !== values.appId,
        })),
      ],
    }] : []),
    { group: t('fields.appGroupAutomatic'), items: [{ value: REGISTER_CHOICE, label: t('fields.appRegister') }] },
  ];

  return (
    <>
      <Text size="sm" c="dimmed" mb="sm">{t('fields.intro')}</Text>
      <Group gap="sm" mb="sm">
        <Button
          variant="light"
          size="xs"
          leftSection={<IconSearch size={14} />}
          loading={discovering}
          onClick={() => { void discover(); }}
        >
          {discovering ? t('fields.discovering') : t('fields.discover')}
        </Button>
        {!discovery ? <Text size="xs" c="dimmed">{t('fields.discoverHint')}</Text> : null}
        {discovery?.ok ? <Text size="xs" c="teal">{t('fields.discovered', { issuer: discovery.issuer })}</Text> : null}
        {discovery && !discovery.ok ? <Text size="xs" c="red">{discovery.message}</Text> : null}
      </Group>
      <FormRow cols={2}>
        <FormField label={t('fields.grant')}>
          <Select
            data={[
              { value: 'authorization_code', label: t('fields.grantCode') },
              { value: 'client_credentials', label: t('fields.grantClient') },
            ]}
            value={values.grant}
            onChange={(v) => set('grant', (v ?? 'authorization_code') as McpOAuthFormValues['grant'])}
            allowDeselect={false}
          />
        </FormField>
        <FormField label={t('fields.app')} hint={t('fields.appHint')}>
          <Select
            data={appData}
            value={values.register ? REGISTER_CHOICE : values.appId || null}
            placeholder={apps === null && !appsFailed ? t('fields.appLoading') : t('fields.appPlaceholder')}
            error={errors.appId}
            onChange={(v) => onChange(v === REGISTER_CHOICE
              ? { ...values, register: true, appId: '' }
              : { ...values, register: false, appId: v ?? '' })}
            allowDeselect={false}
            searchable
            nothingFoundMessage={t('fields.appNone')}
          />
        </FormField>
      </FormRow>

      {appsFailed ? <Text size="xs" c="red" mb="sm">{t('fields.appsLoadFailed')}</Text> : null}
      {apps && !offered.length && !values.register ? (
        <Text size="xs" c="dimmed" mb="sm">
          {t('fields.appEmpty')}{' '}
          <Anchor href="/dashboard/oauth-apps" target="_blank" rel="noopener" size="xs">{t('fields.appManage')}</Anchor>
        </Text>
      ) : null}
      {offered.length && !fits.length && serverHost ? (
        <Text size="xs" c="dimmed" mb="sm">
          {t('fields.appNoneForHost', { host: serverHost })}{' '}
          <Anchor href="/dashboard/oauth-apps" target="_blank" rel="noopener" size="xs">{t('fields.appManage')}</Anchor>
        </Text>
      ) : null}
      {values.register ? <Text size="xs" c="dimmed" mb="sm">{t('fields.appRegisterHint')}</Text> : null}
      {chosen ? (
        <Group gap="xs" mb="sm" wrap="wrap">
          {chosen.registration === 'dynamic' ? <Badge size="sm" variant="light" color="gray">{t('fields.appAutomatic')}</Badge> : null}
          <Text size="xs" c="dimmed">
            {t('fields.appSummary', { provider: chosen.providerName, hosts: chosen.allowedHosts.join(', ') })}
          </Text>
          {chosen.allowedScopes?.length ? (
            <Text size="xs" c="dimmed">{t('fields.appScopes', { scopes: chosen.allowedScopes.join(' ') })}</Text>
          ) : null}
        </Group>
      ) : null}

      {values.grant === 'authorization_code' ? (
        <FormRow cols={1}>
          <FormField label={t('fields.connectionMode')} hint={t('fields.connectionModeHint')}>
            <Select
              data={connectionModeOptions(values.connectionMode, capabilities?.tenantFallback).map((mode) => ({
                value: mode,
                label: t(`fields.connectionModes.${mode}`),
              }))}
              value={values.connectionMode || null}
              placeholder={t('fields.connectionModeDefault', {
                mode: t(`fields.connectionModes.${capabilities?.defaultConnectionMode ?? 'tenant'}`),
              })}
              onChange={(v) => set('connectionMode', (v ?? '') as McpOAuthConnectionModeValue)}
              clearable
            />
          </FormField>
        </FormRow>
      ) : null}

      <FormRow cols={2}>
        <FormField label={t('fields.scopes')} hint={t('fields.scopesHint')} optional>
          <TextInput value={values.scopes} onChange={(e) => set('scopes', e.currentTarget.value)} />
        </FormField>
        <FormField label={t('fields.resource')} hint={t('fields.resourceHint')} optional>
          <TextInput placeholder="https://" value={values.resource} onChange={(e) => set('resource', e.currentTarget.value)} />
        </FormField>
      </FormRow>

      {editing ? <Text size="xs" c="dimmed" mt={4}>{t('fields.reconnectNote')}</Text> : null}
    </>
  );
}
