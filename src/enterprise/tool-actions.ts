/**
 * Managed tool actions seam — COMMUNITY (open-source) edition.
 *
 * An action whose `executionType` is `'connector_action'` is not an HTTP call
 * Console makes itself: it is one of the actions a connector package offers,
 * and the enterprise Connectors module runs it (with the connector's own
 * credential, which never reaches the Tools service). That module registers
 * its executor here.
 *
 * Nothing is registered in the community edition, so a call on such an action
 * fails closed (see `executeToolAction` in services/tools/toolService.ts).
 * The community build never creates one: only the Connectors module does.
 *
 * Leaf module on purpose: only types are imported, so the overlay registry can
 * import it at load time without creating a cycle, and it is a separate
 * community file (NOT replaced by the overlay), so the `registry.ts` seam shape
 * and SEAM_CONTRACT_VERSION do not change because of it.
 * Never read a registered value at module scope: resolve it at call time.
 */
import type { ITool, IToolAction } from '@/lib/database';
import type { ConsoleIdentityCaller } from '@/lib/iam/consoleIdentity';

/**
 * The files of the agent conversation a tool call runs in (a connector action's `ctx.files`). `create` stores the bytes as a
 * file of that conversation; `read` returns one of its files, or null when the conversation has no such file. A refusal
 * the model may see (a size, count or storage limit) is thrown as a `ConversationFileRefusal`.
 */
export interface ToolConversationFiles {
  /** `origin` names the connector and the action that made the file; it is kept on the file record. */
  create(file: { name: string; mimeType: string; data: Buffer; origin?: { connectorId: string; package: string; action: string } }): Promise<{ fileId: string; conversationId: string }>;
  read(fileId: string): Promise<{ name: string; mimeType: string; data: Buffer } | null>;
}

/** A conversation file refused for a reason the model may read and act on; its message holds no secret. */
export class ConversationFileRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConversationFileRefusal';
  }
}

export interface ManagedToolActionCall {
  tool: ITool;
  action: IToolAction;
  args: Record<string, unknown>;
  signal?: AbortSignal;
  /** The VERIFIED identity of the run: an owner whose account is each person's own acts as that person. */
  caller?: ConsoleIdentityCaller;
  /** The call runs in an agent conversation: the action may store files into it and read the files its input names. */
  conversationFiles?: ToolConversationFiles;
}

/**
 * Runs one action of a connector-managed tool. It throws when the call cannot
 * be made at all (the connector is off, not connected, the action is no longer
 * offered); the message is shown to the caller and the model, so it says what
 * to do and holds no secret. An error the vendor or package reports comes back
 * as `{ isError: true, result }` instead.
 */
export type ManagedToolActionExecutor = (
  call: ManagedToolActionCall,
) => Promise<{ result: unknown; isError?: boolean }>;

/**
 * Whether the actions of a connector-managed tool may store files in the conversation they run in (its package asks
 * for permission to write conversation files). An agent run offers `read` from its first call when one of its tools
 * may, so the model can read what the action fetched in the same turn.
 */
export type ToolConversationFileWriterCheck = (tool: ITool) => boolean;

let executor: ManagedToolActionExecutor | null = null;
let fileWriterCheck: ToolConversationFileWriterCheck | null = null;

export function registerToolActionExecutor(fn: ManagedToolActionExecutor): void {
  executor = fn;
}

export function getToolActionExecutor(): ManagedToolActionExecutor | null {
  return executor;
}

export function registerToolConversationFileWriterCheck(fn: ToolConversationFileWriterCheck): void {
  fileWriterCheck = fn;
}

/** False when nothing is registered (the community edition) or the check fails. */
export function toolStoresConversationFiles(tool: ITool): boolean {
  if (!fileWriterCheck) return false;
  try {
    return fileWriterCheck(tool) === true;
  } catch {
    return false;
  }
}

/** Tests only: forget what was registered (the enterprise registry registers both when it loads). */
export function __resetToolActionExecutorForTests(): void {
  executor = null;
  fileWriterCheck = null;
}
