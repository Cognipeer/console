import { DatabaseProvider } from './provider.interface';
import { MongoDBProvider } from './mongodb.provider';
import { SQLiteProvider } from './sqlite.provider';
import { getConfig } from '@/lib/core/config';
import { createLogger } from '@/lib/core/logger';
import { registerShutdownHandler } from '@/lib/core/lifecycle';
import { registerHealthCheck } from '@/lib/core/health';
// Registers the edition's further providers (the enterprise edition's PostgreSQL) before getDatabase() runs.
import '@/enterprise/db-mixins';
import { getDatabaseProviderFactory } from '@/enterprise/database-providers';

const log = createLogger('database');

/** Health check body shared by both providers: `ping()` answers or the database is down. */
function providerHealth(provider: DatabaseProvider) {
  return async () => {
    try {
      await provider.ping();
      return { status: 'ok' as const };
    } catch (error) {
      return { status: 'down' as const, message: error instanceof Error ? error.message : String(error) };
    }
  };
}

let dbProvider: DatabaseProvider | null = null;

/**
 * Get (or lazily initialise) the global database provider instance.
 *
 * ## Concurrency model
 *
 * The gateway uses a **singleton provider** pattern:
 * - A single `DatabaseProvider` instance is created on first call and reused
 *   for the lifetime of the process.
 * - For tenant-scoped operations (users, projects, etc.) callers must
 *   invoke `switchToTenant(tenantDbName)` **before** issuing queries. The
 *   provider stores the selected tenant database in AsyncLocalStorage so
 *   concurrent requests do not share mutable tenant state.
 *
 * ### Important caveats
 *
 * 1. **Request isolation** – `switchToTenant` writes the selected tenant DB
 *    handle to the current async context. Calls in another request get their
 *    own context and cannot overwrite the tenant DB used by this request.
 *
 * 2. **Singleton lifecycle** – The provider is torn down by the registered
 *    shutdown handler (`registerShutdownHandler`). Tests should call
 *    `disconnectDatabase()` in their teardown to release resources.
 *
 * 3. **Provider selection** – Determined by `DB_PROVIDER` env var (`sqlite`,
 *    `mongodb`, or a provider the edition registers in
 *    `@/enterprise/database-providers`). SQLite is the default for self-hosted /
 *    on-prem setups when it is unset; a value it does not recognise is refused,
 *    never read as SQLite.
 *
 * @returns The shared `DatabaseProvider` instance.
 */
export async function getDatabase(): Promise<DatabaseProvider> {
  if (dbProvider) {
    return dbProvider;
  }

  const cfg = getConfig();
  // An unrecognised DB_PROVIDER reads as the default (sqlite) in the config; never open that in its place. Start-up
  // refuses it already; this covers a process that reaches the database without the start-up check (a script).
  const providerSetting = cfg.settings.errors.find((error) => error.key === 'DB_PROVIDER');
  if (providerSetting) {
    throw new Error(providerSetting.message);
  }

  if (cfg.database.provider === 'sqlite') {
    // ── SQLite provider ──────────────────────────────────────────────
    const provider = new SQLiteProvider(cfg.database.dataDir, cfg.database.mainDbName);
    await provider.connect();
    dbProvider = provider;
    log.info('SQLite connected successfully', { dataDir: cfg.database.dataDir });

    // Register health check
    registerHealthCheck('sqlite', providerHealth(provider));
  } else if (cfg.database.provider !== 'mongodb') {
    // ── A provider the edition registers (enterprise: postgres) ──────
    const name = cfg.database.provider;
    const factory = getDatabaseProviderFactory(name);
    if (!factory) {
      throw new Error(`DB_PROVIDER=${name} is not available in this edition`);
    }
    const provider = await factory(cfg);
    dbProvider = provider;
    log.info('Database connected successfully', { provider: name });
    registerHealthCheck(name, providerHealth(provider));
  } else {
    // ── MongoDB provider (default) ───────────────────────────────────
    if (!cfg.database.uri) {
      throw new Error('MONGODB_URI environment variable is not set');
    }

    const provider = new MongoDBProvider(
      cfg.database.uri,
      cfg.database.mainDbName,
      {
        minPoolSize: cfg.database.minPoolSize,
        maxPoolSize: cfg.database.maxPoolSize,
        connectTimeoutMS: cfg.database.connectTimeoutMs,
        socketTimeoutMS: cfg.database.socketTimeoutMs,
        serverSelectionTimeoutMS: cfg.database.serverSelectionTimeoutMs,
      },
      cfg.database.singleDatabase,
    );
    await provider.connect();
    dbProvider = provider;
    log.info('MongoDB connected successfully', { singleDatabase: cfg.database.singleDatabase });

    // Register health check
    registerHealthCheck('mongodb', providerHealth(provider));
  }

  if (cfg.database.tenantScopeMismatch === 'warn') {
    log.info(
      'Tenant scope mismatch guard runs in warn mode: switchToTenant to another tenant inside a runWithTenant scope is allowed and logged (rate-limited); the scope tenant keeps serving that caller\'s queries. Set DB_TENANT_SCOPE_MISMATCH=error to refuse such switches.',
    );
  }

  // Register shutdown handler
  registerShutdownHandler('database', async () => {
    await disconnectDatabase();
  });

  return dbProvider;
}

/**
 * Get database instance for a specific tenant.
 * This is a convenience function that gets the database and switches to the tenant.
 *
 * ⚠️ Prefer `runWithTenantScope` for any code path that is not already inside a
 * request-level `runWithTenant` scope (websockets, schedulers, fire-and-forget
 * tasks): `switchToTenant` alone does not survive the caller's continuation
 * after an `await`, so subsequent queries fall back to the process-global
 * tenant handle, which a concurrent request for another tenant can overwrite.
 *
 * Inside a `runWithTenant` scope for another tenant the switch cannot take
 * effect (the scope keeps serving that caller): it is logged by default and
 * refused with `DB_TENANT_SCOPE_MISMATCH=error`; use `runWithTenantScope` for
 * that tenant.
 */
export async function getTenantDatabase(
  tenantDbName: string,
): Promise<DatabaseProvider> {
  const db = await getDatabase();
  await db.switchToTenant(tenantDbName);
  return db;
}

/**
 * THE canonical tenant-scope wrapper for code that runs outside a
 * request-level tenant scope: websocket sessions, background schedulers,
 * fire-and-forget tasks, queue/job runners, transport bridges.
 *
 * Binds the tenant DB for the entire (sync + async) execution of `fn` via the
 * provider's `.run()`-based `runWithTenant`, which — unlike `switchToTenant` —
 * is immune to both the lost-`enterWith`-binding problem and the process-global
 * fallback that concurrent requests for other tenants can overwrite
 * (cross-tenant reads/writes). Falls back to `switchToTenant` only for partial
 * test doubles that do not implement `runWithTenant`.
 *
 * Do not hand-roll this per service — local clones drift (this consolidates
 * sandbox `inTenant`, crawler `runWithTenantDb`, and public-mcp's helper).
 */
export async function runWithTenantScope<T>(
  tenantDbName: string,
  fn: (db: DatabaseProvider) => T | Promise<T>,
): Promise<T> {
  const db = await getDatabase();
  if (typeof db.runWithTenant === 'function') {
    return db.runWithTenant(tenantDbName, () => fn(db));
  }
  await db.switchToTenant(tenantDbName);
  return fn(db);
}

export async function disconnectDatabase(): Promise<void> {
  if (dbProvider) {
    await dbProvider.disconnect();
    dbProvider = null;
    log.info('Database disconnected');
  }
}

// Export the provider interface for type safety
export type { DatabaseProvider } from './provider.interface';
export { AgentRunConflictError, AgentRunIdempotencyKeyTakenError } from './provider.interface';
export { AGENT_REMINDER_SERIES_SLOT_TAKEN } from './provider.interface';
export type { AgentReminderSeriesPatch, AgentReminderSeriesState, IAgentReminderSeries } from './provider.interface';
export {
  ENTITY_METRIC_BUCKET_MS,
  ENTITY_LATENCY_BUCKET_UPPER_MS,
  ENTITY_LATENCY_BUCKET_FIELDS,
  ENTITY_METRIC_COUNTER_FIELDS,
  AGENT_TRACING_DAILY_DIMS,
  AGENT_TRACING_DAILY_COUNTERS,
} from './provider.interface';
export type {
  IUser,
  IUserProject,
  IGroup,
  IGroupMember,
  IGroupProject,
  ProjectRole,
  ProjectMembershipSource,
  ITenant,
  ITenantOffboarding,
  ITenantOffboardingCertificate,
  ITenantOffboardingPending,
  ITenantOffboardingStepResult,
  TenantLifecycleStatus,
  IProject,
  IAuditLog,
  IApiToken,
  IAgentTracingSession,
  IAgentTracingEvent,
  AgentTracingDailyKind,
  AgentTracingDailyDim,
  AgentTracingDailyCounter,
  AgentTracingDailyCounters,
  AgentTracingDailyGroupField,
  AgentTracingDailyQuery,
  AgentTracingSessionRollupFields,
  IAgentTracingDailyRow,
  IAgentTracingDailyGroup,
  IModel,
  IModelReplica,
  IModelUsageLog,
  ModelUsageStatus,
  IModelUsageAggregate,
  IAgentTurnUsageSummary,
  IUsageAttributionFields,
  UsageActorType,
  UsageSource,
  IUsageDaily,
  IUsageDailyDayTotals,
  IUsageDailyIncrement,
  UsageDailyDayQuery,
  EntityMetricType,
  EntityMetricStoredType,
  EntityMetricSource,
  EntityMetricCounterField,
  EntityMetricCounters,
  EntityMetricsGroupField,
  EntityMetricsAggregateQuery,
  IEntityMetricIncrement,
  IEntityMetricRow,
  IEntityMetricAggregate,
  ModelCategory,
  ModelProviderType,
  IModelPricing,
  IModelUsageCostSnapshot,
  IModelUsageRouting,
  DynamicRoutingStrategy,
  DynamicRoutingSignal,
  DynamicRoutingOperator,
  IDynamicRoutingCondition,
  IDynamicRoutingRule,
  IDynamicDeciderLabel,
  IDynamicDeciderConfig,
  IDynamicComplexityConfig,
  IDynamicRoutingConfig,
  IDynamicRoutingTarget,
  IDynamicRoutingGuards,
  IDynamicPoolCandidate,
  IDynamicPoolEstimate,
  DynamicPoolPolicy,
  ISemanticCacheConfig,
  IPiiProtectionConfig,
  ITenantUserDirectoryEntry,
  ProviderDomain,
  IProviderRecord,
  IProviderLastTest,
  IVectorIndexRecord,
  IVectorQueryLog,
  IVectorQueryStats,
  IFileBucketRecord,
  IFileRecord,
  IFileMarkdownExtraction,
  FileRecordPatch,
  IFileEntriesPage,
  IFileBucketStats,
  FileListPurpose,
  FileTypeFilter,
  FileMarkdownStatus,
  IPrompt,
  IPromptVersion,
  IPromptComment,
  IQuotaPolicy,
  InferenceServerType,
  IInferenceServer,
  IInferenceServerMetrics,
  IGuardrail,
  GuardrailType,
  GuardrailAction,
  GuardrailFailMode,
  IGuardrailPresetPolicy,
  IGuardrailPiiPolicy,
  IGuardrailWordFilterPolicy,
  IGuardrailModerationPolicy,
  IGuardrailPromptShieldPolicy,
  IGuardrailEvaluationLog,
  IGuardrailEvalAggregate,
  IGuardrailWordList,
  // Guardrail hook plane (contract v2) — the PERSISTED config shapes. The
  // runtime call/verdict contract lives in @/lib/services/guardrail/hooks.
  GuardrailContractVersion,
  GuardrailHooksConfig,
  GuardrailHookId,
  GuardrailHookSchedule,
  GuardrailHookBinding,
  GuardrailMode,
  GuardrailSafetyAction,
  GuardrailPolicyFamily,
  GuardrailPolicyBase,
  GuardrailPolicy,
  GuardrailPiiPolicyConfig,
  GuardrailSecretsPolicyConfig,
  GuardrailWordFilterPolicyConfig,
  GuardrailRegexPolicyConfig,
  GuardrailRegexRule,
  GuardrailModerationPolicyConfig,
  GuardrailPromptShieldPolicyConfig,
  GuardrailCustomPolicyConfig,
  GuardrailToolAccessPolicyConfig,
  GuardrailWebhookPolicyConfig,
  GuardrailSideEffect,
  GuardrailJsonSchemaLite,
  GuardrailStreamSettings,
  GuardrailBlockReasonClass,
  GuardrailBlockedMessageSettings,
  GuardrailVerdictVisibility,
  IEvaluationTarget,
  IEvaluationExternalTarget,
  IEvaluationDataset,
  IEvaluationDatasetItem,
  IEvaluationDatasetItemRecord,
  IDatasetItemLabelMeta,
  EvaluationDatasetItemQuery,
  IEvaluationSuite,
  IEvaluationScorerConfig,
  IEvaluationScore,
  IEvaluationRun,
  IEvaluationRunItem,
  IEvaluationRunAggregate,
  AgentRevision,
  IAgentRunRevision,
  EvaluationTargetKind,
  EvaluationRunStatus,
  EvaluationRunMode,
  EvaluationRunActorType,
  EvaluationDatasetSource,
  EvaluationScorerType,
  EvaluationTurnMode,
  IRedTeamCampaign,
  IRedTeamRun,
  IRedTeamAttemptResult,
  IRedTeamAggregate,
  IRedTeamCategoryBreakdown,
  IRedTeamSignal,
  IRedTeamTurn,
  IRedTeamReview,
  IRedTeamPolicyConfig,
  RedTeamTargetKind,
  RedTeamRunStatus,
  RedTeamRunMode,
  RedTeamOutcome,
  RedTeamSeverity,
  IRedTeamCustomProbe,
  IRedTeamCustomAttempt,
  IRedTeamCustomJudgeLens,
  IRedTeamCustomDetectors,
  IRedTeamProbeSource,
  IRedTeamOverRefusalBreakdown,
  IRedTeamRunAttempt,
  IRedTeamRunGuard,
  RedTeamInconclusiveReason,
  IAnalysisDefinition,
  IAnalysisFieldDef,
  IAnalysisModes,
  IAnalysisConversation,
  IAnalysisTranscriptMessage,
  IAnalysisItemResult,
  IAnalysisFieldAccuracy,
  IAnalysisRun,
  IAnalysisRunAggregate,
  IAnalysisRunTarget,
  IAnalysisSource,
  IAnalysisReviewSettings,
  IAnalysisDecision,
  IAnalysisDecisionAggregate,
  IAnalysisResult,
  IAnalysisResultReview,
  AnalysisResultFilter,
  AnalysisResultSourceKind,
  AnalysisReviewReason,
  AnalysisFieldType,
  AnalysisRunStatus,
  AnalysisRunMode,
  AnalysisConversationSource,
  IPiiPolicy,
  IPiiScanLog,
  PiiScanOperation,
  IPiiCustomPattern,
  PiiAction,
  PiiEngine,
  PiiLanguage,
  PiiDetectionConfig,
  IAlertRule,
  IAlertEvent,
  IPrescriptionReport,
  PrescriptionReportStatus,
  PrescriptionSubjectKind,
  IAgentRun,
  AgentRunMode,
  AgentRunStatus,
  AgentRunErrorReason,
  AgentRunCallbackStatus,
  IWebhookEndpoint,
  IWebhookDelivery,
  WebhookEndpointStatus,
  WebhookDeliveryStatus,
  WebhookDisabledReason,
  AlertMetric,
  AlertModule,
  AlertConditionOperator,
  IAlertCondition,
  IAlertChannel,
  AlertChannelInput,
  IAlertDeliverableChannel,
  AlertDeliverableChannelInput,
  IAlertChannelLibraryEntry,
  AlertConditionMode,
  IAlertBaselineConfig,
  IAlertAbsenceConfig,
  IAlertSloConfig,
  IAlertRuleEntityScope,
  AlertRuleSeverity,
  AlertStatePhase,
  IAlertState,
  IAlertDelivery,
  IAlertRuleLastEvaluation,
  IAlertRuleTemplateRef,
  AlertEmailAudience,
  AlertDeliveryTrigger,
  AlertDeliveryStatus,
  IAlertStateFilter,
  IIncidentContext,
  AlertEventStatus,
  IIncident,
  IIncidentNote,
  IncidentSort,
  IIncidentStatRow,
  IncidentStatus,
  IncidentSeverity,
  IRagModule,
  IRagModuleAccess,
  IRagDocument,
  RagDocumentAccessFilter,
  IRagFolder,
  IRagFolderSource,
  IRagAclEntry,
  RagAclManagedBy,
  RagAclNodeType,
  IRagIdentityDomain,
  IRagIdentityUser,
  IRagIdentityUserMatchRule,
  IRagIdentityLink,
  RagIdentityDomainKind,
  IRagChunk,
  IRagQueryLog,
  RagChunkStrategy,
  IRagChunkConfig,
  IRagOcrSettings,
  IRagExtractionConfig,
  IRagSafetyConfig,
  IRagTableSchema,
  IRagTableColumn,
  IRagTableImport,
  IRagFieldGuideEntry,
  RagTableColumnType,
  RagTableColumnRole,
  IRagSafetyStage,
  IRagRetrievalSafetyStage,
  RagSafetyPiiAction,
  IRagDocumentExtraction,
  RagDocumentStatus,
  IReranker,
  IRerankerConfig,
  IRerankerRunLog,
  IWebSearchRunLog,
  IWebSearchInstance,
  RerankerStrategy,
  RerankerStatus,
  IMemoryStore,
  IMemoryStoreConfig,
  IMemoryItem,
  MemoryScope,
  MemorySource,
  MemoryStoreStatus,
  MemoryItemStatus,
  IConfigGroup,
  IConfigItem,
  IConfigAuditLog,
  IConfigValueRef,
  IConfigGroupRef,
  ConfigValueType,
  IMcpServer,
  IMcpTool,
  IMcpToolAnnotations,
  IMcpRequestLog,
  IMcpRequestAggregate,
  McpLogServerScope,
  McpRequestLogFilter,
  IMcpToolRequestSummary,
  IMcpAuditLog,
  McpAuditAction,
  McpServerStatus,
  McpAuthType,
  IMcpAuthConfig,
  IMcpOAuthConfig,
  IWorkloadGrantConnectionConfig,
  McpOAuthGrant,
  McpOAuthConnectionMode,
  McpServerWriteFence,
  OAuthProviderId,
  OAuthAppGrant,
  OAuthAppClientAuth,
  OAuthAppRegistration,
  OAuthAppStatus,
  OAuthConsumerKind,
  IOAuthAppEndpoints,
  IOAuthAppUsage,
  IOAuthApp,
  OAuthAppUnsetKey,
  OAuthConnectionOwnerType,
  OAuthConnectionStatus,
  IOAuthConnection,
  OAuthConnectionUnsetKey,
  OAuthConnectionFilter,
  McpSourceType,
  McpExposureProtocol,
  McpAccessMode,
  IMcpExposureConfig,
  IMcpRemoteConfig,
  IMcpStdioConfig,
  IMcpSandboxResources,
  IMcpGuardrailConfig,
  McpStdioRuntime,
  McpStdioExecutionMode,
  McpCallerType,
  McpCallTransport,
  IMcpHub,
  IMcpHubExposureConfig,
  McpHubStatus,
  IAgent,
  IAgentOwner,
  IAgentFlowOwner,
  IAgentPersonOwner,
  IAgentConfig,
  IAgentConversation,
  IAgentConversationActivityRow,
  IAgentConversationMessage,
  IAgentConversationMessageTally,
  IAgentConversationStoredMessage,
  IAgentConversationWithMessages,
  IAgentConversationListItem,
  IAgentConversationSearchHit,
  IAgentConversationSearchMatch,
  IAgentConversationState,
  IAgentRunCheckpoint,
  AgentRunCheckpointWrite,
  IAgentSessionConfig,
  IAgentSessionOverride,
  IAgentSessionCallOverride,
  AgentSessionScopeKind,
  AgentSessionWhenBusy,
  AgentSessionRole,
  AgentRoomKind,
  IAgentPendingAction,
  IAgentMessageFeedback,
  IAgentMessageVersion,
  AgentFeedbackRating,
  AgentFeedbackReason,
  AgentMessageFeedbackFilter,
  AgentMessageFeedbackTotals,
  IAgentSessionEvent,
  IAgentSessionBudget,
  AgentSessionStopReason,
  AgentSessionRuntimeStatus,
  NewAgentSessionEvent,
  IAgentTurnCompaction,
  IAgentTrigger,
  IAgentTriggerBase,
  AgentTriggerType,
  AgentTriggerTypeSettings,
  AgentTriggerOfType,
  AgentTriggerSchedule,
  AgentTriggerOnce,
  AgentTriggerWebhook,
  AgentTriggerPatch,
  NewAgentTrigger,
  AgentTriggerWebhookAuth,
  AgentTriggerWebhookPreset,
  AgentTriggerWebhookFilterRule,
  AgentTriggerConnector,
  IAgentTriggerDelivery,
  AgentTriggerDeliveryOutcome,
  IAgentSkill,
  IAgentSkillPolicy,
  IResourceAccessList,
  IAgentResourceOwner,
  IPersonResourceOwner,
  IMcpServerOwner,
  OwnedResourceListFilter,
  IAgentMemoryConfig,
  IAgentSandboxConfig,
  IAgentSandboxSeedFile,
  IAgentCallbackConfig,
  AgentRunClass,
  AgentResponseFormat,
  IAgentVariable,
  IAgentAttachmentsConfig,
  IAgentRemindersConfig,
  IAgentClientToolConfig,
  IAgentClientToolSurfaces,
  IAgentMessageAttachment,
  IAgentHumanInTheLoopConfig,
  AgentToolApprovalPolicy,
  AgentToolApprovalException,
  AgentToolApprovalExceptionAction,
  IAgentApprovalReason,
  AgentHitlUnattendedPolicy,
  IAgentMessagePendingAction,
  IAgentMcpOAuthRequest,
  IAgentPendingActionResolution,
  IAgentUserQuestion,
  AgentPendingActionKind,
  AgentPendingActionStatus,
  AgentSandboxMode,
  IAgentToolBinding,
  IAgentVersion,
  AgentStatus,
  AgentKind,
  ExternalAgentProtocol,
  IExternalAgentConnection,
  ITool,
  IToolAction,
  IToolActionAnnotations,
  IToolAuthConfig,
  IToolRequestLog,
  IToolRequestAggregate,
  ToolSourceType,
  ToolStatus,
  ToolAuthType,
  IBrowser,
  IBrowserSession,
  IBrowserSessionEvent,
  IBrowserSessionConfig,
  IBrowserAccessRules,
  BrowserStatus,
  BrowserSessionStatus,
  BrowserActionType,
  IBrowserFlow,
  IBrowserFlowInput,
  IBrowserFlowOutput,
  IBrowserFlowRun,
  IBrowserFlowStep,
  IBrowserFlowStepPolicy,
  IBrowserFlowStepResult,
  BrowserFlowRunStatus,
  BrowserFlowStatus,
  BrowserFlowTrigger,
  ICrawler,
  ICrawlJob,
  ICrawlResult,
  CrawlResultFilters,
  ICrawlerScope,
  ICrawlerCookie,
  ICrawlerHttpConfig,
  ICrawlerWebhookConfig,
  ICrawlerRagBinding,
  ICrawlerSchedule,
  ICrawlPlanSnapshot,
  CrawlerStatus,
  CrawlerEngine,
  CrawlerWebhookEvent,
  CrawlerScheduleMode,
  CrawlJobStatus,
  CrawlJobTrigger,
  CrawlResultType,
  IOcrJob,
  IOcrJobItem,
  IOcrJobItemResult,
  OcrJobItemSource,
  OcrJobStatus,
  OcrJobItemStatus,
  OcrJobMode,
  OcrOutputKind,
  OcrJobWebhookEvent,
  OcrJobItemCallbackStatus,
  OcrJobAggregateDelta,
  IBatchJob,
  IBatchJobItem,
  BatchJobStatus,
  BatchJobEndpoint,
  BatchJobItemStatus,
  BatchFileRef,
  BatchJobAggregateDelta,
  IRealtimeModel,
  IRealtimeSessionLog,
  RealtimeModelStatus,
  RealtimeSessionTransport,
  RealtimeSessionLogStatus,
  RealtimeSessionLogDelta,
  RealtimeTurnDetectionSettings,
  RealtimeSttMode,
  RealtimeFirstSpeaker,
  RealtimeFirstMessageMode,
  RealtimeFirstMessageSettings,
  RealtimeAgentVersion,
  RealtimeTelephonySettings,
  RealtimeCallStatus,
  RealtimeCallInfo,
  RealtimeTurnMetrics,
  RealtimeTurnKind,
  RealtimeTurnStatus,
  RealtimeTurnEndReason,
  RealtimeTurnRecord,
  IRealtimeSessionTurn,
  INodeRecord,
  IInstanceAssignment,
  NodeRole,
  NodeStatus,
  InstanceEntityType,
  InstanceAssignmentMode,
  IBetaAccessCode,
  BetaAccessCodeStatus,
  IIamDoc,
  IamCollectionName,
  IamPage,
  IamPageRequest,
  IamUserQuery,
  IamUserFilter,
  UserWriteGuard,
  IamGroupQuery,
  IamGroupFilter,
  IamTokenQuery,
  IamTokenFilter,
  IamAuditQuery,
  IExternalModelPricing,
  IExternalPricingVersion,
  IGpuHost,
  IGpuHostConnection,
  GpuHostConnectionMode,
  IGpuSlice,
  ILlmDeployment,
  IDeviceCenterCommand,
  IDeviceCenterEvent,
  IDeviceCenterSettings,
  ILlmPool,
  GpuHostStatus,
  GpuHostProvider,
  GpuHostAccelerator,
  GpuHostGpuFramework,
  GpuSliceKind,
  LlmDeploymentRuntime,
  LlmDeploymentModality,
  LlmDeploymentDesiredState,
  LlmDeploymentActualState,
  LlmPoolAlgorithm,
  LlmPoolStatus,
  DeviceCenterCommandStatus,
  AgentDistributionMode,
  // Agent Runtime Sandbox (independent of device center)
  ISandboxRunner,
  ISandboxTemplate,
  ISandboxInstance,
  ISandboxCommand,
  ISandboxEvent,
  ISandboxVolume,
  ISandboxSettings,
  SandboxRunnerStatus,
  SandboxInstanceState,
  SandboxDesiredState,
  SandboxCommandStatus,
  SandboxStorageProviderKind,
} from './provider.interface';
