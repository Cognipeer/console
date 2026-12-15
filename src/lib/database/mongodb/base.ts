/**
 * MongoDB Provider – Base class
 *
 * Holds connection state, collection-name constants, and shared helper methods.
 * Domain-specific operations are added via mixins (see sibling files).
 */

import { createLogger } from '@/lib/core/logger';
import { Db, MongoClient, type MongoClientOptions } from 'mongodb';
import { AsyncLocalStorage } from 'node:async_hooks';
import { handleTenantScopeMismatch, warnGlobalTenantFallback } from '../tenantScopeGuard';
import { assertTenantOpen } from '../tenantClosure';
import { tenantWriteGate } from './tenantWriteGate';
import { ensureMainDbIndexes, ensureTenantDbIndexes } from './indexManifest';
import { isValidMongoId } from '../ids';
import { assertTenantScopeOpen } from '@/lib/core/queue/jobTenantScope';
import type { OwnedResourceListFilter } from '../provider/types.domain';

export const logger = createLogger('mongodb');

// ── Collection-name constants ────────────────────────────────────────────

export const COLLECTIONS = {
  canvases: 'canvases',
  canvasVersions: 'canvas_versions',
  canvasLinks: 'canvas_links',
  canvasShares: 'canvas_shares',
  tenantUserDirectory: 'tenant_user_directory',
  auditLogs: 'audit_logs',
  providers: 'providers',
  vectorIndexes: 'vector_indexes',
  vectorQueryLogs: 'vector_query_logs',
  fileBuckets: 'file_buckets',
  files: 'files',
  prompts: 'prompts',
  promptVersions: 'prompt_versions',
  promptComments: 'prompt_comments',
  quotaPolicies: 'quota_policies',
  rateLimits: 'rate_limits',
  projects: 'projects',
  vectorCounters: 'vector_counters',
  vectorMigrations: 'vector_migrations',
  vectorMigrationLogs: 'vector_migration_logs',
  agentTracingThreads: 'agent_tracing_threads',
  agentTracingSessions: 'agent_tracing_sessions',
  agentTracingEvents: 'agent_tracing_events',
  agentTracingDaily: 'agent_tracing_daily',
  inferenceServers: 'inference_servers',
  inferenceServerMetrics: 'inference_server_metrics',
  guardrails: 'guardrails',
  guardrailEvalLogs: 'guardrail_evaluation_logs',
  guardrailWordLists: 'guardrail_word_lists',
  evaluationTargets: 'evaluation_targets',
  evaluationDatasets: 'evaluation_datasets',
  evaluationDatasetItems: 'evaluation_dataset_items',
  evaluationSuites: 'evaluation_suites',
  evaluationRuns: 'evaluation_runs',
  redTeamCampaigns: 'redteam_campaigns',
  redTeamRuns: 'redteam_runs',
  redTeamRunAttempts: 'redteam_run_attempts',
  redTeamCustomProbes: 'redteam_custom_probes',
  analysisDefinitions: 'analysis_definitions',
  analysisConversations: 'analysis_conversations',
  analysisRuns: 'analysis_runs',
  analysisResults: 'analysis_results',
  piiPolicies: 'pii_policies',
  piiScanLogs: 'pii_scan_logs',
  alertRules: 'alert_rules',
  alertEvents: 'alert_events',
  alertDeliveries: 'alert_deliveries',
  alertStates: 'alert_states',
  schedulerClaims: 'scheduler_claims',
  agentTriggers: 'agent_triggers',
  agentTriggerDeliveries: 'agent_trigger_deliveries',
  prescriptionReports: 'prescription_reports',
  incidents: 'incidents',
  ragModules: 'rag_modules',
  ragDocuments: 'rag_documents',
  ragChunks: 'rag_chunks',
  ragQueryLogs: 'rag_query_logs',
  ragReindexRuns: 'rag_reindex_runs',
  // Knowledge Engine access control (folders, permissions, identity directories)
  ragFolders: 'rag_folders',
  ragAclEntries: 'rag_acl_entries',
  ragIdentityDomains: 'rag_identity_domains',
  ragIdentityUsers: 'rag_identity_users',
  ragIdentityLinks: 'rag_identity_links',
  rerankers: 'rerankers',
  rerankerRunLogs: 'reranker_run_logs',
  websearchRunLogs: 'websearch_run_logs',
  websearchInstances: 'websearch_instances',
  memoryStores: 'memory_stores',
  memoryItems: 'memory_items',
  configGroups: 'config_groups',
  configItems: 'config_items',
  configAuditLogs: 'config_audit_logs',
  mcpServers: 'mcp_servers',
  mcpRequestLogs: 'mcp_request_logs',
  mcpAuditLogs: 'mcp_audit_logs',
  mcpHubs: 'mcp_hubs',
  tools: 'tools',
  toolRequestLogs: 'tool_request_logs',
  agents: 'agents',
  agentVersions: 'agent_versions',
  agentConversations: 'agent_conversations',
  agentConversationMessages: 'agent_conversation_messages',
  agentConversationStates: 'agent_conversation_states',
  agentSessionEvents: 'agent_session_events',
  agentPendingActions: 'agent_pending_actions',
  agentMessageFeedback: 'agent_message_feedback',
  webhookEndpoints: 'webhook_endpoints',
  webhookDeliveries: 'webhook_deliveries',
  agentSkills: 'agent_skills',
  tenants: 'tenants',
  users: 'users',
  apiTokens: 'api_tokens',
  models: 'models',
  modelUsageLogs: 'model_usage_logs',
  usageDaily: 'usage_daily',
  entityMetrics: 'entity_metrics',
  externalModelPricing: 'external_model_pricing',
  browsers: 'browsers',
  browserSessions: 'browser_sessions',
  browserSessionEvents: 'browser_session_events',
  browserFlows: 'browser_flows',
  browserFlowRuns: 'browser_flow_runs',
  crawlers: 'crawlers',
  crawlJobs: 'crawl_jobs',
  crawlResults: 'crawl_results',
  ocrJobs: 'ocr_jobs',
  ocrJobItems: 'ocr_job_items',
  batchJobs: 'batch_jobs',
  batchJobItems: 'batch_job_items',
  agentRuns: 'agent_runs',
  agentRunLocks: 'agent_run_locks',
  agentRunCheckpoints: 'agent_run_checkpoints',
  agentRunCheckpointSegments: 'agent_run_checkpoint_segments',
  realtimeModels: 'realtime_models',
  realtimeSessions: 'realtime_sessions',
  // ── Project membership & future groups ──────────────────────────────
  userProjects: 'user_projects',
  groups: 'groups',
  groupMembers: 'group_members',
  groupProjects: 'group_projects',
  // ── Cluster (main database) ────────────────────────────────────────
  nodes: 'nodes',
  instanceAssignments: 'instance_assignments',
  // ── Signup gating (main database) ──────────────────────────────────
  betaAccessCodes: 'beta_access_codes',
  // ── Plan limits usage (main database) ──────────────────────────────
  planUsageMonthly: 'plan_usage_monthly',
  planLimitEvents: 'plan_limit_events',
  planUsagePeaks: 'plan_usage_peaks',
  // ── Device Center (tenant database) ───────────────────────────────────
  gpuHosts: 'gpu_hosts',
  gpuSlices: 'gpu_slices',
  llmDeployments: 'llm_deployments',
  deviceCenterCommands: 'gpu_fleet_commands',
  deviceCenterEvents: 'gpu_fleet_events',
  deviceCenterSettings: 'gpu_fleet_settings',
  gpuHostMetrics: 'gpu_host_metrics',
  llmPools: 'llm_pools',
} as const;

// ── Base class ───────────────────────────────────────────────────────────

/**
 * Escape regex metacharacters so a caller-supplied string can be embedded in
 * a `new RegExp(...)` filter without being interpreted as a pattern (used to
 * avoid ReDoS from unescaped user input reaching MongoDB `$regex` queries).
 * Exported standalone so mixins that build filters outside the class body
 * (e.g. free functions) can reuse the same logic as `MongoDBProviderBase.escapeRegex`.
 */
export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The condition that picks which agent-owned records a list returns (`OwnedResourceListFilter`, the same rules as the
 * SQLite `ownedResourceClause`); null when the list returns every record. `owner: null` also matches a record stored
 * without the field. Goes into an `$and`, so it never clashes with a search `$or`.
 */
export function ownedResourceCondition(filter?: OwnedResourceListFilter): Record<string, unknown> | null {
  const agentId = filter?.ownerAgentId;
  if (agentId) {
    return filter?.owned === 'include'
      ? { $or: [{ owner: null }, { 'owner.agentId': agentId }] }
      : { 'owner.agentId': agentId };
  }
  // A person's own records (`IPersonResourceOwner`).
  const userId = filter?.ownerUserId;
  if (userId) {
    const mine = { 'owner.kind': 'person', 'owner.userId': userId };
    return filter?.owned === 'include' ? { $or: [{ owner: null }, mine] } : mine;
  }
  if (filter?.owned === 'include') return null;
  return filter?.owned === 'only' ? { owner: { $ne: null } } : { owner: null };
}

export class MongoDBProviderBase {
  protected client: MongoClient | null = null;
  protected mainDb: Db | null = null;
  protected tenantDb: Db | null = null;
  private readonly tenantContext = new AsyncLocalStorage<Db>();
  private readonly tenantNameContext = new AsyncLocalStorage<string>();
  /** Tenant of the enclosing `runWithTenant` scope; never set by `switchToTenant`'s `enterWith`. */
  private readonly tenantRunScope = new AsyncLocalStorage<string>();
  protected readonly uri: string;
  protected readonly mainDbName: string;
  protected readonly clientOptions?: MongoClientOptions;
  /**
   * On-prem single-database mode: tenant operations bind to the main DB
   * instead of a separate `tenant_{slug}` database. See `switchToTenant` /
   * `runWithTenant`. Collection names never collide between `MAIN_DB_INDEXES`
   * and `TENANT_DB_INDEXES` (indexManifest.ts), so this is safe as long as
   * there is exactly one tenant — enforced in `TenantMixin.createTenant`.
   */
  protected readonly singleDatabase: boolean;

  constructor(
    uri: string,
    mainDbName: string = 'console_main',
    clientOptions?: MongoClientOptions,
    singleDatabase: boolean = false,
  ) {
    this.uri = uri;
    this.mainDbName = mainDbName;
    this.clientOptions = clientOptions;
    this.singleDatabase = singleDatabase;
  }

  // ── Connection lifecycle ─────────────────────────────────────────────

  async connect(): Promise<void> {
    if (this.client) {
      return;
    }

    try {
      this.client = new MongoClient(this.uri, this.clientOptions);
      await this.client.connect();
      this.mainDb = this.client.db(this.mainDbName);
      // Ensure control-plane indexes once per process. Non-blocking: a slow or
      // failing index build must never hold up connection readiness.
      void ensureMainDbIndexes(this.mainDb, this.mainDbName);
    } catch (error) {
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    if (this.client) {
      await this.client.close();
      this.client = null;
      this.mainDb = null;
      this.tenantDb = null;
      this.tenantContext.disable();
    }
  }

  /**
   * Get the underlying MongoClient for health checks / diagnostics.
   */
  getClient(): MongoClient | null {
    return this.client;
  }

  /** Round trip to the server (`ping` on the admin database). */
  async ping(): Promise<void> {
    if (!this.client) throw new Error('No client');
    await this.client.db('admin').command({ ping: 1 });
  }

  isValidId(id: unknown): id is string {
    return isValidMongoId(id);
  }

  async switchToTenant(tenantDbName: string): Promise<void> {
    if (!this.client) {
      throw new Error('Database client not connected. Call connect() first.');
    }
    // Inside a queue job, a suspended tenant's database stays shut (jobTenantScope.ts).
    assertTenantScopeOpen(tenantDbName);
    // Inside a runWithTenant scope the scope's handle serves every query, so a
    // switch to another tenant would not take effect for this caller.
    const scopeTenant = this.tenantRunScope.getStore();
    if (scopeTenant !== undefined && scopeTenant !== tenantDbName) {
      handleTenantScopeMismatch(scopeTenant, tenantDbName);
    }
    // A closed tenant's database is never bound (a write would re-create it): see ../tenantClosure.
    assertTenantOpen(tenantDbName);
    // Single-database mode: the tenant handle IS the main DB. `tenantDbName`
    // is kept only as the logical label (assertTenantContext, audit/logging) —
    // it no longer names a distinct physical database.
    const tenantDb = this.singleDatabase ? this.getMainDb() : this.client.db(tenantDbName);
    // First touch of this tenant DB in this process ensures its indexes once,
    // in the background. Memoized per process, so this is a cheap Set check on
    // every subsequent request — no per-request index work.
    void ensureTenantDbIndexes(tenantDb, tenantDbName);
    this.tenantDb = tenantDb;
    this.tenantContext.enterWith(tenantDb);
    this.tenantNameContext.enterWith(tenantDbName);
  }

  /**
   * Run `fn` with the tenant DB bound for its entire (sync + async) execution
   * via a real AsyncLocalStorage scope. `switchToTenant` uses `enterWith`,
   * whose binding does NOT propagate to the caller's continuation after an
   * `await` — so a caller that does not establish a tenant scope at request
   * top falls back to the process-global `this.tenantDb`, which a concurrent
   * request for another tenant can overwrite (cross-tenant data leakage).
   * `runWithTenant` is immune to both problems.
   */
  async runWithTenant<T>(
    tenantDbName: string,
    fn: () => T | Promise<T>,
  ): Promise<T> {
    if (!this.client) {
      throw new Error('Database client not connected. Call connect() first.');
    }
    assertTenantScopeOpen(tenantDbName);
    assertTenantOpen(tenantDbName);
    // See switchToTenant: single-database mode binds the main DB handle.
    const tenantDb = this.singleDatabase ? this.getMainDb() : this.client.db(tenantDbName);
    void ensureTenantDbIndexes(tenantDb, tenantDbName);
    return this.tenantContext.run(tenantDb, () =>
      this.tenantNameContext.run(tenantDbName, () =>
        this.tenantRunScope.run(tenantDbName, () => fn()),
      ),
    );
  }

  /**
   * Name of the tenant DB currently bound to this request context.
   * Returns `null` when no tenant is active (request hasn't called switchToTenant).
   */
  getCurrentTenantDbName(): string | null {
    return this.tenantNameContext.getStore() ?? null;
  }

  /**
   * Defense-in-depth guard: throws if the caller's expected tenant does not
   * match the currently bound tenant.
   */
  assertTenantContext(expectedTenantDbName: string): void {
    const active = this.tenantNameContext.getStore();
    if (!active) {
      throw new Error(
        `Tenant context not initialized (expected ${expectedTenantDbName}).`,
      );
    }
    if (active !== expectedTenantDbName) {
      throw new Error(
        `Tenant context mismatch: active=${active}, expected=${expectedTenantDbName}. Refusing to operate on the wrong tenant.`,
      );
    }
  }

  // ── Protected helpers ────────────────────────────────────────────────

  protected getMainDb(): Db {
    if (!this.mainDb) {
      throw new Error('Main database not connected. Call connect() first.');
    }
    return this.mainDb;
  }

  protected getTenantDb(): Db {
    const scoped = this.tenantContext.getStore();
    if (scoped) return this.writeGated(scoped);
    if (!this.tenantDb) {
      throw new Error('Tenant database not set. Call switchToTenant() first.');
    }
    // Falling back to the process-global handle: the caller never established
    // a `runWithTenant`/`runWithTenantScope` scope, so under concurrent
    // multi-tenant load this query can hit whatever tenant another request
    // last bound. Surface it (rate-limited) so stragglers show up in logs;
    // TENANT_SCOPE_STRICT=1 turns it into a hard error for dev/CI.
    warnGlobalTenantFallback(this.tenantDb.databaseName);
    return this.writeGated(this.tenantDb);
  }

  /**
   * Every tenant query gets its handle here, so every tenant write goes through the view handed out here
   * (./tenantWriteGate): each write checks, when it runs, that the tenant is not closed (../tenantClosure). A handle or
   * collection kept from before the closure is refused too.
   */
  private writeGated(db: Db): Db {
    const name = this.singleDatabase ? this.tenantNameContext.getStore() : db.databaseName;
    return name === undefined ? db : tenantWriteGate(db, name);
  }

  protected normalizeEmail(email: string): string {
    return email.trim().toLowerCase();
  }

  protected escapeRegex(value: string): string {
    return escapeRegex(value);
  }

  protected buildProjectScopeFilter(
    projectId?: string,
  ): Record<string, unknown> {
    if (typeof projectId === 'string' && projectId.trim().length > 0) {
      return { projectId: projectId.trim() };
    }

    return {
      $or: [{ projectId: { $exists: false } }, { projectId: null }],
    };
  }

  protected normalizeThreadId(value: unknown): string | undefined {
    if (typeof value !== 'string') {
      return undefined;
    }

    const normalized = value.trim();
    return normalized.length > 0 ? normalized : undefined;
  }

  protected normalizeStringArray(value: unknown): string[] {
    if (!Array.isArray(value)) {
      return [];
    }

    const flattened = value.flatMap((item) =>
      Array.isArray(item) ? item : [item],
    );

    return [
      ...new Set(
        flattened
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim())
          .filter(Boolean),
      ),
    ];
  }
}
