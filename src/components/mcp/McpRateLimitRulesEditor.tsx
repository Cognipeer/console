'use client';

/**
 * Edits the rate-limit rules of one target (the whole server, or one tool): up to three rows of
 * "max calls per window, counted for everyone together or per caller". The parent keeps the list
 * and saves it; `rateLimitRulesError` says whether it can be saved.
 */

import { ActionIcon, Button, Group, NumberInput, Select, Stack, Text } from '@mantine/core';
import { IconPlus, IconTrash } from '@tabler/icons-react';
import {
  MCP_RATE_LIMIT_MAX,
  MCP_RATE_LIMIT_MAX_RULES,
  rateLimitRulesError,
  type McpRateLimitPer,
  type McpRateLimitRule,
  type McpRateLimitWindow,
} from '@/lib/services/mcp/rateLimitRules';

const WINDOW_OPTIONS: Array<{ value: McpRateLimitWindow; label: string }> = [
  { value: 'minute', label: 'per minute' },
  { value: 'hour', label: 'per hour' },
  { value: 'day', label: 'per day' },
];

const PER_OPTIONS: Array<{ value: McpRateLimitPer; label: string }> = [
  { value: 'all', label: 'All callers together' },
  { value: 'caller', label: 'Each caller separately' },
];

export interface McpRateLimitRulesEditorProps {
  /** Names the target in the field labels: "this server", or the tool's name. */
  targetLabel: string;
  rules: McpRateLimitRule[];
  onChange: (rules: McpRateLimitRule[]) => void;
  disabled?: boolean;
}

export default function McpRateLimitRulesEditor({ targetLabel, rules, onChange, disabled }: McpRateLimitRulesEditorProps) {
  const error = rateLimitRulesError(rules);
  const update = (index: number, patch: Partial<McpRateLimitRule>) =>
    onChange(rules.map((rule, i) => (i === index ? { ...rule, ...patch } : rule)));

  return (
    <Stack gap="xs">
      {rules.length === 0 ? (
        <Text size="sm" c="dimmed">No limit: calls to {targetLabel} are not rate limited.</Text>
      ) : null}
      {rules.map((rule, index) => (
        // The rows have no identity of their own; they are edited in place.
        <Group key={index} gap="xs" align="flex-end" wrap="wrap">
          <NumberInput
            size="xs"
            w={120}
            label="Calls"
            aria-label={`Rule ${index + 1} of ${targetLabel}: calls allowed`}
            min={1}
            max={MCP_RATE_LIMIT_MAX}
            allowDecimal={false}
            allowNegative={false}
            clampBehavior="strict"
            value={rule.max}
            disabled={disabled}
            onChange={(value) => update(index, { max: typeof value === 'number' ? value : 0 })}
          />
          <Select
            size="xs"
            w={130}
            label="Window"
            aria-label={`Rule ${index + 1} of ${targetLabel}: window`}
            allowDeselect={false}
            data={WINDOW_OPTIONS}
            value={rule.window}
            disabled={disabled}
            onChange={(value) => { if (value) update(index, { window: value as McpRateLimitWindow }); }}
          />
          <Select
            size="xs"
            w={210}
            label="Counted for"
            aria-label={`Rule ${index + 1} of ${targetLabel}: counted for`}
            allowDeselect={false}
            data={PER_OPTIONS}
            value={rule.per}
            disabled={disabled}
            onChange={(value) => { if (value) update(index, { per: value as McpRateLimitPer }); }}
          />
          <ActionIcon
            variant="subtle"
            color="red"
            disabled={disabled}
            aria-label={`Remove rule ${index + 1} of ${targetLabel}`}
            onClick={() => onChange(rules.filter((_, i) => i !== index))}
          >
            <IconTrash size={15} />
          </ActionIcon>
        </Group>
      ))}
      <Group justify="space-between" align="center">
        <Button
          size="compact-xs"
          variant="subtle"
          leftSection={<IconPlus size={13} />}
          disabled={disabled || rules.length >= MCP_RATE_LIMIT_MAX_RULES}
          onClick={() => {
            const used = new Set(rules.map((rule) => `${rule.window}:${rule.per}`));
            const free = WINDOW_OPTIONS
              .flatMap((window) => PER_OPTIONS.map((per) => ({ window: window.value, per: per.value })))
              .find((combo) => !used.has(`${combo.window}:${combo.per}`));
            onChange([...rules, { max: 60, window: free?.window ?? 'minute', per: free?.per ?? 'all' }]);
          }}
        >
          Add rule
        </Button>
        {rules.length >= MCP_RATE_LIMIT_MAX_RULES ? (
          <Text size="xs" c="dimmed">At most {MCP_RATE_LIMIT_MAX_RULES} rules.</Text>
        ) : null}
      </Group>
      {error ? <Text size="xs" c="red">{error}</Text> : null}
    </Stack>
  );
}

/** The note shown where limits are edited when they are counted on each node alone. */
export const RATE_LIMIT_NODE_NOTE =
  'Counted on each Cognipeer node: with several replicas the effective limit is that many times higher. '
  + 'Set RATE_LIMIT_PROVIDER=redis to count across nodes.';
