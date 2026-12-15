'use client';

import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { useLocale, useTranslations } from '@/lib/i18n';

/**
 * The address of the Support app for the sign-in page, where nobody is signed in yet, so there is
 * nothing to hand over: the person lands on Support's own sign-in (an e-mail link), which is
 * the way to ask for help when they cannot sign in here. null while Support is not set up.
 */
const SupportBaseUrlContext = createContext<string | null>(null);

export function LoginSupportProvider({ baseUrl, children }: { baseUrl: string | null; children: ReactNode }) {
  return <SupportBaseUrlContext.Provider value={baseUrl}>{children}</SupportBaseUrlContext.Provider>;
}

export function supportLoginHref(baseUrl: string, locale: string): string | null {
  try {
    const url = new URL(`/${locale === 'tr' ? 'tr' : 'en'}/login`, baseUrl);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : null;
  } catch {
    return null;
  }
}

/** "Need help? Contact Support": renders nothing while Support is not set up. */
export default function LoginSupportLink() {
  const baseUrl = useContext(SupportBaseUrlContext);
  const locale = useLocale();
  const t = useTranslations('login');
  const href = useMemo(() => (baseUrl ? supportLoginHref(baseUrl, locale) : null), [baseUrl, locale]);
  if (!href) return null;

  return (
    <div data-testid="login-support" style={{ marginTop: 6 }}>
      {t('support.cta')}{' '}
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        style={{ color: 'var(--ds-accent)', fontWeight: 600, textDecoration: 'none' }}
      >
        {t('support.link')}
      </a>
    </div>
  );
}
