/**
 * REGRESSION: a PII-redact guardrail looked like it detected nothing.
 *
 * Observed on a demo tenant: the preset "Customer PII Redaction" (a PII
 * hook policy, action redact, mode enforce) showed 6 evaluations, 100%
 * passed and "No findings recorded", although a user turn carried an email and
 * an international phone number.
 *
 * Detection was never the problem, and this file pins that it is not: the
 * engine redacts both values and logs the evaluation WITH its findings. The log
 * row is `passed: true` on purpose — `passed` means "no blocking finding"
 * (engine.ts `logHookEvaluation`), and a redaction is not a block. The defect
 * was downstream: both providers' `aggregateGuardrailEvaluations` tallied
 * findings only from `passed = false` rows, so every redact/warn finding was
 * dropped from findingsByType/findingsBySeverity. That half is pinned against
 * both real providers in `integration/db-parity.test.ts`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { IGuardrail, IPiiPolicy } from '@/lib/database/provider/types.domain';

const hoisted = vi.hoisted(() => ({
  findGuardrailByKey: vi.fn(),
  findPiiPolicyByKey: vi.fn(),
  createPiiPolicy: vi.fn(),
  createGuardrailEvaluationLog: vi.fn(),
  createGuardrail: vi.fn(),
}));

const fakeDb = {
  switchToTenant: vi.fn(async () => undefined),
  listTenants: vi.fn(async () => []),
  findGuardrailByKey: hoisted.findGuardrailByKey,
  findPiiPolicyByKey: hoisted.findPiiPolicyByKey,
  createPiiPolicy: hoisted.createPiiPolicy,
  createGuardrailEvaluationLog: hoisted.createGuardrailEvaluationLog,
  createGuardrail: hoisted.createGuardrail,
};

vi.mock('@/lib/database', () => ({
  getDatabase: vi.fn(async () => fakeDb),
  getTenantDatabase: vi.fn(async () => fakeDb),
  runWithTenantScope: vi.fn(
    async (_tenantDbName: string, fn: (db: typeof fakeDb) => unknown) => fn(fakeDb),
  ),
}));

vi.mock('@/lib/services/usage/usageEvents', () => ({
  recordUsageEvent: vi.fn(() => ({})),
  resolveUsageAttribution: vi.fn(() => ({})),
}));

import type { HookScope } from '@/lib/services/guardrail/hooks/contract';
import { runHook } from '@/lib/services/guardrail/hooks/engine';
import { resetRecordCaches } from '@/lib/services/guardrail/hooks/recordCache';

const EMAIL = 'jane.doe@acme-retail.example';
// A number on the UK plan: the 07700 900xxx range is reserved for fiction and fits no plan.
const PHONE = '+44 7911 123456';
const USER_TURN = `Do I need to tell my manager first or HR? My email is ${EMAIL} and phone ${PHONE}.`;

const scope: HookScope = {
  tenantId: 'tenant-demo',
  tenantDbName: 't_tenant_demo',
  actor: { id: 'u1', kind: 'user', roles: ['developer'] },
  surface: 'agent',
  source: 'agent-playground',
  traceId: 'trace-pii-redact',
};

/** The demo row exactly as persisted (preset, one PII hook policy). */
function customerPiiRedaction(): IGuardrail {
  return {
    _id: '6c34bcf2-1c73-4fe8-99ef-13c7dba046bb',
    tenantId: 'tenant-demo',
    key: 'customer-pii-redaction',
    name: 'Customer PII Redaction',
    type: 'preset',
    target: 'input',
    action: 'redact',
    enabled: true,
    mode: 'enforce',
    failMode: 'open',
    modelKey: null,
    metadata: {},
    createdBy: 'user-1',
    hooks: {
      contractVersion: 2,
      policies: [
        {
          id: 'pii-customer',
          family: 'pii',
          enabled: true,
          hooks: ['input.pre'],
          schedule: { timing: 'sync', onFail: 'block' },
          action: 'redact',
          piiPolicyKey: 'customer-pii',
        },
      ],
      bindings: { 'input.pre': { enabled: true } },
    },
  } as unknown as IGuardrail;
}

beforeEach(() => {
  resetRecordCaches();
  vi.clearAllMocks();
  hoisted.findGuardrailByKey.mockResolvedValue(customerPiiRedaction());
  hoisted.findPiiPolicyByKey.mockResolvedValue({
    _id: 'pii-customer-policy',
    tenantId: 'tenant-demo',
    key: 'customer-pii',
    name: 'Customer PII',
    defaultAction: 'redact',
    categories: { email: true, phone: true, creditCard: true, iban: true },
    enabled: true,
    createdBy: 'user-1',
  } as unknown as IPiiPolicy);
  hoisted.createGuardrailEvaluationLog.mockResolvedValue(undefined);
});

afterEach(() => {
  resetRecordCaches();
});

describe('Customer PII Redaction preset on input.pre', () => {
  it('detects and redacts the email and the +44 phone, and logs the findings', async () => {
    const verdict = await runHook({
      contractVersion: 2,
      hook: 'input.pre',
      subject: { kind: 'text', text: USER_TURN, segments: [{ text: USER_TURN, path: '/text', offset: 0 }] },
      scope,
      guardrailKeys: ['customer-pii-redaction'],
    });

    expect(verdict.decision).toBe('redact');
    const categories = verdict.findings.map((f) => f.category).sort();
    expect(categories).toEqual(['email', 'phone']);
    expect(verdict.findings.every((f) => f.block !== true)).toBe(true);

    const rewritten = verdict.subject && 'text' in verdict.subject ? verdict.subject.text : '';
    expect(rewritten).not.toContain(EMAIL);
    expect(rewritten).not.toContain(PHONE);

    await vi.waitFor(() => expect(hoisted.createGuardrailEvaluationLog).toHaveBeenCalledTimes(1));
    const log = hoisted.createGuardrailEvaluationLog.mock.calls[0][0] as {
      passed: boolean;
      decision: string;
      findings: Array<{ category: string }>;
      inputText: string;
    };
    // passed=true is the documented semantics (no BLOCKING finding) — which is
    // exactly why the aggregate must not read findings only from failed rows.
    expect(log.passed).toBe(true);
    expect(log.decision).toBe('redact');
    expect(log.findings.map((f) => f.category).sort()).toEqual(['email', 'phone']);
    expect(log.inputText).not.toContain(EMAIL);
    expect(log.inputText).not.toContain(PHONE);
  });
});

describe('the text an evaluation log keeps', () => {
  it('is the log text the caller gives, with no hint of the values', async () => {
    const LOGGED = 'Do I need to tell my manager first or HR? My email is [EMAIL_kqzvtmwb] and phone [PHONE_abcdefgh].';
    await runHook({
      contractVersion: 2,
      hook: 'input.pre',
      subject: { kind: 'text', text: USER_TURN, segments: [{ text: USER_TURN, path: '/text', offset: 0 }] },
      scope,
      guardrailKeys: ['customer-pii-redaction'],
      logText: LOGGED,
    });

    await vi.waitFor(() => expect(hoisted.createGuardrailEvaluationLog).toHaveBeenCalledTimes(1));
    const log = hoisted.createGuardrailEvaluationLog.mock.calls[0][0] as {
      findings: Array<{ category: string; value?: string }>;
      inputText: string;
    };
    expect(log.inputText).toBe(LOGGED);
    expect(log.findings.map((f) => f.category).sort()).toEqual(['email', 'phone']);
    expect(log.findings.every((f) => f.value === undefined)).toBe(true);
  });

  it('keeps finding messages only as the caller’s masker gives them, and withholds them otherwise', async () => {
    const LOGGED = 'My email is [EMAIL_kqzvtmwb].';
    const masks: Array<((text: string) => Promise<string>) | undefined> = [
      async (text) => `masked: ${text}`,
      undefined,
      async () => {
        throw new Error('scan failed');
      },
    ];
    for (const logMask of masks) {
      await runHook({
        contractVersion: 2,
        hook: 'input.pre',
        subject: { kind: 'text', text: USER_TURN, segments: [{ text: USER_TURN, path: '/text', offset: 0 }] },
        scope,
        guardrailKeys: ['customer-pii-redaction'],
        logText: LOGGED,
        ...(logMask ? { logMask } : {}),
      });
    }

    await vi.waitFor(() => expect(hoisted.createGuardrailEvaluationLog).toHaveBeenCalledTimes(3));
    const messages = hoisted.createGuardrailEvaluationLog.mock.calls.map(
      ([log]) => (log as { findings: Array<{ message: string }> }).findings.map((f) => f.message),
    );
    expect(messages[0].length).toBeGreaterThan(0);
    expect(messages[0].every((message) => message.startsWith('masked: '))).toBe(true);
    for (const withheld of [messages[1], messages[2]]) {
      expect(withheld.every((message) => message === 'Not logged: PII protection is on for this call')).toBe(true);
    }
  });

  it('is the subject itself, masked, when the caller gives none', async () => {
    await runHook({
      contractVersion: 2,
      hook: 'input.pre',
      subject: { kind: 'text', text: USER_TURN, segments: [{ text: USER_TURN, path: '/text', offset: 0 }] },
      scope,
      guardrailKeys: ['customer-pii-redaction'],
    });

    await vi.waitFor(() => expect(hoisted.createGuardrailEvaluationLog).toHaveBeenCalledTimes(1));
    const log = hoisted.createGuardrailEvaluationLog.mock.calls[0][0] as {
      findings: Array<{ value?: string }>;
      inputText: string;
    };
    expect(log.inputText).toContain('Do I need to tell my manager first or HR?');
    // A short hint of each value, never the value itself.
    expect(log.findings.every((f) => typeof f.value === 'string' && !f.value.includes(EMAIL))).toBe(true);
  });
});
