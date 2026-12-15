/**
 * Standalone PII service.
 *
 * Capabilities:
 *  - Built-in PII catalog (multi-language) + custom regex patterns
 *  - Detect, redact, mask, scan-with-policy
 *  - CRUD for tenant-scoped reusable PII policies
 */

import { safetyCheckSkipped } from '@/lib/services/availability/safetySkip';
import slugify from 'slugify';
import { runWithTenantScope } from '@/lib/database';
import type {
  IPiiCustomPattern,
  IPiiPolicy,
  PiiAction,
  PiiDetectionConfig,
  PiiEngine,
  PiiLanguage,
} from '@/lib/database';
import {
  PII_CATEGORIES,
  PII_CATEGORIES_BY_ID,
  categoryLabel,
  categoryDescription,
  filterCategoriesByLanguages,
  matchesLanguages,
  type PiiCategoryDefinition,
} from './categories';
import { detectAsync, applyReplacements, tokenize, detokenize, explainCustomPatternError } from './detector';
import type { DetectorConfig } from './detector';
import { scanWithCognipeer } from './cognipeerEngine';
import { COGNIPEER_PII_CATEGORIES } from './cognipeerCategories';
import { DEFAULT_PII_ENGINE, STORED_PII_ENGINE_FALLBACK, UNSPECIFIED_PII_ENGINE } from './types';
import type {
  PiiFinding,
  PiiScanResult,
  PiiVault,
  PiiServicePolicyView,
  CategoryCatalogEntry,
  CreatePiiPolicyInput,
  UpdatePiiPolicyInput,
  DetectInput,
  RedactInput,
  TokenizeInput,
  DetokenizeInput,
} from './types';

const SLUG_OPTIONS = { lower: true, strict: true, trim: true };
const MAX_KEY_ATTEMPTS = 50;

// ── Serialization ─────────────────────────────────────────────────────────

export function serializePiiPolicy(record: IPiiPolicy): PiiServicePolicyView {
  const { _id, ...rest } = record;
  return {
    ...rest,
    id: typeof _id === 'string' ? _id : (_id?.toString() ?? ''),
  };
}

// ── Key generation ────────────────────────────────────────────────────────

function normalizeKey(input: string): string {
  const fallback = input?.trim().length ? input.trim() : 'pii-policy';
  return slugify(fallback, SLUG_OPTIONS);
}

async function generateUniqueKey(
  tenantDbName: string,
  projectId: string | undefined,
  desiredKey: string,
): Promise<string> {
  return runWithTenantScope(tenantDbName, async (db) => {

    const base = normalizeKey(desiredKey);
    let attempt = 0;
    let candidate = base;
    while (attempt < MAX_KEY_ATTEMPTS) {
      const existing = await db.findPiiPolicyByKey(candidate, projectId);
      if (!existing) return candidate;
      attempt++;
      candidate = `${base}-${attempt}`;
    }
    throw new Error(`Could not generate a unique key for PII policy "${desiredKey}"`);
  });
}

// ── Default policy builder ────────────────────────────────────────────────

export function buildDefaultPolicyCategories(engine: PiiEngine = DEFAULT_PII_ENGINE): Record<string, boolean> {
  const catalog = engine === 'cognipeer' ? COGNIPEER_PII_CATEGORIES : PII_CATEGORIES;
  return Object.fromEntries(catalog.map((c) => [c.id, c.defaultEnabled]));
}

// ── CRUD operations ───────────────────────────────────────────────────────

/** Upper bound on custom patterns per policy; each one is a regex sweep per scan. */
export const MAX_CUSTOM_PATTERNS_PER_POLICY = 64;

/**
 * Validate a `customPatterns` request field BEFORE it is stored. A pattern the
 * detector would refuse at runtime (`explainCustomPatternError`: empty, over
 * the source cap, or not compiling) is rejected here with the same reason, so
 * an admin learns at save time rather than seeing a silently `degraded` scan.
 * `undefined` means "field absent" and is passed through untouched.
 */
export function parseCustomPatternsInput(
  input: unknown,
): { patterns?: IPiiCustomPattern[]; error?: string } {
  if (input === undefined) return {};
  if (!Array.isArray(input)) return { error: 'customPatterns must be an array' };
  if (input.length > MAX_CUSTOM_PATTERNS_PER_POLICY) {
    return { error: `customPatterns: at most ${MAX_CUSTOM_PATTERNS_PER_POLICY} entries are allowed` };
  }
  const out: IPiiCustomPattern[] = [];
  for (const [index, raw] of input.entries()) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { error: `customPatterns[${index}] must be an object` };
    }
    const candidate = raw as Partial<IPiiCustomPattern>;
    if (typeof candidate.pattern !== 'string') {
      return { error: `customPatterns[${index}].pattern must be a string` };
    }
    if (candidate.flags !== undefined && typeof candidate.flags !== 'string') {
      return { error: `customPatterns[${index}].flags must be a string` };
    }
    const why = explainCustomPatternError({ pattern: candidate.pattern, flags: candidate.flags });
    if (why) return { error: `customPatterns[${index}]: ${why}` };
    out.push(raw as IPiiCustomPattern);
  }
  return { patterns: out };
}

/**
 * Validate a `detection` request field. Only the two operator-facing knobs
 * are accepted: `minConfidence` (0–1) and `contextBoost`. The pipeline's
 * other settings (`mode`, `ner`) have no API yet, so an unknown key is an
 * error rather than a field that is silently dropped. `undefined` means
 * "field absent" and is passed through untouched.
 */
export function parseDetectionInput(
  input: unknown,
): { detection?: Pick<PiiDetectionConfig, 'minConfidence' | 'contextBoost'>; error?: string } {
  if (input === undefined) return {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: 'detection must be an object' };
  }
  const raw = input as Record<string, unknown>;
  const unknownKey = Object.keys(raw).find((key) => key !== 'minConfidence' && key !== 'contextBoost');
  if (unknownKey) return { error: `detection.${unknownKey} is not supported (use minConfidence, contextBoost)` };
  const detection: Pick<PiiDetectionConfig, 'minConfidence' | 'contextBoost'> = {};
  if (raw.minConfidence !== undefined) {
    if (typeof raw.minConfidence !== 'number' || !Number.isFinite(raw.minConfidence) || raw.minConfidence < 0 || raw.minConfidence > 1) {
      return { error: 'detection.minConfidence must be a number between 0 and 1' };
    }
    detection.minConfidence = raw.minConfidence;
  }
  if (raw.contextBoost !== undefined) {
    if (typeof raw.contextBoost !== 'boolean') return { error: 'detection.contextBoost must be a boolean' };
    detection.contextBoost = raw.contextBoost;
  }
  return { detection };
}

export async function createPiiPolicy(
  tenantDbName: string,
  tenantId: string,
  createdBy: string,
  input: CreatePiiPolicyInput,
): Promise<PiiServicePolicyView> {
  return runWithTenantScope(tenantDbName, async (db) => {

    const key = await generateUniqueKey(tenantDbName, input.projectId, input.name);

    const record = await db.createPiiPolicy({
      tenantId,
      projectId: input.projectId,
      key,
      name: input.name,
      description: input.description,
      defaultAction: input.defaultAction,
      engine: input.engine ?? DEFAULT_PII_ENGINE,
      categories: input.categories,
      customPatterns: input.customPatterns ?? [],
      languages: input.languages ?? [],
      enabled: input.enabled ?? true,
      metadata: input.metadata ?? {},
      ...(input.detection ? { detection: input.detection } : {}),
      createdBy,
    });

    return serializePiiPolicy(record);
  });
}

export async function updatePiiPolicy(
  tenantDbName: string,
  id: string,
  updatedBy: string,
  input: UpdatePiiPolicyInput,
): Promise<PiiServicePolicyView | null> {
  return runWithTenantScope(tenantDbName, async (db) => {
    // `detection` is merged, not replaced: a client that sends only
    // `minConfidence` must not wipe a stored `mode`/`ner` it never saw.
    let detection = input.detection;
    if (detection) {
      const existing = await db.findPiiPolicyById(id);
      if (!existing) return null;
      detection = { ...existing.detection, ...detection };
    }
    const updated = await db.updatePiiPolicy(id, { ...input, ...(detection ? { detection } : {}), updatedBy });
    if (!updated) return null;
    return serializePiiPolicy(updated);
  });
}

export async function deletePiiPolicy(tenantDbName: string, id: string): Promise<boolean> {
  return runWithTenantScope(tenantDbName, async (db) => {
    return db.deletePiiPolicy(id);
  });
}

export async function getPiiPolicy(
  tenantDbName: string,
  id: string,
): Promise<PiiServicePolicyView | null> {
  return runWithTenantScope(tenantDbName, async (db) => {
    const record = await db.findPiiPolicyById(id);
    if (!record) return null;
    return serializePiiPolicy(record);
  });
}

export async function getPiiPolicyByKey(
  tenantDbName: string,
  key: string,
  /** string = that project's row; `null` = the tenant-wide row only; `undefined` = any project. */
  projectId?: string | null,
): Promise<PiiServicePolicyView | null> {
  return runWithTenantScope(tenantDbName, async (db) => {
    const record = await db.findPiiPolicyByKey(key, projectId);
    if (!record) return null;
    return serializePiiPolicy(record);
  });
}

export async function listPiiPolicies(
  tenantDbName: string,
  filters?: { projectId?: string; enabled?: boolean; search?: string },
): Promise<PiiServicePolicyView[]> {
  return runWithTenantScope(tenantDbName, async (db) => {
    const records = await db.listPiiPolicies(filters);
    return records.map(serializePiiPolicy);
  });
}

// ── Catalog helpers (for UI/API) ──────────────────────────────────────────

export type { CategoryCatalogEntry } from './types';

/**
 * Return the catalog in the requested locale. If `languages` is given, only
 * categories matching that language set are returned. `engine` picks which
 * catalog: the regex engine's locale-aware `PII_CATEGORIES`, or the
 * cognipeer engine's own (English-only, different id vocabulary — see
 * `PiiEngine`'s doc comment) `COGNIPEER_PII_CATEGORIES`.
 */
export function getCategoryCatalog(
  locale: PiiLanguage = 'en',
  languages?: PiiLanguage[],
  engine: PiiEngine = 'regex',
): CategoryCatalogEntry[] {
  if (engine === 'cognipeer') return COGNIPEER_PII_CATEGORIES.filter(matchesLanguages(languages));
  const list = filterCategoriesByLanguages(languages);
  return list.map((c) => ({
    id: c.id,
    label: categoryLabel(c, locale),
    description: categoryDescription(c, locale),
    languages: c.languages,
    severity: c.severity,
    defaultEnabled: c.defaultEnabled,
    patternBased: Boolean(c.pattern),
  }));
}

// ── Detect / Redact / Mask (stateless) ────────────────────────────────────

/**
 * The detection step behind every entry point below — the stateless
 * detect/redact/mask/tokenize calls and `scanWithPolicy`, for either engine:
 * run whichever engine is requested and normalise the result to
 * `{findings, degraded}`, so `applyPiiAction` stays identical for both.
 * `detection` is absent on stateless input and on every pre-v2 policy, so
 * `detectAsync` takes its `mode: 'pattern'` fast path, which is exactly
 * `detect()`'s output (see `detectAsync`'s doc).
 */
async function runDetection(
  text: string,
  engine: PiiEngine,
  options: DetectorConfig,
  action: PiiAction,
): Promise<{ findings: PiiFinding[]; degraded: string[] }> {
  if (engine === 'cognipeer') {
    return scanWithCognipeer(
      text,
      {
        categories: options.categories,
        customPatterns: options.customPatterns,
        languages: options.languages,
        locale: options.locale,
        detection: options.detection,
      },
      action,
    );
  }
  return detectAsync(
    text,
    {
      categories: options.categories,
      customPatterns: options.customPatterns,
      languages: options.languages,
      locale: options.locale ?? 'en',
      detection: options.detection,
    },
    action,
  );
}

/** Apply `action` to detected findings: stitch the output text (or tokenize
 *  it, returning the vault) and, for 'block', stamp every finding blocking. */
function applyPiiAction(
  text: string,
  findings: PiiFinding[],
  action: PiiAction,
): { findings: PiiFinding[]; outputText: string; hasBlocking: boolean; vault?: PiiVault } {
  if (action === 'tokenize') return { ...tokenize(text, findings), hasBlocking: false };
  const out = action === 'block' ? findings.map((f) => ({ ...f, block: true })) : findings;
  return {
    findings: out,
    outputText: action === 'detect' || action === 'block' ? text : applyReplacements(text, findings),
    hasBlocking: out.some((f) => f.block),
  };
}

async function scanStateless(input: DetectInput, action: PiiAction): Promise<PiiScanResult> {
  // No engine named = an internal caller (log redaction, the Flows PII node):
  // it keeps the regex engine. The ad-hoc API routes pass DEFAULT_PII_ENGINE.
  const detected = await runDetection(input.text, input.engine ?? UNSPECIFIED_PII_ENGINE, input, action);
  const { findings, outputText, hasBlocking, vault } = applyPiiAction(input.text, detected.findings, action);
  return {
    inputLength: input.text.length,
    findings,
    outputText,
    hasBlocking,
    action,
    languages: input.languages ?? ['global'],
    ...(vault ? { vault } : {}),
    ...(detected.degraded.length > 0 ? { degraded: detected.degraded } : {}),
  };
}

export async function detectPii(input: DetectInput): Promise<PiiScanResult> {
  return scanStateless(input, 'detect');
}

export async function redactPii(input: RedactInput): Promise<PiiScanResult> {
  return scanStateless(input, input.action === 'mask' ? 'mask' : 'redact');
}

export async function maskPii(input: DetectInput): Promise<PiiScanResult> {
  return redactPii({ ...input, action: 'mask' });
}

// ── Tokenize / Detokenize (reversible masking) ────────────────────────────

/**
 * Replace detected PII with reversible tokens (e.g. `[EMAIL_1]`) and return a
 * `vault` for restoring the originals later. Stateless: the vault is returned
 * to the caller and never persisted. Typical use is a round-trip around an LLM
 * call — tokenize the prompt, send it to the model, then `detokenizePii` the
 * model's response with the same vault.
 */
export async function tokenizePii(input: TokenizeInput): Promise<PiiScanResult & { vault: PiiVault }> {
  const result = await scanStateless(input, 'tokenize');
  return { ...result, vault: result.vault ?? {} };
}

/**
 * Reverse a prior tokenize call: replace each token in `input.text` with its
 * original value from the vault. Tokens absent from the vault are left as-is.
 */
export function detokenizePii(input: DetokenizeInput): { outputText: string } {
  return { outputText: detokenize(input.text, input.vault) };
}

// ── Scan with a stored policy ─────────────────────────────────────────────

export async function scanWithPolicy(params: {
  tenantDbName: string;
  policyKey: string;
  projectId?: string;
  text: string;
  /** Override the policy's defaultAction for this call only. */
  actionOverride?: PiiAction;
  /** Override the response locale. Defaults to 'en'. */
  locale?: PiiLanguage;
}): Promise<PiiScanResult & { policyId: string; policyKey: string; policyName: string }> {
  return runWithTenantScope(params.tenantDbName, async (db) => {
    const policy = await db.findPiiPolicyByKey(params.policyKey, params.projectId);
    if (!policy) {
      throw new Error(`PII policy with key "${params.policyKey}" not found`);
    }
    // Fail OPEN when the PII service is switched off for the tenant: the text
    // comes back unchanged, exactly as for a disabled policy.
    if (!policy.enabled || await safetyCheckSkipped({ tenantDbName: params.tenantDbName }, 'pii', { policyKey: params.policyKey })) {
      return {
        inputLength: params.text.length,
        findings: [],
        outputText: params.text,
        hasBlocking: false,
        action: policy.defaultAction,
        languages: policy.languages ?? [],
        policyId: String(policy._id),
        policyKey: policy.key,
        policyName: policy.name,
      };
    }

    const action: PiiAction = params.actionOverride ?? policy.defaultAction;
    const detected = await runDetection(
      params.text,
      policy.engine ?? STORED_PII_ENGINE_FALLBACK,
      {
        categories: policy.categories,
        customPatterns: policy.customPatterns,
        languages: policy.languages,
        locale: params.locale,
        detection: policy.detection,
      },
      action,
    );
    const { findings, outputText, hasBlocking, vault } = applyPiiAction(params.text, detected.findings, action);
    return {
      inputLength: params.text.length,
      findings,
      outputText,
      hasBlocking,
      action,
      languages: policy.languages ?? [],
      ...(vault ? { vault } : {}),
      policyId: String(policy._id),
      policyKey: policy.key,
      policyName: policy.name,
      ...(detected.degraded.length > 0 ? { degraded: detected.degraded } : {}),
    };
  });
}

/**
 * A stored policy loaded ONCE, for a caller that scans many texts under it (the
 * reversible round trip scans every message of a model call). `null` when the
 * policy is disabled or the tenant's PII service is switched off, which pass
 * text through unchanged exactly as `scanWithPolicy` does. A missing policy
 * throws: a caller configured to protect must not silently stop protecting.
 */
export async function loadPolicyScanner(params: {
  tenantDbName: string;
  policyKey: string;
  projectId?: string;
}): Promise<{ policyKey: string; version: string; scan: (text: string) => Promise<PiiFinding[]> } | null> {
  return runWithTenantScope(params.tenantDbName, async (db) => {
    const policy = await db.findPiiPolicyByKey(params.policyKey, params.projectId);
    if (!policy) {
      throw new Error(`PII policy with key "${params.policyKey}" not found`);
    }
    if (!policy.enabled || await safetyCheckSkipped({ tenantDbName: params.tenantDbName }, 'pii', { policyKey: params.policyKey })) {
      return null;
    }
    const updatedAt = policy.updatedAt ? new Date(policy.updatedAt).getTime() : 0;
    return {
      policyKey: policy.key,
      version: `${policy.key}@${updatedAt}`,
      scan: async (text) => {
        const detected = await runDetection(
          text,
          policy.engine ?? STORED_PII_ENGINE_FALLBACK,
          {
            categories: policy.categories,
            customPatterns: policy.customPatterns,
            languages: policy.languages,
            detection: policy.detection,
          },
          'detect',
        );
        return detected.findings;
      },
    };
  });
}

export type { PiiFinding, PiiScanResult, PiiVault };
export { PII_CATEGORIES, PII_CATEGORIES_BY_ID };
export type { PiiCategoryDefinition };
