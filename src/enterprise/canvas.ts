/**
 * Canvas seam — COMMUNITY (open-source) edition.
 *
 * Canvases (module `canvas`, src/modules/canvas) are documents (with charts), presentations, code files and HTML pages an agent writes
 * next to the chat; the person edits, versions and downloads them in a portal. An agent turns them on with
 * `config.canvas.enabled`; the platform caps them (`AGENT_CANVAS_*`). The agent runtime reaches the module only
 * through this seam: the run's canvas tools and prompt, the transcript thinning of canvas calls, the cleanup when a
 * conversation is deleted, and carrying a conversation's canvases into the room made from it.
 *
 * Contract:
 *   - Nothing is registered in the community edition: `getCanvasHost()` answers null, an agent's canvas setting is
 *     ignored (no tools, no prompt), stored calls are kept as they are and a conversation has no canvases to delete.
 *   - The module calls `registerCanvasHost(...)` once at load, from `registry.ts`. This is a separate community file
 *     (NOT replaced by the overlay), so the `registry.ts` seam shape and SEAM_CONTRACT_VERSION do not change.
 *   - Whether canvases are on for a tenant (the `canvas` service: environment switch, license `services` claim) is the
 *     host's job: `buildRunTools` answers null when they are off.
 *
 * Leaf module on purpose: type imports only, so the registry can import it at load time without a cycle. Never read
 * the registered value at module scope: resolve it at call time.
 */
import type { createTool as CreateSdkTool, ToolInterface as AgentSdkToolInterface } from '@cognipeer/agent-sdk';
import type { DatabaseProvider } from '@/lib/database/provider/contract';
import type { TraceToolDefinition } from '@/lib/services/tracingToolDefinitions';

/**
 * The agent's canvas tools. Read-only for the approval gates: they write only the person's own, versioned canvases.
 * `canvas_guide` answers how to write a kind; `canvas_slides` changes a presentation slide by slide.
 */
export const CANVAS_TOOL_NAMES = ['canvas_create', 'canvas_edit', 'canvas_rewrite', 'canvas_read', 'canvas_guide', 'canvas_slides'] as const;

export function isCanvasToolName(name: unknown): boolean {
  return typeof name === 'string' && (CANVAS_TOOL_NAMES as readonly string[]).includes(name);
}

/** What one canvas write did (the session event `agent.canvas`, a portal's live panel). No content: events are small. */
export interface CanvasChange {
  canvasId: string;
  version: number;
  /** `create`, `edit`, `rewrite`, `user_edit`, `restore`, `import`. */
  op: string;
  title: string;
  kind: string;
  language?: string;
  summary?: string;
  sizeBytes: number;
}

/** A stored tool step of an answer, as far as a canvas write is read from it. */
export interface CanvasStepLike {
  name?: unknown;
  output?: unknown;
  rawOutput?: unknown;
  error?: unknown;
}

/**
 * A canvas an answer wrote, as the client API lists it among the answer's files (`output_files`, `type: "canvas"`):
 * its file name and media type come from its kind.
 */
export interface CanvasOutput {
  canvasId: string;
  /** The last version the answer wrote (the download serves the canvas's current version). */
  version: number;
  kind: string;
  /** What it downloads as: the title, made safe for a file name, with the kind's extension. */
  name: string;
  mimeType: string;
  /** Bytes of that version. */
  sizeBytes: number;
  /** The canvas's own link, opened behind a sign-in (its portal, or the Console's neutral address). */
  viewUrl: string;
}

export interface CanvasRunToolsInput {
  db: DatabaseProvider;
  tenantDbName: string;
  tenantId: string;
  projectId: string;
  agentKey: string;
  /** The person the run is for: a canvas belongs to them. */
  userId: string;
  conversationId: string;
  /** The portal the conversation belongs to: its canvases are shown in that portal only. */
  portalId?: string;
  /** The canvas the person has open: its text goes into the turn's canvas state. */
  activeCanvasId?: string;
  runId?: string;
  createToolFn: typeof CreateSdkTool;
  zod: typeof import('zod').z;
  guard: {
    protect<A extends Record<string, unknown>, R>(
      spec: { name: string; requestedName: string },
      execute: (safeArgs: A) => Promise<R>,
    ): (args: A) => Promise<R | string>;
  };
  onChange?: (change: CanvasChange) => void;
  /**
   * Whether the session holds files or results from the person's own device at the moment of a write: a canvas written
   * then is marked, and sharing it warns.
   */
  holdsDeviceContent?: () => boolean;
}

/**
 * The canvas calls that can put the conversation's content in front of somebody who cannot read the conversation: a
 * change to a canvas somebody else can open. The device-content rule asks or refuses them
 * (src/lib/services/agents/agentDeviceContentEgress.ts).
 */
export interface CanvasRunReach {
  /** The tools whose calls may (`canvas_edit`, `canvas_rewrite`): a new canvas belongs to its conversation alone. */
  tools: readonly string[];
  /**
   * Where this call would put it (`destination`: "the canvas "…", which other people can open"; null when nobody but
   * the people of the conversation can open the canvas), and the canvas's count of changes to who can open it that the
   * answer was read at (`revision`). A lookup that fails answers as if somebody could, with no count.
   */
  judge(toolName: string, args: unknown): Promise<{ destination: string | null; revision?: number }>;
  /**
   * The argument of those tools that carries `revision` to the write, which then lands only while the canvas is still
   * at that count. The device-content rule writes it; a value the model gives is never kept.
   */
  bindingArg: string;
}

export interface CanvasRunTools {
  tools: AgentSdkToolInterface[];
  definitions: TraceToolDefinition[];
  /** Appended to the system prompt: the rules and this turn's canvas state. */
  prompt: string;
  /** The writes of this turn, in order. */
  changes(): CanvasChange[];
  /** The calls that can carry the conversation's content beyond it (see {@link CanvasRunReach}). */
  reach?: CanvasRunReach;
}

/** Whose canvases go from one conversation into another, and between which two. */
export interface CanvasCarryInput {
  tenantId: string;
  /** The person who carries them on: only canvases they may open come along. */
  userId: string;
  /** The portal both conversations belong to. */
  portalId?: string;
  fromConversationId: string;
  toConversationId: string;
}

export interface CanvasHost {
  /** The run's canvas tools and prompt; null when canvases are off for the tenant or the platform. */
  buildRunTools(input: CanvasRunToolsInput): Promise<CanvasRunTools | null>;
  /** A canvas call's arguments as they are stored (the text lives in the canvas); other tools' arguments unchanged. */
  thinToolArgs(toolName: unknown, args: unknown): unknown;
  /**
   * The stored model messages (in order) with their canvas calls' arguments and long `canvas_read` answers thinned
   * (the same array when there is nothing to thin).
   */
  thinMessages<M>(messages: M[]): M[];
  /** A tool history entry (`{ toolName, args, output, … }`) with a canvas call's arguments and read answer thinned. */
  thinHistoryEntry<E>(entry: E): E;
  /**
   * The conversation is being deleted: the canvases made in it go with it, except one shared with somebody or reached
   * from another conversation (only this conversation's link to it goes). Returns how many were deleted.
   */
  deleteConversationCanvases(db: DatabaseProvider, conversationId: string): Promise<number>;
  /**
   * A conversation goes on in another one (a room made from it with its messages): the canvases of `from` that the person
   * may open are linked to `to` too (a canvas they own then opens to the new room's people). Returns how many were linked.
   */
  attachConversationCanvases?(db: DatabaseProvider, input: CanvasCarryInput): Promise<number>;
  /** The canvases an answer's stored steps wrote: one per canvas (its last version), in the order first written. */
  outputsOfSteps(steps: ReadonlyArray<CanvasStepLike>): CanvasOutput[];
}

let host: CanvasHost | null = null;

export function registerCanvasHost(next: CanvasHost): void {
  host = next;
}

export function getCanvasHost(): CanvasHost | null {
  return host;
}

/** `CanvasHost.thinToolArgs`, or the arguments unchanged without the module. */
export function thinCanvasToolArgs(toolName: unknown, args: unknown): unknown {
  return host && isCanvasToolName(toolName) ? host.thinToolArgs(toolName, args) : args;
}

/** `CanvasHost.thinMessages`, or the messages unchanged without the module. */
export function thinCanvasMessages<M>(messages: M[]): M[] {
  return host ? host.thinMessages(messages) : messages;
}

/** `CanvasHost.outputsOfSteps`, or none without the module. */
export function canvasOutputsOfSteps(steps: ReadonlyArray<CanvasStepLike> | undefined): CanvasOutput[] {
  return host && steps?.length ? host.outputsOfSteps(steps) : [];
}

/** `CanvasHost.attachConversationCanvases`, or none without the module. */
export async function carryConversationCanvases(db: DatabaseProvider, input: CanvasCarryInput): Promise<number> {
  return host?.attachConversationCanvases ? host.attachConversationCanvases(db, input) : 0;
}

/** `CanvasHost.thinHistoryEntry`, or the entry unchanged without the module. */
export function thinCanvasHistoryEntry<E>(entry: E): E {
  return host ? host.thinHistoryEntry(entry) : entry;
}
