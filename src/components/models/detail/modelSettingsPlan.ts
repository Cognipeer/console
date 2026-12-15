/**
 * Which sections the model page's Settings tab shows for a model, and how each one is edited, as pure functions.
 *
 * Models differ in who may change them:
 *  - `tenant`: a model of the project. Every section has its own "Edit": the model edit form, opened on that section
 *    alone; guardrail bindings open their own overlay.
 *  - `dynamic`: a Dynamic LLM. It has no provider of its own: name, key and routing are edited in the Dynamic LLM
 *    editor; guardrail bindings in their overlay.
 *  - `device`: a model published by Personal Devices. Read-only here (the API refuses edits and deletion).
 *  - `platform`: a model the platform provides. Read-only (the API refuses edits); it can only leave the project.
 */

import { isDeviceManaged } from '@/components/models/deviceServed';
import type { ModelCategory, ModelEditSection } from '@/components/models/modelUpdateBody';
import { promptCachingSupport } from '@/lib/services/models/promptCaching';
import { supportsUpstreamApiChoice } from '@/lib/services/models/upstreamApi';

export type ModelSettingsSectionId = ModelEditSection | 'guardrails' | 'routing' | 'danger';

export type ModelManagement = 'tenant' | 'dynamic' | 'device' | 'platform';

/**
 * How a section is edited: `section` = the model edit form on that section alone; `guardrails` = the bindings overlay;
 * `dynamic` = the Dynamic LLM editor; `danger` = its own button (delete / remove); `none` = read-only.
 */
export type SectionEdit = 'section' | 'guardrails' | 'dynamic' | 'danger' | 'none';

export interface SettingsSectionPlan {
  id: ModelSettingsSectionId;
  edit: SectionEdit;
}

/** The fields of a model record the plan reads. */
export interface ModelPlanInput {
  category: ModelCategory;
  platform?: boolean;
  providerDriver?: string;
  modelId?: string;
  settings?: Record<string, unknown>;
}

/** A Dynamic LLM's routing config, when the model is one. */
export function dynamicRoutingOf(settings: Record<string, unknown> | undefined): Record<string, unknown> | null {
  const dynamic = settings?.dynamic;
  return dynamic && typeof dynamic === 'object' && typeof (dynamic as { strategy?: unknown }).strategy === 'string'
    ? (dynamic as Record<string, unknown>)
    : null;
}

export function modelManagement(model: ModelPlanInput): ModelManagement {
  if (model.platform === true) return 'platform';
  if (isDeviceManaged(model.providerDriver)) return 'device';
  if (dynamicRoutingOf(model.settings)) return 'dynamic';
  return 'tenant';
}

/** The sections of a model the project owns, in the order of the edit form. */
function tenantSections(model: ModelPlanInput): SettingsSectionPlan[] {
  const own = (id: ModelEditSection): SettingsSectionPlan => ({ id, edit: 'section' });
  const sections: SettingsSectionPlan[] = [own('general'), own('provider'), own('capabilities'), own('pricing')];
  if (model.category === 'llm') {
    sections.push(own('reasoning'));
    // Only providers that cache where a request marks it have something to set; the others get a note.
    const caching = promptCachingSupport(model.providerDriver, model.modelId).support;
    sections.push({ id: 'promptCaching', edit: caching === 'explicit' ? 'section' : 'none' });
    // The choice exists on the OpenAI-family drivers only (the edit form shows it there only).
    if (supportsUpstreamApiChoice(model.providerDriver)) sections.push(own('upstreamApi'));
    sections.push(own('requestParams'), own('semanticCache'), { id: 'guardrails', edit: 'guardrails' }, own('pii'));
  }
  return sections;
}

export function modelSettingsPlan(model: ModelPlanInput): SettingsSectionPlan[] {
  const management = modelManagement(model);
  switch (management) {
    case 'dynamic':
      return [
        { id: 'general', edit: 'dynamic' },
        { id: 'routing', edit: 'dynamic' },
        { id: 'guardrails', edit: 'guardrails' },
        { id: 'danger', edit: 'danger' },
      ];
    case 'device':
      // Shown as they are; Personal Devices owns every one of them, and the model cannot be deleted here.
      return tenantSections(model).map((section) => ({ ...section, edit: 'none' }));
    case 'platform':
      // What a platform model is; it leaves the project from the danger zone.
      return [
        { id: 'general', edit: 'none' },
        { id: 'provider', edit: 'none' },
        { id: 'capabilities', edit: 'none' },
        { id: 'pricing', edit: 'none' },
        { id: 'danger', edit: 'danger' },
      ];
    default:
      return [...tenantSections(model), { id: 'danger', edit: 'danger' }];
  }
}

/**
 * The client API path a model of this category is called on, by its key. A reranker model has none of its own (it is
 * called through a reranker definition), so it has no endpoint here.
 */
export function modelEndpointPath(category: ModelCategory): string | undefined {
  switch (category) {
    case 'llm':
      return '/api/client/v1/chat/completions';
    case 'embedding':
      return '/api/client/v1/embeddings';
    case 'stt':
      return '/api/client/v1/audio/transcriptions';
    case 'tts':
      return '/api/client/v1/audio/speech';
    case 'ocr':
      return '/api/client/v1/ocr';
    case 'image':
      return '/api/client/v1/images/generations';
    case 'decision':
      return '/api/client/v1/decisions';
    case 'moderation':
      return '/api/client/v1/moderations';
    default:
      return undefined;
  }
}

/** The tabs of the model page. Which of them a model shows depends on the model (see the page). */
export type ModelDetailTab = 'overview' | 'playground' | 'routing' | 'replicas' | 'settings' | 'logs' | 'api';

/**
 * The tab a link opens (`?tab=`): alert incidents link to `logs`; `usage` and `configure` are the earlier names of
 * `api` and `settings`, still accepted so old links keep working. Anything else opens the Overview.
 */
export function initialDetailTab(requested: string | null | undefined): ModelDetailTab {
  switch (requested) {
    case 'logs':
      return 'logs';
    case 'api':
    case 'usage':
      return 'api';
    case 'settings':
    case 'configure':
      return 'settings';
    default:
      return 'overview';
  }
}

/** The DOM id of a section card on the Settings tab (the overview's rows and the section list scroll to it). */
export function settingsSectionDomId(id: ModelSettingsSectionId): string {
  return `model-settings-${id}`;
}

/** A token count the way the spec line shows it: 922K, 1.05M, 8,192. */
export function formatTokenCount(value: number | undefined | null): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(2))}M`;
  if (value >= 10_000) return `${Number((value / 1_000).toFixed(1))}K`;
  return value.toLocaleString('en-US');
}

/** A price per unit as the model page writes it: `3.00 USD/1M`. */
export function formatUnitPrice(value: number | undefined | null, currency: string | undefined, unit = '1M'): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return `${value.toFixed(2)} ${currency || 'USD'}/${unit}`;
}

/** A chart bucket's label: a day as "Nov 22" in the viewer's language; anything that is not a date as it is. */
export function chartBucketLabel(period: string, locale?: string): string {
  const time = Date.parse(period);
  if (!/^\d{4}-\d{2}-\d{2}/.test(period) || Number.isNaN(time)) return period;
  const date = new Date(time);
  // A bucket at midnight UTC is a day; one with a time of day is an hour.
  const hourly = date.getUTCHours() !== 0 || date.getUTCMinutes() !== 0;
  return date.toLocaleString(locale, hourly
    ? { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }
    : { month: 'short', day: 'numeric', timeZone: 'UTC' });
}
