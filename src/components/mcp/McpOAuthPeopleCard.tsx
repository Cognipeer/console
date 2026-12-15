'use client';

/**
 * The people's own connections of an MCP server that uses each person's account, on its page (MCP admins): who
 * connected, as which account, until when, and Remove (one person's, or everyone's). The tokens are never shown; a
 * removed person is asked to connect again at their next call.
 */
import { useCallback, useEffect, useState } from 'react';
import { Alert, Badge, Button, Group, Paper, Table, Text } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconTrash, IconUsers } from '@tabler/icons-react';
import { useConfirm } from '@/components/common/confirm';
import { useTranslations } from '@/lib/i18n';

interface PersonConnection {
  userId: string;
  userName?: string;
  userEmail?: string;
  connected: boolean;
  status?: 'active' | 'needs_reauth';
  account?: { label?: string };
  expiresAt?: string;
  connectedAt?: string;
}

const when = (value?: string) => (value ? new Date(value).toLocaleString() : '—');

export default function McpOAuthPeopleCard({ serverId, serverName }: { serverId: string; serverName: string }) {
  const t = useTranslations('mcpOAuth');
  const { confirmAction } = useConfirm();
  const [people, setPeople] = useState<PersonConnection[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/mcp/${serverId}/oauth/user-connections`, { cache: 'no-store' });
      if (!res.ok) throw new Error(String(res.status));
      const data = await res.json();
      setPeople(Array.isArray(data.connections) ? (data.connections as PersonConnection[]) : []);
      setLoadFailed(false);
    } catch {
      setLoadFailed(true);
    }
  }, [serverId]);

  useEffect(() => { void load(); }, [load]);

  const remove = (person?: PersonConnection) => confirmAction({
    title: person
      ? t('people.removeOneTitle', { name: person.userName ?? person.userEmail ?? person.userId })
      : t('people.removeAllTitle', { name: serverName }),
    message: person ? t('people.removeOneMessage') : t('people.removeAllMessage'),
    tone: 'danger',
    confirmLabel: t('people.removeConfirm'),
    action: async () => {
      const path = person ? `/${encodeURIComponent(person.userId)}` : '';
      const res = await fetch(`/api/mcp/${serverId}/oauth/user-connections${path}`, { method: 'DELETE' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(typeof data.error === 'string' ? data.error : t('people.removeFailed'));
      notifications.show({ color: 'teal', message: t('people.removed', { count: typeof data.removed === 'number' ? data.removed : 0 }) });
      await load();
    },
  });

  if (loadFailed) return <Alert color="red" variant="light" mb="md">{t('people.loadFailed')}</Alert>;
  if (!people) return null;

  return (
    <Paper withBorder p="md" radius="md" mb="md" data-testid="mcp-oauth-people">
      <Group justify="space-between" align="flex-start" mb="xs" wrap="nowrap">
        <div>
          <Group gap="xs">
            <IconUsers size={16} />
            <Text fw={600}>{t('people.title')}</Text>
            <Badge color="gray" variant="light">{people.length}</Badge>
          </Group>
          <Text size="xs" c="dimmed" mt={4}>{t('people.description')}</Text>
        </div>
        {people.length > 0 ? (
          <Button size="xs" variant="subtle" color="red" leftSection={<IconTrash size={14} />} onClick={() => { void remove(); }}>
            {t('people.removeAll')}
          </Button>
        ) : null}
      </Group>
      {people.length === 0 ? (
        <Text size="sm" c="dimmed">{t('people.empty')}</Text>
      ) : (
        <Table.ScrollContainer minWidth={560}>
          <Table verticalSpacing="xs" fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>{t('people.person')}</Table.Th>
                <Table.Th>{t('people.status')}</Table.Th>
                <Table.Th>{t('card.connectedAs')}</Table.Th>
                <Table.Th>{t('card.expires')}</Table.Th>
                <Table.Th>{t('card.connectedAt')}</Table.Th>
                <Table.Th aria-label={t('people.actions')} />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {people.map((person) => (
                <Table.Tr key={person.userId}>
                  <Table.Td>
                    <Text size="sm">{person.userName ?? person.userEmail ?? person.userId}</Text>
                    {person.userName && person.userEmail ? <Text size="xs" c="dimmed">{person.userEmail}</Text> : null}
                  </Table.Td>
                  <Table.Td>
                    {person.status === 'needs_reauth'
                      ? <Badge color="orange" variant="light">{t('card.needsReauth')}</Badge>
                      : <Badge color="teal" variant="light">{t('card.connected')}</Badge>}
                  </Table.Td>
                  <Table.Td>{person.account?.label ?? '—'}</Table.Td>
                  <Table.Td>{when(person.expiresAt)}</Table.Td>
                  <Table.Td>{when(person.connectedAt)}</Table.Td>
                  <Table.Td>
                    <Button size="compact-xs" variant="subtle" color="red" onClick={() => { void remove(person); }}>
                      {t('people.remove')}
                    </Button>
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
      )}
    </Paper>
  );
}
