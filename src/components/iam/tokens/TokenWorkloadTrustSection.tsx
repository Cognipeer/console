'use client';

/**
 * "Trusted workloads" of one API token (lib/iam/workloadTrust.ts): which issuer's workload authorization grants this
 * workspace's authorization server exchanges for the token's access, and the addresses to give the platform that
 * runs the agents. Saved on its own, like the delegation section above it; only owners and admins reach it.
 */

import { useCallback, useEffect, useState } from 'react';
import {
  Alert,
  Badge,
  Button,
  Checkbox,
  Group,
  Loader,
  NumberInput,
  SegmentedControl,
  Stack,
  Switch,
  Text,
  TextInput,
  Textarea,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconAlertCircle, IconAlertTriangle } from '@tabler/icons-react';
import { FormField, FormRow } from '@/components/common/ui/FormShell';
import { WorkloadCopyLine } from '@/components/iam/WorkloadGrantFields';
import { useTranslations } from '@/lib/i18n';
import {
  WorkloadTrustApiError,
  workloadTrustApi,
  type WorkloadTrustAlgorithm,
  type WorkloadTrustKeySource,
  type WorkloadTrustState,
  type WorkloadTrustView,
} from './workloadTrustApi';

const ALGORITHMS: WorkloadTrustAlgorithm[] = ['ES256', 'RS256'];

interface TrustForm {
  enabled: boolean;
  issuer: string;
  keySource: WorkloadTrustKeySource;
  jwksUrl: string;
  pem: string;
  algorithms: WorkloadTrustAlgorithm[];
  tenant: string;
  audTenant: string;
  subjects: string;
  allowAnyAgent: boolean;
  scopes: string;
  accessTokenLifetimeSeconds: number;
  maxGrantLifetimeSeconds: number;
  clockSkewSeconds: number;
  requireSingleUse: boolean;
}

function formFrom(view: WorkloadTrustView | null): TrustForm {
  return {
    enabled: view?.enabled ?? true,
    issuer: view?.issuer ?? '',
    keySource: view?.keys.source ?? 'discovery',
    jwksUrl: view?.keys.jwksUrl ?? '',
    pem: view?.keys.pem ?? '',
    algorithms: view?.algorithms ?? [...ALGORITHMS],
    tenant: view?.tenant ?? '',
    audTenant: view?.audTenant ?? '',
    subjects: (view?.subjects ?? []).join('\n'),
    allowAnyAgent: view?.allowAnyAgent ?? false,
    scopes: (view?.scopes ?? []).join(' '),
    accessTokenLifetimeSeconds: view?.accessTokenLifetimeSeconds ?? 600,
    maxGrantLifetimeSeconds: view?.maxGrantLifetimeSeconds ?? 900,
    clockSkewSeconds: view?.clockSkewSeconds ?? 60,
    requireSingleUse: view?.requireSingleUse ?? true,
  };
}

function payloadOf(form: TrustForm): Record<string, unknown> {
  const words = (text: string, separator: RegExp) => text.split(separator).map((entry) => entry.trim()).filter(Boolean);
  return {
    enabled: form.enabled,
    issuer: form.issuer.trim(),
    keys: form.keySource === 'jwks_url'
      ? { source: 'jwks_url', jwksUrl: form.jwksUrl.trim() }
      : form.keySource === 'pem'
        ? { source: 'pem', pem: form.pem.trim() }
        : { source: 'discovery' },
    algorithms: form.algorithms,
    ...(form.tenant.trim() ? { tenant: form.tenant.trim() } : {}),
    ...(form.audTenant.trim() ? { audTenant: form.audTenant.trim() } : {}),
    subjects: words(form.subjects, /\r?\n/),
    // Only meaningful (and only sent) for a trust that pins nothing.
    allowAnyAgent: form.allowAnyAgent && !form.tenant.trim() && !form.audTenant.trim() && !form.subjects.trim(),
    scopes: words(form.scopes, /\s+/),
    accessTokenLifetimeSeconds: form.accessTokenLifetimeSeconds,
    maxGrantLifetimeSeconds: form.maxGrantLifetimeSeconds,
    clockSkewSeconds: form.clockSkewSeconds,
    requireSingleUse: form.requireSingleUse,
  };
}

type LoadState =
  | { status: 'loading' }
  | { status: 'forbidden' }
  | { status: 'failed' }
  | ({ status: 'ready' } & WorkloadTrustState);

export default function TokenWorkloadTrustSection({ tokenId }: { tokenId: string }) {
  const t = useTranslations('workloadGrant');
  const tCommon = useTranslations('common');
  const [load, setLoad] = useState<LoadState>({ status: 'loading' });
  const [form, setForm] = useState<TrustForm>(() => formFrom(null));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback((signal?: AbortSignal) => {
    setLoad({ status: 'loading' });
    workloadTrustApi
      .get(tokenId, signal)
      .then((state) => {
        setLoad({ status: 'ready', ...state });
        setForm(formFrom(state.workloadTrust));
      })
      .catch((cause: unknown) => {
        if (signal?.aborted) return;
        setLoad({ status: cause instanceof WorkloadTrustApiError && (cause.status === 403 || cause.status === 401) ? 'forbidden' : 'failed' });
      });
  }, [tokenId]);

  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    refresh(controller.signal);
    return () => controller.abort();
  }, [refresh]);

  const patch = (changes: Partial<TrustForm>) => setForm((current) => ({ ...current, ...changes }));

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const state = await workloadTrustApi.save(tokenId, payloadOf(form));
      setLoad({ status: 'ready', ...state });
      setForm(formFrom(state.workloadTrust));
      notifications.show({ title: tCommon('success'), message: t('trustSaved'), color: 'green' });
    } catch (cause) {
      const message = cause instanceof WorkloadTrustApiError
        ? (cause.code === 'user_token_required' ? t('trustUserTokenRequired') : cause.message)
        : t('trustSaveFailed');
      setError(message);
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    setSaving(true);
    setError(null);
    try {
      await workloadTrustApi.remove(tokenId);
      notifications.show({ title: tCommon('success'), message: t('trustRemoved'), color: 'green' });
      refresh();
    } catch (cause) {
      setError(cause instanceof WorkloadTrustApiError ? cause.message : t('trustSaveFailed'));
    } finally {
      setSaving(false);
    }
  };

  if (load.status === 'loading') {
    return (
      <Group gap="xs">
        <Loader size="xs" />
      </Group>
    );
  }
  if (load.status === 'forbidden' || load.status === 'failed') {
    return (
      <Alert color={load.status === 'forbidden' ? 'gray' : 'red'} variant="light" icon={<IconAlertCircle size={16} />}>
        <Text size="sm">{t('trustLoadFailed')}</Text>
      </Alert>
    );
  }

  const stored = load.workloadTrust;
  const server = load.authorizationServer;
  const unpinned = !form.tenant.trim() && !form.audTenant.trim() && !form.subjects.trim();

  return (
    <Stack gap="sm" data-testid="workload-trust-section">
      {/* The section around it (TokenDetailModal) already carries the description. */}
      {stored ? (
        <Group gap="xs">
          <Badge color={stored.enabled ? 'teal' : 'gray'} variant="light" data-testid="workload-trust-status">
            {stored.issuer}
          </Badge>
        </Group>
      ) : null}

      <Switch
        checked={form.enabled}
        onChange={(event) => patch({ enabled: event.currentTarget.checked })}
        label={t('trustEnabled')}
      />
      <FormField label={t('trustIssuer')} hint={t('trustIssuerHint')} required>
        <TextInput
          autoComplete="off"
          placeholder="https://identity.example.com"
          value={form.issuer}
          onChange={(event) => patch({ issuer: event.currentTarget.value })}
        />
      </FormField>
      <FormField label={t('trustKeys')}>
        <SegmentedControl
          value={form.keySource}
          onChange={(value) => patch({ keySource: value as WorkloadTrustKeySource })}
          data={[
            { value: 'discovery', label: t('trustKeysDiscovery') },
            { value: 'jwks_url', label: t('trustKeysJwksUrl') },
            { value: 'pem', label: t('trustKeysPem') },
          ]}
        />
      </FormField>
      {form.keySource === 'jwks_url' ? (
        <FormField label={t('trustJwksUrl')} required>
          <TextInput autoComplete="off" value={form.jwksUrl} onChange={(event) => patch({ jwksUrl: event.currentTarget.value })} />
        </FormField>
      ) : null}
      {form.keySource === 'pem' ? (
        <FormField label={t('trustPem')} required>
          <Textarea
            autosize
            minRows={4}
            value={form.pem}
            onChange={(event) => patch({ pem: event.currentTarget.value })}
            styles={{ input: { fontFamily: 'var(--mantine-font-family-monospace)' } }}
          />
        </FormField>
      ) : null}
      <FormField label={t('trustAlgorithms')}>
        <Group gap="md">
          {ALGORITHMS.map((alg) => (
            <Checkbox
              key={alg}
              label={alg}
              checked={form.algorithms.includes(alg)}
              onChange={(event) => patch({
                algorithms: event.currentTarget.checked
                  ? [...new Set([...form.algorithms, alg])]
                  : form.algorithms.filter((entry) => entry !== alg),
              })}
            />
          ))}
        </Group>
      </FormField>
      <FormRow cols={2}>
        <FormField label={t('trustTenant')} hint={t('trustTenantHint')} optional>
          <TextInput autoComplete="off" value={form.tenant} onChange={(event) => patch({ tenant: event.currentTarget.value })} />
        </FormField>
        <FormField label={t('trustAudTenant')} optional>
          <TextInput autoComplete="off" value={form.audTenant} onChange={(event) => patch({ audTenant: event.currentTarget.value })} />
        </FormField>
      </FormRow>
      <FormField label={t('trustSubjects')} hint={t('trustSubjectsHint')} optional>
        <Textarea
          autosize
          minRows={2}
          value={form.subjects}
          onChange={(event) => patch({ subjects: event.currentTarget.value })}
          styles={{ input: { fontFamily: 'var(--mantine-font-family-monospace)' } }}
        />
      </FormField>
      <FormField label={t('trustScopes')} hint={t('trustScopesHint')} optional>
        <TextInput autoComplete="off" value={form.scopes} onChange={(event) => patch({ scopes: event.currentTarget.value })} />
      </FormField>
      <FormRow cols={3}>
        <FormField label={t('trustAccessTokenLifetime')}>
          <NumberInput
            min={60}
            max={3600}
            value={form.accessTokenLifetimeSeconds}
            onChange={(value) => patch({ accessTokenLifetimeSeconds: Number(value) || 600 })}
          />
        </FormField>
        <FormField label={t('trustMaxGrantLifetime')}>
          <NumberInput
            min={1}
            max={3600}
            value={form.maxGrantLifetimeSeconds}
            onChange={(value) => patch({ maxGrantLifetimeSeconds: Number(value) || 900 })}
          />
        </FormField>
        <FormField label={t('trustClockSkew')}>
          <NumberInput
            min={0}
            max={300}
            value={form.clockSkewSeconds}
            onChange={(value) => patch({ clockSkewSeconds: Number(value) || 0 })}
          />
        </FormField>
      </FormRow>
      <Switch
        checked={form.requireSingleUse}
        onChange={(event) => patch({ requireSingleUse: event.currentTarget.checked })}
        label={t('trustSingleUse')}
      />
      {stored ? <Text size="xs" c="dimmed">{t('trustChangesEndTokens')}</Text> : null}

      {unpinned && form.issuer.trim() ? (
        <Alert color="orange" variant="light" p="xs" icon={<IconAlertTriangle size={14} />} data-testid="workload-trust-unpinned">
          <Stack gap={6}>
            <Text size="xs">{t('trustNotPinned')}</Text>
            <Checkbox
              size="xs"
              checked={form.allowAnyAgent}
              onChange={(event) => patch({ allowAnyAgent: event.currentTarget.checked })}
              label={t('trustAllowAnyAgent')}
              data-testid="workload-trust-allow-any-agent"
            />
          </Stack>
        </Alert>
      ) : null}
      {error ? (
        <Alert color="red" variant="light" p="xs" icon={<IconAlertCircle size={14} />}>
          <Text size="xs">{error}</Text>
        </Alert>
      ) : null}

      <Group gap="xs">
        <Button
          size="xs"
          onClick={save}
          loading={saving}
          disabled={!form.issuer.trim() || form.algorithms.length === 0 || (form.enabled && unpinned && !form.allowAnyAgent)}
        >
          {t('trustSave')}
        </Button>
        {stored ? (
          <Button size="xs" variant="subtle" color="red" onClick={remove} disabled={saving}>
            {t('trustRemove')}
          </Button>
        ) : null}
      </Group>

      {server ? (
        <Stack gap={6} mt="xs">
          <Text size="xs" fw={600}>{t('trustEndpointTitle')}</Text>
          <WorkloadCopyLine label={t('trustIssuerOfConsole')} value={server.issuer} />
          <WorkloadCopyLine label={t('trustTokenEndpoint')} value={server.tokenEndpoint} />
          <WorkloadCopyLine label={t('trustMetadata')} value={server.metadataUrl} />
          <WorkloadCopyLine label={t('trustClientApi')} value={server.clientApiBaseUrl} />
          <WorkloadCopyLine label={t('trustMcpTemplate')} value={server.mcpUrlTemplate} />
        </Stack>
      ) : null}
    </Stack>
  );
}
