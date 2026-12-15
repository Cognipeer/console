/**
 * The Azure OpenAI api-version a model is called with. One pure function shared by the gateway's Azure runtime
 * (`modelContracts`) and the evaluation SDK path (`sdkInvoker`), so an evaluation runs on the same Azure API as
 * production.
 */
import { explicitUpstreamApi, predatesAzureResponses } from '@/lib/services/models/upstreamApi';

// The date rule lives with the Upstream API default (it decides it); re-exported for the callers that import it here.
export { AZURE_RESPONSES_FIRST_DATE, predatesAzureResponses } from '@/lib/services/models/upstreamApi';

/** The api-version a Responses model is called with when nothing newer is configured (adds reasoning summaries). */
export const AZURE_RESPONSES_API_VERSION = '2025-04-01-preview';

/**
 * The api-version of ONE model on an Azure provider whose own version is `providerApiVersion`. It is per DEPLOYMENT,
 * not per resource: a model may override the provider's with `settings.azureApiVersion`. Otherwise a model whose
 * Upstream API is explicitly Responses gets the version that has the Responses route (and reasoning summaries) unless
 * the provider's own already does; everything else keeps the provider's. A model with no saved choice is Responses
 * only on a version that already has the route (see `defaultUpstreamApi`), so it never needs the upgrade.
 */
export function azureApiVersion(providerApiVersion: string, modelSettings: unknown): string {
  const override = (modelSettings as Record<string, unknown> | undefined)?.azureApiVersion;
  if (typeof override === 'string' && override.trim().length > 0) return override.trim();
  return explicitUpstreamApi(modelSettings) === 'responses' && predatesAzureResponses(providerApiVersion)
    ? AZURE_RESPONSES_API_VERSION
    : providerApiVersion;
}
