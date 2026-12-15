/**
 * Public types for the standalone PII service.
 */

import type {
  IPiiPolicy,
  IPiiCustomPattern,
  PiiAction,
  PiiDetectionConfig,
  PiiEngine,
  PiiLanguage,
} from '@/lib/database';
import type { PiiSeverity } from './categories';

export type { PiiAction, PiiEngine, PiiLanguage, IPiiCustomPattern };

/**
 * The engine a NEW policy or an ad-hoc API scan uses when the caller names none:
 * the bundled `@cognipeer/pii` package. The routes pass it explicitly. A STORED
 * policy with no `engine` is a different case and stays 'regex'
 * (`STORED_PII_ENGINE_FALLBACK`): it was created before the field existed, by
 * the regex engine, and its categories were picked from that engine's catalog.
 */
export const DEFAULT_PII_ENGINE: PiiEngine = 'cognipeer';

/** What a stored policy without an `engine` field runs: see `DEFAULT_PII_ENGINE`. */
export const STORED_PII_ENGINE_FALLBACK: PiiEngine = 'regex';

/**
 * What a stateless scan runs when its caller names no engine and has no policy:
 * internal callers such as log redaction and the Flows PII node. They keep the
 * regex engine, so their behaviour does not change with the default above.
 */
export const UNSPECIFIED_PII_ENGINE: PiiEngine = 'regex';

/** Every engine an API body may name, the default first. */
export const PII_ENGINES: readonly PiiEngine[] = ['cognipeer', 'regex'];

export function isPiiEngine(value: unknown): value is PiiEngine {
  return typeof value === 'string' && (PII_ENGINES as readonly string[]).includes(value);
}

/** A single occurrence of PII in scanned text. */
export interface PiiFinding {
  /** Category id (built-in id or custom pattern's `categoryId`). */
  category: string;
  /** Whether this came from a custom pattern. */
  source: 'builtin' | 'custom';
  /** Severity for this finding. */
  severity: PiiSeverity;
  /** The matched value (verbatim from input). */
  value: string;
  /** Zero-based start offset in the input text. */
  start: number;
  /** Exclusive end offset. */
  end: number;
  /** Display label (locale-aware). */
  label: string;
  /** Locale-aware message describing the detection. */
  message: string;
  /** Action applied to this finding (detect / redact / mask / block). */
  action: PiiAction;
  /** Whether this finding should block in caller policy semantics. */
  block: boolean;
  /** Suggested replacement when redacting/masking. Always present so the caller
   *  can stitch the output with a single pass even in detect-only mode. */
  replacement: string;

  // ── PII v2 (additive — undefined on any pre-v2 caller/test) ──────────────
  /**
   * 0–1 confidence, this category's `baseScore` plus a context-word boost
   * (see `confidence.ts`), or the noisy-OR of multiple detectors agreeing on
   * the same span (`detectAsync`'s fusion). NOT used to filter `detect()`'s
   * output unless a policy sets `detection.minConfidence > 0` — its absence
   * of effect on the default path is what keeps every pre-v2 policy's
   * findings identical to before this field existed.
   */
  confidence?: number;
  /** Which layer raised this finding. `detect()` (sync, pattern-only) always reports 'pattern'; `detectAsync` can also report 'dictionary' or 'ner'. */
  detector?: 'pattern' | 'dictionary' | 'ner';
  /** Short human-readable reasons (context word matched, sequence pattern, checksum) — the confidence number's audit trail. */
  evidence?: string[];
}

/** A single vault entry: maps a token back to its original value. */
export interface PiiVaultEntry {
  /** Original (pre-tokenization) value. */
  value: string;
  /** Category id the value was detected as. */
  category: string;
}

/**
 * Token → original-value mapping returned by tokenize operations. Hold onto
 * this and pass it back to `detokenize` to restore the original text (e.g.
 * after a round-trip through an LLM). Keys are tokens like `[EMAIL_1]`.
 */
export type PiiVault = Record<string, PiiVaultEntry>;

/** Result returned to API consumers (text-shaped). */
export interface PiiScanResult {
  /** Input text length (characters). */
  inputLength: number;
  /** Findings sorted by start offset. */
  findings: PiiFinding[];
  /** Output text after applying findings' replacements (only when action != detect). */
  outputText: string;
  /** Whether any finding has `block === true`. */
  hasBlocking: boolean;
  /** The action that was applied (echo of input/policy). */
  action: PiiAction;
  /** Languages used for the scan. */
  languages: PiiLanguage[];
  /** Token → original-value vault. Present only when action === 'tokenize'. */
  vault?: PiiVault;
  /** PII v2: present (non-empty) only when `detectAsync` ran and something didn't complete as requested — a NER model unavailable, a window timing out, input clipped. Absent on the `detect()` (pattern-only) path. */
  degraded?: string[];
}

export interface PiiServicePolicyView extends Omit<IPiiPolicy, '_id'> {
  id: string;
}

/** One category as shown to an operator — the shape both engines' catalogs
 *  (`services/pii/categories.ts`'s `PII_CATEGORIES` and
 *  `cognipeerCategories.ts`'s `COGNIPEER_PII_CATEGORIES`) are normalised
 *  into, so the UI (`PiiPolicyEditor`) never has to know which one it is
 *  rendering. */
export interface CategoryCatalogEntry {
  id: string;
  label: string;
  description: string;
  languages: PiiLanguage[];
  severity: 'low' | 'medium' | 'high';
  defaultEnabled: boolean;
  /**
   * False for categories only the dictionary / NER passes raise (person,
   * organization, location): a pattern-only pass, such as dataset
   * anonymization, cannot find them. Absent on the cognipeer engine's catalog.
   */
  patternBased?: boolean;
}

export interface CreatePiiPolicyInput {
  name: string;
  description?: string;
  projectId?: string;
  defaultAction: PiiAction;
  /** Absent = `DEFAULT_PII_ENGINE` ('cognipeer'). See `PiiEngine`'s own doc comment. */
  engine?: PiiEngine;
  categories: Record<string, boolean>;
  customPatterns?: IPiiCustomPattern[];
  languages?: PiiLanguage[];
  enabled?: boolean;
  metadata?: Record<string, unknown>;
  /** Detection tuning (`minConfidence`, `contextBoost`). On update it is
   *  MERGED into the stored value, so a field the caller leaves out keeps
   *  its stored setting. */
  detection?: PiiDetectionConfig;
}

export type UpdatePiiPolicyInput = Partial<Omit<CreatePiiPolicyInput, 'projectId'>>;

export interface DetectInput {
  text: string;
  /** Categories to enable. If omitted, defaultEnabled set is used. */
  categories?: Record<string, boolean>;
  /** Custom regex patterns (one-off, not persisted). */
  customPatterns?: IPiiCustomPattern[];
  /** Languages to include. Default: ['global']. */
  languages?: PiiLanguage[];
  /** Locale for finding labels/messages. Default: 'en'. */
  locale?: PiiLanguage;
  /** Which detector runs this ad-hoc scan. Absent = `UNSPECIFIED_PII_ENGINE`
   *  ('regex', for internal callers); the ad-hoc API routes always pass one,
   *  `DEFAULT_PII_ENGINE` when the request names none. */
  engine?: PiiEngine;
  /** Same shape as a stored policy's `detection`: lets the test panel try an
   *  unsaved threshold. */
  detection?: PiiDetectionConfig;
}

export interface RedactInput extends DetectInput {
  action?: 'redact' | 'mask';
}

/** Input for the tokenize operation (same detection options as DetectInput). */
export type TokenizeInput = DetectInput;

/** Input for the detokenize operation: tokenized text + the vault to reverse it. */
export interface DetokenizeInput {
  /** Text containing tokens (e.g. an LLM response that echoed `[EMAIL_1]`). */
  text: string;
  /** Vault returned by a prior tokenize call. */
  vault: PiiVault;
}
