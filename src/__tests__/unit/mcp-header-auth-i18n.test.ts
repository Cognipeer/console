/**
 * The `mcpHeaderAuth` namespace (header authentication of a hosted MCP server: create screen, Security tab, connector
 * secret, connection details, request log labels) and the four audit labels added to `mcpOAuth.audit`: English and
 * Turkish carry the same keys with the same {placeholders}, no value is empty, and every key the screens build at run
 * time (from a closed set) exists in both languages.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { messages } from '@/lib/i18n/messages';
import { headerNameErrorKey, secretProblemKey, secretServerErrorKey, secretWarningKey } from '@/components/mcp/McpHeaderSecretModal';

const ROOT = path.resolve(__dirname, '../../..');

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

const namespace = (locale: 'en' | 'tr') => (messages[locale] as unknown as { mcpHeaderAuth: Tree }).mcpHeaderAuth;
const en = flatten(namespace('en'));
const tr = flatten(namespace('tr'));
const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();

describe('mcpHeaderAuth translations', () => {
  it('has a namespace in both languages, with keys', () => {
    expect(Object.keys(en).length).toBeGreaterThan(80);
  });

  it('English and Turkish have exactly the same keys', () => {
    expect(Object.keys(tr).sort()).toEqual(Object.keys(en).sort());
  });

  it('no value is empty', () => {
    for (const [key, value] of Object.entries(en)) expect(value.trim(), `en ${key}`).not.toBe('');
    for (const [key, value] of Object.entries(tr)) expect(value.trim(), `tr ${key}`).not.toBe('');
  });

  it('both languages use the same {placeholders} for every key', () => {
    for (const key of Object.keys(en)) {
      expect(placeholders(tr[key]), key).toEqual(placeholders(en[key]));
    }
  });

  it('a Turkish sentence is not the English one (everything that is text is translated)', () => {
    // Names, a code word and a placeholder-only value are the same in both languages.
    const SAME = new Set(['name.placeholder', 'connect.claudeCode', 'connect.curl', 'connect.apiToken', 'badge']);
    for (const key of Object.keys(en)) {
      if (SAME.has(key)) continue;
      expect(tr[key], `tr ${key} still reads as English`).not.toBe(en[key]);
    }
  });
});

describe('the audit labels of the connector secret', () => {
  const audit = (locale: 'en' | 'tr') =>
    (messages[locale] as unknown as { mcpOAuth: { audit: Record<string, string> } }).mcpOAuth.audit;

  it.each(['header_secret_set', 'header_secret_rotate', 'header_secret_revoke', 'header_secret_denied'])(
    '%s has a label in English and in Turkish',
    (action) => {
      expect(audit('en')[action], `en ${action}`).toEqual(expect.any(String));
      expect(audit('tr')[action], `tr ${action}`).toEqual(expect.any(String));
      expect(audit('tr')[action]).not.toBe(audit('en')[action]);
    },
  );

  it('the audit map has the same actions in both languages', () => {
    expect(Object.keys(audit('tr')).sort()).toEqual(Object.keys(audit('en')).sort());
  });
});

describe('the Turkish wording of Revoke is not the word for Cancel', () => {
  it('Revoke and its confirmation, status and audit label never use "İptal", which is how Cancel reads', () => {
    for (const key of ['secret.revoke', 'secret.revokeDialog.title', 'secret.revokeDialog.confirm', 'secret.revokeDialog.confirmLabel', 'secret.revoked', 'secret.revokeFailed']) {
      expect(tr[key], key).toMatch(/[Gg]eçersiz kıl/);
      expect(tr[key], key).not.toMatch(/[İi]ptal/);
    }
    const audit = (messages.tr as unknown as { mcpOAuth: { audit: Record<string, string> } }).mcpOAuth.audit;
    expect(audit.header_secret_revoke).toMatch(/geçersiz kılındı/);
    expect(audit.header_secret_revoke).not.toMatch(/[İi]ptal/);
    // the Cancel button keeps its own word
    expect(tr['secret.modal.cancel']).toBe('Vazgeç');
  });

  it('the status line has no "set by" part: the card cannot show a raw account id', () => {
    expect(en['secret.status.setBy']).toBeUndefined();
    expect(tr['secret.status.setBy']).toBeUndefined();
  });
});

describe('keys the screens build from a closed set', () => {
  const exists = (key: string) => {
    expect(en[key], `en ${key}`).toEqual(expect.any(String));
    expect(tr[key], `tr ${key}`).toEqual(expect.any(String));
  };

  it('header name problems', () => {
    for (const kind of ['required', 'format', 'authorization', 'reserved'] as const) exists(headerNameErrorKey(kind));
  });

  it('secret problems and weak shapes', () => {
    for (const kind of ['type', 'charset', 'short', 'long', 'edges', 'api_token'] as const) exists(secretProblemKey(kind));
    for (const warning of ['low_variety', 'context', 'common'] as const) exists(secretWarningKey(warning));
    // the confirmation a weak typed value needs
    exists('secret.warnings.accept');
    exists('secret.warnings.proceed');
  });

  it('what the server can answer to a secret request', () => {
    const keys = [
      secretServerErrorKey(409, 'header_auth_required'),
      secretServerErrorKey(409, 'header_secret_unsupported'),
      secretServerErrorKey(409, 'header_secret_changed'),
      secretServerErrorKey(400, 'weak_header_secret'),
      secretServerErrorKey(400, 'header_secret_is_api_token'),
      secretServerErrorKey(403),
    ];
    expect(keys.every((key) => key !== null)).toBe(true);
    for (const key of keys) exists(key as string);
    expect(secretServerErrorKey(500)).toBeNull();
    expect(secretServerErrorKey(400, 'invalid_header_secret')).toBeNull();
  });

  it('the overlap choices', () => {
    for (const choice of ['none', '1h', '24h']) exists(`secret.grace.${choice}`);
  });
});

// The screens that ask for these words.
const FILES = [
  'src/components/mcp/CreateMcpModal.tsx',
  'src/components/mcp/McpSecurityPanel.tsx',
  'src/components/mcp/McpHeaderSecretModal.tsx',
  'src/components/mcp/McpRequestLogsPanel.tsx',
  'src/components/mcp/McpDetailView.tsx',
];

describe('every literal key the screens ask for', () => {
  it('exists in both languages', () => {
    const missing: string[] = [];
    let checked = 0;
    for (const file of FILES) {
      const source = readFileSync(path.join(ROOT, file), 'utf8');
      const names = [...source.matchAll(/\bconst\s+(\w+)\s*=\s*useTranslations\(\s*'mcpHeaderAuth'\s*\)/g)].map((match) => match[1]);
      for (const name of new Set(names)) {
        for (const call of source.matchAll(new RegExp(`(?<![\\w.])${name}\\(\\s*'([^']+)'`, 'g'))) {
          checked += 1;
          if (typeof en[call[1]] !== 'string') missing.push(`en ${call[1]} (${file})`);
          if (typeof tr[call[1]] !== 'string') missing.push(`tr ${call[1]} (${file})`);
        }
      }
    }
    expect(checked).toBeGreaterThan(40);
    expect(missing).toEqual([]);
  });

  it('is asked for by some screen: no key is dead weight', () => {
    // A key nothing reads is a string nobody translated for a reason. Keys picked at run time are named here.
    const BY_CLOSED_SET = [
      /^errors\.(required|format|reserved|authorization)$/,
      /^secret\.errors\./,
      /^secret\.warnings\.(lowVariety|context|common)$/,
      /^secret\.grace\./,
      /^secret\.serverErrors\./,
      /^secret\.value\./,
    ];
    const sources = FILES.map((file) => readFileSync(path.join(ROOT, file), 'utf8')).join('\n');
    const unused = Object.keys(en).filter((key) => {
      if (BY_CLOSED_SET.some((pattern) => pattern.test(key))) return false;
      return !sources.includes(`'${key}'`);
    });
    expect(unused).toEqual([]);
  });
});
