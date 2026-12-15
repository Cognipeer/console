'use client';

/**
 * The Help menu of the left menu: Documentation, Diagnostics and Contact Support in one place, and under them the
 * recent failed requests of this tab with their references. A reference is the request id of the API's answer: the one
 * thing a person can read out to Support (or an administrator) so the request is found in the server's log. It is shown
 * in full and selectable, because the copy button needs the clipboard API, which a plain-http install does not have.
 * Each failure names its kind in plain words (src/lib/support/errorCatalog.ts) and, where the docs have a page for it,
 * offers "What to do" through `onOpenDocs`.
 *
 * The trigger is the caller's element (a row of the open menu or an icon button of the folded one). Without
 * `onSupportClick` (Support is not set up) or `diagnosticsHref` (the person cannot open Diagnostics) the menu leaves
 * that item out.
 */

import Link from 'next/link';
import type { ReactElement } from 'react';
import { ActionIcon, Box, Button, CopyButton, Group, Menu, Stack, Text, type MenuProps } from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { IconBook, IconCheck, IconCopy, IconLifebuoy, IconStethoscope } from '@tabler/icons-react';
import { useLocale, useTranslations } from '@/lib/i18n';
import type { DocTarget } from '@/lib/docs/docsLinks';
import { errorTopic, errorTopicDocs } from '@/lib/support/errorCatalog';
import { useRecentApiErrors, type RecentApiError } from '@/lib/support/recentApiErrors';

/** How many of the recent failures the menu lists; Support receives more (see openSupport). */
const LISTED_ERRORS = 5;

export interface HelpMenuProps {
  /** The trigger: one element that takes a ref. */
  children: ReactElement;
  /** Opens the docs panel on the page in view. */
  onDocsClick: () => void;
  /** Opens a docs page for an error's "What to do". Without it there is no such button. */
  onOpenDocs?: (target: DocTarget) => void;
  /** Opens Cognipeer Support. Without it the menu has no Support item. */
  onSupportClick?: () => void;
  /** The Diagnostics page. Without it the menu has no Diagnostics item. */
  diagnosticsHref?: string;
  /** Called before leaving through an item that navigates (the phone's drawer closes). */
  onNavigate?: () => void;
  position?: MenuProps['position'];
}

function timeOf(at: string, locale: string): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false });
}

export default function HelpMenu({
  children,
  onDocsClick,
  onOpenDocs,
  onSupportClick,
  diagnosticsHref,
  onNavigate,
  position = 'right-end',
}: HelpMenuProps) {
  const t = useTranslations('help');
  const locale = useLocale();
  const recent = useRecentApiErrors();
  const [opened, { open, close }] = useDisclosure(false);
  const listed = recent.slice(0, LISTED_ERRORS);

  const errorRow = (entry: RecentApiError, index: number) => {
    const topic = errorTopic(entry.status, entry.code);
    const docsId = onOpenDocs ? errorTopicDocs(topic) : undefined;
    const time = timeOf(entry.at, locale);
    return (
      <Box key={`${entry.at}-${index}`} px="sm" py={6} data-testid="help-recent-error">
        <Text component="span" display="block" size="xs" fw={600}>
          {t(`topics.${topic}`)} · {entry.status}
        </Text>
        <Text component="span" display="block" size="xs" c="dimmed" truncate="end">
          {entry.method} {entry.path}
          {time ? ` · ${time}` : ''}
        </Text>
        {entry.requestId ? (
          <Group gap={4} wrap="nowrap" align="center" mt={2}>
            <Text
              component="span"
              size="xs"
              ff="monospace"
              style={{ userSelect: 'text', wordBreak: 'break-all', flex: 1, minWidth: 0 }}
              data-testid="help-recent-error-reference"
            >
              {t('reference')}: {entry.requestId}
            </Text>
            <CopyButton value={entry.requestId} timeout={1500}>
              {({ copied, copy }) => (
                <ActionIcon
                  variant="subtle"
                  color={copied ? 'teal' : 'gray'}
                  size="sm"
                  onClick={copy}
                  aria-label={copied ? t('copied') : t('copyReference')}
                  title={copied ? t('copied') : t('copyReference')}
                >
                  {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
                </ActionIcon>
              )}
            </CopyButton>
          </Group>
        ) : null}
        {docsId && onOpenDocs ? (
          <Button
            variant="subtle"
            size="compact-xs"
            mt={2}
            px={4}
            data-testid="help-recent-error-docs"
            onClick={() => {
              close();
              onOpenDocs(docsId);
            }}
          >
            {t('whatToDo')}
          </Button>
        ) : null}
      </Box>
    );
  };

  return (
    <Menu
      opened={opened}
      onChange={(next) => (next ? open() : close())}
      position={position}
      offset={8}
      shadow="md"
      width={300}
    >
      <Menu.Target>{children}</Menu.Target>
      <Menu.Dropdown data-testid="help-menu">
        <Menu.Item
          leftSection={<IconBook size={16} stroke={1.7} />}
          onClick={onDocsClick}
          data-testid="help-docs"
        >
          <Text component="span" display="block" size="sm">
            {t('docs')}
          </Text>
          <Text component="span" display="block" size="xs" c="dimmed">
            {t('docsHint')}
          </Text>
        </Menu.Item>
        {diagnosticsHref ? (
          <Menu.Item
            component={Link}
            href={diagnosticsHref}
            leftSection={<IconStethoscope size={16} stroke={1.7} />}
            onClick={() => onNavigate?.()}
            data-testid="help-diagnostics"
          >
            <Text component="span" display="block" size="sm">
              {t('diagnostics')}
            </Text>
            <Text component="span" display="block" size="xs" c="dimmed">
              {t('diagnosticsHint')}
            </Text>
          </Menu.Item>
        ) : null}
        {onSupportClick ? (
          <Menu.Item
            leftSection={<IconLifebuoy size={16} stroke={1.7} />}
            onClick={onSupportClick}
            data-testid="help-support"
          >
            <Text component="span" display="block" size="sm">
              {t('support')}
            </Text>
            <Text component="span" display="block" size="xs" c="dimmed">
              {recent.length > 0 ? t('supportHintWithErrors') : t('supportHint')}
            </Text>
          </Menu.Item>
        ) : null}
        {listed.length > 0 ? (
          <>
            <Menu.Divider />
            <Menu.Label>{t('recentErrors')}</Menu.Label>
            <Stack gap={0}>{listed.map(errorRow)}</Stack>
          </>
        ) : null}
      </Menu.Dropdown>
    </Menu>
  );
}
