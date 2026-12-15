'use client';

/**
 * What a person sees when a feature cannot be used, in one place.
 *
 *   - `reason="package"` (default): the workspace's package does not include the feature. A license is a
 *     package, so this is a package upgrade ("Kanallar paketinizde yok. Kullanmak için paketinizi
 *     yükseltin.") with a link to the license page, never "an Enterprise license".
 *   - `reason="installation"`: this installation does not have the feature at all (the module is not in
 *     this build, e.g. the community edition's placeholder pages). Neutral, no upgrade offered.
 *
 * `variant="page"` (default) replaces a whole page; `variant="inline"` is a callout inside a screen.
 * Screens that need the words without the box (a tooltip, a badge, a form hint) use
 * `usePackageUpgradeText()`. The words are the `packageUpgrade` messages (packageUpgrade.{en,tr}.ts);
 * the server's English sentences are in src/lib/license/packageMessages.ts.
 *
 * Community code: it renders in a build where the enterprise module code is entirely absent, so it must
 * not import any enterprise module.
 */

import Link from 'next/link';
import { useMemo, type ReactNode } from 'react';
import { Alert, Anchor, Stack, Text } from '@mantine/core';
import { IconLock } from '@tabler/icons-react';
import { useTranslations } from '@/lib/i18n';

/** Where a package is seen and changed (Settings → License). */
export const LICENSE_PAGE_HREF = '/dashboard/license';

/** Why a feature cannot be used: not in the workspace's package, or not in this installation at all. */
export type FeatureUnavailableReason = 'package' | 'installation';

export type PackageUpgradeText = {
  /** The product name of a package module id or `packageUpgrade.features` key; any other text as it is. */
  featureName: (feature: string) => string;
  /** "Kanallar paketinizde yok" / "Bu özellik bu kurulumda yok". */
  title: (feature?: string, reason?: FeatureUnavailableReason) => string;
  /** The full sentence(s): "Kanallar paketinizde yok. Kullanmak için paketinizi yükseltin." */
  message: (feature?: string, reason?: FeatureUnavailableReason) => string;
  /** A badge or tooltip label: "Paketinizde yok" / "Bu kurulumda yok". */
  short: (reason?: FeatureUnavailableReason) => string;
  /** "Kullanmak için paketinizi yükseltin." */
  body: string;
  /** "Lisansı görüntüle". */
  action: string;
  eyebrow: (reason?: FeatureUnavailableReason) => string;
};

export function usePackageUpgradeText(): PackageUpgradeText {
  const t = useTranslations('packageUpgrade');
  return useMemo(() => {
    const featureName = (feature: string): string => {
      const key = `features.${feature}`;
      const label = t(key);
      // An unknown key comes back as the full key: then the text is a name the screen already has.
      return label === `packageUpgrade.${key}` ? feature : label;
    };
    const base = (reason: FeatureUnavailableReason) => (reason === 'installation' ? 'notInInstallation.' : '');
    return {
      featureName,
      title: (feature, reason = 'package') => (feature
        ? t(`${base(reason)}title`, { feature: featureName(feature) })
        : t(`${base(reason)}titleGeneric`)),
      message: (feature, reason = 'package') => (feature
        ? t(`${base(reason)}message`, { feature: featureName(feature) })
        : t(`${base(reason)}messageGeneric`)),
      short: (reason = 'package') => t(`${base(reason)}short`),
      body: t('body'),
      action: t('action'),
      eyebrow: (reason = 'package') => t(`${base(reason)}eyebrow`),
    };
  }, [t]);
}

export type PackageUpgradeNoticeProps = {
  /** A package module id (`channels`, `mcp-hub`, …), a `packageUpgrade.features` key, or a product name. Omitted: "this feature". */
  feature?: string;
  reason?: FeatureUnavailableReason;
  variant?: 'page' | 'inline';
  /** The link to the license page. Default: shown for `package`, never for `installation`. */
  showAction?: boolean;
  /** Extra context under the text (inline only), e.g. what keeps working meanwhile. */
  children?: ReactNode;
};

export function PackageUpgradeNotice({
  feature,
  reason = 'package',
  variant = 'page',
  showAction,
  children,
}: PackageUpgradeNoticeProps) {
  const text = usePackageUpgradeText();
  const withAction = (showAction ?? true) && reason === 'package';
  const title = text.title(feature, reason);

  if (variant === 'inline') {
    return (
      <Alert
        variant="light"
        color={reason === 'package' ? 'orange' : 'gray'}
        icon={<IconLock size={16} />}
        title={title}
        data-testid="package-upgrade-notice"
        data-reason={reason}
      >
        <Stack gap={4}>
          {reason === 'package' ? <Text size="sm">{text.body}</Text> : null}
          {children ? <Text size="sm">{children}</Text> : null}
          {withAction ? (
            <Anchor component={Link} href={LICENSE_PAGE_HREF} size="sm" fw={600}>
              {text.action}
            </Anchor>
          ) : null}
        </Stack>
      </Alert>
    );
  }

  return (
    <div
      data-testid="package-upgrade-notice"
      data-reason={reason}
      style={{
        alignItems: 'center',
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
        justifyContent: 'center',
        minHeight: '60vh',
        padding: 32,
        textAlign: 'center',
      }}
    >
      <div style={{ fontSize: 13, fontWeight: 600, letterSpacing: 1, opacity: 0.6, textTransform: 'uppercase' }}>
        {text.eyebrow(reason)}
      </div>
      <h1 className="ds-h1" style={{ margin: 0 }}>{title}</h1>
      {reason === 'package' ? <p style={{ maxWidth: 520, opacity: 0.75, margin: 0 }}>{text.body}</p> : null}
      {withAction ? (
        <Link
          href={LICENSE_PAGE_HREF}
          style={{
            background: 'var(--ds-accent)',
            borderRadius: 8,
            color: '#fff',
            fontWeight: 600,
            marginTop: 8,
            padding: '10px 18px',
            textDecoration: 'none',
          }}
        >
          {text.action}
        </Link>
      ) : null}
    </div>
  );
}

export default PackageUpgradeNotice;
