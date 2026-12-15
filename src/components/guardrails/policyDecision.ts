/**
 * ONE decision per policy: what a finding does, and whether the request waits.
 *
 * Reads and writes the stored `action` + `schedule` (+ `actionOverride` for the
 * PII family). Nothing new is stored. Pure: no React, no Mantine.
 */

import { SAFETY_ACTION_OPTIONS } from '@/lib/services/guardrail/catalog';
import {
  fromEnforcement,
  toEnforcement,
} from '@/lib/services/guardrail/hooks/contract';
import type { GuardrailPolicy, SafetyAction } from '@/lib/services/guardrail/hooks/contract';
import { DECISION_COPY } from './guardrailVocabulary';

export type PolicyDecision =
  | 'block'
  | 'redact'
  | 'mask'
  | 'label'
  | 'warn'
  | 'allow'
  | 'log'
  | 'log_no_wait';

export interface DecisionRead {
  /** Undefined = no action stored = inherit. */
  decision: PolicyDecision | undefined;
  /** The stored action says more than the schedule lets it do. */
  conflict?: { saved: SafetyAction };
}

export interface DecisionOption {
  /** 'inherit' is the option for "no action stored". */
  value: PolicyDecision | 'inherit';
  label: string;
  description: string;
}

type DecisionPolicy = Pick<GuardrailPolicy, 'family' | 'action' | 'schedule'> & {
  actionOverride?: string;
};

const asDecisionView = (policy: GuardrailPolicy): DecisionPolicy =>
  policy as unknown as DecisionPolicy;

/** What the policy does today, as the one control shows it. */
export function readDecision(policy: GuardrailPolicy): DecisionRead {
  const { action, family, actionOverride } = asDecisionView(policy);
  if (!action) return { decision: undefined };

  const enforcement = toEnforcement(policy.schedule);
  const logged: PolicyDecision = enforcement === 'observe_no_wait' ? 'log_no_wait' : 'log';

  if (action === 'flag') return { decision: enforcement === 'block' ? 'log' : logged };
  if (action === 'allow') return { decision: 'allow' };

  // block / redact / warn that the schedule turns into a log: that is what runs.
  if (enforcement !== 'block') return { decision: logged, conflict: { saved: action } };

  if (action === 'block') return { decision: 'block' };
  if (action === 'warn') return { decision: 'warn' };
  if (family === 'pii') return { decision: actionOverride === 'mask' ? 'mask' : 'label' };
  return { decision: 'redact' };
}

/** A new policy object carrying the decision. `undefined` = inherit. */
export function writeDecision(
  policy: GuardrailPolicy,
  decision: PolicyDecision | undefined,
): GuardrailPolicy {
  const next = { ...policy } as Record<string, unknown>;
  const pii = policy.family === 'pii';

  if (decision === undefined) {
    delete next.action;
    return next as unknown as GuardrailPolicy;
  }

  switch (decision) {
    case 'block':
    case 'warn':
    case 'allow':
    case 'redact':
      next.action = decision;
      next.schedule = fromEnforcement('block');
      break;
    case 'mask':
    case 'label':
      next.action = 'redact';
      next.schedule = fromEnforcement('block');
      next.actionOverride = decision === 'mask' ? 'mask' : 'redact';
      break;
    case 'log':
      next.action = 'flag';
      next.schedule = fromEnforcement('observe');
      break;
    case 'log_no_wait':
      next.action = 'flag';
      next.schedule = fromEnforcement('observe_no_wait');
      break;
  }

  // Block / log leave the rendering to the PII service default.
  if (pii && (decision === 'block' || decision === 'log' || decision === 'log_no_wait')) {
    next.actionOverride = undefined;
  }
  return next as unknown as GuardrailPolicy;
}

/** Warn and allow keep the catalog's own words. */
const safetyOption = (value: 'warn' | 'allow') => {
  const found = SAFETY_ACTION_OPTIONS.find((option) => option.value === value);
  return {
    label: found?.label ?? (value === 'warn' ? 'Warn' : 'Allow'),
    description: found?.description ?? '',
  };
};

const copyOf = (value: PolicyDecision): { label: string; description: string } =>
  value === 'warn' || value === 'allow' ? safetyOption(value) : DECISION_COPY[value];

const option = (value: PolicyDecision): DecisionOption => ({ value, ...copyOf(value) });

/** What the inherit option is called when the drawer has nothing better to say. */
export const INHERIT_OPTION: DecisionOption = {
  value: 'inherit',
  label: 'Whatever the rest of this guardrail does',
  description: 'No decision of its own.',
};

/**
 * The options this policy offers. Warn / allow only while one is in force;
 * inherit only while no action is stored.
 */
export function decisionOptions(policy: GuardrailPolicy): DecisionOption[] {
  const current = readDecision(policy).decision;
  const options: DecisionOption[] = [];
  if (!asDecisionView(policy).action) options.push(INHERIT_OPTION);
  options.push(option('block'));
  if (policy.family === 'pii') options.push(option('mask'), option('label'));
  else options.push(option('redact'));
  options.push(option('log'), option('log_no_wait'));
  if (current === 'warn') options.push(option('warn'));
  if (current === 'allow') options.push(option('allow'));
  return options;
}

/** The label a decision shows under. */
export function decisionLabel(decision: PolicyDecision): string {
  return copyOf(decision).label;
}

/** The label of a stored action, for the conflict note. */
export function savedActionLabel(action: SafetyAction): string {
  const found = SAFETY_ACTION_OPTIONS.find((option) => option.value === action);
  return found?.label ?? action;
}
