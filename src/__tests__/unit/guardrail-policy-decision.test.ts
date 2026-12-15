import { describe, expect, it } from 'vitest';
import {
  decisionOptions,
  readDecision,
  writeDecision,
} from '@/components/guardrails/policyDecision';
import type { PolicyDecision } from '@/components/guardrails/policyDecision';
import { fromEnforcement } from '@/lib/services/guardrail/hooks/contract';
import type { GuardrailPolicy } from '@/lib/services/guardrail/hooks/contract';

const SYNC_BLOCK = fromEnforcement('block');
const OBSERVE = fromEnforcement('observe');
const NO_WAIT = fromEnforcement('observe_no_wait');

const make = (family: string, extra: Record<string, unknown> = {}): GuardrailPolicy =>
  ({
    id: 'p1',
    family,
    enabled: true,
    hooks: ['prompt.pre'],
    schedule: SYNC_BLOCK,
    ...extra,
  }) as unknown as GuardrailPolicy;

const stored = (policy: GuardrailPolicy) => policy as unknown as Record<string, unknown>;

describe('readDecision', () => {
  it('reads an absent action as inherit', () => {
    expect(readDecision(make('regex'))).toEqual({ decision: undefined });
  });

  it('reads action + block schedule as the action', () => {
    expect(readDecision(make('regex', { action: 'block' })).decision).toBe('block');
    expect(readDecision(make('regex', { action: 'redact' })).decision).toBe('redact');
    expect(readDecision(make('regex', { action: 'warn' })).decision).toBe('warn');
    expect(readDecision(make('regex', { action: 'allow' })).decision).toBe('allow');
    expect(readDecision(make('regex', { action: 'block' })).conflict).toBeUndefined();
  });

  it('reads flag as a log, by schedule, without a conflict', () => {
    expect(readDecision(make('regex', { action: 'flag' }))).toEqual({ decision: 'log' });
    expect(readDecision(make('regex', { action: 'flag', schedule: OBSERVE }))).toEqual({
      decision: 'log',
    });
    expect(readDecision(make('regex', { action: 'flag', schedule: NO_WAIT }))).toEqual({
      decision: 'log_no_wait',
    });
  });

  it.each(['block', 'redact', 'warn'] as const)(
    'reads %s with an observe schedule as what actually runs, with a conflict',
    (action) => {
      expect(readDecision(make('regex', { action, schedule: OBSERVE }))).toEqual({
        decision: 'log',
        conflict: { saved: action },
      });
      expect(readDecision(make('regex', { action, schedule: NO_WAIT }))).toEqual({
        decision: 'log_no_wait',
        conflict: { saved: action },
      });
    },
  );

  it('keeps allow as allow whatever the schedule says', () => {
    expect(readDecision(make('regex', { action: 'allow', schedule: OBSERVE }))).toEqual({
      decision: 'allow',
    });
  });

  it('splits PII redact into mask and label', () => {
    expect(readDecision(make('pii', { action: 'redact', actionOverride: 'mask' })).decision).toBe('mask');
    expect(readDecision(make('pii', { action: 'redact', actionOverride: 'redact' })).decision).toBe('label');
    expect(readDecision(make('pii', { action: 'redact' })).decision).toBe('label');
    expect(readDecision(make('pii', { action: 'redact', actionOverride: 'tokenize' })).decision).toBe('label');
  });

  it('does not split redact for other families', () => {
    expect(readDecision(make('regex', { action: 'redact', actionOverride: 'mask' })).decision).toBe('redact');
  });
});

describe('writeDecision', () => {
  it('writes block / warn / allow / redact with a blocking schedule', () => {
    for (const decision of ['block', 'warn', 'allow', 'redact'] as const) {
      const next = writeDecision(make('regex', { schedule: OBSERVE }), decision);
      expect(next.action).toBe(decision);
      expect(next.schedule).toEqual(SYNC_BLOCK);
    }
  });

  it('writes log and log_no_wait as flag with the observe schedules', () => {
    const log = writeDecision(make('regex', { action: 'block' }), 'log');
    expect(log.action).toBe('flag');
    expect(log.schedule).toEqual(OBSERVE);
    const noWait = writeDecision(make('regex', { action: 'block' }), 'log_no_wait');
    expect(noWait.action).toBe('flag');
    expect(noWait.schedule).toEqual(NO_WAIT);
  });

  it('writes mask and label as redact plus the PII override', () => {
    const mask = writeDecision(make('pii'), 'mask');
    expect(mask.action).toBe('redact');
    expect(mask.schedule).toEqual(SYNC_BLOCK);
    expect(stored(mask).actionOverride).toBe('mask');
    const label = writeDecision(make('pii'), 'label');
    expect(label.action).toBe('redact');
    expect(stored(label).actionOverride).toBe('redact');
  });

  it('removes the PII override for block and the log decisions', () => {
    const start = make('pii', { action: 'redact', actionOverride: 'mask' });
    for (const decision of ['block', 'log', 'log_no_wait'] as const) {
      const next = stored(writeDecision(start, decision));
      expect(next.actionOverride, decision).toBeUndefined();
    }
  });

  it('leaves the PII override alone for warn and allow, and never adds one to other families', () => {
    const start = make('pii', { action: 'redact', actionOverride: 'mask' });
    expect(stored(writeDecision(start, 'warn')).actionOverride).toBe('mask');
    expect(stored(writeDecision(make('regex'), 'redact')).actionOverride).toBeUndefined();
    expect('actionOverride' in stored(writeDecision(make('regex'), 'block'))).toBe(false);
  });

  it('removes only the action for inherit and keeps the schedule', () => {
    const next = writeDecision(make('regex', { action: 'flag', schedule: NO_WAIT }), undefined);
    expect('action' in stored(next)).toBe(false);
    expect(next.schedule).toEqual(NO_WAIT);
  });

  it('returns a new object and does not touch its input', () => {
    const start = make('regex', { action: 'block' });
    const next = writeDecision(start, 'log');
    expect(next).not.toBe(start);
    expect(start.action).toBe('block');
    expect(start.schedule).toEqual(SYNC_BLOCK);
  });
});

describe('read(write(x))', () => {
  const plain: PolicyDecision[] = ['block', 'redact', 'warn', 'allow', 'log', 'log_no_wait'];
  const pii: PolicyDecision[] = ['block', 'mask', 'label', 'warn', 'allow', 'log', 'log_no_wait'];

  it.each(plain)('round-trips %s for a regular family without a conflict', (decision) => {
    expect(readDecision(writeDecision(make('regex'), decision))).toEqual({ decision });
  });

  it.each(pii)('round-trips %s for the PII family without a conflict', (decision) => {
    expect(readDecision(writeDecision(make('pii'), decision))).toEqual({ decision });
  });

  it('round-trips inherit', () => {
    expect(readDecision(writeDecision(make('regex', { action: 'block' }), undefined)).decision).toBeUndefined();
  });

  it('clears a conflict once a decision is written', () => {
    const conflicted = make('regex', { action: 'block', schedule: OBSERVE });
    expect(readDecision(conflicted).conflict).toEqual({ saved: 'block' });
    const fixed = writeDecision(conflicted, readDecision(conflicted).decision);
    expect(readDecision(fixed)).toEqual({ decision: 'log' });
  });
});

describe('decisionOptions', () => {
  const values = (policy: GuardrailPolicy) => decisionOptions(policy).map((option) => option.value);

  it('offers block, rewrite, log, log without waiting for a regular family', () => {
    expect(values(make('regex', { action: 'block' }))).toEqual(['block', 'redact', 'log', 'log_no_wait']);
  });

  it('offers mask and label instead of rewrite for PII', () => {
    expect(values(make('pii', { action: 'block' }))).toEqual(['block', 'mask', 'label', 'log', 'log_no_wait']);
  });

  it('offers warn and allow only while one is the current decision', () => {
    expect(values(make('regex', { action: 'warn' }))).toContain('warn');
    expect(values(make('regex', { action: 'warn' }))).not.toContain('allow');
    expect(values(make('regex', { action: 'allow' }))).toContain('allow');
    expect(values(make('regex', { action: 'block' }))).not.toContain('warn');
    expect(values(make('regex', { action: 'block' }))).not.toContain('allow');
  });

  it('offers inherit only while no action is stored', () => {
    expect(values(make('regex'))[0]).toBe('inherit');
    expect(values(make('regex', { action: 'block' }))).not.toContain('inherit');
  });

  it('gives every option a label and a description', () => {
    for (const policy of [
      make('regex'),
      make('pii', { action: 'warn' }),
      make('regex', { action: 'allow' }),
    ]) {
      for (const option of decisionOptions(policy)) {
        expect(option.label.length, option.value).toBeGreaterThan(0);
        expect(option.description.length, option.value).toBeGreaterThan(0);
      }
    }
  });
});
