/**
 * A phone finding is a number that fits a real numbering plan, not any 7–15
 * digit run. Order, contract and material numbers and spaced lists of readings
 * used to be caught as phones, so a PII guardrail on `block` refused ordinary
 * business messages. Both engines (`regex` and `cognipeer`) and the guardrail
 * family on top of them are covered.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  switchToTenant: vi.fn(),
  findPiiPolicyByKey: vi.fn(),
}));

vi.mock('@/lib/database', () => ({
  getDatabase: vi.fn(async () => hoisted),
  runWithTenantScope: vi.fn(async (_tenantDbName: string, fn: (db: typeof hoisted) => unknown) => fn(hoisted)),
}));

vi.mock('@/lib/services/availability/safetySkip', () => ({
  safetyCheckSkipped: vi.fn(async () => false),
}));

import { detect } from '@/lib/services/pii/detector';
import { isPhoneNumber } from '@/lib/services/pii/categories';
import { runPiiPolicy } from '@/lib/services/guardrail/families/pii';
import type { HookScope, HookSubject } from '@/lib/services/guardrail/hooks/contract';

const BUSINESS = [
  'Please check contract no 4712000456 before Friday.',
  'Order no 3100067890 has shipped.',
  'Material code 2000012345678 is out of stock.',
  'Readings: 12 34 56 78 90 11',
  'Batch sizes 101 202 303 404 505',
  // A date range fits Germany's variable-length plan after a 0; the global category reads TR only.
  'Training on 09-10-11.06.2026 in hall B',
  // Digits inside a longer code: an IBAN's "00…", a code glued to letters.
  'Account RO02WBAN006591234567RO01',
  'Code DA03510 100714700 pcs',
  // tr_phone's plan takes a bare number; an 800 delivery number does not fit its pattern.
  'Delivery 8001234567 left the warehouse',
];

const PHONES = [
  'Call me on +90 532 123 45 67.',
  'Cep: 0532 123 45 67',
  'Büro: +49 30 1234567',
  'Office: +44 20 7946 0958',
  'US desk: +1 202 555 0147',
  'Rückruf: 0049 30 1234567',
  // Glued to a label: a "+" number still counts.
  'Tel+90 532 123 45 67',
  'GSM+905321234567 / Fax',
  // A phone followed by another row of digits: the package fuses the two across the line break.
  'US desk: +1 202 555 0147\n12',
  'Cep: 0532 123 45 67\n2026',
];

const CATEGORIES = { phone: true, tr_phone: true, de_phone: true, email: true, creditCard: true };

describe('isPhoneNumber', () => {
  it('reads international numbers on their own plan and national ones on the given countries', () => {
    expect(isPhoneNumber('+90 532 123 45 67', [])).toBe(true);
    expect(isPhoneNumber('0532 123 45 67', ['TR'])).toBe(true);
    expect(isPhoneNumber('030 1234567', ['DE'])).toBe(true);
    expect(isPhoneNumber('532 123 45 67', ['TR'], true)).toBe(true);
    // A bare digit run is only a national number where the category says so.
    expect(isPhoneNumber('5321234567', ['TR'])).toBe(false);
    expect(isPhoneNumber('4712000456', ['TR'], true)).toBe(false);
    expect(isPhoneNumber('3100067890', ['TR'], true)).toBe(false);
    expect(isPhoneNumber('2026-09-19', ['TR'], true)).toBe(false);
  });
});

describe('regex engine', () => {
  const languages = ['global', 'tr', 'de'] as const;

  it.each(BUSINESS)('finds no phone in %j', (text) => {
    expect(detect(text, { categories: CATEGORIES, languages: [...languages] })).toEqual([]);
  });

  it.each(PHONES)('still finds the phone in %j', (text) => {
    const findings = detect(text, { categories: CATEGORIES, languages: [...languages] });
    expect(findings.some((f) => /phone/.test(f.category))).toBe(true);
  });

  it('keeps tr_phone and de_phone on their own national plans', () => {
    expect(detect('Cep 532 123 45 67', { categories: { tr_phone: true }, languages: ['tr'] })).toHaveLength(1);
    expect(detect('Tel 030 1234567', { categories: { de_phone: true }, languages: ['de'] })).toHaveLength(1);
    expect(detect('Nr 0471 2000456', { categories: { tr_phone: true }, languages: ['tr'] })).toEqual([]);
  });
});

const scope = { tenantId: 't1', tenantDbName: 'tenant_t1', projectId: 'proj-1' } as HookScope;
const subject = (text: string) => ({ text, segments: [{ path: '/messages/0/content', text }] }) as unknown as HookSubject;
const policy = {
  id: 'pii:1',
  family: 'pii',
  enabled: true,
  hooks: ['input.pre'],
  piiPolicyKey: 'contact-data',
  detectObfuscated: false,
} as unknown as Parameters<typeof runPiiPolicy>[0]['policy'];

beforeEach(() => vi.clearAllMocks());

describe.each(['regex', 'cognipeer'] as const)('guardrail pii family on block · %s engine', (engine) => {
  beforeEach(() => {
    hoisted.findPiiPolicyByKey.mockResolvedValue({
      _id: 'p1', key: 'contact-data', name: 'Contact data', tenantId: 't1', enabled: true, createdBy: 'u1',
      defaultAction: 'block', engine, languages: ['global', 'tr', 'de'], customPatterns: [],
      categories: CATEGORIES,
    });
  });

  const run = (text: string) => runPiiPolicy({ policy, subject: subject(text), hook: 'input.pre', scope, action: 'block' });

  it.each(BUSINESS)('lets %j through', async (text) => {
    const { findings } = await run(text);
    expect(findings).toEqual([]);
  });

  it.each(PHONES)('blocks %j', async (text) => {
    const { findings } = await run(text);
    expect(findings.some((f) => /phone/.test(String(f.category)))).toBe(true);
  });

  it('redacts a phone that the next line\'s number was fused with', async () => {
    const { findings } = await runPiiPolicy({ policy, subject: subject('US desk: +1 202 555 0147\n12'), hook: 'input.pre', scope, action: 'redact' });
    expect(findings.filter((f) => /phone/.test(String(f.category))).map((f) => f.value)).toEqual(['+1 202 555 0147']);
  });

  it('blocks a phone whose next lines carry digits past 15 in all, with only the global phone category on', async () => {
    hoisted.findPiiPolicyByKey.mockResolvedValue({
      _id: 'p1', key: 'contact-data', name: 'Contact data', tenantId: 't1', enabled: true, createdBy: 'u1',
      defaultAction: 'block', engine, languages: [], customPatterns: [], categories: { phone: true },
    });
    const { findings } = await run('Desk: +90 532 000 00 00\n1250');
    expect(findings.map((f) => f.value)).toContain('+90 532 000 00 00');
  });

  it('still blocks e-mail addresses and card numbers', async () => {
    const { findings } = await run('Write to deniz@example.com, card 4111 1111 1111 1111');
    const categories = findings.map((f) => String(f.category));
    expect(categories).toContain('email');
    expect(categories).toContain('creditCard');
  });
});
