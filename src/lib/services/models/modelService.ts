import slugify from 'slugify';
import { createLogger } from '@/lib/core/logger';
import { getCache } from '@/lib/core/cache';
import {
  runWithTenantScope,
  IDynamicRoutingConfig,
  IDynamicRoutingGuards,
  IDynamicRoutingTarget,
  IModel,
  IModelUsageAggregate,
  IModelUsageLog,
  ModelCategory,
} from '@/lib/database';
import { providerRegistry } from '@/lib/providers';
import { ROUTING_CHANNELS } from './routingCallerContext';
import { CALLER_SIGNALS, KNOWN_RULE_SIGNALS, configModelKeys, parseConditionList } from './dynamicRouting';
import { assertNotDeviceManaged, type ManagedByOption } from './deviceModelErrors';
import {
  createProviderConfig,
  getProviderConfigByKey,
  listProviderConfigs,
  type ProviderConfigView,
  type ProviderStatus,
} from '@/lib/services/providers/providerService';
import { PlatformModelSelectionError, PlatformRecordReadOnlyError } from '@/lib/services/providers/managedProviderErrors';
import { isManagedProviderRecord } from '@/enterprise/managed-credits';
import { assertModelHubDeletionAllowed } from '@/enterprise/model-hub-deletions';
import {
  getUsageBreakdown,
  type UsageBreakdown,
  type UsageBreakdownGroupBy,
} from '@/lib/services/usage/usageBreakdown';
import type {
  CreateModelInput,
  UpdateModelInput,
  ModelProviderView,
  CreateModelProviderInput,
} from './types';
import { applyModelCapabilityOverrides, ModelCapabilityValidationError, ModelKeyConflictError } from './modelCapabilities';
import { validateUpstreamApi } from './upstreamApi';
import { validatePromptCaching } from './promptCaching';
import { aggregateModelUsageWithHistory, modelUsageRetentionLine, type ModelUsageHistoryOptions } from './usageHistory';
import { InvalidRequestError } from '@/lib/providers/contracts/upstreamError';

const logger = createLogger('model-service');

const SLUG_OPTIONS = {
  lower: true,
  strict: false,
  trim: true,
  // `strict: true` strips every non-alphanumeric char (incl. ".") and even
  // merges adjacent digits (e.g. "gpt-5.6-luna" -> "gpt-56-luna"), which
  // breaks model keys that intentionally contain a version dot. Keep "."
  // and "-" while still stripping other punctuation.
  remove: /[^a-zA-Z0-9.\-\s]/g,
};

const MAX_KEY_ATTEMPTS = 50;
/** The key prefix of platform models (the hosting layer seeds them through the database, not through this service). */
const PLATFORM_MODEL_KEY_PREFIX = 'cognipeer.';
const MODEL_CATEGORY_CAPABILITY_KEY = 'model.categories';

function attachDriverCapabilities(provider: ProviderConfigView): ModelProviderView {
  try {
    const contract = providerRegistry.getContract(provider.driver);
    return {
      ...provider,
      driverCapabilities: contract.capabilities,
    };
  } catch (error) {
    logger.warn('Model provider contract missing for driver', {
      driver: provider.driver,
      error: error instanceof Error ? error.message : error,
    });
  }

  return { ...provider };
}

async function requireModelProvider(
  tenantDbName: string,
  tenantId: string,
  providerKey: string,
  projectId?: string,
): Promise<ModelProviderView> {
  const provider = await getProviderConfigByKey(
    tenantDbName,
    tenantId,
    providerKey,
    projectId,
  );

  if (!provider) {
    throw new Error(
      `Model provider "${providerKey}" is not available in this project. ` +
        'Create a provider for this project from the Models page, or assign an ' +
        'existing tenant provider to the project from its Providers tab.',
    );
  }

  if (provider.type !== 'model') {
    throw new Error('Provider is not configured for model operations.');
  }

  return attachDriverCapabilities(provider);
}

const ALLOWED_MODEL_CATEGORIES: ReadonlySet<ModelCategory> = new Set([
  'llm',
  'embedding',
  'rerank',
  'stt',
  'tts',
  'ocr',
  'image',
  'moderation',
  'decision',
]);

function ensureProviderSupportsCategory(
  provider: ModelProviderView,
  category: ModelCategory,
) {
  const rawCategories = provider.driverCapabilities?.[MODEL_CATEGORY_CAPABILITY_KEY];
  if (!Array.isArray(rawCategories)) {
    return;
  }

  const categories = rawCategories.filter((value): value is ModelCategory =>
    typeof value === 'string' && ALLOWED_MODEL_CATEGORIES.has(value as ModelCategory),
  );

  if (categories.length === 0) {
    return;
  }

  if (!categories.includes(category)) {
    throw new InvalidRequestError('Selected provider does not support requested category');
  }
}

function normalizeKeyCandidate(input: string): string {
  const fallback = input?.trim().length ? input.trim() : 'model';
  return slugify(fallback, SLUG_OPTIONS);
}

const PRICING_NUMBER_KEYS = [
  'inputTokenPer1M',
  'outputTokenPer1M',
  'cachedTokenPer1M',
  'cacheWriteTokenPer1M',
  'inputSecondPer1K',
  'outputSecondPer1K',
  'inputCharacterPer1M',
  'pagePer1K',
  'imagePer1K',
  'imageInputTokenPer1M',
  'imageOutputTokenPer1M',
] as const;

/**
 * Keeps every pricing field whose value is a finite number >= 0 and drops the rest
 * (undefined/null/NaN/negative), so a blank cache price stays absent instead of being
 * stored as 0 and Mongo never receives an undefined/null key.
 */
function ensureCurrency(
  pricing: CreateModelInput['pricing'],
): CreateModelInput['pricing'] {
  const source = pricing as unknown as Record<string, unknown>;
  const result: Record<string, unknown> = { currency: pricing.currency || 'USD' };
  for (const key of PRICING_NUMBER_KEYS) {
    const value = source[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      result[key] = value;
    }
  }
  return result as unknown as CreateModelInput['pricing'];
}

export async function listModels(
  tenantDbName: string,
  projectId: string,
  filters?: { category?: ModelCategory; providerKey?: string; providerDriver?: string },
): Promise<IModel[]> {
  return runWithTenantScope(tenantDbName, async (db) => {
    return db.listModels({ ...filters, projectId });
  });
}

async function generateUniqueKey(
  tenantDbName: string,
  projectId: string,
  desiredKey: string,
): Promise<string> {
  return runWithTenantScope(tenantDbName, async (db) => {

    const base = normalizeKeyCandidate(desiredKey);
    // Reserved: a tenant model under it would shadow a platform model of that name and re-run platform seeding.
    if (base.startsWith(PLATFORM_MODEL_KEY_PREFIX)) {
      throw new ModelCapabilityValidationError(`Model keys starting with "${PLATFORM_MODEL_KEY_PREFIX}" are reserved for platform models.`);
    }
    let attempt = 0;
    let candidate = base;

    while (attempt < MAX_KEY_ATTEMPTS) {
      const existing = await db.findModelByKey(candidate, projectId);
      if (!existing) {
        return candidate;
      }
      attempt += 1;
      candidate = `${base}-${attempt + 1}`;
    }

    throw new Error('Could not generate unique model key');
  });
}

function assertUpstreamApi(settings: unknown, driver: string | undefined): void {
  const problem = validateUpstreamApi(settings, driver);
  if (problem) throw new ModelCapabilityValidationError(problem);
}

function assertPromptCaching(settings: unknown): void {
  const problem = validatePromptCaching(settings);
  if (problem) throw new ModelCapabilityValidationError(problem);
}

export async function createModel(
  tenantDbName: string,
  tenantId: string,
  projectId: string,
  userId: string,
  payload: CreateModelInput,
  options?: ManagedByOption,
): Promise<IModel> {
  return runWithTenantScope(tenantDbName, async (db) => {

    const provider = await requireModelProvider(
      tenantDbName,
      tenantId,
      payload.providerKey,
      projectId,
    );
    assertNotDeviceManaged(provider, options);

    if (provider.platform || isManagedProviderRecord(provider)) {
      throw new PlatformRecordReadOnlyError('Models cannot be added to a platform provider.');
    }

    ensureProviderSupportsCategory(provider, payload.category);
    assertUpstreamApi(payload.settings, provider.driver);
    assertPromptCaching(payload.settings);
    validateSettingsDynamicConfig(payload.settings);
    const createDynamic = settingsDynamicConfig(payload.settings);
    if (createDynamic) {
      await validateDynamicConfigReferences(tenantDbName, projectId, createDynamic, payload.key);
    }

    // A key the caller named is theirs to keep: a clash is a 409. A key derived from the name is suffixed (-2, -3 ...).
    const namedKey = payload.key?.trim();
    if (namedKey && await db.findModelByKey(normalizeKeyCandidate(namedKey), projectId)) {
      throw new ModelKeyConflictError(normalizeKeyCandidate(namedKey));
    }
    const keyCandidate = namedKey || payload.name;
    const key = await generateUniqueKey(tenantDbName, projectId, keyCandidate);

    const newModel: Omit<IModel, '_id' | 'createdAt' | 'updatedAt'> = {
      tenantId,
      projectId,
      name: payload.name,
      description: payload.description,
      key,
      providerKey: provider.key,
      providerDriver: provider.driver,
      category: payload.category,
      modelId: payload.modelId,
      pricing: ensureCurrency(payload.pricing),
      settings: payload.settings,
      isMultimodal: payload.isMultimodal ?? false,
      supportsToolCalls:
        payload.supportsToolCalls ??
        Boolean(provider.driverCapabilities?.['model.supports.tool_calls']),
      metadata: applyModelCapabilityOverrides(payload.metadata, payload.capabilities),
      createdBy: userId,
      updatedBy: userId,
    };

    const created = await db.createModel(newModel);
    // The gateway caches 'not priced' (null) entries; drop them for the new key.
    await invalidateModelMetaCache(tenantDbName, projectId, [created.key]);
    return created;
  });
}

// ── Dynamic LLM models ──────────────────────────────────────────────────────
// A Dynamic LLM is a virtual `llm` model that owns no provider. Its routing
// config lives under `settings.dynamic`, so it persists as JSON without a
// schema migration and shows up in every existing LLM model picker. Creation
// bypasses provider validation (there is no real provider to validate).

export const DYNAMIC_PROVIDER_KEY = 'dynamic';

export interface CreateDynamicModelInput {
  name: string;
  description?: string;
  key?: string;
  dynamic: IDynamicRoutingConfig;
  metadata?: Record<string, unknown>;
}

/**
 * Hard caps on a rule-based routing config's shape, enforced at config-save
 * time (CWE-1333 mitigation). `evaluateRules` already carries its own
 * per-request wall-clock budget (see `RULES_EVALUATION_BUDGET_MS` in
 * `dynamicRouting.ts`) that bounds a single request regardless of config
 * size, but these caps are a second, independent bound: even ignoring that
 * budget entirely, `maxRules * maxConditionsPerRule` "matches" conditions
 * each paying the worst case per-condition regex timeout
 * (`REGEX_MATCH_TIMEOUT_MS` = 50ms in `dynamicRouting.ts`) works out to
 * 10 * 5 * 50ms = 2.5s absolute worst case — a small, defensible bound for a
 * config-save-time validator to guarantee on its own, and low enough that
 * the two defenses together keep the actual hot-path cost far below that.
 */
export const DYNAMIC_ROUTING_LIMITS = {
  maxRules: 10,
  maxConditionsPerRule: 5,
  maxPoolCandidates: 10,
  maxBudgetWindowHours: 168,
  maxDefaultOutputTokens: 200_000,
} as const;

const POOL_POLICIES = new Set(['best-under-cap', 'cheapest', 'token-profile']);

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function validateTarget(
  spec: { target?: IDynamicRoutingTarget; targetModelKey?: string },
  where: string,
): void {
  const target = spec.target;
  if (target?.pool !== undefined) {
    if (!Array.isArray(target.pool) || target.pool.length === 0) {
      throw new Error(`${where}: a pool needs at least one candidate`);
    }
    if (target.pool.length > DYNAMIC_ROUTING_LIMITS.maxPoolCandidates) {
      throw new Error(`${where}: a pool supports at most ${DYNAMIC_ROUTING_LIMITS.maxPoolCandidates} candidates`);
    }
    for (const candidate of target.pool) {
      if (!candidate || typeof candidate.modelKey !== 'string' || !candidate.modelKey) {
        throw new Error(`${where}: every pool candidate needs a modelKey`);
      }
      if (candidate.tier !== undefined && !(isFiniteNonNegative(candidate.tier) && candidate.tier <= 100)) {
        throw new Error(`${where}: candidate "${candidate.modelKey}" tier must be a number between 0 and 100`);
      }
    }
    if (target.policy !== undefined && !POOL_POLICIES.has(target.policy)) {
      throw new Error(`${where}: policy must be "best-under-cap", "cheapest" or "token-profile"`);
    }
    return;
  }
  if (!target?.modelKey && !spec.targetModelKey) {
    throw new Error(`${where} needs a target model or pool`);
  }
}

function validateGuards(guards: IDynamicRoutingGuards | undefined): void {
  if (guards === undefined) return;
  if (!guards || typeof guards !== 'object') throw new Error('guards must be an object');
  for (const field of ['maxCostPerRequestUsd', 'conversationBudgetUsd'] as const) {
    if (guards[field] !== undefined && !isFiniteNonNegative(guards[field])) {
      throw new Error(`guards.${field} must be a non-negative number`);
    }
  }
  if (guards.switchMarginPct !== undefined && !(isFiniteNonNegative(guards.switchMarginPct) && guards.switchMarginPct <= 100)) {
    throw new Error('guards.switchMarginPct must be between 0 and 100');
  }
  const budget = guards.budget;
  if (budget !== undefined) {
    if (
      !isFiniteNonNegative(budget.windowHours) ||
      budget.windowHours < 1 ||
      budget.windowHours > DYNAMIC_ROUTING_LIMITS.maxBudgetWindowHours
    ) {
      throw new Error(`guards.budget.windowHours must be between 1 and ${DYNAMIC_ROUTING_LIMITS.maxBudgetWindowHours}`);
    }
    if (!isFiniteNonNegative(budget.limitUsd) || budget.limitUsd <= 0) {
      throw new Error('guards.budget.limitUsd must be a positive number');
    }
    if (budget.downgradeAtPct !== undefined && !(isFiniteNonNegative(budget.downgradeAtPct) && budget.downgradeAtPct <= 100)) {
      throw new Error('guards.budget.downgradeAtPct must be between 0 and 100');
    }
    if (budget.onExceeded !== undefined && budget.onExceeded !== 'cheapest' && budget.onExceeded !== 'reject') {
      throw new Error('guards.budget.onExceeded must be "cheapest" or "reject"');
    }
  }
}

/** Validates a routing config; throws with a descriptive message if invalid. */
export function validateDynamicConfig(config: IDynamicRoutingConfig | undefined): void {
  if (!config || typeof config !== 'object') {
    throw new Error('Dynamic routing config is required');
  }
  if (config.strategy !== 'rule-based' && config.strategy !== 'model-based') {
    throw new Error('strategy must be "rule-based" or "model-based"');
  }
  if (!config.defaultModelKey) {
    throw new Error('defaultModelKey is required');
  }
  if (config.defaultTarget !== undefined) validateTarget({ target: config.defaultTarget }, 'defaultTarget');
  if (config.strategy === 'rule-based') {
    if (!Array.isArray(config.rules) || config.rules.length === 0) {
      throw new Error('rule-based routing requires at least one rule');
    }
    if (config.rules.length > DYNAMIC_ROUTING_LIMITS.maxRules) {
      throw new Error(
        `rule-based routing supports at most ${DYNAMIC_ROUTING_LIMITS.maxRules} rules`,
      );
    }
    for (const rule of config.rules) {
      validateTarget(rule, `rule "${rule.label || '(unnamed)'}"`);
      if (!Array.isArray(rule.conditions) || rule.conditions.length === 0) {
        throw new Error(`rule "${rule.label || '(unnamed)'}" needs at least one condition`);
      }
      for (const condition of rule.conditions) {
        if (!KNOWN_RULE_SIGNALS.has(condition.signal)) {
          throw new Error(
            (condition.signal as string) === 'estimatedCostUsd'
              ? `rule "${rule.label || '(unnamed)'}": the estimatedCostUsd signal was removed — route by cost with a pool policy or guards instead`
              : `rule "${rule.label || '(unnamed)'}": unknown signal "${condition.signal}"`,
          );
        }
        if ((CALLER_SIGNALS as readonly string[]).includes(condition.signal)) {
          const label = rule.label || '(unnamed)';
          if (condition.operator !== 'in' && condition.operator !== 'not_in') {
            throw new Error(`rule "${label}": caller signal "${condition.signal}" supports only the in / not_in operators`);
          }
          const list = parseConditionList(condition.value);
          if (list.length === 0) {
            throw new Error(`rule "${label}": "${condition.signal}" needs at least one value`);
          }
          if (list.length > 100) {
            throw new Error(`rule "${label}": "${condition.signal}" supports at most 100 values`);
          }
          if (condition.signal === 'channel') {
            const bad = list.find((item) => !(ROUTING_CHANNELS as readonly string[]).includes(item));
            if (bad) throw new Error(`rule "${label}": unknown channel "${bad}"`);
          }
        } else if (condition.operator === 'in' || condition.operator === 'not_in') {
          throw new Error(`rule "${rule.label || '(unnamed)'}": in / not_in apply only to caller signals`);
        }
        if (condition.signal === 'complexityScore' && !config.complexity) {
          throw new Error(`rule "${rule.label || '(unnamed)'}" uses complexityScore, which needs a complexity decision model`);
        }
      }
      if (rule.conditions.length > DYNAMIC_ROUTING_LIMITS.maxConditionsPerRule) {
        throw new Error(
          `rule "${rule.label || '(unnamed)'}" supports at most ` +
            `${DYNAMIC_ROUTING_LIMITS.maxConditionsPerRule} conditions`,
        );
      }
    }
  }
  if (config.strategy === 'model-based') {
    if (!config.decider?.modelKey) {
      throw new Error('model-based routing requires a decider.modelKey');
    }
    if (!Array.isArray(config.decider.labels) || config.decider.labels.length === 0) {
      throw new Error('the decider needs at least one label');
    }
    for (const label of config.decider.labels) {
      if (!label.label) throw new Error('every decider label needs a label name');
      validateTarget(label, `decider label "${label.label}"`);
    }
    const minConfidence = config.decider.minConfidence;
    if (minConfidence !== undefined && !(isFiniteNonNegative(minConfidence) && minConfidence <= 1)) {
      throw new Error('decider.minConfidence must be between 0 and 1');
    }
    if (config.decider.belowConfidence !== undefined) {
      validateTarget({ target: config.decider.belowConfidence }, 'decider.belowConfidence');
    }
  }
  if (config.complexity !== undefined) {
    const { modelKey, levels } = config.complexity;
    if (!modelKey) throw new Error('complexity.modelKey is required');
    if (
      !Array.isArray(levels) ||
      levels.length < 2 ||
      levels.length > 255 ||
      levels.some((level) => typeof level !== 'string' || !level.trim())
    ) {
      throw new Error('complexity.levels needs between 2 and 255 non-empty level names');
    }
  }
  validateGuards(config.guards);
  if (config.mode !== undefined && config.mode !== 'enforce' && config.mode !== 'shadow') {
    throw new Error('mode must be "enforce" or "shadow"');
  }
  if (config.canaryPercent !== undefined && !(isFiniteNonNegative(config.canaryPercent) && config.canaryPercent <= 100)) {
    throw new Error('canaryPercent must be between 0 and 100');
  }
  if (
    config.defaultOutputTokens !== undefined &&
    !(
      isFiniteNonNegative(config.defaultOutputTokens) &&
      config.defaultOutputTokens >= 1 &&
      config.defaultOutputTokens <= DYNAMIC_ROUTING_LIMITS.maxDefaultOutputTokens
    )
  ) {
    throw new Error(`defaultOutputTokens must be between 1 and ${DYNAMIC_ROUTING_LIMITS.maxDefaultOutputTokens}`);
  }
}

/**
 * Every code path that persists a model's `settings` object — plain
 * `createModel`, `createDynamicModel`, and the generic `updateModel` (which
 * a caller can use to attach or wholesale-replace `settings.dynamic` on any
 * model, not just ones created via the dynamic-model endpoint) — must run
 * new/changed dynamic-routing configs through the same validation so none of
 * them can persist a config that skips the CWE-1333 safeguards in
 * `validateDynamicConfig`. Call this wherever `settings` is about to be
 * written, regardless of which public API reached it.
 */
/**
 * Every model a routing config points at must exist in the project and be an
 * LLM, and the router may not name itself. Without this a typo in a target
 * saves fine and surfaces only as a 404 on live traffic.
 */
export async function validateDynamicConfigReferences(
  tenantDbName: string,
  projectId: string,
  config: IDynamicRoutingConfig,
  selfKey?: string,
  /** The config being replaced — a chat decider it already used stays allowed. */
  previous?: IDynamicRoutingConfig,
): Promise<void> {
  const keys = new Set(configModelKeys(config));
  return runWithTenantScope(tenantDbName, async (db) => {
    const missing: string[] = [];
    for (const key of keys) {
      if (selfKey && key === selfKey) {
        throw new Error(`A Dynamic LLM cannot route to itself ("${key}")`);
      }
      const model = await db.findModelByKey(key, projectId);
      if (!model) {
        missing.push(key);
      } else if (model.category !== 'llm') {
        throw new Error(`"${key}" is not an LLM model and cannot be a routing target`);
      }
    }
    // Deciders and the complexity scorer are decision models. A chat (`llm`)
    // decider is the pre-decision-model form: allowed only while it is the very
    // decider the config already had.
    const roles: Array<{ key?: string; what: string; allowLegacyLlm: boolean }> = [
      {
        key: config.decider?.modelKey,
        what: 'decider',
        allowLegacyLlm: Boolean(previous?.decider && previous.decider.modelKey === config.decider?.modelKey),
      },
      { key: config.complexity?.modelKey, what: 'complexity scorer', allowLegacyLlm: false },
    ];
    for (const { key, what, allowLegacyLlm } of roles) {
      if (!key) continue;
      if (selfKey && key === selfKey) throw new Error(`A Dynamic LLM cannot route to itself ("${key}")`);
      const model = await db.findModelByKey(key, projectId);
      if (!model) {
        missing.push(key);
      } else if (model.category === 'decision') {
        continue;
      } else if (!(allowLegacyLlm && model.category === 'llm')) {
        throw new Error(`"${key}" is not a decision model and cannot be the ${what}`);
      }
    }
    if (missing.length > 0) {
      throw new Error(`Unknown model key${missing.length > 1 ? 's' : ''} in routing config: ${missing.join(', ')}`);
    }
  });
}

function settingsDynamicConfig(settings: Record<string, unknown> | undefined): IDynamicRoutingConfig | undefined {
  if (!settings || typeof settings !== 'object') return undefined;
  const dyn = (settings as { dynamic?: unknown }).dynamic;
  return dyn === undefined ? undefined : (dyn as IDynamicRoutingConfig);
}

function validateSettingsDynamicConfig(settings: Record<string, unknown> | undefined): void {
  if (!settings || typeof settings !== 'object') return;
  const dyn = (settings as { dynamic?: unknown }).dynamic;
  if (dyn === undefined) return;
  validateDynamicConfig(dyn as IDynamicRoutingConfig);
}

export async function createDynamicModel(
  tenantDbName: string,
  tenantId: string,
  projectId: string,
  userId: string,
  payload: CreateDynamicModelInput,
): Promise<IModel> {
  validateDynamicConfig(payload.dynamic);

  return runWithTenantScope(tenantDbName, async (db) => {

    const keyCandidate = payload.key || payload.name;
    const key = await generateUniqueKey(tenantDbName, projectId, keyCandidate);
    await validateDynamicConfigReferences(tenantDbName, projectId, payload.dynamic, key);

    const newModel: Omit<IModel, '_id' | 'createdAt' | 'updatedAt'> = {
      tenantId,
      projectId,
      name: payload.name,
      description: payload.description,
      key,
      providerKey: DYNAMIC_PROVIDER_KEY,
      providerDriver: DYNAMIC_PROVIDER_KEY,
      category: 'llm',
      modelId: 'dynamic-router',
      pricing: { currency: 'USD', inputTokenPer1M: 0, outputTokenPer1M: 0 },
      settings: { dynamic: payload.dynamic },
      isMultimodal: false,
      supportsToolCalls: true,
      metadata: payload.metadata || {},
      createdBy: userId,
      updatedBy: userId,
    };

    return db.createModel(newModel);
  });
}

export async function updateModel(
  tenantDbName: string,
  projectId: string,
  modelId: string,
  updates: UpdateModelInput,
  userId?: string,
  options?: ManagedByOption,
): Promise<IModel | null> {
  return runWithTenantScope(tenantDbName, async (db) => {

    const existing = await db.findModelById(modelId, projectId);
    if (!existing) {
      return null;
    }
    if (existing.platform) throw new PlatformRecordReadOnlyError();
    // A device model is Device Center's: its settings, replicas and provider change only through it.
    assertNotDeviceManaged({ driver: existing.providerDriver }, options);

    const { capabilities, ...modelUpdates } = updates;
    const updatePayload: UpdateModelInput & { updatedBy?: string } = { ...modelUpdates };
    // Tenant-wide is set by the deployment only: never taken from a caller's payload.
    delete (updatePayload as { platform?: unknown }).platform;
    if (capabilities !== undefined) {
      updatePayload.metadata = applyModelCapabilityOverrides(
        updates.metadata ?? existing.metadata,
        capabilities,
      );
    }
    if (updates.pricing) {
      updatePayload.pricing = ensureCurrency(updates.pricing);
    }

    if (updates.key && updates.key !== existing.key) {
      updatePayload.key = await generateUniqueKey(tenantDbName, projectId, updates.key);
    }

    if (updates.providerKey && updates.providerKey !== existing.providerKey) {
      const provider = await requireModelProvider(
        tenantDbName,
        existing.tenantId,
        updates.providerKey,
        projectId,
      );

      if (provider.platform || isManagedProviderRecord(provider)) {
        throw new PlatformRecordReadOnlyError('Models cannot be added to a platform provider.');
      }
      assertNotDeviceManaged(provider, options);
      ensureProviderSupportsCategory(provider, updates.category ?? existing.category);

      updatePayload.providerKey = provider.key;
      updatePayload.providerDriver = provider.driver;
      updatePayload.supportsToolCalls =
        updates.supportsToolCalls ??
        Boolean(provider.driverCapabilities?.['model.supports.tool_calls']);
    }

    // A replica names a provider by key; it must not route a tenant model onto a platform provider.
    if (Array.isArray(updatePayload.replicas)) {
      for (const replica of updatePayload.replicas) {
        if (!replica?.providerKey || replica.providerKey === existing.providerKey) continue;
        const target = await getProviderConfigByKey(
          tenantDbName,
          existing.tenantId,
          replica.providerKey,
          projectId,
        );
        if (target && (target.platform || isManagedProviderRecord(target))) {
          throw new PlatformRecordReadOnlyError('Replicas cannot use a platform provider.');
        }
        assertNotDeviceManaged(target, options);
      }
    }

    if (userId) {
      updatePayload.updatedBy = userId;
    }

    // Checked when the settings or the provider change: the saved value has to
    // stay legal for the driver that will serve it.
    if (updatePayload.settings !== undefined || updatePayload.providerDriver !== undefined) {
      assertUpstreamApi(
        updatePayload.settings ?? existing.settings,
        updatePayload.providerDriver ?? existing.providerDriver,
      );
    }

    if (updatePayload.settings !== undefined) assertPromptCaching(updatePayload.settings);

    // `updates.settings` may attach a brand-new `dynamic` config or (via a
    // caller's shallow merge, e.g. the `PUT /models/:id` route) wholesale
    // replace an existing one — validate whatever is about to be persisted
    // here, the single place every `updateModel` caller funnels through.
    if (updatePayload.settings !== undefined) {
      validateSettingsDynamicConfig(updatePayload.settings);
      const updateDynamic = settingsDynamicConfig(updatePayload.settings);
      if (updateDynamic) {
        await validateDynamicConfigReferences(
          tenantDbName,
          projectId,
          updateDynamic,
          updatePayload.key ?? existing.key,
          settingsDynamicConfig(existing.settings),
        );
      }
    }

    const updated = await db.updateModel(modelId, updatePayload as Partial<IModel>);
    await invalidateModelMetaCache(tenantDbName, projectId, [existing.key, updated?.key]);
    return updated;
  });
}

export async function deleteModel(
  tenantDbName: string,
  projectId: string,
  modelId: string,
  options?: ManagedByOption,
): Promise<boolean> {
  return runWithTenantScope(tenantDbName, async (db) => {
    const existing = await db.findModelById(modelId, projectId);
    if (!existing) {
      return false;
    }
    if (existing.platform) throw new PlatformRecordReadOnlyError();
    assertNotDeviceManaged({ driver: existing.providerDriver }, options);
    // A model another module publishes (a GPU pool, …) is removed there: 409 `ModelHubRowInUseError`.
    await assertModelHubDeletionAllowed({ kind: 'model', tenantDbName, tenantId: String(existing.tenantId), record: existing });
    const deleted = await db.deleteModel(modelId);
    await invalidateModelMetaCache(tenantDbName, projectId, [existing.key]);
    return deleted;
  });
}

function providerAssignedTo(config: { projectId?: unknown; projectIds?: unknown }, projectId: string): boolean {
  return String(config.projectId) === String(projectId)
    || (Array.isArray(config.projectIds) && config.projectIds.map(String).includes(String(projectId)));
}

/**
 * Adds platform models to a project, by key. A platform model is visible in a project only when its platform provider is
 * assigned to the project and the model was added to it here. Every key is checked before any is written; adding a model
 * that is already added is a no-op. Returns the keys that are added to the project afterwards.
 */
export async function addPlatformModelsToProject(
  tenantDbName: string,
  tenantId: string,
  projectId: string,
  keys: readonly string[],
  actor?: string,
): Promise<string[]> {
  const wanted = [...new Set(keys.map((k) => String(k).trim()).filter(Boolean))];
  return runWithTenantScope(tenantDbName, async (db) => {
    const platformModels = (await db.listModels({})).filter((m) => m.platform && m.tenantId === tenantId);

    const targets: IModel[] = [];
    const assignment = new Map<string, boolean>();
    for (const key of wanted) {
      const model = platformModels.find((m) => m.key === key);
      if (!model) {
        throw new PlatformModelSelectionError('platform_model_not_found', 'Model not found.', 404, key);
      }
      if (!assignment.has(model.providerKey)) {
        const provider = await getProviderConfigByKey(tenantDbName, tenantId, model.providerKey);
        assignment.set(
          model.providerKey,
          Boolean(provider?.platform && provider.tenantId === tenantId && providerAssignedTo(provider, projectId)),
        );
      }
      if (!assignment.get(model.providerKey)) {
        throw new PlatformModelSelectionError(
          'provider_not_in_project',
          'Make the provider available in this project first.',
          409,
          key,
        );
      }
      if (model.metadata?.inactive === true) {
        throw new PlatformModelSelectionError('model_unavailable', 'This model is not available.', 409, key);
      }
      targets.push(model);
    }

    for (const model of targets) {
      const current = Array.isArray(model.projectIds) ? model.projectIds.map(String) : [];
      if (current.includes(projectId)) continue;
      await db.updateModel(String(model._id), { projectIds: [...current, projectId] });
    }
    await invalidateModelMetaCache(tenantDbName, projectId, wanted);
    logger.info('Platform models added to a project', { projectId, count: wanted.length, actor });
    return wanted;
  });
}

/** Takes a platform model out of a project. The record stays, so it can be added again. Idempotent. */
export async function removePlatformModelFromProject(
  tenantDbName: string,
  tenantId: string,
  projectId: string,
  key: string,
  actor?: string,
): Promise<void> {
  return runWithTenantScope(tenantDbName, async (db) => {
    const model = (await db.listModels({})).find((m) => m.platform && m.tenantId === tenantId && m.key === key);
    if (!model) {
      throw new PlatformModelSelectionError('platform_model_not_found', 'Model not found.', 404, key);
    }
    const current = Array.isArray(model.projectIds) ? model.projectIds.map(String) : [];
    if (current.includes(projectId)) {
      await db.updateModel(String(model._id), { projectIds: current.filter((id) => id !== projectId) });
    }
    await invalidateModelMetaCache(tenantDbName, projectId, [key]);
    logger.info('Platform model removed from a project', { projectId, key, actor });
  });
}

function modelMetaCacheKey(tenantDbName: string, projectId: string, key: string): string {
  return `model-meta:${tenantDbName}:${projectId}:${key}`;
}

/**
 * A few seconds of in-process memory in front of the shared cache for `getModelByKey`. An agent turn looks the same
 * model up on every step; with a networked shared cache each of those is a round trip plus a JSON parse of the whole
 * record. Dropped at the place the shared entries are dropped (`invalidateModelMetaCache`); a node that did not see
 * the edit serves the old record for at most `MODEL_MEMO_TTL_MS`.
 */
const MODEL_MEMO_TTL_MS = 3_000;
const MODEL_MEMO_MAX_ENTRIES = 500;
const modelMemo = new Map<string, { model: IModel; expiresAt: number }>();

function rememberModel(cacheKey: string, model: IModel): void {
  // Re-inserting moves the key to the end, so the first key is always the oldest entry.
  modelMemo.delete(cacheKey);
  modelMemo.set(cacheKey, { model, expiresAt: Date.now() + MODEL_MEMO_TTL_MS });
  while (modelMemo.size > MODEL_MEMO_MAX_ENTRIES) {
    const oldest = modelMemo.keys().next().value;
    if (oldest === undefined) break;
    modelMemo.delete(oldest);
  }
}

/** Test only: empties the in-process memo of `getModelByKey`. */
export function clearModelMemoForTests(): void {
  modelMemo.clear();
}

/**
 * Drops the `getModelByKey` cache entries for a model so an edit (pricing,
 * routing config, guardrail bindings, provider) or a delete takes effect on
 * the next request instead of up to two minutes later. Also drops the AI App
 * Gateway price entries (`appgw:price:…`), which mirror gatewayPricingCacheKey()
 * in the EE overlay's aiAppGateway/pricing.ts (core cannot import it): one for
 * the project gateway and one for the tenant-wide gateway (projectId ''). Best effort: the TTL
 * still bounds staleness if the cache is unreachable.
 */
export async function invalidateModelMetaCache(
  tenantDbName: string,
  projectId: string,
  keys: Array<string | undefined>,
): Promise<void> {
  for (const key of keys) {
    if (key) modelMemo.delete(modelMetaCacheKey(tenantDbName, projectId, key));
  }
  try {
    const cache = await getCache();
    await Promise.all(
      [...new Set(keys.filter((k): k is string => Boolean(k)))].flatMap((key) => [
        cache.del(modelMetaCacheKey(tenantDbName, projectId, key)),
        cache.del(`appgw:price:${tenantDbName}:${projectId}:${key}`),
        cache.del(`appgw:price:${tenantDbName}::${key}`),
      ]),
    );
  } catch { /* best effort — the 120s TTL bounds staleness */ }
}

/**
 * Drops the cached lookups of a platform provider's models for each given project and the tenant-wide entry. Called
 * when the provider's project assignment changes, since a platform model is visible exactly where its provider is
 * assigned.
 */
export async function invalidatePlatformProviderModelCaches(
  tenantDbName: string,
  providerKey: string,
  projectIds: readonly string[],
): Promise<void> {
  try {
    await runWithTenantScope(tenantDbName, async (db) => {
      const keys = (await db.listModels({ providerKey })).filter((m) => m.platform).map((m) => m.key);
      if (keys.length === 0) return;
      for (const projectId of new Set(['', ...projectIds.map(String)])) {
        await invalidateModelMetaCache(tenantDbName, projectId, keys);
      }
    });
  } catch { /* best effort — the 120s TTL bounds staleness */ }
}

export async function getModelByKey(
  tenantDbName: string,
  key: string,
  projectId: string,
): Promise<IModel | null> {
  const cacheKey = modelMetaCacheKey(tenantDbName, projectId, key);
  const memoized = modelMemo.get(cacheKey);
  if (memoized) {
    if (memoized.expiresAt > Date.now()) return memoized.model;
    modelMemo.delete(cacheKey);
  }
  try {
    const cache = await getCache();
    const cached = await cache.get<IModel>(cacheKey);
    if (cached) {
      rememberModel(cacheKey, cached);
      return cached;
    }
  } catch { /* cache miss / unavailable — fall through to DB */ }

  return runWithTenantScope(tenantDbName, async (db) => {
    const model = await db.findModelByKey(key, projectId);
    if (model) {
      rememberModel(cacheKey, model);
      try {
        const cache = await getCache();
        await cache.set(cacheKey, model, 120);
      } catch { /* best-effort cache write */ }
    }
    return model;
  });
}

export async function getModelById(
  tenantDbName: string,
  id: string,
  projectId: string,
): Promise<IModel | null> {
  return runWithTenantScope(tenantDbName, async (db) => {
    return db.findModelById(id, projectId);
  });
}

export async function listUsageLogs(
  tenantDbName: string,
  modelKey: string,
  projectId: string,
  options?: { limit?: number; skip?: number; from?: Date; to?: Date; includeServedFor?: boolean },
): Promise<IModelUsageLog[]> {
  return runWithTenantScope(tenantDbName, async (db) => {
    return db.listModelUsageLogs(modelKey, options, projectId);
  });
}

/**
 * A model's usage over the range: the log rows the telemetry class keeps, and before them the daily rollup
 * (usageHistory.ts), so the range may reach back past retention.
 */
export async function getUsageAggregate(
  tenantDbName: string,
  modelKey: string,
  projectId: string,
  options?: ModelUsageHistoryOptions,
): Promise<IModelUsageAggregate> {
  return runWithTenantScope(tenantDbName, async (db) => {
    return aggregateModelUsageWithHistory(db, tenantDbName, modelKey, projectId, options);
  });
}

/** Where `getUsageAggregate` switches from the daily rollup to the log rows, for several models of one scope. */
export async function getModelUsageRetentionLine(tenantDbName: string, projectId: string | undefined): Promise<Date> {
  return runWithTenantScope(tenantDbName, (db) => modelUsageRetentionLine(db, tenantDbName, projectId));
}

/**
 * Per-user / per-API-token usage breakdown for one model, read from the
 * cross-service `usage_daily` rollup (service 'models', refKey = model.key).
 * Attribution starts at the rollup's deploy; older (backfilled) traffic shows
 * as the ''-id (unattributed/legacy) entry. Entries are sorted by cost desc.
 */
export async function getModelUsageBreakdown(
  tenantDbName: string,
  tenantId: string,
  modelKey: string,
  projectId: string,
  options: { groupBy: UsageBreakdownGroupBy; from?: Date; to?: Date },
): Promise<UsageBreakdown> {
  return getUsageBreakdown({
    tenantDbName,
    tenantId,
    projectId,
    service: 'models',
    refKey: modelKey,
    groupBy: options.groupBy,
    from: options.from,
    to: options.to,
  });
}

// Providers that can back a model definition. 'model' covers chat/embedding
// drivers; 'stt' | 'tts' | 'ocr' cover audio and document drivers stored as
// their own domain (Mistral OCR, Azure DI, Textract, Google Document AI, …).
const MODEL_PROVIDER_TYPES: ReadonlyArray<'model' | 'stt' | 'tts' | 'ocr'> = [
  'model',
  'stt',
  'tts',
  'ocr',
];

export async function listModelProviders(
  tenantDbName: string,
  tenantId: string,
  projectId: string,
  filters?: {
    status?: ProviderStatus;
    driver?: string;
  },
): Promise<ModelProviderView[]> {
  const results = await Promise.all(
    MODEL_PROVIDER_TYPES.map((type) =>
      listProviderConfigs(tenantDbName, tenantId, {
        type,
        projectId,
        ...(filters ?? {}),
      }),
    ),
  );

  // Stable de-dup by provider key in case the same provider somehow appears in
  // two domains (shouldn't happen — keys are unique per tenant — but guard
  // against future schema relaxation).
  const seen = new Set<string>();
  const merged = results.flat().filter((p) => {
    if (seen.has(p.key)) return false;
    seen.add(p.key);
    return true;
  });

  return merged.map((provider) => attachDriverCapabilities(provider));
}

/** The tenant's platform providers that can back a model, whichever projects they are assigned to. */
export async function listPlatformModelProviders(
  tenantDbName: string,
  tenantId: string,
): Promise<ModelProviderView[]> {
  const results = await Promise.all(
    MODEL_PROVIDER_TYPES.map((type) => listProviderConfigs(tenantDbName, tenantId, { type })),
  );
  return results.flat().filter((p) => p.platform).map((provider) => attachDriverCapabilities(provider));
}

export async function createModelProvider(
  tenantDbName: string,
  tenantId: string,
  projectId: string,
  payload: CreateModelProviderInput,
  options?: ManagedByOption,
): Promise<ModelProviderView> {
  const provider = await createProviderConfig(tenantDbName, tenantId, {
    ...payload,
    type: 'model',
    projectId,
  }, options);

  return attachDriverCapabilities(provider);
}

export function listModelDriverDescriptors() {
  return providerRegistry.listTenantDescriptors('model');
}
