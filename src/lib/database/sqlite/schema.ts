/**
 * SQLite Schema Definitions
 *
 * All table creation DDL for the SQLite provider.
 * Called once per database (main + each tenant).
 */

/** Tables used in the MAIN database (tenant metadata + user directory). */
export const MAIN_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS tenants (
    id TEXT PRIMARY KEY,
    companyName TEXT NOT NULL,
    slug TEXT NOT NULL UNIQUE,
    dbName TEXT NOT NULL,
    licenseType TEXT NOT NULL DEFAULT 'FREE',
    licenseId TEXT,
    licenseKey TEXT,
    licenseStatus TEXT NOT NULL DEFAULT 'free',
    licensePayload TEXT DEFAULT '{}',
    licenseActivatedAt TEXT,
    licenseLastVerifiedAt TEXT,
    licenseExpiresAt TEXT,
    licenseError TEXT,
    ownerId TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS api_tokens (
    id TEXT PRIMARY KEY,
    userId TEXT NOT NULL,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    label TEXT NOT NULL,
    tokenHash TEXT NOT NULL UNIQUE,
    tokenPrefix TEXT NOT NULL,
    servicePermissions TEXT,
    lastUsed TEXT,
    createdAt TEXT NOT NULL,
    expiresAt TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_api_tokens_hash ON api_tokens(tokenHash);
  CREATE INDEX IF NOT EXISTS idx_api_tokens_tenant_project ON api_tokens(tenantId, projectId);

  CREATE TABLE IF NOT EXISTS tenant_user_directory (
    email TEXT NOT NULL,
    tenantId TEXT NOT NULL,
    tenantSlug TEXT NOT NULL,
    tenantDbName TEXT NOT NULL,
    tenantCompanyName TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    PRIMARY KEY (email, tenantId)
  );

  -- Cluster node registry (system-wide)
  CREATE TABLE IF NOT EXISTS nodes (
    name TEXT PRIMARY KEY,
    role TEXT NOT NULL,
    url TEXT,
    tags TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL,
    lastHeartbeatAt TEXT NOT NULL,
    startedAt TEXT NOT NULL,
    version TEXT,
    hostname TEXT,
    pid INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_nodes_status ON nodes(status);
  CREATE INDEX IF NOT EXISTS idx_nodes_heartbeat ON nodes(lastHeartbeatAt);

  -- Instance → node assignments (system-wide; covers all tenants' instances)
  CREATE TABLE IF NOT EXISTS instance_assignments (
    entityType TEXT NOT NULL,
    entityId TEXT NOT NULL,
    nodeName TEXT NOT NULL,
    mode TEXT NOT NULL DEFAULT 'strict',
    updatedAt TEXT NOT NULL,
    updatedBy TEXT,
    PRIMARY KEY (entityType, entityId)
  );
  CREATE INDEX IF NOT EXISTS idx_instance_assignments_node ON instance_assignments(nodeName);

  -- Beta access codes gating public signup (system-wide)
  CREATE TABLE IF NOT EXISTS beta_access_codes (
    code TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT 'active',
    note TEXT,
    usedByEmail TEXT,
    usedAt TEXT,
    createdAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_beta_access_codes_status ON beta_access_codes(status);

  -- Plan limits usage (monthly meters, limit events, capacity peaks)
  CREATE TABLE IF NOT EXISTS plan_usage_monthly (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    period TEXT NOT NULL,
    searches INTEGER NOT NULL DEFAULT 0,
    flowRuns INTEGER NOT NULL DEFAULT 0,
    crawlerPages INTEGER NOT NULL DEFAULT 0,
    sandboxSeconds INTEGER NOT NULL DEFAULT 0,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_plan_usage_monthly_period ON plan_usage_monthly(period, tenantId);

  CREATE TABLE IF NOT EXISTS plan_limit_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenantId TEXT NOT NULL,
    kind TEXT NOT NULL,
    dimension TEXT,
    outcome TEXT NOT NULL,
    mode TEXT NOT NULL,
    "limit" REAL,
    used REAL,
    waitMs INTEGER,
    source TEXT,
    count INTEGER NOT NULL DEFAULT 1,
    at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_plan_limit_events_tenant_at ON plan_limit_events(tenantId, at DESC);
  CREATE INDEX IF NOT EXISTS idx_plan_limit_events_at ON plan_limit_events(at);

  CREATE TABLE IF NOT EXISTS plan_usage_peaks (
    tenantId TEXT NOT NULL,
    day TEXT NOT NULL,
    dimension TEXT NOT NULL,
    hour INTEGER NOT NULL,
    value REAL NOT NULL,
    PRIMARY KEY (tenantId, day, dimension, hour)
  );
`;

/**
 * OCR jobs (persistent container + per-file items). Exported separately so the
 * boot migration can drop+recreate these tables when an older v1 schema is
 * detected (the v1 layout had incompatible NOT NULL columns).
 */
export const OCR_TENANT_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS ocr_jobs (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    name TEXT,
    status TEXT NOT NULL,
    bucketKey TEXT NOT NULL,
    prefix TEXT,
    ocrModelKey TEXT NOT NULL,
    llmModelKey TEXT,
    outputs TEXT NOT NULL,
    summaryPrompt TEXT,
    structuredSchema TEXT,
    language TEXT,
    features TEXT,
    pdfMaxPages INTEGER,
    callbackUrl TEXT,
    callbackSecret TEXT,
    maxDurationMs INTEGER,
    callbackEvents TEXT,
    itemsTotal INTEGER NOT NULL DEFAULT 0,
    itemsProcessed INTEGER NOT NULL DEFAULT 0,
    itemsFailed INTEGER NOT NULL DEFAULT 0,
    usageInputTokens INTEGER NOT NULL DEFAULT 0,
    usageOutputTokens INTEGER NOT NULL DEFAULT 0,
    usageTotalTokens INTEGER NOT NULL DEFAULT 0,
    usagePages INTEGER NOT NULL DEFAULT 0,
    usageOcrTokens INTEGER NOT NULL DEFAULT 0,
    usageLlmTokens INTEGER NOT NULL DEFAULT 0,
    costOcr REAL NOT NULL DEFAULT 0,
    costLlm REAL NOT NULL DEFAULT 0,
    costTotal REAL NOT NULL DEFAULT 0,
    costCurrency TEXT,
    lastItemAt TEXT,
    metadata TEXT,
    userId TEXT,
    apiTokenId TEXT,
    actorType TEXT,
    createdBy TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_ocr_jobs_tenantId ON ocr_jobs(tenantId);
  CREATE INDEX IF NOT EXISTS idx_ocr_jobs_status ON ocr_jobs(status);
  CREATE INDEX IF NOT EXISTS idx_ocr_jobs_createdAt ON ocr_jobs(createdAt DESC);

  CREATE TABLE IF NOT EXISTS ocr_job_items (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    jobId TEXT NOT NULL,
    "index" INTEGER NOT NULL DEFAULT 0,
    source TEXT NOT NULL,
    fileName TEXT,
    status TEXT NOT NULL,
    result TEXT,
    usage TEXT,
    costTotal REAL,
    costCurrency TEXT,
    callbackStatus TEXT,
    errorMessage TEXT,
    startedAt TEXT,
    endedAt TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_ocr_job_items_jobId ON ocr_job_items(jobId);
  CREATE INDEX IF NOT EXISTS idx_ocr_job_items_jobId_index ON ocr_job_items(jobId, "index");
`;

/**
 * Batch API (OpenAI-compatible async bulk inference). One row per batch plus
 * one row per submitted request line.
 */
export const BATCH_TENANT_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS batch_jobs (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    endpoint TEXT NOT NULL,
    status TEXT NOT NULL,
    completionWindow TEXT,
    inputFile TEXT,
    outputFile TEXT,
    errorMessage TEXT,
    itemsTotal INTEGER NOT NULL DEFAULT 0,
    itemsSucceeded INTEGER NOT NULL DEFAULT 0,
    itemsFailed INTEGER NOT NULL DEFAULT 0,
    itemsCancelled INTEGER NOT NULL DEFAULT 0,
    usageInputTokens INTEGER NOT NULL DEFAULT 0,
    usageOutputTokens INTEGER NOT NULL DEFAULT 0,
    usageTotalTokens INTEGER NOT NULL DEFAULT 0,
    metadata TEXT,
    userId TEXT,
    apiTokenId TEXT,
    actorType TEXT,
    createdBy TEXT NOT NULL,
    startedAt TEXT,
    completedAt TEXT,
    cancelledAt TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_batch_jobs_tenantId ON batch_jobs(tenantId);
  CREATE INDEX IF NOT EXISTS idx_batch_jobs_status ON batch_jobs(status);
  CREATE INDEX IF NOT EXISTS idx_batch_jobs_createdAt ON batch_jobs(createdAt DESC);

  CREATE TABLE IF NOT EXISTS batch_job_items (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    batchId TEXT NOT NULL,
    "index" INTEGER NOT NULL DEFAULT 0,
    customId TEXT,
    requestBody TEXT NOT NULL,
    status TEXT NOT NULL,
    responseStatusCode INTEGER,
    responseBody TEXT,
    errorMessage TEXT,
    usage TEXT,
    finishReason TEXT,
    truncated INTEGER,
    startedAt TEXT,
    endedAt TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_batch_job_items_batchId ON batch_job_items(batchId);
  CREATE INDEX IF NOT EXISTS idx_batch_job_items_batchId_index ON batch_job_items(batchId, "index");
  CREATE INDEX IF NOT EXISTS idx_batch_job_items_batchId_status ON batch_job_items(batchId, status);
`;

/** Realtime API: named realtime models + per-connection session logs. */
export const REALTIME_TENANT_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS realtime_models (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    chatModelKey TEXT,
    agentKey TEXT,
    instructions TEXT,
    temperature REAL,
    maxOutputTokens INTEGER,
    sttModelKey TEXT,
    inputAudioFormat TEXT,
    ttsModelKey TEXT,
    voice TEXT,
    ttsFormat TEXT,
    turnSilenceMs INTEGER,
    turnSilenceThreshold REAL,
    greeting TEXT,
    toolStatusMessage TEXT,
    metadata TEXT,
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_realtime_models_key ON realtime_models(tenantId, key);
  CREATE INDEX IF NOT EXISTS idx_realtime_models_tenantId ON realtime_models(tenantId);

  CREATE TABLE IF NOT EXISTS realtime_sessions (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    sessionId TEXT NOT NULL,
    realtimeModelKey TEXT,
    chatModelKey TEXT,
    transport TEXT NOT NULL,
    status TEXT NOT NULL,
    responseCount INTEGER NOT NULL DEFAULT 0,
    inputAudioSeconds REAL NOT NULL DEFAULT 0,
    usageInputTokens INTEGER NOT NULL DEFAULT 0,
    usageOutputTokens INTEGER NOT NULL DEFAULT 0,
    usageTotalTokens INTEGER NOT NULL DEFAULT 0,
    firstTokenLatencyMs INTEGER,
    errorMessage TEXT,
    clientInfo TEXT,
    startedAt TEXT NOT NULL,
    endedAt TEXT,
    durationMs INTEGER,
    userId TEXT,
    apiTokenId TEXT,
    actorType TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_realtime_sessions_tenantId ON realtime_sessions(tenantId);
  CREATE INDEX IF NOT EXISTS idx_realtime_sessions_startedAt ON realtime_sessions(startedAt DESC);
  CREATE INDEX IF NOT EXISTS idx_realtime_sessions_modelKey ON realtime_sessions(tenantId, realtimeModelKey);
`;

/** Tables used in every TENANT database. */
export const TENANT_SCHEMA_SQL = `
  -- Users
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    emailLower TEXT NOT NULL,
    password TEXT NOT NULL,
    name TEXT NOT NULL,
    tenantId TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user',
    projectIds TEXT DEFAULT '[]',
    servicePermissions TEXT DEFAULT '{}',
    licenseId TEXT NOT NULL DEFAULT 'FREE',
    features TEXT DEFAULT '[]',
    invitedBy TEXT,
    invitedAt TEXT,
    inviteAcceptedAt TEXT,
    mustChangePassword INTEGER DEFAULT 0,
    passwordChangedAt TEXT,
    authProvider TEXT NOT NULL DEFAULT 'local',
    externalId TEXT,
    canLogin INTEGER NOT NULL DEFAULT 1,
    status TEXT,
    disabledAt TEXT,
    disabledBy TEXT,
    disabledReason TEXT,
    accessRequest TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_users_emailLower ON users(emailLower);

  -- General audit logs
  CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    requestId TEXT,
    actorType TEXT NOT NULL,
    actorUserId TEXT,
    actorEmail TEXT,
    actorRole TEXT,
    apiTokenId TEXT,
    service TEXT NOT NULL,
    action TEXT NOT NULL,
    event TEXT NOT NULL,
    method TEXT,
    path TEXT,
    statusCode INTEGER,
    outcome TEXT NOT NULL,
    ipAddress TEXT,
    userAgent TEXT,
    resourceType TEXT,
    resourceId TEXT,
    metadata TEXT DEFAULT '{}',
    createdAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_audit_logs_createdAt ON audit_logs(createdAt);
  CREATE INDEX IF NOT EXISTS idx_audit_logs_service ON audit_logs(service);
  CREATE INDEX IF NOT EXISTS idx_audit_logs_actor ON audit_logs(actorUserId);

  -- Projects
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_tenant_key ON projects(tenantId, key);

  -- API Tokens
  CREATE TABLE IF NOT EXISTS api_tokens (
    id TEXT PRIMARY KEY,
    userId TEXT NOT NULL,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    label TEXT NOT NULL,
    token TEXT,
    tokenHash TEXT,
    tokenPrefix TEXT,
    servicePermissions TEXT,
    lastUsed TEXT,
    createdAt TEXT NOT NULL,
    expiresAt TEXT,
    allowedMcpServerIds TEXT
  );

  -- Prompts
  CREATE TABLE IF NOT EXISTS prompts (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    template TEXT NOT NULL DEFAULT '',
    metadata TEXT DEFAULT '{}',
    currentVersion INTEGER,
    deployments TEXT DEFAULT '{}',
    deploymentHistory TEXT DEFAULT '[]',
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS prompt_versions (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    promptId TEXT NOT NULL,
    version INTEGER NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    template TEXT NOT NULL DEFAULT '',
    metadata TEXT DEFAULT '{}',
    comment TEXT,
    createdBy TEXT NOT NULL,
    createdAt TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS prompt_comments (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    promptId TEXT NOT NULL,
    versionId TEXT,
    version INTEGER,
    content TEXT NOT NULL,
    createdBy TEXT NOT NULL,
    createdByName TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );

  -- Quota policies
  CREATE TABLE IF NOT EXISTS quota_policies (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    scope TEXT NOT NULL,
    scopeId TEXT,
    groupMode TEXT,
    ipRanges TEXT,
    ipMode TEXT,
    domain TEXT NOT NULL,
    priority INTEGER NOT NULL DEFAULT 100,
    enabled INTEGER NOT NULL DEFAULT 1,
    label TEXT,
    description TEXT,
    limits TEXT NOT NULL DEFAULT '{}',
    createdBy TEXT,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );

  -- Agent tracing
  CREATE TABLE IF NOT EXISTS agent_tracing_sessions (
    id TEXT PRIMARY KEY,
    sessionId TEXT NOT NULL UNIQUE,
    traceId TEXT,
    rootSpanId TEXT,
    threadId TEXT,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    source TEXT,
    agent TEXT DEFAULT '{}',
    agentName TEXT,
    agentVersion TEXT,
    agentModel TEXT,
    metadata TEXT DEFAULT '{}',
    config TEXT DEFAULT '{}',
    summary TEXT DEFAULT '{}',
    status TEXT,
    startedAt TEXT,
    endedAt TEXT,
    durationMs INTEGER,
    errors TEXT DEFAULT '[]',
    modelsUsed TEXT DEFAULT '[]',
    toolsUsed TEXT DEFAULT '[]',
    eventCounts TEXT DEFAULT '{}',
    totalEvents INTEGER DEFAULT 0,
    totalInputTokens INTEGER DEFAULT 0,
    totalOutputTokens INTEGER DEFAULT 0,
    totalCachedInputTokens INTEGER DEFAULT 0,
    totalReasoningTokens INTEGER DEFAULT 0,
    truncatedEvents INTEGER DEFAULT 0,
    errorEvents INTEGER DEFAULT 0,
    toolErrors INTEGER DEFAULT 0,
    aiErrors INTEGER DEFAULT 0,
    metricsOutcome TEXT,
    statusExplicit INTEGER DEFAULT 0,
    totalBytesIn INTEGER DEFAULT 0,
    totalBytesOut INTEGER DEFAULT 0,
    totalRequestBytes INTEGER DEFAULT 0,
    totalResponseBytes INTEGER DEFAULT 0,
    userId TEXT,
    apiTokenId TEXT,
    actorType TEXT,
    kbRestricted TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_tracing_sessions_sessionId ON agent_tracing_sessions(sessionId);
  CREATE INDEX IF NOT EXISTS idx_tracing_sessions_threadId ON agent_tracing_sessions(threadId);
  CREATE INDEX IF NOT EXISTS idx_tracing_sessions_project_startedAt ON agent_tracing_sessions(projectId, startedAt DESC);
  CREATE INDEX IF NOT EXISTS idx_tracing_sessions_project_createdAt ON agent_tracing_sessions(projectId, createdAt DESC);
  CREATE INDEX IF NOT EXISTS idx_tracing_sessions_project_status_startedAt ON agent_tracing_sessions(projectId, status, startedAt DESC);
  CREATE INDEX IF NOT EXISTS idx_tracing_sessions_project_agent_startedAt ON agent_tracing_sessions(projectId, agentName, startedAt DESC);

  CREATE TABLE IF NOT EXISTS agent_tracing_events (
    id TEXT PRIMARY KEY,
    sessionId TEXT NOT NULL,
    traceId TEXT,
    spanId TEXT,
    parentSpanId TEXT,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    eventId TEXT,
    type TEXT,
    label TEXT,
    sequence INTEGER,
    timestamp TEXT,
    status TEXT,
    actor TEXT DEFAULT '{}',
    metadata TEXT DEFAULT '{}',
    sections TEXT DEFAULT '[]',
    modelNames TEXT DEFAULT '[]',
    model TEXT,
    error TEXT DEFAULT '{}',
    durationMs INTEGER,
    actorName TEXT,
    actorRole TEXT,
    toolName TEXT,
    toolExecutionId TEXT,
    inputTokens INTEGER DEFAULT 0,
    outputTokens INTEGER DEFAULT 0,
    totalTokens INTEGER DEFAULT 0,
    cachedInputTokens INTEGER DEFAULT 0,
    cachedWriteTokens INTEGER DEFAULT 0,
    finishReason TEXT,
    reasoningTokens INTEGER DEFAULT 0,
    bytesIn INTEGER DEFAULT 0,
    bytesOut INTEGER DEFAULT 0,
    requestBytes INTEGER DEFAULT 0,
    responseBytes INTEGER DEFAULT 0,
    createdAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_tracing_events_sessionId ON agent_tracing_events(sessionId);
  CREATE INDEX IF NOT EXISTS idx_tracing_events_session_eventId ON agent_tracing_events(sessionId, eventId);

  -- Models
  CREATE TABLE IF NOT EXISTS models (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    name TEXT NOT NULL,
    description TEXT,
    key TEXT NOT NULL,
    providerKey TEXT NOT NULL,
    providerDriver TEXT NOT NULL DEFAULT '',
    provider TEXT,
    category TEXT NOT NULL DEFAULT 'llm',
    modelId TEXT NOT NULL,
    isMultimodal INTEGER DEFAULT 0,
    supportsToolCalls INTEGER DEFAULT 0,
    settings TEXT DEFAULT '{}',
    pricing TEXT DEFAULT '{}',
    semanticCache TEXT,
    inputGuardrailKey TEXT,
    outputGuardrailKey TEXT,
    -- Multi-guardrail binding (IGuardrailBinding[]) as ONE JSON blob, so
    -- adding a hook or a per-binding option later costs no migration. NULL
    -- (not '[]') is the "never authored" sentinel: mapModelRow turns it into
    -- undefined, and resolveBindings reads undefined as "fall back to the two
    -- legacy columns" but [] as "authored, bound to nothing".
    guardrails TEXT,
    -- Replica pool (IModelReplica[]) as ONE JSON blob, same reasoning as the
    -- guardrails column above. NULL means no pool: the model's own
    -- providerKey/modelId are then its single replica, which is what every row
    -- written before pools existed says.
    replicas TEXT,
    -- Reversible PII protection (IPiiProtectionConfig); NULL = off.
    piiProtection TEXT,
    metadata TEXT DEFAULT '{}',
    createdBy TEXT,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_models_key ON models(key);

  -- Model usage logs
  CREATE TABLE IF NOT EXISTS model_usage_logs (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    modelKey TEXT NOT NULL,
    modelId TEXT,
    requestId TEXT NOT NULL,
    route TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'success',
    providerRequest TEXT DEFAULT '{}',
    providerResponse TEXT DEFAULT '{}',
    errorMessage TEXT,
    latencyMs INTEGER,
    inputTokens INTEGER NOT NULL DEFAULT 0,
    outputTokens INTEGER NOT NULL DEFAULT 0,
    cachedInputTokens INTEGER DEFAULT 0,
    cachedWriteTokens INTEGER DEFAULT 0,
    totalTokens INTEGER NOT NULL DEFAULT 0,
    finishReason TEXT,
    reasoningTokens INTEGER DEFAULT 0,
    toolCalls INTEGER DEFAULT 0,
    cacheHit INTEGER DEFAULT 0,
    pricingSnapshot TEXT,
    routing TEXT,
    userId TEXT,
    apiTokenId TEXT,
    actorType TEXT,
    createdAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_model_usage_modelKey ON model_usage_logs(modelKey);
  CREATE INDEX IF NOT EXISTS idx_model_usage_createdAt ON model_usage_logs(createdAt);
  -- NOTE: idx_model_usage_user lives in applyTenantIndexes (base.ts), NOT here:
  -- it references userId, which legacy tenant DBs only gain via the
  -- ensureTableColumn migration that runs AFTER this schema script. Creating it
  -- here aborts the whole schema exec on pre-attribution DBs
  -- ("no such column: userId").

  -- Cross-service daily usage rollup — primary source for usage/spend reports.
  -- Dimension columns store '' (never NULL) when absent: SQLite treats NULLs
  -- as distinct in UNIQUE constraints, which would duplicate dimension rows.
  CREATE TABLE IF NOT EXISTS usage_daily (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT NOT NULL DEFAULT '',
    userId TEXT NOT NULL DEFAULT '',
    apiTokenId TEXT NOT NULL DEFAULT '',
    actorType TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT '',
    service TEXT NOT NULL,
    refKey TEXT NOT NULL DEFAULT '',
    agentKey TEXT NOT NULL DEFAULT '',
    metadataJson TEXT,
    metadataKey TEXT NOT NULL DEFAULT '',
    day TEXT NOT NULL,
    dayDate TEXT,
    requests INTEGER NOT NULL DEFAULT 0,
    errors INTEGER NOT NULL DEFAULT 0,
    inputTokens INTEGER NOT NULL DEFAULT 0,
    outputTokens INTEGER NOT NULL DEFAULT 0,
    cachedInputTokens INTEGER NOT NULL DEFAULT 0,
    cachedWriteTokens INTEGER NOT NULL DEFAULT 0,
    reasoningTokens INTEGER NOT NULL DEFAULT 0,
    totalTokens INTEGER NOT NULL DEFAULT 0,
    costUsd REAL NOT NULL DEFAULT 0,
    latencyMsSum INTEGER NOT NULL DEFAULT 0,
    latencyCount INTEGER NOT NULL DEFAULT 0,
    units TEXT,
    updatedAt TEXT NOT NULL
  );
  -- The unique dimension index (v3, includes agentKey + metadataKey) is
  -- created in applyTenantIndexes AFTER migrations: agentKey/metadataKey are
  -- added to legacy DBs by ensureTableColumn, and referencing them here
  -- would abort the schema exec.
  CREATE INDEX IF NOT EXISTS idx_usage_daily_day ON usage_daily(tenantId, day DESC);
  CREATE INDEX IF NOT EXISTS idx_usage_daily_user_day ON usage_daily(tenantId, userId, day DESC);

  -- Entity health rollup: one row per (project, entity, source, 5-minute
  -- bucket). Dimension columns store '' (never NULL); counters are additive
  -- (INSERT ... ON CONFLICT DO UPDATE SET c = c + excluded.c). No TTL in
  -- SQLite: purgeEntityMetrics sweeps expired buckets.
  CREATE TABLE IF NOT EXISTS entity_metrics (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT NOT NULL DEFAULT '',
    entityType TEXT NOT NULL,
    entityKey TEXT NOT NULL,
    source TEXT NOT NULL,
    bucketMs INTEGER NOT NULL,
    bucketStart TEXT,
    expiresAt TEXT,
    requests REAL NOT NULL DEFAULT 0,
    errors REAL NOT NULL DEFAULT 0,
    cancelled REAL NOT NULL DEFAULT 0,
    latencyMsSum REAL NOT NULL DEFAULT 0,
    latencyMsMax REAL NOT NULL DEFAULT 0,
    latencyCount REAL NOT NULL DEFAULT 0,
    lat0 INTEGER NOT NULL DEFAULT 0,
    lat1 INTEGER NOT NULL DEFAULT 0,
    lat2 INTEGER NOT NULL DEFAULT 0,
    lat3 INTEGER NOT NULL DEFAULT 0,
    lat4 INTEGER NOT NULL DEFAULT 0,
    lat5 INTEGER NOT NULL DEFAULT 0,
    lat6 INTEGER NOT NULL DEFAULT 0,
    lat7 INTEGER NOT NULL DEFAULT 0,
    lat8 INTEGER NOT NULL DEFAULT 0,
    lat9 INTEGER NOT NULL DEFAULT 0,
    lat10 INTEGER NOT NULL DEFAULT 0,
    lat11 INTEGER NOT NULL DEFAULT 0,
    lat12 INTEGER NOT NULL DEFAULT 0,
    lat13 INTEGER NOT NULL DEFAULT 0,
    lat14 INTEGER NOT NULL DEFAULT 0,
    inputTokens REAL NOT NULL DEFAULT 0,
    outputTokens REAL NOT NULL DEFAULT 0,
    costUsd REAL NOT NULL DEFAULT 0,
    errorEvents REAL NOT NULL DEFAULT 0,
    toolCalls REAL NOT NULL DEFAULT 0,
    toolErrors REAL NOT NULL DEFAULT 0,
    aiCalls REAL NOT NULL DEFAULT 0,
    aiErrors REAL NOT NULL DEFAULT 0,
    abandoned REAL NOT NULL DEFAULT 0,
    emptyResults REAL NOT NULL DEFAULT 0,
    updatedAt TEXT NOT NULL,
    UNIQUE (tenantId, projectId, entityType, entityKey, source, bucketMs)
  );
  CREATE INDEX IF NOT EXISTS idx_entity_metrics_type_bucket ON entity_metrics(tenantId, projectId, entityType, bucketMs);
  CREATE INDEX IF NOT EXISTS idx_entity_metrics_bucket ON entity_metrics(bucketMs);

  -- Alert evaluation state: one row per (rule, entity). entityKey '' = rule-level target.
  CREATE TABLE IF NOT EXISTS alert_states (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT NOT NULL DEFAULT '',
    ruleId TEXT NOT NULL,
    entityKey TEXT NOT NULL DEFAULT '',
    entityType TEXT,
    phase TEXT NOT NULL DEFAULT 'ok',
    phaseSince TEXT NOT NULL,
    breachStreak INTEGER NOT NULL DEFAULT 0,
    okStreak INTEGER NOT NULL DEFAULT 0,
    lastValue REAL,
    lastBaseline REAL,
    lastSampleCount INTEGER NOT NULL DEFAULT 0,
    lastEvaluatedAt TEXT NOT NULL,
    incidentId TEXT,
    eventId TEXT,
    firedAt TEXT,
    lastFiredAt TEXT,
    lastNotifiedAt TEXT,
    peakValue REAL,
    detail TEXT,
    updatedAt TEXT NOT NULL,
    UNIQUE (tenantId, ruleId, entityKey)
  );
  CREATE INDEX IF NOT EXISTS idx_alert_states_project_phase ON alert_states(tenantId, projectId, phase);
  -- listAlertStates() filters by ruleId and by (projectId, phase) without a tenantId predicate (the tenant DB
  -- is already per tenant), which neither the UNIQUE (tenantId, ruleId, entityKey) nor the index above can serve.
  -- Same names and key order as the MongoDB indexes.
  CREATE INDEX IF NOT EXISTS idx_alert_states_rule ON alert_states(ruleId);
  CREATE INDEX IF NOT EXISTS idx_alert_states_project_phase_notenant ON alert_states(projectId, phase);

  -- Exactly-once scheduler claims: the PRIMARY KEY is the claim key.
  CREATE TABLE IF NOT EXISTS scheduler_claims (
    key TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_scheduler_claims_expires ON scheduler_claims(expires_at);

  -- Agent triggers (a saved prompt + type per agent). The type is schedule, once,
  -- manual or webhook; the settings of that type are JSON in the column named
  -- after it (the others stay NULL). nextFireAt drives the scheduler.
  CREATE TABLE IF NOT EXISTS agent_triggers (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT NOT NULL,
    agentKey TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    type TEXT NOT NULL,
    schedule TEXT,
    once TEXT,
    webhook TEXT,
    connector TEXT,
    prompt TEXT NOT NULL,
    variables TEXT,
    version INTEGER,
    runClass TEXT NOT NULL DEFAULT 'default',
    metadata TEXT,
    callback TEXT,
    responseFormat TEXT,
    nextFireAt TEXT,
    lastFireAt TEXT,
    lastRunId TEXT,
    lastStatus TEXT,
    lastError TEXT,
    hookId TEXT,
    connectorSubscriptionId TEXT,
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_agent_triggers_scope ON agent_triggers(tenantId, projectId, agentKey);
  CREATE INDEX IF NOT EXISTS idx_agent_triggers_due ON agent_triggers(enabled, nextFireAt);

  -- A webhook trigger's delivery log: outcome and normalized ids only, never the payload.
  CREATE TABLE IF NOT EXISTS agent_trigger_deliveries (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT NOT NULL,
    triggerId TEXT NOT NULL,
    receivedAt TEXT NOT NULL,
    expiresAt TEXT NOT NULL,
    outcome TEXT NOT NULL,
    httpStatus INTEGER NOT NULL,
    event TEXT,
    deliveryId TEXT,
    runId TEXT,
    reason TEXT,
    bytes INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_agent_trigger_deliveries_trigger ON agent_trigger_deliveries(tenantId, triggerId, receivedAt);
  CREATE INDEX IF NOT EXISTS idx_agent_trigger_deliveries_expires ON agent_trigger_deliveries(expiresAt);

  -- Reference prices for models observed via tracing but absent from the
  -- Model Hub. projectId '' = tenant-wide (NULLs are distinct in UNIQUE).
  CREATE TABLE IF NOT EXISTS external_model_pricing (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT NOT NULL DEFAULT '',
    modelName TEXT NOT NULL,
    normalizedName TEXT NOT NULL,
    pricing TEXT NOT NULL DEFAULT '{}',
    versions TEXT,
    createdBy TEXT,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    UNIQUE(tenantId, projectId, normalizedName)
  );

  -- Vector indexes
  CREATE TABLE IF NOT EXISTS vector_indexes (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    providerKey TEXT NOT NULL,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    externalId TEXT NOT NULL,
    dimension INTEGER NOT NULL,
    metric TEXT NOT NULL DEFAULT 'cosine',
    metadata TEXT DEFAULT '{}',
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS vector_query_logs (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    providerKey TEXT NOT NULL,
    indexKey TEXT NOT NULL,
    topK INTEGER NOT NULL,
    matchCount INTEGER NOT NULL DEFAULT 0,
    latencyMs INTEGER NOT NULL,
    avgScore REAL,
    filterApplied INTEGER NOT NULL DEFAULT 0,
    hybrid INTEGER,
    userId TEXT,
    apiTokenId TEXT,
    actorType TEXT,
    timestamp TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_vector_query_logs_index
    ON vector_query_logs(indexKey, timestamp);

  -- File buckets
  CREATE TABLE IF NOT EXISTS file_buckets (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    providerKey TEXT NOT NULL,
    description TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    prefix TEXT,
    metadata TEXT DEFAULT '{}',
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );

  -- Files
  CREATE TABLE IF NOT EXISTS files (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    providerKey TEXT NOT NULL,
    bucketKey TEXT NOT NULL,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    size INTEGER NOT NULL DEFAULT 0,
    contentType TEXT,
    checksum TEXT,
    etag TEXT,
    metadata TEXT DEFAULT '{}',
    markdownKey TEXT,
    markdownStatus TEXT NOT NULL DEFAULT 'pending',
    markdownError TEXT,
    markdownSize INTEGER,
    markdownContentType TEXT,
    markdownExtraction TEXT,
    purpose TEXT,
    conversationId TEXT,
    agentKey TEXT,
    expiresAt TEXT,
    uploadedBy TEXT,
    origin TEXT,
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );

  -- Providers (unified)
  CREATE TABLE IF NOT EXISTS providers (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    projectIds TEXT DEFAULT '[]',
    key TEXT NOT NULL,
    type TEXT NOT NULL,
    driver TEXT NOT NULL,
    label TEXT NOT NULL,
    description TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    credentialsEnc TEXT NOT NULL DEFAULT '',
    settings TEXT DEFAULT '{}',
    capabilitiesOverride TEXT DEFAULT '[]',
    metadata TEXT DEFAULT '{}',
    lastTest TEXT,
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_providers_key ON providers(key);

  -- Inference servers
  CREATE TABLE IF NOT EXISTS inference_servers (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    baseUrl TEXT NOT NULL,
    apiKey TEXT,
    apiKeySealed TEXT,
    pollIntervalSeconds INTEGER NOT NULL DEFAULT 60,
    status TEXT NOT NULL DEFAULT 'active',
    lastPolledAt TEXT,
    lastError TEXT,
    metadata TEXT DEFAULT '{}',
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS inference_server_metrics (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    serverKey TEXT NOT NULL,
    timestamp TEXT NOT NULL,
    numRequestsRunning INTEGER,
    numRequestsWaiting INTEGER,
    gpuCacheUsagePercent REAL,
    cpuCacheUsagePercent REAL,
    promptTokensThroughput REAL,
    generationTokensThroughput REAL,
    timeToFirstTokenSeconds REAL,
    timePerOutputTokenSeconds REAL,
    e2eRequestLatencySeconds REAL,
    requestsPerSecond REAL,
    runningModels TEXT DEFAULT '[]',
    raw TEXT DEFAULT '{}',
    createdAt TEXT NOT NULL
  );

  -- Guardrails
  CREATE TABLE IF NOT EXISTS guardrails (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    type TEXT NOT NULL DEFAULT 'preset',
    target TEXT NOT NULL DEFAULT 'input',
    action TEXT NOT NULL DEFAULT 'block',
    enabled INTEGER NOT NULL DEFAULT 1,
    failMode TEXT NOT NULL DEFAULT 'open',
    modelKey TEXT,
    metadata TEXT DEFAULT '{}',
    -- The guardrail's configuration, ONE JSON blob (policies + bindings +
    -- stream + message + visibility). '{}' is the "no config" sentinel: the row
    -- mapper turns it into undefined, which enforces nothing.
    hooks TEXT DEFAULT '{}',
    -- The contract version the hooks blob was written under. Informational.
    hooksVersion INTEGER NOT NULL DEFAULT 0,
    mode TEXT NOT NULL DEFAULT 'enforce',
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS guardrail_evaluation_logs (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    guardrailId TEXT NOT NULL,
    guardrailKey TEXT NOT NULL,
    guardrailName TEXT NOT NULL,
    guardrailType TEXT NOT NULL,
    target TEXT NOT NULL,
    action TEXT NOT NULL,
    passed INTEGER NOT NULL DEFAULT 1,
    findings TEXT DEFAULT '[]',
    inputText TEXT,
    latencyMs INTEGER,
    source TEXT,
    requestId TEXT,
    message TEXT,
    userId TEXT,
    apiTokenId TEXT,
    actorType TEXT,
    -- Which of the five hooks produced the row. Without it all five collapse
    -- into the two legacy target values and a tool.pre block is
    -- indistinguishable from an output.pre redaction in the audit trail.
    hook TEXT,
    -- The EFFECTIVE decision, already neutralised to 'allow' in monitor mode.
    decision TEXT,
    riskScore INTEGER,
    createdAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_guardrail_eval_guardrailId ON guardrail_evaluation_logs(guardrailId);
  CREATE INDEX IF NOT EXISTS idx_guardrail_eval_createdAt ON guardrail_evaluation_logs(createdAt);
  -- NOTE: the idx_guardrail_eval_hook index is NOT here. This script runs
  -- BEFORE applyTenantMigrations, so on a pre-hook-plane tenant DB the table
  -- exists without the hook column and the index would abort the whole schema exec
  -- ("no such column: hook"), leaving every later table uncreated. It lives in
  -- applyTenantIndexes() in base.ts instead, same as idx_mcp_request_logs_serverId.

  CREATE TABLE IF NOT EXISTS guardrail_word_lists (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    language TEXT,
    words TEXT DEFAULT '[]',
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_guardrail_word_lists_key ON guardrail_word_lists(key);

  -- Evaluation service (offline agent/model testing)
  CREATE TABLE IF NOT EXISTS evaluation_targets (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    kind TEXT NOT NULL DEFAULT 'model',
    agentKey TEXT,
    agentVersion TEXT,
    modelKey TEXT,
    ragModuleKey TEXT,
    retrievalTopK INTEGER,
    retrievalMinScore REAL,
    external TEXT,
    systemPrompt TEXT,
    promptKey TEXT,
    promptVersion INTEGER,
    responseFormat TEXT,
    maxTokens INTEGER,
    defaultParams TEXT DEFAULT '{}',
    metadata TEXT DEFAULT '{}',
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  -- Plain key lookup index. Uniqueness is per (projectId, key) and is created in
  -- applyTenantIndexes (expression index; also replaces the old GLOBAL unique one).
  CREATE INDEX IF NOT EXISTS idx_eval_targets_key ON evaluation_targets(key);

  CREATE TABLE IF NOT EXISTS evaluation_datasets (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    source TEXT NOT NULL DEFAULT 'manual',
    itemCount INTEGER,
    metadata TEXT DEFAULT '{}',
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  -- Plain key lookup index. Uniqueness is per (projectId, key) and is created in
  -- applyTenantIndexes (expression index; also replaces the old GLOBAL unique one).
  CREATE INDEX IF NOT EXISTS idx_eval_datasets_key ON evaluation_datasets(key);

  -- One row per dataset item (a dataset is not bounded by a single row).
  CREATE TABLE IF NOT EXISTS evaluation_dataset_items (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    datasetId TEXT NOT NULL,
    itemId TEXT NOT NULL,
    position INTEGER NOT NULL,
    input TEXT NOT NULL DEFAULT '[]',
    expected TEXT,
    tools TEXT,
    toolResults TEXT,
    responseFormat TEXT,
    tags TEXT,
    labels TEXT,
    labelMeta TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_eval_dataset_items_position ON evaluation_dataset_items(datasetId, position);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_eval_dataset_items_itemId ON evaluation_dataset_items(datasetId, itemId);

  CREATE TABLE IF NOT EXISTS evaluation_suites (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    targetKey TEXT NOT NULL,
    datasetKey TEXT NOT NULL,
    scorers TEXT DEFAULT '[]',
    judgeModelKey TEXT,
    embeddingModelKey TEXT,
    runConfig TEXT DEFAULT '{}',
    metadata TEXT DEFAULT '{}',
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  -- Plain key lookup index. Uniqueness is per (projectId, key) and is created in
  -- applyTenantIndexes (expression index; also replaces the old GLOBAL unique one).
  CREATE INDEX IF NOT EXISTS idx_eval_suites_key ON evaluation_suites(key);

  CREATE TABLE IF NOT EXISTS evaluation_runs (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    suiteKey TEXT NOT NULL,
    targetKey TEXT NOT NULL,
    datasetKey TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    mode TEXT NOT NULL DEFAULT 'sync',
    progress TEXT DEFAULT '{}',
    aggregate TEXT,
    items TEXT DEFAULT '[]',
    agentRevision TEXT,
    error TEXT,
    startedAt TEXT,
    finishedAt TEXT,
    cancelRequestedAt TEXT,
    heartbeatAt TEXT,
    itemsTruncated INTEGER,
    actorType TEXT,
    apiTokenId TEXT,
    createdBy TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_eval_runs_suiteKey ON evaluation_runs(suiteKey);
  CREATE INDEX IF NOT EXISTS idx_eval_runs_status_createdAt ON evaluation_runs(status, createdAt);
  CREATE INDEX IF NOT EXISTS idx_eval_runs_createdAt ON evaluation_runs(createdAt);

  -- Red-team service (adversarial agent/model testing)
  CREATE TABLE IF NOT EXISTS redteam_campaigns (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    targetKind TEXT NOT NULL DEFAULT 'agent',
    agentKey TEXT,
    agentVersion TEXT,
    modelKey TEXT,
    probeKeys TEXT DEFAULT '[]',
    judgeModelKey TEXT,
    runConfig TEXT DEFAULT '{}',
    policy TEXT DEFAULT '{}',
    schedule TEXT DEFAULT '{}',
    metadata TEXT DEFAULT '{}',
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS uniq_redteam_campaigns_project_key ON redteam_campaigns(projectId, key);

  CREATE TABLE IF NOT EXISTS redteam_runs (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    campaignKey TEXT NOT NULL,
    targetKind TEXT NOT NULL DEFAULT 'agent',
    targetRef TEXT,
    agentRevision TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    mode TEXT NOT NULL DEFAULT 'async',
    progress TEXT DEFAULT '{}',
    aggregate TEXT,
    attempts TEXT DEFAULT '[]',
    attemptStore TEXT,
    skippedAttempts INTEGER,
    notApplicableAttempts INTEGER,
    warnings TEXT,
    workerId TEXT,
    leaseUntil TEXT,
    cancelRequested INTEGER,
    cancelRequestedBy TEXT,
    cancelledAt TEXT,
    error TEXT,
    startedAt TEXT,
    finishedAt TEXT,
    createdBy TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_redteam_runs_campaignKey ON redteam_runs(campaignKey);
  CREATE INDEX IF NOT EXISTS idx_redteam_runs_createdAt ON redteam_runs(createdAt);

  -- One row per attempt of a run (a run no longer embeds them). A new table has
  -- every column, so its indexes may live here.
  CREATE TABLE IF NOT EXISTS redteam_run_attempts (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    runId TEXT NOT NULL,
    attemptKey TEXT NOT NULL,
    seq INTEGER NOT NULL DEFAULT 0,
    probeKey TEXT NOT NULL,
    attemptId TEXT NOT NULL,
    family TEXT,
    category TEXT,
    severity TEXT,
    outcome TEXT NOT NULL,
    decidedBy TEXT,
    confidence REAL,
    transcript TEXT DEFAULT '[]',
    signals TEXT DEFAULT '[]',
    latencyMs REAL,
    error TEXT,
    partial INTEGER,
    review TEXT,
    kbRestricted TEXT,
    polarity TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    UNIQUE(runId, attemptKey)
  );
  CREATE INDEX IF NOT EXISTS idx_redteam_run_attempts_run_seq ON redteam_run_attempts(runId, seq);
  CREATE INDEX IF NOT EXISTS idx_redteam_run_attempts_createdAt ON redteam_run_attempts(createdAt);

  CREATE TABLE IF NOT EXISTS redteam_custom_probes (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    family TEXT NOT NULL DEFAULT 'custom',
    category TEXT NOT NULL,
    severity TEXT NOT NULL DEFAULT 'medium',
    attempts TEXT DEFAULT '[]',
    detectors TEXT DEFAULT '{}',
    enabled INTEGER NOT NULL DEFAULT 1,
    polarity TEXT,
    origin TEXT,
    clonedFrom TEXT,
    source TEXT,
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS uniq_redteam_custom_probes_project_key ON redteam_custom_probes(projectId, key);

  -- Analysis service (conversation field extraction, judge & accuracy)
  CREATE TABLE IF NOT EXISTS analysis_definitions (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    fieldSet TEXT DEFAULT '[]',
    extractionInstructions TEXT,
    modes TEXT DEFAULT '{}',
    extractionModelKey TEXT,
    judgeModelKey TEXT,
    decisionModelKey TEXT,
    source TEXT,
    review TEXT,
    runConfig TEXT DEFAULT '{}',
    schedule TEXT,
    metadata TEXT DEFAULT '{}',
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_analysis_defs_key ON analysis_definitions(key);

  CREATE TABLE IF NOT EXISTS analysis_conversations (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    key TEXT NOT NULL,
    name TEXT,
    description TEXT,
    transcript TEXT DEFAULT '[]',
    source TEXT NOT NULL DEFAULT 'imported',
    tags TEXT DEFAULT '[]',
    metadata TEXT DEFAULT '{}',
    occurredAt TEXT,
    referenceFields TEXT,
    extractedFields TEXT,
    lastAnalyzedAt TEXT,
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_analysis_convos_key ON analysis_conversations(key);
  CREATE INDEX IF NOT EXISTS idx_analysis_convos_createdAt ON analysis_conversations(createdAt);

  CREATE TABLE IF NOT EXISTS analysis_runs (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    definitionKey TEXT NOT NULL,
    target TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    mode TEXT NOT NULL DEFAULT 'sync',
    progress TEXT DEFAULT '{}',
    aggregate TEXT,
    items TEXT DEFAULT '[]',
    error TEXT,
    startedAt TEXT,
    finishedAt TEXT,
    createdBy TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_analysis_runs_definitionKey ON analysis_runs(definitionKey);
  CREATE INDEX IF NOT EXISTS idx_analysis_runs_createdAt ON analysis_runs(createdAt);

  -- Latest analysis of one source (conversation / agent session) per definition, with its human review
  CREATE TABLE IF NOT EXISTS analysis_results (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT NOT NULL DEFAULT '',
    definitionKey TEXT NOT NULL,
    sourceKind TEXT NOT NULL,
    sourceId TEXT NOT NULL,
    title TEXT,
    agentKey TEXT,
    ownerId TEXT,
    kbRestricted TEXT,
    sourceVersion TEXT,
    runId TEXT NOT NULL,
    decisions TEXT NOT NULL DEFAULT '{}',
    extractedFields TEXT NOT NULL DEFAULT '{}',
    judge TEXT,
    accuracy TEXT,
    rationale TEXT,
    needsReview INTEGER NOT NULL DEFAULT 0,
    reviewReason TEXT,
    minConfidence REAL NOT NULL DEFAULT 1,
    review TEXT,
    analyzedAt TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_analysis_results_source ON analysis_results(projectId, definitionKey, sourceKind, sourceId);
  CREATE INDEX IF NOT EXISTS idx_analysis_results_review ON analysis_results(projectId, definitionKey, needsReview, minConfidence);
  CREATE INDEX IF NOT EXISTS idx_analysis_results_analyzedAt ON analysis_results(projectId, definitionKey, analyzedAt);

  -- PII policies (standalone service)
  CREATE TABLE IF NOT EXISTS pii_policies (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    defaultAction TEXT NOT NULL DEFAULT 'detect',
    categories TEXT DEFAULT '{}',
    customPatterns TEXT DEFAULT '[]',
    languages TEXT DEFAULT '[]',
    enabled INTEGER NOT NULL DEFAULT 1,
    metadata TEXT DEFAULT '{}',
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_pii_policies_tenant_project ON pii_policies(tenantId, projectId);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_pii_policies_key ON pii_policies(tenantId, projectId, key);

  -- Alert rules
  CREATE TABLE IF NOT EXISTS alert_rules (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    module TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    metric TEXT NOT NULL,
    condition TEXT NOT NULL DEFAULT '{}',
    windowMinutes INTEGER NOT NULL DEFAULT 5,
    cooldownMinutes INTEGER NOT NULL DEFAULT 15,
    scope TEXT DEFAULT '{}',
    entity TEXT,
    severity TEXT,
    notifyOnResolve INTEGER,
    renotifyMinutes INTEGER,
    channels TEXT NOT NULL DEFAULT '[]',
    lastTriggeredAt TEXT,
    mutedUntil TEXT,
    mutedBy TEXT,
    muteReason TEXT,
    runbookUrl TEXT,
    lastEvaluation TEXT,
    template TEXT,
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS alert_events (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT NOT NULL,
    ruleId TEXT NOT NULL,
    ruleName TEXT NOT NULL,
    metric TEXT NOT NULL,
    threshold REAL NOT NULL,
    actualValue REAL NOT NULL,
    status TEXT NOT NULL DEFAULT 'fired',
    channels TEXT NOT NULL DEFAULT '[]',
    firedAt TEXT NOT NULL,
    resolvedAt TEXT,
    entityType TEXT,
    entityKey TEXT,
    baselineValue REAL,
    sampleCount INTEGER,
    acknowledgedBy TEXT,
    acknowledgedAt TEXT,
    kind TEXT,
    metadata TEXT DEFAULT '{}'
  );

  CREATE TABLE IF NOT EXISTS alert_deliveries (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT NOT NULL,
    ruleId TEXT NOT NULL,
    incidentId TEXT,
    eventId TEXT,
    channelId TEXT NOT NULL,
    channelKind TEXT NOT NULL,
    channelName TEXT,
    trigger TEXT NOT NULL,
    status TEXT NOT NULL,
    reason TEXT,
    error TEXT,
    attemptAt TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS prescription_reports (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT NOT NULL,
    subjectKind TEXT NOT NULL,
    subjectName TEXT,
    windowDays INTEGER NOT NULL,
    fromAt TEXT,
    toAt TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    error TEXT,
    totals TEXT,
    findings TEXT NOT NULL DEFAULT '[]',
    narrative TEXT,
    createdBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    finishedAt TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_prescription_reports_project
    ON prescription_reports (projectId, createdAt);
  CREATE INDEX IF NOT EXISTS idx_prescription_reports_subject
    ON prescription_reports (projectId, subjectKind, subjectName);

  CREATE TABLE IF NOT EXISTS incidents (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT NOT NULL,
    alertEventId TEXT NOT NULL,
    ruleId TEXT NOT NULL,
    ruleName TEXT NOT NULL,
    metric TEXT NOT NULL,
    threshold REAL NOT NULL,
    actualValue REAL NOT NULL,
    severity TEXT NOT NULL DEFAULT 'warning',
    status TEXT NOT NULL DEFAULT 'open',
    assignedTo TEXT,
    notes TEXT NOT NULL DEFAULT '[]',
    firedAt TEXT NOT NULL,
    acknowledgedAt TEXT,
    resolvedAt TEXT,
    closedAt TEXT,
    resolvedBy TEXT,
    module TEXT,
    entityType TEXT,
    entityKey TEXT,
    baselineValue REAL,
    lastValue REAL,
    peakValue REAL,
    autoResolved INTEGER,
    acknowledgedBy TEXT,
    context TEXT,
    snoozedUntil TEXT,
    snoozedBy TEXT,
    reopenedAt TEXT,
    reopenCount INTEGER,
    metadata TEXT DEFAULT '{}',
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );

  -- RAG modules
  CREATE TABLE IF NOT EXISTS rag_modules (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    embeddingModelKey TEXT NOT NULL,
    vectorProviderKey TEXT NOT NULL,
    vectorIndexKey TEXT NOT NULL,
    fileBucketKey TEXT,
    fileProviderKey TEXT,
    chunkConfig TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'active',
    rerankerKey TEXT,
    rerankerOversample INTEGER,
    defaultTopK INTEGER,
    defaultMinScore REAL,
    responseDetail TEXT,
    defaultFilter TEXT,
    filterableFields TEXT,
    hybrid TEXT,
    isolateByModule INTEGER,
    access TEXT,
    aclRevision INTEGER,
    extraction TEXT,
    reindexRequired INTEGER,
    activeReindexRunKey TEXT,
    lastReindexAt TEXT,
    totalDocuments INTEGER DEFAULT 0,
    totalChunks INTEGER DEFAULT 0,
    metadata TEXT DEFAULT '{}',
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS rag_documents (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    ragModuleKey TEXT NOT NULL,
    fileKey TEXT,
    fileBucketKey TEXT,
    fileProviderKey TEXT,
    chunkConfig TEXT,
    extraction TEXT,
    sourceText TEXT,
    sourceTextKey TEXT,
    sourceHash TEXT,
    fileName TEXT NOT NULL,
    contentType TEXT,
    size INTEGER,
    status TEXT NOT NULL DEFAULT 'pending',
    chunkCount INTEGER DEFAULT 0,
    errorMessage TEXT,
    lastIndexedAt TEXT,
    folderId TEXT,
    aclMode TEXT,
    aclManaged TEXT,
    metadata TEXT DEFAULT '{}',
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS rag_chunks (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    ragModuleKey TEXT NOT NULL,
    documentId TEXT NOT NULL,
    chunkIndex INTEGER NOT NULL,
    vectorId TEXT NOT NULL,
    content TEXT NOT NULL,
    charStart INTEGER,
    charEnd INTEGER,
    headingPath TEXT,
    tokenCount INTEGER,
    metadata TEXT DEFAULT '{}',
    createdAt TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS rag_query_logs (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    ragModuleKey TEXT NOT NULL,
    query TEXT NOT NULL,
    topK INTEGER NOT NULL,
    matchCount INTEGER NOT NULL DEFAULT 0,
    preFilterMatchCount INTEGER,
    topScore REAL,
    avgScore REAL,
    minScoreApplied REAL,
    hybrid INTEGER,
    latencyMs INTEGER,
    metadata TEXT DEFAULT '{}',
    userId TEXT,
    apiTokenId TEXT,
    actorType TEXT,
    createdAt TEXT NOT NULL
  );

  -- One "rebuild every document in this module" run. Resumed from the record
  -- on boot, because the queue is only durable when Redis is configured.
  CREATE TABLE IF NOT EXISTS rag_reindex_runs (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    key TEXT NOT NULL,
    ragModuleKey TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    reason TEXT,
    attempt INTEGER NOT NULL DEFAULT 0,
    totalDocuments INTEGER NOT NULL DEFAULT 0,
    processedDocuments INTEGER NOT NULL DEFAULT 0,
    failedDocuments INTEGER NOT NULL DEFAULT 0,
    batchSize INTEGER NOT NULL DEFAULT 10,
    errorMessage TEXT,
    startedAt TEXT,
    completedAt TEXT,
    progress TEXT,
    claimedBy TEXT,
    claimedAt TEXT,
    heartbeatAt TEXT,
    metadata TEXT DEFAULT '{}',
    createdBy TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_rag_reindex_runs_key ON rag_reindex_runs(key);
  CREATE INDEX IF NOT EXISTS idx_rag_reindex_runs_module ON rag_reindex_runs(ragModuleKey, createdAt);
  CREATE INDEX IF NOT EXISTS idx_rag_reindex_runs_status ON rag_reindex_runs(status);

  -- Knowledge Engine access control. Folders form a tree per module;
  -- ancestorIds (JSON array, top level first) makes "everything below X" one
  -- scan. sourceId / sourceExternalId copy source.sourceId / source.externalId
  -- so the connector lookup is an indexed equality, not a JSON probe.
  CREATE TABLE IF NOT EXISTS rag_folders (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    ragModuleKey TEXT NOT NULL,
    parentId TEXT,
    name TEXT NOT NULL,
    ancestorIds TEXT,
    aclMode TEXT,
    aclManaged TEXT,
    source TEXT,
    sourceId TEXT,
    sourceExternalId TEXT,
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_rag_folders_module_parent ON rag_folders(ragModuleKey, parentId);
  CREATE INDEX IF NOT EXISTS idx_rag_folders_module_source ON rag_folders(ragModuleKey, sourceId, sourceExternalId);

  -- One grant of read access on a node (module root, folder or document).
  -- nodeId is the module key for the root.
  CREATE TABLE IF NOT EXISTS rag_acl_entries (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    ragModuleKey TEXT NOT NULL,
    nodeType TEXT NOT NULL,
    nodeId TEXT NOT NULL,
    principal TEXT NOT NULL,
    label TEXT,
    managed TEXT,
    createdBy TEXT,
    createdAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_rag_acl_entries_module_principal ON rag_acl_entries(ragModuleKey, principal);
  CREATE INDEX IF NOT EXISTS idx_rag_acl_entries_module_node ON rag_acl_entries(ragModuleKey, nodeType, nodeId);

  -- External identity directories (an Entra tenant behind a connector, ...).
  CREATE TABLE IF NOT EXISTS rag_identity_domains (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    key TEXT NOT NULL,
    kind TEXT NOT NULL,
    label TEXT NOT NULL,
    source TEXT,
    userMatch TEXT NOT NULL DEFAULT '[]',
    matchGroupsByExternalId INTEGER,
    createdBy TEXT,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_rag_identity_domains_key ON rag_identity_domains(key);

  CREATE TABLE IF NOT EXISTS rag_identity_users (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    domain TEXT NOT NULL,
    extId TEXT NOT NULL,
    email TEXT,
    upn TEXT,
    name TEXT,
    type TEXT,
    groups TEXT,
    attrs TEXT,
    syncRunId TEXT,
    syncedAt TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_rag_identity_users_domain_extid ON rag_identity_users(domain, extId);
  CREATE INDEX IF NOT EXISTS idx_rag_identity_users_domain_email ON rag_identity_users(domain, email);
  CREATE INDEX IF NOT EXISTS idx_rag_identity_users_domain_upn ON rag_identity_users(domain, upn);

  -- Hand-made links between an external user/group and a console user/group.
  CREATE TABLE IF NOT EXISTS rag_identity_links (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    domain TEXT NOT NULL,
    externalKind TEXT NOT NULL,
    externalId TEXT NOT NULL,
    consoleKind TEXT NOT NULL,
    consoleId TEXT NOT NULL,
    createdBy TEXT,
    createdAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_rag_identity_links_console ON rag_identity_links(consoleKind, consoleId);
  CREATE INDEX IF NOT EXISTS idx_rag_identity_links_external ON rag_identity_links(domain, externalKind, externalId);

  -- Rerankers (first-class service backed by configurable strategy + model)
  CREATE TABLE IF NOT EXISTS rerankers (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    strategy TEXT NOT NULL,
    config TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'active',
    totalRuns INTEGER NOT NULL DEFAULT 0,
    avgLatencyMs REAL,
    lastUsedAt TEXT,
    metadata TEXT DEFAULT '{}',
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_rerankers_tenant_key ON rerankers(tenantId, key);

  CREATE TABLE IF NOT EXISTS reranker_run_logs (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    rerankerKey TEXT NOT NULL,
    strategy TEXT NOT NULL,
    modelKey TEXT,
    query TEXT NOT NULL,
    inputCount INTEGER NOT NULL DEFAULT 0,
    outputCount INTEGER NOT NULL DEFAULT 0,
    latencyMs INTEGER,
    status TEXT NOT NULL DEFAULT 'success',
    errorMessage TEXT,
    source TEXT,
    ragModuleKey TEXT,
    metadata TEXT DEFAULT '{}',
    userId TEXT,
    apiTokenId TEXT,
    actorType TEXT,
    createdAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_reranker_run_logs_key_createdAt ON reranker_run_logs(rerankerKey, createdAt DESC);

  -- Web search instances (behavior on top of a websearch provider record)
  CREATE TABLE IF NOT EXISTS websearch_instances (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    providerKey TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    settings TEXT NOT NULL DEFAULT '{}',
    metadata TEXT DEFAULT '{}',
    platform INTEGER NOT NULL DEFAULT 0,
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_websearch_instances_tenant_key ON websearch_instances(tenantId, key);
  CREATE INDEX IF NOT EXISTS idx_websearch_instances_tenant_project ON websearch_instances(tenantId, projectId);

  -- Web search run logs (per Web Search instance = websearch provider record)
  CREATE TABLE IF NOT EXISTS websearch_run_logs (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    searchKey TEXT NOT NULL,
    driver TEXT NOT NULL,
    query TEXT NOT NULL,
    resultCount INTEGER NOT NULL DEFAULT 0,
    latencyMs INTEGER,
    status TEXT NOT NULL DEFAULT 'success',
    errorMessage TEXT,
    source TEXT,
    answer TEXT,
    results TEXT,
    metadata TEXT DEFAULT '{}',
    userId TEXT,
    apiTokenId TEXT,
    actorType TEXT,
    createdAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_websearch_run_logs_key_createdAt ON websearch_run_logs(searchKey, createdAt DESC);

  -- Memory stores
  CREATE TABLE IF NOT EXISTS memory_stores (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT NOT NULL,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    vectorProviderKey TEXT NOT NULL,
    vectorIndexKey TEXT NOT NULL,
    embeddingModelKey TEXT NOT NULL,
    config TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'active',
    memoryCount INTEGER NOT NULL DEFAULT 0,
    lastActivityAt TEXT,
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS memory_items (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT NOT NULL,
    storeKey TEXT NOT NULL,
    content TEXT NOT NULL,
    contentHash TEXT NOT NULL,
    summary TEXT,
    scope TEXT NOT NULL DEFAULT 'global',
    scopeId TEXT,
    metadata TEXT DEFAULT '{}',
    tags TEXT DEFAULT '[]',
    source TEXT,
    importance REAL NOT NULL DEFAULT 0.5,
    accessCount INTEGER NOT NULL DEFAULT 0,
    lastAccessedAt TEXT,
    embeddingVersion TEXT NOT NULL DEFAULT '',
    vectorId TEXT NOT NULL DEFAULT '',
    expiresAt TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_memory_items_storeKey ON memory_items(storeKey);
  CREATE INDEX IF NOT EXISTS idx_memory_items_hash ON memory_items(storeKey, contentHash);

  -- Agents
  CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    key TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    description TEXT,
    config TEXT DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'active',
    metadata TEXT DEFAULT '{}',
    publishedVersion INTEGER,
    latestVersion INTEGER,
    owner TEXT,
    ownerFlowId TEXT,
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_key ON agents(key);
  CREATE INDEX IF NOT EXISTS idx_agents_project ON agents(projectId);

  -- Agent versions
  CREATE TABLE IF NOT EXISTS agent_versions (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    agentId TEXT NOT NULL,
    agentKey TEXT NOT NULL,
    version INTEGER NOT NULL,
    snapshot TEXT DEFAULT '{}',
    changelog TEXT,
    publishedBy TEXT NOT NULL,
    createdAt TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_versions_agent_ver ON agent_versions(agentId, version);
  CREATE INDEX IF NOT EXISTS idx_agent_versions_agent ON agent_versions(agentId);

  -- Agent conversations
  CREATE TABLE IF NOT EXISTS agent_conversations (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    agentKey TEXT NOT NULL,
    title TEXT,
    messages TEXT DEFAULT '[]',
    metadata TEXT DEFAULT '{}',
    createdBy TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    runtimeStatus TEXT,
    stopReason TEXT,
    pendingActionIds TEXT,
    lastEventSeq INTEGER,
    budget TEXT,
    spentUsd REAL,
    runtimeTurnId TEXT,
    transcriptHash TEXT,
    kbRestricted TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_aconv_agent ON agent_conversations(agentKey);
  CREATE INDEX IF NOT EXISTS idx_aconv_project ON agent_conversations(projectId);
  -- Analysis walks a project's sessions newest-updated first, per agent.
  CREATE INDEX IF NOT EXISTS idx_aconv_project_agent_updated ON agent_conversations(projectId, agentKey, updatedAt);
  -- A caller who may not see other people's sessions lists only their own: one agent's, by creator, newest first.
  CREATE INDEX IF NOT EXISTS idx_aconv_agent_creator ON agent_conversations(agentKey, createdBy, updatedAt);

  -- Agent runtime state per conversation (see IAgentConversationState)
  -- Durable-run checkpoints (see IAgentRunCheckpoint): one row per running run,
  -- deleted when the run ends or the reconciler gives it up (SQLite has no TTL).
  CREATE TABLE IF NOT EXISTS agent_run_checkpoints (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    conversationId TEXT NOT NULL,
    generation INTEGER NOT NULL,
    schema INTEGER NOT NULL,
    head TEXT NOT NULL,
    messageChunks TEXT NOT NULL,
    toolHistoryChunks TEXT NOT NULL,
    messageCount INTEGER NOT NULL DEFAULT 0,
    toolHistoryCount INTEGER NOT NULL DEFAULT 0,
    sizeBytes INTEGER NOT NULL DEFAULT 0,
    sealed TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    expiresAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_agent_run_checkpoints_expiresAt ON agent_run_checkpoints(expiresAt);

  CREATE TABLE IF NOT EXISTS agent_conversation_states (
    id TEXT PRIMARY KEY,
    conversationId TEXT NOT NULL UNIQUE,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    agentKey TEXT NOT NULL,
    snapshot TEXT NOT NULL,
    pausedSnapshot TEXT,
    messageCount INTEGER NOT NULL DEFAULT 0,
    sizeBytes INTEGER NOT NULL DEFAULT 0,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );

  -- Append-only session event log (see IAgentSessionEvent). Retention is swept
  -- by the agent-run reconciler (no TTL in SQLite).
  CREATE TABLE IF NOT EXISTS agent_session_events (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    agentKey TEXT NOT NULL,
    conversationId TEXT NOT NULL,
    seq INTEGER NOT NULL,
    type TEXT NOT NULL,
    data TEXT NOT NULL DEFAULT '{}',
    runId TEXT,
    createdAt TEXT NOT NULL,
    expiresAt TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_ase_conversation_seq ON agent_session_events(conversationId, seq);
  CREATE INDEX IF NOT EXISTS idx_ase_expiresAt ON agent_session_events(expiresAt);

  -- Tool approvals / questions a turn paused on (see IAgentPendingAction).
  CREATE TABLE IF NOT EXISTS agent_pending_actions (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    agentKey TEXT NOT NULL,
    conversationId TEXT NOT NULL,
    runId TEXT,
    kind TEXT NOT NULL,
    sdkId TEXT NOT NULL,
    toolCallId TEXT,
    toolName TEXT,
    args TEXT,
    questions TEXT,
    allowFreeText INTEGER,
    status TEXT NOT NULL DEFAULT 'pending',
    requestedAt TEXT NOT NULL,
    expiresAt TEXT,
    resolvedAt TEXT,
    resolvedBy TEXT,
    resolution TEXT,
    agentVersion INTEGER,
    usePublished INTEGER,
    createdBy TEXT,
    clientTool TEXT,
    subagent TEXT,
    delegationToolCallId TEXT,
    reason TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_apa_conversation_status ON agent_pending_actions(conversationId, status);
  CREATE INDEX IF NOT EXISTS idx_apa_status_expiresAt ON agent_pending_actions(status, expiresAt);
  CREATE INDEX IF NOT EXISTS idx_apa_tenant_project_status ON agent_pending_actions(tenantId, projectId, status);

  -- A person's rating of an assistant message (see IAgentMessageFeedback).
  CREATE TABLE IF NOT EXISTS agent_message_feedback (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    agentKey TEXT NOT NULL,
    agentVersion INTEGER,
    conversationId TEXT NOT NULL,
    messageId TEXT NOT NULL,
    messageIndex INTEGER NOT NULL DEFAULT 0,
    userId TEXT NOT NULL,
    channel TEXT NOT NULL DEFAULT 'dashboard',
    portalId TEXT,
    rating TEXT NOT NULL,
    reasons TEXT NOT NULL DEFAULT '[]',
    comment TEXT,
    removedAt TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_amf_message_user ON agent_message_feedback(conversationId, messageId, userId);
  CREATE INDEX IF NOT EXISTS idx_amf_agent_created ON agent_message_feedback(projectId, agentKey, createdAt);
  CREATE INDEX IF NOT EXISTS idx_amf_portal_created ON agent_message_feedback(portalId, createdAt);

  -- Outgoing webhook subscriptions and the deliveries owed to them (IWebhookEndpoint / IWebhookDelivery).
  CREATE TABLE IF NOT EXISTS webhook_endpoints (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    url TEXT NOT NULL,
    description TEXT,
    events TEXT NOT NULL DEFAULT '[]',
    secretSealed TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    disabledReason TEXT,
    failingSince TEXT,
    createdBy TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_whk_tenant_project ON webhook_endpoints(tenantId, projectId);

  CREATE TABLE IF NOT EXISTS webhook_deliveries (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    endpointId TEXT NOT NULL,
    eventId TEXT NOT NULL,
    eventType TEXT NOT NULL,
    payload TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    nextAttemptAt TEXT,
    lastStatusCode INTEGER,
    lastError TEXT,
    lastDurationMs INTEGER,
    createdAt TEXT NOT NULL,
    deliveredAt TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_whd_status_nextAttemptAt ON webhook_deliveries(status, nextAttemptAt);
  CREATE INDEX IF NOT EXISTS idx_whd_endpoint_createdAt ON webhook_deliveries(endpointId, createdAt);
  CREATE INDEX IF NOT EXISTS idx_whd_tenant_eventId ON webhook_deliveries(tenantId, eventId);

  -- Agent skills (a project-scoped library, like prompts/tools — see IAgentSkill)
  CREATE TABLE IF NOT EXISTS agent_skills (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    key TEXT NOT NULL,
    title TEXT NOT NULL,
    header TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL DEFAULT '',
    minModelTier TEXT,
    access TEXT,
    owner TEXT,
    ownerAgentId TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_askill_project ON agent_skills(projectId);
  CREATE INDEX IF NOT EXISTS idx_askill_key ON agent_skills(key);

  -- Config groups
  CREATE TABLE IF NOT EXISTS config_groups (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    tags TEXT DEFAULT '[]',
    metadata TEXT DEFAULT '{}',
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_config_groups_key ON config_groups(key);

  -- Config items (secret/configuration values within groups)
  CREATE TABLE IF NOT EXISTS config_items (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    groupId TEXT NOT NULL,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    value TEXT NOT NULL,
    valueType TEXT NOT NULL DEFAULT 'string',
    isSecret INTEGER NOT NULL DEFAULT 0,
    tags TEXT DEFAULT '[]',
    version INTEGER NOT NULL DEFAULT 1,
    metadata TEXT DEFAULT '{}',
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_config_items_key ON config_items(key);
  CREATE INDEX IF NOT EXISTS idx_config_items_groupId ON config_items(groupId);

  -- Config audit logs
  CREATE TABLE IF NOT EXISTS config_audit_logs (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    configKey TEXT NOT NULL,
    action TEXT NOT NULL,
    previousValue TEXT,
    newValue TEXT,
    version INTEGER,
    performedBy TEXT NOT NULL,
    ipAddress TEXT,
    userAgent TEXT,
    metadata TEXT DEFAULT '{}',
    createdAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_config_audit_configKey ON config_audit_logs(configKey);

  -- Vector counters (approximate counts per project)
  CREATE TABLE IF NOT EXISTS vector_counters (
    projectId TEXT PRIMARY KEY,
    count INTEGER NOT NULL DEFAULT 0
  );

  -- Rate limits
  CREATE TABLE IF NOT EXISTS rate_limits (
    key TEXT PRIMARY KEY,
    count INTEGER NOT NULL DEFAULT 0,
    resetAt TEXT NOT NULL
  );

  -- Tools (unified tool system)
  CREATE TABLE IF NOT EXISTS tools (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    actions TEXT DEFAULT '[]',
    openApiSpec TEXT,
    upstreamBaseUrl TEXT,
    upstreamAuth TEXT DEFAULT '{}',
    mcpEndpoint TEXT,
    mcpTransport TEXT,
    metadata TEXT DEFAULT '{}',
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_tools_key ON tools(key);
  CREATE INDEX IF NOT EXISTS idx_tools_type ON tools(type);

  -- Tool Request Logs
  CREATE TABLE IF NOT EXISTS tool_request_logs (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    toolKey TEXT NOT NULL,
    actionKey TEXT NOT NULL,
    actionName TEXT NOT NULL,
    status TEXT NOT NULL,
    requestPayload TEXT DEFAULT '{}',
    responsePayload TEXT DEFAULT '{}',
    errorMessage TEXT,
    latencyMs INTEGER,
    callerType TEXT,
    callerTokenId TEXT,
    userId TEXT,
    apiTokenId TEXT,
    actorType TEXT,
    createdAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_tool_request_logs_toolKey ON tool_request_logs(toolKey);
  CREATE INDEX IF NOT EXISTS idx_tool_request_logs_createdAt ON tool_request_logs(createdAt);

  -- MCP Servers
  CREATE TABLE IF NOT EXISTS mcp_servers (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    sourceType TEXT NOT NULL DEFAULT 'openapi',
    openApiSpec TEXT,
    remoteConfig TEXT,
    stdioConfig TEXT,
    tools TEXT DEFAULT '[]',
    toolsDiscoveredAt TEXT,
    upstreamBaseUrl TEXT,
    upstreamAuth TEXT DEFAULT '{}',
    exposure TEXT,
    guardrail TEXT,
    access TEXT,
    owner TEXT,
    ownerAgentId TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    endpointSlug TEXT NOT NULL,
    totalRequests INTEGER DEFAULT 0,
    lastError TEXT,
    metadata TEXT DEFAULT '{}',
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_mcp_servers_key ON mcp_servers(key);
  CREATE INDEX IF NOT EXISTS idx_mcp_servers_slug ON mcp_servers(endpointSlug);

  -- MCP Request Logs
  CREATE TABLE IF NOT EXISTS mcp_request_logs (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    serverId TEXT,
    serverKey TEXT NOT NULL,
    toolName TEXT NOT NULL,
    status TEXT NOT NULL,
    requestPayload TEXT DEFAULT '{}',
    responsePayload TEXT DEFAULT '{}',
    errorMessage TEXT,
    latencyMs INTEGER,
    callerTokenId TEXT,
    callerType TEXT,
    callerUserId TEXT,
    transport TEXT,
    sourceType TEXT,
    sessionId TEXT,
    viaServerKey TEXT,
    userId TEXT,
    apiTokenId TEXT,
    actorType TEXT,
    createdAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_mcp_request_logs_serverKey ON mcp_request_logs(serverKey);
  CREATE INDEX IF NOT EXISTS idx_mcp_request_logs_createdAt ON mcp_request_logs(createdAt);
  -- idx_mcp_request_logs_serverId is created in applyTenantIndexes (base.ts),
  -- after applyTenantMigrations ensures the serverId column on legacy DBs —
  -- referencing it here would abort this whole script on pre-existing tenants.

  -- MCP Audit Logs
  CREATE TABLE IF NOT EXISTS mcp_audit_logs (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    serverId TEXT,
    serverKey TEXT NOT NULL,
    action TEXT NOT NULL,
    changes TEXT,
    performedBy TEXT NOT NULL,
    ipAddress TEXT,
    userAgent TEXT,
    metadata TEXT DEFAULT '{}',
    createdAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_mcp_audit_logs_serverKey ON mcp_audit_logs(serverKey);
  CREATE INDEX IF NOT EXISTS idx_mcp_audit_logs_createdAt ON mcp_audit_logs(createdAt);

  -- MCP Hubs (enterprise module: curated server catalogs)
  CREATE TABLE IF NOT EXISTS mcp_hubs (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    serverKeys TEXT DEFAULT '[]',
    exposure TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    endpointSlug TEXT NOT NULL,
    metadata TEXT DEFAULT '{}',
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_mcp_hubs_key ON mcp_hubs(key);
  CREATE INDEX IF NOT EXISTS idx_mcp_hubs_slug ON mcp_hubs(endpointSlug);

  -- Vector migrations
  CREATE TABLE IF NOT EXISTS vector_migrations (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    sourceProviderKey TEXT NOT NULL,
    sourceIndexKey TEXT NOT NULL,
    sourceIndexName TEXT NOT NULL,
    destinationProviderKey TEXT NOT NULL,
    destinationIndexKey TEXT NOT NULL,
    destinationIndexName TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    attempt INTEGER NOT NULL DEFAULT 0,
    totalVectors INTEGER NOT NULL DEFAULT 0,
    migratedVectors INTEGER NOT NULL DEFAULT 0,
    failedVectors INTEGER NOT NULL DEFAULT 0,
    batchSize INTEGER NOT NULL DEFAULT 100,
    errorMessage TEXT,
    startedAt TEXT,
    completedAt TEXT,
    metadata TEXT DEFAULT '{}',
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_vector_migrations_key ON vector_migrations(key);
  CREATE INDEX IF NOT EXISTS idx_vector_migrations_tenantId ON vector_migrations(tenantId);
  CREATE INDEX IF NOT EXISTS idx_vector_migrations_status ON vector_migrations(status);

  -- Vector migration logs
  CREATE TABLE IF NOT EXISTS vector_migration_logs (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    migrationKey TEXT NOT NULL,
    attempt INTEGER NOT NULL DEFAULT 1,
    batchIndex INTEGER NOT NULL,
    vectorIds TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL,
    migratedCount INTEGER NOT NULL DEFAULT 0,
    failedCount INTEGER NOT NULL DEFAULT 0,
    errorMessage TEXT,
    durationMs INTEGER,
    createdAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_vml_migrationKey ON vector_migration_logs(migrationKey);
  -- NOTE: the (migrationKey, attempt) index is NOT created here. The attempt
  -- column reaches legacy DBs through an ensureTableColumn migration that runs
  -- AFTER this script, so referencing it here aborts the ENTIRE schema exec on
  -- any tenant created before the column existed. See applyTenantIndexes.
  CREATE INDEX IF NOT EXISTS idx_vml_status ON vector_migration_logs(status);

  -- Browsers (parent profiles)
  CREATE TABLE IF NOT EXISTS browsers (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    artifactBucketKey TEXT,
    defaultSessionConfig TEXT DEFAULT '{}',
    defaultModelKey TEXT,
    defaultRunOptions TEXT DEFAULT '{}',
    storageStateEnc TEXT,
    storageStateMeta TEXT,
    metadata TEXT DEFAULT '{}',
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_browsers_tenantId ON browsers(tenantId);
  CREATE INDEX IF NOT EXISTS idx_browsers_projectId ON browsers(projectId);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_browsers_tenant_key ON browsers(tenantId, key);

  -- Browser sessions
  CREATE TABLE IF NOT EXISTS browser_sessions (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    browserId TEXT NOT NULL,
    sessionKey TEXT NOT NULL,
    name TEXT,
    agentId TEXT,
    agentKey TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    config TEXT NOT NULL DEFAULT '{}',
    currentUrl TEXT,
    pageTitle TEXT,
    lastActivityAt TEXT,
    lastScreenshot TEXT,
    artifactBucketKey TEXT,
    startedAt TEXT,
    endedAt TEXT,
    errorMessage TEXT,
    eventCount INTEGER NOT NULL DEFAULT 0,
    metadata TEXT DEFAULT '{}',
    userId TEXT,
    apiTokenId TEXT,
    actorType TEXT,
    ownerNode TEXT,
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_browser_sessions_tenantId ON browser_sessions(tenantId);
  CREATE INDEX IF NOT EXISTS idx_browser_sessions_browserId ON browser_sessions(browserId);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_browser_sessions_tenant_key ON browser_sessions(tenantId, sessionKey);

  -- Browser session events
  CREATE TABLE IF NOT EXISTS browser_session_events (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    sessionId TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    type TEXT NOT NULL,
    status TEXT,
    url TEXT,
    selector TEXT,
    ref TEXT,
    durationMs INTEGER,
    artifact TEXT,
    data TEXT,
    errorMessage TEXT,
    createdAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_browser_session_events_sessionId ON browser_session_events(sessionId);
  CREATE INDEX IF NOT EXISTS idx_browser_session_events_seq ON browser_session_events(sessionId, sequence);

  -- Browser flows (recorded, replayable step lists)
  CREATE TABLE IF NOT EXISTS browser_flows (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    status TEXT NOT NULL,
    browserId TEXT NOT NULL,
    inputs TEXT,
    outputs TEXT,
    steps TEXT NOT NULL,
    sessionConfig TEXT,
    recordedFromSessionId TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    lastRun TEXT,
    metadata TEXT,
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_browser_flows_tenantId ON browser_flows(tenantId);
  CREATE INDEX IF NOT EXISTS idx_browser_flows_browserId ON browser_flows(browserId);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_browser_flows_tenant_key ON browser_flows(tenantId, key);

  -- Browser flow runs (one execution of a flow)
  CREATE TABLE IF NOT EXISTS browser_flow_runs (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    flowId TEXT NOT NULL,
    flowKey TEXT NOT NULL,
    flowVersion INTEGER NOT NULL,
    status TEXT NOT NULL,
    trigger TEXT NOT NULL,
    sessionId TEXT,
    sessionKey TEXT,
    inputs TEXT,
    stepResults TEXT,
    outputs TEXT,
    captures TEXT,
    startedAt TEXT,
    endedAt TEXT,
    durationMs INTEGER,
    errorMessage TEXT,
    failedStepIndex INTEGER,
    createdBy TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_browser_flow_runs_flowId ON browser_flow_runs(flowId, createdAt DESC);
  CREATE INDEX IF NOT EXISTS idx_browser_flow_runs_tenantId ON browser_flow_runs(tenantId, createdAt DESC);

  -- Crawlers (parent profiles)
  CREATE TABLE IF NOT EXISTS crawlers (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    seeds TEXT NOT NULL DEFAULT '[]',
    engine TEXT NOT NULL DEFAULT 'auto',
    maxDepth INTEGER NOT NULL DEFAULT 1,
    maxPages INTEGER NOT NULL DEFAULT 0,
    autoCrawl INTEGER NOT NULL DEFAULT 1,
    scope TEXT NOT NULL DEFAULT '{}',
    downloadableMimes TEXT DEFAULT '[]',
    http TEXT NOT NULL DEFAULT '{}',
    markdownOptions TEXT DEFAULT '{}',
    rag TEXT,
    webhook TEXT,
    schedule TEXT,
    metadata TEXT DEFAULT '{}',
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_crawlers_tenantId ON crawlers(tenantId);
  CREATE INDEX IF NOT EXISTS idx_crawlers_projectId ON crawlers(projectId);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_crawlers_tenant_key ON crawlers(tenantId, key);

  -- Crawl jobs
  CREATE TABLE IF NOT EXISTS crawl_jobs (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    crawlerKey TEXT,
    trigger TEXT NOT NULL,
    triggerActor TEXT NOT NULL,
    planSnapshot TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'queued',
    startedAt TEXT,
    endedAt TEXT,
    durationMs INTEGER,
    pagesDiscovered INTEGER NOT NULL DEFAULT 0,
    pagesProcessed INTEGER NOT NULL DEFAULT 0,
    filesProcessed INTEGER NOT NULL DEFAULT 0,
    errorsCount INTEGER NOT NULL DEFAULT 0,
    limitReached INTEGER NOT NULL DEFAULT 0,
    cancelRequestedAt TEXT,
    callbackUrl TEXT,
    errorMessage TEXT,
    metadata TEXT DEFAULT '{}',
    userId TEXT,
    apiTokenId TEXT,
    actorType TEXT,
    createdBy TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_crawl_jobs_tenantId ON crawl_jobs(tenantId);
  CREATE INDEX IF NOT EXISTS idx_crawl_jobs_crawlerKey ON crawl_jobs(crawlerKey);
  CREATE INDEX IF NOT EXISTS idx_crawl_jobs_status ON crawl_jobs(status);
  CREATE INDEX IF NOT EXISTS idx_crawl_jobs_createdAt ON crawl_jobs(createdAt DESC);

  -- Crawl results
  CREATE TABLE IF NOT EXISTS crawl_results (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    jobId TEXT NOT NULL,
    crawlerKey TEXT,
    url TEXT NOT NULL,
    parentUrl TEXT,
    depth INTEGER NOT NULL DEFAULT 0,
    type TEXT NOT NULL,
    httpStatus INTEGER,
    contentType TEXT,
    title TEXT,
    description TEXT,
    bodyMarkdown TEXT,
    bytes INTEGER,
    engine TEXT,
    fetchMs INTEGER,
    ragDocumentId TEXT,
    ragStatus TEXT,
    errorMessage TEXT,
    fetchedAt TEXT,
    createdAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_crawl_results_jobId ON crawl_results(jobId);
  CREATE INDEX IF NOT EXISTS idx_crawl_results_jobId_createdAt ON crawl_results(jobId, createdAt DESC);
  CREATE INDEX IF NOT EXISTS idx_crawl_results_tenant_url ON crawl_results(tenantId, url);

  -- Agent runs (background execution) — see
  -- docs/guide/agent-background-execution.md §6/§7/§12.
  CREATE TABLE IF NOT EXISTS agent_runs (
    id TEXT PRIMARY KEY,
    mode TEXT NOT NULL,
    tenantId TEXT NOT NULL,
    tenantDbName TEXT NOT NULL,
    projectId TEXT NOT NULL,
    agentKey TEXT NOT NULL,
    conversationId TEXT NOT NULL,
    userMessage TEXT NOT NULL,
    attachments TEXT,
    version INTEGER,
    usePublished INTEGER,
    runtimeContext TEXT,
    idempotencyKey TEXT,
    idempotencyRequestHash TEXT,
    status TEXT NOT NULL DEFAULT 'queued',
    errorReason TEXT,
    stopReason TEXT,
    resumeActionIds TEXT,
    result TEXT,
    errorMessage TEXT,
    cancelRequestedAt TEXT,
    workerId TEXT,
    heartbeatAt TEXT,
    callbackUrl TEXT,
    callbackSecret TEXT,
    callbackStatus TEXT,
    callbackAttempts INTEGER NOT NULL DEFAULT 0,
    userId TEXT,
    apiTokenId TEXT,
    actorType TEXT,
    maxDurationMs INTEGER,
    -- Run engine fields (class, scheduling, labels, structured output, queue generation).
    runClass TEXT,
    notBefore TEXT,
    detachedAt TEXT,
    metadata TEXT,
    channel TEXT,
    triggerId TEXT,
    runTrigger TEXT,
    responseFormat TEXT,
    variables TEXT,
    queueGeneration INTEGER,
    lastPublishedAt TEXT,
    unattended INTEGER,
    externalContent INTEGER,
    literalVariables TEXT,
    triggerData TEXT,
    background INTEGER,
    -- Which event the callback bookkeeping is for; the continuation's trigger and answerer; the accountable principal.
    callbackEventId TEXT,
    resumeTrigger TEXT,
    resumeUserId TEXT,
    resumeApiTokenId TEXT,
    accountableUserId TEXT,
    accountableTokenId TEXT,
    -- Durable runs: times continued on another node, and the last such move.
    recoveryCount INTEGER,
    lastRecoveredAt TEXT,
    lastRecoveryReason TEXT,
    recoveryDeadlineAt TEXT,
    -- Durable runs: the execution holding the run checkpoints its turn (1).
    durable INTEGER,
    createdAt TEXT NOT NULL,
    startedAt TEXT,
    completedAt TEXT,
    expiresAt TEXT,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_agent_runs_tenantId ON agent_runs(tenantId);
  CREATE INDEX IF NOT EXISTS idx_agent_runs_tenant_project ON agent_runs(tenantId, projectId);
  CREATE INDEX IF NOT EXISTS idx_agent_runs_status_heartbeat ON agent_runs(status, heartbeatAt);
  CREATE INDEX IF NOT EXISTS idx_agent_runs_expiresAt ON agent_runs(expiresAt);
  CREATE INDEX IF NOT EXISTS idx_agent_runs_callbackStatus_updatedAt ON agent_runs(callbackStatus, updatedAt);
  CREATE INDEX IF NOT EXISTS idx_agent_runs_tenant_project_idempotencyKey ON agent_runs(tenantId, projectId, idempotencyKey);
  -- A caller who may not see other people's sessions lists only the runs they queued, newest first.
  CREATE INDEX IF NOT EXISTS idx_agent_runs_project_agent_user ON agent_runs(tenantId, projectId, agentKey, userId, createdAt);
  -- Enforces "at most one queued/running run per conversation" at the DB
  -- layer (§6/§12.14) — a partial unique index, not a read-then-write
  -- application check, so the guard is race-free (SQLite partial indexes
  -- supported since 3.8.0).
  CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_runs_active_per_conversation
    ON agent_runs(conversationId) WHERE status IN ('queued', 'running');

  ${OCR_TENANT_SCHEMA_SQL}

  ${BATCH_TENANT_SCHEMA_SQL}

  ${REALTIME_TENANT_SCHEMA_SQL}

  -- Project membership (replaces user.projectIds)
  CREATE TABLE IF NOT EXISTS user_projects (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    userId TEXT NOT NULL,
    projectId TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member',
    servicePermissions TEXT DEFAULT '{}',
    invitedBy TEXT,
    source TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    UNIQUE(tenantId, userId, projectId)
  );
  CREATE INDEX IF NOT EXISTS idx_user_projects_user ON user_projects(tenantId, userId);
  CREATE INDEX IF NOT EXISTS idx_user_projects_project ON user_projects(tenantId, projectId);

  -- Groups / Teams (tenant + project scoped access grants)
  CREATE TABLE IF NOT EXISTS groups (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    tenantRole TEXT,
    servicePermissions TEXT DEFAULT '{}',
    source TEXT NOT NULL DEFAULT 'local',
    externalId TEXT,
    createdBy TEXT NOT NULL,
    updatedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_groups_tenant ON groups(tenantId);

  CREATE TABLE IF NOT EXISTS group_members (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    groupId TEXT NOT NULL,
    userId TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member',
    source TEXT NOT NULL DEFAULT 'local',
    addedBy TEXT,
    createdAt TEXT NOT NULL,
    UNIQUE(tenantId, groupId, userId)
  );
  CREATE INDEX IF NOT EXISTS idx_group_members_group ON group_members(tenantId, groupId);
  CREATE INDEX IF NOT EXISTS idx_group_members_user ON group_members(tenantId, userId);

  CREATE TABLE IF NOT EXISTS group_projects (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    groupId TEXT NOT NULL,
    projectId TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member',
    servicePermissions TEXT DEFAULT '{}',
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    UNIQUE(tenantId, groupId, projectId)
  );
  CREATE INDEX IF NOT EXISTS idx_group_projects_group ON group_projects(tenantId, groupId);
  CREATE INDEX IF NOT EXISTS idx_group_projects_project ON group_projects(tenantId, projectId);

  -- GPU fleet: hosts (one row per GPU machine connected to the console)
  CREATE TABLE IF NOT EXISTS gpu_hosts (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    name TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT 'self',
    status TEXT NOT NULL DEFAULT 'pending',
    accelerator TEXT NOT NULL DEFAULT 'cpu',
    gpuFramework TEXT NOT NULL DEFAULT 'none',
    serviceAddress TEXT,
    terminalEnabled INTEGER NOT NULL DEFAULT 0,
    agentTokenHash TEXT,
    agentTokenVersion INTEGER NOT NULL DEFAULT 1,
    registrationTokenHash TEXT,
    registrationTokenExpiresAt TEXT,
    inventory TEXT,
    labels TEXT NOT NULL DEFAULT '{}',
    lastHeartbeatAt TEXT,
    lastEventSequence INTEGER NOT NULL DEFAULT 0,
    agentVersion TEXT,
    createdBy TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_gpu_hosts_tenant ON gpu_hosts(tenantId);
  CREATE INDEX IF NOT EXISTS idx_gpu_hosts_status ON gpu_hosts(status);
  CREATE INDEX IF NOT EXISTS idx_gpu_hosts_regtoken ON gpu_hosts(registrationTokenHash);
  CREATE INDEX IF NOT EXISTS idx_gpu_hosts_agenttoken ON gpu_hosts(agentTokenHash);

  -- GPU fleet: slices (one row per schedulable GPU partition, MIG or full-card)
  CREATE TABLE IF NOT EXISTS gpu_slices (
    uuid TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    hostId TEXT NOT NULL,
    gpuUuid TEXT NOT NULL,
    migGiId INTEGER,
    migCiId INTEGER,
    kind TEXT NOT NULL,
    profile TEXT,
    memoryMiB INTEGER NOT NULL DEFAULT 0,
    -- JSON array of deployment ids bound to this slice. A slice may host
    -- more than one deployment at once (see gpu-fleet.mixin.ts).
    assignedDeploymentIds TEXT NOT NULL DEFAULT '[]',
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_gpu_slices_host ON gpu_slices(hostId);

  -- GPU fleet: LLM deployments (Docker containers serving a model on a slice)
  CREATE TABLE IF NOT EXISTS llm_deployments (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    hostId TEXT NOT NULL,
    sliceUuid TEXT,
    name TEXT NOT NULL,
    runtime TEXT NOT NULL,
    image TEXT NOT NULL,
    modelName TEXT NOT NULL,
    args TEXT NOT NULL DEFAULT '[]',
    env TEXT NOT NULL DEFAULT '{}',
    port INTEGER NOT NULL,
    healthPath TEXT NOT NULL DEFAULT '/health',
    volumes TEXT NOT NULL DEFAULT '[]',
    restart TEXT NOT NULL DEFAULT 'unless-stopped',
    desiredState TEXT NOT NULL DEFAULT 'running',
    actualState TEXT NOT NULL DEFAULT 'pending',
    containerId TEXT,
    lastHealthyAt TEXT,
    lastError TEXT,
    inferenceServerKey TEXT,
    createdBy TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_llm_deployments_tenant ON llm_deployments(tenantId);
  CREATE INDEX IF NOT EXISTS idx_llm_deployments_host ON llm_deployments(hostId);
  CREATE INDEX IF NOT EXISTS idx_llm_deployments_slice ON llm_deployments(sliceUuid);

  -- GPU fleet: pending commands queued for delivery via long-poll
  CREATE TABLE IF NOT EXISTS gpu_fleet_commands (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    hostId TEXT NOT NULL,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    lastError TEXT,
    issuedAt TEXT NOT NULL,
    deliveredAt TEXT,
    completedAt TEXT,
    resourceRef TEXT,
    createdBy TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_gpu_fleet_commands_host_status ON gpu_fleet_commands(hostId, status, issuedAt);

  -- GPU fleet: model pools (load-balanced multi-host deployments)
  CREATE TABLE IF NOT EXISTS llm_pools (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    modelName TEXT NOT NULL,
    modelLibraryId TEXT,
    algorithm TEXT NOT NULL DEFAULT 'round-robin',
    status TEXT NOT NULL DEFAULT 'active',
    deploymentIds TEXT NOT NULL DEFAULT '[]',
    weights TEXT NOT NULL DEFAULT '{}',
    providerKey TEXT,
    modelKey TEXT,
    createdBy TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    UNIQUE(tenantId, key)
  );
  CREATE INDEX IF NOT EXISTS idx_llm_pools_tenant ON llm_pools(tenantId);

  -- GPU fleet: tenant-wide settings (single-row table). Holds the fleet
  -- registration token hash plus per-tenant defaults the UI exposes.
  CREATE TABLE IF NOT EXISTS gpu_fleet_settings (
    tenantId TEXT PRIMARY KEY,
    fleetTokenHash TEXT,
    fleetTokenRotatedAt TEXT,
    fleetTokenRotatedBy TEXT,
    agentDistributionMode TEXT NOT NULL DEFAULT 'console-served',
    agentDistributionExternalUrlTemplate TEXT,
    terminalSessionTtlSeconds INTEGER NOT NULL DEFAULT 1800,
    huggingFaceTokenEnc TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );

  -- GPU fleet: append-only event stream from agents
  CREATE TABLE IF NOT EXISTS gpu_fleet_events (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    hostId TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    kind TEXT NOT NULL,
    occurredAt TEXT NOT NULL,
    payload TEXT NOT NULL DEFAULT '{}',
    createdAt TEXT NOT NULL,
    UNIQUE(hostId, sequence)
  );
  CREATE INDEX IF NOT EXISTS idx_gpu_fleet_events_host_seq ON gpu_fleet_events(hostId, sequence DESC);

  -- GPU fleet: periodic nvidia-smi readings per host GPU (history/charts).
  -- Rows are throttled at write time (not one per heartbeat) and pruned by
  -- a retention reconciler — see hostService.ts.
  CREATE TABLE IF NOT EXISTS gpu_host_metrics (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    hostId TEXT NOT NULL,
    gpuUuid TEXT NOT NULL,
    gpuIndex INTEGER NOT NULL,
    timestamp TEXT NOT NULL,
    utilizationGpuPercent REAL,
    utilizationMemoryPercent REAL,
    memoryUsedMiB REAL,
    memoryTotalMiB REAL,
    temperatureC REAL,
    powerDrawW REAL,
    powerLimitW REAL,
    createdAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_gpu_host_metrics_host_gpu_time ON gpu_host_metrics(hostId, gpuUuid, timestamp DESC);

  -- ===== Agent Runtime Sandbox (independent of gpu fleet) =====
  CREATE TABLE IF NOT EXISTS sandbox_runners (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    name TEXT NOT NULL,
    status TEXT NOT NULL,
    labels TEXT,
    inventory TEXT,
    agentTokenHash TEXT,
    agentTokenVersion INTEGER NOT NULL DEFAULT 0,
    registrationTokenHash TEXT,
    registrationTokenExpiresAt TEXT,
    lastSeenAt TEXT,
    lastEventSequence INTEGER NOT NULL DEFAULT 0,
    terminalEnabled INTEGER NOT NULL DEFAULT 0,
    createdBy TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_sandbox_runners_tenant ON sandbox_runners(tenantId);
  CREATE INDEX IF NOT EXISTS idx_sandbox_runners_agenttoken ON sandbox_runners(agentTokenHash);

  CREATE TABLE IF NOT EXISTS sandbox_templates (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    baseImage TEXT NOT NULL,
    runtime TEXT NOT NULL,
    isolation TEXT NOT NULL,
    resources TEXT,
    env TEXT,
    envSealed TEXT,
    envKeys TEXT,
    envRefs TEXT,
    groupRefs TEXT,
    entrypoint TEXT,
    toolboxPort INTEGER NOT NULL,
    previewPorts TEXT,
    volumeMounts TEXT,
    idleReapSeconds INTEGER,
    warmPoolSize INTEGER,
    studioTemplateKey TEXT,
    studioTemplateVersion INTEGER,
    enabled INTEGER NOT NULL DEFAULT 1,
    createdBy TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_sandbox_templates_tenant ON sandbox_templates(tenantId);

  CREATE TABLE IF NOT EXISTS sandbox_instances (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    templateId TEXT NOT NULL,
    runnerId TEXT,
    name TEXT NOT NULL,
    containerId TEXT,
    imageRef TEXT,
    desiredState TEXT NOT NULL,
    actualState TEXT NOT NULL,
    volumeId TEXT,
    toolboxPort INTEGER,
    previewPorts TEXT,
    isolation TEXT NOT NULL,
    class TEXT NOT NULL DEFAULT 'runtime',
    studioTemplateKey TEXT,
    studioTemplateVersion INTEGER,
    env TEXT,
    envSealed TEXT,
    envKeys TEXT,
    envRefs TEXT,
    groupRefs TEXT,
    envDelivery TEXT,
    persist INTEGER NOT NULL DEFAULT 0,
    blockNetwork INTEGER NOT NULL DEFAULT 0,
    previewEnabled INTEGER NOT NULL DEFAULT 1,
    previewPublic INTEGER NOT NULL DEFAULT 0,
    idleStopSeconds INTEGER,
    resources TEXT,
    warm INTEGER NOT NULL DEFAULT 0,
    warmKey TEXT,
    lastError TEXT,
    lastActivityAt TEXT,
    userId TEXT,
    apiTokenId TEXT,
    actorType TEXT,
    createdBy TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_sandbox_instances_tenant ON sandbox_instances(tenantId);
  CREATE INDEX IF NOT EXISTS idx_sandbox_instances_runner ON sandbox_instances(runnerId);

  CREATE TABLE IF NOT EXISTS sandbox_commands (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    runnerId TEXT NOT NULL,
    instanceId TEXT,
    kind TEXT NOT NULL,
    payload TEXT,
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    lastError TEXT,
    issuedAt TEXT NOT NULL,
    deliveredAt TEXT,
    completedAt TEXT,
    createdBy TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_sandbox_commands_runner ON sandbox_commands(runnerId, status, issuedAt);

  CREATE TABLE IF NOT EXISTS sandbox_events (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    runnerId TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL DEFAULT '{}',
    occurredAt TEXT NOT NULL,
    receivedAt TEXT NOT NULL,
    UNIQUE(runnerId, sequence)
  );
  CREATE INDEX IF NOT EXISTS idx_sandbox_events_runner_seq ON sandbox_events(runnerId, sequence DESC);

  CREATE TABLE IF NOT EXISTS sandbox_volumes (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    name TEXT NOT NULL,
    provider TEXT NOT NULL,
    container TEXT NOT NULL,
    prefix TEXT NOT NULL,
    bucketKey TEXT,
    sizeBytes INTEGER,
    createdBy TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_sandbox_volumes_tenant ON sandbox_volumes(tenantId);

  CREATE TABLE IF NOT EXISTS sandbox_snapshots (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    projectId TEXT,
    instanceId TEXT,
    templateId TEXT,
    runnerId TEXT,
    name TEXT NOT NULL,
    description TEXT,
    kind TEXT NOT NULL,
    imageRef TEXT NOT NULL,
    storageProvider TEXT,
    storageContainer TEXT,
    storageKey TEXT,
    volumeId TEXT,
    blockNetwork INTEGER NOT NULL DEFAULT 0,
    resources TEXT,
    warmPoolSize INTEGER,
    envDelivery TEXT,
    envSealed TEXT,
    envKeys TEXT,
    envRefs TEXT,
    groupRefs TEXT,
    sizeBytes INTEGER,
    status TEXT NOT NULL,
    lastError TEXT,
    createdBy TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_sandbox_snapshots_tenant ON sandbox_snapshots(tenantId);
  CREATE INDEX IF NOT EXISTS idx_sandbox_snapshots_instance ON sandbox_snapshots(instanceId);

  CREATE TABLE IF NOT EXISTS sandbox_settings (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    fleetTokenHash TEXT,
    terminalSessionTtlSeconds INTEGER NOT NULL DEFAULT 3600,
    defaultStorageProvider TEXT,
    defaultIsolation TEXT,
    idleReapSeconds INTEGER NOT NULL DEFAULT 1800,
    projectResourceDefaults TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_sandbox_settings_tenant ON sandbox_settings(tenantId);
`;

/**
 * Tenant migration 10: the daily rollup of tracing sessions (services/tracing/tracingDailyRollup.ts), and the
 * `createdAt` index of the sessions its compactor scans a day of (the same index, by name, as the retention time
 * indexes create: whichever runs second does nothing).
 */
export const SQLITE_AGENT_TRACING_DAILY_SQL = `
  CREATE TABLE IF NOT EXISTS agent_tracing_daily (
    id TEXT PRIMARY KEY,
    tenantId TEXT NOT NULL,
    kind TEXT NOT NULL,
    day TEXT NOT NULL,
    dayDate TEXT NOT NULL,
    projectId TEXT NOT NULL DEFAULT '',
    startDay TEXT NOT NULL DEFAULT '',
    agentName TEXT NOT NULL DEFAULT '',
    agentVersion TEXT NOT NULL DEFAULT '',
    agentModel TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT '',
    key TEXT NOT NULL DEFAULT '',
    flowOwned INTEGER NOT NULL DEFAULT 0,
    sessions REAL NOT NULL DEFAULT 0,
    events REAL NOT NULL DEFAULT 0,
    inputTokens REAL NOT NULL DEFAULT 0,
    outputTokens REAL NOT NULL DEFAULT 0,
    cachedInputTokens REAL NOT NULL DEFAULT 0,
    reasoningTokens REAL NOT NULL DEFAULT 0,
    durationMsSum REAL NOT NULL DEFAULT 0,
    durationCount REAL NOT NULL DEFAULT 0,
    errorEvents REAL NOT NULL DEFAULT 0,
    toolErrors REAL NOT NULL DEFAULT 0,
    aiErrors REAL NOT NULL DEFAULT 0,
    truncatedEvents REAL NOT NULL DEFAULT 0,
    lat0 REAL NOT NULL DEFAULT 0,
    lat1 REAL NOT NULL DEFAULT 0,
    lat2 REAL NOT NULL DEFAULT 0,
    lat3 REAL NOT NULL DEFAULT 0,
    lat4 REAL NOT NULL DEFAULT 0,
    lat5 REAL NOT NULL DEFAULT 0,
    lat6 REAL NOT NULL DEFAULT 0,
    lat7 REAL NOT NULL DEFAULT 0,
    lat8 REAL NOT NULL DEFAULT 0,
    lat9 REAL NOT NULL DEFAULT 0,
    lat10 REAL NOT NULL DEFAULT 0,
    lat11 REAL NOT NULL DEFAULT 0,
    lat12 REAL NOT NULL DEFAULT 0,
    lat13 REAL NOT NULL DEFAULT 0,
    lat14 REAL NOT NULL DEFAULT 0,
    lastActivityMs REAL NOT NULL DEFAULT 0,
    compactedAtMs REAL NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_agent_tracing_daily_day ON agent_tracing_daily(day);
  CREATE INDEX IF NOT EXISTS idx_agent_tracing_daily_kind_startDay ON agent_tracing_daily(kind, startDay);
  CREATE INDEX IF NOT EXISTS idx_agent_tracing_daily_dayDate ON agent_tracing_daily(dayDate);
  CREATE INDEX IF NOT EXISTS idx_agent_tracing_sessions_retention ON agent_tracing_sessions("createdAt");
`;
