// @vitest-environment jsdom
/**
 * The ways to Cognipeer Support from the console: the Support item of the Help menu in the left menu (and in the
 * phone's drawer) and the link on the sign-in page, where nobody is signed in yet. Both stay out of the way
 * while Support is not set up.
 */
import { createElement as h, type ReactNode } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { click, installDomStubs, mount, q, type Mounted } from '../helpers/iamCenterUi';

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/dashboard/overview',
  useRouter: () => ({ push: () => undefined, prefetch: () => undefined, replace: () => undefined }),
}));

vi.mock('@/components/common/navigation/useNavigationFeedback', () => ({
  useNavigationFeedback: () => ({ push: () => undefined }),
  usePendingNavigationKey: () => null,
  useIntentPrefetch: () => ({ getIntentProps: () => ({}) }),
}));

vi.mock('next/link', () => ({
  default: (props: { href: string; children?: ReactNode; [key: string]: unknown }) => {
    const { href, children, ...rest } = props;
    delete rest.onNavigate;
    delete rest.prefetch;
    return h('a', { href, ...rest }, children);
  },
}));

import LoginSupportLink, { LoginSupportProvider, supportLoginHref } from '@/components/auth/LoginSupportLink';
import Sidebar, { type SidebarProps } from '@/components/layout/launcher/Sidebar';
import { SUBNAV_CONFIG, visibleSubNavItems } from '@/components/layout/launcher/ServiceSubNav';
import { getDashboardServices, type DashboardServiceDefinition } from '@/lib/utils/dashboardServices';

const owner = getDashboardServices({ role: 'owner', isTenantAdmin: true, isOnPrem: true });
const pagesFor = (service: DashboardServiceDefinition) => visibleSubNavItems(SUBNAV_CONFIG[service.id], () => true, true);

function menu(props: Partial<SidebarProps> = {}) {
  return h(Sidebar, {
    services: owner,
    activeService: null,
    settingsItems: [],
    settingsHref: '/dashboard/projects',
    settingsActive: false,
    onHelpClick: () => undefined,
    pathname: '/dashboard/overview',
    pagesFor,
    ...props,
  });
}

let mounted: Mounted | undefined;
beforeAll(() => installDomStubs());
afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
  window.localStorage.clear();
});

vi.setConfig({ testTimeout: 20_000 });

describe('Support in the left menu', () => {
  it('has an item in the Help menu that opens Support when Support is set up', async () => {
    const onSupportClick = vi.fn();
    mounted = await mount(menu({ onSupportClick }));
    await click(q('[data-testid="sidebar-help"]'));
    const item = q('[data-testid="help-support"]');
    expect(item?.textContent).toContain('Contact Support');

    await click(item);
    expect(onSupportClick).toHaveBeenCalledTimes(1);
  });

  it('has no item while Support is not set up', async () => {
    mounted = await mount(menu());
    await click(q('[data-testid="sidebar-help"]'));
    expect(q('[data-testid="help-docs"]')).not.toBeNull();
    expect(q('[data-testid="help-support"]')).toBeNull();
  });

  it('closes the phone drawer before it opens Support', async () => {
    const calls: string[] = [];
    mounted = await mount(
      menu({
        variant: 'drawer',
        onNavigate: () => calls.push('close'),
        onSupportClick: () => calls.push('support'),
      }),
    );

    await click(q('[data-testid="sidebar-help"]'));
    await click(q('[data-testid="help-support"]'));
    expect(calls).toEqual(['close', 'support']);
  });

  it('is in Turkish for a Turkish console', async () => {
    mounted = await mount(menu({ onSupportClick: () => undefined }), 'tr');
    expect(q('[data-testid="sidebar-help"]')?.textContent).toBe('Yardım');
    await click(q('[data-testid="sidebar-help"]'));
    expect(q('[data-testid="help-support"]')?.textContent).toContain('Destek\'e yaz');
  });
});

const withSupport = (baseUrl: string | null) =>
  h(LoginSupportProvider, { baseUrl, children: h(LoginSupportLink) });

describe('Support on the sign-in page', () => {
  it('links to the sign-in of the Support app in the language of the page', async () => {
    mounted = await mount(withSupport('https://support.example.com'));
    const link = q<HTMLAnchorElement>('[data-testid="login-support"] a');
    expect(link?.getAttribute('href')).toBe('https://support.example.com/en/login');
    expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(link?.getAttribute('target')).toBe('_blank');
  });

  it('uses the Turkish sign-in for a Turkish page', async () => {
    mounted = await mount(withSupport('https://support.example.com/'), 'tr');
    expect(q<HTMLAnchorElement>('[data-testid="login-support"] a')?.getAttribute('href')).toBe(
      'https://support.example.com/tr/login',
    );
  });

  it('shows nothing while Support is not set up', async () => {
    mounted = await mount(withSupport(null));
    expect(q('[data-testid="login-support"]')).toBeNull();
  });

  it('builds only web addresses', () => {
    expect(supportLoginHref('https://support.example.com', 'en')).toBe('https://support.example.com/en/login');
    expect(supportLoginHref('http://localhost:3100', 'tr')).toBe('http://localhost:3100/tr/login');
    expect(supportLoginHref('javascript:alert(1)', 'en')).toBeNull();
    expect(supportLoginHref('ftp://support.example.com', 'en')).toBeNull();
    expect(supportLoginHref('not a url', 'en')).toBeNull();
  });
});
