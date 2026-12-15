/**
 * A license is a package: a feature the workspace's package leaves out is offered to console users as a package
 * upgrade ("Kanallar paketinizde yok. Kullanmak için paketinizi yükseltin." + "Lisansı görüntüle"), a feature this
 * installation does not have gets a neutral text, and portal end users only learn whom to ask. The words live in
 * one place: PackageUpgradeNotice / usePackageUpgradeText (packageUpgrade.{en,tr}) and packageMessages.ts.
 * (createElement, not JSX: the suite only collects `.test.ts`.)
 */
import React, { createElement as h, type ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MantineProvider } from '@mantine/core';
import { I18nProvider } from '@/lib/i18n';
import { en } from '@/lib/i18n/messages/en';
import { tr } from '@/lib/i18n/messages/tr';
import {
  LICENSE_PAGE_HREF,
  PackageUpgradeNotice,
  usePackageUpgradeText,
  type FeatureUnavailableReason,
} from '@/components/license/PackageUpgradeNotice';
import {
  END_USER_UNAVAILABLE_MESSAGE,
  PACKAGE_FEATURE_LABELS,
  modulePackageUpgradeMessage,
  notInInstallationMessage,
  packageUpgradeMessage,
} from '@/lib/license/packageMessages';
import { ENTERPRISE_API_RULES } from '@/lib/license/enterprise-access';

(globalThis as { React?: typeof React }).React = React;

const render = (node: ReactNode, locale: 'en' | 'tr' = 'en') =>
  renderToStaticMarkup(h(MantineProvider, null, h(I18nProvider, { locale, children: node })));
/** The visible text of rendered markup (tags dropped, the few entities React writes decoded). */
const textOf = (html: string) =>
  html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, '\'').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const hrefs = (html: string) => [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);

describe('PackageUpgradeNotice', () => {
  it('names the feature and offers the package upgrade with a link to the license page (tr + en)', () => {
    const trHtml = render(h(PackageUpgradeNotice, { feature: 'channels' }), 'tr');
    expect(textOf(trHtml)).toContain('Kanallar paketinizde yok');
    expect(textOf(trHtml)).toContain('Kullanmak için paketinizi yükseltin.');
    expect(textOf(trHtml)).toContain('Lisansı görüntüle');
    expect(hrefs(trHtml)).toEqual([LICENSE_PAGE_HREF]);

    const enHtml = render(h(PackageUpgradeNotice, { feature: 'channels' }));
    expect(textOf(enHtml)).toContain('Your package doesn\'t include Channels');
    expect(textOf(enHtml)).toContain('Upgrade your package to use it.');
    expect(textOf(enHtml)).toContain('View license');
    expect(enHtml).toContain('data-reason="package"');
  });

  it('says "this feature" when the screen does not know which, and keeps a name it does not know as it is', () => {
    expect(textOf(render(h(PackageUpgradeNotice, {}), 'tr'))).toContain('Bu özellik paketinizde yok');
    expect(textOf(render(h(PackageUpgradeNotice, {})))).toContain('This feature isn\'t included in your package');
    expect(textOf(render(h(PackageUpgradeNotice, { feature: 'Widget Studio' })))).toContain('Your package doesn\'t include Widget Studio');
  });

  it('is neutral when the installation does not have the feature: no upgrade, no link, no "Enterprise"', () => {
    for (const locale of ['en', 'tr'] as const) {
      const html = render(h(PackageUpgradeNotice, { feature: 'flows', reason: 'installation' }), locale);
      expect(hrefs(html)).toEqual([]);
      expect(textOf(html)).not.toMatch(/Enterprise|Kurumsal|paketinizi yükseltin|Upgrade your package/);
      expect(html).toContain('data-reason="installation"');
    }
    expect(textOf(render(h(PackageUpgradeNotice, { feature: 'flows', reason: 'installation' }), 'tr'))).toContain('Akışlar bu kurulumda yok');
    expect(textOf(render(h(PackageUpgradeNotice, { reason: 'installation' })))).toContain('This feature isn\'t available in this installation');
  });

  it('renders inline as a callout, with the extra context the screen passes', () => {
    const html = render(h(PackageUpgradeNotice, { feature: 'sandbox', variant: 'inline' }, 'The agent runs without its sandbox tools meanwhile.'), 'tr');
    expect(html).toContain('role="alert"');
    expect(textOf(html)).toContain('Sandbox paketinizde yok');
    expect(textOf(html)).toContain('The agent runs without its sandbox tools meanwhile.');
    expect(hrefs(html)).toEqual([LICENSE_PAGE_HREF]);
    expect(hrefs(render(h(PackageUpgradeNotice, { feature: 'sandbox', variant: 'inline', showAction: false })))).toEqual([]);
  });

  it('gives screens the same words without the box', () => {
    let seen: Record<string, string> = {};
    function Probe({ reason }: { reason: FeatureUnavailableReason }) {
      const text = usePackageUpgradeText();
      seen = { title: text.title('mcp-hub', reason), message: text.message('mcp-hub', reason), short: text.short(reason) };
      return null;
    }
    render(h(Probe, { reason: 'package' }), 'tr');
    expect(seen).toEqual({
      title: 'MCP Hub’lar paketinizde yok',
      message: 'MCP Hub’lar paketinizde yok. Kullanmak için paketinizi yükseltin.',
      short: 'Paketinizde yok',
    });
    render(h(Probe, { reason: 'installation' }));
    expect(seen).toEqual({
      title: 'This installation doesn\'t include MCP Hubs',
      message: 'This installation doesn\'t include MCP Hubs.',
      short: 'Not in this installation',
    });
  });
});

describe('packageMessages (the server\'s words)', () => {
  it('offers the package upgrade, naming the module by its product name', () => {
    expect(modulePackageUpgradeMessage('connectors')).toBe('Your package doesn\'t include Connectors. Upgrade your package to use it.');
    expect(modulePackageUpgradeMessage('device-center')).toBe('Your package doesn\'t include Device Center. Upgrade your package to use it.');
    expect(modulePackageUpgradeMessage('something-new')).toBe('Your package doesn\'t include something-new. Upgrade your package to use it.');
    expect(packageUpgradeMessage()).toBe('This feature isn\'t included in your package. Upgrade your package to use it.');
  });

  it('is neutral for a feature this installation does not have, and end users only learn whom to ask', () => {
    expect(notInInstallationMessage('Flows')).toBe('This installation doesn\'t include Flows.');
    expect(notInInstallationMessage()).toBe('This feature isn\'t available in this installation.');
    expect(END_USER_UNAVAILABLE_MESSAGE).toBe('This feature isn\'t available right now. Please contact your administrator.');
  });

  it('has a product name for every module the central guard gates, in both languages', () => {
    for (const rule of ENTERPRISE_API_RULES) {
      expect(PACKAGE_FEATURE_LABELS[rule.module], rule.module).toBeTruthy();
      expect((en.packageUpgrade.features as Record<string, string>)[rule.module], rule.module).toBeTruthy();
      expect((tr.packageUpgrade.features as Record<string, string>)[rule.module], rule.module).toBeTruthy();
    }
  });
});

describe('the console\'s words', () => {
  /** Every string of a message tree, with its key path. */
  function* strings(node: unknown, path: string[] = []): Generator<[string, string]> {
    if (typeof node === 'string') yield [path.join('.'), node];
    else if (node && typeof node === 'object') for (const [key, value] of Object.entries(node)) yield* strings(value, [...path, key]);
  }

  it('never ask for an Enterprise license (a license is a package)', () => {
    const offending = [...strings(en), ...strings(tr)]
      .filter(([, value]) => /Enterprise (licen[cs]e|lisans|edition|feature|plan)|Enterprise özelli|[Kk]urumsal (lisans|özellik)|enterprise licen/i.test(value))
      // The sign-up form's plan names are names, not a request for a license.
      .filter(([key]) => !key.startsWith('register.form.license.options'));
    expect(offending).toEqual([]);
  });

  it('tell portal end users whom to ask, without a package upgrade', () => {
    const enLicense = JSON.stringify(en).match(/"license":\{"title":"This feature isn't available right now","text":"Please contact your administrator\."\}/);
    expect(enLicense).not.toBeNull();
    expect(JSON.stringify(tr)).toContain('"license":{"title":"Bu özellik şu anda kullanılamıyor","text":"Yöneticinize başvurun."}');
  });
});
