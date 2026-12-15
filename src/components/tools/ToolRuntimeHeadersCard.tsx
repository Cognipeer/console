'use client';

/**
 * The runtime header policy of a Tool: whether API, A2A and realtime callers may pass per-request headers to the
 * upstream, and which. A tool that accepts caller headers passes on only the headers listed here (case-insensitive):
 * an accepting tool with no name passes on nothing, and the server refuses to save the switch on with an empty list.
 * So the switch on opens the list and nothing is saved until a name is there; the switch off saves at once. The
 * "list a name" error is shown once the person has worked in the list (added or removed a name, or left the field), not
 * the moment the switch is turned on.
 */

import { useEffect, useMemo, useState } from 'react';
import { Button, Group, Paper, Switch, TagsInput, Text } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { apiPut, errorMessage } from '@/lib/api/client';
import { useTranslations } from '@/lib/i18n';
import type { ToolView } from '@/lib/services/tools';

export interface ToolRuntimeHeadersPolicy {
  allow?: boolean;
  allowedNames?: string[];
}

/** The policy a tool stores, read defensively (metadata is free-form). */
export function readRuntimeHeadersPolicy(metadata: Record<string, unknown> | undefined): ToolRuntimeHeadersPolicy {
  const raw = metadata?.runtimeHeaders;
  if (!raw || typeof raw !== 'object') return {};
  const record = raw as Record<string, unknown>;
  return {
    allow: record.allow === true,
    allowedNames: Array.isArray(record.allowedNames)
      ? record.allowedNames.filter((name): name is string => typeof name === 'string')
      : [],
  };
}

/** The names as the server keeps them: trimmed, without blanks and duplicates (a header name is case-insensitive). */
export function cleanHeaderNames(names: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of names) {
    const name = raw.trim();
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push(name);
  }
  return out;
}

export interface ToolRuntimeHeadersCardProps {
  toolId: string;
  metadata: Record<string, unknown> | undefined;
  /** A connector's tool: shown, not changed. */
  readOnly?: boolean;
  onToolUpdated: (tool: ToolView) => void;
}

export default function ToolRuntimeHeadersCard({ toolId, metadata, readOnly = false, onToolUpdated }: ToolRuntimeHeadersCardProps) {
  const t = useTranslations('toolReview.headers');
  const stored = useMemo(() => readRuntimeHeadersPolicy(metadata), [metadata]);
  const storedNames = useMemo(() => cleanHeaderNames(stored.allowedNames ?? []), [stored.allowedNames]);
  const storedKey = storedNames.join('\n');
  // The switch can be on here before it is stored (a name is still to be added), so it is state of its own.
  const [allow, setAllow] = useState(stored.allow === true);
  const [names, setNames] = useState<string[]>(storedNames);
  const [saving, setSaving] = useState(false);
  // Has the person worked in the list since the switch went on? Until then an empty list is a prompt, not an error.
  const [touched, setTouched] = useState(false);

  useEffect(() => {
    setAllow(stored.allow === true);
    setNames(storedNames);
    setTouched(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stored.allow, storedKey]);

  const cleaned = cleanHeaderNames(names);
  const changed = allow !== (stored.allow === true) || cleaned.join('\n') !== storedKey;
  const needsName = allow && cleaned.length === 0;

  const save = async (policy: { allow: true; allowedNames: string[] } | null) => {
    setSaving(true);
    try {
      const data = await apiPut<{ tool: ToolView }>(`/api/tools/${toolId}`, { runtimeHeaders: policy });
      onToolUpdated(data.tool);
      notifications.show({ title: t('saved'), message: '', color: 'teal' });
    } catch (err) {
      notifications.show({ title: t('failed'), message: errorMessage(err, ''), color: 'red' });
      // What the screen shows is what is stored again.
      setAllow(stored.allow === true);
      setNames(storedNames);
      setTouched(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Paper withBorder p="md" radius="md" data-testid="tool-runtime-headers">
      <Text size="xs" c="dimmed" tt="uppercase" fw={600}>{t('title')}</Text>
      <Switch
        mt="xs"
        size="sm"
        disabled={readOnly || saving}
        label={t('switch')}
        checked={allow}
        data-testid="tool-runtime-headers-switch"
        onChange={(event) => {
          const on = event.currentTarget.checked;
          setAllow(on);
          setTouched(false);
          // Off is saved at once; on waits for a name (the server refuses the switch on with none).
          if (!on) void save(null);
        }}
      />
      <Text size="xs" c="dimmed" mt={6}>{t('description')}</Text>
      {allow ? (
        <>
          <TagsInput
            mt="sm"
            size="xs"
            label={t('names.label')}
            description={t('names.help')}
            placeholder={t('names.placeholder')}
            value={names}
            disabled={readOnly || saving}
            error={needsName && touched ? t('names.required') : undefined}
            data-testid="tool-runtime-headers-names"
            onChange={(next) => {
              setTouched(true);
              setNames(next);
            }}
            onBlur={() => setTouched(true)}
          />
          {readOnly ? null : (
            <Group justify="flex-end" mt="xs">
              <Button
                size="compact-sm"
                color="teal"
                loading={saving}
                disabled={!changed || needsName}
                data-testid="tool-runtime-headers-save"
                onClick={() => void save({ allow: true, allowedNames: cleaned })}
              >
                {t('save')}
              </Button>
            </Group>
          )}
        </>
      ) : null}
    </Paper>
  );
}
