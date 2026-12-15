/**
 * The Usage screen's plan card says what the portal seats are made of AND the 24 h peak of the pool (what the contract's measure
 * is read from), in both languages, and says nothing about a peak when there is none.
 * (createElement, not JSX: the suite only collects `.test.ts`.)
 */
import React, { createElement as h, type ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MantineProvider } from '@mantine/core';
import { I18nProvider } from '@/lib/i18n';
import UsageOverviewTab from '@/components/usage/UsageOverviewTab';
import type { UsageSummary } from '@/lib/limits/usageSummary';

(globalThis as { React?: typeof React }).React = React;

const render = (node: ReactNode, locale: 'en' | 'tr' = 'en') =>
  renderToStaticMarkup(h(MantineProvider, null, h(I18nProvider, { locale, children: node })));
const textOf = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, '\'').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

function summary(portal: Partial<NonNullable<UsageSummary['plan']>['seats']['portal']>): UsageSummary {
  return {
    plan: {
      id: 'team',
      name: 'Team',
      seats: {
        console: { used: 3, limit: 10 },
        portal: { used: 12, limit: 10, zone: 'over', members: 2, externals: 10, ...portal },
      },
    },
    capacity: [],
    monthly: [],
    period: '2026-11',
    resetsAt: '2026-12-01T00:00:00.000Z',
    storage: { usedBytes: 0 },
    credits: null,
    banners: [],
    counterScope: 'pod',
  } as unknown as UsageSummary;
}

const show = (portal: Partial<NonNullable<UsageSummary['plan']>['seats']['portal']>, locale: 'en' | 'tr' = 'en') =>
  textOf(render(h(UsageOverviewTab, { summary: summary(portal), onOpenCredits: () => undefined }), locale));

describe('UsageOverviewTab: the portal seats', () => {
  it('shows the 24 h peak of the portal pool when there is one (en and tr)', () => {
    expect(show({ peak24h: 14 })).toContain('Portal seats, 24 h peak: 14');
    expect(show({ peak24h: 14 }, 'tr')).toContain('Portal kullanıcı hakları, 24 sa zirve: 14');
  });

  it('shows a peak of zero (it is a number, not an absence)', () => {
    expect(show({ peak24h: 0 })).toContain('Portal seats, 24 h peak: 0');
  });

  it('says nothing about a peak when none was recorded', () => {
    // (the capacity card has its own "24 h peak" heading: the portal's line is the one asked about)
    expect(show({})).not.toContain('Portal seats, 24 h peak');
    expect(show({}, 'tr')).not.toContain('Portal kullanıcı hakları, 24 sa zirve');
  });

  it('keeps showing what the pool is made of beside the peak', () => {
    const text = show({ peak24h: 14 });
    expect(text).toContain('2 invited, 10 from applications');
    expect(text).toContain('Over the portal seat limit by 2');
  });
});

describe('UsageOverviewTab: the applications of the external people', () => {
  const issuers = [{ issuer: 'https://a.example.com', count: 7 }, { issuer: 'https://b.example.com', count: 3 }];

  it('lists them as the whole count when the tally is complete', () => {
    const text = show({ externalsByIssuer: issuers });
    expect(text).toContain('Applications: https://a.example.com (7), https://b.example.com (3)');
    expect(text).not.toContain('partial count');
  });

  it('says the counts are partial when the tally did not cover every external person (en and tr)', () => {
    expect(show({ externalsByIssuer: issuers, externalsByIssuerTruncated: true }))
      .toContain('Applications (partial count, not every person is counted): https://a.example.com (7), https://b.example.com (3)');
    expect(show({ externalsByIssuer: issuers, externalsByIssuerTruncated: true }, 'tr'))
      .toContain('Uygulamalar (kısmi sayım, herkes sayılmadı): https://a.example.com (7)');
  });
});
