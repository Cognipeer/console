import type {
  AgentStatus,
  AgentTracingDailyQuery,
  AgentTracingSessionRollupFields,
  IAgentTracingDailyGroup,
  IAgentTracingDailyRow,
  AgentTracingSessionEventDelta,
  AlertEventStatus,
  BrowserSessionStatus,
  BrowserStatus,
  GuardrailType,
  IAgent,
  IAgentConversation,
  IAgentConversationActivityRow,
  IAgentConversationListItem,
  IAgentConversationSearchHit,
  IAgentConversationMessageHit,
  IAgentConversationMessage,
  IAgentConversationMessageTally,
  IAgentConversationStoredMessage,
  IAgentConversationWithMessages,
  AgentSessionRuntimeStatus,
  IAgentConversationState,
  IAgentRunCheckpoint,
  AgentRunCheckpointWrite,
  AgentRunExecutionGuard,
  IAgentPendingAction,
  IAgentMessageFeedback,
  AgentMessageFeedbackFilter,
  AgentMessageFeedbackTotals,
  IAgentSessionEvent,
  NewAgentSessionEvent,
  IAgentSkill,
  IAgentTracingEvent,
  IAgentTracingDashboardAggregate,
  IAgentTracingSession,
  IAgentVersion,
  IAuditLog,
  IWebhookDelivery,
  IWebhookEndpoint,
  WebhookDeliveryStatus,
  WebhookEndpointStatus,
  IAlertEvent,
  IAlertRule,
  IAlertState,
  IAlertDelivery,
  IAlertChannelLibraryEntry,
  IAlertStateFilter,
  AlertModule,
  IApiToken,
  IBrowser,
  IBrowserFlow,
  IBrowserFlowRun,
  BrowserFlowStatus,
  BrowserFlowRunStatus,
  IBrowserSession,
  IBrowserSessionEvent,
  ICrawler,
  ICrawlJob,
  ICrawlResult,
  CrawlResultFilters,
  CrawlJobStatus,
  CrawlerStatus,
  IAgentRun,
  AgentRunClass,
  IAgentTrigger,
  AgentTriggerPatch,
  NewAgentTrigger,
  IAgentTriggerDelivery,
  IOcrJob,
  IOcrJobItem,
  OcrJobStatus,
  OcrJobAggregateDelta,
  IBatchJob,
  IBatchJobItem,
  BatchJobStatus,
  BatchJobAggregateDelta,
  IConfigAuditLog,
  IConfigGroup,
  IConfigItem,
  IFileBucketRecord,
  IFileRecord,
  FileRecordPatch,
  IFileEntriesPage,
  IFileBucketStats,
  FileListPurpose,
  FileTypeFilter,
  IGuardrail,
  IGuardrailEvalAggregate,
  IGuardrailEvaluationLog,
  IGuardrailWordList,
  IPiiPolicy,
  IPiiScanLog,
  IIncident,
  IInferenceServer,
  IInferenceServerMetrics,
  IMcpAuditLog,
  McpServerWriteFence,
  IMcpRequestAggregate,
  IMcpRequestLog,
  McpLogServerScope,
  McpRequestLogFilter,
  IMcpToolRequestSummary,
  IMcpServer,
  IModel,
  IAgentTurnUsageSummary,
  IModelUsageAggregate,
  IModelUsageLog,
  IUsageDaily,
  IUsageDailyDayTotals,
  IUsageDailyIncrement,
  UsageDailyDayQuery,
  EntityMetricsAggregateQuery,
  IEntityMetricAggregate,
  IEntityMetricIncrement,
  IMemoryItem,
  IMemoryStore,
  IPrompt,
  IPromptComment,
  IPromptVersion,
  IProject,
  IProviderRecord,
  IQuotaPolicy,
  IRagAclEntry,
  IRagChunk,
  IRagDocument,
  IRagFolder,
  IRagIdentityDomain,
  IRagIdentityLink,
  IRagIdentityUser,
  IRagModule,
  IRagQueryLog,
  IRagReindexRun,
  IReranker,
  IRerankerRunLog,
  IWebSearchRunLog,
  IWebSearchInstance,
  RerankerStatus,
  ITenant,
  ITenantUserDirectoryEntry,
  ITool,
  IToolRequestAggregate,
  IToolRequestLog,
  IUser,
  IUserProject,
  IGroup,
  IGroupMember,
  IGroupProject,
  IInstanceAssignment,
  INodeRecord,
  InstanceEntityType,
  NodeStatus,
  IBetaAccessCode,
  BetaAccessCodeStatus,
  IIamDoc,
  IamCollectionName,
  RetentionBatchCursor,
  RetentionFilter,
  RetentionRedactField,
  RetentionRow,
  IamPage,
  IamPageRequest,
  IamUserQuery,
  IamUserFilter,
  IamGroupQuery,
  IamGroupFilter,
  IamTokenQuery,
  IamTokenFilter,
  IamAuditQuery,
  IExternalModelPricing,
  IExternalPricingVersion,
  IModelPricing,
  IGpuHost,
  IGpuSlice,
  ILlmDeployment,
  IDeviceCenterCommand,
  IDeviceCenterEvent,
  IDeviceCenterSettings,
  ILlmPool,
  GpuHostStatus,
  DeviceCenterCommandStatus,
  ProjectRole,
  IVectorIndexRecord,
  IVectorQueryLog,
  IVectorQueryStats,
  IVectorMigration,
  IVectorMigrationLog,
  IVectorMigrationRunSummary,
  VectorMigrationStatus,
  VectorMigrationLogStatus,
  IncidentSeverity,
  IncidentSort,
  IIncidentStatRow,
  IncidentStatus,
  McpServerStatus,
  MemoryItemStatus,
  MemoryScope,
  MemoryStoreStatus,
  ModelCategory,
  ModelProviderType,
  ProviderDomain,
  RagAclNodeType,
  RagDocumentListFilters,
  RagDocumentStatus,
  RagQueryLogListOptions,
  ToolSourceType,
  ToolStatus,
  ISandboxRunner,
  ISandboxTemplate,
  ISandboxInstance,
  ISandboxCommand,
  ISandboxEvent,
  ISandboxVolume,
  ISandboxSettings,
  SandboxInstanceState,
  SandboxCommandStatus,
  IEvaluationTarget,
  IEvaluationDataset,
  IEvaluationDatasetItem,
  IEvaluationDatasetItemRecord,
  EvaluationDatasetItemQuery,
  IEvaluationSuite,
  IEvaluationRun,
  EvaluationTargetKind,
  EvaluationDatasetSource,
  EvaluationRunStatus,
  IRedTeamCampaign,
  IRedTeamRun,
  IRedTeamCustomProbe,
  IRedTeamRunAttempt,
  IRedTeamRunGuard,
  IRedTeamReview,
  RedTeamRunStatus,
  IAnalysisDefinition,
  IAnalysisConversation,
  IAnalysisRun,
  AnalysisRunUpdate,
  IAnalysisResult,
  IAnalysisResultReview,
  AnalysisResultFilter,
  AnalysisConversationSource,
  AnalysisRunStatus,
  OwnedResourceListFilter,
  UserWriteGuard,
  IOAuthApp,
  IOAuthConnection,
  OAuthAppUnsetKey,
  OAuthConnectionFilter,
  OAuthConnectionOwnerType,
  OAuthConnectionUnsetKey,
} from './types';
import type {
  AlertAverage,
  AlertMetricWindow,
  AnalysisRunAggregateField,
  EvaluationRunAggregateField,
  GuardrailDecisionTotals,
  GuardrailEvaluationMetrics,
  GuardrailEvaluationMetricsQuery,
  InferenceServerMetricAverages,
  InferenceServerMetricAveragesQuery,
  RagFailedDocumentsQuery,
} from './alertMetrics';
import type { EnterpriseDbMethods } from '@/enterprise/registry';
import type { AgentRunMetadataChangeOptions, AgentRunMetadataCondition } from './agentRunMetadataChange';
import type {
  AgentReminderSeriesFilter,
  AgentReminderSeriesInsert,
  AgentReminderSeriesPatch,
  AgentReminderSeriesSlotTaken,
  IAgentReminderSeries,
} from './agentReminderSeriesRow';
import type { MonthlyMeter, PlanLimitEvent, PlanLimitKind } from '@/lib/limits/types';

// `EnterpriseDbMethods` is EMPTY in the community edition and augmented by the
// enterprise overlay (device-center + sandbox methods).
export interface DatabaseProvider extends EnterpriseDbMethods {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  /** Cheapest round trip that proves the database answers; rejects when it does not (health checks). */
  ping(): Promise<void>;
  /** Whether the store can look a record up by this id; false means "names nothing" (never throws). */
  isValidId(id: unknown): id is string;

  // Tenant operations (uses main/shared database)
  createTenant(
    tenant: Omit<ITenant, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<ITenant>;
  findTenantBySlug(slug: string): Promise<ITenant | null>;
  findTenantById(id: string): Promise<ITenant | null>;
  /**
   * The open tenants: a tenant being purged or deleted (`lifecycleStatus` `purging` / `deleted`) is left out, so no
   * sweep, schedule or listing reaches it. `includeClosed` lists them too (tenant management, slug checks, offboarding).
   */
  listTenants(options?: { includeClosed?: boolean }): Promise<ITenant[]>;
  updateTenant(id: string, data: Partial<ITenant>): Promise<ITenant | null>;
  /**
   * Offboarding: writes `patch` only while the stored tenant is still in the `expected` state, in one atomic update:
   * the same lifecycle status (null = active) and the same `offboarding.etag`, the random id every offboarding write
   * replaces (null = the tenant has no offboarding record yet, or one without an etag). Returns the updated tenant, or
   * null when the row has moved on (a concurrent request, cancel or run wrote first) or is gone. Every offboarding
   * state change goes through it (src/lib/tenancy/offboarding), with a new etag in `patch.offboarding`.
   */
  transitionTenantOffboarding(
    id: string,
    expected: { lifecycleStatus: NonNullable<ITenant['lifecycleStatus']> | null; etag: string | null },
    patch: Partial<Pick<ITenant, 'lifecycleStatus' | 'offboarding' | 'licenseKey' | 'licensePayload'>>,
  ): Promise<ITenant | null>;
  /**
   * Offboarding: removes the data of a tenant database, except the tables (collections) named in `keep`. With `keep`
   * empty nothing is left: MongoDB drops the database, SQLite deletes the file, Postgres deletes the tenant's rows of
   * every tenant table. Postgres deletes in batches of `batchSize`, at most `maxBatches` per call, and answers
   * `done: false` while rows remain; the other two finish in one call. `removed` counts the rows (documents) per
   * table. Called inside `runAsTenantPurge` (the tenant is closed by then). MongoDB's single-database mode refuses.
   */
  purgeTenantDatabase(
    tenantDbName: string,
    options: { keep: readonly string[]; batchSize: number; maxBatches: number },
  ): Promise<{ done: boolean; removed: Record<string, number> }>;
  /**
   * Offboarding: deletes a tenant's rows from one main-database table, where `field` equals `tenantId` (`id` is the
   * row key: `_id` on MongoDB). Names come from the offboarding registry, never from a request; a table this database
   * does not have counts 0. Returns the rows deleted.
   */
  deleteTenantMainRows(table: string, field: string, tenantId: string): Promise<number>;
  /**
   * Offboarding preview: the rows (documents) of each table of a tenant database, tables without any left out. Reads
   * only; a tenant database that does not exist counts nothing (SQLite does not create the file).
   */
  countTenantDatabase(tenantDbName: string): Promise<Record<string, number>>;
  /** Offboarding preview: the rows `deleteTenantMainRows` would delete. */
  countTenantMainRows(table: string, field: string, tenantId: string): Promise<number>;
  /**
   * Offboarding purge: the keys of up to `limit` of the tenant's rows in a main-database table, as text: `id`, or
   * `rowid` where the table has none (`_id` on MongoDB). A table this database does not have lists none.
   */
  listTenantMainRowKeys(table: string, field: string, tenantId: string, limit: number): Promise<string[]>;
  /** Offboarding purge: deletes the tenant's rows of a main-database table that have these keys. Returns the rows deleted. */
  deleteTenantMainRowsByKeys(table: string, field: string, tenantId: string, keys: string[]): Promise<number>;

  // Switch to tenant-specific database
  switchToTenant(tenantDbName: string): Promise<void>;
  /** Returns the tenant DB currently bound to this request context, or null. */
  getCurrentTenantDbName(): string | null;
  /** Throws if the active tenant context does not match the expected tenant. */
  assertTenantContext(expectedTenantDbName: string): void;
  /**
   * Run `fn` with the given tenant DB bound for its entire (sync + async)
   * execution via a real AsyncLocalStorage scope. Unlike `switchToTenant`
   * (which relies on `enterWith` and can lose the binding across an `await`
   * boundary in the caller's continuation), this guarantees every nested query
   * resolves to the correct tenant even under concurrent requests for different
   * tenants. Optional so partial test doubles need not implement it.
   */
  runWithTenant?<T>(tenantDbName: string, fn: () => T | Promise<T>): Promise<T>;

  // Cross-tenant user directory (uses main/shared database)
  registerUserInDirectory(entry: ITenantUserDirectoryEntry): Promise<void>;
  unregisterUserFromDirectory(email: string, tenantId: string): Promise<void>;
  listTenantsForUser(email: string): Promise<ITenantUserDirectoryEntry[]>;

  // User operations (tenant-specific)
  findUserByEmail(email: string): Promise<IUser | null>;
  findUserById(id: string): Promise<IUser | null>;
  /** Looks up by external-directory identity (OIDC `sub`, LDAP DN, ...), not email. */
  findUserByExternalId(
    authProvider: NonNullable<IUser['authProvider']>,
    externalId: string,
  ): Promise<IUser | null>;
  createUser(
    user: Omit<IUser, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IUser>;
  /**
   * With a `guard` the write happens only if the account still is what the guard says, checked and written as one atomic
   * step (see {@link UserWriteGuard}); null then means the account is gone OR no longer matches (read it to tell which).
   * Without one, null means it is gone.
   */
  updateUser(id: string, data: Partial<IUser>, guard?: UserWriteGuard): Promise<IUser | null>;
  deleteUser(id: string): Promise<boolean>;
  /**
   * The workspace's people. Accounts of kind `external` (people of a host application whose identity a trusted issuer
   * vouched for) are left out unless `includeExternal` asks for them: every member list and picker means the workspace's
   * own people.
   */
  listUsers(options?: { includeExternal?: boolean }): Promise<IUser[]>;
  /**
   * The accounts that hold this identity (`externalIds[issuer] === subject`), oldest first (at most a handful - normally
   * one; a second is the loser of a race between two first sign-ins). Not indexed: callers cache the answer.
   */
  findUsersByExternalIdentity(issuer: string, subject: string): Promise<IUser[]>;
  /**
   * Record `externalIds[issuer] = subject` on an account unless it already holds another subject for that issuer:
   * `linked` (written), `already` (it held exactly this one) or `conflict` (it holds a different one) or `not_found`.
   */
  linkUserExternalIdentity(userId: string, issuer: string, subject: string): Promise<'linked' | 'already' | 'conflict' | 'not_found'>;
  /** How many `external` accounts the workspace has. */
  countExternalUsers(): Promise<number>;

  // Project membership (UserProject — replaces user.projectIds)
  findUserProject(userId: string, projectId: string): Promise<IUserProject | null>;
  listUserProjectsByUser(userId: string): Promise<IUserProject[]>;
  listUserProjectsByProject(projectId: string): Promise<IUserProject[]>;
  /** Every membership row of the tenant in one read (project stats / overview — no per-project N+1). */
  listUserProjectsByTenant(tenantId: string): Promise<IUserProject[]>;
  upsertUserProject(data: Omit<IUserProject, '_id' | 'createdAt' | 'updatedAt'>): Promise<IUserProject>;
  deleteUserProject(userId: string, projectId: string): Promise<boolean>;
  deleteUserProjectsByProject(projectId: string): Promise<void>;
  deleteUserProjectsByUser(userId: string): Promise<void>;

  // Groups / Teams (tenant + project scoped access grants)
  createGroup(data: Omit<IGroup, '_id' | 'createdAt' | 'updatedAt'>): Promise<IGroup>;
  findGroupById(id: string): Promise<IGroup | null>;
  /** Look up a directory-sourced group by its stable external id (e.g. LDAP DN). */
  findGroupByExternalId(externalId: string): Promise<IGroup | null>;
  listGroups(tenantId: string): Promise<IGroup[]>;
  updateGroup(
    id: string,
    data: Partial<Pick<IGroup, 'name' | 'description' | 'updatedBy' | 'tenantRole' | 'servicePermissions' | 'source' | 'externalId'>>,
  ): Promise<IGroup | null>;
  deleteGroup(id: string): Promise<boolean>;
  addGroupMember(data: Omit<IGroupMember, '_id' | 'createdAt'>): Promise<IGroupMember>;
  removeGroupMember(groupId: string, userId: string): Promise<boolean>;
  listGroupMembers(groupId: string): Promise<IGroupMember[]>;
  listGroupMembersByUser(userId: string): Promise<IGroupMember[]>;
  upsertGroupProject(data: Omit<IGroupProject, '_id' | 'createdAt' | 'updatedAt'>): Promise<IGroupProject>;
  removeGroupProject(groupId: string, projectId: string): Promise<boolean>;
  listGroupProjectsByProject(projectId: string): Promise<IGroupProject[]>;
  listGroupProjectsByGroup(groupId: string): Promise<IGroupProject[]>;
  /** Every group→project grant of the tenant in one read. */
  listGroupProjectsByTenant(tenantId: string): Promise<IGroupProject[]>;
  /** Every group membership row of the tenant in one read. */
  listGroupMembersByTenant(tenantId: string): Promise<IGroupMember[]>;
  /** Cascade helpers used when a group is deleted. */
  deleteGroupMembersByGroup(groupId: string): Promise<void>;
  deleteGroupProjectsByGroup(groupId: string): Promise<void>;

  // General audit logs (tenant-specific)
  createAuditLog(
    log: Omit<IAuditLog, '_id' | 'createdAt'>,
  ): Promise<IAuditLog>;
  listAuditLogs(filters?: {
    actorUserId?: string;
    /** Exact match: the rows of one request, or of one operation that names itself (a hold release). */
    requestId?: string;
    outcome?: IAuditLog['outcome'];
    service?: string;
    action?: string;
    method?: string;
    /** Free-text match against event, path and actorEmail. */
    q?: string;
    from?: Date;
    to?: Date;
    limit?: number;
    skip?: number;
  }): Promise<IAuditLog[]>;
  countAuditLogs(filters?: {
    actorUserId?: string;
    requestId?: string;
    outcome?: IAuditLog['outcome'];
    service?: string;
    action?: string;
    method?: string;
    q?: string;
    from?: Date;
    to?: Date;
  }): Promise<number>;

  // Project operations (tenant-specific)
  createProject(
    project: Omit<IProject, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IProject>;
  updateProject(
    id: string,
    data: Partial<Omit<IProject, 'tenantId' | 'key'>>,
  ): Promise<IProject | null>;
  deleteProject(id: string): Promise<boolean>;
  findProjectById(id: string): Promise<IProject | null>;
  findProjectByKey(tenantId: string, key: string): Promise<IProject | null>;
  listProjects(tenantId: string): Promise<IProject[]>;

  // Quota policies (tenant-specific)
  createQuotaPolicy(
    policy: Omit<IQuotaPolicy, '_id'>,
  ): Promise<IQuotaPolicy>;
  listQuotaPolicies(tenantId: string, projectId?: string): Promise<IQuotaPolicy[]>;
  /**
   * Policies that carry no project (`projectId` absent/null/empty). The quota
   * guard asks for them separately because `listQuotaPolicies(tenant, project)`
   * only ever returns that project's rows; see `isTenantWideKind` in
   * lib/quota/types.ts for which of them the guard actually applies.
   */
  listTenantWideQuotaPolicies(tenantId: string): Promise<IQuotaPolicy[]>;
  updateQuotaPolicy(
    id: string,
    tenantId: string,
    data: Partial<IQuotaPolicy>,
    projectId?: string,
  ): Promise<IQuotaPolicy | null>;
  deleteQuotaPolicy(id: string, tenantId: string, projectId?: string): Promise<boolean>;

  // API Token operations (tenant-specific)
  createApiToken(
    token: Omit<IApiToken, '_id' | 'createdAt'>,
  ): Promise<IApiToken>;
  listApiTokens(userId: string): Promise<IApiToken[]>;
  listTenantApiTokens(tenantId: string): Promise<IApiToken[]>;
  listProjectApiTokens(tenantId: string, projectId: string): Promise<IApiToken[]>;
  findApiTokenByHash(tokenHash: string): Promise<IApiToken | null>;
  /** One token by id inside a tenant. Null when it does not exist (a malformed id is "does not exist", not an error). */
  findApiTokenById(id: string, tenantId: string): Promise<IApiToken | null>;
  /**
   * Edit the mutable fields of a token (label, expiry, IP allowlist). Only the
   * keys present in `data` change; `expiresAt: null` / `allowedIpRanges: null` / `allowedMcpServerIds: null`
   * clear the field. Null when the token does not exist in the tenant.
   */
  updateApiToken(
    id: string,
    tenantId: string,
    data: { label?: string; expiresAt?: Date | null; allowedIpRanges?: string[] | null; allowedMcpServerIds?: string[] | null; requireUserToken?: boolean },
  ): Promise<IApiToken | null>;
  deleteApiToken(id: string, userId: string): Promise<boolean>;
  deleteTenantApiToken(id: string, tenantId: string): Promise<boolean>;
  deleteProjectApiToken(id: string, tenantId: string, projectId: string): Promise<boolean>;
  updateTokenLastUsedByHash(tokenHash: string): Promise<void>;

  // Agent Tracing Session operations (tenant-specific)
  createAgentTracingSession(
    session: Omit<IAgentTracingSession, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IAgentTracingSession>;
  countAgentTracingDistinctAgents(projectId?: string): Promise<number>;
  agentTracingAgentExists(agentName: string, projectId?: string): Promise<boolean>;
  /**
   * Hard-deletes sessions (and their events) older than `olderThan`. No request
   * path calls it: tracing ages out under the tenant's retention policy
   * (`src/lib/retention`, `trace` class), which records what it destroys.
   */
  cleanupAgentTracingRetention(options: {
    projectId?: string;
    olderThan: Date;
    batchSize?: number;
  }): Promise<{ sessionsDeleted: number; eventsDeleted: number }>;
  updateAgentTracingSession(
    sessionId: string,
    data: Partial<IAgentTracingSession>,
    projectId?: string,
  ): Promise<IAgentTracingSession | null>;
  applyAgentTracingSessionEvent(
    sessionId: string,
    delta: AgentTracingSessionEventDelta,
    projectId?: string,
  ): Promise<void>;
  /**
   * Sessions still 'in_progress' whose last activity is older than `updatedBefore` (tenant-wide, oldest first).
   * `source` (e.g. 'otlp') restricts the scan to one ingest source, so a source-specific pass is not crowded out
   * of `limit` by other sources' idle sessions.
   */
  listStaleAgentTracingSessions(input: {
    updatedBefore: Date;
    limit: number;
    source?: string;
  }): Promise<IAgentTracingSession[]>;
  /**
   * Compare-and-set: marks a session 'abandoned' (endedAt = last activity,
   * durationMs = last activity - startedAt) only while it is still
   * 'in_progress' and idle since `updatedBefore`. Returns null when the CAS
   * missed (a late event or /end won).
   */
  abandonAgentTracingSession(input: {
    projectId: string;
    sessionId: string;
    updatedBefore: Date;
  }): Promise<IAgentTracingSession | null>;
  findAgentTracingSessionById(
    sessionId: string,
    projectId?: string,
  ): Promise<IAgentTracingSession | null>;
  listAgentTracingSessions(
    filters?: Record<string, unknown>,
    projectId?: string,
  ): Promise<{ sessions: IAgentTracingSession[]; total: number }>;
  aggregateAgentTracingDashboard(
    filters?: { from?: string; to?: string; timezone?: string; createdFrom?: string },
    projectId?: string,
  ): Promise<IAgentTracingDashboardAggregate>;

  // ── agent_tracing_daily (services/tracing/tracingDailyRollup.ts) ──
  /** Streams the sessions created in [from, to) to `onBatch`, a batch at a time (the daily rollup's compactor). */
  forEachAgentTracingSessionCreated(
    range: { from: Date; to: Date },
    onBatch: (sessions: AgentTracingSessionRollupFields[]) => Promise<void> | void,
  ): Promise<void>;
  /** The earliest `createdAt` of the tenant's sessions; null when there are none. */
  getEarliestAgentTracingSessionCreatedAt(): Promise<Date | null>;
  /** Replaces the rollup rows of one compaction day: deletes the day's rows, then inserts `rows` in order. */
  replaceAgentTracingDailyDay(day: string, rows: IAgentTracingDailyRow[]): Promise<void>;
  /**
   * The midnight after the latest compacted day (its 'day' marker), counting only the markers written at or before
   * `settledBefore` when given; null when no day is compacted.
   */
  getAgentTracingDailyCoverage(options?: { settledBefore?: Date }): Promise<Date | null>;
  /** Sums the rollup rows of a kind per group. One row per group; no cap (the groups are dimension values). */
  aggregateAgentTracingDaily(query: AgentTracingDailyQuery): Promise<IAgentTracingDailyGroup[]>;
  listAgentTracingThreads(
    filters?: Record<string, unknown>,
    projectId?: string,
  ): Promise<{ threads: Array<Record<string, unknown>>; total: number }>;

  // Agent Tracing Event operations (tenant-specific)
  createAgentTracingEvent(
    event: Omit<IAgentTracingEvent, '_id' | 'createdAt'>,
  ): Promise<IAgentTracingEvent>;
  findAgentTracingEventById(
    sessionId: string,
    eventId: string,
    projectId?: string,
  ): Promise<IAgentTracingEvent | null>;
  /**
   * Narrow, migration-only update for a single tracing event.
   *
   * Tracing events are otherwise write-once — ingest creates them and nothing
   * mutates them — so this deliberately accepts only the fields a data
   * migration needs, rather than a general `Partial<IAgentTracingEvent>` that
   * would invite drift between the two providers.
   */
  updateAgentTracingEvent(
    sessionId: string,
    eventId: string,
    data: Partial<Pick<IAgentTracingEvent, 'finishReason' | 'reasoningTokens' | 'metadata'>>,
    projectId?: string,
  ): Promise<IAgentTracingEvent | null>;
  listAgentTracingEvents(
    sessionId: string,
    projectId?: string,
    options?: {
      projection?: Record<string, 0 | 1>;
    },
  ): Promise<IAgentTracingEvent[]>;
  /**
   * Where a session stands on a person: the status of its latest event, and of its latest approval or question
   * event (`tool_approval` / `user_question`). Two single-row reads (highest sequence), no sections: the
   * finalizer's "is it waiting" check does not need the event list.
   */
  getAgentTracingWaitState(
    sessionId: string,
    projectId?: string,
  ): Promise<{ latestStatus?: string; latestHumanStatus?: string }>;
  deleteAgentTracingEvents(
    sessionId: string,
    projectId?: string,
  ): Promise<number>;

  // Model management (tenant-specific)
  createModel(
    model: Omit<IModel, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IModel>;
  updateModel(id: string, data: Partial<IModel>): Promise<IModel | null>;
  deleteModel(id: string): Promise<boolean>;
  listModels(filters?: {
    projectId?: string;
    category?: ModelCategory;
    provider?: ModelProviderType; // deprecated
    providerKey?: string;
    providerDriver?: string;
  }): Promise<IModel[]>;
  findModelById(id: string, projectId?: string): Promise<IModel | null>;
  findModelByKey(key: string, projectId?: string): Promise<IModel | null>;

  // Prompt management (tenant-specific)
  createPrompt(
    prompt: Omit<IPrompt, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IPrompt>;
  updatePrompt(id: string, data: Partial<IPrompt>): Promise<IPrompt | null>;
  deletePrompt(id: string): Promise<boolean>;
  listPrompts(filters?: { projectId?: string; search?: string }): Promise<IPrompt[]>;
  findPromptById(id: string, projectId?: string): Promise<IPrompt | null>;
  findPromptByKey(key: string, projectId?: string): Promise<IPrompt | null>;

  // Agent skill library (tenant-specific) — see IAgentSkill
  createSkill(
    skill: Omit<IAgentSkill, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IAgentSkill>;
  updateSkill(id: string, data: Partial<IAgentSkill>): Promise<IAgentSkill | null>;
  deleteSkill(id: string): Promise<boolean>;
  findSkillById(id: string, projectId?: string): Promise<IAgentSkill | null>;
  findSkillByKey(key: string, projectId?: string): Promise<IAgentSkill | null>;
  /** Shared skills only, unless `owned` / `ownerAgentId` ask for agent-owned ones (`OwnedResourceListFilter`). */
  listSkills(filters?: {
    projectId?: string;
    status?: IAgentSkill['status'];
    search?: string;
  } & OwnedResourceListFilter): Promise<IAgentSkill[]>;

  createPromptVersion(
    version: Omit<IPromptVersion, '_id' | 'createdAt'>,
  ): Promise<IPromptVersion>;
  listPromptVersions(
    promptId: string,
    projectId?: string,
  ): Promise<IPromptVersion[]>;
  findPromptVersionById(
    id: string,
    promptId?: string,
    projectId?: string,
  ): Promise<IPromptVersion | null>;
  deletePromptVersions(promptId: string, projectId?: string): Promise<number>;

  // Prompt comments (tenant-specific)
  createPromptComment(
    comment: Omit<IPromptComment, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IPromptComment>;
  listPromptComments(
    promptId: string,
    options?: { versionId?: string; projectId?: string },
  ): Promise<IPromptComment[]>;
  /** Deletes the comment only while it matches `scope` (project, prompt and, when given, author). */
  deletePromptComment(
    id: string,
    scope?: { projectId?: string; promptId?: string; createdBy?: string },
  ): Promise<boolean>;
  deletePromptCommentsByPromptId(promptId: string): Promise<number>;

  // Model usage logging (tenant-specific)
  /** `createdAt` defaults to now; the usage logger passes the instant it also books the call's usage_daily day on. */
  createModelUsageLog(
    log: Omit<IModelUsageLog, '_id' | 'createdAt'> & { createdAt?: Date },
  ): Promise<IModelUsageLog>;
  listModelUsageLogs(
    modelKey: string,
    /** `includeServedFor`: also the rows a fallback model wrote for this (device) model (`servedFor = modelKey`). */
    options?: { limit?: number; skip?: number; from?: Date; to?: Date; includeServedFor?: boolean },
    projectId?: string,
  ): Promise<IModelUsageLog[]>;
  /** Dynamic LLM attribution rows (child + decider) a router caused, newest
   *  first, without request/response payloads. Feeds routing analytics. */
  listRoutedUsageLogs(
    routerKey: string,
    options?: { from?: Date; to?: Date; limit?: number },
    projectId?: string,
  ): Promise<IModelUsageLog[]>;
  aggregateModelUsage(
    modelKey: string,
    options?: { from?: Date; to?: Date; groupBy?: 'hour' | 'day' | 'month' },
    projectId?: string,
  ): Promise<IModelUsageAggregate>;
  /** The ledger of one agent turn: its model calls' tokens and cost summed from their usage rows. */
  summarizeModelUsageForTurn(
    conversationId: string,
    turnId: string,
    projectId?: string,
  ): Promise<IAgentTurnUsageSummary>;

  // Cross-service daily usage rollup (tenant-specific)
  /** Additive bulk upsert — one call per rollup flush, safe under concurrency. */
  incrementUsageDaily(rows: IUsageDailyIncrement[]): Promise<void>;
  /** Absolute costUsd overwrite by row id — retroactive repricing only. */
  setUsageDailyCost(updates: Array<{ id: string; costUsd: number }>): Promise<number>;
  listUsageDaily(filter: {
    projectId?: string;
    userId?: string;
    apiTokenId?: string;
    service?: string;
    refKey?: string;
    agentKey?: string;
    source?: string;
    fromDay?: string;
    toDay?: string;
    limit?: number;
  }): Promise<IUsageDaily[]>;
  /**
   * Sums the matching usage_daily rows per UTC day, in the database (one row per day, oldest first, no cap): the
   * history side of reports whose raw rows retention deletes.
   */
  aggregateUsageDailyByDay(query: UsageDailyDayQuery): Promise<IUsageDailyDayTotals[]>;
  /**
   * Visits the rows of one service over an inclusive day range, NEWEST DAY
   * FIRST, at most `limit` rows, so a report can fold a long range one row at a
   * time. `refKeys` matches any of the keys (an empty list matches nothing);
   * the other filters are exact matches, '' included. `truncated` is true when
   * the limit was reached: the rows of the oldest day visited may then be
   * incomplete, and the caller must say so.
   */
  forEachUsageDaily(
    filter: {
      service: string;
      refKeys?: string[];
      projectId?: string;
      userId?: string;
      agentKey?: string;
      fromDay: string;
      toDay: string;
      limit: number;
    },
    visit: (row: IUsageDaily) => void,
  ): Promise<{ truncated: boolean }>;

  // Entity health rollup (tenant-specific): 5-minute buckets per
  // (project, entity type, entity key, source) with a latency histogram.
  /** Additive bulk upsert (chunks of 500) - safe under concurrency. */
  incrementEntityMetrics(rows: IEntityMetricIncrement[]): Promise<void>;
  /** Sums every counter (max for latencyMsMax) over the half-open [fromMs, toMs) range, grouped by `groupBy` (+ optional time bucket). */
  aggregateEntityMetrics(q: EntityMetricsAggregateQuery): Promise<IEntityMetricAggregate[]>;
  /** Batched delete of buckets with `bucketMs < olderThanMs`; returns the number of rows deleted. */
  purgeEntityMetrics(input: { olderThanMs: number; batchSize?: number }): Promise<number>;

  // External model pricing (tenant-specific) — reference prices for models
  // observed via tracing that are not in the Model Hub.
  /** Case-insensitive upsert on (projectId, modelName). */
  upsertExternalModelPricing(entry: {
    tenantId: string;
    projectId?: string;
    modelName: string;
    pricing: IModelPricing;
    versions?: IExternalPricingVersion[];
    updatedBy?: string;
  }): Promise<IExternalModelPricing>;
  /** With projectId: that project's entries plus tenant-wide ('') ones. */
  listExternalModelPricing(projectId?: string): Promise<IExternalModelPricing[]>;
  deleteExternalModelPricing(modelName: string, projectId?: string): Promise<boolean>;

  // Vector index operations (tenant-specific)
  createVectorIndex(
    index: Omit<IVectorIndexRecord, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IVectorIndexRecord>;
  updateVectorIndex(
    id: string,
    data: Partial<
      Omit<IVectorIndexRecord, 'tenantId' | 'providerKey' | 'key'>
    >,
  ): Promise<IVectorIndexRecord | null>;
  deleteVectorIndex(id: string): Promise<boolean>;
  /**
   * Atomically adds to the metered size of a platform index (`storedBytes`, `storedVectors`), each clamped at 0.
   * Returns the record after the change, or null when it does not exist.
   */
  adjustVectorIndexStorage(
    id: string,
    bytesDelta: number,
    vectorsDelta: number,
  ): Promise<IVectorIndexRecord | null>;
  /** The metered bytes of every vector index of the tenant database. */
  sumVectorIndexStoredBytes(): Promise<number>;
  /** Record one similarity query for the index analytics panel. */
  createVectorQueryLog(
    log: Omit<IVectorQueryLog, '_id'>,
  ): Promise<IVectorQueryLog>;
  /** Aggregate the query logs of one index for the analytics panel. */
  aggregateVectorQueryStats(params: {
    indexKey: string;
    from: Date;
    to: Date;
  }): Promise<IVectorQueryStats>;
  listVectorIndexes(filters?: {
    providerKey?: string;
    projectId?: string;
    search?: string;
  }): Promise<IVectorIndexRecord[]>;
  findVectorIndexById(id: string): Promise<IVectorIndexRecord | null>;
  findVectorIndexByKey(
    providerKey: string,
    key: string,
    projectId?: string,
  ): Promise<IVectorIndexRecord | null>;
  findVectorIndexByExternalId(
    providerKey: string,
    externalId: string,
    projectId?: string,
  ): Promise<IVectorIndexRecord | null>;

  // Vector migration operations (tenant-specific)
  createVectorMigration(
    migration: Omit<IVectorMigration, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IVectorMigration>;
  updateVectorMigration(
    key: string,
    data: Partial<Omit<IVectorMigration, 'tenantId' | 'key' | 'createdBy'>>,
  ): Promise<IVectorMigration | null>;
  deleteVectorMigration(key: string): Promise<boolean>;
  listVectorMigrations(filters?: {
    projectId?: string;
    status?: VectorMigrationStatus;
    statuses?: VectorMigrationStatus[];
  }): Promise<IVectorMigration[]>;
  findVectorMigrationByKey(key: string): Promise<IVectorMigration | null>;
  createVectorMigrationLog(
    log: Omit<IVectorMigrationLog, '_id' | 'createdAt'>,
  ): Promise<IVectorMigrationLog>;
  listVectorMigrationLogs(
    migrationKey: string,
    options?: { limit?: number; offset?: number; attempt?: number },
  ): Promise<IVectorMigrationLog[]>;
  countVectorMigrationLogs(
    migrationKey: string,
    status?: VectorMigrationLogStatus,
    attempt?: number,
  ): Promise<number>;
  /** Per-run (per-attempt) batch stats, most recent run first. */
  listVectorMigrationRuns(migrationKey: string): Promise<IVectorMigrationRunSummary[]>;

  // File object operations (tenant-specific)
  createFileRecord(
    record: Omit<IFileRecord, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IFileRecord>;
  updateFileRecord(id: string, data: FileRecordPatch): Promise<IFileRecord | null>;
  deleteFileRecord(id: string): Promise<boolean>;
  findFileRecordById(id: string): Promise<IFileRecord | null>;
  findFileRecordByKey(
    providerKey: string,
    bucketKey: string,
    key: string,
    projectId?: string,
  ): Promise<IFileRecord | null>;
  /**
   * The records of one bucket that carry any of `keys`: as the key of the file itself (`field` `key`, the default)
   * or as the key of its Markdown copy (`markdownKey`). One read for the whole list, so a caller that checks a page
   * of objects against the records does not ask once per object.
   */
  listFileRecordsByKeys(filters: {
    providerKey: string;
    bucketKey: string;
    projectId?: string;
    keys: string[];
    field?: 'key' | 'markdownKey';
  }): Promise<IFileRecord[]>;
  listFileRecords(filters: {
    providerKey: string;
    bucketKey: string;
    projectId?: string;
    search?: string;
    /** Only keys under this prefix, however deep (a flat, recursive listing). */
    prefix?: string;
    purpose?: FileListPurpose;
    /** Only files of this kind (content type first, the name's extension as the fallback); a flat listing like `search`. */
    type?: FileTypeFilter;
    limit?: number;
    cursor?: string;
  }): Promise<{ items: IFileRecord[]; nextCursor?: string }>;
  /**
   * A bucket as folders, like an object store listing with a `/` delimiter:
   * the sub-folders under `prefix` (a folder path, `''` = the bucket root) and
   * the files directly in it, in key order. The folders are derived from the keys
   * — walking the key index, one probe per entry returned, never a scan of the
   * whole bucket. `cursor` is the path of the last entry of the previous page.
   */
  listFileEntries(filters: {
    providerKey: string;
    bucketKey: string;
    projectId?: string;
    prefix: string;
    purpose?: FileListPurpose;
    limit?: number;
    cursor?: string;
  }): Promise<IFileEntriesPage>;

  /** Every file of an agent session (`purpose: 'conversation'`), oldest first. */
  listFileRecordsByConversation(conversationId: string): Promise<IFileRecord[]>;
  /**
   * Session files whose `expiresAt` has passed, for the retention sweep; with `createdBefore`, also those created
   * before it whatever their `expiresAt` (the retention cap in force over agent attachment days).
   */
  listExpiredConversationFiles(before: Date, limit: number, createdBefore?: Date): Promise<IFileRecord[]>;

  countFileRecords(filters?: {
    projectId?: string;
  }): Promise<number>;

  sumFileRecordBytes(filters?: { projectId?: string }): Promise<number>;

  /**
   * The files of every bucket added up in one grouped read: how many records each holds and the bytes they
   * take (the original plus its Markdown copy), session files included. A bucket without files is absent.
   * `buckets` narrows the read to those buckets so the (providerKey, bucketKey, key) index serves it.
   */
  listFileBucketStats(filters?: {
    projectId?: string;
    buckets?: Array<{ providerKey: string; bucketKey: string }>;
  }): Promise<IFileBucketStats[]>;

  getProjectVectorCountApprox(projectId: string): Promise<number>;
  incrementProjectVectorCountApprox(projectId: string, delta: number): Promise<number>;

  // File bucket operations (tenant-specific)
  createFileBucket(
    bucket: Omit<IFileBucketRecord, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IFileBucketRecord>;
  updateFileBucket(
    id: string,
    data: Partial<Omit<IFileBucketRecord, 'tenantId' | 'key' | 'providerKey'>>,
  ): Promise<IFileBucketRecord | null>;
  deleteFileBucket(id: string): Promise<boolean>;
  findFileBucketById(id: string): Promise<IFileBucketRecord | null>;
  findFileBucketByKey(
    tenantId: string,
    key: string,
    projectId?: string,
  ): Promise<IFileBucketRecord | null>;
  listFileBuckets(tenantId: string, projectId?: string): Promise<IFileBucketRecord[]>;

  // Shared provider registry (tenant-specific)
  createProvider(
    provider: Omit<IProviderRecord, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IProviderRecord>;
  updateProvider(
    id: string,
    data: Partial<Omit<IProviderRecord, 'tenantId' | 'key'>>,
  ): Promise<IProviderRecord | null>;
  /**
   * Compare-and-set of a provider's stored credential: writes `credentialsEnc` only while the stored value is still
   * `expectedCredentialsEnc` (null = none stored). False when it changed meanwhile, or the provider is gone.
   */
  swapProviderCredentials(id: string, expectedCredentialsEnc: string | null, credentialsEnc: string): Promise<boolean>;
  findProviderById(id: string): Promise<IProviderRecord | null>;
  findProviderByKey(
    tenantId: string,
    key: string,
    projectId?: string,
  ): Promise<IProviderRecord | null>;
  listProviders(
    tenantId: string,
    filters?: {
      type?: ProviderDomain;
      driver?: string;
      status?: IProviderRecord['status'];
      projectId?: string;
    },
  ): Promise<IProviderRecord[]>;
  deleteProvider(id: string): Promise<boolean>;

  // Inference server operations (tenant-specific)
  createInferenceServer(
    server: Omit<IInferenceServer, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IInferenceServer>;
  updateInferenceServer(
    id: string,
    data: Partial<Omit<IInferenceServer, 'tenantId' | 'key'>>,
  ): Promise<IInferenceServer | null>;
  deleteInferenceServer(id: string): Promise<boolean>;
  findInferenceServerById(id: string): Promise<IInferenceServer | null>;
  findInferenceServerByKey(tenantId: string, key: string): Promise<IInferenceServer | null>;
  listInferenceServers(tenantId: string): Promise<IInferenceServer[]>;

  // Inference server metrics (tenant-specific)
  createInferenceServerMetrics(
    metrics: Omit<IInferenceServerMetrics, '_id' | 'createdAt'>,
  ): Promise<IInferenceServerMetrics>;
  listInferenceServerMetrics(
    serverKey: string,
    options?: { from?: Date; to?: Date; limit?: number },
  ): Promise<IInferenceServerMetrics[]>;
  deleteInferenceServerMetrics(serverKey: string): Promise<number>;

  // Rate limiting
  incrementRateLimit(
    key: string,
    windowSeconds: number,
    amount: number,
  ): Promise<{ count: number; resetAt: Date }>;
  /**
   * The live counters whose key starts with `prefix`, highest count first. A
   * read: unlike `incrementRateLimit(key, …, 0)` it never creates a row, and a
   * counter whose window has ended is not returned. With `suffix`, only keys
   * that also end with it (exactly, case-sensitively), filtered before `limit`.
   */
  listRateLimitCounters(
    prefix: string,
    options: { limit: number; suffix?: string },
  ): Promise<Array<{ key: string; count: number; resetAt: Date }>>;

  // Guardrail operations (tenant-specific)
  createGuardrail(
    guardrail: Omit<IGuardrail, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IGuardrail>;
  updateGuardrail(
    id: string,
    data: Partial<Omit<IGuardrail, 'tenantId' | 'key' | 'createdBy'>>,
  ): Promise<IGuardrail | null>;
  deleteGuardrail(id: string): Promise<boolean>;
  findGuardrailById(id: string): Promise<IGuardrail | null>;
  /**
   * Three DIFFERENT questions, told apart by `projectId`:
   *   - a string  → that project's row only (`projectId = ?`, which excludes NULL);
   *   - `null`    → the TENANT-WIDE row only (`projectId IS NULL` / `{ projectId: null }`);
   *   - undefined → no project clause: the first row with that key in ANY project.
   * Keys are unique per project, not per tenant, so `undefined` is ambiguous the
   * moment two projects share a key. Every runtime fallback ("project first,
   * then workspace-wide") must pass `null`; `undefined` is for callers that
   * genuinely mean "any" (an owner/admin lookup, a legacy migration).
   * The same rule applies to `findGuardrailWordListByKey` and `findPiiPolicyByKey`.
   */
  findGuardrailByKey(key: string, projectId?: string | null): Promise<IGuardrail | null>;
  listGuardrails(filters?: {
    projectId?: string;
    type?: GuardrailType;
    enabled?: boolean;
    search?: string;
  }): Promise<IGuardrail[]>;


  // ── Guardrail word lists (tenant-managed banned-word lists) ──
  createGuardrailWordList(
    list: Omit<IGuardrailWordList, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IGuardrailWordList>;
  updateGuardrailWordList(
    id: string,
    data: Partial<Omit<IGuardrailWordList, 'tenantId' | 'key' | 'createdBy'>>,
  ): Promise<IGuardrailWordList | null>;
  deleteGuardrailWordList(id: string): Promise<boolean>;
  findGuardrailWordListById(id: string): Promise<IGuardrailWordList | null>;
  /** `projectId` semantics as documented on `findGuardrailByKey`. */
  findGuardrailWordListByKey(key: string, projectId?: string | null): Promise<IGuardrailWordList | null>;
  listGuardrailWordLists(filters?: {
    projectId?: string;
    search?: string;
  }): Promise<IGuardrailWordList[]>;

  // ── Guardrail evaluation logs ──
  createGuardrailEvaluationLog(
    log: Omit<IGuardrailEvaluationLog, '_id' | 'createdAt'>,
  ): Promise<void>;
  listGuardrailEvaluationLogs(
    guardrailId: string,
    options?: { limit?: number; skip?: number; from?: Date; to?: Date; passed?: boolean },
  ): Promise<IGuardrailEvaluationLog[]>;
  aggregateGuardrailEvaluations(
    guardrailId: string,
    options?: { from?: Date; to?: Date; groupBy?: 'hour' | 'day' | 'month' },
  ): Promise<IGuardrailEvalAggregate>;

  // ── Evaluation operations (tenant-specific) ──
  createEvaluationTarget(
    target: Omit<IEvaluationTarget, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IEvaluationTarget>;
  updateEvaluationTarget(
    id: string,
    data: Partial<Omit<IEvaluationTarget, 'tenantId' | 'key' | 'createdBy'>>,
  ): Promise<IEvaluationTarget | null>;
  deleteEvaluationTarget(id: string): Promise<boolean>;
  findEvaluationTargetById(id: string): Promise<IEvaluationTarget | null>;
  findEvaluationTargetByKey(key: string, projectId?: string): Promise<IEvaluationTarget | null>;
  listEvaluationTargets(filters?: {
    projectId?: string;
    kind?: EvaluationTargetKind;
    search?: string;
  }): Promise<IEvaluationTarget[]>;

  // Dataset writes still ACCEPT an inline `items` array for compatibility —
  // the provider routes it to the separate item collection (create inserts,
  // update replaces) and maintains `itemCount`; returned/listed datasets
  // never carry `items`. Reads go through the item methods below, which
  // transparently serve legacy documents whose items are still embedded.
  createEvaluationDataset(
    dataset: Omit<IEvaluationDataset, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IEvaluationDataset>;
  updateEvaluationDataset(
    id: string,
    data: Partial<Omit<IEvaluationDataset, 'tenantId' | 'key' | 'createdBy'>>,
  ): Promise<IEvaluationDataset | null>;
  deleteEvaluationDataset(id: string): Promise<boolean>;
  findEvaluationDatasetById(id: string): Promise<IEvaluationDataset | null>;
  findEvaluationDatasetByKey(key: string, projectId?: string): Promise<IEvaluationDataset | null>;
  listEvaluationDatasets(filters?: {
    projectId?: string;
    source?: EvaluationDatasetSource;
    search?: string;
  }): Promise<IEvaluationDataset[]>;

  // ── Dataset items (separate collection; ordered by `position`) ──
  /** Append items after the current last position. Rejects duplicate item ids. */
  createEvaluationDatasetItems(datasetId: string, items: IEvaluationDatasetItem[]): Promise<number>;
  /** Replace ALL items of the dataset (positions renumbered 0..n-1). */
  replaceEvaluationDatasetItems(datasetId: string, items: IEvaluationDatasetItem[]): Promise<number>;
  listEvaluationDatasetItems(
    datasetId: string,
    options?: EvaluationDatasetItemQuery,
  ): Promise<IEvaluationDatasetItemRecord[]>;
  countEvaluationDatasetItems(
    datasetId: string,
    search?: string,
    filters?: Omit<EvaluationDatasetItemQuery, 'skip' | 'limit' | 'search'>,
  ): Promise<number>;
  findEvaluationDatasetItem(datasetId: string, itemId: string): Promise<IEvaluationDatasetItemRecord | null>;
  updateEvaluationDatasetItem(
    datasetId: string,
    itemId: string,
    data: Partial<Omit<IEvaluationDatasetItem, 'id'>>,
  ): Promise<IEvaluationDatasetItemRecord | null>;
  deleteEvaluationDatasetItem(datasetId: string, itemId: string): Promise<boolean>;

  createEvaluationSuite(
    suite: Omit<IEvaluationSuite, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IEvaluationSuite>;
  updateEvaluationSuite(
    id: string,
    data: Partial<Omit<IEvaluationSuite, 'tenantId' | 'key' | 'createdBy'>>,
  ): Promise<IEvaluationSuite | null>;
  deleteEvaluationSuite(id: string): Promise<boolean>;
  findEvaluationSuiteById(id: string): Promise<IEvaluationSuite | null>;
  findEvaluationSuiteByKey(key: string, projectId?: string): Promise<IEvaluationSuite | null>;
  listEvaluationSuites(filters?: {
    projectId?: string;
    targetKey?: string;
    datasetKey?: string;
    search?: string;
  }): Promise<IEvaluationSuite[]>;

  createEvaluationRun(
    run: Omit<IEvaluationRun, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IEvaluationRun>;
  updateEvaluationRun(
    id: string,
    data: Partial<Omit<IEvaluationRun, 'tenantId' | 'suiteKey' | 'createdBy' | 'actorType' | 'apiTokenId'>>,
  ): Promise<IEvaluationRun | null>;
  findEvaluationRunById(id: string): Promise<IEvaluationRun | null>;
  /** Removes a run with the item results it holds. True when a run was removed. */
  deleteEvaluationRun(id: string): Promise<boolean>;
  listEvaluationRuns(filters?: {
    projectId?: string;
    suiteKey?: string;
    status?: EvaluationRunStatus;
    statuses?: EvaluationRunStatus[];
    limit?: number;
    skip?: number;
  }): Promise<IEvaluationRun[]>;
  /** Atomic `pending` -> `running` (sets startedAt + heartbeatAt); null when the run is not pending. */
  claimEvaluationRun(id: string, startedAt: Date): Promise<IEvaluationRun | null>;
  /** Sets heartbeatAt only while the run is `running`. */
  touchEvaluationRun(id: string, at: Date): Promise<boolean>;
  /**
   * pending -> cancelled; running -> cancelRequestedAt (status unchanged);
   * terminal -> the run unchanged; missing -> null. Each transition is atomic.
   */
  requestEvaluationRunCancel(id: string, at: Date): Promise<IEvaluationRun | null>;
  /** Fails `running` runs whose `heartbeatAt ?? startedAt` is older than the cutoff; returns how many changed. */
  failStaleEvaluationRuns(heartbeatBefore: Date, message: string): Promise<number>;
  /**
   * Fails `pending` runs created before the cutoff, in one conditional write: a run a worker claims meanwhile is
   * `running` and is not touched. Returns how many changed.
   */
  expirePendingEvaluationRuns(createdBefore: Date, message: string): Promise<number>;
  /**
   * Tenant-wide (no project filter), items projected out, ordered by createdAt then id. `after` continues from the
   * last run of an earlier page (keyset paging: runs that leave the statuses meanwhile do not shift the pages).
   */
  listEvaluationRunsByStatus(
    statuses: EvaluationRunStatus[],
    opts?: { createdBefore?: Date; limit?: number; after?: { createdAt: Date; id: string } },
  ): Promise<IEvaluationRun[]>;
  /** Like listEvaluationRuns, but `items` is projected out (returned as `[]`). */
  listEvaluationRunSummaries(filters: {
    projectId?: string;
    suiteKey?: string;
    status?: EvaluationRunStatus;
    statuses?: EvaluationRunStatus[];
    limit?: number;
    skip?: number;
  }): Promise<IEvaluationRun[]>;
  countEvaluationRuns(filters: {
    projectId?: string;
    suiteKey?: string;
    status?: EvaluationRunStatus;
    statuses?: EvaluationRunStatus[];
  }): Promise<number>;
  /**
   * Atomic shallow merge of top-level metadata blocks (`undefined` unsets a
   * key). With `unlessParityStatusIn` the write is skipped (null returned)
   * when `metadata.parity.status` is in the list.
   */
  patchEvaluationDatasetMetadata(
    id: string,
    patch: Record<string, unknown>,
    opts?: { unlessParityStatusIn?: string[] },
  ): Promise<IEvaluationDataset | null>;

  // ── Red-team operations (tenant-specific) ──
  createRedTeamCampaign(
    campaign: Omit<IRedTeamCampaign, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IRedTeamCampaign>;
  updateRedTeamCampaign(
    id: string,
    data: Partial<Omit<IRedTeamCampaign, 'tenantId' | 'key' | 'createdBy'>>,
  ): Promise<IRedTeamCampaign | null>;
  deleteRedTeamCampaign(id: string): Promise<boolean>;
  findRedTeamCampaignById(id: string): Promise<IRedTeamCampaign | null>;
  findRedTeamCampaignByKey(key: string, projectId?: string): Promise<IRedTeamCampaign | null>;
  listRedTeamCampaigns(filters?: {
    projectId?: string;
    targetKind?: IRedTeamCampaign['targetKind'];
    search?: string;
  }): Promise<IRedTeamCampaign[]>;

  createRedTeamRun(
    run: Omit<IRedTeamRun, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IRedTeamRun>;
  updateRedTeamRun(
    id: string,
    data: Partial<Omit<IRedTeamRun, 'tenantId' | 'campaignKey' | 'createdBy'>>,
  ): Promise<IRedTeamRun | null>;
  /** A malformed id finds nothing (null), never throws. */
  findRedTeamRunById(id: string): Promise<IRedTeamRun | null>;
  listRedTeamRuns(filters?: {
    projectId?: string;
    campaignKey?: string;
    status?: RedTeamRunStatus | RedTeamRunStatus[];
    limit?: number;
    skip?: number;
    /** Leave the embedded attempts out of each run (list views); they come back as []. */
    omitAttempts?: boolean;
  }): Promise<IRedTeamRun[]>;
  countRedTeamRuns(filters?: {
    projectId?: string;
    campaignKey?: string;
    status?: RedTeamRunStatus | RedTeamRunStatus[];
  }): Promise<number>;
  /**
   * Apply `data` only when the stored run matches `guard` (compare-and-set, one
   * atomic statement). Returns the updated run, or null when nothing matched.
   * Used to claim a pending run, renew a lease, request a stop, and finish or
   * reap a run without overwriting a newer state.
   */
  updateRedTeamRunIf(
    id: string,
    guard: IRedTeamRunGuard,
    data: Partial<Omit<IRedTeamRun, 'tenantId' | 'campaignKey' | 'createdBy'>>,
  ): Promise<IRedTeamRun | null>;
  /**
   * Runs the reaper should end, attempts left out: running with `leaseUntil`
   * before `leaseExpiredBefore`; running without a lease (recorded before
   * leases) and `updatedAt` before `legacyUpdatedBefore`; pending with
   * `createdAt` before `pendingCreatedBefore`.
   */
  listStaleRedTeamRuns(params: {
    leaseExpiredBefore: Date;
    legacyUpdatedBefore: Date;
    pendingCreatedBefore: Date;
    limit?: number;
  }): Promise<IRedTeamRun[]>;
  /** Delete a run and its attempt rows. */
  deleteRedTeamRun(id: string): Promise<boolean>;

  /**
   * Insert or update attempt rows, keyed by (runId, attemptKey). An update
   * replaces every field except `review`: a row's `review` is stored only when
   * the row is inserted (a legacy run's migration carries it that way), and
   * afterwards only setRedTeamRunAttemptReview writes it.
   */
  upsertRedTeamRunAttempts(rows: Array<Omit<IRedTeamRunAttempt, '_id' | 'createdAt' | 'updatedAt'>>): Promise<void>;
  /** A run's attempt rows in `seq` order. */
  listRedTeamRunAttempts(runId: string, opts?: { limit?: number; skip?: number }): Promise<IRedTeamRunAttempt[]>;
  countRedTeamRunAttempts(runId: string): Promise<number>;
  findRedTeamRunAttempt(runId: string, attemptKey: string): Promise<IRedTeamRunAttempt | null>;
  /** Set (or clear, with null) one attempt's review in place. Returns false when the row does not exist. */
  setRedTeamRunAttemptReview(runId: string, attemptKey: string, review: IRedTeamReview | null): Promise<boolean>;
  deleteRedTeamRunAttempts(runId: string): Promise<number>;

  createRedTeamCustomProbe(
    probe: Omit<IRedTeamCustomProbe, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IRedTeamCustomProbe>;
  updateRedTeamCustomProbe(
    id: string,
    data: Partial<Omit<IRedTeamCustomProbe, 'tenantId' | 'key' | 'createdBy'>>,
  ): Promise<IRedTeamCustomProbe | null>;
  deleteRedTeamCustomProbe(id: string): Promise<boolean>;
  findRedTeamCustomProbeById(id: string): Promise<IRedTeamCustomProbe | null>;
  findRedTeamCustomProbeByKey(key: string, projectId?: string): Promise<IRedTeamCustomProbe | null>;
  listRedTeamCustomProbes(filters?: {
    projectId?: string;
    search?: string;
  }): Promise<IRedTeamCustomProbe[]>;

  // ── Analysis operations (tenant-specific) ──
  createAnalysisDefinition(
    definition: Omit<IAnalysisDefinition, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IAnalysisDefinition>;
  updateAnalysisDefinition(
    id: string,
    data: Partial<Omit<IAnalysisDefinition, 'tenantId' | 'key' | 'createdBy'>>,
  ): Promise<IAnalysisDefinition | null>;
  deleteAnalysisDefinition(id: string): Promise<boolean>;
  findAnalysisDefinitionById(id: string): Promise<IAnalysisDefinition | null>;
  findAnalysisDefinitionByKey(key: string, projectId?: string): Promise<IAnalysisDefinition | null>;
  listAnalysisDefinitions(filters?: {
    projectId?: string;
    search?: string;
  }): Promise<IAnalysisDefinition[]>;

  createAnalysisConversation(
    conversation: Omit<IAnalysisConversation, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IAnalysisConversation>;
  updateAnalysisConversation(
    id: string,
    data: Partial<Omit<IAnalysisConversation, 'tenantId' | 'key' | 'createdBy'>>,
  ): Promise<IAnalysisConversation | null>;
  deleteAnalysisConversation(id: string): Promise<boolean>;
  findAnalysisConversationById(id: string): Promise<IAnalysisConversation | null>;
  findAnalysisConversationByKey(key: string, projectId?: string): Promise<IAnalysisConversation | null>;
  listAnalysisConversations(filters?: {
    projectId?: string;
    source?: AnalysisConversationSource;
    tag?: string;
    search?: string;
    limit?: number;
    skip?: number;
  }): Promise<IAnalysisConversation[]>;

  createAnalysisRun(
    run: Omit<IAnalysisRun, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IAnalysisRun>;
  /** Changes the fields given; `error: null` removes a stored error. */
  updateAnalysisRun(id: string, data: AnalysisRunUpdate): Promise<IAnalysisRun | null>;
  /**
   * Stores a run whose job stopped as `failed` (with `error` and `finishedAt`), in one conditional write: only while
   * it is still in `expected.status` and nothing wrote it since `expected.staleBefore` (`updatedAt`, else
   * `createdAt`). The job's heartbeat and result write `updatedAt`, so they win over a reader's stale snapshot.
   * Returns the failed run, or null when it no longer matched (or is gone).
   */
  failStoppedAnalysisRun(
    id: string,
    expected: { status: 'pending' | 'running'; staleBefore: Date },
    failure: { error: string; finishedAt: Date },
  ): Promise<IAnalysisRun | null>;
  findAnalysisRunById(id: string): Promise<IAnalysisRun | null>;
  listAnalysisRuns(filters?: {
    projectId?: string;
    definitionKey?: string;
    status?: AnalysisRunStatus;
    limit?: number;
    skip?: number;
  }): Promise<IAnalysisRun[]>;

  /** Insert or replace the result of (projectId, definitionKey, sourceKind, sourceId); createdAt survives. */
  upsertAnalysisResult(
    result: Omit<IAnalysisResult, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IAnalysisResult>;
  findAnalysisResultById(id: string): Promise<IAnalysisResult | null>;
  /**
   * `sort: 'confidence'` = minConfidence ascending, then analyzedAt descending (the review queue);
   * `'recent'` (default) = analyzedAt descending. `limit` defaults to 50, at most 5000.
   */
  listAnalysisResults(
    filters: AnalysisResultFilter & { sort?: 'recent' | 'confidence'; limit?: number; skip?: number },
  ): Promise<IAnalysisResult[]>;
  countAnalysisResults(filters: AnalysisResultFilter): Promise<number>;
  /** Sets `review` and clears `needsReview`. */
  updateAnalysisResultReview(id: string, review: IAnalysisResultReview): Promise<IAnalysisResult | null>;
  deleteAnalysisResultsForDefinition(projectId: string, definitionKey: string): Promise<number>;

  // ── PII policy operations (tenant-specific) ──
  createPiiPolicy(
    policy: Omit<IPiiPolicy, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IPiiPolicy>;
  updatePiiPolicy(
    id: string,
    data: Partial<Omit<IPiiPolicy, 'tenantId' | 'key' | 'createdBy'>>,
  ): Promise<IPiiPolicy | null>;
  deletePiiPolicy(id: string): Promise<boolean>;
  findPiiPolicyById(id: string): Promise<IPiiPolicy | null>;
  /** `projectId` semantics as documented on `findGuardrailByKey`. */
  findPiiPolicyByKey(key: string, projectId?: string | null): Promise<IPiiPolicy | null>;
  listPiiPolicies(filters?: {
    projectId?: string;
    enabled?: boolean;
    search?: string;
  }): Promise<IPiiPolicy[]>;

  // ── PII scan logs (metadata of PII API calls: no text, values or vault) ──
  createPiiScanLog(log: Omit<IPiiScanLog, '_id' | 'createdAt'>): Promise<void>;
  /** Newest first. */
  listPiiScanLogs(
    policyId: string,
    options?: { limit?: number; skip?: number; from?: Date; to?: Date },
  ): Promise<IPiiScanLog[]>;

  // ── Alert rule operations (tenant-specific) ──
  // `projectId`, when given, filters by project inside the query (a rule of
  // another project reads as missing).
  createAlertRule(
    rule: Omit<IAlertRule, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IAlertRule>;
  updateAlertRule(
    id: string,
    data: Partial<Omit<IAlertRule, 'tenantId' | 'createdBy'>>,
    projectId?: string,
  ): Promise<IAlertRule | null>;
  deleteAlertRule(id: string, projectId?: string): Promise<boolean>;
  findAlertRuleById(id: string, projectId?: string): Promise<IAlertRule | null>;
  listAlertRules(
    tenantId: string,
    filters?: { projectId?: string; enabled?: boolean },
  ): Promise<IAlertRule[]>;

  // ── Alert event (history) operations (tenant-specific) ──
  createAlertEvent(
    event: Omit<IAlertEvent, '_id'>,
  ): Promise<IAlertEvent>;
  findAlertEventById(id: string, projectId?: string): Promise<IAlertEvent | null>;
  listAlertEvents(
    tenantId: string,
    options?: {
      projectId?: string;
      ruleId?: string;
      status?: AlertEventStatus;
      /** Clamped to 1..200. */
      limit?: number;
      skip?: number;
    },
  ): Promise<IAlertEvent[]>;
  updateAlertEvent(
    id: string,
    data: Partial<IAlertEvent>,
  ): Promise<IAlertEvent | null>;
  countActiveAlerts(tenantId: string, projectId?: string): Promise<number>;
  /** Minimal (ruleId, firedAt) rows of alert events fired at or after `since`, newest first (one fire = one event). Capped. */
  listAlertFirings(
    tenantId: string,
    options: { projectId?: string; since: Date; limit?: number },
  ): Promise<Array<{ ruleId: string; firedAt: Date }>>;

  // ── Alert delivery log (tenant-specific) ──
  createAlertDeliveries(rows: Array<Omit<IAlertDelivery, '_id'>>): Promise<void>;
  /** Newest first; clamped to 1..200. */
  listAlertDeliveries(
    tenantId: string,
    options: { incidentId?: string; ruleId?: string; limit?: number },
  ): Promise<IAlertDelivery[]>;
  /** Retention: removes rows whose attemptAt is older than `before`; returns the number removed. */
  pruneAlertDeliveries(before: Date): Promise<number>;

  // ── Scheduler claims (tenant-specific; exactly-once primitive) ──
  /**
   * Insert-once claim: true only for the single caller that created `key`
   * (the database arbitrates); false when it was already claimed.
   */
  claimSchedulerSlot(key: string, expiresAt: Date): Promise<boolean>;
  /**
   * A lease on `key` (the same table, so no migration): taken, in one atomic step decided by the database, only when the
   * key is not held or its holder's lease ended (`expiresAt <= now`). True for the single caller that took it, on every
   * node. The holder frees it with {@link releaseSchedulerLease}; a holder that dies just lets it run out.
   */
  claimSchedulerLease(key: string, now: Date, expiresAt: Date): Promise<boolean>;
  /**
   * Frees a lease, only while it still is the one that ends at `expiresAt`: a lease that ended and was taken by another
   * holder in the meantime is left alone.
   */
  releaseSchedulerLease(key: string, expiresAt: Date): Promise<void>;
  /** Retention: removes claims whose expiresAt is before `olderThan`; returns the number removed. */
  cleanupSchedulerClaims(olderThan: Date): Promise<number>;

  // ── Retention primitives (tenant-specific; src/lib/retention) ──
  // `collection` and every field name come from the retention registry. A
  // collection or table that does not exist yet counts as empty.
  /** Rows matching the filter (a preview of what a sweep would remove). */
  retentionCount(collection: string, filter: RetentionFilter): Promise<number>;
  /** Deletes up to `limit` matching rows; returns the number deleted. */
  retentionDeleteBatch(collection: string, filter: RetentionFilter, limit: number): Promise<number>;
  /**
   * Clears the content fields of up to `limit` matching rows that still hold any of them; returns the number changed.
   * `cursor`, when given, receives where the batch got to (RetentionBatchCursor) if the provider batches in time order.
   */
  retentionRedactBatch(
    collection: string,
    filter: RetentionFilter,
    fields: RetentionRedactField[],
    limit: number,
    cursor?: RetentionBatchCursor,
  ): Promise<number>;
  /** Rows matching the filter that still hold content in any of `fields` (the redaction preview). */
  retentionCountRedactable(collection: string, filter: RetentionFilter, fields: RetentionRedactField[]): Promise<number>;
  /**
   * The distinct non-empty values of `field` among up to `limit` matching rows (the parent ids of a cascade). `_id`
   * selects the row ids themselves, as strings (`_id` on MongoDB, `id` on SQLite and PostgreSQL).
   */
  retentionSelectValues(collection: string, filter: RetentionFilter, field: string, limit: number): Promise<string[]>;
  /** Deletes every row whose `field` is one of `values`; returns the number deleted. */
  retentionDeleteWhereIn(collection: string, field: string, values: string[]): Promise<number>;
  /**
   * Up to `limit` matching rows in id order, only those after `afterId` when given (a keyset walk over the rows
   * that point at files): each row's id and the values of `fields`.
   */
  retentionSelectRows(collection: string, filter: RetentionFilter, fields: string[], limit: number, afterId?: string): Promise<RetentionRow[]>;
  /** Deletes the rows with these ids; returns the number deleted. */
  retentionDeleteByIds(collection: string, ids: string[]): Promise<number>;
  /**
   * Deletes the row with this id only if it still matches the filter, in one statement: the claim a deletion through a
   * service takes before it removes anything that belongs to the row, so a row that changed after it was selected (a
   * turn started, an expiry renewed) stays. True when this call deleted the row.
   */
  retentionDeleteIfMatches(collection: string, filter: RetentionFilter, id: string): Promise<boolean>;
  /** Clears `fields` on the rows with these ids; returns the number changed. */
  retentionClearByIds(collection: string, ids: string[], fields: RetentionRedactField[]): Promise<number>;

  // ── Agent triggers (tenant-specific) ──
  createAgentTrigger(record: NewAgentTrigger): Promise<IAgentTrigger>;
  /** Scoped by tenant AND project: an id of another project's trigger is not found. */
  getAgentTrigger(id: string, tenantId: string, projectId: string): Promise<IAgentTrigger | null>;
  /** Oldest first. */
  listAgentTriggers(filter: { tenantId: string; projectId: string; agentKey?: string }): Promise<IAgentTrigger[]>;
  /**
   * The updated trigger, or null when it does not exist in that scope. A patch
   * with a `type` replaces the trigger's type settings as a whole: the settings
   * objects of its other types are dropped.
   */
  updateAgentTrigger(id: string, tenantId: string, projectId: string, patch: AgentTriggerPatch): Promise<IAgentTrigger | null>;
  deleteAgentTrigger(id: string, tenantId: string, projectId: string): Promise<boolean>;
  /** Removes every trigger of an agent (the agent was deleted); returns the number removed. */
  deleteAgentTriggersForAgent(tenantId: string, projectId: string, agentKey: string): Promise<number>;
  /** Enabled triggers whose `nextFireAt` is at or before `now`, the most overdue first. */
  listDueTriggers(now: Date, limit: number): Promise<IAgentTrigger[]>;
  /**
   * Moves `nextFireAt` from `from` to `next` (CAS: false when it is no longer
   * `from` — another scheduler advanced it, or an edit recomputed it).
   */
  advanceTriggerNextFire(id: string, from: Date, next: Date | null): Promise<boolean>;
  /**
   * Records the outcome of one fire (CAS on `lastFireAt`: an older fire landing
   * late never overwrites a newer one). False when a newer fire is recorded.
   */
  setTriggerFireResult(
    id: string,
    result: { fireAt: Date; status: 'started' | 'failed'; runId?: string | null; error?: string | null },
  ): Promise<boolean>;
  /** The trigger whose `webhook` has this hook id (tenant DB), or null. */
  findAgentTriggerByHookId(hookId: string): Promise<IAgentTrigger | null>;
  /** The connector triggers bound to a subscription (tenant DB), oldest first. */
  listAgentTriggersBySubscription(subscriptionId: string): Promise<IAgentTrigger[]>;
  /** How many connector triggers are bound to a subscription; `enabledOnly` counts the enabled ones. */
  countAgentTriggersBySubscription(subscriptionId: string, opts?: { enabledOnly?: boolean }): Promise<number>;

  // ── Agent trigger webhook deliveries (tenant-specific) ──
  recordAgentTriggerDelivery(record: Omit<IAgentTriggerDelivery, '_id'>): Promise<IAgentTriggerDelivery>;
  /** Newest first; `before` = a delivery id of the previous page (the rows after it). */
  listAgentTriggerDeliveries(filter: {
    tenantId: string;
    projectId: string;
    triggerId: string;
    limit: number;
    before?: string;
  }): Promise<IAgentTriggerDelivery[]>;
  /** Retention: removes up to `batchSize` deliveries whose `expiresAt` is before `olderThan`. */
  cleanupAgentTriggerDeliveryRetention(options: { olderThan: Date; batchSize: number }): Promise<{ deletedCount: number }>;
  /** Removes a trigger's delivery log (the trigger, or its agent, was deleted). */
  deleteAgentTriggerDeliveries(triggerId: string): Promise<number>;

  // ── Alert evaluation state (tenant-specific) ──
  listAlertStates(filter: IAlertStateFilter): Promise<IAlertState[]>;
  /** Keyed by the unique (tenantId, ruleId, entityKey). */
  upsertAlertState(state: Omit<IAlertState, '_id' | 'updatedAt'>): Promise<IAlertState>;
  deleteAlertStates(filter: { ruleId: string; entityKeys?: string[] }): Promise<number>;

  // ── Alert channel library (tenant-wide; lazily created storage) ──
  listAlertChannelLibrary(tenantId: string): Promise<IAlertChannelLibraryEntry[]>;
  findAlertChannelLibraryEntry(id: string): Promise<IAlertChannelLibraryEntry | null>;
  createAlertChannelLibraryEntry(
    entry: Omit<IAlertChannelLibraryEntry, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IAlertChannelLibraryEntry>;
  updateAlertChannelLibraryEntry(
    id: string,
    data: Partial<Pick<IAlertChannelLibraryEntry, 'name' | 'config'>>,
  ): Promise<IAlertChannelLibraryEntry | null>;
  deleteAlertChannelLibraryEntry(id: string): Promise<boolean>;

  // ── Incident operations (tenant-specific) ──
  createIncident(
    incident: Omit<IIncident, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IIncident>;
  updateIncident(
    id: string,
    data: Partial<Omit<IIncident, 'tenantId' | 'alertEventId' | 'ruleId'>>,
    projectId?: string,
  ): Promise<IIncident | null>;
  findIncidentById(id: string, projectId?: string): Promise<IIncident | null>;
  findIncidentByAlertEventId(alertEventId: string): Promise<IIncident | null>;
  listIncidents(
    tenantId: string,
    options?: {
      projectId?: string;
      ruleId?: string;
      status?: IncidentStatus;
      severity?: IncidentSeverity;
      entityKey?: string;
      module?: AlertModule;
      /** Only rows whose `updatedAt` is strictly after this instant (live refresh). */
      updatedAfter?: Date;
      /** Only rows fired at or after this instant. */
      firedAfter?: Date;
      /** Case/Turkish-i-insensitive substring over ruleName, entityKey and metric (literal, no wildcards). */
      q?: string;
      /** A user id, or null for unassigned. Undefined = no filter. */
      assignee?: string | null;
      /** true = snoozedUntil in the future; false = not snoozed (never snoozed or expired). */
      snoozed?: boolean;
      /** Row to leave out (similar incidents). */
      excludeId?: string;
      /** Default `-firedAt`. A leading `-` is descending; severity ranks critical > warning > info. */
      sort?: IncidentSort;
      /** Clamped to 1..200. */
      limit?: number;
      skip?: number;
    },
  ): Promise<IIncident[]>;
  /**
   * The minimal fields stats need, for a project: incidents fired at/after `firedSince`
   * and/or resolved at/after `resolvedSince` (union), newest first, at most `limit` (<= 5000).
   */
  listIncidentStatRows(
    projectId: string,
    options: { firedSince?: Date; resolvedSince?: Date; limit?: number },
  ): Promise<IIncidentStatRow[]>;
  countIncidents(
    tenantId: string,
    options?: { projectId?: string; status?: IncidentStatus },
  ): Promise<number>;
  /** Incident counts per status for one project (every status present, 0 when none). */
  countIncidentsByStatus(projectId: string): Promise<Record<IncidentStatus, number>>;

  // ── RAG Module operations (tenant-specific) ──
  createRagModule(
    ragModule: Omit<IRagModule, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IRagModule>;
  updateRagModule(
    id: string,
    data: Partial<Omit<IRagModule, 'tenantId' | 'key' | 'createdBy'>>,
  ): Promise<IRagModule | null>;
  /**
   * Atomically add to a module's `totalDocuments` / `totalChunks` (negative
   * subtracts; each total is clamped at 0). Ingests into one module run
   * concurrently (parallel crawl pages, the ingest queue), so a
   * read-modify-write through `updateRagModule` loses updates.
   */
  incrementRagModuleTotals(
    id: string,
    delta: { documents?: number; chunks?: number },
  ): Promise<void>;
  deleteRagModule(id: string): Promise<boolean>;
  findRagModuleById(id: string): Promise<IRagModule | null>;
  findRagModuleByKey(key: string, projectId?: string): Promise<IRagModule | null>;
  listRagModules(filters?: {
    projectId?: string;
    status?: IRagModule['status'];
    search?: string;
  }): Promise<IRagModule[]>;

  // ── RAG Document operations (tenant-specific) ──
  createRagDocument(
    doc: Omit<IRagDocument, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IRagDocument>;
  updateRagDocument(
    id: string,
    data: Partial<Omit<IRagDocument, 'tenantId' | 'ragModuleKey' | 'createdBy'>>,
  ): Promise<IRagDocument | null>;
  /**
   * `updateRagDocument` that answers the row as it was just before this write, read in the same atomic step
   * (null when there is no such document). The module totals move by what a lifecycle write changed, so the
   * "before" must be the row this write replaced, not a copy read earlier: two re-ingests, an ingest and a
   * delete can overlap on one document.
   */
  updateRagDocumentReturningPrevious(
    id: string,
    data: Partial<Omit<IRagDocument, 'tenantId' | 'ragModuleKey' | 'createdBy'>>,
  ): Promise<IRagDocument | null>;
  deleteRagDocument(id: string): Promise<boolean>;
  /** `deleteRagDocument` that answers the row it removed, read in the same atomic step (null when there was none). */
  deleteRagDocumentReturningPrevious(id: string): Promise<IRagDocument | null>;
  findRagDocumentById(id: string): Promise<IRagDocument | null>;
  findRagDocumentByFileName(
    ragModuleKey: string,
    fileName: string,
    projectId?: string,
  ): Promise<IRagDocument | null>;
  /** Every document of the module with exactly this name, newest first (the project scope of findRagDocumentByFileName). */
  listRagDocumentsByFileName(
    ragModuleKey: string,
    fileName: string,
    projectId?: string,
  ): Promise<IRagDocument[]>;
  listRagDocuments(
    ragModuleKey: string,
    filters?: RagDocumentListFilters,
  ): Promise<IRagDocument[]>;
  countRagDocuments(
    ragModuleKey: string,
    projectId?: string,
    filters?: Pick<
      RagDocumentListFilters,
      'status' | 'search' | 'folderId' | 'ids' | 'access' | 'aclMode' | 'aclManaged' | 'withUnscoped'
    >,
  ): Promise<number>;
  /**
   * Documents per folder: `folderId` → how many, with the key `''` for the top level (a document with no folder, or
   * an empty one). Counts exactly the documents `countRagDocuments` counts for the same `projectId` and filters, so
   * an `access` filter counts what that caller can list. A folder without documents is absent.
   */
  countRagDocumentsByFolder(
    ragModuleKey: string,
    projectId: string | undefined,
    filters?: Pick<RagDocumentListFilters, 'access' | 'withUnscoped'>,
  ): Promise<Record<string, number>>;
  /** Ids only, newest first — for access filters that name documents. `limit` is required. */
  listRagDocumentIds(
    ragModuleKey: string,
    filters: RagDocumentListFilters & { limit: number },
  ): Promise<string[]>;
  /** Several documents at once, without `sourceText`. Ids that do not exist are skipped. */
  findRagDocumentsByIds(ids: string[]): Promise<IRagDocument[]>;

  // ── RAG Chunk operations (tenant-specific) ──
  bulkInsertRagChunks(
    chunks: Omit<IRagChunk, '_id' | 'createdAt'>[],
  ): Promise<void>;
  findRagChunksByVectorIds(vectorIds: string[]): Promise<IRagChunk[]>;
  findRagChunksByDocumentId(documentId: string): Promise<IRagChunk[]>;
  /**
   * One page of a document's chunk rows in `chunkIndex` order (ties by insertion), with how many rows the document has:
   * the records list of a table document, which can hold tens of thousands of rows.
   */
  findRagChunksPageByDocumentId(
    documentId: string,
    page: { limit: number; offset: number },
  ): Promise<{ chunks: IRagChunk[]; total: number }>;
  deleteRagChunksByDocumentId(documentId: string): Promise<number>;
  /** The chunk rows of one document with these vector ids (one ingest run's); the document's other rows stay. */
  deleteRagChunksByVectorIds(documentId: string, vectorIds: string[]): Promise<number>;

  // ── RAG Query Log operations (tenant-specific) ──
  createRagQueryLog(
    log: Omit<IRagQueryLog, '_id' | 'createdAt'>,
  ): Promise<IRagQueryLog>;
  /** The module's queries, newest first. */
  listRagQueryLogs(
    ragModuleKey: string,
    options?: RagQueryLogListOptions & { limit?: number; skip?: number },
  ): Promise<IRagQueryLog[]>;
  /** How many rows `listRagQueryLogs` has under the same filter, ignoring its limit and skip: a page's total. */
  countRagQueryLogEntries(ragModuleKey: string, options?: RagQueryLogListOptions): Promise<number>;
  countRagQueryLogs(
    ragModuleKey: string,
    options?: { from?: Date; to?: Date; projectId?: string },
  ): Promise<{
    total: number;
    avgLatencyMs: number;
    /** Queries that returned no matches at all. */
    zeroMatchCount: number;
    /**
     * Queries where the store DID return candidates and the minScore threshold
     * discarded every one of them — a tuning problem, not a content gap.
     */
    minScoreFilteredCount: number;
  }>;
  /**
   * Histogram of the best score per query, bucketed to one decimal, so the
   * minScore slider can be set against the module's real distribution instead
   * of guessed at.
   */
  aggregateRagQueryScoreDistribution(
    ragModuleKey: string,
    options?: { from?: Date; to?: Date; projectId?: string },
  ): Promise<Array<{ bucket: string; count: number }>>;
  /** Retention: query text is stored in full, so this table cannot grow forever. */
  deleteRagQueryLogsOlderThan(before: Date, ragModuleKey?: string): Promise<number>;

  // ── RAG module teardown (tenant-specific) ──
  /**
   * Deleting a module used to orphan every document, chunk and vector it owned.
   * These make the cascade expressible.
   */
  deleteRagDocumentsByModuleKey(ragModuleKey: string): Promise<number>;
  deleteRagChunksByModuleKey(ragModuleKey: string): Promise<number>;
  /**
   * How many modules point at the same vector index. Two modules sharing one
   * index silently cross-contaminate unless isolation is on.
   */
  countRagModulesByVectorIndexKey(
    vectorIndexKey: string,
    options?: { projectId?: string; excludeKey?: string },
  ): Promise<number>;

  // ── RAG re-index runs (tenant-specific) ──
  createRagReindexRun(
    run: Omit<IRagReindexRun, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IRagReindexRun>;
  updateRagReindexRun(
    key: string,
    data: Partial<Omit<IRagReindexRun, 'tenantId' | 'key' | 'createdBy'>>,
  ): Promise<IRagReindexRun | null>;
  findRagReindexRunByKey(key: string): Promise<IRagReindexRun | null>;
  listRagReindexRuns(filters?: {
    ragModuleKey?: string;
    projectId?: string;
    statuses?: IRagReindexRun['status'][];
    limit?: number;
  }): Promise<IRagReindexRun[]>;
  deleteRagReindexRun(key: string): Promise<boolean>;
  /**
   * Take ownership of a run in ONE atomic statement. Matches only when the run
   * is pending/queued/running AND it is unclaimed, already ours, or its
   * heartbeat is older than `staleBefore`. Returns null — without writing —
   * when another live worker owns it.
   */
  claimRagReindexRun(
    key: string,
    ownerId: string,
    staleBefore: Date,
  ): Promise<IRagReindexRun | null>;
  /** Refresh the heartbeat while still held; false means the claim was lost. */
  touchRagReindexRunClaim(key: string, ownerId: string): Promise<boolean>;
  /** Give the claim up, only if we still hold it. */
  releaseRagReindexRunClaim(key: string, ownerId: string): Promise<void>;

  // ── Knowledge Engine folders (tenant-specific) ──
  /** Atomically add one to the module's `aclRevision` (absent counts as 0). */
  bumpRagModuleAclRevision(ragModuleKey: string, projectId?: string): Promise<void>;
  createRagFolder(
    folder: Omit<IRagFolder, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IRagFolder>;
  /** `undefined` in `data` for parentId / ancestorIds / aclMode / aclManaged / source clears the field. */
  updateRagFolder(
    id: string,
    data: Partial<Pick<IRagFolder, 'name' | 'parentId' | 'ancestorIds' | 'aclMode' | 'aclManaged' | 'source' | 'updatedBy'>>,
  ): Promise<IRagFolder | null>;
  findRagFolderById(id: string): Promise<IRagFolder | null>;
  findRagFolderBySource(
    ragModuleKey: string,
    sourceId: string,
    externalId: string,
    projectId?: string,
  ): Promise<IRagFolder | null>;
  /**
   * Folders of a module. `parentId: null` = top-level folders only; `ancestorId`
   * = every folder below that one (its whole subtree, the folder itself excluded).
   */
  listRagFolders(
    ragModuleKey: string,
    filters?: { projectId?: string; parentId?: string | null; ancestorId?: string; ids?: string[]; sourceId?: string },
  ): Promise<IRagFolder[]>;
  deleteRagFolder(id: string): Promise<boolean>;
  deleteRagFoldersByModuleKey(ragModuleKey: string, projectId?: string): Promise<number>;

  // ── Knowledge Engine permissions (tenant-specific) ──
  listRagAclEntries(
    ragModuleKey: string,
    filters?: {
      projectId?: string;
      nodeType?: IRagAclEntry['nodeType'];
      nodeId?: string;
      nodeIds?: string[];
      principals?: string[];
    },
  ): Promise<IRagAclEntry[]>;
  /** Distinct nodes holding at least one of `principals` (one indexed read per query). */
  listRagAclNodesForPrincipals(
    ragModuleKey: string,
    principals: string[],
    projectId?: string,
  ): Promise<Array<{ nodeType: IRagAclEntry['nodeType']; nodeId: string }>>;
  /** Whether the node has any entry at all. */
  hasRagAclEntries(
    ragModuleKey: string,
    nodeType: IRagAclEntry['nodeType'],
    nodeId: string,
    projectId?: string,
  ): Promise<boolean>;
  /**
   * How many entries each of `nodeIds` holds: node id → count. A node without entries is absent from the record.
   * Built for pages of at most 1000 ids.
   */
  countRagAclEntriesByNode(
    ragModuleKey: string,
    filter: { projectId?: string; nodeType: RagAclNodeType; nodeIds: string[] },
  ): Promise<Record<string, number>>;
  /**
   * How many DISTINCT nodes of that type hold at least one entry. With `principalPrefix`, only entries whose
   * principal starts with it count (a literal prefix: no wildcard, case-sensitive). A prefix no principal can start
   * with (an empty one, or one with a control character) matches nothing; leave it out to count every entry.
   */
  countRagAclNodes(
    ragModuleKey: string,
    filter: { projectId?: string; nodeType: RagAclNodeType; principalPrefix?: string },
  ): Promise<number>;
  /** Replace every entry of one node with `entries` (an empty list removes them all). */
  replaceRagAclEntries(
    ragModuleKey: string,
    node: { type: IRagAclEntry['nodeType']; id: string },
    entries: Array<Omit<IRagAclEntry, '_id' | 'ragModuleKey' | 'nodeType' | 'nodeId' | 'createdAt'>>,
    projectId?: string,
  ): Promise<void>;
  deleteRagAclEntriesByModuleKey(ragModuleKey: string, projectId?: string): Promise<number>;
  /**
   * Remove every entry of the tenant, whatever its module, project or node, whose principal starts with
   * `prefix`. The prefix is a literal string: no wildcard, case-sensitive. An empty prefix removes
   * nothing. Returns how many entries were removed.
   */
  deleteRagAclEntriesByPrincipalPrefix(prefix: string): Promise<number>;
  /**
   * The display names entries carry, tenant-wide (every module and project): the distinct principals that start with
   * `principalPrefix` (literal, case-sensitive; an empty one matches nothing) and have a non-empty `label`, one label
   * each, ordered by principal: the label of an entry a connected source wrote (`managed: 'sync'`) wins over one written
   * in the console, and the greatest wins among equals. Default `limit` 5000, at most 20000.
   */
  listRagAclPrincipalLabels(
    principalPrefix: string,
    options?: { limit?: number },
  ): Promise<Array<{ principal: string; label: string }>>;

  // ── Knowledge Engine identity directories (tenant-specific) ──
  upsertRagIdentityDomain(
    domain: Omit<IRagIdentityDomain, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IRagIdentityDomain>;
  findRagIdentityDomain(key: string): Promise<IRagIdentityDomain | null>;
  listRagIdentityDomains(): Promise<IRagIdentityDomain[]>;
  /** Deletes the domain, its users and its links. */
  deleteRagIdentityDomain(key: string): Promise<boolean>;
  /** Insert or replace users by (domain, extId). */
  upsertRagIdentityUsers(
    domain: string,
    users: Array<Omit<IRagIdentityUser, '_id' | 'domain'>>,
  ): Promise<number>;
  /** Delete the domain's users whose syncRunId differs from `keepRunId`. */
  pruneRagIdentityUsers(domain: string, keepRunId: string): Promise<number>;
  /** Users of a domain whose `field` equals one of `values` (values compared lower-cased, except extId). */
  findRagIdentityUsers(
    domain: string,
    field: 'extId' | 'email' | 'upn' | `attr:${string}`,
    values: string[],
  ): Promise<IRagIdentityUser[]>;
  /**
   * `extIds` keeps only these users (an empty list: none) and `excludeExtIds` leaves these out; ids are compared as
   * given and `total` counts what remains. Each list is meant for at most 50000 ids.
   */
  listRagIdentityUsers(
    domain: string,
    options?: { search?: string; limit?: number; offset?: number; extIds?: string[]; excludeExtIds?: string[] },
  ): Promise<{ users: IRagIdentityUser[]; total: number }>;
  /** Every group id found in the `groups` of the domain's users, with how many users hold it, ordered by id. */
  listRagIdentityGroupCounts(domain: string): Promise<Array<{ id: string; users: number }>>;
  listRagIdentityLinks(filters?: {
    domain?: string;
    consoleKind?: IRagIdentityLink['consoleKind'];
    consoleIds?: string[];
  }): Promise<IRagIdentityLink[]>;
  createRagIdentityLink(
    link: Omit<IRagIdentityLink, '_id' | 'createdAt'>,
  ): Promise<IRagIdentityLink>;
  deleteRagIdentityLink(id: string): Promise<boolean>;

  // ── Reranker operations (tenant-specific) ──
  createReranker(
    reranker: Omit<IReranker, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IReranker>;
  updateReranker(
    id: string,
    data: Partial<Omit<IReranker, 'tenantId' | 'key' | 'createdBy'>>,
  ): Promise<IReranker | null>;
  deleteReranker(id: string): Promise<boolean>;
  findRerankerById(id: string): Promise<IReranker | null>;
  findRerankerByKey(key: string, projectId?: string): Promise<IReranker | null>;
  listRerankers(filters?: {
    projectId?: string;
    status?: RerankerStatus;
    search?: string;
  }): Promise<IReranker[]>;

  createRerankerRunLog(
    log: Omit<IRerankerRunLog, '_id' | 'createdAt'>,
  ): Promise<IRerankerRunLog>;
  /** `projectId`: only that project's rows (tenant-wide ones when it is empty). */
  listRerankerRunLogs(
    rerankerKey: string,
    options?: { limit?: number; skip?: number; from?: Date; to?: Date; projectId?: string },
  ): Promise<IRerankerRunLog[]>;

  // ── Web Search operations (tenant-specific) ──
  // ── Web search instances (tenant-specific; behavior on top of a websearch provider) ──
  createWebSearchInstance(
    instance: Omit<IWebSearchInstance, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IWebSearchInstance>;
  updateWebSearchInstance(
    id: string,
    data: Partial<Omit<IWebSearchInstance, '_id' | 'tenantId' | 'key' | 'createdBy' | 'createdAt'>>,
  ): Promise<IWebSearchInstance | null>;
  deleteWebSearchInstance(id: string): Promise<boolean>;
  /** Tenant-wide lookup by key (visibility is the service's concern). */
  findWebSearchInstanceByKey(tenantId: string, key: string): Promise<IWebSearchInstance | null>;
  listWebSearchInstances(tenantId: string, filters?: { providerKey?: string }): Promise<IWebSearchInstance[]>;

  createWebSearchRunLog(
    log: Omit<IWebSearchRunLog, '_id' | 'createdAt'>,
  ): Promise<IWebSearchRunLog>;
  listWebSearchRunLogs(
    searchKey: string,
    options?: { limit?: number; skip?: number; from?: Date; to?: Date },
  ): Promise<IWebSearchRunLog[]>;

  // ── Memory Store operations (tenant-specific) ──
  createMemoryStore(
    store: Omit<IMemoryStore, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IMemoryStore>;
  updateMemoryStore(
    id: string,
    data: Partial<Omit<IMemoryStore, 'tenantId' | 'key' | 'createdBy'>>,
  ): Promise<IMemoryStore | null>;
  deleteMemoryStore(id: string): Promise<boolean>;
  findMemoryStoreById(id: string): Promise<IMemoryStore | null>;
  findMemoryStoreByKey(key: string, projectId?: string): Promise<IMemoryStore | null>;
  listMemoryStores(filters?: {
    projectId?: string;
    status?: MemoryStoreStatus;
    search?: string;
  }): Promise<IMemoryStore[]>;

  // ── Memory Item operations (tenant-specific) ──
  createMemoryItem(
    item: Omit<IMemoryItem, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IMemoryItem>;
  updateMemoryItem(
    id: string,
    data: Partial<Omit<IMemoryItem, 'tenantId' | 'storeKey'>>,
  ): Promise<IMemoryItem | null>;
  deleteMemoryItem(id: string): Promise<boolean>;
  /**
   * Store keys are unique only within a project, so every item query takes the
   * project as well: two projects may each have a store called `mem-notes`.
   */
  deleteMemoryItems(
    storeKey: string,
    filter?: { projectId?: string; scope?: MemoryScope; scopeId?: string; tags?: string[]; before?: Date },
  ): Promise<number>;
  findMemoryItemById(id: string): Promise<IMemoryItem | null>;
  findMemoryItemByHash(storeKey: string, contentHash: string, projectId?: string): Promise<IMemoryItem | null>;
  /** The items behind these vector ids, in no particular order; ids with no item are left out. */
  findMemoryItemsByVectorIds(storeKey: string, vectorIds: string[], projectId?: string): Promise<IMemoryItem[]>;
  listMemoryItems(
    storeKey: string,
    filters?: {
      projectId?: string;
      scope?: MemoryScope;
      scopeId?: string;
      tags?: string[];
      status?: MemoryItemStatus;
      search?: string;
      /** Leaves out items whose `expiresAt` is at or before this moment. */
      notExpiredAt?: Date;
      limit?: number;
      skip?: number;
    },
  ): Promise<{ items: IMemoryItem[]; total: number }>;
  countMemoryItems(storeKey: string, projectId?: string): Promise<number>;
  incrementMemoryAccess(id: string): Promise<void>;

  // ── Config (Secret/Configuration Management) operations (tenant-specific) ──

  // Config Group operations
  createConfigGroup(
    group: Omit<IConfigGroup, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IConfigGroup>;
  updateConfigGroup(
    id: string,
    data: Partial<Omit<IConfigGroup, 'tenantId' | 'key' | 'createdBy'>>,
  ): Promise<IConfigGroup | null>;
  deleteConfigGroup(id: string): Promise<boolean>;
  findConfigGroupById(id: string): Promise<IConfigGroup | null>;
  findConfigGroupByKey(key: string, projectId?: string): Promise<IConfigGroup | null>;
  listConfigGroups(filters?: {
    projectId?: string;
    tags?: string[];
    search?: string;
  }): Promise<IConfigGroup[]>;
  countConfigGroups(projectId?: string): Promise<number>;

  // Config Item operations
  createConfigItem(
    item: Omit<IConfigItem, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IConfigItem>;
  updateConfigItem(
    id: string,
    data: Partial<Omit<IConfigItem, 'tenantId' | 'key' | 'createdBy'>>,
  ): Promise<IConfigItem | null>;
  deleteConfigItem(id: string): Promise<boolean>;
  deleteConfigItemsByGroupId(groupId: string): Promise<number>;
  findConfigItemById(id: string): Promise<IConfigItem | null>;
  findConfigItemByKey(
    key: string,
    projectId?: string,
  ): Promise<IConfigItem | null>;
  listConfigItems(filters?: {
    projectId?: string;
    groupId?: string;
    isSecret?: boolean;
    tags?: string[];
    search?: string;
  }): Promise<IConfigItem[]>;
  countConfigItems(projectId?: string): Promise<number>;

  // ── Config Audit Log operations (tenant-specific) ──
  createConfigAuditLog(
    log: Omit<IConfigAuditLog, '_id' | 'createdAt'>,
  ): Promise<IConfigAuditLog>;
  listConfigAuditLogs(
    configKey: string,
    options?: { limit?: number; skip?: number; from?: Date; to?: Date; projectId?: string },
  ): Promise<IConfigAuditLog[]>;

  // ── Tool operations (tenant-specific) ──
  createTool(
    tool: Omit<ITool, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<ITool>;
  updateTool(
    id: string,
    data: Partial<Omit<ITool, 'tenantId' | 'key' | 'createdBy'>>,
  ): Promise<ITool | null>;
  deleteTool(id: string): Promise<boolean>;
  findToolById(id: string): Promise<ITool | null>;
  findToolByKey(key: string, projectId?: string | null): Promise<ITool | null>;
  listTools(filters?: {
    projectId?: string;
    type?: ToolSourceType;
    status?: ToolStatus;
    search?: string;
  }): Promise<ITool[]>;
  countTools(projectId?: string): Promise<number>;

  // ── Tool Request Log operations (tenant-specific) ──
  createToolRequestLog(
    log: Omit<IToolRequestLog, '_id' | 'createdAt'>,
  ): Promise<IToolRequestLog>;
  listToolRequestLogs(
    toolKey: string,
    options?: {
      limit?: number;
      skip?: number;
      from?: Date;
      to?: Date;
      status?: string;
      actionKey?: string;
      keyword?: string;
      /** Only the rows of this project (tool keys are unique per project, not per tenant). */
      projectId?: string;
    },
  ): Promise<IToolRequestLog[]>;
  countToolRequestLogs(
    toolKey: string,
    options?: { from?: Date; to?: Date; status?: string; actionKey?: string; keyword?: string; projectId?: string },
  ): Promise<number>;
  aggregateToolRequestLogs(
    toolKey: string,
    options?: { from?: Date; to?: Date; groupBy?: 'hour' | 'day' | 'month'; projectId?: string },
  ): Promise<IToolRequestAggregate>;

  // ── Agent operations (tenant-specific) ──
  createAgent(
    agent: Omit<IAgent, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IAgent>;
  updateAgent(
    id: string,
    data: Partial<Omit<IAgent, 'tenantId' | 'key' | 'createdBy'>>,
  ): Promise<IAgent | null>;
  /**
   * Writes `data` only while the agent's `metadata.revision` is still `expectedRevision` (`null`: it has none), in one
   * atomic step, and says whether it did (false too when the agent is gone). A writer that builds an agent from what it
   * read puts a new revision in `data.metadata` (which replaces the stored one whole); when this answers false, it reads
   * the agent again and builds again, so a change written in between is never lost. A write that leaves what was read as
   * it is (making the version of that revision the one that runs) leaves `metadata` out and keeps the revision.
   */
  updateAgentIfRevision(
    id: string,
    expectedRevision: string | null,
    data: Partial<Omit<IAgent, 'tenantId' | 'key' | 'createdBy'>>,
  ): Promise<boolean>;
  deleteAgent(id: string): Promise<boolean>;
  findAgentById(id: string): Promise<IAgent | null>;
  findAgentByKey(key: string, projectId?: string): Promise<IAgent | null>;
  /**
   * Lists the agents users manage. Hidden agents owned by a flow node or a
   * person (`owner`) are EXCLUDED unless `owned` opts in: `'include'` lists
   * both, `'only'` just the owned ones. `ownerFlowId` narrows to one flow's
   * agents, `ownerUserId` to one person's own agents (each implies `'only'`).
   */
  listAgents(filters?: {
    projectId?: string;
    status?: AgentStatus;
    search?: string;
    owned?: 'include' | 'only';
    ownerFlowId?: string;
    ownerUserId?: string;
  }): Promise<IAgent[]>;
  /** Counts the agents users manage; owned (hidden) agents are excluded unless `owned: 'include'`. */
  countAgents(projectId?: string, options?: { owned?: 'include' }): Promise<number>;
  /** The keys of the hidden agents flows and people own (of one project, or all): what the session and run lists leave out. */
  listOwnedAgentKeys(projectId?: string): Promise<string[]>;

  // ── Agent Version operations (tenant-specific) ──
  createAgentVersion(
    version: Omit<IAgentVersion, '_id' | 'createdAt'>,
  ): Promise<IAgentVersion>;
  findAgentVersion(
    agentId: string,
    version: number,
  ): Promise<IAgentVersion | null>;
  findLatestAgentVersion(
    agentId: string,
  ): Promise<IAgentVersion | null>;
  listAgentVersions(
    agentId: string,
    options?: { limit?: number; skip?: number },
  ): Promise<{ versions: IAgentVersion[]; total: number }>;

  // ── Agent Conversation operations (tenant-specific) ──
  createAgentConversation(
    conversation: Omit<IAgentConversation, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IAgentConversation>;
  updateAgentConversation(
    id: string,
    data: Partial<Omit<IAgentConversation, 'tenantId' | 'agentKey' | 'createdBy'>>,
  ): Promise<IAgentConversation | null>;
  /**
   * Sets the title only while it is still `expected` (`null`: none), in one atomic step, and says whether it did. A
   * writer that names a conversation from what it read earlier (the end of its first turn) never overwrites a title
   * written in between (a generated title, a rename).
   */
  setAgentConversationTitleIf(id: string, title: string, expected: string | null): Promise<boolean>;
  /**
   * Writes only the runtime fields (`runtimeStatus`, `stopReason`,
   * `pendingActionIds`, `lastEventSeq`, `transcriptHash`, and the session `budget` / `spentUsd`;
   * `budget: null` removes the budget) — no `updatedAt` bump, no re-read. The
   * session event recorder calls this around every turn, so it stays much
   * cheaper than `updateAgentConversation` and cannot be mistaken for a
   * transcript write.
   *
   * `runtimeTurnId` names the turn that owns the fields (a turn writes it when it
   * starts). With `options.onlyIfTurn` the write is conditional on that: it
   * happens only when the stored owner is that turn or nobody (a session from
   * before owners were recorded), and the result says whether it did — `false`
   * means a newer turn has taken over and the caller must not report its own end
   * (anything else — `true`, or nothing from a minimal implementation — means written).
   * A room the merge has fenced (`fenceAgentConversationForMerge`) takes no runtime
   * write at all (`false`): the fence and a turn's claim on the room exclude each other.
   */
  updateAgentConversationRuntime(
    id: string,
    patch: Partial<Pick<IAgentConversation, 'runtimeStatus' | 'stopReason' | 'pendingActionIds' | 'lastEventSeq' | 'budget' | 'spentUsd' | 'runtimeTurnId' | 'transcriptHash'>>,
    options?: { onlyIfTurn?: string },
  ): Promise<boolean | void>;
  /**
   * The turn that owns the session's runtime fields now (`runtimeTurnId`; null: none recorded, or no such session). As
   * internal as the field, which no other read returns: for a writer that reads now and writes later with `onlyIfTurn`,
   * so a turn that started in between keeps what it wrote.
   */
  findAgentConversationTurnOwner(id: string): Promise<string | null>;
  /**
   * Atomically moves the session's running spend total (`spentUsd`): first up to
   * `atLeastUsd` when it is below that (a missing total counts as 0), then by
   * `addUsd`. The database does the arithmetic, so two writers that spend at the
   * same time both land — reading the total and writing back a sum lets the last
   * writer erase the other's. Never lowers the total.
   *
   * While the conversation still keeps an inline transcript (before the message store migration has run), the floor
   * is also what that transcript's answers cost (`inlineTranscriptCost`), read in the same write; the migration drops
   * the transcript raising the total to the same floor (`placeAgentConversationTranscriptHead` with `dropInline`), so a
   * turn settled before, during or after it counts once.
   */
  addAgentConversationSpend(id: string, change: { addUsd?: number; atLeastUsd?: number }): Promise<void>;
  /**
   * Atomically adds knowledge base tags to the session's `kbRestricted` (a set: a tag already there is not added
   * twice). Never removes one and does not touch `updatedAt`.
   */
  addAgentConversationRestriction(id: string, tags: string[]): Promise<void>;
  /**
   * Of the sessions `ids`, those with knowledge base tags (`kbRestricted` not empty): who started each and its tags,
   * nothing else. An id that names no session, or one without tags, is left out.
   */
  findRestrictedAgentConversations(ids: string[]): Promise<Array<Pick<IAgentConversation, '_id' | 'createdBy' | 'kbRestricted'>>>;
  deleteAgentConversation(id: string): Promise<boolean>;
  /** The conversation, or null; a room the merge has fenced (`fenceAgentConversationForMerge`) is not found. */
  findAgentConversationById(id: string): Promise<IAgentConversation | null>;
  /**
   * The sessions `createdBy` started on `agentKey` in `projectId` whose last chat-completions turn left
   * `transcriptHash`, most recently updated first, at most `limit` (more than one = an ambiguous match).
   */
  findAgentConversationsByTranscriptHash(filter: {
    projectId: string;
    agentKey: string;
    createdBy: string;
    transcriptHash: string;
  }, limit: number): Promise<IAgentConversation[]>;
  listAgentConversations(
    agentKey: string,
    filters?: {
      projectId?: string;
      limit?: number;
      skip?: number;
      /** Only the sessions this user started (the list of a caller who may not see other people's). */
      createdBy?: string;
    },
  ): Promise<IAgentConversation[]>;
  /**
   * Conversations whose title or message text contains `search` (case-insensitive, literal), newest updated
   * first, without transcripts, each with where it first matched. `agentKeys` limits it to those agents (an
   * empty list matches nothing); `createdBy` to one person's sessions. A `search` shorter than 2 characters
   * matches nothing; longer than 200 is cut.
   */
  searchAgentConversations(filters: {
    projectId: string;
    search: string;
    agentKeys?: string[];
    createdBy?: string;
    limit?: number;
    skip?: number;
  }): Promise<IAgentConversationSearchHit[]>;
  /**
   * The user and assistant messages of `conversationIds` (in `projectId`) whose text holds any of `patterns`
   * (case-insensitive the way `searchAgentConversations` is, literal: no wildcard), newest first (`timestamp`, then
   * `seq`), at most `limit` (1..500). `after` (inclusive) and `before` (exclusive) narrow it by the message's time. Only
   * messages of the transcript are found (on MongoDB a row past the conversation's end is not). An empty
   * `conversationIds` or `patterns` matches nothing; at most 500 ids and 32 patterns of 100 characters are used.
   */
  searchAgentConversationMessages(filter: {
    projectId: string;
    conversationIds: string[];
    patterns: string[];
    after?: Date;
    before?: Date;
    limit: number;
  }): Promise<IAgentConversationMessageHit[]>;
  /**
   * A page of a project's conversations, newest created first (`createdAt`, then
   * id), without their transcripts. `runtimeStatus: 'idle'` also matches a
   * conversation that has never run. `after` is the keyset of the last row of the
   * previous page.
   */
  listAgentConversationPage(filters: {
    projectId: string;
    agentKey?: string;
    runtimeStatus?: AgentSessionRuntimeStatus;
    limit: number;
    after?: { createdAt: Date; id: string };
    /** Leave out the sessions of these agents (the hidden agents a flow owns). */
    excludeAgentKeys?: string[];
    /**
     * The caller may view other people's sessions of only some agents (`viewableAgentKeys`; none when absent):
     * a row is returned when `userId` started it or its agent is one of those; a row of any other agent - one
     * that no longer exists included - is returned only to the person who started it.
     * Applied before the page is cut, so a busy teammate cannot push the caller's own sessions off it.
     */
    ownOnly?: { userId: string; viewableAgentKeys?: string[] };
  }): Promise<IAgentConversationListItem[]>;
  /**
   * A project's conversations, most recently updated first (`updatedAt`, then id) - the dashboard's cross-agent
   * Sessions list, which summarises each row like one agent's list does. The messages are tallies (one per
   * transcript message, so the same length), never message bodies or step payloads. `runtimeStatuses` and `ids`
   * narrow it (both given = both apply; an empty list matches nothing; 'idle' also matches a conversation that
   * never ran); `ownOnly` as in `listAgentConversationPage`; `before` is the keyset of the last row of the
   * previous page.
   */
  listProjectAgentConversations(filters: {
    projectId: string;
    runtimeStatuses?: AgentSessionRuntimeStatus[];
    ids?: string[];
    /** Leave out the sessions of these agents (the hidden agents a flow owns). */
    excludeAgentKeys?: string[];
    ownOnly?: { userId: string; viewableAgentKeys?: string[] };
    before?: { updatedAt: Date; id: string };
    limit: number;
  }): Promise<IAgentConversationActivityRow[]>;
  /**
   * A project's conversations for Analysis, most recently updated first (`updatedAt`, then id).
   * `agentKeys` narrows to those agents and `ids` to those conversations (at most 500); an empty list
   * matches nothing. `ownOnly` as in `listAgentConversationPage`; `before` is the keyset of the last row
   * of the previous page. Each row carries its transcript from the message store: `fields: 'meta'` returns
   * every message as `{ id, seq, role, content: '', timestamp }` (enough to count and version a transcript);
   * `'full'` returns the messages whole.
   */
  listAgentConversationsForAnalysis(filters: {
    projectId: string;
    agentKeys?: string[];
    ids?: string[];
    updatedFrom?: Date;
    updatedTo?: Date;
    ownOnly?: { userId: string; viewableAgentKeys?: string[] };
    before?: { updatedAt: Date; id: string };
    /** 1..500 */
    limit: number;
    fields: 'meta' | 'full';
  }): Promise<IAgentConversationWithMessages[]>;
  // ── Agent conversation messages (tenant-specific): the transcript, one row per message ──
  /**
   * Appends `messages` at the end of the conversation's transcript, in order, and returns them as stored: `seq`
   * continues from the conversation's `messageCount`, and a message without an `id` gets
   * `messageIdOf(conversationId, seq, message)`. The conversation's `messageCount`, `lastMessageAt` and
   * `updatedAt` move with it. The places are taken atomically, so two writers appending at the same time each
   * get their own. An unknown conversation stores nothing and returns `[]`.
   *
   * A conversation that still keeps a transcript inline (written before the message store, until the migration has
   * run) counts its inline messages as taken places: the first append after the release goes after them, and the
   * migration writes them into the places before it (`placeAgentConversationTranscriptHead`), so the two never meet.
   *
   * Every message-store write of a conversation (append, replace, truncate, prepend, place) runs alone: SQLite and
   * PostgreSQL in a transaction that locks the conversation's row, MongoDB under the conversation's writer hold; a
   * failed append gives back exactly the places it took. A write that returns has committed. A write to a room the
   * merge has fenced throws `ConversationMergingError` and writes nothing. On MongoDB, a writer that waits too long for
   * the hold throws `MessageStoreBusyError`, and so does a writer that stalled past the hold's lease and was taken
   * over: it commits nothing, the rows it wrote are never read, and it cannot change what its successor wrote.
   */
  appendAgentConversationMessages(
    conversationId: string,
    messages: IAgentConversationMessage[],
  ): Promise<IAgentConversationStoredMessage[]>;
  /**
   * The conversation's messages in transcript order (`seq` ascending). `fromSeq` (inclusive) and `toSeq`
   * (exclusive) narrow the range; `limit` caps it, counted from the start, or from the end with `latest`
   * (the last `limit` messages of the range, still returned in order).
   */
  listAgentConversationMessages(
    conversationId: string,
    options?: { fromSeq?: number; toSeq?: number; limit?: number; latest?: boolean },
  ): Promise<IAgentConversationStoredMessage[]>;
  /** One message, by its place in the transcript or by its stable id. */
  findAgentConversationMessage(
    conversationId: string,
    ref: { seq: number } | { id: string },
  ): Promise<IAgentConversationStoredMessage | null>;
  /**
   * Writes `message` over the stored message at `seq` and says whether one was there. Its `seq` stays; its id is
   * `message.id`, else derived as on append (so the stored message written back keeps its id, and a new answer in
   * its place - a regenerate, which has a new timestamp - gets a new one). Bumps the conversation's `updatedAt`.
   * A `message.id` that names another stored message of the conversation (it moved since it was read: a room merge
   * put earlier messages before it) writes nothing and returns false, so no other message is overwritten. MongoDB
   * writes over the version of the message it read only: `MessageStoreBusyError` when a writer that lost its hold
   * changed it meanwhile.
   */
  replaceAgentConversationMessage(
    conversationId: string,
    seq: number,
    message: IAgentConversationMessage,
  ): Promise<boolean>;
  /**
   * Removes the messages from `fromSeq` on (an edit that resends an earlier message, a regenerate that drops what
   * followed) and sets `messageCount` to `fromSeq`; returns how many were removed. Bumps `updatedAt`. (MongoDB: the
   * count moves first, and from then on no read returns those messages; their rows are removed right after.)
   */
  truncateAgentConversationMessages(conversationId: string, fromSeq: number): Promise<number>;
  /**
   * What a summary counts of each listed conversation's messages, in transcript order, keyed by conversation id
   * (a conversation without messages has an empty list). Never message bodies or step payloads.
   */
  listAgentConversationMessageTallies(conversationIds: string[]): Promise<Record<string, IAgentConversationMessageTally[]>>;
  /**
   * Writes `messages` at the start of the conversation's transcript in one step: the messages it holds move up by
   * their number (`seq`), and `messageCount` / `lastMessageAt` follow. A message keeps its `id` when it has one, else
   * it is derived from its new place (as on append). Returns how many were written (0 for an unknown conversation).
   * The room merge's write (Enterprise, the message store migration); turns append.
   *
   * All or nothing, and never while another write of the conversation is under way: on MongoDB it takes the writer
   * hold (waiting a few seconds, else `MessageStoreBusyError`) and runs in a transaction; a MongoDB server without
   * transactions (a standalone mongod) throws `MessageStoreTransactionsRequiredError` before writing anything. SQLite
   * and PostgreSQL run it in one transaction that appends wait for.
   *
   * When the conversation holds the first or the last of `messages` (by `id`) already, another run moved them: it
   * throws `MessageStoreAlreadyPresentError` and writes nothing. That check is made inside the same step, after any
   * other write of the conversation has finished, so two room merges that copy the same room at once write it once.
   */
  prependAgentConversationMessages(
    conversationId: string,
    messages: Array<IAgentConversationMessage & { id?: string }>,
  ): Promise<number>;

  // ── The message store migration (scripts/migrate-conversation-messages.ts) ──
  // What the app no longer reads: a transcript kept inline on the conversation (`messages`, before the message store)
  // and a room's rotation fields (`rotatedFrom`, `closedAt`, `metadata.roomCarry`). Only the migration calls these.

  /** Conversations that still keep messages inline, in id order after `afterId`, at most `limit`, with those messages. */
  listInlineAgentConversationTranscripts(options: { afterId?: string; limit: number }): Promise<Array<{
    conversationId: string;
    messages: IAgentConversationMessage[];
  }>>;
  /**
   * Writes an inline transcript into the message store at the places it had (`seq` 0..n-1, each message under its
   * `id`): the places an append left for it (see `appendAgentConversationMessages`), so the messages written since the
   * release stay where they are. A place that holds its message already is left alone, so a run that stopped half way
   * is completed by the next; when a place holds another message, nothing is written. Then reads the places back:
   * `complete` when every one holds the message meant for it (only then may the inline copy go), false when one is
   * empty or holds another message. Returns how many rows it wrote. Writes nothing for an unknown conversation
   * (`complete` false).
   *
   * With `dropInline`, a complete transcript's inline copy goes in the same step (one message-store write, so no edit
   * or truncation comes between the check and the drop), with what the conversation counts: `messageCount` is at least
   * the transcript's length, `lastMessageAt` is kept or else set to its last message's time, and the session's spend is
   * raised to `spentAtLeastUsd` (what the transcript's answers cost, `inlineTranscriptCost`) when below it - the floor a
   * turn's spend used while the transcript was there, so a turn settled on either side of this step counts once.
   * `spendRaised` says whether it did. Moving messages is no activity: `updatedAt` stays.
   */
  placeAgentConversationTranscriptHead(
    conversationId: string,
    messages: Array<IAgentConversationMessage & { id: string }>,
    options?: { dropInline?: { spentAtLeastUsd: number } },
  ): Promise<{ written: number; complete: boolean; spendRaised: boolean }>;
  /**
   * Conversations a room scope opened (`scopeKind` set, `adhoc` aside), oldest first, with the rotation fields a
   * rotated room still carries.
   */
  listScopedAgentRoomConversations(): Promise<Array<IAgentConversation & { rotatedFrom?: string | null; closedAt?: Date | null }>>;
  /**
   * Points what names conversation `fromId` in the core tables at `toId`: its message feedback, files, runs and
   * pending actions. Its messages move with `prependAgentConversationMessages`. Returns how many rows changed.
   */
  moveAgentConversationBelongings(fromId: string, toId: string): Promise<number>;
  /**
   * The room merge's barrier on an earlier room, before it takes the room's messages: marks it as being merged into
   * `targetId` (`mergingInto`) in one step, provided no message-store write of it is under way and no turn runs in it.
   * A turn runs while `runtimeStatus` says running and the room shows activity (`updatedAt`, its newest session event)
   * since `turnQuietSince`; the step fails when another turn took the room over since that was read. From then on every
   * message-store write to it throws `ConversationMergingError` and `findAgentConversationById` does not find it, so no
   * turn starts there and no writer that looks the room up writes to it. One attempt, no waiting: 'busy' when it could
   * not (the room stays as it was; try again later), 'missing' for no such conversation. A room fenced for this target
   * already is 'fenced'.
   */
  fenceAgentConversationForMerge(
    conversationId: string,
    targetId: string,
    options: { turnQuietSince: Date },
  ): Promise<'fenced' | 'busy' | 'missing'>;
  /** Lifts the barrier of `fenceAgentConversationForMerge` (a merge that left the room for a later run). */
  unfenceAgentConversationForMerge(conversationId: string, targetId: string): Promise<void>;
  /**
   * Deletes a fenced room the merge has moved: the conversation, its state, its event log and its message rows. What
   * refers to it (feedback, files, runs, pending actions, people, routes) is left for the merge to move; nothing is
   * deleted from a room that is not fenced. Says whether it deleted the conversation.
   */
  removeMergedAgentConversation(conversationId: string): Promise<boolean>;
  /**
   * Removes the room rotation fields: `rotatedFrom`, `closedAt` and `metadata.roomCarry` from every conversation, and
   * `config.session.rotate` from every agent and agent version. Returns how many records changed.
   */
  clearAgentRoomRotationFields(): Promise<{ conversations: number; agents: number; versions: number }>;
  /**
   * Whether any record still carries a field `clearAgentRoomRotationFields` removes (a run that left its rooms or
   * stopped before the end). Reads only; stops at the first one found.
   */
  hasAgentRoomRotationFields(): Promise<boolean>;
  /** The runtime state a conversation's last turn ended in — see `IAgentConversationState`. */
  findAgentConversationState(conversationId: string): Promise<IAgentConversationState | null>;
  /** Upsert by `conversationId`. */
  saveAgentConversationState(
    state: Omit<IAgentConversationState, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<void>;
  deleteAgentConversationState(conversationId: string): Promise<boolean>;

  // ── Agent session event log (tenant-specific, append-only) ──
  /**
   * Appends events. A `(conversationId, seq)` that already exists makes the whole
   * call throw `AgentSessionEventSeqConflictError`. Nothing is kept from the
   * conflicting batch on SQLite; on Mongo an ordered insert keeps the events
   * before the conflict, and the error's `writtenIds` names them — a caller
   * re-reads the max seq and retries only the rest, so no event is stored
   * twice. An event may carry its own `_id`; one without gets a generated id.
   */
  appendAgentSessionEvents(events: NewAgentSessionEvent[]): Promise<void>;
  /** Events with `seq > afterSeq`, ascending. `types` filters by exact type. */
  listAgentSessionEvents(
    conversationId: string,
    /** `runId`: only the events one run wrote (the runs API's event log of a run). */
    options?: { afterSeq?: number; types?: string[]; limit?: number; runId?: string },
  ): Promise<IAgentSessionEvent[]>;
  /** Highest `seq` written for the conversation; 0 when there are none. */
  getAgentSessionMaxSeq(conversationId: string): Promise<number>;
  deleteAgentSessionEvents(conversationId: string): Promise<number>;
  /** Retention sweep (SQLite; Mongo also has a TTL index). Deletes events with `expiresAt < olderThan`. */
  cleanupAgentSessionEventRetention(options: { olderThan: Date; batchSize?: number }): Promise<{ deletedCount: number }>;

  // ── Agent pending actions (tenant-specific; tool approvals / questions a turn paused on) ──
  createAgentPendingActions(
    actions: Array<Omit<IAgentPendingAction, '_id'>>,
  ): Promise<IAgentPendingAction[]>;
  findAgentPendingActionById(id: string): Promise<IAgentPendingAction | null>;
  listAgentPendingActions(
    conversationId: string,
    options?: { status?: IAgentPendingAction['status'] },
  ): Promise<IAgentPendingAction[]>;
  /**
   * Compare-and-set: applies `data` only while the row's status is `onlyIfStatus`
   * (default `pending`). Null when it matched nothing — someone else resolved it first.
   */
  updateAgentPendingAction(
    id: string,
    data: Partial<Omit<IAgentPendingAction, '_id' | 'tenantId' | 'projectId' | 'conversationId'>>,
    options?: { onlyIfStatus?: IAgentPendingAction['status'] },
  ): Promise<IAgentPendingAction | null>;
  /** `status = pending AND expiresAt < now`, oldest first — the reconciler's timeout sweep. */
  listExpiredAgentPendingActions(now: Date, limit?: number): Promise<IAgentPendingAction[]>;
  /** Every `status = pending` action of the tenant, oldest request first — a tenant-wide waiting list (Governance). */
  listPendingAgentActions(limit?: number): Promise<IAgentPendingAction[]>;
  deleteAgentPendingActions(conversationId: string): Promise<number>;

  // ── Message feedback (tenant-specific; a person's rating of an assistant message) ──
  /**
   * Stores the rating, replacing the person's earlier one for the same message
   * (`conversationId + messageId + userId`). `created` is false for a replacement.
   */
  upsertAgentMessageFeedback(
    feedback: Omit<IAgentMessageFeedback, '_id' | 'createdAt' | 'updatedAt' | 'removedAt'>,
  ): Promise<{ feedback: IAgentMessageFeedback; created: boolean }>;
  findAgentMessageFeedback(conversationId: string, messageId: string, userId: string): Promise<IAgentMessageFeedback | null>;
  /** Withdraws a rating. False when there was none. */
  deleteAgentMessageFeedback(conversationId: string, messageId: string, userId: string): Promise<boolean>;
  /** Every rating of one conversation, oldest first; `userId` narrows it to one person's. */
  listAgentMessageFeedbackByConversation(conversationId: string, options?: { userId?: string }): Promise<IAgentMessageFeedback[]>;
  /** An agent's ratings, newest first. */
  listAgentMessageFeedback(
    filter: AgentMessageFeedbackFilter,
    options?: { limit?: number; skip?: number },
  ): Promise<{ items: IAgentMessageFeedback[]; total: number }>;
  aggregateAgentMessageFeedback(filter: AgentMessageFeedbackFilter): Promise<AgentMessageFeedbackTotals>;
  /** Marks the ratings of messages at or after `fromIndex` as removed (the messages were cut from the transcript). */
  markAgentMessageFeedbackRemoved(conversationId: string, fromIndex: number, at?: Date): Promise<number>;
  deleteAgentMessageFeedbackByConversation(conversationId: string): Promise<number>;

  // ── Webhook subscriptions (tenant-specific) ──
  createWebhookEndpoint(
    endpoint: Omit<IWebhookEndpoint, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IWebhookEndpoint>;
  findWebhookEndpointById(id: string): Promise<IWebhookEndpoint | null>;
  /**
   * `projectScopes` keeps endpoints whose `projectId` is one of the entries
   * (`null` = tenant-wide); absent = every endpoint. Oldest first.
   */
  listWebhookEndpoints(
    tenantId: string,
    filter?: { projectScopes?: Array<string | null>; status?: WebhookEndpointStatus },
  ): Promise<IWebhookEndpoint[]>;
  updateWebhookEndpoint(
    id: string,
    data: Partial<Omit<IWebhookEndpoint, '_id' | 'tenantId' | 'projectId' | 'createdBy' | 'createdAt'>>,
  ): Promise<IWebhookEndpoint | null>;
  /** Removes the endpoint and its deliveries. */
  deleteWebhookEndpoint(id: string): Promise<boolean>;
  createWebhookDeliveries(
    deliveries: Array<Omit<IWebhookDelivery, '_id'>>,
  ): Promise<IWebhookDelivery[]>;
  findWebhookDeliveryById(id: string): Promise<IWebhookDelivery | null>;
  /** Newest first. */
  listWebhookDeliveries(
    endpointId: string,
    options?: { limit?: number; skip?: number; status?: WebhookDeliveryStatus },
  ): Promise<IWebhookDelivery[]>;
  updateWebhookDelivery(
    id: string,
    data: Partial<Omit<IWebhookDelivery, '_id' | 'tenantId' | 'endpointId' | 'eventId' | 'createdAt'>>,
  ): Promise<IWebhookDelivery | null>;
  /**
   * Compare-and-set lease: while the delivery is `pending` and due
   * (`nextAttemptAt <= now`), pushes `nextAttemptAt` to `leaseUntil` and returns
   * the row; null when it is not due or someone else holds it. A worker that
   * dies mid-attempt just lets the lease run out and the reconciler tries again.
   */
  claimWebhookDelivery(id: string, now: Date, leaseUntil: Date): Promise<IWebhookDelivery | null>;
  /** `status = pending AND nextAttemptAt <= now`, oldest due first — the reconciler's retry sweep. */
  listDueWebhookDeliveries(tenantId: string, now: Date, limit?: number): Promise<IWebhookDelivery[]>;
  /** Marks every `pending` delivery of the endpoint `failed` (it was disabled or removed). */
  failPendingWebhookDeliveries(endpointId: string, reason: string): Promise<number>;
  /** Deletes settled (not `pending`) deliveries created before `olderThan`. */
  cleanupWebhookDeliveryRetention(options: { olderThan: Date; batchSize?: number }): Promise<{ deletedCount: number }>;

  // ── MCP Server operations (tenant-specific) ──
  createMcpServer(
    server: Omit<IMcpServer, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IMcpServer>;
  /**
   * `fence`: write only if the server was not written since it was read (its `updatedAt` is still the one given),
   * atomically; null when it was (or the server is gone). For a write that awaited the network on what it read.
   */
  updateMcpServer(
    id: string,
    data: Partial<Omit<IMcpServer, 'tenantId' | 'createdBy'>>,
    fence?: McpServerWriteFence,
  ): Promise<IMcpServer | null>;
  deleteMcpServer(id: string): Promise<boolean>;
  findMcpServerById(id: string): Promise<IMcpServer | null>;
  /**
   * `projectId`: a string selects that project's row; `null` selects ONLY the
   * tenant-wide row (`projectId IS NULL`); `undefined` adds no project clause
   * (any project — keys are unique per project, so use with care).
   */
  findMcpServerByKey(key: string, projectId?: string | null): Promise<IMcpServer | null>;
  findMcpServerByEndpointSlug(endpointSlug: string): Promise<IMcpServer | null>;
  /** Shared servers only, unless `owned` / `ownerAgentId` ask for agent-owned ones (`OwnedResourceListFilter`). */
  listMcpServers(filters?: {
    projectId?: string;
    status?: McpServerStatus;
    search?: string;
  } & OwnedResourceListFilter): Promise<IMcpServer[]>;

  // ── MCP Request Log operations (tenant-specific) ──
  createMcpRequestLog(
    log: Omit<IMcpRequestLog, '_id' | 'createdAt'>,
  ): Promise<IMcpRequestLog>;
  listMcpRequestLogs(
    scope: McpLogServerScope,
    options?: McpRequestLogFilter & { limit?: number; skip?: number },
  ): Promise<IMcpRequestLog[]>;
  countMcpRequestLogs(
    scope: McpLogServerScope,
    options?: McpRequestLogFilter,
  ): Promise<number>;
  /** Per-tool call counts over a window, for the monitor. */
  summarizeMcpRequestLogsByTool(
    scope: McpLogServerScope,
    options?: { from?: Date; to?: Date },
  ): Promise<IMcpToolRequestSummary[]>;
  aggregateMcpRequestLogs(
    scope: McpLogServerScope,
    options?: { from?: Date; to?: Date; groupBy?: 'hour' | 'day' | 'month' },
  ): Promise<IMcpRequestAggregate>;
  listRecentMcpRequestLogs(options?: {
    projectId?: string;
    limit?: number;
    status?: string;
  }): Promise<IMcpRequestLog[]>;

  // ── MCP Audit Log operations (tenant-specific) ──
  createMcpAuditLog(
    log: Omit<IMcpAuditLog, '_id' | 'createdAt'>,
  ): Promise<IMcpAuditLog>;
  listMcpAuditLogs(options?: {
    /** A project id, or `null` for the rows written without a project (tenant-wide servers). */
    projectId?: string | null;
    serverKey?: string;
    action?: string;
    limit?: number;
    skip?: number;
  }): Promise<IMcpAuditLog[]>;

  // ── Workspace OAuth apps and their connections (tenant-specific; lib/services/oauth) ──
  /** Stores a new app. Null when its `key` is taken (the key is unique in the workspace). */
  createOAuthApp(input: Omit<IOAuthApp, '_id' | 'createdAt' | 'updatedAt'>): Promise<IOAuthApp | null>;
  findOAuthAppById(id: string): Promise<IOAuthApp | null>;
  findOAuthAppByKey(key: string): Promise<IOAuthApp | null>;
  /** Every app of the workspace, oldest first. */
  listOAuthApps(): Promise<IOAuthApp[]>;
  /**
   * Compare-and-set: merges `patch` (an `undefined` value changes nothing; `key`, `tenantId` and `createdAt` never
   * change) and removes `unset`, only while the stored app still has `expectedRevision`. `patch.revision` is the new one.
   * `'conflict'` when it changed meanwhile, null when there is no such app.
   */
  updateOAuthApp(
    id: string,
    expectedRevision: string,
    patch: Partial<Omit<IOAuthApp, '_id' | 'tenantId' | 'key' | 'createdAt'>> & { revision: string },
    unset?: OAuthAppUnsetKey[],
  ): Promise<IOAuthApp | 'conflict' | null>;
  /** Deletes an app; with `expectedRevision`, only while it still has that revision. */
  deleteOAuthApp(id: string, expectedRevision?: string): Promise<boolean>;

  findOAuthConnection(appId: string, ownerType: OAuthConnectionOwnerType, ownerId: string, accountKey: string): Promise<IOAuthConnection | null>;
  findOAuthConnectionById(id: string): Promise<IOAuthConnection | null>;
  /** The connections that match every given field, oldest first. */
  listOAuthConnections(filter: OAuthConnectionFilter): Promise<IOAuthConnection[]>;
  /**
   * Stores a sign-in as a compare-and-set, with no clock involved: atomically, only while the stored connection of
   * (appId, ownerType, ownerId, accountKey) is still the one read before the awaited work (`read`: that row with that
   * `revision`; null: there was none), or there is none at all. The whole row is replaced; its id and `createdAt` stay.
   * Null otherwise, and nothing is written.
   */
  putOAuthConnectionIfUnchanged(
    input: Omit<IOAuthConnection, '_id' | 'createdAt' | 'updatedAt'>,
    read: { _id: string; revision: string } | null,
  ): Promise<IOAuthConnection | null>;
  /**
   * Merges `patch` and removes the `unset` fields. With `fence.leaseOwner`, writes only while that owner still holds
   * the renewal lease. Null when nothing was written.
   */
  updateOAuthConnection(
    id: string,
    patch: Partial<Omit<IOAuthConnection, '_id' | 'tenantId' | 'appId' | 'ownerType' | 'ownerId' | 'accountKey' | 'createdAt'>>,
    unset?: OAuthConnectionUnsetKey[],
    fence?: { leaseOwner: string },
  ): Promise<IOAuthConnection | null>;
  /** Compare-and-set: takes the renewal lease when it is free, ended, or already `owner`'s. */
  claimOAuthConnectionRefresh(id: string, owner: string, now: Date, until: Date): Promise<boolean>;
  /** Frees the renewal lease if `owner` holds it. */
  releaseOAuthConnectionRefresh(id: string, owner: string): Promise<void>;
  /** Deletes a connection; with `fence`, only while it is still the sign-in that was read (same `revision`). */
  deleteOAuthConnection(id: string, fence?: { revision: string }): Promise<boolean>;
  /**
   * Marks a sign-in's one-time value as spent: true the first time, false when it was spent already (a replayed
   * callback). Values past `expiresAt` may be dropped.
   */
  spendOAuthStateNonce(nonce: string, expiresAt: Date): Promise<boolean>;

  // ── Browsers (tenant-specific) ──
  createBrowser(
    record: Omit<IBrowser, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IBrowser>;
  updateBrowser(
    id: string,
    data: Partial<Omit<IBrowser, '_id' | 'tenantId' | 'createdAt'>>,
  ): Promise<IBrowser | null>;
  deleteBrowser(id: string): Promise<boolean>;
  findBrowserById(id: string): Promise<IBrowser | null>;
  findBrowserByKey(
    tenantId: string,
    key: string,
    projectId?: string,
  ): Promise<IBrowser | null>;
  listBrowsers(
    tenantId: string,
    filters?: { projectId?: string; status?: BrowserStatus | string; search?: string },
  ): Promise<IBrowser[]>;

  // ── Browser Sessions (tenant-specific) ──
  createBrowserSession(
    record: Omit<IBrowserSession, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IBrowserSession>;
  updateBrowserSession(
    id: string,
    data: Partial<Omit<IBrowserSession, '_id' | 'tenantId' | 'createdAt'>>,
  ): Promise<IBrowserSession | null>;
  deleteBrowserSession(id: string): Promise<boolean>;
  findBrowserSessionById(id: string): Promise<IBrowserSession | null>;
  findBrowserSessionByKey(
    tenantId: string,
    sessionKey: string,
    projectId?: string,
  ): Promise<IBrowserSession | null>;
  listBrowserSessions(
    tenantId: string,
    filters?: {
      projectId?: string;
      browserId?: string;
      agentId?: string;
      status?: BrowserSessionStatus | string;
      search?: string;
      /** Inclusive lower bound on `createdAt`. */
      createdFrom?: Date;
      /** Inclusive upper bound on `createdAt`. */
      createdTo?: Date;
      limit?: number;
    },
  ): Promise<IBrowserSession[]>;

  // ── Browser Session Events (tenant-specific) ──
  createBrowserSessionEvent(
    record: Omit<IBrowserSessionEvent, '_id' | 'createdAt'>,
  ): Promise<IBrowserSessionEvent>;
  listBrowserSessionEvents(
    sessionId: string,
    options?: { limit?: number; skip?: number },
  ): Promise<IBrowserSessionEvent[]>;
  countBrowserSessionEvents(sessionId: string): Promise<number>;

  // ── Browser Flows (tenant-specific) ──
  createBrowserFlow(
    record: Omit<IBrowserFlow, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IBrowserFlow>;
  updateBrowserFlow(
    id: string,
    data: Partial<Omit<IBrowserFlow, '_id' | 'tenantId' | 'createdAt'>>,
  ): Promise<IBrowserFlow | null>;
  deleteBrowserFlow(id: string): Promise<boolean>;
  findBrowserFlowById(id: string): Promise<IBrowserFlow | null>;
  findBrowserFlowByKey(
    tenantId: string,
    key: string,
    projectId?: string,
  ): Promise<IBrowserFlow | null>;
  listBrowserFlows(
    tenantId: string,
    filters?: {
      projectId?: string;
      status?: BrowserFlowStatus | string;
      browserId?: string;
      search?: string;
    },
  ): Promise<IBrowserFlow[]>;

  // ── Browser Flow Runs (tenant-specific) ──
  createBrowserFlowRun(
    record: Omit<IBrowserFlowRun, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IBrowserFlowRun>;
  updateBrowserFlowRun(
    id: string,
    data: Partial<Omit<IBrowserFlowRun, '_id' | 'tenantId' | 'createdAt'>>,
  ): Promise<IBrowserFlowRun | null>;
  findBrowserFlowRunById(id: string): Promise<IBrowserFlowRun | null>;
  listBrowserFlowRuns(
    tenantId: string,
    filters?: {
      projectId?: string;
      flowId?: string;
      status?: BrowserFlowRunStatus | string;
      limit?: number;
      skip?: number;
    },
  ): Promise<IBrowserFlowRun[]>;

  // ── Crawlers (tenant-specific) ──
  createCrawler(
    record: Omit<ICrawler, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<ICrawler>;
  updateCrawler(
    id: string,
    data: Partial<Omit<ICrawler, '_id' | 'tenantId' | 'createdAt'>>,
  ): Promise<ICrawler | null>;
  deleteCrawler(id: string): Promise<boolean>;
  findCrawlerById(id: string): Promise<ICrawler | null>;
  findCrawlerByKey(
    tenantId: string,
    key: string,
    projectId?: string,
  ): Promise<ICrawler | null>;
  listCrawlers(
    tenantId: string,
    filters?: { projectId?: string; status?: CrawlerStatus | string; search?: string },
  ): Promise<ICrawler[]>;

  // ── Crawl jobs (tenant-specific) ──
  createCrawlJob(
    record: Omit<ICrawlJob, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<ICrawlJob>;
  updateCrawlJob(
    id: string,
    data: Partial<Omit<ICrawlJob, '_id' | 'tenantId' | 'createdAt'>>,
  ): Promise<ICrawlJob | null>;
  /**
   * Atomically transition a `queued` job to `running`. Returns the claimed
   * job (now `running`) only if this call performed the transition; returns
   * `null` if the job was not `queued` (e.g. a duplicate/redelivered queue
   * message tried to claim a job another consumer already started).
   * Callers MUST treat `null` as "do not run this job".
   */
  claimCrawlJob(id: string, tenantId: string, startedAt: Date): Promise<ICrawlJob | null>;
  /**
   * Record a cancellation request. A `queued` job is transitioned straight
   * to `canceled` (nothing is executing it yet); a `running` job only has
   * `cancelRequestedAt` stamped so the *owning* runner — which may be on a
   * different node than the one handling this request — observes it on its
   * next DB round trip and performs its own terminal transition. Returns
   * `null` if the job does not exist or is already in a terminal state.
   */
  requestCrawlJobCancel(id: string, tenantId: string): Promise<ICrawlJob | null>;
  /**
   * Persist a running job's terminal status/counters, guarded so it only
   * applies while the job is still `running`. This prevents a late/duplicate
   * writer from clobbering a status another writer already finalized (e.g.
   * a cross-node cancel that raced the owning runner's own completion).
   *
   * `guard` narrows it further: `startedAt` to the run that claimed the job at
   * that time (a runner whose job was restarted elsewhere cannot finish the
   * new run), `updatedBefore` to a job nothing has written since (an orphan
   * whose runner stopped, not a live one).
   */
  finalizeCrawlJob(
    id: string,
    tenantId: string,
    data: Partial<Omit<ICrawlJob, '_id' | 'tenantId' | 'createdAt'>>,
    guard?: { startedAt?: Date; updatedBefore?: Date },
  ): Promise<ICrawlJob | null>;
  /**
   * A running job's heartbeat: bumps `updatedAt` while the job is still
   * `running` under the claim made at `startedAt`. Returns the job (so the
   * runner sees a cancel request), or `null` once this run no longer owns it.
   */
  touchCrawlJob(id: string, tenantId: string, startedAt: Date): Promise<ICrawlJob | null>;
  /**
   * Acknowledges the publish of a job put back to `queued`: stores `metadata`
   * (the job's metadata without its `publishPending` mark) only while the job
   * is still `queued` with that very mark (`token`). A late acknowledgement of
   * an earlier publish thus never clears the mark of a later requeue. Returns
   * whether it was stored.
   */
  clearCrawlJobPublishPending(
    id: string,
    tenantId: string,
    token: string,
    metadata: Record<string, unknown>,
  ): Promise<boolean>;
  findCrawlJobById(id: string): Promise<ICrawlJob | null>;
  listCrawlJobs(
    tenantId: string,
    filters?: {
      projectId?: string;
      crawlerKey?: string;
      status?: CrawlJobStatus | string;
      limit?: number;
    },
  ): Promise<ICrawlJob[]>;

  // ── Agent Runs (background execution, tenant-specific) ──
  // See docs/guide/agent-background-execution.md §6, §7, §12.
  /**
   * Insert a new AgentRun row. Each provider enforces "at most one
   * queued/running run per conversation" race-free (§6/§12.14): SQLite with a
   * partial unique index, Mongo with agent_run_locks documents, since Cosmos
   * rejects partial indexes — for both `mode: 'sync'` and
   * `mode: 'inline'` and `mode: 'background'` rows alike. A `scheduled` row is
   * not active and takes no slot (it takes it when promoted, see
   * `promoteScheduledAgentRun`). A violation MUST be caught by the
   * implementation and re-thrown as `AgentRunConflictError` (see
   * `./errors.ts`), never left as a raw driver error, so callers can map it
   * directly to `409 Conflict` without a TOCTOU check-then-insert.
   */
  createAgentRun(
    record: Omit<IAgentRun, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IAgentRun>;
  /**
   * Atomically transition a `queued` run to `running`, stamping `workerId`,
   * `startedAt`, and `heartbeatAt`. Returns `null` if the run was not
   * `queued` (e.g. a duplicate/redelivered queue message tried to claim a
   * run another consumer already started) — callers MUST treat `null` as
   * "do not run this job" (§7 step 4).
   */
  claimAgentRun(
    id: string,
    tenantId: string,
    workerId: string,
    startedAt: Date,
    /** `durable`: this execution checkpoints its turn (stored as `IAgentRun.durable`). */
    options?: { durable?: boolean },
  ): Promise<IAgentRun | null>;
  /**
   * Update `heartbeatAt` for a run this worker still owns. Guarded by
   * `status = 'running' AND workerId = ?` so a worker that has already been
   * superseded (e.g. reclaimed by the reconciler) cannot resurrect a run by
   * writing a fresh heartbeat to it. With `guard.generation`, also only while
   * the row is still that execution's (see `AgentRunExecutionGuard`).
   */
  updateAgentRunHeartbeat(
    id: string,
    workerId: string,
    heartbeatAt: Date,
    guard?: AgentRunExecutionGuard,
  ): Promise<IAgentRun | null>;
  /**
   * Record a cancellation request, scoped by tenantId + projectId (§12.11).
   * Mirrors `requestCrawlJobCancel`: a `queued` or `scheduled` run transitions
   * straight to `canceled` (nothing is executing it yet); a `running` run only has
   * `cancelRequestedAt` stamped so the owning worker's own poll loop
   * observes it and performs its own guarded transition (§7 step 6).
   */
  requestAgentRunCancel(
    id: string,
    tenantId: string,
    projectId: string,
  ): Promise<IAgentRun | null>;
  /**
   * Persist a run's terminal status, guarded so it only applies while the
   * run is still `running` (or paused, see below). This is what prevents a deadline-timer-driven
   * `failed` transition (§12.13) from later being clobbered back to
   * `succeeded` by an abandoned `invoke()` call that eventually settles
   * (§12.12) — the CAS guard, not the caller's discretion, is the actual
   * protection. A paused (`requires_action`) run can be finalized as well:
   * a cancel, or a continuation that completed inline. With `guard.generation`,
   * only while the row is still that execution's: one that was handed off or
   * recovered elsewhere is running again, and is not this execution's to end.
   */
  finalizeAgentRun(
    id: string,
    tenantId: string,
    data: Partial<Omit<IAgentRun, '_id' | 'tenantId' | 'createdAt'>>,
    guard?: AgentRunExecutionGuard,
  ): Promise<IAgentRun | null>;
  /**
   * Puts a paused (`requires_action`) run back in the queue to continue its
   * turn: CAS from `requires_action` to `queued`, taking the conversation's
   * active-run slot again. Null when the run is not paused any more; throws
   * `AgentRunConflictError` when another run holds the slot. Increments
   * `queueGeneration` (a resume is a new execution: its job dedup key differs).
   * `continuation` records what continues the turn and who answered
   * (`resumeTrigger`, `resumeUserId`, `resumeApiTokenId`).
   */
  requeueAgentRunForResume(
    id: string,
    tenantId: string,
    resumeActionIds: string[],
    continuation?: { trigger: 'resume' | 'timeout'; userId?: string | null; apiTokenId?: string | null },
  ): Promise<IAgentRun | null>;
  /**
   * Durable runs: puts a `running` run back in the queue so another node
   * continues it. CAS on `status: 'running'` and, when given, the worker that
   * holds it (`fromWorkerId`, a handoff) or a heartbeat older than
   * `staleBefore` (an orphan). Increments `queueGeneration` (the old
   * execution's checkpoint writes and heartbeats are refused from then on) and,
   * for an orphan, `recoveryCount`; sets `lastRecoveredAt` and the turn's
   * ceiling (`recoveryDeadlineAt`); clears `workerId`. Null when the run was not in that state.
   */
  requeueAgentRunForRecovery(
    id: string,
    tenantId: string,
    guard: { fromWorkerId?: string; staleBefore?: Date },
    recovery: { reason: 'handoff' | 'orphaned'; deadlineAt: Date },
  ): Promise<IAgentRun | null>;
  /**
   * Writes a run's checkpoint. `reset` replaces it (creating it when absent);
   * `append` adds chunks to the stored one. Refused — false — when a newer
   * execution of the run (`generation`) has written since, or, for `append`,
   * when there is nothing stored to append to.
   */
  writeAgentRunCheckpoint(write: AgentRunCheckpointWrite): Promise<boolean>;
  findAgentRunCheckpoint(runId: string, tenantId: string): Promise<IAgentRunCheckpoint | null>;
  deleteAgentRunCheckpoint(runId: string, tenantId: string): Promise<void>;
  /**
   * Updates callback delivery bookkeeping ONLY (`callbackStatus`,
   * `callbackAttempts`) — deliberately NOT guarded by `status = 'running'`
   * the way `finalizeAgentRun` is, because a callback delivery attempt (and
   * its retries, §12.6) happens AFTER the run has already reached its
   * terminal status. Reusing `finalizeAgentRun`'s CAS here would silently
   * no-op every callback bookkeeping write once the run is no longer
   * `running` — which is always, since finalize runs first.
   *
   * `data.callbackEventId` records which event the bookkeeping is for;
   * `options.onlyIfEventId` applies the write only while the row's
   * `callbackEventId` is that event (or unset), so the delivery of an older
   * event never overwrites the bookkeeping of a newer one. Null when it did not apply.
   */
  updateAgentRunCallback(
    id: string,
    tenantId: string,
    data: { callbackStatus: NonNullable<IAgentRun['callbackStatus']>; callbackAttempts: number; callbackEventId?: string | null },
    options?: { onlyIfEventId?: string },
  ): Promise<IAgentRun | null>;
  getAgentRunById(
    id: string,
    tenantId: string,
    projectId: string,
  ): Promise<IAgentRun | null>;
  /** Background-mode-only idempotency lookup (§9, §12.15), scoped by tenantId+projectId. */
  getAgentRunByIdempotencyKey(
    tenantId: string,
    projectId: string,
    idempotencyKey: string,
  ): Promise<IAgentRun | null>;
  /**
   * Heartbeat-sweep input for the crash-recovery reconciler (§7.1): `running`
   * rows in this tenant (every mode, `inline` included) whose `heartbeatAt` is
   * older than `heartbeatBefore`.
   */
  listStaleAgentRuns(
    tenantId: string,
    heartbeatBefore: Date,
  ): Promise<IAgentRun[]>;
  /**
   * Boot-time recovery input (§7.1): `queued` rows in this tenant — a
   * message the in-memory queue provider lost on process restart is safe to
   * republish as-is, since a `queued` run never started executing. `deferred`
   * rows are left out (their dispatcher publishes them), and so are
   * `scheduled` rows (not queued yet).
   */
  listQueuedAgentRuns(
    tenantId: string,
    options?: { createdBefore?: Date; limit?: number },
  ): Promise<IAgentRun[]>;
  /**
   * Runs whose callback never settled: a `callbackUrl`, a `pending` / `failed`
   * status with fewer than `maxAttempts` attempts, in a state that has a
   * callback to send (terminal or `requires_action`), untouched since
   * `updatedBefore`. The reconciler re-delivers these.
   */
  listAgentRunsWithUndeliveredCallbacks(
    tenantId: string,
    options: { updatedBefore: Date; maxAttempts: number; limit?: number },
  ): Promise<IAgentRun[]>;
  /**
   * Run listing, newest first (stable order: `createdAt` then id). Always
   * tenant+project scoped; everything else narrows it. `cursor` is the id of
   * the last row of the previous page (rows after it are returned). A caller
   * that wants `has_more` asks for `limit + 1` rows.
   */
  listAgentRuns(filter: {
    tenantId: string;
    projectId: string;
    agentKey?: string;
    conversationId?: string;
    status?: IAgentRun['status'][];
    /** One mode or any of several. */
    mode?: IAgentRun['mode'] | IAgentRun['mode'][];
    excludeModes?: IAgentRun['mode'][];
    /** `default` also matches rows with no class. */
    runClass?: AgentRunClass;
    triggerId?: string;
    channel?: NonNullable<IAgentRun['channel']>;
    trigger?: NonNullable<IAgentRun['trigger']>;
    /** Exact `key = value` pairs the run's metadata must carry. */
    metadata?: Record<string, string>;
    createdAfter?: Date;
    createdBefore?: Date;
    cursor?: string;
    /** Only the runs this user queued (the list of a caller who may not see other people's). */
    userId?: string;
    /** Leave out the runs of these agents (the hidden agents a flow owns). */
    excludeAgentKeys?: string[];
    limit?: number;
  }): Promise<IAgentRun[]>;
  /**
   * Sync-mode cleanup (§6): unconditional delete, not a finalize — a
   * `mode: 'sync'` row is a reservation slot, never a terminal record, and
   * an orphaned one (process crash mid-call) is freed the same way by the
   * reconciler. Also the undo of a refused (cap overflow) insert.
   */
  deleteAgentRun(id: string): Promise<boolean>;
  /**
   * §12.8 concurrency-cap input: count of `queued`+`running` rows. `runClass`
   * `default` also counts rows with no class.
   */
  countActiveAgentRuns(
    tenantId: string,
    projectId?: string,
    opts?: { mode?: IAgentRun['mode']; runClass?: AgentRunClass },
  ): Promise<number>;
  /**
   * Row counts per status (queue visibility, deferred caps, reminder quotas). Every
   * requested status is present in the result, 0 when there is none.
   */
  countAgentRunsByStatus(
    tenantId: string,
    opts: { statuses: IAgentRun['status'][]; runClass?: AgentRunClass; projectId?: string; channel?: NonNullable<IAgentRun['channel']>; createdAfter?: Date },
  ): Promise<Record<string, number>>;
  /** `scheduled` rows of this tenant whose `notBefore` is due, oldest first. */
  listDueScheduledAgentRuns(tenantId: string, now: Date, limit: number): Promise<IAgentRun[]>;
  /**
   * CAS `scheduled` -> `queued`, taking the conversation's active-run slot.
   * Null when the row is no longer `scheduled` (another node promoted or
   * canceled it); throws `AgentRunConflictError` when another run holds the
   * slot (the row stays `scheduled`, retried on the next tick).
   * `options.notBefore` moves the start time too (a reminder fired now, ahead of its time).
   */
  promoteScheduledAgentRun(runId: string, tenantId: string, options?: { notBefore?: Date }): Promise<IAgentRun | null>;
  /**
   * One atomic compare-and-set on a run's `metadata` (the state machine of a repeating reminder lives on its
   * occurrences): applies only while the run's status is one of `when.status` and every key of `when.metadata` has
   * that value (null = absent). Then merges `set` into the metadata (null removes a key; the other keys are kept) and,
   * with `options.cancel`, cancels the run too — a `scheduled` run only. Of two concurrent calls whose conditions
   * exclude each other, exactly one applies. Scoped by tenant + project; null when the run did not match (or does not
   * exist). Keys are plain words (`[A-Za-z0-9_]`).
   */
  updateAgentRunMetadataIf(
    runId: string,
    tenantId: string,
    projectId: string,
    when: AgentRunMetadataCondition,
    set: Record<string, string | null>,
    options?: AgentRunMetadataChangeOptions,
  ): Promise<IAgentRun | null>;

  // ── Repeating reminders (tenant-specific; agentReminderSeriesRow.ts) ──
  /**
   * Inserts a series. `slot_taken` when its `capSlot` is held by another series of the same person and agent (the
   * unique key decides): nothing is written.
   */
  createAgentReminderSeries(row: AgentReminderSeriesInsert): Promise<IAgentReminderSeries | AgentReminderSeriesSlotTaken>;
  getAgentReminderSeries(id: string, tenantId: string, projectId: string): Promise<IAgentReminderSeries | null>;
  listAgentReminderSeries(filter: AgentReminderSeriesFilter): Promise<IAgentReminderSeries[]>;
  /**
   * Compare-and-set: applies `patch` (and version + 1) only while the row is still at `version`. Null when it is not
   * (or does not exist); `slot_taken` when `patch.capSlot` is held by another series. One write, nothing else changes.
   */
  updateAgentReminderSeriesIf(
    id: string,
    tenantId: string,
    projectId: string,
    version: number,
    patch: AgentReminderSeriesPatch,
  ): Promise<IAgentReminderSeries | null | AgentReminderSeriesSlotTaken>;
  /** Retention: removes series whose `expiresAt` is before `before`; returns the number removed. */
  deleteExpiredAgentReminderSeries(tenantId: string, before: Date, limit: number): Promise<number>;

  /** `deferred` `queued` rows (notBefore absent or <= `dueBefore`), oldest first: the dispatcher's input. */
  listQueuedDeferredAgentRuns(
    tenantId: string,
    options: { limit: number; dueBefore: Date },
  ): Promise<IAgentRun[]>;
  /**
   * Deferred `queued` rows and overdue `scheduled` rows that have waited since
   * before `dueBefore` (their due time — `notBefore`, else `createdAt`) without
   * starting. The reconciler fails them as `expired`.
   */
  listExpiredWaitingAgentRuns(
    tenantId: string,
    options: { dueBefore: Date; limit: number },
  ): Promise<IAgentRun[]>;
  /**
   * CAS `queued` / `scheduled` -> `failed` with `errorReason: 'expired'` (a
   * deferred or scheduled run that never started in time), freeing the
   * conversation slot a queued row holds. Null when the row has moved on.
   * `expiresAt`, when given, is the row's new retention cutoff.
   */
  expireWaitingAgentRun(runId: string, tenantId: string, errorMessage: string, expiresAt?: Date): Promise<IAgentRun | null>;
  /** CAS on `running`: stamps `detachedAt` (the caller of an inline run stopped waiting). */
  markAgentRunDetached(runId: string, tenantId: string, at: Date): Promise<IAgentRun | null>;
  /** Stamps `lastPublishedAt` after a queue publish (no status guard). */
  markAgentRunPublished(runId: string, tenantId: string, at: Date): Promise<IAgentRun | null>;
  /**
   * §12.10 retention, following the `cleanupAgentTracingRetention` precedent.
   * Never deletes `queued`, `running`, `scheduled` or `requires_action` rows.
   */
  cleanupAgentRunRetention(options: {
    olderThan: Date;
    batchSize?: number;
  }): Promise<{ deletedCount: number }>;

  // ── Crawl results (tenant-specific) ──
  createCrawlResult(
    record: Omit<ICrawlResult, '_id' | 'createdAt'>,
  ): Promise<ICrawlResult>;
  listCrawlResults(
    jobId: string,
    options?: CrawlResultFilters & {
      limit?: number;
      skip?: number;
      /** Leave `bodyMarkdown` out — list views fetch one row's body on demand. */
      omitBody?: boolean;
    },
  ): Promise<ICrawlResult[]>;
  findCrawlResultById(id: string): Promise<ICrawlResult | null>;
  /**
   * Patch a crawl result's Knowledge Engine ingest outcome. Used both by the
   * live per-page ingest during a crawl and by a manual re-sync of a
   * previously-fetched job's results (no re-crawl involved).
   */
  updateCrawlResult(
    id: string,
    data: Partial<Pick<ICrawlResult, 'ragDocumentId' | 'ragStatus' | 'errorMessage'>>,
  ): Promise<ICrawlResult | null>;
  countCrawlResults(jobId: string, filters?: CrawlResultFilters): Promise<number>;
  /** Per-type row counts for a job (types with no rows are omitted). */
  countCrawlResultsByType(jobId: string): Promise<Partial<Record<ICrawlResult['type'], number>>>;
  /**
   * Delete all crawl results for a job. Used when an interrupted job is
   * restarted from scratch so the fresh run doesn't append duplicates to the
   * partial results the dead run already wrote. Returns the number deleted.
   */
  deleteCrawlResultsByJob(jobId: string): Promise<number>;
  /**
   * Delete one crawl result: the row a run wrote for a page and then found
   * its job claimed by another run. Returns whether it was deleted.
   */
  deleteCrawlResult(id: string): Promise<boolean>;

  // ── OCR jobs (tenant-specific) ──
  createOcrJob(
    record: Omit<IOcrJob, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IOcrJob>;
  updateOcrJob(
    id: string,
    data: Partial<Omit<IOcrJob, '_id' | 'tenantId' | 'createdAt'>>,
  ): Promise<IOcrJob | null>;
  findOcrJobById(id: string): Promise<IOcrJob | null>;
  listOcrJobs(
    tenantId: string,
    filters?: {
      projectId?: string;
      status?: OcrJobStatus | string;
      limit?: number;
    },
  ): Promise<IOcrJob[]>;
  deleteOcrJob(id: string): Promise<boolean>;

  /**
   * Atomically increment a job's running aggregate counters/usage/cost and
   * return the post-increment job, so callers can detect completion
   * (itemsProcessed + itemsFailed === itemsTotal) exactly once.
   */
  incrementOcrJobAggregates(
    id: string,
    delta: OcrJobAggregateDelta,
    extra?: { costCurrency?: string; lastItemAt?: Date },
  ): Promise<IOcrJob | null>;

  // ── OCR job items (tenant-specific) ──
  createOcrJobItem(
    record: Omit<IOcrJobItem, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IOcrJobItem>;
  createOcrJobItems(
    records: Array<Omit<IOcrJobItem, '_id' | 'createdAt' | 'updatedAt'>>,
  ): Promise<IOcrJobItem[]>;
  updateOcrJobItem(
    id: string,
    data: Partial<Omit<IOcrJobItem, '_id' | 'tenantId' | 'jobId' | 'createdAt'>>,
  ): Promise<IOcrJobItem | null>;
  findOcrJobItemById(id: string): Promise<IOcrJobItem | null>;
  listOcrJobItems(
    jobId: string,
    options?: { limit?: number; skip?: number; status?: string },
  ): Promise<IOcrJobItem[]>;

  // ── Batch API: jobs (tenant-specific) ──
  createBatchJob(
    record: Omit<IBatchJob, '_id' | 'createdAt' | 'updatedAt'>,
  ): Promise<IBatchJob>;
  updateBatchJob(
    id: string,
    data: Partial<Omit<IBatchJob, '_id' | 'tenantId' | 'createdAt'>>,
  ): Promise<IBatchJob | null>;
  findBatchJobById(id: string): Promise<IBatchJob | null>;
  listBatchJobs(
    tenantId: string,
    filters?: {
      projectId?: string;
      status?: BatchJobStatus | string;
      limit?: number;
    },
  ): Promise<IBatchJob[]>;
  /**
   * Atomically apply per-item deltas to the batch aggregates so concurrent
   * item completions never lose updates. The runner finalizes the batch when
   * (itemsSucceeded + itemsFailed + itemsCancelled === itemsTotal).
   */
  incrementBatchJobAggregates(
    id: string,
    delta: BatchJobAggregateDelta,
  ): Promise<IBatchJob | null>;

  // ── Batch API: items (tenant-specific) ──
  createBatchJobItems(
    records: Array<Omit<IBatchJobItem, '_id' | 'createdAt' | 'updatedAt'>>,
  ): Promise<IBatchJobItem[]>;
  updateBatchJobItem(
    id: string,
    data: Partial<Omit<IBatchJobItem, '_id' | 'tenantId' | 'batchId' | 'createdAt'>>,
  ): Promise<IBatchJobItem | null>;
  findBatchJobItemById(id: string): Promise<IBatchJobItem | null>;
  listBatchJobItems(
    batchId: string,
    options?: { limit?: number; skip?: number; status?: string },
  ): Promise<IBatchJobItem[]>;

  // ── Cluster: nodes (main database) ──
  upsertNode(
    record: Omit<INodeRecord, 'lastHeartbeatAt'> & { lastHeartbeatAt?: Date },
  ): Promise<INodeRecord>;
  heartbeatNode(name: string, at?: Date): Promise<void>;
  setNodeStatus(name: string, status: NodeStatus): Promise<void>;
  findNode(name: string): Promise<INodeRecord | null>;
  listNodes(filters?: { status?: NodeStatus }): Promise<INodeRecord[]>;
  markStaleNodesOffline(olderThan: Date): Promise<number>;

  // ── Cluster: instance assignments (main database) ──
  setInstanceAssignment(
    assignment: Omit<IInstanceAssignment, 'updatedAt'> & { updatedAt?: Date },
  ): Promise<IInstanceAssignment>;
  findInstanceAssignment(
    entityType: InstanceEntityType,
    entityId: string,
  ): Promise<IInstanceAssignment | null>;
  listInstanceAssignments(filters?: {
    entityType?: InstanceEntityType;
    nodeName?: string;
  }): Promise<IInstanceAssignment[]>;
  deleteInstanceAssignment(
    entityType: InstanceEntityType,
    entityId: string,
  ): Promise<boolean>;

  // ── Beta access codes (main database) ──
  /** Insert a code if it does not exist yet; returns the stored record either way. */
  createBetaAccessCode(record: { code: string; note?: string | null }): Promise<IBetaAccessCode>;
  findBetaAccessCode(code: string): Promise<IBetaAccessCode | null>;
  listBetaAccessCodes(filters?: { status?: BetaAccessCodeStatus }): Promise<IBetaAccessCode[]>;
  /**
   * Atomically claim an active code (active → used). Returns false when the
   * code does not exist or was already used/disabled.
   */
  consumeBetaAccessCode(code: string, usedBy: { email: string }): Promise<boolean>;
  /** Revert a used code back to active (rollback when registration fails after the claim). */
  releaseBetaAccessCode(code: string): Promise<boolean>;

  // ── Plan limits usage (main database) ──
  /** Atomically add to the tenant's monthly meters for a period (`YYYY-MM`, UTC). */
  incrementPlanUsageMonthly(
    tenantId: string,
    period: string,
    deltas: Partial<Record<MonthlyMeter, number>>,
  ): Promise<void>;
  getPlanUsageMonthly(tenantId: string, period: string): Promise<Partial<Record<MonthlyMeter, number>>>;
  listPlanUsageMonthly(
    period: string,
    opts?: { tenantIds?: string[] },
  ): Promise<Array<{ tenantId: string; period: string } & Partial<Record<MonthlyMeter, number>>>>;
  insertPlanLimitEvents(events: PlanLimitEvent[]): Promise<void>;
  /** Newest first. */
  listPlanLimitEvents(
    tenantId: string,
    opts: { since?: Date; kind?: PlanLimitKind; limit: number },
  ): Promise<PlanLimitEvent[]>;
  deletePlanLimitEventsBefore(cutoff: Date): Promise<number>;
  /** Keep the highest value seen for a tenant/day/dimension/hour. Dimension must match [a-zA-Z0-9_]+. */
  maxPlanUsagePeak(
    tenantId: string,
    day: string,
    dimension: string,
    hour: number,
    value: number,
  ): Promise<void>;
  getPlanUsagePeaks(
    tenantId: string,
    days: string[],
  ): Promise<Array<{ day: string; dimension: string; hour: number; value: number }>>;

  // ── IAM document store (tenant-scoped; collections/tables created lazily) ──
  /** One document by id, or null. */
  iamDocGet(collection: IamCollectionName, id: string): Promise<IIamDoc | null>;
  /** Insert-or-replace the whole document. */
  iamDocPut(collection: IamCollectionName, id: string, data: Record<string, unknown>): Promise<IIamDoc>;
  /**
   * Insert the document only when no document has this id, atomically: of two concurrent calls with the same id,
   * exactly one creates it. Returns the document created, or null when one already existed (left as it was).
   */
  iamDocCreate(collection: IamCollectionName, id: string, data: Record<string, unknown>): Promise<IIamDoc | null>;
  /**
   * Compare-and-set: replace the document's data only when it exists and every top-level field in `expect` equals the
   * stored value (strings, numbers, booleans), atomically. Returns the document written, or null when there is none
   * or it no longer matches (left as it was). Of two callers expecting the same state exactly one wins.
   */
  iamDocUpdateIf(
    collection: IamCollectionName,
    id: string,
    expect: Record<string, string | number | boolean>,
    data: Record<string, unknown>,
  ): Promise<IIamDoc | null>;
  /** Compare-and-delete: like `iamDocUpdateIf`, deleting the document. True when it was deleted. */
  iamDocDeleteIf(collection: IamCollectionName, id: string, expect: Record<string, string | number | boolean>): Promise<boolean>;
  /** Documents of a collection ordered by id; optional id prefix, limit (default 1000) and `afterId` (ids after it: the next page). */
  iamDocList(collection: IamCollectionName, options?: { idPrefix?: string; limit?: number; afterId?: string }): Promise<IIamDoc[]>;
  iamDocDelete(collection: IamCollectionName, id: string): Promise<boolean>;
  /** Delete every document of the collection (current tenant only); returns the count. */
  iamDocClear(collection: IamCollectionName): Promise<number>;
  /**
   * Atomically add `by` to the numeric `field` of the document (creating the
   * document / field at 0 first) and return the new value.
   */
  iamDocIncrement(collection: IamCollectionName, id: string, field: string, by?: number): Promise<number>;

  // ── IAM directory queries (read-only, offset-paged; for the Authorization center) ──
  /** Users of the tenant ordered by name; the returned `password` is always blank. */
  iamListUsers(query: IamUserQuery): Promise<IamPage<IUser>>;
  /** Groups of the tenant ordered by name. */
  iamListGroups(query: IamGroupQuery): Promise<IamPage<IGroup>>;
  /** Member count per group id (groups without members are 0). */
  iamCountGroupMembers(groupIds: string[]): Promise<Record<string, number>>;
  /** User ids that are members of the group, ordered by user id. */
  iamListGroupMemberIds(groupId: string, page: IamPageRequest): Promise<IamPage<string>>;
  /** API tokens of the tenant, newest first. Never contains a token secret or hash. */
  iamListTokens(query: IamTokenQuery): Promise<IamPage<IApiToken>>;
  /** Audit rows of the tenant, newest first. */
  iamListAuditEvents(query: IamAuditQuery): Promise<IamPage<IAuditLog>>;
  /** How many users match (the same filters as `iamListUsers`, without paging). */
  iamCountUsers(filter: IamUserFilter): Promise<number>;
  /** How many groups match. */
  iamCountGroups(filter: IamGroupFilter): Promise<number>;
  /** How many API tokens match. */
  iamCountTokens(filter: IamTokenFilter): Promise<number>;

  // ── Alert metric reads (rolling window aggregates; see provider/alertMetrics.ts) ──
  averageAnalysisRunAggregate(field: AnalysisRunAggregateField, window: AlertMetricWindow): Promise<AlertAverage>;
  averageEvaluationRunAggregate(field: EvaluationRunAggregateField, window: AlertMetricWindow): Promise<AlertAverage>;
  countFailedRagDocuments(query: RagFailedDocumentsQuery): Promise<number>;
  getGuardrailEvaluationMetrics(query: GuardrailEvaluationMetricsQuery): Promise<GuardrailEvaluationMetrics>;
  getGuardrailDecisionTotals(query: GuardrailEvaluationMetricsQuery): Promise<GuardrailDecisionTotals>;
  getInferenceServerMetricAverages(query: InferenceServerMetricAveragesQuery): Promise<InferenceServerMetricAverages>;
  listRedTeamRunAggregates(window: AlertMetricWindow): Promise<unknown[]>;

  // ── Device Center + Agent Runtime Sandbox (tenant-scoped) ──
  // EDITION SPLIT: these enterprise methods were moved to the overlay. In the enterprise
  // build they are re-added to this interface via declaration merging
  // (ee/overlay/src/enterprise/contract-augmentation.ts) and implemented by the
  // SandboxMixin/DeviceCenterMixin contributed through the enterprise registry. The community
  // edition does not declare or implement them.
}
