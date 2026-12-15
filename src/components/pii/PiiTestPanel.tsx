'use client';

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Badge,
  Box,
  Button,
  Code,
  Group,
  Paper,
  Stack,
  Text,
  Textarea,
  Tooltip,
} from '@mantine/core';
import {
  PII_GROUP_COLOR,
  PII_TEST_EXAMPLES,
  buildSegments,
  formatMs,
  groupsInUse,
  piiGroupOf,
} from './piiTestHelpers';
import { notifications } from '@mantine/notifications';
import DataGrid, { type DataGridColumn } from '@/components/common/ui/DataGrid';
import { useLocale, useTranslations } from '@/lib/i18n';
import { errorMessage } from '@/lib/api/client';
import { usePiiScan } from '@/lib/api/queries/pii';
import type { PiiAction, PiiEngine } from '@/lib/services/pii/types';
import type { PiiCustomPatternForm } from './PiiPolicyEditor';

interface Finding {
  category: string;
  source: 'builtin' | 'custom';
  severity: 'low' | 'medium' | 'high';
  value: string;
  start: number;
  end: number;
  label: string;
  message: string;
  action: PiiAction;
  block: boolean;
  replacement: string;
  confidence?: number;
  detector?: 'pattern' | 'dictionary' | 'ner';
  evidence?: string[];
}

interface ScanResult {
  findings: Finding[];
  outputText: string;
  inputLength: number;
  vault?: Record<string, { value: string; category: string }>;
}

interface Props {
  categories: Record<string, boolean>;
  customPatterns: PiiCustomPatternForm[];
  languages: string[];
  /** Which detector to test against — reflects the (possibly unsaved) draft's
   *  current selection, not necessarily what the saved policy still has. */
  engine: PiiEngine;
  /** The draft's `detection` settings — same caveat as `engine`. */
  minConfidence: number;
  contextBoost: boolean;
}

type VaultRow = { token: string; value: string; category: string };
type FindingRow = { f: Finding; below: boolean; key: string };

/** Row identity for matching a threshold-free scan against the filtered one. */
const findingKey = (f: Finding) => `${f.category}:${f.start}:${f.end}`;

export default function PiiTestPanel({ categories, customPatterns, languages, engine, minConfidence, contextBoost }: Props) {
  const t = useTranslations('pii.test');
  const tSev = useTranslations('pii.severity');
  const locale = useLocale();

  const [text, setText] = useState(PII_TEST_EXAMPLES[0].text);
  const [activeExample, setActiveExample] = useState<string>(PII_TEST_EXAMPLES[0].key);
  const [result, setResult] = useState<ScanResult | null>(null);
  /** The text `result` was computed for: finding offsets refer to it, not to what is typed now. */
  const [ranText, setRanText] = useState('');
  /** Client-side latency of the last run, ms. */
  const [elapsed, setElapsed] = useState<number | null>(null);
  /** Id of the latest run; an older run that finishes later is dropped. */
  const runId = useRef(0);
  /** Findings the threshold dropped, shown greyed so the threshold's effect is visible. */
  const [ignored, setIgnored] = useState<Finding[]>([]);
  /** Threshold the shown result was produced with (the draft may change after the run). */
  const [ranThreshold, setRanThreshold] = useState(0);
  const [activeAction, setActiveAction] = useState<'detect' | 'redact' | 'mask' | 'tokenize' | null>(null);
  const [running, setRunning] = useState(false);
  const scan = usePiiScan<ScanResult>();

  const autoTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const run = async (action: 'detect' | 'redact' | 'mask' | 'tokenize', auto = false) => {
    if (!auto && autoTimer.current) {
      // a manual action wins over a pending debounced auto-run
      clearTimeout(autoTimer.current);
      autoTimer.current = null;
    }
    if (!text.trim()) return;
    const id = ++runId.current;
    const runText = text;
    setRunning(true);
    setActiveAction(action);
    try {
      const t0 = performance.now();
      const post = (op: string, threshold: number) =>
        scan.mutateAsync({
          op,
          body: {
            text: runText,
            categories,
            customPatterns,
            languages,
            locale,
            engine,
            detection: { minConfidence: threshold, contextBoost },
          },
        });
      const [data, unfiltered] = await Promise.all([
        post(action, minConfidence),
        minConfidence > 0 ? post('detect', 0) : Promise.resolve(null),
      ]);
      if (id !== runId.current) return; // a newer run started meanwhile
      const kept = new Set(data.findings.map(findingKey));
      setResult(data);
      setRanText(runText);
      setElapsed(performance.now() - t0);
      setIgnored(unfiltered ? unfiltered.findings.filter((f) => !kept.has(findingKey(f))) : []);
      setRanThreshold(minConfidence);
    } catch (err) {
      if (id !== runId.current) return;
      notifications.show({
        id: 'pii-test-error',
        title: 'PII',
        message: errorMessage(err, ''),
        color: 'red',
      });
    } finally {
      if (id === runId.current) setRunning(false);
    }
  };

  // Auto-run: redact (findings and redacted text in one call) ~400 ms after typing stops, or after the
  // draft configuration changes. The server is never called for empty text.
  const configKey = useMemo(
    () => JSON.stringify([categories, customPatterns, languages, engine, minConfidence, contextBoost, locale]),
    [categories, customPatterns, languages, engine, minConfidence, contextBoost, locale],
  );
  const runRef = useRef(run);
  runRef.current = run;
  useEffect(() => {
    if (!text.trim()) {
      runId.current += 1; // drop any run still in flight
      setResult(null);
      setIgnored([]);
      setElapsed(null);
      setRunning(false);
      return;
    }
    const timer = setTimeout(() => {
      autoTimer.current = null;
      void runRef.current('redact', true);
    }, 400);
    autoTimer.current = timer;
    return () => {
      clearTimeout(timer);
      if (autoTimer.current === timer) autoTimer.current = null;
    };
  }, [text, configKey]);

  const findings = useMemo(() => result?.findings ?? [], [result]);
  const segments = useMemo(() => buildSegments(ranText, findings), [ranText, findings]);
  const legend = useMemo(() => groupsInUse(findings), [findings]);
  const outputLabel = activeAction === 'redact' || activeAction === null ? t('redactedText') : t('output');

  const dim = (below: boolean, node: ReactNode) => (below ? <div style={{ opacity: 0.5 }}>{node}</div> : node);

  const vaultCols: DataGridColumn<VaultRow>[] = [
    { key: 'token', label: 'Token', render: (r) => <Code>{r.token}</Code> },
    { key: 'value', label: t('value'), render: (r) => r.value },
    { key: 'category', label: t('category'), render: (r) => r.category },
  ];

  const findingColumns: DataGridColumn<FindingRow>[] = [
    {
      key: 'category',
      label: t('category'),
      render: ({ f, below }) =>
        dim(
          below,
          <div>
            <Text size="xs" fw={500}>{f.label}</Text>
            <Text size="xs" c="dimmed">{f.category}</Text>
            {below && (
              <Badge size="xs" variant="outline" color="gray" mt={2}>{t('belowThreshold')}</Badge>
            )}
          </div>,
        ),
    },
    {
      key: 'severity',
      label: t('severity'),
      render: ({ f, below }) =>
        dim(
          below,
          <Badge size="xs" color={below ? 'gray' : f.severity === 'high' ? 'red' : f.severity === 'medium' ? 'orange' : 'gray'}>
            {tSev(f.severity)}
          </Badge>,
        ),
    },
    {
      key: 'value',
      label: t('value'),
      render: ({ f, below }) =>
        dim(
          below,
          <div style={{ fontFamily: 'var(--font-mono, monospace)', maxWidth: 320, wordBreak: 'break-all' }}>{f.value}</div>,
        ),
    },
    {
      key: 'confidence',
      label: t('confidence'),
      render: ({ f, below }) =>
        dim(
          below,
          <Text size="xs" fw={below ? 400 : 600} c={below || (f.confidence ?? 1) < ranThreshold ? 'dimmed' : undefined}>
            {typeof f.confidence === 'number' ? f.confidence.toFixed(2) : '—'}
          </Text>,
        ),
    },
    {
      key: 'evidence',
      label: t('evidence'),
      render: ({ f, below }) =>
        dim(below, <Text size="xs" c="dimmed">{f.evidence?.length ? f.evidence.join(' · ') : '—'}</Text>),
    },
    {
      key: 'offset',
      label: t('offset'),
      render: ({ f, below }) => dim(below, <Text size="xs" c="dimmed">{f.start}–{f.end}</Text>),
    },
  ];

  return (
    <Stack gap="md">
      <Group justify="space-between" align="flex-start" wrap="nowrap">
        <div>
          <Text fw={600} size="sm">{t('title')}</Text>
          <Text size="xs" c="dimmed">{t('subtitle')}</Text>
        </div>
        <Tooltip label={t('thresholdHint')}>
          <Badge variant="outline" color="gray">{t('threshold', { value: minConfidence.toFixed(2) })}</Badge>
        </Tooltip>
      </Group>

      <Group gap={8} role="group" aria-label={t('examplesLabel')}>
        {PII_TEST_EXAMPLES.map((ex) => {
          const on = activeExample === ex.key;
          return (
            <Button
              key={ex.key}
              size="compact-sm"
              radius="xl"
              variant={on ? 'light' : 'default'}
              color="teal"
              aria-pressed={on}
              onClick={() => {
                setActiveExample(ex.key);
                setText(ex.text);
              }}
            >
              {t(`examples.${ex.key}`)}
            </Button>
          );
        })}
      </Group>

      <Textarea
        label={t('input')}
        description={t('autoRunHint')}
        placeholder={t('inputPlaceholder')}
        value={text}
        onChange={(e) => {
          setActiveExample('');
          setText(e.currentTarget.value);
        }}
        minRows={6}
        autosize
        styles={{ input: { fontFamily: 'var(--font-mono, monospace)', fontSize: 13 } }}
      />

      <Group>
        <Button
          variant={activeAction === 'detect' ? 'filled' : 'light'}
          color="blue"
          loading={running && activeAction === 'detect'}
          onClick={() => void run('detect')}
          disabled={!text.trim()}
        >
          {t('runDetect')}
        </Button>
        <Button
          variant={activeAction === 'redact' ? 'filled' : 'light'}
          color="orange"
          loading={running && activeAction === 'redact'}
          onClick={() => void run('redact')}
          disabled={!text.trim()}
        >
          {t('runRedact')}
        </Button>
        <Button
          variant={activeAction === 'mask' ? 'filled' : 'light'}
          color="teal"
          loading={running && activeAction === 'mask'}
          onClick={() => void run('mask')}
          disabled={!text.trim()}
        >
          {t('runMask')}
        </Button>
        <Button
          variant={activeAction === 'tokenize' ? 'filled' : 'light'}
          color="grape"
          loading={running && activeAction === 'tokenize'}
          onClick={() => void run('tokenize')}
          disabled={!text.trim()}
        >
          {t('runTokenize')}
        </Button>
      </Group>

      {result && (
        <>
          <Group justify="space-between" aria-live="polite">
            <Text size="sm" fw={600}>
              {result.findings.length === 0
                ? t('noPiiFound')
                : t('summary', { count: result.findings.length, time: elapsed == null ? '' : formatMs(elapsed) })}
            </Text>
            {elapsed != null && result.findings.length === 0 && (
              <Text size="xs" c="dimmed" ff="var(--font-mono, monospace)">{formatMs(elapsed)}</Text>
            )}
          </Group>

          <Paper p="md" withBorder radius="md">
            <Text size="xs" fw={600} tt="uppercase" c="dimmed" mb={6} style={{ letterSpacing: '0.06em' }}>
              {t('detected')}
            </Text>
            <Text
              component="p"
              m={0}
              size="sm"
              style={{
                fontFamily: 'var(--font-mono, monospace)',
                lineHeight: 1.9,
                whiteSpace: 'pre-wrap',
                overflowWrap: 'anywhere',
              }}
            >
              {segments.map((s, i) => {
                const f = s.finding;
                if (!f) return <span key={i}>{s.text}</span>;
                const color = PII_GROUP_COLOR[piiGroupOf(f.category)];
                const tip = [
                  `${f.label} (${f.category})`,
                  typeof f.confidence === 'number' ? t('tipConfidence', { value: f.confidence.toFixed(2) }) : null,
                  f.detector ? t('tipDetector', { detector: f.detector }) : null,
                ]
                  .filter(Boolean)
                  .join(', ');
                return (
                  <Tooltip key={i} label={tip} withArrow multiline maw={320}>
                    <mark
                      // Focusable on purpose, like the docs demo: the tooltip (label, id, confidence,
                      // detector) must be reachable without a mouse.
                      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
                      tabIndex={0}
                      aria-label={`${f.label}: ${s.text}`}
                      style={{
                        borderRadius: 6,
                        padding: '2px 4px',
                        color: 'inherit',
                        cursor: 'help',
                        background: `var(--mantine-color-${color}-light)`,
                        boxShadow: `inset 0 -2px 0 var(--mantine-color-${color}-filled)`,
                      }}
                    >
                      {s.text}
                      <span
                        aria-hidden="true"
                        style={{
                          marginLeft: 5,
                          padding: '1px 5px',
                          borderRadius: 5,
                          fontFamily: 'var(--mantine-font-family)',
                          fontSize: 10,
                          fontWeight: 600,
                          letterSpacing: '0.03em',
                          textTransform: 'uppercase',
                          whiteSpace: 'nowrap',
                          verticalAlign: 1,
                          color: `var(--mantine-color-${color}-light-color)`,
                          background: 'var(--mantine-color-body)',
                        }}
                      >
                        {f.label}
                      </span>
                    </mark>
                  </Tooltip>
                );
              })}
            </Text>
            {legend.length > 0 && (
              <Group component="ul" gap="md" mt="sm" p={0} m={0} aria-label={t('colourKey')} style={{ listStyle: 'none' }}>
                {legend.map((g) => (
                  <Group component="li" key={g} gap={6} wrap="nowrap">
                    <Box
                      aria-hidden="true"
                      w={12}
                      h={12}
                      style={{
                        borderRadius: 4,
                        background: `var(--mantine-color-${PII_GROUP_COLOR[g]}-light)`,
                        boxShadow: `inset 0 0 0 1px var(--mantine-color-${PII_GROUP_COLOR[g]}-filled)`,
                      }}
                    />
                    <Text size="xs" c="dimmed">{t(`groups.${g}`)}</Text>
                  </Group>
                ))}
              </Group>
            )}
          </Paper>

          <Paper p="md" withBorder radius="md">
            <Text size="xs" fw={600} tt="uppercase" c="dimmed" mb={6} style={{ letterSpacing: '0.06em' }}>
              {outputLabel}
            </Text>
            <Code block style={{ fontSize: 13, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
              {result.outputText || ' '}
            </Code>
          </Paper>

          {result.vault && Object.keys(result.vault).length > 0 && (
            <Paper p="md" withBorder radius="sm">
              <Text size="sm" fw={600} mb="xs">{t('vault')}</Text>
              <DataGrid<VaultRow>
                records={Object.entries(result.vault).map(([token, entry]) => ({ token, ...entry }))}
                rowKey={(r) => r.token}
                columns={vaultCols}
              />
            </Paper>
          )}

          <Paper p="md" withBorder radius="sm">
            <Text size="sm" fw={600} mb="xs">{t('findings')}</Text>
            {result.findings.length === 0 && ignored.length === 0 ? (
              <Text size="sm" c="dimmed">{t('noFindings')}</Text>
            ) : (
              <DataGrid<FindingRow>
                records={[
                  ...result.findings.map((f) => ({ f, below: false })),
                  ...ignored.map((f) => ({ f, below: true })),
                ].map((row, i) => ({ ...row, key: `${row.f.category}-${row.f.start}-${i}` }))}
                rowKey={(row) => row.key}
                columns={findingColumns}
              />
            )}
          </Paper>
        </>
      )}
    </Stack>
  );
}
