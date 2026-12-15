/**
 * A connector action's files in the conversation (`buildConnectorConversationFiles`): a file the action stores becomes a
 * conversation file marked as the connector's, with its text extracted, and rides on the answer. It is read back only from
 * this conversation. A refusal the model can act on (size, count, quota, no bucket) reaches the package as a
 * `ConversationFileRefusal`.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  saveAgentOutputFile: vi.fn(),
  findSessionFileRecord: vi.fn(),
  readSessionFileContent: vi.fn(),
}));

vi.mock('@/lib/services/agents/sessionFiles', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/agents/sessionFiles')>();
  return {
    ...actual,
    saveAgentOutputFile: h.saveAgentOutputFile,
    findSessionFileRecord: h.findSessionFileRecord,
    readSessionFileContent: h.readSessionFileContent,
  };
});

import { ConversationFileRefusal } from '@/enterprise/tool-actions';
import { AgentAttachmentError } from '@/lib/services/agents/agentErrors';
import { buildConnectorConversationFiles, connectorFileName, CONNECTOR_MAX_FILES_PER_TURN } from '@/lib/services/agents/connectorConversationFiles';

const scope = { tenantDbName: 'tenant_db', tenantId: 't1', projectId: 'p1' };
const files = () => buildConnectorConversationFiles({
  scope,
  conversation: { _id: 'c1', agentKey: 'mail-assistant' },
  agentConfig: undefined,
  actorId: 'u1',
  tokenId: 'tok1',
});

beforeEach(() => {
  h.saveAgentOutputFile.mockReset();
  h.findSessionFileRecord.mockReset();
  h.readSessionFileContent.mockReset();
});

describe('a file a connector action stores', () => {
  it('becomes a conversation file marked as the connector\'s, with its text extracted, and rides on the answer', async () => {
    h.saveAgentOutputFile.mockResolvedValue({ fileId: 'f1', name: 'CV.pdf', mimeType: 'application/pdf', size: 4, origin: 'agent_output' });
    const conv = files();
    const ref = await conv.create({
      name: '../inbox/CV.pdf',
      mimeType: 'application/pdf',
      data: Buffer.from('%PDF'),
      origin: { connectorId: 'k1', package: 'cognipeer.gmail', action: 'get_attachment' },
    });
    expect(ref).toEqual({ fileId: 'f1', conversationId: 'c1' });
    expect(h.saveAgentOutputFile.mock.calls[0]![0]).toMatchObject({
      scope,
      conversation: { _id: 'c1', agentKey: 'mail-assistant' },
      fileName: 'CV.pdf',
      contentType: 'application/pdf',
      actorId: 'u1',
      tokenId: 'tok1',
      maxFileBytes: 20 * 1024 * 1024,
      turn: { saved: 0, maxFiles: CONNECTOR_MAX_FILES_PER_TURN },
      metadata: { source: 'connector', connector: { connectorId: 'k1', package: 'cognipeer.gmail', action: 'get_attachment' } },
      extractText: true,
    });
    expect((await conv.collectOutputs()).attachments.map((a) => a.fileId)).toEqual(['f1']);
  });

  it('is stored one at a time when calls arrive together', async () => {
    const order: string[] = [];
    h.saveAgentOutputFile.mockImplementation(async (input: { fileName: string }) => {
      order.push(`start ${input.fileName}`);
      await new Promise((r) => setTimeout(r, 10));
      order.push(`end ${input.fileName}`);
      return { fileId: input.fileName, name: input.fileName, mimeType: 'text/plain', size: 1 };
    });
    const conv = files();
    await Promise.all(['a.txt', 'b.txt'].map((name) => conv.create({ name, mimeType: 'text/plain', data: Buffer.from('x') })));
    expect(order).toEqual(['start a.txt', 'end a.txt', 'start b.txt', 'end b.txt']);
  });

  it('is refused with a reason the model can read, and a later file still goes through', async () => {
    h.saveAgentOutputFile
      .mockRejectedValueOnce(new AgentAttachmentError(409, 'too_many_files', 'At most 20 files can be created in one turn.'))
      .mockResolvedValueOnce({ fileId: 'f2', name: 'b.txt', mimeType: 'text/plain', size: 1 });
    const conv = files();
    const refused = conv.create({ name: 'a.txt', mimeType: 'text/plain', data: Buffer.from('x') });
    await expect(refused).rejects.toBeInstanceOf(ConversationFileRefusal);
    await expect(refused).rejects.toThrow('At most 20 files can be created in one turn.');
    await expect(conv.create({ name: 'b.txt', mimeType: 'text/plain', data: Buffer.from('x') })).resolves.toEqual({ fileId: 'f2', conversationId: 'c1' });
  });

  it('lets any other failure through as it is', async () => {
    h.saveAgentOutputFile.mockRejectedValue(new Error('storage down'));
    await expect(files().create({ name: 'a.txt', mimeType: 'text/plain', data: Buffer.from('x') })).rejects.not.toBeInstanceOf(ConversationFileRefusal);
  });
});

describe('a file a connector action reads', () => {
  it('comes from this conversation only', async () => {
    h.findSessionFileRecord.mockResolvedValue({ _id: 'f1', name: 'notes.txt', size: 5 });
    h.readSessionFileContent.mockResolvedValue({ data: Buffer.from('hello'), contentType: 'text/plain', size: 5 });
    await expect(files().read('f1')).resolves.toEqual({ name: 'notes.txt', mimeType: 'text/plain', data: Buffer.from('hello') });
    expect(h.findSessionFileRecord).toHaveBeenCalledWith(scope, 'c1', 'f1');
    expect(h.readSessionFileContent).toHaveBeenCalledWith(scope, 'c1', 'f1');
  });

  it('is null when the conversation has no such file', async () => {
    h.findSessionFileRecord.mockResolvedValue(null);
    await expect(files().read('elsewhere')).resolves.toBeNull();
    expect(h.readSessionFileContent).not.toHaveBeenCalled();
  });

  it('is refused before the download when it is too large', async () => {
    h.findSessionFileRecord.mockResolvedValue({ _id: 'f1', name: 'big.zip', size: 21 * 1024 * 1024 });
    await expect(files().read('f1')).rejects.toBeInstanceOf(ConversationFileRefusal);
    expect(h.readSessionFileContent).not.toHaveBeenCalled();
  });
});

describe('a connector file\'s name', () => {
  it('keeps the last segment, without control characters', () => {
    expect(connectorFileName('../../Q3\u0007 deck.pptx')).toBe('Q3 deck.pptx');
    expect(connectorFileName('..')).toBe('file');
    expect(connectorFileName(undefined)).toBe('file');
    expect(connectorFileName('x'.repeat(300))).toHaveLength(180);
  });
});
