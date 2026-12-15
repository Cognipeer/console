/**
 * Model Hub and personal-device models (provider driver `device`): the model is read-only there with a link to
 * Device Center, and its Logs tab says who answered each call — the device's name, or "Fallback: <model> · reason" —
 * with a filter and the tries that did not answer. (createElement, not JSX: the suite only collects `.test.ts`.)
 */
import React, { createElement as h, type ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MantineProvider } from '@mantine/core';
import { I18nProvider } from '@/lib/i18n';
import {
  PERSONAL_DEVICE_MODELS_HREF,
  DeviceManagedNotice,
  ServedAttempts,
  ServedCell,
  describeServed,
  isDeviceManaged,
  matchesServedFilter,
  type ServedLogFields,
} from '@/components/models/deviceServed';
import { en } from '@/lib/i18n/messages/en';
import { tr } from '@/lib/i18n/messages/tr';

(globalThis as { React?: typeof React }).React = React;

const render = (node: ReactNode, locale: 'en' | 'tr' = 'en') =>
  renderToStaticMarkup(h(MantineProvider, null, h(I18nProvider, { locale, children: node })));
const textOf = (html: string) => html.replace(/<style[^>]*>[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, '\'').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

const deviceRow: ServedLogFields = { served: { route: 'device', deviceId: 'd1', deviceName: 'MacBook Pro · Ayse', ownerUserId: 'u1', attempt: 1 } };
const fallbackRow: ServedLogFields = {
  modelKey: 'gpt-4-1-mini',
  servedFor: 'device-apple',
  served: {
    route: 'fallback',
    forModelKey: 'device-apple',
    reason: 'stalled',
    attempts: [
      { deviceId: 'd1', deviceName: 'MacBook Pro', outcome: 'stalled', phase: 'first-content', code: 'device-busy', ms: 3200 },
      { deviceId: 'd1', deviceName: 'MacBook Pro', outcome: 'failed', code: 'engine_failed', ms: 800 },
    ],
  },
};
const plainRow: ServedLogFields = {};

describe('read-only device models', () => {
  it('knows a device model by its driver', () => {
    expect(isDeviceManaged('device')).toBe(true);
    expect(isDeviceManaged('openai')).toBe(false);
    expect(isDeviceManaged(undefined)).toBe(false);
  });

  it('says it is managed in Personal Devices and links there (en + tr)', () => {
    const enHtml = render(h(DeviceManagedNotice, {}));
    expect(textOf(enHtml)).toContain('Managed in Personal Devices');
    expect(textOf(enHtml)).toContain('Manage in Personal Devices');
    expect(enHtml).toContain(`href="${PERSONAL_DEVICE_MODELS_HREF}"`);
    expect(enHtml).toContain('data-testid="device-managed-notice"');
    const trHtml = render(h(DeviceManagedNotice, {}), 'tr');
    expect(textOf(trHtml)).toContain('Kişisel Cihazlar’da yönetilir');
    expect(textOf(trHtml)).toContain('Kişisel Cihazlar’da yönet');
  });

  it('has a provider variant', () => {
    expect(textOf(render(h(DeviceManagedNotice, { kind: 'provider' })))).toContain('This provider belongs to a model published by Personal Devices');
  });
});

describe('Logs: "Served by"', () => {
  it('shows the device name on a device row', () => {
    const html = render(h(ServedCell, { log: deviceRow }));
    expect(textOf(html)).toBe('MacBook Pro · Ayse');
    expect(html).toContain('data-kind="device"');
  });

  it('shows "Fallback: <model> · <reason>" on a fallback row (en + tr)', () => {
    expect(textOf(render(h(ServedCell, { log: fallbackRow })))).toBe('Fallback: gpt-4-1-mini · stalled');
    expect(textOf(render(h(ServedCell, { log: fallbackRow }), 'tr'))).toBe('Yedek: gpt-4-1-mini · takıldı');
  });

  it('shows a dash on a row nobody was recorded for, and names an unknown reason as it is', () => {
    expect(textOf(render(h(ServedCell, { log: plainRow })))).toBe('—');
    expect(textOf(render(h(ServedCell, { log: { ...fallbackRow, served: { route: 'fallback', reason: 'something-new' } } })))).toBe('Fallback: gpt-4-1-mini · something-new');
  });

  it('filters rows: all, on device, on fallback', () => {
    expect(matchesServedFilter(deviceRow, 'device')).toBe(true);
    expect(matchesServedFilter(deviceRow, 'fallback')).toBe(false);
    expect(matchesServedFilter(fallbackRow, 'fallback')).toBe(true);
    expect(matchesServedFilter(fallbackRow, 'device')).toBe(false);
    expect(matchesServedFilter(plainRow, 'device')).toBe(false);
    expect(matchesServedFilter(plainRow, 'all')).toBe(true);
    // A row with only `servedFor` is a fallback row.
    expect(matchesServedFilter({ servedFor: 'device-apple' }, 'fallback')).toBe(true);
  });

  it('describes the row without words', () => {
    expect(describeServed(deviceRow)).toMatchObject({ kind: 'device', device: 'MacBook Pro · Ayse' });
    expect(describeServed(fallbackRow)).toMatchObject({ kind: 'fallback', model: 'gpt-4-1-mini', reason: 'stalled', attempts: 2 });
    expect(describeServed(plainRow).kind).toBe('none');
  });

  it('lists the tries that did not answer in the detail', () => {
    const text = textOf(render(h(ServedAttempts, { log: fallbackRow })));
    expect(text).toContain('Attempts');
    expect(text).toContain('MacBook Pro: Stalled · no first output · device-busy · 3.2 s');
    expect(text).toContain('MacBook Pro: Failed · engine_failed · 0.8 s');
    expect(render(h(ServedAttempts, { log: deviceRow }))).toBe(render(null));
  });

  it('has the wording in both languages', () => {
    expect(en.modelDetail.device.servedBy).toBe('Served by');
    expect(tr.modelDetail.device.servedBy).toBe('Sunan');
    expect(Object.keys(tr.modelDetail.device.reasons).sort()).toEqual(Object.keys(en.modelDetail.device.reasons).sort());
  });
});
