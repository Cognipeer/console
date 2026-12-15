'use client';

import { useEffect, useState } from 'react';
import { Alert, Button, Group, Loader, Modal, ScrollArea, Text } from '@mantine/core';
import { IconAlertTriangle, IconDownload } from '@tabler/icons-react';
import AgentMarkdown from '@/components/agents/session/AgentMarkdown';
import { ragModulePath } from '@/lib/api/queries/rag';

/** Past this many characters a text is cut (the download has the whole file). */
const MAX_TEXT_CHARS = 300_000;

export function documentFileUrl(moduleKey: string, documentId: string, disposition: 'inline' | 'attachment'): string {
  return `${ragModulePath(moduleKey)}/documents/${encodeURIComponent(documentId)}/file?disposition=${disposition}`;
}

type Shown =
  | { kind: 'markdown' | 'text'; text: string; truncated: boolean }
  | { kind: 'image' | 'pdf'; url: string }
  | { kind: 'none' };

/** The kind is decided by the type the server says it serves (it only opens a short list inline), never by the name. */
export function previewKindOf(contentType: string): 'markdown' | 'text' | 'image' | 'pdf' | 'none' {
  const type = contentType.split(';')[0]!.trim().toLowerCase();
  if (type === 'text/markdown') return 'markdown';
  if (type === 'text/plain' || type === 'text/csv' || type === 'text/tab-separated-values' || type === 'application/json') return 'text';
  if (/^image\/(png|jpeg|gif|webp|avif|bmp)$/.test(type)) return 'image';
  if (type === 'application/pdf') return 'pdf';
  return 'none';
}

function prettyJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

export interface DocumentPreviewModalProps {
  moduleKey: string;
  document: { _id: string; fileName: string } | null;
  onClose: () => void;
}

/**
 * A document of a knowledge base, opened: Markdown formatted (react-markdown does not render raw HTML), other text
 * as text, images and PDFs as themselves, and for anything else a note and the download. The bytes come from the
 * authenticated `/file` route, which applies the same access rules as reading the document.
 */
export default function DocumentPreviewModal({ moduleKey, document, onClose }: DocumentPreviewModalProps) {
  const id = document?._id;
  const requestKey = id ? `${moduleKey}\u0000${id}` : null;
  const [settled, setSettled] = useState<{ key: string; shown?: Shown; failed?: boolean } | null>(null);

  useEffect(() => {
    if (!id) return undefined;
    const key = `${moduleKey}\u0000${id}`;
    setSettled(null);
    const controller = new AbortController();
    let objectUrl: string | undefined;
    void (async () => {
      try {
        const response = await fetch(documentFileUrl(moduleKey, id, 'inline'), { cache: 'no-store', signal: controller.signal });
        if (!response.ok) throw new Error(`File request failed (${response.status})`);
        const type = response.headers.get('content-type') ?? '';
        const kind = previewKindOf(type);
        let shown: Shown;
        if (kind === 'markdown' || kind === 'text') {
          const raw = await response.text();
          const text = type.startsWith('application/json') ? prettyJson(raw) : raw;
          shown = { kind, text: text.slice(0, MAX_TEXT_CHARS), truncated: text.length > MAX_TEXT_CHARS };
        } else if (kind === 'image' || kind === 'pdf') {
          // typed by us from the checked kind, never by the server's header
          const bytes = await response.arrayBuffer();
          const mime = kind === 'pdf' ? 'application/pdf' : type.split(';')[0]!.trim().toLowerCase();
          objectUrl = URL.createObjectURL(new Blob([bytes], { type: mime }));
          shown = { kind, url: objectUrl };
        } else {
          shown = { kind: 'none' };
        }
        if (!controller.signal.aborted) setSettled({ key, shown });
      } catch {
        if (!controller.signal.aborted) setSettled({ key, failed: true });
      }
    })();
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      setSettled(null);
    };
  }, [moduleKey, id]);

  const current = settled && settled.key === requestKey ? settled : null;
  const shown = current?.shown;

  return (
    <Modal opened={Boolean(document)} onClose={onClose} title={document?.fileName ?? ''} size="xl" centered>
      {!document ? null : (
        <>
          <div data-testid="rag-document-preview" style={{ minHeight: 160 }}>
            {!current ? (
              <Group justify="center" py="xl"><Loader size="sm" /></Group>
            ) : current.failed ? (
              <Alert variant="light" color="red" icon={<IconAlertTriangle size={16} />} role="alert">
                The preview could not be loaded. You can still download the file.
              </Alert>
            ) : shown?.kind === 'markdown' ? (
              <ScrollArea.Autosize mah="65vh"><AgentMarkdown text={shown.text} /></ScrollArea.Autosize>
            ) : shown?.kind === 'text' ? (
              <ScrollArea.Autosize mah="65vh">
                <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: 0, fontSize: 13 }}>{shown.text}</pre>
              </ScrollArea.Autosize>
            ) : shown?.kind === 'image' ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={shown.url} alt={document.fileName} style={{ maxWidth: '100%', maxHeight: '65vh', display: 'block', margin: '0 auto' }} />
            ) : shown?.kind === 'pdf' ? (
              <iframe src={shown.url} title={document.fileName} style={{ width: '100%', height: '65vh', border: 0 }} />
            ) : (
              <Text c="dimmed" size="sm">This file type cannot be previewed here. You can download it.</Text>
            )}
            {shown && 'truncated' in shown && shown.truncated ? (
              <Text c="dimmed" size="xs" mt="xs">The preview is cut; the download has the whole file.</Text>
            ) : null}
          </div>
          <Group justify="flex-end" mt="md">
            <Button
              component="a"
              href={documentFileUrl(moduleKey, document._id, 'attachment')}
              download
              variant="light"
              size="xs"
              leftSection={<IconDownload size={14} />}
            >
              Download
            </Button>
          </Group>
        </>
      )}
    </Modal>
  );
}
