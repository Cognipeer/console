'use client';

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  ActionIcon,
  Alert,
  Anchor,
  Badge,
  Box,
  Button,
  Code,
  CopyButton,
  Divider,
  Group,
  MultiSelect,
  Paper,
  ScrollArea,
  SegmentedControl,
  Select,
  SimpleGrid,
  Stack,
  Switch,
  TagsInput,
  Text,
  TextInput,
  Tooltip,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconAlertTriangle, IconCheck, IconCopy, IconX } from '@tabler/icons-react';
import { useConfirm } from '@/components/common/confirm';
import PiiProtectionField from '@/components/pii/PiiProtectionField';
import { ApiError, apiDelete, apiPatch } from '@/lib/api/client';
import { useTranslations } from '@/lib/i18n';
import type { IMcpTool } from '@/lib/database';
import type { McpServerView } from '@/lib/services/mcp';
import type { McpDefinitionFinding } from '@/lib/services/mcp/definitionScan';
import type { McpToolReviewEntry } from '@/lib/services/mcp/toolSecurity';
import { MCP_HEADER_NAME_EXAMPLE, MCP_HEADER_NAME_MAX_LENGTH, readHeaderAuth } from '@/lib/services/mcp/headerAuth';
import {
  describeRateLimitRule,
  rateLimitRulesError,
  type McpRateLimitRule,
  type McpRateLimits,
} from '@/lib/services/mcp/rateLimitRules';
import McpRateLimitRulesEditor, { RATE_LIMIT_NODE_NOTE } from './McpRateLimitRulesEditor';
import McpInstructionsReview, { isStaleInstructionsError } from './McpInstructionsReview';
import { adminRequiredHintKey, readMcpAdminRefusal } from './useMcpAdmin';
import { disabledButtonLook } from './mcpDisabledLook';
import { lineDiff } from './lineDiff';
import { mcpGuardrailSelectData, type McpGuardrailOption } from './mcpGuardrailOptions';
import McpHeaderSecretModal, {
  headerNameErrorText,
  secretServerErrorKey,
  type McpHeaderSecretMode,
  type McpHeaderSecretStatus,
} from './McpHeaderSecretModal';

/** Sources whose upstream is outside Console: their tool definitions are pinned and their calls can be PII-protected. */
const OUTSIDE_SOURCES = new Set(['remote', 'stdio', 'openapi']);

const MAX_DIFF_HEIGHT = 280;
const SEVERITY_COLORS: Record<McpDefinitionFinding['severity'], string> = { high: 'red', medium: 'orange', low: 'gray' };
const REASON_LABELS: Record<McpToolReviewEntry['reason'], { label: string; color: string }> = {
  new: { label: 'New tool', color: 'blue' },
  changed: { label: 'Definition changed', color: 'orange' },
  scan: { label: 'Flagged by a check', color: 'red' },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

// Keyed by tool names the upstream chose: no prototype, so `__proto__` is an ordinary key.
function readReview(value: unknown): Record<string, McpToolReviewEntry> {
  const out = Object.create(null) as Record<string, McpToolReviewEntry>;
  if (!isRecord(value)) return out;
  for (const [name, entry] of Object.entries(value)) {
    if (isRecord(entry) && typeof entry.hash === 'string') out[name] = entry as unknown as McpToolReviewEntry;
  }
  return out;
}

function readScan(value: unknown): Record<string, McpDefinitionFinding[]> {
  const out = Object.create(null) as Record<string, McpDefinitionFinding[]>;
  if (!isRecord(value)) return out;
  for (const [name, findings] of Object.entries(value)) {
    if (Array.isArray(findings) && findings.length) out[name] = findings as McpDefinitionFinding[];
  }
  return out;
}

export interface McpSecurityPanelProps {
  server: McpServerView;
  onServerUpdated: (server: McpServerView) => void;
  /** The guardrail binding card, kept by the detail view (it owns the guardrail list and the binding save). */
  guardrailSection: ReactNode;
  /** The workspace's guardrails, for the definition check. */
  guardrails: McpGuardrailOption[];
  /** The connector secret's status (the detail view reads it with the server). Absent: no secret. */
  headerSecret?: McpHeaderSecretStatus;
  /** The secret was created, replaced or revoked: the new status. */
  onHeaderSecretChange?: (status: McpHeaderSecretStatus) => void;
  /**
   * Does the viewer hold admin-level MCP permission (`canTrustServerHints` of the server read)? Turning trust on,
   * switching the change policy to "notify" and approving a flagged definition or text need it. Absent: the panel
   * asks the server itself.
   */
  isMcpAdmin?: boolean;
}

/**
 * An MCP server's Security tab: the guardrail on its tool calls, the caller
 * headers it passes on, PII protection of its upstream calls, and the review
 * of tool definitions that changed. The same panel serves the MCP hub page and
 * an agent's own server (the drawer on the agent screen).
 */
export default function McpSecurityPanel({
  server,
  onServerUpdated,
  guardrailSection,
  guardrails,
  headerSecret,
  onHeaderSecretChange,
  isMcpAdmin,
}: McpSecurityPanelProps) {
  const tPii = useTranslations('piiProtection');
  const tSecurity = useTranslations('mcpSecurity');
  const metadata = (server.metadata ?? {}) as Record<string, unknown>;
  const outside = OUTSIDE_SOURCES.has(server.sourceType);
  const tools = server.tools ?? [];
  const [saving, setSaving] = useState<string | null>(null);

  const reloadServer = async () => {
    const res = await fetch(`/api/mcp/${server.id}`, { cache: 'no-store' }).catch(() => null);
    const data = res?.ok ? await res.json().catch(() => null) : null;
    if (data?.server) onServerUpdated(data.server);
  };

  const save = async (section: string, body: Record<string, unknown>, done?: string): Promise<boolean> => {
    setSaving(section);
    try {
      const res = await fetch(`/api/mcp/${server.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        // A review decision fails when a definition or a text changed meanwhile: show what waits now.
        if (section === 'review' || section === 'instructions') void reloadServer();
        // A change that needs MCP admin permission says which one, in the person's language.
        const refusal = readMcpAdminRefusal(res.status, data);
        const hintKey = refusal ? adminRequiredHintKey(refusal.field) : null;
        if (hintKey) throw new Error(tSecurity(`adminRequired.${hintKey}`));
        if (section === 'instructions' && isStaleInstructionsError(data.error)) throw new Error(tSecurity('instructions.stale'));
        throw new Error(data.error || 'The change could not be saved');
      }
      onServerUpdated(data.server);
      if (done) notifications.show({ title: 'Saved', message: done, color: 'teal' });
      return true;
    } catch (err) {
      notifications.show({
        title: 'Error',
        message: err instanceof Error ? err.message : 'The change could not be saved',
        color: 'red',
      });
      return false;
    } finally {
      setSaving(null);
    }
  };

  // ── Caller headers ──
  const headerPolicy = isRecord(metadata.runtimeHeaders) ? metadata.runtimeHeaders : {};
  const savedAllow = headerPolicy.allow === true;
  const savedNames = stringList(headerPolicy.allowedNames);
  const savedHeadersKey = JSON.stringify([savedAllow, savedNames]);
  const [headersOn, setHeadersOn] = useState(savedAllow);
  const [headerNames, setHeaderNames] = useState<string[]>(savedNames);
  useEffect(() => {
    setHeadersOn(savedAllow);
    setHeaderNames(savedNames);
    // Reset the draft when the saved policy changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedHeadersKey]);
  const headersDirty = JSON.stringify([headersOn, headersOn ? headerNames : []]) !== JSON.stringify([savedAllow, savedAllow ? savedNames : []]);

  // ── Rate limits ──
  const savedServerLimits = server.rateLimits?.server;
  const savedServerLimitsKey = JSON.stringify(savedServerLimits ?? []);
  const [serverLimitDraft, setServerLimitDraft] = useState<McpRateLimitRule[]>(savedServerLimits ?? []);
  useEffect(() => {
    setServerLimitDraft(savedServerLimits ?? []);
    // Reset the draft when the saved rules change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedServerLimitsKey, server.id]);
  const serverLimitsDirty = JSON.stringify(serverLimitDraft) !== savedServerLimitsKey;
  const toolsWithLimits = useMemo(
    () => Object.entries(server.rateLimits?.tools ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    [server.rateLimits],
  );

  // ── Tool hints (remote and stdio: the hints come from code outside Cognipeer) ──
  const hintsApply = server.sourceType === 'remote' || server.sourceType === 'stdio';
  const hintsStored = typeof server.trustServerHints === 'boolean' ? server.trustServerHints : undefined;
  const hintsTrusted = hintsStored !== false;
  // Turning trust on needs MCP admin; the server says whether this person has it (the detail view reads it once with
  // the server and hands it down; without it the panel asks on its own).
  const [askedMayTrustHints, setMayTrustHints] = useState(false);
  const mayTrustHints = isMcpAdmin ?? askedMayTrustHints;
  useEffect(() => {
    if (!hintsApply || isMcpAdmin !== undefined) return undefined;
    let cancelled = false;
    void fetch(`/api/mcp/${server.id}?includeCapabilities=true`, { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => { if (!cancelled) setMayTrustHints(data?.canTrustServerHints === true); })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [hintsApply, isMcpAdmin, server.id]);

  // ── PII ──
  const piiPolicyKey = isRecord(metadata.piiProtection) && typeof metadata.piiProtection.policyKey === 'string'
    ? metadata.piiProtection.policyKey
    : null;
  const passthrough = stringList(metadata.piiPassthroughTools);

  // ── Tool definitions ──
  const changePolicy = metadata.toolChangePolicy === 'notify' ? 'notify' : 'approve';
  const review = useMemo(() => readReview(metadata.toolReview), [metadata.toolReview]);
  const scan = useMemo(() => readScan(metadata.toolScan), [metadata.toolScan]);
  const pending = Object.keys(review).sort();
  const hasHigh = (name: string) => (scan[name] ?? []).some((finding) => finding.severity === 'high');
  const bulkApprovable = pending.filter((name) => !hasHigh(name) && review[name].reason !== 'scan');
  const flaggedApproved = Object.keys(scan).filter((name) => !review[name]).sort();
  const definitionGuardrailKey = isRecord(metadata.definitionGuardrail)
    && typeof metadata.definitionGuardrail.guardrailKey === 'string'
    ? metadata.definitionGuardrail.guardrailKey
    : null;
  const definitionGuardrail = guardrails.find((option) => option.key === definitionGuardrailKey);
  const saveDefinitionGuardrail = (guardrailKey: string | null, done: string) => void save(
    'definition',
    { definitionGuardrail: guardrailKey ? { guardrailKey } : null },
    done,
  );

  return (
    <Stack gap="md">
      <SimpleGrid cols={{ base: 1, md: 2 }} spacing="md">
        {guardrailSection}
        <Paper withBorder p="md" radius="md">
          <Text size="xs" c="dimmed" tt="uppercase" fw={600}>Caller headers</Text>
          <Text size="xs" c="dimmed" mt={4}>
            API, A2A and realtime callers may pass these request headers to the upstream (remote and OpenAPI
            servers). Only the listed names pass.
          </Text>
          <Switch
            mt="sm"
            size="sm"
            label="Pass listed caller headers"
            checked={headersOn}
            onChange={(event) => setHeadersOn(event.currentTarget.checked)}
          />
          <TagsInput
            mt="xs"
            size="xs"
            label="Header names"
            placeholder="e.g. X-Request-Region"
            value={headerNames}
            onChange={setHeaderNames}
            disabled={!headersOn}
            maxTags={24}
            splitChars={[',', ' ']}
          />
          {headersOn && headerNames.length === 0 ? (
            <Text size="xs" c="orange" mt={4}>Add at least one header name: without a list no header passes.</Text>
          ) : null}
          <Group justify="flex-end" mt="sm">
            <Button
              size="xs"
              disabled={!headersDirty || (headersOn && headerNames.length === 0)}
              loading={saving === 'headers'}
              onClick={() => void save(
                'headers',
                { runtimeHeaders: headersOn ? { allow: true, allowedNames: headerNames } : null },
                'Caller header policy saved',
              )}
            >
              Save
            </Button>
          </Group>
        </Paper>
      </SimpleGrid>

      {/* An agent's own server has no endpoint of its own, so no header to authenticate on. */}
      {!server.owner ? (
        <McpHeaderAuthCard
          server={server}
          headerSecret={headerSecret ?? { set: false }}
          onServerUpdated={onServerUpdated}
          onHeaderSecretChange={onHeaderSecretChange ?? (() => undefined)}
        />
      ) : null}

      {hintsApply ? (
        <Paper withBorder p="md" radius="md">
          <Text size="xs" c="dimmed" tt="uppercase" fw={600}>Tool hints</Text>
          <Text size="xs" c="dimmed" mt={4} maw={640}>
            Off: a tool this server calls read-only still asks for approval in agents, and external clients see it as a
            write, until you mark it read-only on the Tools tab.
          </Text>
          <Switch
            mt="sm"
            size="sm"
            label="Trust the server's read-only hints"
            checked={hintsTrusted}
            disabled={saving === 'hints' || (!hintsTrusted && !mayTrustHints)}
            onChange={(event) => void save(
              'hints',
              { trustServerHints: event.currentTarget.checked },
              event.currentTarget.checked ? 'The server’s hints are trusted' : 'The server’s hints are not trusted',
            )}
          />
          {hintsStored === undefined ? (
            <Text size="xs" c="dimmed" mt={4}>
              Trusted because this server was created before this setting existed. Turn it off if you do not trust this
              server.
            </Text>
          ) : null}
          {!hintsTrusted && !mayTrustHints ? (
            <Text size="xs" c="dimmed" mt={4}>Turning trust on needs admin permission on MCP servers.</Text>
          ) : null}
        </Paper>
      ) : null}

      <Paper withBorder p="md" radius="md">
        <Text size="xs" c="dimmed" tt="uppercase" fw={600}>{tPii('title')}</Text>
        {outside ? (
          <Stack gap="sm" mt="xs">
            <Text size="xs" c="dimmed">{tPii('mcp.description')}</Text>
            <PiiProtectionField
              surface="mcp"
              value={piiPolicyKey}
              disabled={saving === 'pii'}
              onChange={(next) => void save('pii', { piiProtection: next ? { policyKey: next } : null })}
            />
            {piiPolicyKey ? (
              <MultiSelect
                size="xs"
                label="Tools that receive the real values"
                description="For a tool whose upstream needs the value itself, such as a mail recipient. Its calls are not tokenized."
                data={tools.map((tool) => tool.name)}
                value={passthrough.filter((name) => tools.some((tool) => tool.name === name))}
                onChange={(next) => void save('pii', { piiPassthroughTools: next })}
                disabled={saving === 'pii'}
                searchable
                clearable
              />
            ) : null}
          </Stack>
        ) : (
          <Text size="sm" c="dimmed" mt="xs">
            {server.sourceType === 'composite'
              ? 'Set on each member server: a member’s protection applies to the calls this composite routes to it.'
              : 'This server runs inside Cognipeer; there is no outside upstream to protect personal data from.'}
          </Text>
        )}
      </Paper>

      {server.sourceType !== 'composite' ? (
        <Paper withBorder p="md" radius="md">
          <Text size="xs" c="dimmed" tt="uppercase" fw={600}>Rate limits</Text>
          <Text size="xs" c="dimmed" mt={4} maw={640}>
            Limit how often this server’s tools can be called. A call over a limit is refused before it reaches the
            upstream: the caller (or the model, in an agent) is told how long to wait, and the refusal shows in the
            request log. Limits on one tool are set on the Tools tab; every rule that applies to a call is checked.
          </Text>
          <Text size="sm" fw={600} mt="sm">Whole server</Text>
          <Box mt={6}>
            <McpRateLimitRulesEditor
              targetLabel="this server"
              rules={serverLimitDraft}
              onChange={setServerLimitDraft}
              disabled={saving === 'rateLimits'}
            />
          </Box>
          <Group justify="flex-end" mt="xs">
            <Button
              size="xs"
              disabled={!serverLimitsDirty || rateLimitRulesError(serverLimitDraft) !== null}
              loading={saving === 'rateLimits'}
              onClick={() => {
                const tools = server.rateLimits?.tools;
                const next: McpRateLimits = {
                  ...(serverLimitDraft.length ? { server: serverLimitDraft } : {}),
                  ...(tools && Object.keys(tools).length ? { tools } : {}),
                };
                void save('rateLimits', { rateLimits: next.server || next.tools ? next : null }, 'Rate limits saved');
              }}
            >
              Save
            </Button>
          </Group>
          <Text size="sm" fw={600} mt="sm">Tools with their own limits</Text>
          {toolsWithLimits.length === 0 ? (
            <Text size="xs" c="dimmed" mt={4}>None. Set a tool’s limit from its row on the Tools tab.</Text>
          ) : (
            <Stack gap={4} mt={6}>
              {toolsWithLimits.map(([name, rules]) => (
                <Group key={name} gap="xs" wrap="nowrap">
                  <Code>{name}</Code>
                  <Text size="xs" c="dimmed">{rules.map(describeRateLimitRule).join('; ')}</Text>
                </Group>
              ))}
            </Stack>
          )}
          {server.rateLimitCounting === 'node' ? (
            <Text size="xs" c="orange" mt="sm">{RATE_LIMIT_NODE_NOTE}</Text>
          ) : null}
        </Paper>
      ) : null}

      {outside ? (
        <Paper withBorder p="md" radius="md">
          <Group justify="space-between" align="flex-start">
            <Box>
              <Text size="xs" c="dimmed" tt="uppercase" fw={600}>Tool definition changes</Text>
              <Text size="xs" c="dimmed" mt={4} maw={640}>
                Each tool’s definition (name, description, input schema) is pinned when it is approved. A new tool or
                a changed definition found by Update tools or a background refresh waits here and cannot be called
                until it is approved. A definition the scan or the definition check rates high risk always waits.
              </Text>
            </Box>
            <Select
              size="xs"
              w={280}
              aria-label="When a tool definition changes"
              allowDeselect={false}
              disabled={saving === 'policy'}
              data={[
                { value: 'approve', label: 'Hold new and changed tools for approval' },
                // Switching to "notify" lets the upstream change definitions and instructions with no review.
                { value: 'notify', label: 'Accept changes and record them', disabled: !mayTrustHints && changePolicy !== 'notify' },
              ]}
              value={changePolicy}
              onChange={(next) => {
                if (next && next !== changePolicy) void save('policy', { toolChangePolicy: next });
              }}
            />
          </Group>
          {!mayTrustHints && changePolicy !== 'notify' ? (
            <Text size="xs" c="dimmed" mt={4} data-testid="mcp-change-policy-admin-hint">
              {tSecurity('adminRequired.toolChangePolicy')}
            </Text>
          ) : null}

          <Box mt="md">
            <Text size="sm" fw={600}>Definition check guardrail</Text>
            <Text size="xs" c="dimmed" mt={2} maw={640}>
              Optionally check each definition with one of your guardrails too, with its input and tool-result
              checks. Its own mode applies: a definition it blocks waits for review, even an approved one; in
              monitor mode its findings are only shown. Saving checks every tool again; Update tools checks new
              and changed definitions, or every tool once the guardrail has changed.
            </Text>
            <Group gap="xs" mt="xs" align="center">
              <Select
                size="xs"
                w={320}
                aria-label="Definition check guardrail"
                clearable
                searchable
                placeholder="No guardrail"
                nothingFoundMessage="No guardrail found"
                data={mcpGuardrailSelectData(guardrails, definitionGuardrailKey)}
                value={definitionGuardrailKey}
                disabled={saving === 'definition'}
                onChange={(next) => {
                  if ((next ?? null) === definitionGuardrailKey) return;
                  saveDefinitionGuardrail(next ?? null, next ? 'Tool definitions checked' : 'Definition check turned off');
                }}
              />
              {definitionGuardrailKey ? (
                <Button
                  size="xs"
                  variant="default"
                  loading={saving === 'definition'}
                  onClick={() => saveDefinitionGuardrail(definitionGuardrailKey, 'Tool definitions checked again')}
                >
                  Check again
                </Button>
              ) : null}
            </Group>
            {definitionGuardrail && !definitionGuardrail.definitionBound ? (
              <Text size="xs" c="orange" mt={4}>
                “{definitionGuardrail.name}” has no input.pre or tool.post hook enabled, so it checks nothing here.
              </Text>
            ) : null}
          </Box>

          {pending.length === 0 ? (
            <Text size="sm" c="dimmed" mt="sm">No tool is waiting for approval.</Text>
          ) : (
            <Stack gap="sm" mt="sm">
              <Group justify="space-between">
                <Text size="sm" fw={600}>{pending.length === 1 ? '1 tool waiting' : `${pending.length} tools waiting`}</Text>
                {bulkApprovable.length > 1 ? (
                  <Button
                    size="compact-xs"
                    variant="default"
                    loading={saving === 'review'}
                    onClick={() => void save(
                      'review',
                      { toolReview: { approve: bulkApprovable.map((name) => ({ name, hash: review[name].hash })) } },
                      'Tools approved',
                    )}
                  >
                    Approve {bulkApprovable.length} without high-risk findings
                  </Button>
                ) : null}
              </Group>
              {pending.map((name) => (
                <PendingTool
                  key={name}
                  name={name}
                  entry={review[name]}
                  tool={tools.find((tool) => tool.name === name)}
                  findings={scan[name] ?? []}
                  busy={saving === 'review'}
                  canApproveFlagged={mayTrustHints}
                  adminHint={tSecurity('adminRequired.toolReview')}
                  onDecide={(decision) => void save(
                    'review',
                    { toolReview: { [decision]: [{ name, hash: review[name].hash }] } },
                    decision === 'approve' ? `“${name}” approved` : `“${name}” rejected and disabled`,
                  )}
                />
              ))}
            </Stack>
          )}

          {server.instructionsReview ? (
            <Box mt="md">
              <McpInstructionsReview
                server={server}
                canApproveFlagged={mayTrustHints}
                busy={saving === 'instructions'}
                onDecide={(decision, hash) => void save(
                  'instructions',
                  { toolReview: { instructions: { decision, hash } } },
                  tSecurity(decision === 'approve' ? 'instructions.approvedDone' : 'instructions.rejectedDone'),
                )}
              />
            </Box>
          ) : null}

          {flaggedApproved.length ? (
            <Box mt="md">
              <Text size="sm" fw={600}>Findings on approved tools</Text>
              <Stack gap={6} mt={6}>
                {flaggedApproved.map((name) => (
                  <Box key={name}>
                    <Code>{name}</Code>
                    <Findings findings={scan[name]} />
                  </Box>
                ))}
              </Stack>
            </Box>
          ) : null}
        </Paper>
      ) : null}
    </Stack>
  );
}

function Findings({ findings }: { findings: McpDefinitionFinding[] }) {
  return (
    <Stack gap={4} mt={6}>
      {findings.map((finding, index) => (
        <Group key={`${finding.rule}-${finding.field}-${index}`} gap={6} wrap="nowrap" align="flex-start">
          <Badge size="xs" variant="light" color={SEVERITY_COLORS[finding.severity]}>{finding.severity}</Badge>
          <Text size="xs" style={{ flex: 1, minWidth: 0 }}>
            {finding.rule} · <Text span size="xs" c="dimmed">{finding.field}</Text>
            {finding.excerpt ? (
              <Code block mt={2} style={{ fontSize: 11, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                {finding.excerpt}
              </Code>
            ) : null}
          </Text>
        </Group>
      ))}
    </Stack>
  );
}

function PendingTool({
  name,
  entry,
  tool,
  findings,
  busy,
  canApproveFlagged,
  adminHint,
  onDecide,
}: {
  name: string;
  entry: McpToolReviewEntry;
  tool: IMcpTool | undefined;
  findings: McpDefinitionFinding[];
  busy: boolean;
  /** Admin-level MCP permission: approving a definition the scan flagged needs it. */
  canApproveFlagged: boolean;
  /** Why the approval is switched off for a flagged definition (shown beside the buttons). */
  adminHint: string;
  onDecide: (decision: 'approve' | 'reject') => void;
}) {
  const reason = REASON_LABELS[entry.reason] ?? REASON_LABELS.changed;
  const high = findings.some((finding) => finding.severity === 'high');
  const approvalBlocked = entry.reason === 'scan' && !canApproveFlagged;
  return (
    <Paper withBorder p="sm" radius="sm">
      <Group justify="space-between" wrap="nowrap" align="flex-start">
        <Group gap="xs">
          <Code>{name}</Code>
          <Badge size="xs" variant="light" color={reason.color}>{reason.label}</Badge>
          {entry.detectedAt ? (
            <Text size="xs" c="dimmed">since {new Date(entry.detectedAt).toLocaleString()}</Text>
          ) : null}
        </Group>
        <Group gap={6} wrap="nowrap">
          <Button
            size="compact-xs"
            color={high ? 'red' : 'teal'}
            variant={high ? 'outline' : 'filled'}
            leftSection={<IconCheck size={12} />}
            loading={busy}
            disabled={approvalBlocked}
            style={disabledButtonLook(approvalBlocked)}
            onClick={() => onDecide('approve')}
          >
            {high ? 'Approve anyway' : 'Approve'}
          </Button>
          <Button
            size="compact-xs"
            variant="default"
            leftSection={<IconX size={12} />}
            disabled={busy}
            onClick={() => onDecide('reject')}
          >
            Reject
          </Button>
        </Group>
      </Group>
      {approvalBlocked ? (
        <Text size="xs" c="dimmed" mt={4} data-testid="mcp-approve-admin-hint">{adminHint}</Text>
      ) : null}
      {high ? (
        <Alert color="red" variant="light" mt="xs" p="xs" icon={<IconAlertTriangle size={14} />}>
          <Text size="xs">
            A check rated this definition high risk, such as text that tries to steer the model. Approve only if you
            trust it.
          </Text>
        </Alert>
      ) : null}
      {findings.length ? <Findings findings={findings} /> : null}
      <DefinitionDiff previous={entry.previous} tool={tool} isNew={entry.reason === 'new'} />
      <Text size="xs" c="dimmed" mt={6}>Reject disables the tool and pins this definition; it is raised again only if it changes.</Text>
    </Paper>
  );
}

function DefinitionDiff({
  previous,
  tool,
  isNew,
}: {
  previous: McpToolReviewEntry['previous'];
  tool: IMcpTool | undefined;
  isNew: boolean;
}) {
  if (!tool) return null;
  const current = { title: tool.title, description: tool.description, inputSchema: tool.inputSchema };
  const after = JSON.stringify(current, null, 2);
  if (isNew || !previous) {
    return (
      <ScrollArea.Autosize mah={MAX_DIFF_HEIGHT} mt="xs">
        <Code block style={{ fontSize: 11 }}>{after}</Code>
      </ScrollArea.Autosize>
    );
  }
  const partial = previous.inputSchema === undefined && previous.description === undefined;
  const before = JSON.stringify({ title: previous.title, description: previous.description, inputSchema: previous.inputSchema }, null, 2);
  const diff = lineDiff(before, after);
  return (
    <Box mt="xs">
      {partial ? (
        <Text size="xs" c="dimmed" mb={4}>The approved definition was too large to keep; only its title is compared.</Text>
      ) : null}
      <ScrollArea.Autosize mah={MAX_DIFF_HEIGHT}>
        {diff ? (
          <Box component="pre" m={0} style={{ fontSize: 11, fontFamily: 'var(--mantine-font-family-monospace)' }}>
            {diff.map((line, index) => (
              <Box
                key={index}
                component="div"
                style={{
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                  background: line.kind === 'added'
                    ? 'var(--mantine-color-teal-light)'
                    : line.kind === 'removed'
                      ? 'var(--mantine-color-red-light)'
                      : undefined,
                }}
              >
                {line.kind === 'added' ? '+ ' : line.kind === 'removed' ? '- ' : '  '}
                {line.text}
              </Box>
            ))}
          </Box>
        ) : (
          <SimpleGrid cols={2} spacing="xs">
            <Code block style={{ fontSize: 11 }}>{before}</Code>
            <Code block style={{ fontSize: 11 }}>{after}</Code>
          </SimpleGrid>
        )}
      </ScrollArea.Autosize>
    </Box>
  );
}

// ── Header authentication ──────────────────────────────────────────────────

/** Which credential the client sends in the header. Both follow the one switch; this only picks what to show. */
export type McpHeaderCredential = 'apiToken' | 'secret';

export interface McpHeaderConnectInput {
  origin: string;
  credential: McpHeaderCredential;
  headerName: string;
  server: { id: string; key: string; tenantId: string };
  /** What stands in for the credential: a placeholder, never a real value. */
  placeholder: string;
}

export interface McpHeaderConnectInfo {
  url: string;
  headerName: string;
  claudeCode: string;
  curl: string;
}

/**
 * The address and the copy-paste lines for a client. An API token goes to the client API address of the server;
 * a connector secret has an address of its own, which names the workspace and the server by id.
 */
export function headerConnectInfo({ origin, credential, headerName, server, placeholder }: McpHeaderConnectInput): McpHeaderConnectInfo {
  const url = credential === 'secret'
    ? `${origin}/api/public/mcp/connect/${server.tenantId}/${server.id}/sse`
    : `${origin}/api/client/v1/mcp/${server.key}/sse`;
  return {
    url,
    headerName,
    claudeCode: `claude mcp add --transport http ${server.key} ${url} --header "${headerName}: ${placeholder}"`,
    curl: `curl -N -H "${headerName}: ${placeholder}" ${url}`,
  };
}

const currentOrigin = () => (typeof window !== 'undefined' ? window.location.origin : 'https://your-instance.com');

function CopyLine({ label, value }: { label: string; value: string }) {
  const t = useTranslations('mcpHeaderAuth');
  return (
    <div>
      <Text size="xs" c="dimmed" fw={600}>{label}</Text>
      <Group gap="xs" wrap="nowrap" align="flex-start" mt={2}>
        <Code block style={{ flex: 1, minWidth: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>{value}</Code>
        <CopyButton value={value} timeout={1500}>
          {({ copied, copy }) => (
            <Tooltip label={copied ? t('connect.copied') : t('connect.copy', { what: label })}>
              <ActionIcon
                variant="subtle"
                size="md"
                color={copied ? 'teal' : 'gray'}
                aria-label={t('connect.copy', { what: label })}
                onClick={copy}
              >
                {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
              </ActionIcon>
            </Tooltip>
          )}
        </CopyButton>
      </Group>
    </div>
  );
}

/** The values for one credential type: address, header name, a placeholder for the value, Claude Code and curl. */
function McpHeaderConnectHints({
  server,
  credential,
  headerName,
}: {
  server: McpServerView;
  credential: McpHeaderCredential;
  headerName: string;
}) {
  const t = useTranslations('mcpHeaderAuth');
  const placeholder = credential === 'secret' ? t('connect.placeholderSecret') : t('connect.placeholderToken');
  const info = headerConnectInfo({ origin: currentOrigin(), credential, headerName, server, placeholder });
  return (
    <Stack gap="sm">
      <CopyLine label={credential === 'secret' ? t('connect.secretUrl') : t('connect.url')} value={info.url} />
      <Text size="xs" c="dimmed">{t('connect.urlHint')}</Text>
      <CopyLine label={t('connect.headerName')} value={info.headerName} />
      <CopyLine label={credential === 'secret' ? t('connect.secretValue') : t('connect.headerValue')} value={placeholder} />
      <CopyLine label={t('connect.claudeCode')} value={info.claudeCode} />
      <CopyLine label={t('connect.curl')} value={info.curl} />
      <Text size="xs" c="dimmed">{t('connect.approval')}</Text>
    </Stack>
  );
}

/** The secret's status as one or two lines: how it was made, when, by whom and whether the old one still works. */
function SecretStatusLines({ status }: { status: McpHeaderSecretStatus }) {
  const t = useTranslations('mcpHeaderAuth');
  if (!status.set) return <Text size="sm" c="dimmed">{t('secret.notSet')}</Text>;
  const when = (value?: string) => (value ? new Date(value).toLocaleString() : '');
  const overlapEnds = status.previousValidUntil && new Date(status.previousValidUntil).getTime() > Date.now()
    ? status.previousValidUntil
    : undefined;
  return (
    <Stack gap={2}>
      <Group gap="xs">
        {/*
          * tt="none": Badge upper-cases by default, and the hint is case-sensitive (`_wAY` is not `_WAY`).
          * A reader of the server (MCP read access) is not sent the hint, only a writer: a generated secret without
          * one says only that it was generated, never "ends in " with nothing after it.
          */}
        <Badge size="sm" variant="light" color="teal" tt="none" data-testid="secret-status-badge">
          {status.source === 'generated'
            ? status.hint
              ? t('secret.status.generated', { hint: status.hint })
              : t('secret.status.generatedNoHint')
            : t('secret.status.custom', { length: status.length ?? '' })}
        </Badge>
      </Group>
      {status.setAt ? (
        <Text size="xs" c="dimmed">{t('secret.status.setAt', { when: when(status.setAt) })}</Text>
      ) : null}
      {overlapEnds ? <Text size="xs" c="orange">{t('secret.status.overlap', { when: when(overlapEnds) })}</Text> : null}
    </Stack>
  );
}

/**
 * The Security tab's header authentication card: the switch and the header name (saved with the server's exposure), and
 * for the credential a client sends in it: a dedicated API token limited to this server and to the MCP service, or a
 * secret of the server's own.
 */
function McpHeaderAuthCard({
  server,
  headerSecret,
  onServerUpdated,
  onHeaderSecretChange,
}: {
  server: McpServerView;
  headerSecret: McpHeaderSecretStatus;
  onServerUpdated: (server: McpServerView) => void;
  onHeaderSecretChange: (status: McpHeaderSecretStatus) => void;
}) {
  const t = useTranslations('mcpHeaderAuth');
  const { confirmAction } = useConfirm();
  const saved = readHeaderAuth(server.exposure);
  const savedEnabled = saved?.enabled === true;
  const savedName = saved?.headerName ?? '';
  const savedKey = JSON.stringify([savedEnabled, savedName]);
  const [enabled, setEnabled] = useState(savedEnabled);
  const [name, setName] = useState(savedName);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [credential, setCredential] = useState<McpHeaderCredential | null>(null);
  const [secretDialog, setSecretDialog] = useState<McpHeaderSecretMode | null>(null);
  useEffect(() => {
    setEnabled(savedEnabled);
    setName(savedName);
    setSaveError(null);
    // Reset the draft when the saved setting changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedKey]);

  const publicUrl = server.exposure?.accessMode === 'public';
  const nameError = enabled ? headerNameErrorText(name, t) : undefined;
  const dirty = enabled !== savedEnabled || (enabled && name.trim() !== savedName);
  const shownCredential = credential ?? (headerSecret.set ? 'secret' : 'apiToken');

  const saveSetting = async () => {
    if (saving || nameError) return;
    setSaving(true);
    setSaveError(null);
    try {
      const headerAuth = enabled
        ? { enabled: true, headerName: name.trim() }
        : { enabled: false, headerName: savedName || name.trim() };
      // The exposure is replaced as a whole: the current protocols and access mode go with the new setting.
      const data = await apiPatch<{ server: McpServerView }>(`/api/mcp/${encodeURIComponent(server.id)}`, {
        exposure: {
          protocols: server.exposure?.protocols ?? ['streamable-http', 'sse'],
          accessMode: server.exposure?.accessMode ?? 'token',
          headerAuth,
        },
      });
      onServerUpdated(data.server);
      notifications.show({ color: 'teal', message: t('card.saved') });
    } catch (err) {
      const message = err instanceof Error && err.message ? err.message : t('card.saveFailed');
      setSaveError(message);
      notifications.show({ color: 'red', title: t('card.saveFailed'), message });
    } finally {
      setSaving(false);
    }
  };

  const revokeSecret = () => confirmAction({
    title: t('secret.revokeDialog.title'),
    message: t('secret.revokeDialog.confirm'),
    tone: 'danger',
    confirmLabel: t('secret.revokeDialog.confirmLabel'),
    action: async () => {
      try {
        await apiDelete(`/api/mcp/${encodeURIComponent(server.id)}/header-secret`);
      } catch (err) {
        const key = err instanceof ApiError ? secretServerErrorKey(err.status, err.code) : null;
        throw new Error(t(key ?? 'secret.revokeFailed'));
      }
      onHeaderSecretChange({ set: false });
      notifications.show({ color: 'teal', message: t('secret.revoked') });
    },
  });

  return (
    <Paper withBorder p="md" radius="md">
      <Text size="xs" c="dimmed" tt="uppercase" fw={600}>{t('card.title')}</Text>
      <Text size="xs" c="dimmed" mt={4} maw={640}>{t('card.description')}</Text>

      {publicUrl ? (
        <Text size="xs" c="dimmed" mt="sm">{t('card.publicNote')}</Text>
      ) : (
        <>
          <Switch
            mt="sm"
            size="sm"
            label={t('switch.label')}
            checked={enabled}
            disabled={saving}
            onChange={(event) => {
              const on = event.currentTarget.checked;
              setEnabled(on);
              setSaveError(null);
              if (on && !name.trim()) setName(MCP_HEADER_NAME_EXAMPLE);
            }}
          />
          <TextInput
            mt="xs"
            size="xs"
            maw={360}
            label={t('name.label')}
            description={t('name.hint')}
            placeholder={t('name.placeholder')}
            value={name}
            disabled={!enabled || saving}
            maxLength={MCP_HEADER_NAME_MAX_LENGTH}
            autoComplete="off"
            spellCheck={false}
            styles={{ input: { fontFamily: 'var(--mantine-font-family-monospace)' } }}
            error={nameError}
            onChange={(event) => {
              setName(event.currentTarget.value);
              setSaveError(null);
            }}
          />
          {saveError ? <Text size="xs" c="red" mt={4} role="alert">{saveError}</Text> : null}
          <Group justify="flex-end" mt="sm">
            <Button size="xs" disabled={!dirty || Boolean(nameError)} loading={saving} onClick={() => void saveSetting()}>
              {t('card.save')}
            </Button>
          </Group>

          {savedEnabled ? (
            <>
              <Divider my="md" />
              <Stack gap="sm">
                <div>
                  <Text size="xs" c="dimmed" fw={600} mb={4}>{t('connect.credential')}</Text>
                  <SegmentedControl
                    size="xs"
                    aria-label={t('connect.credential')}
                    value={shownCredential}
                    onChange={(next) => setCredential(next as McpHeaderCredential)}
                    data={[
                      { value: 'apiToken', label: t('connect.apiToken') },
                      { value: 'secret', label: t('connect.secret') },
                    ]}
                  />
                </div>

                {shownCredential === 'apiToken' ? (
                  <Stack gap={6}>
                    <Text size="xs" c="dimmed" maw={640}>{t('card.tokenNote')}</Text>
                    <Anchor size="xs" href="/dashboard/tokens">{t('card.tokenLink')}</Anchor>
                    <Text size="xs" c="orange" maw={640}>{t('card.sharedWarning')}</Text>
                  </Stack>
                ) : (
                  <Stack gap={6}>
                    <Text size="sm" fw={600}>{t('secret.title')}</Text>
                    <Text size="xs" c="dimmed" maw={640}>{t('secret.description')}</Text>
                    <SecretStatusLines status={headerSecret} />
                    <Group gap="xs">
                      {headerSecret.set ? (
                        <>
                          <Button size="xs" variant="default" onClick={() => setSecretDialog('generate')}>{t('secret.replace')}</Button>
                          <Button size="xs" variant="default" color="red" onClick={() => void revokeSecret()}>{t('secret.revoke')}</Button>
                        </>
                      ) : (
                        <>
                          <Button size="xs" onClick={() => setSecretDialog('generate')}>{t('secret.generate')}</Button>
                          <Button size="xs" variant="default" onClick={() => setSecretDialog('custom')}>{t('secret.custom')}</Button>
                        </>
                      )}
                    </Group>
                    <Text size="xs" c="dimmed" maw={640}>{t('secret.noPerson')}</Text>
                    <Text size="xs" c="dimmed" maw={640}>{t('secret.unsupported')}</Text>
                  </Stack>
                )}

                <Divider />
                <Text size="xs" c="dimmed" fw={600}>{t('card.hintsTitle')}</Text>
                {dirty ? <Text size="xs" c="orange">{t('card.unsavedNote')}</Text> : null}
                <McpHeaderConnectHints server={server} credential={shownCredential} headerName={savedName} />
              </Stack>

              <McpHeaderSecretModal
                opened={secretDialog !== null}
                onClose={() => setSecretDialog(null)}
                serverId={server.id}
                serverKey={server.key}
                serverName={server.name}
                replacing={headerSecret.set}
                initialMode={secretDialog ?? 'generate'}
                onSaved={onHeaderSecretChange}
              />
            </>
          ) : null}
        </>
      )}
    </Paper>
  );
}

/**
 * The Usage tab's "Connect from Claude" card: the values a client needs for the credential it will send. Only for a
 * server whose header authentication is on.
 */
export function McpHeaderConnectCard({
  server,
  headerSecret,
  onOpenSecurity,
}: {
  server: McpServerView;
  headerSecret: McpHeaderSecretStatus;
  /** Takes the viewer to the Security tab, where the secret is made. */
  onOpenSecurity: () => void;
}) {
  const t = useTranslations('mcpHeaderAuth');
  const config = readHeaderAuth(server.exposure);
  const [credential, setCredential] = useState<McpHeaderCredential | null>(null);
  if (!config?.enabled || server.exposure?.accessMode === 'public' || server.owner) return null;
  const shown = credential ?? (headerSecret.set ? 'secret' : 'apiToken');
  return (
    <Paper withBorder p="lg" radius="md">
      <Group gap="xs" mb="sm">
        <Badge size="lg" variant="light" color="grape" tt="none">{t('badge', { name: config.headerName })}</Badge>
        <Text fw={600} size="lg">{t('connect.title')}</Text>
      </Group>
      <Text size="sm" c="dimmed" mb="md">{t('connect.intro')}</Text>
      <Text size="xs" c="dimmed" fw={600} mb={4}>{t('connect.credential')}</Text>
      <SegmentedControl
        size="xs"
        mb="md"
        aria-label={t('connect.credential')}
        value={shown}
        onChange={(next) => setCredential(next as McpHeaderCredential)}
        data={[
          { value: 'apiToken', label: t('connect.apiToken') },
          { value: 'secret', label: t('connect.secret') },
        ]}
      />
      <Text size="xs" c="dimmed" mb="sm" maw={640}>
        {shown === 'apiToken' ? t('connect.tokenNote') : t('connect.secretNote')}
      </Text>
      {shown === 'secret' && !headerSecret.set ? (
        <Text size="xs" c="orange" mb="sm">
          {t('connect.noSecret')}{' '}
          <Anchor component="button" type="button" size="xs" onClick={onOpenSecurity}>{t('connect.openSecurity')}</Anchor>
        </Text>
      ) : null}
      <McpHeaderConnectHints server={server} credential={shown} headerName={config.headerName} />
    </Paper>
  );
}
