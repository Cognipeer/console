'use client';

/** Bits the OAuth apps screens share: error texts, the warnings of an app, a copyable value. */
import { useCallback } from 'react';
import { ActionIcon, Badge, CopyButton, Group, Tooltip } from '@mantine/core';
import { IconCheck, IconCopy } from '@tabler/icons-react';
import { ApiError } from '@/lib/api/client';
import type { OAuthApp } from '@/lib/api/queries/oauthApps';
import { useTranslations } from '@/lib/i18n';

export const OAUTH_NS = 'oauthApps';

/** The text of a refusal: the screen's own wording for a known code, else what the server said. */
export function useErrorText() {
  const t = useTranslations(OAUTH_NS);
  return useCallback((error: unknown, code?: string) => {
    const key = code ?? (error instanceof ApiError ? error.code : undefined);
    if (key) {
      const text = t(`errors.codes.${key}`);
      if (text !== `${OAUTH_NS}.errors.codes.${key}`) return text;
    }
    if (error instanceof ApiError && error.message) return error.message;
    return t('errors.generic');
  }, [t]);
}

/** The field and details of a refusal (`{ field, details }` in the body). */
export function refusalOf(error: unknown): { code?: string; field?: string; details?: Record<string, unknown> } {
  if (!(error instanceof ApiError)) return {};
  const payload = (error.payload ?? {}) as { field?: unknown; details?: unknown };
  return {
    ...(error.code ? { code: error.code } : {}),
    ...(typeof payload.field === 'string' ? { field: payload.field } : {}),
    ...(payload.details && typeof payload.details === 'object' ? { details: payload.details as Record<string, unknown> } : {}),
  };
}

export function AppWarnings({ app }: { app: Pick<OAuthApp, 'warnings'> }) {
  const t = useTranslations(OAUTH_NS);
  if (!app.warnings.length) return null;
  return (
    <Group gap={4} wrap="wrap">
      {app.warnings.map((warning) => (
        <Badge key={warning} size="xs" variant="light" color={warning === 'secret_expiring' ? 'orange' : 'red'}>
          {t(`warnings.${warning}`)}
        </Badge>
      ))}
    </Group>
  );
}

export function CopyValue({ value, label }: { value: string; label: string }) {
  return (
    <Group gap={6} wrap="nowrap" style={{ minWidth: 0 }}>
      <code className="ds-mono" style={{ fontSize: 12, wordBreak: 'break-all' }}>{value}</code>
      <CopyButton value={value} timeout={1500}>
        {({ copied, copy }) => (
          <Tooltip label={label} withArrow>
            <ActionIcon variant="subtle" size="sm" onClick={copy} aria-label={label}>
              {copied ? <IconCheck size={14} aria-hidden /> : <IconCopy size={14} aria-hidden />}
            </ActionIcon>
          </Tooltip>
        )}
      </CopyButton>
    </Group>
  );
}

export function formatDate(value: string | undefined, locale: string): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleDateString(locale, { year: 'numeric', month: 'short', day: 'numeric' });
}

export function formatDateTime(value: string | undefined, locale: string): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' });
}
