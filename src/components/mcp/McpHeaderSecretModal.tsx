'use client';

/**
 * Creating or replacing the connector secret of a hosted MCP server (the value a client that cannot hold an API token
 * sends in the server's custom header). The admin types one or lets Cognipeer generate one.
 *
 * What a screen must never do with it: a generated value is shown ONCE, in this dialog's state, and is gone from the
 * DOM when the dialog closes; a typed value is never echoed back by the server. Neither goes into storage, the
 * address, a notification or a log.
 */
import { useState } from 'react';
import {
  ActionIcon,
  Alert,
  Button,
  Checkbox,
  CopyButton,
  Group,
  Modal,
  PasswordInput,
  SegmentedControl,
  Select,
  Stack,
  Text,
  Textarea,
  Tooltip,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconAlertTriangle, IconCheck, IconCopy } from '@tabler/icons-react';
import { ApiError, apiPost } from '@/lib/api/client';
import { useTranslations } from '@/lib/i18n';
import {
  MCP_HEADER_NAME_MAX_LENGTH,
  mcpHeaderNameProblemKind,
  type McpHeaderNameProblemKind,
} from '@/lib/services/mcp/headerAuth';
import {
  HEADER_SECRET_MAX_LENGTH,
  HEADER_SECRET_MIN_LENGTH,
  HEADER_SECRET_WARNING_CODES,
  headerSecretProblemKind,
  headerSecretWarnings,
  isHeaderSecretWarning,
  type HeaderSecretProblemKind,
  type HeaderSecretWarning,
} from '@/lib/services/mcp/headerSecretPolicy';

/** The `mcpHeaderAuth` key of the text for a problem with a header name. */
export function headerNameErrorKey(kind: McpHeaderNameProblemKind): string {
  switch (kind) {
    case 'required':
      return 'errors.required';
    case 'format':
      return 'errors.format';
    case 'authorization':
      return 'errors.authorization';
    case 'reserved':
      return 'errors.reserved';
  }
}

/** The translated problem with `name` as a header name (the shared validator decides), or undefined when it is usable. */
export function headerNameErrorText(
  name: string,
  t: (key: string, values?: Record<string, string | number>) => string,
): string | undefined {
  const kind = mcpHeaderNameProblemKind(name);
  return kind ? t(headerNameErrorKey(kind), { max: MCP_HEADER_NAME_MAX_LENGTH, name: name.trim() }) : undefined;
}

/** The status of a server's secret as the API answers it: facts only, never the value, a digest or a salt. */
export interface McpHeaderSecretStatus {
  set: boolean;
  source?: 'generated' | 'custom';
  /** The last characters of a GENERATED value. */
  hint?: string;
  /** Characters of a typed value. */
  length?: number;
  generation?: number;
  setAt?: string;
  /** Who set it (an account id). */
  setBy?: string;
  /** While the previous secret still works after a replace. */
  previousValidUntil?: string;
}

/** Reads a status from an API answer, field by field, so a missing or odd one reads as "not set". */
export function readHeaderSecretStatus(raw: unknown): McpHeaderSecretStatus {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { set: false };
  const record = raw as Record<string, unknown>;
  if (record.set !== true) return { set: false };
  const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
  const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
  return {
    set: true,
    ...(record.source === 'generated' || record.source === 'custom' ? { source: record.source } : {}),
    ...(text(record.hint) ? { hint: text(record.hint) } : {}),
    ...(count(record.length) !== undefined ? { length: count(record.length) } : {}),
    ...(count(record.generation) !== undefined ? { generation: count(record.generation) } : {}),
    ...(text(record.setAt) ? { setAt: text(record.setAt) } : {}),
    ...(text(record.setBy) ? { setBy: text(record.setBy) } : {}),
    ...(text(record.previousValidUntil) ? { previousValidUntil: text(record.previousValidUntil) } : {}),
  };
}

export type McpHeaderSecretMode = 'generate' | 'custom';
export type McpHeaderSecretGrace = 'none' | '1h' | '24h';

const GRACE_SECONDS: Record<McpHeaderSecretGrace, number> = { none: 0, '1h': 60 * 60, '24h': 24 * 60 * 60 };

/** The overlap, in seconds, for a choice of the select. */
export function graceSecondsOf(choice: McpHeaderSecretGrace): number {
  return GRACE_SECONDS[choice];
}

/** The `mcpHeaderAuth` key of the text for a problem with a typed value. */
export function secretProblemKey(kind: HeaderSecretProblemKind): string {
  switch (kind) {
    case 'short':
      return 'secret.errors.short';
    case 'long':
      return 'secret.errors.long';
    case 'edges':
      return 'secret.errors.edges';
    case 'api_token':
      return 'secret.errors.apiToken';
    case 'type':
    case 'charset':
      return 'secret.errors.charset';
  }
}

/** The `mcpHeaderAuth` key of the text for a weak shape. */
export function secretWarningKey(warning: HeaderSecretWarning): string {
  switch (warning) {
    case 'low_variety':
      return 'secret.warnings.lowVariety';
    case 'context':
      return 'secret.warnings.context';
    case 'common':
      return 'secret.warnings.common';
  }
}

/**
 * The `mcpHeaderAuth` key of the text for a refused request: by the code the API sent (`header_auth_required`,
 * `header_secret_unsupported`, `header_secret_changed`, `weak_header_secret`, `header_secret_is_api_token`) or, without
 * one, by the status (403: no admin permission).
 * `null`: no specific text, the screen shows its general failure line.
 */
export function secretServerErrorKey(status: number, code?: string): string | null {
  if (code === 'header_auth_required') return 'secret.serverErrors.requiresHeaderAuth';
  if (code === 'header_secret_unsupported') return 'secret.serverErrors.unsupported';
  if (code === 'header_secret_changed') return 'secret.serverErrors.changed';
  if (code === 'weak_header_secret') return 'secret.serverErrors.weak';
  if (code === 'header_secret_is_api_token') return 'secret.serverErrors.apiToken';
  if (status === 403) return 'secret.serverErrors.forbidden';
  return null;
}

export interface McpHeaderSecretModalProps {
  opened: boolean;
  onClose: () => void;
  serverId: string;
  serverKey: string;
  serverName: string;
  /** A secret exists: this dialog replaces it (and offers the overlap). */
  replacing: boolean;
  /** Which way the dialog opens (the admin can switch). */
  initialMode?: McpHeaderSecretMode;
  /** The secret was stored: the new status. The value itself never leaves this dialog. */
  onSaved: (status: McpHeaderSecretStatus) => void;
}

export default function McpHeaderSecretModal({
  opened,
  onClose,
  serverId,
  serverKey,
  serverName,
  replacing,
  initialMode = 'generate',
  onSaved,
}: McpHeaderSecretModalProps) {
  const t = useTranslations('mcpHeaderAuth');
  const [mode, setMode] = useState<McpHeaderSecretMode>(initialMode);
  const [value, setValue] = useState('');
  const [grace, setGrace] = useState<McpHeaderSecretGrace>('none');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The generated value, shown once. It lives here and nowhere else. */
  const [shown, setShown] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);
  /** "Use this value anyway": a typed value with weak shapes is sent only when this is ticked. */
  const [acceptWeak, setAcceptWeak] = useState(false);
  /**
   * The weak shapes the server found in the value it just refused (`weak_header_secret`), for the case where it judges
   * differently from this screen (it also knows the workspace's name). `null`: no such refusal. Any edit clears it.
   */
  const [serverWarnings, setServerWarnings] = useState<HeaderSecretWarning[] | null>(null);

  // Every opening starts clean, and so does every closing: what was typed or shown never outlives the dialog.
  const [wasOpen, setWasOpen] = useState(opened);
  if (opened !== wasOpen) {
    setWasOpen(opened);
    setMode(initialMode);
    setValue('');
    setGrace('none');
    setBusy(false);
    setError(null);
    setShown(null);
    setLeaving(false);
    setAcceptWeak(false);
    setServerWarnings(null);
  }

  const problem = mode === 'custom' && value ? headerSecretProblemKind(value) : null;
  const typedWarnings = mode === 'custom' && value && !problem ? headerSecretWarnings(value, { serverKey, serverName }) : [];
  const warnings = HEADER_SECRET_WARNING_CODES.filter((code) => typedWarnings.includes(code) || serverWarnings?.includes(code));
  // A weak value needs the admin's confirmation (the server refuses it otherwise).
  const weak = mode === 'custom' && !problem && value !== '' && (warnings.length > 0 || serverWarnings !== null);
  const canSubmit = !busy
    && (mode === 'generate' || (value.length > 0 && headerSecretProblemKind(value) === null && (!weak || acceptWeak)));

  const close = () => {
    // Out of the state first: the value is gone from the page before the dialog's exit animation ends.
    setShown(null);
    setValue('');
    setLeaving(false);
    setAcceptWeak(false);
    setServerWarnings(null);
    onClose();
  };

  // Closing while a request is out would lose a generated value; closing the one-time view asks once.
  const requestClose = () => {
    if (busy) return;
    if (shown !== null && !leaving) {
      setLeaving(true);
      return;
    }
    close();
  };

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      const body: Record<string, unknown> = mode === 'generate' ? { mode } : { mode, value };
      if (mode === 'custom' && weak && acceptWeak) body.acceptWeak = true;
      if (replacing && grace !== 'none') body.graceSeconds = graceSecondsOf(grace);
      const data = await apiPost<{ headerSecret?: unknown; value?: unknown; warnings?: unknown }>(
        `/api/mcp/${encodeURIComponent(serverId)}/header-secret`,
        body,
      );
      onSaved(readHeaderSecretStatus(data?.headerSecret));
      if (mode === 'generate' && typeof data?.value === 'string' && data.value) {
        setValue('');
        setShown(data.value);
        return;
      }
      const reasons = (Array.isArray(data?.warnings) ? data.warnings : [])
        .filter(isHeaderSecretWarning)
        .map((code) => t(secretWarningKey(code)).toLowerCase());
      notifications.show(reasons.length
        ? { color: 'orange', message: t('secret.savedWeak', { reasons: reasons.join('; ') }) }
        : { color: 'teal', message: t('secret.saved') });
      close();
    } catch (err) {
      const key = err instanceof ApiError ? secretServerErrorKey(err.status, err.code) : null;
      if (err instanceof ApiError && err.code === 'weak_header_secret') {
        // The server judged the value weak (this screen may not have): show why and ask for the confirmation.
        const sent = (err.payload as { warnings?: unknown } | undefined)?.warnings;
        setServerWarnings(Array.isArray(sent) ? sent.filter(isHeaderSecretWarning) : []);
        setAcceptWeak(false);
      }
      setError(key ? t(key) : t('secret.failed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      opened={opened}
      onClose={requestClose}
      title={replacing ? t('secret.modal.replaceTitle') : t('secret.modal.createTitle')}
      centered
      size="lg"
      closeOnClickOutside={false}
      closeButtonProps={{ 'aria-label': t('secret.modal.close') }}
    >
      {shown !== null ? (
        <Stack gap="md">
          <Alert color="orange" variant="light" icon={<IconAlertTriangle size={16} />} title={t('secret.once.title')}>
            {t('secret.once.body')}
          </Alert>
          <Group gap="xs" wrap="nowrap" align="flex-end">
            {/* A textarea, not a one-line input: on a narrow screen the whole value wraps instead of being clipped. */}
            <Textarea
              style={{ flex: 1, minWidth: 0 }}
              label={t('secret.once.valueLabel')}
              value={shown}
              readOnly
              autosize
              minRows={1}
              maxRows={4}
              autoComplete="off"
              spellCheck={false}
              data-autofocus
              data-lpignore="true"
              data-1p-ignore="true"
              styles={{
                input: {
                  fontFamily: 'var(--mantine-font-family-monospace)',
                  fontSize: 12,
                  overflowWrap: 'anywhere',
                  wordBreak: 'break-all',
                  resize: 'none',
                },
              }}
              onFocus={(event) => event.currentTarget.select()}
            />
            <CopyButton value={shown} timeout={2000}>
              {({ copied, copy }) => (
                <Tooltip label={copied ? t('secret.once.copied') : t('secret.once.copy')}>
                  <ActionIcon
                    size="lg"
                    variant="filled"
                    color={copied ? 'teal' : 'blue'}
                    aria-label={t('secret.once.copy')}
                    onClick={copy}
                  >
                    {copied ? <IconCheck size={16} /> : <IconCopy size={16} />}
                  </ActionIcon>
                </Tooltip>
              )}
            </CopyButton>
          </Group>
          {leaving ? (
            <Alert color="red" variant="light" role="alert">
              <Text size="sm">{t('secret.once.leave')}</Text>
              <Group mt="xs" gap="xs">
                <Button size="xs" onClick={() => setLeaving(false)}>{t('secret.once.leaveBack')}</Button>
                <Button size="xs" variant="default" color="red" onClick={close}>{t('secret.once.leaveClose')}</Button>
              </Group>
            </Alert>
          ) : null}
          <Group justify="flex-end">
            <Button onClick={close}>{t('secret.once.done')}</Button>
          </Group>
        </Stack>
      ) : (
        <form
          autoComplete="off"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <Stack gap="md">
            <SegmentedControl
              fullWidth
              aria-label={t('secret.modal.mode')}
              value={mode}
              onChange={(next) => {
                setMode(next as McpHeaderSecretMode);
                setAcceptWeak(false);
                setServerWarnings(null);
                setError(null);
              }}
              data={[
                { value: 'generate', label: t('secret.generate') },
                { value: 'custom', label: t('secret.custom') },
              ]}
            />

            {mode === 'generate' ? (
              <Text size="sm" c="dimmed">{t('secret.modal.generateText')}</Text>
            ) : (
              <div>
                <PasswordInput
                  label={t('secret.value.label')}
                  description={t('secret.value.hint', { min: HEADER_SECRET_MIN_LENGTH })}
                  value={value}
                  onChange={(event) => {
                    setValue(event.currentTarget.value);
                    // A confirmation belongs to the value it was given for.
                    setAcceptWeak(false);
                    setServerWarnings(null);
                    setError(null);
                  }}
                  autoComplete="off"
                  spellCheck={false}
                  data-autofocus
                  data-lpignore="true"
                  data-1p-ignore="true"
                  error={problem
                    ? t(secretProblemKey(problem), { min: HEADER_SECRET_MIN_LENGTH, max: HEADER_SECRET_MAX_LENGTH })
                    : undefined}
                />
                {weak ? (
                  <Stack gap={4} mt={6}>
                    <Stack gap={2} aria-live="polite">
                      {warnings.map((warning) => (
                        <Text key={warning} size="xs" c="orange">{t(secretWarningKey(warning))}</Text>
                      ))}
                      <Text size="xs" c="dimmed">{t('secret.warnings.proceed')}</Text>
                    </Stack>
                    <Checkbox
                      size="xs"
                      label={t('secret.warnings.accept')}
                      checked={acceptWeak}
                      onChange={(event) => {
                        setAcceptWeak(event.currentTarget.checked);
                        setError(null);
                      }}
                    />
                  </Stack>
                ) : null}
              </div>
            )}

            {replacing ? (
              <div>
                <Select
                  label={t('secret.grace.label')}
                  description={t('secret.grace.hint')}
                  allowDeselect={false}
                  value={grace}
                  onChange={(next) => next && setGrace(next as McpHeaderSecretGrace)}
                  data={[
                    { value: 'none', label: t('secret.grace.none') },
                    { value: '1h', label: t('secret.grace.1h') },
                    { value: '24h', label: t('secret.grace.24h') },
                  ]}
                />
                <Text size="xs" c="dimmed" mt={6}>{t('secret.modal.replaceNote')}</Text>
              </div>
            ) : null}

            {error ? <Text size="sm" c="red" role="alert">{error}</Text> : null}

            <Group justify="flex-end">
              <Button variant="default" onClick={close} disabled={busy}>{t('secret.modal.cancel')}</Button>
              <Button type="submit" loading={busy} disabled={!canSubmit}>
                {mode === 'generate' ? t('secret.modal.submitGenerate') : t('secret.modal.submitCustom')}
              </Button>
            </Group>
          </Stack>
        </form>
      )}
    </Modal>
  );
}
