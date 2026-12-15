/**
 * What a guardrail evaluation keeps of its findings when retention removes its content: the shell of each finding,
 * never its message or matched value, and what the readers get back.
 */
import { describe, expect, it } from 'vitest';

import { findingShellsOf, readFindings } from '@/lib/shared/guardrailFindingShells';
import { RETENTION_KEEP_DERIVATIONS } from '@/lib/shared/tracingSectionShells';

describe('guardrail finding shells', () => {
  it('keeps what was found and what was done, never the message or the matched value', () => {
    const shells = findingShellsOf([
      {
        type: 'pii', category: 'email', severity: 'medium', message: 'Email detected: jane@example.com', action: 'redact',
        block: false, value: 'ja…(16 chars)', family: 'pii', hook: 'input.pre', policyId: 'p1', code: 'pii_email',
        confidence: 0.92, path: 'messages[0].content', span: { start: 4, end: 20, text: 'jane@example.com' },
      },
    ]);
    expect(shells).toEqual([{
      type: 'pii', category: 'email', severity: 'medium', action: 'redact', block: false, family: 'pii', hook: 'input.pre',
      policyId: 'p1', code: 'pii_email', confidence: 0.92, path: 'messages[0].content', span: { start: 4, end: 20 },
    }]);
    expect(JSON.stringify(shells)).not.toContain('jane');
  });

  it('drops a text too long to be a label, and anything that is not a scalar', () => {
    const [shell] = findingShellsOf([{ type: 'custom', category: 'x'.repeat(121), severity: { nested: 'text' }, action: 'block' }]);
    expect(shell).toEqual({ type: 'custom', action: 'block' });
  });

  it('is [] for anything that is not an array, and drops elements that are not objects', () => {
    expect(findingShellsOf(null)).toEqual([]);
    expect(findingShellsOf('[]')).toEqual([]);
    expect(findingShellsOf([null, 'text', { type: 'pii' }])).toEqual([{ type: 'pii' }]);
  });

  it('is the findingShells derivation of a retention redaction', () => {
    expect(RETENTION_KEEP_DERIVATIONS.findingShells).toBe(findingShellsOf);
  });

  it('reads the stored findings while they are there, else the shells with an empty message, else none', () => {
    const stored = [{ type: 'pii', message: 'kept' }];
    expect(readFindings(stored, [{ type: 'other' }])).toBe(stored);
    expect(readFindings(null, [{ type: 'pii', severity: 'high' }])).toEqual([{ message: '', type: 'pii', severity: 'high' }]);
    expect(readFindings(undefined, null)).toEqual([]);
    expect(readFindings(null, 'not an array')).toEqual([]);
  });
});
