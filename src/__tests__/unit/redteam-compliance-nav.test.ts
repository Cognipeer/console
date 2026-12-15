/**
 * The Compliance entry of the Red Team sub-nav: its place between Probes and API, its matcher, the way the
 * Campaigns entry stays off the compliance pages, the label in both languages, and the page's words in both
 * languages (same keys).
 */
import { describe, expect, it } from 'vitest';
import { SUBNAV_CONFIG } from '@/components/layout/launcher/ServiceSubNav';
import { en } from '@/lib/i18n/messages/en';
import { tr } from '@/lib/i18n/messages/tr';
import { redteamComplianceEn } from '@/lib/i18n/messages/redteamCompliance.en';
import { redteamComplianceTr } from '@/lib/i18n/messages/redteamCompliance.tr';

const items = SUBNAV_CONFIG.redteam;
const search = new URLSearchParams();

function keysOf(value: unknown, prefix = ''): string[] {
  if (typeof value !== 'object' || value === null) return [prefix];
  return Object.entries(value).flatMap(([k, v]) => keysOf(v, prefix ? `${prefix}.${k}` : k));
}

describe('Red Team sub-nav: Compliance', () => {
  it('sits after Probes and before API', () => {
    const ids = items.map((i) => i.id);
    expect(ids.indexOf('compliance')).toBe(ids.indexOf('probes') + 1);
    expect(ids.indexOf('compliance')).toBe(ids.indexOf('api') - 1);
  });

  it('points at the page and is active only on it', () => {
    const item = items.find((i) => i.id === 'compliance')!;
    expect(item.href).toBe('/dashboard/redteam/compliance');
    expect(item.labelKey).toBe('redteamCompliance');
    expect(item.matcher?.('/dashboard/redteam/compliance', search)).toBe(true);
    expect(item.matcher?.('/dashboard/redteam/probes', search)).toBe(false);
  });

  it('keeps the Campaigns entry off the compliance pages', () => {
    const campaigns = items.find((i) => i.id === 'campaigns')!;
    expect(campaigns.matcher?.('/dashboard/redteam', search)).toBe(true);
    expect(campaigns.matcher?.('/dashboard/redteam/campaigns/abc', search)).toBe(true);
    expect(campaigns.matcher?.('/dashboard/redteam/compliance', search)).toBe(false);
  });

  it('has the nav label in English and Turkish', () => {
    expect(en.navigation.redteamCompliance).toBe('Compliance');
    expect(tr.navigation.redteamCompliance).toBe('Uyum');
  });
});

describe('redteamCompliance messages', () => {
  it('are registered in both languages with the same keys', () => {
    expect(en.redteamCompliance).toBe(redteamComplianceEn);
    expect(tr.redteamCompliance).toBe(redteamComplianceTr);
    expect(keysOf(redteamComplianceTr).sort()).toEqual(keysOf(redteamComplianceEn).sort());
  });

  it('keep the same {placeholders} per key', () => {
    const placeholders = (value: unknown): string[] =>
      typeof value === 'string' ? (value.match(/\{\w+\}/g) ?? []).sort() : [];
    const flat = (o: unknown, p = ''): Record<string, unknown> =>
      typeof o === 'object' && o !== null
        ? Object.assign({}, ...Object.entries(o).map(([k, v]) => flat(v, p ? `${p}.${k}` : k)))
        : { [p]: o };
    const enFlat = flat(redteamComplianceEn);
    const trFlat = flat(redteamComplianceTr);
    for (const key of Object.keys(enFlat)) expect(placeholders(trFlat[key])).toEqual(placeholders(enFlat[key]));
  });
});
