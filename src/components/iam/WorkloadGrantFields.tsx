'use client';

/**
 * The "Workload grant" upstream auth option of MCP servers and connected agents (lib/oauth/workloadGrantClient.ts):
 * one sentence on what is sent, Console's issuer and key set to register with the upstream's authorization server,
 * and the optional exchange settings (every field may stay empty: the authorization server is then discovered when
 * the connection is saved, and stored - the detail view shows it). Choosing it is for the service's administrators.
 */

import { ActionIcon, Anchor, CopyButton, Group, Stack, Text, TextInput, Tooltip } from '@mantine/core';
import { IconCheck, IconCopy, IconExternalLink } from '@tabler/icons-react';
import { FormField, FormRow } from '@/components/common/ui/FormShell';
import { useTranslations } from '@/lib/i18n';

/** The draft specification (WAG_SPEC_URL in lib/iam/workloadGrant.ts; not imported: this is a client file). */
const SPEC_URL = 'https://datatracker.ietf.org/doc/draft-carleton-workload-authz-grant/';

export interface WorkloadGrantIssuerInfo {
  issuer: string;
  jwksUri: string;
}

export interface WorkloadGrantFormValues {
  authorizationServer: string;
  resource: string;
  scope: string;
  audTenant: string;
}

export const emptyWorkloadGrantValues = (): WorkloadGrantFormValues => ({ authorizationServer: '', resource: '', scope: '', audTenant: '' });

/** The stored settings (`upstreamAuth.workloadGrant`, `connection.workloadGrant`) as form values. */
export function workloadGrantValuesFrom(config: unknown): WorkloadGrantFormValues {
  const raw = config && typeof config === 'object' ? (config as Record<string, unknown>) : {};
  const text = (value: unknown) => (typeof value === 'string' ? value : '');
  return {
    authorizationServer: text(raw.authorizationServer),
    resource: text(raw.resource),
    scope: text(raw.scope),
    audTenant: text(raw.audTenant),
  };
}

/** The form values as the API takes them: empty fields left out. */
export function workloadGrantPayload(values: WorkloadGrantFormValues): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ['authorizationServer', 'resource', 'scope', 'audTenant'] as const) {
    const value = values[key].trim();
    if (value) out[key] = value;
  }
  return out;
}

const isHttpUrl = (value: string): boolean => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
};

/** Whether the values can be saved (the server checks them again). */
export function workloadGrantValuesValid(values: WorkloadGrantFormValues): boolean {
  const server = values.authorizationServer.trim();
  const resource = values.resource.trim();
  return (!server || isHttpUrl(server)) && (!resource || isHttpUrl(resource));
}

export function WorkloadCopyLine({ label, value }: { label: string; value: string }) {
  const t = useTranslations('workloadGrant');
  return (
    <Group gap="xs" wrap="nowrap" align="center">
      <Text size="xs" c="dimmed" w={140} style={{ flexShrink: 0 }}>{label}</Text>
      <Text size="xs" ff="monospace" style={{ wordBreak: 'break-all', flex: 1 }}>{value}</Text>
      <CopyButton value={value} timeout={1500}>
        {({ copied, copy }) => (
          <Tooltip label={copied ? t('copied') : t('copy')} withArrow>
            <ActionIcon
              variant="subtle"
              size="sm"
              color={copied ? 'teal' : 'gray'}
              onClick={copy}
              aria-label={copied ? t('copied') : t('copy')}
            >
              {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
            </ActionIcon>
          </Tooltip>
        )}
      </CopyButton>
    </Group>
  );
}

/** The agent identifiers (`sub`) Console's grants carry, as a pattern an authorization server can match. */
function subjectPattern(info: WorkloadGrantIssuerInfo): string | null {
  const match = /\/api\/public\/identity\/([^/]+)$/.exec(info.issuer);
  if (!match) return null;
  try {
    return `wimse://${new URL(info.issuer).host}/workspace/${match[1]}/…`;
  } catch {
    return null;
  }
}

export default function WorkloadGrantFields({
  values,
  onChange,
  info,
  disabled,
}: {
  values: WorkloadGrantFormValues;
  onChange: (next: WorkloadGrantFormValues) => void;
  info?: WorkloadGrantIssuerInfo | null;
  disabled?: boolean;
}) {
  const t = useTranslations('workloadGrant');
  const set = (key: keyof WorkloadGrantFormValues) => (event: React.ChangeEvent<HTMLInputElement>) =>
    onChange({ ...values, [key]: event.currentTarget.value });
  const subjects = info ? subjectPattern(info) : null;
  return (
    <Stack gap="sm" data-testid="workload-grant-fields">
      <Text size="sm" c="dimmed">{t('summary')}</Text>
      <Text size="xs" c="dimmed">{t('adminOnly')}</Text>
      {info ? (
        <Stack gap={6}>
          <Text size="xs" c="dimmed">{t('registerHint')}</Text>
          <WorkloadCopyLine label={t('issuer')} value={info.issuer} />
          <WorkloadCopyLine label={t('jwks')} value={info.jwksUri} />
          {subjects ? <WorkloadCopyLine label={t('subject')} value={subjects} /> : null}
        </Stack>
      ) : null}
      <FormRow cols={2}>
        <FormField label={t('authorizationServer')} hint={t('authorizationServerHint')} optional>
          <TextInput
            autoComplete="off"
            placeholder="https://auth.example.com"
            value={values.authorizationServer}
            onChange={set('authorizationServer')}
            disabled={disabled}
            error={values.authorizationServer.trim() && !isHttpUrl(values.authorizationServer.trim()) ? ' ' : undefined}
          />
        </FormField>
        <FormField label={t('resource')} hint={t('resourceHint')} optional>
          <TextInput
            autoComplete="off"
            placeholder="https://mcp.example.com/mcp"
            value={values.resource}
            onChange={set('resource')}
            disabled={disabled}
            error={values.resource.trim() && !isHttpUrl(values.resource.trim()) ? ' ' : undefined}
          />
        </FormField>
      </FormRow>
      <FormRow cols={2}>
        <FormField label={t('scope')} hint={t('scopeHint')} optional>
          <TextInput autoComplete="off" value={values.scope} onChange={set('scope')} disabled={disabled} />
        </FormField>
        <FormField label={t('audTenant')} hint={t('audTenantHint')} optional>
          <TextInput autoComplete="off" value={values.audTenant} onChange={set('audTenant')} disabled={disabled} />
        </FormField>
      </FormRow>
      <Anchor href={SPEC_URL} target="_blank" rel="noopener noreferrer" size="sm">
        <Group gap={4} wrap="nowrap" component="span">
          {t('learnMore')}
          <IconExternalLink size={14} />
        </Group>
      </Anchor>
    </Stack>
  );
}
