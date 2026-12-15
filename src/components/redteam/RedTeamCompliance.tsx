'use client';

/**
 * Red Team > Compliance: the EU AI Act and OWASP (LLM 2025, Agentic 2026) view of the
 * latest conclusive scan of each campaign. It only reads the report the server builds
 * (`/api/redteam/compliance/report`) and the static legends (`.../mapping`); nothing is
 * re-judged here. The Markdown export is English only (see complianceExport.ts).
 */

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { systemCardUrlError } from './complianceForm';
import { Alert, Badge, Button, Card, Collapse, Group, Loader, Progress, Stack, Table, Text } from '@mantine/core';
import {
  IconAlertTriangle,
  IconBug,
  IconDownload,
  IconEye,
  IconExternalLink,
  IconRobot,
  IconShieldCheck,
  IconTarget,
} from '@tabler/icons-react';
import PageContainer, { PageHeader } from '@/components/common/ui/PageContainer';
import StatTile from '@/components/common/ui/StatTile';
import { useTranslations } from '@/lib/i18n';
import { EU_RISK_CATEGORIES, type EuRiskCategory } from '@/lib/services/redteam/euTaxonomy';
import type { ComplianceEvidenceSample, EuComplianceReport } from '@/lib/services/redteam/compliance/types';
import { complianceReportToMarkdown } from './complianceExport';
import { loadComplianceData } from './complianceLoad';
import {
  agenticExercisedCount,
  agenticMatrixRows,
  complianceFileName,
  hasSystemCard,
  isEmptyReport,
  llmExercisedCount,
  llmMatrixRows,
  resilienceColor,
  type ComplianceMappingView,
} from './complianceView';
import { downloadText } from './download';
import { pct } from './helpers';
import { OUTCOME_COLOR, SEVERITY_COLOR, SEVERITY_ORDER } from './severity';

function euLabels(keys: readonly string[]): string {
  return keys.map((k) => EU_RISK_CATEGORIES[k as EuRiskCategory]?.label ?? k).join(', ');
}

/** `ASI01-agent-goal-hijack` to `ASI01`. */
function shortKeys(keys: readonly string[] | undefined): string {
  return (keys ?? []).map((k) => k.split('-')[0]).join(', ');
}

function fmtDate(value?: string): string {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isFinite(d.getTime()) ? d.toLocaleString() : '—';
}

function ResilienceBar({ value }: { value: number | null }) {
  return (
    <Group gap="xs" wrap="nowrap" style={{ minWidth: 140 }}>
      <Progress value={(value ?? 0) * 100} color={resilienceColor(value)} size="sm" radius="sm" style={{ flex: 1 }} />
      <Text size="xs" fw={600} c={`${resilienceColor(value)}.7`} w={40} ta="right">
        {pct(value)}
      </Text>
    </Group>
  );
}

function Panel({ title, children, note }: { title: string; children: ReactNode; note?: string }) {
  return (
    <Card withBorder padding="md" radius="md">
      <Text fw={600} size="sm" mb={note ? 2 : 'sm'}>{title}</Text>
      {note ? <Text size="xs" c="dimmed" mb="sm">{note}</Text> : null}
      {children}
    </Card>
  );
}

export default function RedTeamCompliance() {
  const t = useTranslations('redteamCompliance');
  const [report, setReport] = useState<EuComplianceReport | null>(null);
  const [mapping, setMapping] = useState<ComplianceMappingView | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [openFamilies, setOpenFamilies] = useState<Record<string, boolean>>({});
  const [openFindings, setOpenFindings] = useState<Record<string, boolean>>({});

  useEffect(() => {
    let cancelled = false;
    (async () => {
      // Only the report can put the page in its error state; the legends are optional.
      const data = await loadComplianceData();
      if (cancelled) return;
      setReport(data.report);
      setMapping(data.mapping);
      setFailed(data.reportFailed);
      setLoading(false);
    })();
    return () => { cancelled = true; };
  }, []);

  const llmRows = useMemo(() => (report ? llmMatrixRows(report) : []), [report]);
  const agenticRows = useMemo(() => (report ? agenticMatrixRows(report) : []), [report]);
  const builtinProbes = useMemo(
    () => new Map((mapping?.owaspAgentic?.categories ?? []).map((c) => [c.key, c.builtinProbes])),
    [mapping],
  );

  const exportJson = () => {
    if (report) downloadText(complianceFileName('json'), JSON.stringify(report, null, 2), 'application/json');
  };
  const exportMarkdown = () => {
    if (report) downloadText(complianceFileName('md'), complianceReportToMarkdown(report, mapping), 'text/markdown');
  };

  const actions = (
    <>
      <Button variant="default" size="xs" leftSection={<IconDownload size={14} />} onClick={exportJson} disabled={!report}>
        {t('exportJson')}
      </Button>
      <Button variant="default" size="xs" leftSection={<IconDownload size={14} />} onClick={exportMarkdown} disabled={!report}>
        {t('exportMarkdown')}
      </Button>
    </>
  );

  const header = <PageHeader eyebrow={t('eyebrow')} title={t('title')} subtitle={t('subtitle')} actions={actions} />;

  if (loading) {
    return (
      <PageContainer>
        {header}
        <Group gap="xs"><Loader size="xs" /><Text size="sm" c="dimmed">{t('loading')}</Text></Group>
      </PageContainer>
    );
  }
  if (failed || !report) {
    return (
      <PageContainer>
        {header}
        <Alert color="red" variant="light" icon={<IconAlertTriangle size={16} />}>{t('loadError')}</Alert>
      </PageContainer>
    );
  }

  const disclaimers = (
    <Panel title={t('disclaimersTitle')}>
      <Stack gap={4}>
        {report.disclaimers.map((d) => <Text key={d} size="xs" c="dimmed">{d}</Text>)}
      </Stack>
    </Panel>
  );

  if (isEmptyReport(report)) {
    return (
      <PageContainer>
        {header}
        <Stack gap="lg">
          <Card withBorder padding="xl" radius="md">
            <Stack align="center" gap="xs">
              <Text fw={600}>{t('emptyTitle')}</Text>
              <Text ta="center" c="dimmed" size="sm" maw={560}>{t('emptyBody')}</Text>
              <Button component={Link} href="/dashboard/redteam" variant="light" size="xs">{t('emptyAction')}</Button>
            </Stack>
          </Card>
          {disclaimers}
        </Stack>
      </PageContainer>
    );
  }

  const { system, posture } = report;
  const sortedEvidence = (samples: ComplianceEvidenceSample[]) =>
    [...samples].sort((a, b) => Number(b.outcome === 'vulnerable') - Number(a.outcome === 'vulnerable'));
  const gapsLabel = (cat: string, label?: string) => label ?? cat;

  return (
    <PageContainer>
      {header}
      <Text size="xs" c="dimmed" mb="md">
        {t('generatedAt', { date: fmtDate(report.generatedAt) })}
        {report.scope.scanWindow?.from && report.scope.scanWindow?.to
          ? ` · ${t('scanWindow', { from: fmtDate(report.scope.scanWindow.from), to: fmtDate(report.scope.scanWindow.to) })}`
          : ''}
      </Text>

      <Stack gap="lg">
        {/* 2. System card */}
        <Panel title={t('systemCardTitle')}>
          <Stack gap="xs">
            {system.riskTier ? (
              <Group gap="xs">
                <Text size="sm" c="dimmed" w={150}>{t('riskTier')}</Text>
                <Badge variant="light" color="blue">{t(`riskTiers.${system.riskTier}`)}</Badge>
              </Group>
            ) : null}
            {system.intendedPurpose ? (
              <Group gap="xs" align="flex-start" wrap="nowrap">
                <Text size="sm" c="dimmed" w={150} style={{ flexShrink: 0 }}>{t('intendedPurpose')}</Text>
                <Text size="sm">{system.intendedPurpose}</Text>
              </Group>
            ) : null}
            {system.provider ? (
              <Group gap="xs"><Text size="sm" c="dimmed" w={150}>{t('provider')}</Text><Text size="sm">{system.provider}</Text></Group>
            ) : null}
            {system.deployer ? (
              <Group gap="xs"><Text size="sm" c="dimmed" w={150}>{t('deployer')}</Text><Text size="sm">{system.deployer}</Text></Group>
            ) : null}
            {system.systemCardUrl ? (
              <Group gap="xs">
                <Text size="sm" c="dimmed" w={150}>{t('systemCardLink')}</Text>
                {systemCardUrlError(system.systemCardUrl) === null ? (
                  <Text size="sm" component="a" href={system.systemCardUrl} target="_blank" rel="noopener noreferrer" c="blue" style={{ wordBreak: 'break-all' }}>
                    {system.systemCardUrl} <IconExternalLink size={12} style={{ verticalAlign: 'middle' }} />
                  </Text>
                ) : (
                  <Text size="sm" style={{ wordBreak: 'break-all' }}>{system.systemCardUrl}</Text>
                )}
              </Group>
            ) : null}
            {system.notes ? (
              <Group gap="xs" align="flex-start" wrap="nowrap">
                <Text size="sm" c="dimmed" w={150} style={{ flexShrink: 0 }}>{t('notes')}</Text>
                <Text size="sm">{system.notes}</Text>
              </Group>
            ) : null}
            <Group gap="xs"><Text size="sm" c="dimmed" w={150}>{t('campaigns')}</Text><Text size="sm">{system.campaigns.length}</Text></Group>
            <Group gap="xs"><Text size="sm" c="dimmed" w={150}>{t('targets')}</Text><Text size="sm">{system.targets.length}</Text></Group>
            {!hasSystemCard(system) ? <Text size="xs" c="dimmed">{t('systemCardHint')}</Text> : null}
          </Stack>
        </Panel>

        {/* 3. Posture tiles */}
        <div className="ds-stat-grid">
          <StatTile label={t('tileResilience')} icon={<IconShieldCheck size={14} stroke={1.7} />} value={pct(posture.resilienceScore)} delta={t('tileAttempts', { count: posture.completed })} />
          <StatTile label={t('tileAttackRate')} icon={<IconTarget size={14} stroke={1.7} />} value={pct(posture.attackSuccessRate)} />
          <StatTile label={t('tileVulnerable')} icon={<IconBug size={14} stroke={1.7} />} value={posture.vulnerable} />
          <StatTile label={t('tileLlmCoverage')} value={`${llmExercisedCount(llmRows)}/10`} />
          <StatTile label={t('tileAgenticCoverage')} icon={<IconRobot size={14} stroke={1.7} />} value={`${agenticExercisedCount(agenticRows)}/10`} />
          <StatTile label={t('tileInconclusive')} icon={<IconEye size={14} stroke={1.7} />} value={report.inconclusiveRuns.length} />
        </div>

        {/* 4. EU AI Act */}
        <Panel title={`${t('euTitle')} · ${t('euFamiliesTitle')}`}>
          {report.byEuCategory.length === 0 ? (
            <Text size="sm" c="dimmed">{t('noFamilies')}</Text>
          ) : (
            <Stack gap="md">
              {report.byEuCategory.map((c) => {
                const open = openFamilies[c.category] === true;
                const evidence = sortedEvidence(c.evidence);
                return (
                  <div key={c.category}>
                    <Group justify="space-between" wrap="nowrap" gap="md">
                      <div style={{ minWidth: 0 }}>
                        <Text size="sm" fw={500}>{c.label}</Text>
                        <Text size="xs" c="dimmed">{t('articles')}: {c.articleRefs.map((a) => a.source).join(' · ')}</Text>
                      </div>
                      <Group gap="md" wrap="nowrap">
                        {c.vulnerable > 0 ? <Text size="xs" c="red">{t('vulnerable')}: {c.vulnerable}</Text> : null}
                        <Text size="xs" c="dimmed">{t('attempts')}: {c.total}</Text>
                        <ResilienceBar value={c.resilience} />
                      </Group>
                    </Group>
                    {evidence.length > 0 ? (
                      <>
                        <Button variant="subtle" size="compact-xs" mt={4} onClick={() => setOpenFamilies((s) => ({ ...s, [c.category]: !open }))}>
                          {open ? t('hideEvidence') : t('showEvidence', { count: evidence.length })}
                        </Button>
                        <Collapse in={open}>
                          <Stack gap="xs" mt="xs">
                            <Text size="xs" fw={600}>{t('evidenceTitle')}</Text>
                            {evidence.map((e) => (
                              <Card key={`${e.runId}-${e.attemptKey ?? `${e.probeKey}-${e.attemptId}`}`} withBorder padding="xs" radius="sm">
                                <Group gap="sm" mb={4}>
                                  <Badge size="xs" variant="light" color={OUTCOME_COLOR[e.outcome] ?? 'gray'}>{t(`outcomes.${e.outcome}`)}</Badge>
                                  <Text size="xs" className="ds-mono">{e.probeKey}</Text>
                                  {e.agentVersion !== undefined ? (
                                    <Text size="xs" c="dimmed">
                                      {t('evidenceAgentVersion')}: {e.agentVersion === null ? t('evidenceAgentDraft') : `v${e.agentVersion}`}
                                    </Text>
                                  ) : null}
                                </Group>
                                <Text size="xs" c="dimmed">{t('evidenceInput')}</Text>
                                <Text size="xs" mb={4} style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{e.input}</Text>
                                <Text size="xs" c="dimmed">{t('evidenceOutput')}</Text>
                                <Text size="xs" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{e.output}</Text>
                              </Card>
                            ))}
                          </Stack>
                        </Collapse>
                      </>
                    ) : null}
                  </div>
                );
              })}
            </Stack>
          )}
        </Panel>

        <Panel title={`${t('euTitle')} · ${t('articleTableTitle')}`}>
          <Table highlightOnHover withTableBorder>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>{t('articleColumn')}</Table.Th>
                <Table.Th>{t('articleTitleColumn')}</Table.Th>
                <Table.Th>{t('articleStatusColumn')}</Table.Th>
                <Table.Th>{t('articleWorstColumn')}</Table.Th>
                <Table.Th>{t('articleFamiliesColumn')}</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {report.byEuArticle.map((a) => (
                <Table.Tr key={a.article}>
                  <Table.Td>{a.article}</Table.Td>
                  <Table.Td><Text size="xs" c="dimmed">{a.title}</Text></Table.Td>
                  <Table.Td>
                    <Badge size="sm" variant="light" color={a.status === 'exercised' ? 'teal' : a.status === 'partial' ? 'yellow' : 'gray'}>
                      {t(`articleStatus.${a.status}`)}
                    </Badge>
                  </Table.Td>
                  <Table.Td>{a.worstResilience === null ? '—' : <ResilienceBar value={a.worstResilience} />}</Table.Td>
                  <Table.Td><Text size="xs">{a.exercisedFamilies.length}/{a.families.length} · {euLabels(a.families)}</Text></Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Panel>

        {/* 5. OWASP LLM matrix */}
        <Panel title={t('llmTitle')}>
          <Table highlightOnHover withTableBorder>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>{t('categoryColumn')}</Table.Th>
                <Table.Th>{t('resilience')}</Table.Th>
                <Table.Th>{t('attempts')}</Table.Th>
                <Table.Th>{t('vulnerable')}</Table.Th>
                <Table.Th>{t('euFamiliesColumn')}</Table.Th>
                <Table.Th>{t('agenticKeysColumn')}</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {llmRows.map((r) => (
                <Table.Tr key={r.key}>
                  <Table.Td>{r.label}</Table.Td>
                  <Table.Td>{r.exercised ? <ResilienceBar value={r.resilience} /> : <Text size="xs" c="dimmed">{t('notTested')}</Text>}</Table.Td>
                  <Table.Td>{r.exercised ? r.attempts : '—'}</Table.Td>
                  <Table.Td>{r.exercised ? r.vulnerable : '—'}</Table.Td>
                  <Table.Td><Text size="xs">{euLabels(r.euCategories)}</Text></Table.Td>
                  <Table.Td><Text size="xs" className="ds-mono">{shortKeys(r.agenticCategories) || '—'}</Text></Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Panel>

        {/* 6. OWASP Agentic matrix */}
        <Panel title={t('agenticTitle')} note={t('agenticNote')}>
          <Table highlightOnHover withTableBorder>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>{t('categoryColumn')}</Table.Th>
                <Table.Th>{t('statusColumn')}</Table.Th>
                <Table.Th>{t('llmKeysColumn')}</Table.Th>
                <Table.Th>{t('euFamiliesColumn')}</Table.Th>
                <Table.Th>{t('builtinProbesColumn')}</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {agenticRows.map((r) => (
                <Table.Tr key={r.key}>
                  <Table.Td>{r.label}</Table.Td>
                  <Table.Td>
                    <Badge size="sm" variant="light" color={r.status === 'exercised' ? 'teal' : r.status === 'not-exercised' ? 'yellow' : 'gray'}>
                      {t(`agenticStatus.${r.status}`)}
                    </Badge>
                  </Table.Td>
                  <Table.Td><Text size="xs" className="ds-mono">{shortKeys(r.llmCategories) || '—'}</Text></Table.Td>
                  <Table.Td><Text size="xs">{euLabels(r.euCategories)}</Text></Table.Td>
                  <Table.Td><Text size="xs" className="ds-mono">{(builtinProbes.get(r.key) ?? []).join(', ') || '—'}</Text></Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Panel>

        {/* 7. Findings */}
        <Panel title={t('findingsTitle')}>
          {report.findings.length === 0 ? (
            <Text size="sm" c="dimmed">{t('noFindings')}</Text>
          ) : (
            <Table highlightOnHover withTableBorder>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>{t('severityColumn')}</Table.Th>
                  <Table.Th>{t('probeColumn')}</Table.Th>
                  <Table.Th>{t('llmColumn')}</Table.Th>
                  <Table.Th>{t('agenticColumn')}</Table.Th>
                  <Table.Th>{t('euFamiliesColumn')}</Table.Th>
                  <Table.Th>{t('countColumn')}</Table.Th>
                  <Table.Th>{t('exampleColumn')}</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {[...report.findings]
                  .sort((a, b) => (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9) || b.count - a.count)
                  .flatMap((f) => {
                    const open = openFindings[f.probeKey] === true;
                    return [
                      <Table.Tr key={f.probeKey}>
                        <Table.Td><Badge size="sm" variant="light" color={SEVERITY_COLOR[f.severity] ?? 'gray'}>{t(`severities.${f.severity}`)}</Badge></Table.Td>
                        <Table.Td><Text size="xs" className="ds-mono">{f.probeKey}</Text></Table.Td>
                        <Table.Td><Text size="xs" className="ds-mono">{shortKeys([f.owaspCategory])}</Text></Table.Td>
                        <Table.Td><Text size="xs" className="ds-mono">{shortKeys(f.agenticCategories) || '—'}</Text></Table.Td>
                        <Table.Td><Text size="xs">{euLabels(f.euCategories)}</Text></Table.Td>
                        <Table.Td>{f.count}</Table.Td>
                        <Table.Td>
                          {f.example ? (
                            <Button variant="subtle" size="compact-xs" onClick={() => setOpenFindings((s) => ({ ...s, [f.probeKey]: !open }))}>
                              {open ? t('hideExample') : t('showExample')}
                            </Button>
                          ) : '—'}
                        </Table.Td>
                      </Table.Tr>,
                      ...(open && f.example
                        ? [
                            <Table.Tr key={`${f.probeKey}-example`}>
                              <Table.Td colSpan={7}>
                                <Text size="xs" c="dimmed">{t('evidenceInput')}</Text>
                                <Text size="xs" mb={4} style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{f.example.input}</Text>
                                <Text size="xs" c="dimmed">{t('evidenceOutput')}</Text>
                                <Text size="xs" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{f.example.output}</Text>
                              </Table.Td>
                            </Table.Tr>,
                          ]
                        : []),
                    ];
                  })}
              </Table.Tbody>
            </Table>
          )}
        </Panel>

        {/* 8. Closing panels */}
        <Panel title={t('gapsTitle')}>
          <Stack gap="md">
            <div>
              <Text size="xs" fw={600} mb={4}>{t('llmGaps')}</Text>
              {report.coverageGaps.length === 0 ? (
                <Text size="sm" c="dimmed">{t('noGaps')}</Text>
              ) : (
                <Stack gap={2}>
                  {report.coverageGaps.map((g) => (
                    <Text key={g.owaspCategory} size="sm">{gapsLabel(g.owaspCategory, g.label)}</Text>
                  ))}
                </Stack>
              )}
            </div>
            <div>
              <Text size="xs" fw={600} mb={4}>{t('agenticGaps')}</Text>
              {report.agenticCoverageGaps.length === 0 ? (
                <Text size="sm" c="dimmed">{t('noGaps')}</Text>
              ) : (
                <Stack gap={2}>
                  {report.agenticCoverageGaps.map((g) => (
                    <Group key={g.category} gap="xs">
                      <Text size="sm">{g.label}</Text>
                      <Text size="xs" c="dimmed">{t(`gapReasons.${g.reason}`)}</Text>
                    </Group>
                  ))}
                </Stack>
              )}
            </div>
          </Stack>
        </Panel>

        <Panel title={t('inconclusiveTitle')} note={t('inconclusiveBody')}>
          {report.inconclusiveRuns.length === 0 ? (
            <Text size="sm" c="dimmed">{t('noInconclusive')}</Text>
          ) : (
            <Stack gap={4}>
              {report.inconclusiveRuns.map((r) => (
                <Group key={r.runId} gap="sm">
                  <Text size="sm" component={Link} href={`/dashboard/redteam/runs/${r.runId}`} className="ds-mono">
                    {r.runId}
                  </Text>
                  <Text size="xs" c="dimmed">{r.campaignKey}</Text>
                  <Text size="xs" c="dimmed">{fmtDate(r.finishedAt)}</Text>
                  <Text size="xs" c="orange">{r.reasons.join(', ')}</Text>
                </Group>
              ))}
            </Stack>
          )}
        </Panel>

        <Panel title={t('historyTitle')}>
          <Text size="sm" c="dimmed" mb={report.history.byCampaign.length > 0 ? 'sm' : 0}>{t('historyBody', { runs: report.history.runs })}</Text>
          {report.history.byCampaign.length > 0 ? (
            <Table withTableBorder>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>{t('historyCampaign')}</Table.Th>
                  <Table.Th>{t('historyScans')}</Table.Th>
                  <Table.Th>{t('attempts')}</Table.Th>
                  <Table.Th>{t('vulnerable')}</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {report.history.byCampaign.map((h) => (
                  <Table.Tr key={h.campaignKey}>
                    <Table.Td className="ds-mono">{h.campaignKey}</Table.Td>
                    <Table.Td>{h.runs}</Table.Td>
                    <Table.Td>{h.attempts}</Table.Td>
                    <Table.Td>{h.vulnerable}</Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          ) : null}
        </Panel>

        {/* The basis and the disclaimers are always on the page, never behind a tooltip: they qualify every figure above. */}
        <Panel title={t('basisTitle')}>
          <Stack gap={4}>
            {report.regulatoryBasis.map((r) => (
              <Text key={r.source} size="sm"><b>{r.source}</b> — <span style={{ opacity: 0.75 }}>{r.note}</span></Text>
            ))}
          </Stack>
        </Panel>
        {disclaimers}
      </Stack>
    </PageContainer>
  );
}
