/**
 * The files of the conversation a run is in, as a connector action's `ctx.files` sees them (the seam's
 * `ToolConversationFiles`, `@/enterprise/tool-actions`).
 *
 * - Stored by the action (a mail attachment it fetched): a conversation file of origin `agent_output`, its record marked
 *   `metadata.source: 'connector'` with the connector's package and the action. Its text is extracted as an upload's is,
 *   so the model can read it, and it rides on the answer like a file the agent wrote. The answer to the action carries
 *   the file's id and the conversation's, which is what another system needs to download it through the API
 *   (`/api/client/v1/agents/sessions/{conversationId}/files/{fileId}/content`).
 * - Read by the action (a file to attach to a mail it sends): only a file of this conversation (`findSessionFileRecord`
 *   checks the conversation and the project). The connector host lets the action read only the files its arguments
 *   name and the ones it stored itself.
 */

import type { IAgentConfig, IAgentConversation, IAgentMessageAttachment } from '@/lib/database/provider/types.domain';
import { ConversationFileRefusal, type ToolConversationFiles } from '@/enterprise/tool-actions';
import { AgentAttachmentError } from './agentErrors';
import {
  findSessionFileRecord,
  readSessionFileContent,
  resolveUploadMimeType,
  saveAgentOutputFile,
  type AgentOutputTurn,
  type SessionFileScope,
} from './sessionFiles';

/** The largest file that moves either way in one call (the connector runtime applies the same limit). */
export const CONNECTOR_MAX_FILE_BYTES = 20 * 1024 * 1024;
/** How many files connector actions may add to the conversation in one turn. */
export const CONNECTOR_MAX_FILES_PER_TURN = 20;

/** `../../Q3 deck.pptx` → `Q3 deck.pptx`: the last segment, without control characters, at most 180 characters. */
export function connectorFileName(value: unknown): string {
  const raw = typeof value === 'string' ? value : '';
  const last = raw.split(/[\\/]/).filter(Boolean).pop() ?? '';
  const cleaned = last.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 180);
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : 'file';
}

export interface ConnectorConversationFiles extends ToolConversationFiles {
  /** The files the connector actions stored this turn, delivered on the answer. */
  collectOutputs(): Promise<{ attachments: IAgentMessageAttachment[]; warnings: string[] }>;
}

export interface ConnectorConversationFilesDeps {
  scope: SessionFileScope;
  conversation: Pick<IAgentConversation, '_id' | 'agentKey'>;
  agentConfig: IAgentConfig | undefined;
  actorId: string;
  tokenId?: string;
}

/** A refusal the model may read (size, count, quota, no files bucket) becomes a `ConversationFileRefusal`; anything else is rethrown. */
function asRefusal(error: unknown): never {
  if (error instanceof AgentAttachmentError) throw new ConversationFileRefusal(error.message);
  throw error;
}

export function buildConnectorConversationFiles(deps: ConnectorConversationFilesDeps): ConnectorConversationFiles {
  const conversationId = String(deps.conversation._id);
  const turn: AgentOutputTurn = { saved: 0, maxFiles: CONNECTOR_MAX_FILES_PER_TURN };
  const stored: IAgentMessageAttachment[] = [];
  // Calls of one turn can arrive together: one store at a time keeps the turn's count true.
  let chain: Promise<unknown> = Promise.resolve();

  const store = async (file: Parameters<ToolConversationFiles['create']>[0]) => {
    const fileName = connectorFileName(file.name);
    const attachment = await saveAgentOutputFile({
      scope: deps.scope,
      conversation: deps.conversation,
      agentConfig: deps.agentConfig,
      fileName,
      contentType: resolveUploadMimeType(file.mimeType, fileName),
      data: file.data,
      actorId: deps.actorId,
      ...(deps.tokenId ? { tokenId: deps.tokenId } : {}),
      maxFileBytes: CONNECTOR_MAX_FILE_BYTES,
      turn,
      metadata: { source: 'connector', ...(file.origin ? { connector: { ...file.origin } } : {}) },
      extractText: true,
    }).catch(asRefusal);
    stored.push(attachment);
    return { fileId: attachment.fileId, conversationId };
  };

  return {
    create(file) {
      const next = chain.then(() => store(file));
      chain = next.catch(() => undefined);
      return next;
    },
    async read(fileId) {
      const record = await findSessionFileRecord(deps.scope, conversationId, fileId);
      if (!record) return null;
      // Refused before the download when the record already says it is too big.
      if (typeof record.size === 'number' && record.size > CONNECTOR_MAX_FILE_BYTES) {
        throw new ConversationFileRefusal(`The file "${connectorFileName(record.name)}" is larger than ${CONNECTOR_MAX_FILE_BYTES / (1024 * 1024)} MB.`);
      }
      const content = await readSessionFileContent(deps.scope, conversationId, fileId).catch(asRefusal);
      if (!content) return null;
      return { name: connectorFileName(record.name), mimeType: content.contentType, data: content.data };
    },
    collectOutputs: async () => ({ attachments: [...stored], warnings: [] }),
  };
}
