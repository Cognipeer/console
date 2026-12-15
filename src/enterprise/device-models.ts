/**
 * Personal-device models seam — COMMUNITY (open-source) edition.
 *
 * A model published by Personal Devices for people's own devices (provider driver `device`) is answered by the device
 * of the person who made the call, with an optional fallback model. The enterprise `device-models` module registers
 * the router; the gateway (chat) and the inference service (embeddings, speech, OCR) hand such a model to it.
 *
 * Nothing is registered in the community edition: `getDeviceModelRouter()` returns null and the call goes on as
 * before (a `device` model cannot be created there).
 *
 * Leaf module on purpose: only types are imported, so the overlay registry can import it at load time without
 * creating a cycle, and it is a separate community file (NOT replaced by the overlay), so the `registry.ts` seam
 * shape and SEAM_CONTRACT_VERSION do not change because of it. Never read the registered value at module scope:
 * resolve it at call time.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { IModel } from '@/lib/database';
import type { ModelCallInput, ModelCallOutcome } from '@/lib/services/models/gatewayTypes';

/** The provider driver of every model the Personal Devices module publishes. */
export const DEVICE_MODEL_DRIVER = 'device';

/** One try that did not answer, kept on the row of the call that finally did (or failed). */
export interface ServedAttempt {
  deviceId?: string;
  deviceName?: string;
  /** stalled: no frame / no content / a gap past the limit; failed: the device answered an error; unavailable: not tried (offline, paused…). */
  outcome: 'stalled' | 'failed' | 'unavailable' | 'refused';
  /** Where a stall happened: accept | first-content | idle | total. */
  phase?: string;
  /** The device's error code or not-forwarded reason (e.g. engine_failed, device-busy). */
  code?: string;
  ms?: number;
}

/**
 * Who answered a call of a personal-device model. Written on the usage row (`served`); a fallback row also carries
 * `servedFor` = the device model's key, so the device model's Logs tab lists it.
 */
export interface ServedInfo {
  route: 'device' | 'fallback';
  deviceId?: string;
  deviceName?: string;
  /** The person whose device answered. */
  ownerUserId?: string;
  /** 1 = first try, 2 = the retry. */
  attempt?: number;
  /** Fallback rows: the device model the call was made to. */
  forModelKey?: string;
  /** Fallback rows: why the device did not answer (no-user, offline, not-installed, paused, capability, stalled, failed, unlicensed…). */
  reason?: string;
  attempts?: ServedAttempt[];
}

export type DeviceInferenceModality = 'embedding' | 'stt' | 'tts' | 'ocr';

/** Whose call to which model `DeviceModelRouter.answersOnDevice` is asked about. */
export interface OnDeviceQuestion {
  tenantDbName: string;
  tenantId?: string;
  model: Pick<IModel, 'providerDriver' | 'settings'>;
  userId: string;
}

export interface DeviceModelRouter {
  /** True for a model whose provider driver is `device`. */
  handlesModel(model: Pick<IModel, 'providerDriver' | 'settings'>): boolean;
  /**
   * Whether this person's call to the model goes to their own device, whether or not one is online now: a device model
   * whose licence, profile, workspace switch and assignment to the person allow it. False for any other model. The
   * portal marks such agents and models "On your device".
   */
  answersOnDevice(question: OnDeviceQuestion): Promise<boolean>;
  /**
   * A chat call to a device model. `execute` is the gateway's own entry (`executeModelCall`): the router calls it for
   * the device try (with `context.served.route = 'device'`, inside the device target) and for the fallback (another
   * model key, `context.served.route = 'fallback'`, routingDepth + 1).
   */
  completeChat(args: {
    input: ModelCallInput;
    model: IModel;
    depth: number;
    execute: (input: ModelCallInput) => Promise<ModelCallOutcome>;
  }): Promise<ModelCallOutcome>;
  /**
   * An embedding / speech / OCR call to a device model. `run` performs the call with the model it is given: the
   * device model (inside the device target and `runWithServed({route:'device'})`) or the fallback model (inside
   * `runWithServed({route:'fallback'})`).
   */
  route<T>(args: {
    tenantDbName: string;
    model: IModel;
    modality: DeviceInferenceModality;
    signal?: AbortSignal;
    run: (model: IModel) => Promise<T>;
  }): Promise<T>;
}

/**
 * Resilience options for a call to a `device` model (spread after the defaults): the failure of one person's device
 * never trips the breaker every caller of the model shares, and the relay times each phase itself (accept, first
 * content, idle), so the gateway's per-attempt cap would only cut off a long on-device answer.
 */
export function deviceCallResilience(model: Pick<IModel, 'providerDriver'>): { countFailure?: () => boolean; timeoutMs?: number } {
  return model.providerDriver === DEVICE_MODEL_DRIVER ? { countFailure: () => false, timeoutMs: 0 } : {};
}

let router: DeviceModelRouter | null = null;

export function registerDeviceModelRouter(next: DeviceModelRouter | null): void {
  router = next;
}

export function getDeviceModelRouter(): DeviceModelRouter | null {
  return router;
}

const served = new AsyncLocalStorage<ServedInfo>();

/** Runs `fn` with `info` as the served context of the usage rows it writes (non-chat calls; chat uses `context.served`). */
export function runWithServed<T>(info: ServedInfo, fn: () => T): T {
  return served.run(info, fn);
}

export function currentServed(): ServedInfo | undefined {
  return served.getStore();
}

export function __resetDeviceModelRouterForTests(): void {
  router = null;
}
