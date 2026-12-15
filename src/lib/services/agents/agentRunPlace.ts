/**
 * Where a run executes: which concrete model produced the answer, and for a model that runs on the person's own
 * device (Personal Devices) whether their device answered or the fallback did; and the person's device a Cowork call ran
 * on. Kept with the answer as data (`IAgentConversationMessage.producedBy`, `IAgentConversationStep.device`) and told live
 * while the run goes (`AgentRunPlace`: the chat says "Running on your device").
 */
import type { IAgentAnswerSource, IAgentRunDevice } from '@/lib/database/provider/types.domain';
import type { ModelCallReport } from '@/lib/services/models/gatewayTypes';

/** Where the agent's model runs now, as the live callback `onRunPlace` tells it. Only for a personal-device model. */
export interface AgentRunPlace {
  /** The person's own device answers the call; false: the fallback model took over. */
  onDevice: boolean;
  /** The device's name, when `onDevice`. */
  deviceName?: string;
}

/** What the answer keeps of the model call that produced it. */
export function answerSourceOf(call: ModelCallReport | undefined): IAgentAnswerSource | undefined {
  if (!call?.modelKey) return undefined;
  const served = call.served;
  const base = { modelKey: call.modelKey, ...(call.providerKey ? { providerKey: call.providerKey } : {}) };
  if (served?.route === 'device') {
    const device = served.deviceId ? { id: served.deviceId, name: served.deviceName ?? '' } : undefined;
    return { ...base, route: 'device', ...(device ? { device } : {}) };
  }
  if (served?.route === 'fallback') return { ...base, route: 'fallback', ...(served.forModelKey ? { forModelKey: served.forModelKey } : {}) };
  return { ...base, route: 'model' };
}

/** What the live callback is told of a model call: only a personal-device model's call has a place to tell. */
export function runPlaceOf(call: ModelCallReport): AgentRunPlace | undefined {
  const served = call.served;
  if (!served) return undefined;
  if (served.route !== 'device') return { onDevice: false };
  return { onDevice: true, ...(served.deviceName ? { deviceName: served.deviceName } : {}) };
}

/**
 * Follows the model calls of a run: remembers the last one (what produced the answer) and tells `onRunPlace` each time the
 * place changes (the first device try, a fallback after it, an ordinary model after the device answered). A run that never
 * reaches a personal-device model tells nothing. A callback that throws never breaks the run.
 */
export function createRunPlaceTracker(onRunPlace?: (place: AgentRunPlace) => void, onError?: (error: unknown) => void) {
  let last: ModelCallReport | undefined;
  let told: string | undefined;
  return {
    noteModelCall(call: ModelCallReport): void {
      last = call;
      if (!onRunPlace) return;
      // An ordinary model has no place of its own, but after the device answered (a Dynamic LLM choosing a hosted child on
      // its next call) the chat must stop saying "Running on your device".
      const place = runPlaceOf(call) ?? (told?.startsWith('true:') ? { onDevice: false } : undefined);
      if (!place) return;
      const key = `${place.onDevice}:${place.deviceName ?? ''}`;
      if (key === told) return;
      told = key;
      try {
        onRunPlace(place);
      } catch (error) {
        onError?.(error);
      }
    },
    /** The answer's source: the agent's own last model call, or undefined when none was made. */
    answerSource: (): IAgentAnswerSource | undefined => answerSourceOf(last),
  };
}

/**
 * The device a call of a tool runs on, for the run's Cowork tools (every one of them goes to the same device); undefined
 * for every other tool, and when the run has no Cowork tools.
 */
export function coworkDeviceLookup(
  cowork: { tools: ReadonlyArray<{ name?: unknown }>; device?: IAgentRunDevice } | null | undefined,
): ((toolName: string) => IAgentRunDevice | undefined) | undefined {
  if (!cowork?.device?.id || cowork.tools.length === 0) return undefined;
  const device = cowork.device;
  const names = new Set(cowork.tools.map((tool) => tool.name).filter((name): name is string => typeof name === 'string'));
  const kept = { id: device.id, name: device.name };
  return (toolName) => (names.has(toolName) ? kept : undefined);
}

/**
 * The device a call of the run's Cowork tools really ran on, for its stored step: only a call the run sent to the
 * device (`wasDispatched`, by its tool call id). A call refused before it ran (an approval denied, an approval rule or a
 * guardrail, a call nobody could approve) names none; one that failed after it was sent keeps it.
 */
export function coworkDispatchLookup(
  cowork: { tools: ReadonlyArray<{ name?: unknown }>; device?: IAgentRunDevice; wasDispatched?: (callId: string) => boolean } | null | undefined,
): ((toolName: string, callId: string | undefined) => IAgentRunDevice | undefined) | undefined {
  const deviceOf = coworkDeviceLookup(cowork);
  const sent = cowork?.wasDispatched;
  if (!deviceOf || !sent) return undefined;
  return (toolName, callId) => (callId && sent(callId) ? deviceOf(toolName) : undefined);
}
