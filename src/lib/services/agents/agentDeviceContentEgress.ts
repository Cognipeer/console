/**
 * Content from a person's own device (Cowork) and the agent's tools that send data out of the session.
 *
 * Once something from the person's device has entered the session, the session carries `DEVICE_CONTENT_TAG` among
 * its restricted marks. The turn's exposure is seeded with those marks, and the Cowork tools note the tag during the
 * turn (rag/access/exposure.ts). From then on, the tools that can carry data elsewhere follow the agent's isolation
 * in the portal (the Cowork row's "Isolated", on by default):
 *  - isolated: they are no longer offered to the model, and a call made anyway is refused;
 *  - not isolated: every call asks the person first and says where the data may go. Where nobody can be asked, the
 *    call is refused.
 *
 * "Can carry data elsewhere" means:
 *  - the bound tools (MCP servers, actions, web search, crawler, browser, channels, flows);
 *  - sub-agents, delegated and in the background;
 *  - reminders;
 *  - the caller's own tools (client tools);
 *  - a sandbox that can reach the network or serves a preview;
 *  - in some calls only (`conditional`): a change to a canvas somebody else can open (its owner when that is not the
 *    person, a person it is shared with, another room it is open in). Such a tool stays on the menu, and each call is
 *    looked at: one that reaches somebody else is refused or asked like the tools above, the others run. The answer
 *    is tied to the write: the call carries the count of changes to who can open the canvas that the answer was read
 *    at (`bindingArg`), and the write lands only while the canvas is still at it. An approved call runs only at the
 *    count the person approved it at: when the count moved while they were asked (a share, a link to a room), the call
 *    is refused and the model calls again, to be looked at (and asked) afresh.
 * Memory needs nothing here: work that holds restricted content keeps what it learns in the session
 * (agentMemoryAdapter.ts `memoryWriteWithheld`). A canvas written once the session holds device content is marked, so
 * sharing it later warns (the canvas module). The person's own marked canvas that reaches the model in another
 * conversation of theirs marks that conversation as well (canvas module, deviceContent.ts).
 *
 * One SDK plugin does it, so the SDK's own delegation tools are covered too: `preModelCall` narrows the menu and
 * `preToolUse` refuses or asks. It is built only for a run that can hold device content: one that offers Cowork
 * tools, whose session already holds some, or that can read a canvas (`deviceContentMayEnter`; until the session
 * holds device content, such a run's model is told nothing). It does not pass to delegated sub-agents: with isolation
 * they are never reached, and without it the person approved the hand-over, told that the sub-agent can pass the
 * content on. A background sub-agent runs on a session of its own, which carries the same mark
 * (agentBackgroundSubagents.ts).
 *
 * Isolation is read once, when the run is built (`coworkIsolation`): a change made in the portal during the turn
 * applies from the next turn.
 */

import type { AgentPlugin as AgentSdkPlugin } from '@cognipeer/agent-sdk';
import type { IAgentSandboxConfig } from '@/lib/database/provider/types.domain';
import { hasDeviceContent, type KnowledgeExposure } from '@/lib/services/rag/access/exposure';

/** Where a tool that sends data out may send it, as the approval prompt and the refusal name it. */
export type DeviceEgressDestination = string;

/** Whether the agent's sandbox can pass data on: it reaches the network, or it serves a preview link. */
export function sandboxReachesOut(config: Pick<IAgentSandboxConfig, 'blockNetwork' | 'preview'> | null | undefined): boolean {
  return !(config?.blockNetwork === true && config.preview?.enabled !== true);
}

type Named = { name?: unknown };

const nameOf = (tool: Named): string => (typeof tool.name === 'string' ? tool.name : '');

/** The run's tools that can carry data out of the session, by name, with where each may send it. */
export function deviceEgressDestinations(input: {
  /** The tools bound to the agent (MCP servers, actions, web search, crawler, browser, channels, flows). */
  bound: ReadonlyArray<Named>;
  /** The tools the caller runs (client tools). */
  client: ReadonlyArray<Named>;
  /** The sandbox's tools, and whether it can pass data on (`sandboxReachesOut`). */
  sandbox: { tools: ReadonlyArray<Named>; reachesOut: boolean };
  /** The name of the tool that sets a reminder, when offered. */
  reminderSet?: string | null;
  /** The SDK's delegation tools, when the agent has sub-agents. */
  delegation: readonly string[];
}): Map<string, DeviceEgressDestination> {
  const egress = new Map<string, DeviceEgressDestination>();
  const add = (name: string, destination: DeviceEgressDestination) => {
    if (name && !egress.has(name)) egress.set(name, destination);
  };
  for (const tool of input.bound) add(nameOf(tool), `the tool "${nameOf(tool)}"`);
  for (const tool of input.client) add(nameOf(tool), `the app that runs "${nameOf(tool)}"`);
  if (input.sandbox.reachesOut) {
    for (const tool of input.sandbox.tools) add(nameOf(tool), 'the sandbox, which can reach the network');
  }
  if (input.reminderSet) add(input.reminderSet, 'a reminder that runs later');
  // A delegated sub-agent works inside this run, or (background sub-agents) as a child run marked like this session,
  // with its own tools and without this gate.
  for (const name of input.delegation) add(name, 'a sub-agent, which can pass them on with its own tools');
  return egress;
}

/** Where one call of a conditional tool would send the session's content, and when that was read. */
export interface DeviceEgressJudgment {
  /** Where it would send it, or null when it keeps it with the people of the conversation. */
  destination: DeviceEgressDestination | null;
  /**
   * The count the answer was read at (e.g. a canvas's changes to who can open it): the call carries it to its write,
   * which lands only while it holds. Absent when there was nothing to count (or the lookup failed).
   */
  revision?: number;
}

/** Tools that carry data out of the session in some calls only, and where a given call would. */
export interface DeviceEgressConditional {
  /** Their names. */
  tools: readonly string[];
  /** Looks at one call (a lookup that fails names a destination, with no `revision`). */
  judge(toolName: string, args: unknown): Promise<DeviceEgressJudgment>;
  /**
   * The argument of those tools that carries `revision` to the write. The gate writes it on every call it looks at,
   * and drops a value the model gave: the tool trusts it only while the session holds device content.
   */
  bindingArg: string;
  /** What such a call is, for the model's note (e.g. "changing a canvas other people can open"). */
  description: string;
}

export interface DeviceEgressInput {
  /** The turn's exposure (seeded with the session's marks, noted by the Cowork tools). */
  exposure?: KnowledgeExposure | null;
  /** The session's marks when the turn started (`kbRestricted`): what counts when there is no exposure. */
  sessionMarks?: unknown;
  /** The tools that can carry data out of the session, by name, with where they may send it. */
  egress: ReadonlyMap<string, DeviceEgressDestination>;
  /** The tools that do in some calls only (a change to a canvas somebody else can open). */
  conditional?: DeviceEgressConditional | null;
  /** The agent runs isolated in this portal (see `coworkIsolation`). */
  isolated: boolean;
  /** A person can be asked in this run: their own turn in a session that can pause (as for the Cowork tools). */
  canAsk: boolean;
  /** Cowork tools are offered in this run (device content may enter it). */
  coworkOffered: boolean;
  /**
   * Device content may enter this run another way: it can read a canvas, and a canvas may carry such content (the
   * canvas module marks the session before the model reads it).
   */
  deviceContentMayEnter?: boolean;
}

export interface DeviceEgressGate {
  /** The plugin to hand the SDK. */
  plugin: AgentSdkPlugin;
  /** Whether the session holds content from the person's device by now. */
  holdsDeviceContent(): boolean;
  /** What the model is told about the rule (appended to the system prompt), or null when nothing applies. */
  promptNote: string | null;
}

/**
 * Whether the agent runs isolated: what the Cowork tools of the run say, and isolated when they say nothing (no tools
 * were built, or the module did not answer). Isolation is the safe side of a doubt.
 */
export function coworkIsolation(cowork: { tools: readonly unknown[]; isolated?: boolean } | null | undefined): boolean {
  return !(cowork && cowork.tools.length > 0 && cowork.isolated === false);
}

/** What a refused call tells the model (isolated: the tools stay off for the rest of the conversation). */
export function isolatedRefusal(destination: DeviceEgressDestination): string {
  return `Not run: this conversation holds files or results from the user's own device, so tools that send data out `
    + `of it (${destination}) are off for the rest of the conversation. Tell the user briefly if they need it.`;
}

/** What a call that would ask tells the model when nobody can be asked. */
export const DEVICE_EGRESS_NO_APPROVER = 'Not run: this conversation holds files or results from the user\'s own device, '
  + 'so sending data out of it needs the user\'s approval, and nobody can approve in this run.';

/** The approval prompt of a call that may carry device content out (isolation off). */
export function deviceEgressApprovalPrompt(destination: DeviceEgressDestination): string {
  return `This conversation holds files or results from your device. This call can send them to ${destination}. Allow it?`;
}

/** What an approved call tells the model when who could get the data changed while the person was asked. */
export const DEVICE_EGRESS_CHANGED_SINCE_APPROVAL = 'Not run: who can open it changed after the user approved this call, '
  + 'so the approval no longer covers it. Nothing was written. Call the tool again if it is still needed: the user is '
  + 'asked again.';

/** What a call tells the model when where it would send data could not be looked at (a lookup failed). */
export const DEVICE_EGRESS_UNCHECKED = 'Not run: this conversation holds files or results from the user\'s own device, '
  + 'and who can open what this call writes could not be checked. Nothing was written; try again later.';

/** Arguments compared as the SDK compares them (key order does not count). */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) => {
    if (!inner || typeof inner !== 'object' || Array.isArray(inner)) return inner;
    return Object.fromEntries(Object.entries(inner as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  });
}

/** The arguments the person approved for this call, when it was asked and approved (the run resumes with it). */
function approvedArgsOf(state: unknown, toolCallId: string): unknown {
  const entries = (state as { pendingApprovals?: unknown } | null | undefined)?.pendingApprovals;
  if (!Array.isArray(entries)) return undefined;
  const entry = entries.find((candidate: unknown) => {
    const approval = candidate as { toolCallId?: unknown; status?: unknown } | null;
    return approval?.toolCallId === toolCallId && approval.status === 'approved';
  }) as { args?: unknown; approvedArgs?: unknown } | undefined;
  return entry ? (entry.approvedArgs ?? entry.args) : undefined;
}

function egressNote(isolated: boolean, holds: boolean): string {
  if (holds) {
    return isolated
      ? 'This conversation holds files or results from the user\'s own device. To keep them here, tools that send data '
        + 'out of the conversation (web search, MCP servers, actions, sub-agents, reminders, a networked sandbox) are off '
        + 'for the rest of it. If the user asks for one of them, say so briefly.'
      : 'This conversation holds files or results from the user\'s own device. Every call of a tool that sends data out '
        + 'of the conversation asks the user first.';
  }
  return isolated
    ? 'Once you read anything from the user\'s device, tools that send data out of this conversation (web search, MCP '
      + 'servers, actions, sub-agents, reminders, a networked sandbox) are turned off for the rest of it. If the task '
      + 'needs them, use them before reading from the device.'
    : 'Once you read anything from the user\'s device, every call of a tool that sends data out of this conversation '
      + 'asks the user first.';
}

const capitalized = (text: string): string => (text ? text[0].toUpperCase() + text.slice(1) : text);

/** The rule for the calls that send data out only sometimes; `afterEgress`: it follows the note on the other tools. */
function conditionalNote(what: string, isolated: boolean, holds: boolean, afterEgress: boolean): string {
  if (afterEgress) {
    if (!isolated) return `${capitalized(what)} asks the user first too.`;
    return holds ? `${capitalized(what)} is off too.` : `${capitalized(what)} is turned off then too.`;
  }
  if (holds) {
    return isolated
      ? `This conversation holds files or results from the user's own device. To keep them here, ${what} is off for the rest of it.`
      : `This conversation holds files or results from the user's own device. ${capitalized(what)} asks the user first.`;
  }
  return isolated
    ? `Once you read anything from the user's device, ${what} is turned off for the rest of this conversation.`
    : `Once you read anything from the user's device, ${what} asks the user first.`;
}

function noteFor(input: Pick<DeviceEgressInput, 'isolated' | 'egress' | 'conditional'>, holds: boolean): string {
  const notes: string[] = [];
  if (input.egress.size > 0) notes.push(egressNote(input.isolated, holds));
  if (input.conditional && input.conditional.tools.length > 0) {
    notes.push(conditionalNote(input.conditional.description, input.isolated, holds, input.egress.size > 0));
  }
  return notes.join(' ');
}

/**
 * The gate for one run, or null when the run can hold no device content (no Cowork tools, no canvas to read, and none
 * in the session) or has no tool that sends data out.
 */
export function buildDeviceEgressGate(input: DeviceEgressInput): DeviceEgressGate | null {
  const heldAtStart = hasDeviceContent(input.sessionMarks) || hasDeviceContent(input.exposure?.list());
  if (!input.coworkOffered && !heldAtStart && input.deviceContentMayEnter !== true) return null;
  const conditional = input.conditional && input.conditional.tools.length > 0 ? input.conditional : null;
  if (input.egress.size === 0 && !conditional) return null;
  const holds = (): boolean => heldAtStart || hasDeviceContent(input.exposure?.list());
  const asks = !input.isolated && input.canAsk;
  /** What happens to a call that would send the session's device content to `destination`. */
  const decide = (destination: DeviceEgressDestination) => {
    if (input.isolated) return { decision: 'deny' as const, reason: isolatedRefusal(destination) };
    if (!asks) return { decision: 'deny' as const, reason: DEVICE_EGRESS_NO_APPROVER };
    return { decision: 'ask' as const, approvalPrompt: deviceEgressApprovalPrompt(destination) };
  };

  // The binding argument of the conditional tools: written by this gate only.
  const binding = conditional?.bindingArg ?? '';
  const bindingOf = (args: unknown): number | undefined => {
    const value = args && typeof args === 'object' ? (args as Record<string, unknown>)[binding] : undefined;
    return typeof value === 'number' && Number.isInteger(value) ? value : undefined;
  };
  /** The arguments with `revision` as their binding (none when undefined; what the model put there is dropped). */
  const bound = (args: unknown, revision: number | undefined): unknown => {
    if (!binding || !args || typeof args !== 'object' || Array.isArray(args)) return args;
    const { [binding]: _given, ...rest } = args as Record<string, unknown>;
    return revision === undefined ? rest : { ...rest, [binding]: revision };
  };
  const carriesBinding = (args: unknown): boolean =>
    Boolean(binding && args && typeof args === 'object' && Object.prototype.hasOwnProperty.call(args, binding));

  /** One call of a conditional tool, while the session holds device content. */
  const judgeCall = async (
    tools: DeviceEgressConditional,
    call: { toolName: string; toolCallId: string; args: unknown },
    state: unknown,
  ) => {
    const judged = await tools.judge(call.toolName, call.args);
    const args = bound(call.args, judged.revision);
    // This run's isolation counts, also for a call the person approved before it was switched on.
    if (input.isolated && judged.destination !== null) return { ...decide(judged.destination), args };
    const approved = approvedArgsOf(state, call.toolCallId);
    // The arguments the person approved, coming back to run (the SDK runs them past this gate before it does): they
    // run only at the count they were judged at when the person was asked.
    if (approved !== undefined && stableJson(call.args) === stableJson(approved)) {
      const at = bindingOf(approved);
      return at !== undefined && at === judged.revision
        ? undefined
        : { decision: 'deny' as const, reason: DEVICE_EGRESS_CHANGED_SINCE_APPROVAL };
    }
    if (judged.destination === null) return { args };
    // (a call whose reach could not be read cannot be tied to its write: it is not offered for approval either)
    if (judged.revision === undefined) return { decision: 'deny' as const, reason: DEVICE_EGRESS_UNCHECKED };
    return { ...decide(judged.destination), args };
  };

  const plugin: AgentSdkPlugin = {
    name: 'cognipeer-device-content-egress',
    // A gate that fails refuses: a call this plugin could not judge does not run.
    failureMode: 'closed',
    inheritToSubagents: false,
    // Only a plugin that may ask runs the tool batch in sequence (the SDK's scheduling rule).
    mayRequireApproval: asks,
    hooks: {
      // (a tool that sends data out in some calls only stays on the menu: each call is looked at below)
      preModelCall: (call) => {
        if (!input.isolated || !holds()) return undefined;
        const tools = call.tools.filter((tool) => !input.egress.has(String(tool.name)));
        return tools.length === call.tools.length ? undefined : { tools };
      },
      preToolUse: (call, ctx) => {
        const looked = conditional && conditional.tools.includes(call.toolName) ? conditional : null;
        if (!holds()) {
          // (the binding is this gate's to write: a value the model gave is dropped)
          return looked && carriesBinding(call.args) ? { args: bound(call.args, undefined) } : undefined;
        }
        const always = input.egress.get(call.toolName);
        if (always !== undefined) return decide(always);
        if (!looked) return undefined;
        // Only this call can tell (a lookup that fails names a destination: it is refused, never let through).
        return judgeCall(looked, call, ctx?.state);
      },
    },
  };

  // A run that can get device content only from a canvas is told nothing until it holds some (its refusals say why).
  const promptNote = input.coworkOffered || heldAtStart ? noteFor({ ...input, conditional }, heldAtStart) : null;
  return { plugin, holdsDeviceContent: holds, promptNote };
}
