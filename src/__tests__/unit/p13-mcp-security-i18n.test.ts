/**
 * The texts the MCP, Tools, IAM and token screens gained for the OWASP MCP hardening: the namespaces
 * `mcpSecurity` and `toolReview` and the single keys added to existing namespaces. English and Turkish carry the same
 * keys with the same {placeholders}, nothing is empty, a Turkish sentence is not the English one, and every key the
 * screens build at run time (from a closed set) exists in both languages.
 */
import { describe, expect, it } from 'vitest';
import { messages } from '@/lib/i18n/messages';
import { adminRequiredHintKey } from '@/components/mcp/useMcpAdmin';

type Tree = { [key: string]: string | Tree };

function flatten(tree: Tree, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(tree)) {
    const full = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') out[full] = value;
    else Object.assign(out, flatten(value, full));
  }
  return out;
}

const namespace = (locale: 'en' | 'tr', name: string): Record<string, string> => {
  let node: unknown = messages[locale];
  for (const part of name.split('.')) node = (node as Record<string, unknown> | undefined)?.[part];
  return flatten((node ?? {}) as Tree);
};
const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();

describe.each(['mcpSecurity', 'toolReview'])('%s translations', (name) => {
  const en = namespace('en', name);
  const tr = namespace('tr', name);

  it('has keys in both languages', () => {
    expect(Object.keys(en).length).toBeGreaterThan(15);
  });

  it('English and Turkish have exactly the same keys', () => {
    expect(Object.keys(tr).sort()).toEqual(Object.keys(en).sort());
  });

  it('no value is empty', () => {
    for (const [key, value] of Object.entries(en)) expect(value.trim(), `en ${key}`).not.toBe('');
    for (const [key, value] of Object.entries(tr)) expect(value.trim(), `tr ${key}`).not.toBe('');
  });

  it('both languages use the same {placeholders} for every key', () => {
    for (const key of Object.keys(en)) expect(placeholders(tr[key]), key).toEqual(placeholders(en[key]));
  });

  it('a Turkish sentence is not the English one', () => {
    // A name (the monitor column header "Guardrail" reads the same) is the one thing that may stay.
    const SAME = new Set(['guardrail.column']);
    for (const key of Object.keys(en)) {
      if (SAME.has(key)) continue;
      expect(tr[key], `tr ${key} still reads as English`).not.toBe(en[key]);
    }
  });
});

describe('keys the screens build at run time', () => {
  it('every "needs MCP admin permission" hint a refused field maps to exists in both languages', () => {
    const fields = ['toolChangePolicy', 'toolReview', 'toolAnnotations', 'internalConfig', 'exposure', 'endpointSlug'];
    for (const locale of ['en', 'tr'] as const) {
      const hints = namespace(locale, 'mcpSecurity');
      for (const field of fields) {
        const key = adminRequiredHintKey(field);
        expect(key, `${field} has a hint`).not.toBeNull();
        expect(hints[`adminRequired.${key}`], `${locale} adminRequired.${key}`).toBeTruthy();
      }
    }
  });

  it('the review reasons (new, changed, scan) of instructions and of tool actions have a text', () => {
    for (const locale of ['en', 'tr'] as const) {
      const instructions = namespace(locale, 'mcpSecurity');
      const tools = namespace(locale, 'toolReview');
      for (const reason of ['new', 'changed', 'scan']) {
        expect(instructions[`instructions.reason.${reason}`], `${locale} instructions.reason.${reason}`).toBeTruthy();
        expect(tools[`reason.${reason}`], `${locale} toolReview reason.${reason}`).toBeTruthy();
      }
    }
  });
});

describe('the public path hint says what the server enforces', () => {
  it('names 12 characters, not the old 8, in both languages', () => {
    for (const locale of ['en', 'tr'] as const) {
      const hint = namespace(locale, 'mcpSecurity')['publicPath.hint'];
      expect(hint, locale).toContain('12');
      expect(hint, locale).not.toMatch(/\b8\b/);
    }
  });
});

describe('single keys added to existing namespaces', () => {
  const lookup = (locale: 'en' | 'tr', path: string): unknown =>
    path.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], messages[locale]);

  it.each([
    'iamCenter.matrix.notEnforced',
    'iamCenter.matrix.notEnforcedHint',
    'iamTokens.mcpServers.ownerAccountNotice',
    'agents.hitl.sharedNameBadge',
    'agents.hitl.sharedNameHint',
  ])('%s exists in English and Turkish and differs between them', (key) => {
    const en = lookup('en', key);
    const tr = lookup('tr', key);
    expect(typeof en, `en ${key}`).toBe('string');
    expect(typeof tr, `tr ${key}`).toBe('string');
    expect((en as string).trim()).not.toBe('');
    expect((tr as string).trim()).not.toBe('');
    expect(tr).not.toBe(en);
  });
});
