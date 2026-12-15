/**
 * Managed-provider credits seam - COMMUNITY (open-source) edition.
 *
 * A hosted deployment can offer "managed" providers: provider records whose
 * upstream belongs to the operator rather than the tenant, and whose calls are
 * paid with credits. Core knows nothing about credits, catalogs or vendors. It
 * asks a registered host (1) whether a provider record is managed, (2) which
 * routes (upstream connections) can serve a managed model or search right now,
 * (3) for the connection behind a route, and (4) to reserve before a managed
 * call, settle with the real usage after it and release the hold when the call
 * fails.
 *
 * A managed record is a stable public face: the route that serves a call is
 * chosen by the host at call time, so the operator can move a model to another
 * upstream without touching tenant records. Routes and connections are
 * operator-side facts and never reach a tenant-readable surface.
 *
 * Without a registered host (community, on-prem, or hosted without the overlay)
 * nothing is managed and every branch that reads this seam is skipped: the cost
 * on the hot path is one null check.
 *
 * Leaf module: no imports, so the overlay can import it at load.
 */

/**
 * `file` and `vector` are storage: never paid with credits (core counts what a tenant stores against its plan storage
 * and never calls `reserve` for them), served by the FIRST live route only (stored data stays on the backend it was
 * written to: there is no failover), and confined to the tenant by core whatever connection the host returns.
 * `stt` is speech to text, paid by the length of the audio; `tts` is text to speech, paid by the characters sent; `ocr`
 * is document reading, paid by the pages.
 */
export type ManagedCallKind = 'chat' | 'embedding' | 'stt' | 'tts' | 'ocr' | 'search' | 'file' | 'vector';

/** The parts of a provider record the host needs to decide whether it is managed (core passes the stored record). */
export interface ManagedProviderRef {
  key?: string;
  driver?: string;
  type?: string;
  settings?: Record<string, unknown>;
  platform?: boolean;
  metadata?: Record<string, unknown> | null;
}

/**
 * One upstream that can serve a managed model (or managed search) right now. Operator-side: never written to a
 * tenant-readable surface (records, responses, usage rows, logs a tenant can read, error messages).
 */
export interface ManagedRoute {
  /** Stable id of the route (circuit-breaker keys, server logs, credit attribution). */
  id: string;
  /** Opaque id of the connection the route uses; routes sharing it share one pooled runtime. */
  connectionId: string;
  /** Provider contract id that serves the route. */
  driver: string;
  /** Upstream model id; undefined = the record's own model id. */
  modelId?: string;
  /** Model settings applied over the record's for this route (shallow merge). */
  settings?: Record<string, unknown>;
  /** Relative share of traffic; default 1. */
  weight?: number;
  /**
   * How the upstream counts the prompt in its usage. `exclusive`: its prompt count leaves out the tokens read from and
   * written to the prompt cache, which come separately (Anthropic-style counts behind an OpenAI-compatible proxy).
   * Handed to the agent-sdk provider (`usageCounting`), which adds them back once where it reads the usage. Undefined
   * = the SDK's own rule.
   */
  usageCounting?: 'inclusive' | 'exclusive';
}

export interface ManagedRouteQuery {
  providerKey: string;
  /** Model key (chat, embedding, stt, tts, ocr); undefined for search and storage. */
  modelKey?: string;
  modelId?: string;
  kind: ManagedCallKind;
}

/** What the runtime of a route is built from. Holds secrets: never log, persist or return it. */
export interface ManagedConnection {
  driver: string;
  settings: Record<string, unknown>;
  credentials: Record<string, unknown>;
}

export interface ManagedCallInfo {
  tenantId: string;
  tenantDbName: string;
  projectId?: string;
  providerKey: string;
  driver: string;
  modelKey?: string;
  modelId?: string;
  kind: ManagedCallKind;
  requestId: string;
  /**
   * chat: estimated prompt tokens + the output cap the request will be sent with;
   * embedding: estimated input tokens; stt: estimated seconds of audio; tts: characters of the text;
   * ocr: estimated pages; search: units (1 basic, 2 advanced).
   */
  estimate: { inputTokens?: number; maxOutputTokens?: number; units?: number; audioSeconds?: number; characters?: number; pages?: number };
  attribution?: { agentKey?: string; runId?: string; route?: string; source?: string; userId?: string };
  /** The managed route that will serve the call (operator-side attribution only). */
  routeId?: string;
}

export interface ManagedUsage {
  /** The whole prompt: uncached + read from the prompt cache + written to it. */
  inputTokens?: number;
  /** The whole completion, reasoning included. */
  outputTokens?: number;
  /** Prompt tokens read from the provider's prompt cache (part of `inputTokens`). */
  cachedInputTokens?: number;
  /** Prompt tokens written to the provider's prompt cache (part of `inputTokens`; informational). */
  cachedWriteTokens?: number;
  /** Reasoning tokens (part of `outputTokens`; informational). */
  reasoningTokens?: number;
  units?: number;
  /** stt: seconds of audio transcribed. */
  audioSeconds?: number;
  /** tts: characters of the text spoken. */
  characters?: number;
  /** ocr: pages read. */
  pages?: number;
  /** True when the counts are the gateway's own estimate, not the provider's report. */
  estimated?: boolean;
}

/** What a call's usage costs in credits, and in USD at the rate of the credits its hold took. */
export interface ManagedCreditQuote {
  credits: number;
  usdPerCredit: number;
  usd: number;
}

/** A managed call to price without reserving anything (see `ManagedCreditsHost.pricer`). */
export interface ManagedPriceQuery {
  providerKey: string;
  /** Model key (chat, embedding, stt, tts, ocr); undefined for search. */
  modelKey?: string;
  modelId?: string;
  kind: 'chat' | 'embedding' | 'stt' | 'tts' | 'ocr' | 'search';
}

/** Usage to price: one call's, or the sum of `calls` calls of one model (each priced at their average; default 1). */
export interface ManagedPriceUsage extends ManagedUsage {
  calls?: number;
}

/**
 * Prices managed usage in credits and USD. Synchronous and pure. Null when the call is not paid with credits here or
 * the credits' USD rate is not known.
 */
export type ManagedCreditPricer = (query: ManagedPriceQuery, usage: ManagedPriceUsage) => ManagedCreditQuote | null;

export interface ManagedCreditLease {
  readonly id: string;
  /** chat only: the highest output token limit this call may be sent with; undefined = no clamp. */
  readonly maxOutputTokens?: number;
  /**
   * chat only: '5m' = the call may only use the provider's 5-minute prompt cache, so a client's longer cache marks are
   * sent without their `ttl`. Undefined = the marks go as the client wrote them.
   */
  readonly promptCacheTtl?: '5m';
  /**
   * What `usage` will be charged, without booking it: the call's recorded cost (usage row, budgets) is this USD, since
   * a credit-paid model has no token price. Synchronous and pure; null when the credits' USD rate is not known.
   * Optional: a host without it leaves the cost to the model's own pricing.
   */
  quote?(usage: ManagedUsage): ManagedCreditQuote | null;
  /** Books the real usage. Idempotent, never throws (the host logs and reconciles). */
  settle(usage: ManagedUsage): Promise<void>;
  /** Returns the hold. Idempotent, never throws. */
  release(reason: 'error' | 'cancelled' | 'no_usage'): Promise<void>;
}

export interface ManagedCreditsHost {
  isManagedProvider(ref: ManagedProviderRef): boolean;
  /**
   * Throws PlanLimitError (insufficient_credits 402, context_over_credit_cap 413,
   * credits_unavailable 503, plan_feature_unavailable 402) to refuse the call.
   */
  reserve(call: ManagedCallInfo): Promise<ManagedCreditLease>;
  /** Routes that can serve this managed model, search or storage now, live ones only. [] = not available right now. */
  listRoutes?(query: ManagedRouteQuery): ManagedRoute[];
  /**
   * The connection behind a route, for a managed record. The only door to operator secrets: null refuses the call.
   */
  resolveConnection?(ref: ManagedProviderRef, connectionId: string): ManagedConnection | null;
  /**
   * Prices this tenant's managed usage without reserving or booking anything, at the rate its next credits would be
   * taken at (the balance is read once, when the pricer is made). For estimates made outside a call: an agent's cost
   * limit and turn cost, trace-derived usage. A call's own cost comes from its lease's `quote`. Null when nothing is
   * paid with credits for this tenant or no rate is known.
   */
  pricer?(tenantId: string): Promise<ManagedCreditPricer | null>;
}

let host: ManagedCreditsHost | null = null;

/** Called once by the overlay at load. A second call replaces the first. */
export function registerManagedCreditsHost(next: ManagedCreditsHost): void {
  host = next;
}

/** The registered host, or null (community edition, on-prem, hosted without the overlay). */
export function getManagedCreditsHost(): ManagedCreditsHost | null {
  return host;
}

/** True when a host is registered and says this provider record is managed. Never throws; fails closed (true) when the host throws. */
export function isManagedProviderRecord(ref: ManagedProviderRef | null | undefined): boolean {
  if (!host || !ref) return false;
  try {
    return host.isManagedProvider(ref) === true;
  } catch (error) {
    // Fail closed: a host that cannot answer is treated as managed, so refusal paths refuse and metered paths fail on reserve.
    console.error('managed-credits: isManagedProvider threw; treating the provider as managed', error);
    return true;
  }
}

/** True when the model's provider is managed (by its key and driver; no record lookup). */
export function isManagedModel(model: { providerKey?: string; providerDriver?: string } | null | undefined): boolean {
  if (!host || !model?.providerKey) return false;
  return isManagedProviderRecord({ key: model.providerKey, driver: model.providerDriver });
}

/** The host's live routes for a managed model, search or storage. Never throws: no host, no method or a throw gives []. */
export function listManagedRoutes(query: ManagedRouteQuery): ManagedRoute[] {
  if (!host?.listRoutes) return [];
  try {
    const routes = host.listRoutes(query);
    return Array.isArray(routes) ? routes.filter((route) => Boolean(route?.id && route.connectionId && route.driver)) : [];
  } catch (error) {
    console.error('managed-credits: listRoutes threw; no route is available', error instanceof Error ? error.message : String(error));
    return [];
  }
}

/**
 * The host's pricer for a tenant, or null (no host, no `pricer`, nothing paid with credits, no known rate, a throw).
 * Never throws, and neither does the pricer it returns: a pricer that throws or answers a bad USD gives null.
 */
export async function loadManagedCreditPricer(tenantId: string | undefined): Promise<ManagedCreditPricer | null> {
  if (!host?.pricer || !tenantId) return null;
  let pricer: ManagedCreditPricer | null;
  try {
    pricer = await host.pricer(tenantId);
  } catch (error) {
    console.error('managed-credits: pricer threw; managed usage is not priced', error instanceof Error ? error.message : String(error));
    return null;
  }
  if (typeof pricer !== 'function') return null;
  const inner = pricer;
  return (query, usage) => {
    try {
      const quote = inner(query, usage);
      return quote && Number.isFinite(quote.usd) && quote.usd >= 0 ? quote : null;
    } catch {
      return null;
    }
  };
}

/** Tests only. */
export function resetManagedCreditsHostForTests(): void {
  host = null;
}
