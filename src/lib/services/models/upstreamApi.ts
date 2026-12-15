/**
 * The "Upstream API" of a Model Hub model: which OpenAI endpoint the console calls
 * for it. Pure on purpose (no server imports): the Model Hub form and the model page
 * import it too, so what the operator sees is what the gateway does.
 *
 *  - `chat`: Chat Completions.
 *  - `responses`: the Responses API.
 *
 * A model's saved choice always wins. A model without one takes the default of where it is served
 * (`defaultUpstreamApi`): Responses on OpenAI itself and on an Azure deployment of a model family that
 * Azure serves over Responses (on an api-version that has the route), Chat Completions everywhere else,
 * because an OpenAI-compatible server may not serve `/v1/responses`. The model id only narrows the default
 * (the few OpenAI models that only Chat Completions serves; the Azure deployments of other models); it changes
 * only the request the console sends upstream: the gateway endpoints keep speaking the wire format their client
 * asked for, whichever API serves the model.
 */

import { resolveRuleForDriver } from './modelRules';

export const UPSTREAM_APIS = ['chat', 'responses'] as const;
export type UpstreamApi = (typeof UPSTREAM_APIS)[number];
/** The API of a model served where no default of its own applies (and the fallback when the target is unknown). */
export const DEFAULT_UPSTREAM_API: UpstreamApi = 'chat';

/** The first dated Azure api-version that serves the Responses API (`2025-03-01-preview`). */
export const AZURE_RESPONSES_FIRST_DATE = '2025-03-01';

/**
 * Whether a dated api-version (`2024-10-21`, `2024-12-01-preview`) is older than the Responses API. An undated value
 * (`preview`, `latest`, `v1`) is left to the operator: nothing says which side of it it falls on, and the v1 GA path
 * serves the route.
 */
export function predatesAzureResponses(apiVersion: string): boolean {
  const date = /^\d{4}-\d{2}-\d{2}/.exec(apiVersion)?.[0];
  return date !== undefined && date < AZURE_RESPONSES_FIRST_DATE;
}

/** Where a model is served: what the per-driver default needs. All optional; unknown means Chat Completions. */
export interface UpstreamApiTarget {
  driver?: string | null;
  /** The provider's base URL, when it has one (the OpenAI driver has none of its own: it talks to OpenAI). */
  baseUrl?: string | null;
  /** The provider's Azure api-version (the model's own `azureApiVersion` is read from its settings). */
  apiVersion?: string | null;
  /** The model's id: on Azure the deployment it calls, whose model family decides whether Responses is there. */
  modelId?: string | null;
}

/** The target of a provider record: its driver, the two settings the default depends on, and the model's id. */
export function upstreamTargetOf(
  driver: string | undefined | null,
  providerSettings: unknown,
  modelId?: string | null,
): UpstreamApiTarget {
  const settings = providerSettings && typeof providerSettings === 'object' ? (providerSettings as Record<string, unknown>) : {};
  return {
    driver,
    baseUrl: typeof settings.baseUrl === 'string' ? settings.baseUrl : undefined,
    apiVersion: typeof settings.apiVersion === 'string' ? settings.apiVersion : undefined,
    ...(modelId ? { modelId } : {}),
  };
}

/** OpenAI models that only Chat Completions serves: audio in and out, the search-preview models, the realtime ones. */
const CHAT_ONLY_MODEL = /audio|search-preview|realtime/i;

/**
 * The OpenAI model families an Azure deployment serves over the Responses API: GPT-4o, GPT-4.1, GPT-5 and later, the
 * o-series and codex. A deployment of anything else (GPT-3.5, GPT-4 0613, a Llama or Mistral deployment, a name that
 * says nothing) has no Responses route to count on, so its default stays Chat Completions; the operator can still pick
 * Responses.
 */
const AZURE_RESPONSES_MODEL = /^(gpt-4o|gpt-4\.1|gpt-[5-9]|o[1-9]|codex)/i;

function isOpenAiHost(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname.toLowerCase() === 'api.openai.com';
  } catch {
    return false;
  }
}

/** Drivers that speak the OpenAI schema, i.e. the only ones that can serve the Responses API. */
export const UPSTREAM_API_DRIVERS: ReadonlySet<string> = new Set(['openai', 'azure', 'openai-compatible', 'together']);

export function supportsUpstreamApiChoice(driver: string | undefined | null): boolean {
  return !!driver && UPSTREAM_API_DRIVERS.has(driver);
}

/** `chat` / `responses` (case-insensitive), or undefined for anything else. */
export function parseUpstreamApi(value: unknown): UpstreamApi | undefined {
  if (typeof value !== 'string') return undefined;
  const lowered = value.trim().toLowerCase();
  return (UPSTREAM_APIS as readonly string[]).includes(lowered) ? (lowered as UpstreamApi) : undefined;
}

/** The API a model's settings select explicitly, or undefined when it has no choice saved. */
export function explicitUpstreamApi(settings: unknown): UpstreamApi | undefined {
  if (!settings || typeof settings !== 'object') return undefined;
  return parseUpstreamApi((settings as Record<string, unknown>).upstreamApi);
}

/**
 * The `upstreamApi` an edit sends: the choice in the form, or `null` for Default. The update APIs merge settings key by
 * key and only `null` removes a key (`mergeSettings`), so leaving it out would keep a choice saved earlier.
 */
export function upstreamApiForUpdate(settings: unknown): UpstreamApi | null {
  return explicitUpstreamApi(settings) ?? null;
}

/**
 * What a model with no saved choice calls, by where it is served:
 *  - `openai`: Responses, unless the model is one that only Chat Completions serves (audio, search-preview) or a
 *    base URL points somewhere else than api.openai.com (a self-hosted OpenAI-compatible server may not serve
 *    `/v1/responses`);
 *  - `azure`: Responses when the api-version has the route (a dated version before 2025-03-01 has none) and the
 *    deployment is of a family Azure serves over Responses (`AZURE_RESPONSES_MODEL`);
 *  - every other driver (openai-compatible, together, ...): Chat Completions.
 * An unknown target is Chat Completions.
 */
export function defaultUpstreamApi(target?: UpstreamApiTarget, settings?: unknown): UpstreamApi {
  return knownDefaultUpstreamApi(target, settings) ?? DEFAULT_UPSTREAM_API;
}

/** The default, or undefined when the target lacks what it depends on (an Azure model without its api-version or id). */
function knownDefaultUpstreamApi(target: UpstreamApiTarget | undefined, settings: unknown): UpstreamApi | undefined {
  const modelId = target?.modelId?.trim();
  if (target?.driver === 'openai') {
    const baseUrl = target.baseUrl?.trim();
    if (baseUrl && !isOpenAiHost(baseUrl)) return 'chat';
    return modelId && CHAT_ONLY_MODEL.test(modelId) ? 'chat' : 'responses';
  }
  if (target?.driver === 'azure') {
    const own = settings && typeof settings === 'object' ? (settings as Record<string, unknown>).azureApiVersion : undefined;
    const version = (typeof own === 'string' && own.trim()) || target.apiVersion?.trim();
    if (version && predatesAzureResponses(version)) return 'chat';
    if (modelId && (!AZURE_RESPONSES_MODEL.test(modelId) || CHAT_ONLY_MODEL.test(modelId))) return 'chat';
    return version && modelId ? 'responses' : undefined;
  }
  return DEFAULT_UPSTREAM_API;
}

/** The API a model is called with: its saved choice, else the default of where it is served. */
export function resolveUpstreamApi(settings: unknown, target?: UpstreamApiTarget): UpstreamApi {
  return explicitUpstreamApi(settings) ?? defaultUpstreamApi(target, settings);
}

/**
 * The same, or undefined when the target lacks what the default depends on: for a hint that would rather say nothing
 * than guess (a model list that does not carry the provider's Azure api-version, say).
 */
export function knownUpstreamApi(settings: unknown, target?: UpstreamApiTarget): UpstreamApi | undefined {
  return explicitUpstreamApi(settings) ?? knownDefaultUpstreamApi(target, settings);
}

/** An error message when the settings' `upstreamApi` cannot be saved for this driver, else undefined. */
export function validateUpstreamApi(settings: unknown, driver: string | undefined | null): string | undefined {
  if (!settings || typeof settings !== 'object') return undefined;
  const raw = (settings as Record<string, unknown>).upstreamApi;
  if (raw === undefined || raw === null || raw === '') return undefined;
  const parsed = parseUpstreamApi(raw);
  if (!parsed) return `upstreamApi must be one of: ${UPSTREAM_APIS.join(', ')}`;
  if (parsed === 'responses' && driver && !supportsUpstreamApiChoice(driver)) {
    return `upstreamApi "responses" is only available for the OpenAI-schema drivers (${[...UPSTREAM_API_DRIVERS].join(', ')}); "${driver}" does not support it`;
  }
  return undefined;
}

/**
 * Whether a reasoning picker should tell the operator that reasoning TEXT only comes back over the
 * Responses API: OpenAI / Azure always, an OpenAI reasoning model (effort-style rule, not the permissive
 * default) behind an openai-compatible endpoint, and only while the model's Upstream API is known to be
 * Chat Completions (a caller without the provider's settings may not know an Azure model's default).
 */
export function reasoningTextNeedsResponses(
  driver: string | undefined | null,
  modelId: string | undefined,
  settings: unknown,
  target?: UpstreamApiTarget,
): boolean {
  if (!driver || knownUpstreamApi(settings, { ...target, driver, modelId: target?.modelId ?? modelId }) !== 'chat') return false;
  if (driver === 'openai' || driver === 'azure') return true;
  if (driver !== 'openai-compatible') return false;
  const rule = resolveRuleForDriver(driver, modelId);
  return Boolean(rule && !rule.isDefault && rule.reasoning.style === 'effort');
}
