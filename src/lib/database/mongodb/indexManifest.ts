/**
 * MongoDB index manifest — the single source of truth for the indexes every
 * console deployment needs, applied idempotently and NON-BLOCKINGLY.
 *
 * Why this exists: on Azure Cosmos DB for MongoDB (vCore) any unindexed filter
 * or sort is a full collection scan. Historically indexes were created only
 * lazily on specific write paths (tracing/providers/models) or when a report
 * opened, so most collections — including the largest, `audit_logs`,
 * `sandbox_instances`, `model_usage_logs`, `*_request_logs` — had ONLY the
 * default `_id_` index, and every new tenant DB started with zero indexes.
 *
 * Applied from `base.ts`:
 *   - `ensureMainDbIndexes`   once per process in `connect()`
 *   - `ensureTenantDbIndexes` on tenant bind (`switchToTenant` /
 *     `runWithTenant`), fire-and-forget: a full pass on first bind, then at
 *     most every TENANT_INDEX_RECHECK_MS a pass over the manifest collections
 *     created since (a collection's first write creates it). At most
 *     TENANT_INDEX_PASS_CONCURRENCY tenant passes run at once per process.
 * Both memoize per process, so this is NOT re-run on every request. Tenant
 * indexes are existence-guarded (only created for collections that already
 * exist) so community deployments never get empty enterprise collections and
 * no work happens for features a tenant never uses.
 *
 * This file is the only place an index is defined: a mixin whose collection its
 * first write creates calls `ensureTenantCollectionIndexes(db, name)` before that
 * write (the boot/bind pass above skips collections that do not exist yet), and
 * a unit test fails when a mixin calls createIndex itself.
 *
 * Collection names are string literals (not the COLLECTIONS map) on purpose:
 * it keeps this module free of a circular import with base.ts.
 */

import type { Db, IndexSpecification, CreateIndexesOptions } from 'mongodb';
import { createLogger } from '@/lib/core/logger';

const logger = createLogger('mongodb-index');

interface IndexDef {
  key: IndexSpecification;
  options: CreateIndexesOptions;
  /**
   * The index is a belt, not a requirement: a backend that rejects it (a partial
   * index on Cosmos DB, a unique key over rows that already hold duplicates)
   * is logged and does not keep ensureTenantCollectionIndexes from memoising
   * the collection, so the write path does not retry it on every write.
   */
  bestEffort?: boolean;
  /**
   * Built instead when this index is refused: the same key with these options (a plain index under the same name
   * where a unique one meets rows that already hold duplicates). Only one of the two ever exists, and the fallback
   * is tried only after a refusal: a recent MongoDB would build a unique and a plain index on one key side by side.
   */
  fallback?: CreateIndexesOptions;
}

/**
 * Control-plane (main) DB collections that their first write creates: a module's, so a deployment that never uses the
 * module gets no empty collection. Not in the connect() pass; the module calls ensureMainCollectionIndexes first.
 */
export const MAIN_DB_ON_WRITE_INDEXES: Record<string, IndexDef[]> = {
  // AI App Gateway root routing index: names as the module created them before.
  appgw_instance_index: [
    { key: { instanceKey: 1 }, options: { name: 'instanceKey_1', unique: true, background: true } },
    { key: { gatewayId: 1 }, options: { name: 'gatewayId_1', background: true } },
    { key: { tenantId: 1 }, options: { name: 'tenantId_1', background: true } },
  ],
  // Managed catalog versions the CRM publishes (usage-credits module; `_id` = version): the version in force is the
  // highest published one whose effectiveFrom has passed, the scheduled ones are those after now.
  managed_catalog_versions: [
    { key: { status: 1, effectiveFrom: -1 }, options: { name: 'idx_status_effectiveFrom' } },
  ],
  // Tenant suspensions (provisioning): `_id` = tenantId; the access refresh lists the suspended ones.
  tenant_suspensions: [{ key: { suspended: 1 }, options: { name: 'idx_suspended', background: true } }],
};

/** Control-plane (main) DB — these collections always exist. */
export const MAIN_DB_INDEXES: Record<string, IndexDef[]> = {
  // Hottest lookup in the system: every /client/v1/* request resolves a token
  // by hash. Also last-used updates by hash.
  api_tokens: [
    { key: { tokenHash: 1 }, options: { name: 'idx_tokenHash' } },
    { key: { tenantId: 1, projectId: 1 }, options: { name: 'idx_tenant_project' } },
    { key: { userId: 1 }, options: { name: 'idx_userId' } },
  ],
  tenants: [{ key: { slug: 1 }, options: { name: 'idx_slug' } }],
  // Login resolves a user's tenants by email.
  tenant_user_directory: [{ key: { email: 1 }, options: { name: 'idx_email' } }],
  // Cluster heartbeat stale-sweep filters by lastHeartbeatAt.
  nodes: [{ key: { lastHeartbeatAt: 1 }, options: { name: 'idx_heartbeat' } }],
  // Signup gating: codes are claimed atomically by exact value.
  beta_access_codes: [{ key: { code: 1 }, options: { name: 'idx_code', unique: true } }],
  // Plan limits: monthly meters are listed per period; events per tenant newest-first and swept by age.
  plan_usage_monthly: [{ key: { period: 1, tenantId: 1 }, options: { name: 'idx_period_tenant' } }],
  plan_limit_events: [
    { key: { tenantId: 1, at: -1 }, options: { name: 'idx_tenant_at' } },
    { key: { at: 1 }, options: { name: 'idx_at' } },
  ],
  plan_usage_peaks: [{ key: { tenantId: 1, day: 1 }, options: { name: 'idx_tenant_day' } }],
};

/**
 * Per-tenant DB — existence-guarded for the boot/bind pass. Every index of a
 * tenant collection is defined here and nowhere else: a mixin whose collection
 * is created by its first write calls ensureTenantCollectionIndexes(db, name)
 * before that write instead of listing the indexes itself.
 */
export const TENANT_DB_INDEXES: Record<string, IndexDef[]> = {
  // AI App Gateway (created by their first write). Most of these were created by the module itself before; they keep
  // the names MongoDB gave them then (`<field>_<dir>_…`), so on a tenant that already has them the same index is a
  // no-op, never a second index or a name conflict. Records are upserted and read by their own `id` field (not `_id`),
  // so each collection has one index on `id`, never two: a recent MongoDB builds a unique and a plain index on the
  // same key side by side.
  appgw_gateways: [
    { key: { key: 1 }, options: { name: 'key_1', unique: true, background: true }, bestEffort: true },
    { key: { projectId: 1, updatedAt: -1 }, options: { name: 'projectId_1_updatedAt_-1', background: true } },
    // Read by id on the request path (the instance resolver); a few rows per tenant, written by an admin.
    { key: { id: 1 }, options: { name: 'idx_appgw_gateways_id', background: true } },
  ],
  appgw_requests: [
    { key: { gatewayId: 1, at: -1 }, options: { name: 'gatewayId_1_at_-1', background: true } },
    // Tenant-wide range scans (Reports, the /stats rollup) pass no gatewayId.
    { key: { at: -1 }, options: { name: 'at_-1', background: true } },
    { key: { sessionId: 1, at: 1 }, options: { name: 'sessionId_1_at_1', background: true } },
    { key: { gatewayId: 1, userId: 1, at: -1 }, options: { name: 'gatewayId_1_userId_1_at_-1', background: true } },
    { key: { gatewayId: 1, decision: 1, at: -1 }, options: { name: 'gatewayId_1_decision_1_at_-1', background: true } },
    // Upserted by id twice per call (start + finish): unique so concurrent upserts collapse. Rows that already hold
    // duplicate ids refuse the unique build: the plain fallback still serves the lookups, and a tenant that holds
    // that plain `id_1` already keeps it.
    {
      key: { id: 1 },
      options: { name: 'id_1', unique: true, background: true },
      fallback: { name: 'id_1', background: true },
      bestEffort: true,
    },
  ],
  appgw_request_content: [
    { key: { gatewayId: 1, at: 1 }, options: { name: 'gatewayId_1_at_1', background: true } },
    // Upserted by id (a re-enqueued record replaces itself, as SQLite's INSERT OR REPLACE); as appgw_requests.id_1.
    { key: { id: 1 }, options: { name: 'id_1', unique: true, background: true }, bestEffort: true },
  ],
  // `_id` is the credential hash: the unique hash index can hold no duplicates. Revoked by id.
  appgw_credentials: [
    { key: { credentialHash: 1 }, options: { name: 'credentialHash_1', unique: true, background: true } },
    { key: { gatewayId: 1, revokedAt: 1 }, options: { name: 'gatewayId_1_revokedAt_1', background: true } },
    { key: { id: 1 }, options: { name: 'idx_appgw_credentials_id', background: true } },
  ],
  // `_id` is `<gatewayId>:<slug>`: the unique (gateway, slug) index can hold no duplicates. Unique per gateway: the
  // gateway key already scopes the URL. A member's last use and its revocation are written by id.
  appgw_members: [
    { key: { gatewayId: 1, slug: 1 }, options: { name: 'gatewayId_1_slug_1', unique: true, background: true } },
    { key: { gatewayId: 1, userId: 1 }, options: { name: 'gatewayId_1_userId_1', background: true } },
    { key: { id: 1 }, options: { name: 'idx_appgw_members_id', background: true } },
  ],
  // Device agent: one device per (person, installation), read by id and listed per gateway. `_id` of a capture is
  // `<deviceId>:<eventId>`, so a resent event can never be stored twice; the worker reads by id, the sweeper pending
  // rows by age, the reaper and the reprocess route by gateway.
  appgw_devices: [
    { key: { id: 1 }, options: { name: 'idx_appgw_devices_id', background: true } },
    { key: { userId: 1, installId: 1 }, options: { name: 'idx_appgw_devices_install', background: true } },
    { key: { gatewayId: 1 }, options: { name: 'idx_appgw_devices_gateway', background: true } },
  ],
  appgw_device_captures: [
    { key: { id: 1 }, options: { name: 'idx_appgw_device_captures_id', background: true } },
    { key: { status: 1, receivedAt: 1 }, options: { name: 'idx_appgw_device_captures_status', background: true } },
    { key: { gatewayId: 1, receivedAt: 1 }, options: { name: 'idx_appgw_device_captures_gateway', background: true } },
  ],
  // One opt-in document per project; its upsert and its run claim rely on the unique key, so the module requires it
  // (requireTenantCollectionIndexes) instead of ensuring it. The options are those it was created with.
  prescription_schedules: [
    { key: { projectId: 1 }, options: { name: 'uniq_prescription_schedules_project', unique: true } },
  ],
  // Sign-in, SSO and invitations resolve a member by email (emailLower, or email
  // for accounts written before emailLower existed); external-auth providers by
  // (authProvider, externalId) or by an issuer key under externalIds.
  users: [
    { key: { emailLower: 1 }, options: { name: 'idx_emailLower' } },
    { key: { email: 1 }, options: { name: 'idx_email' } },
    { key: { authProvider: 1, externalId: 1 }, options: { name: 'idx_authProvider_externalId' } },
    { key: { 'externalIds.$**': 1 }, options: { name: 'idx_externalIds' } },
    { key: { kind: 1 }, options: { name: 'idx_kind' } },
  ],
  audit_logs: [
    { key: { createdAt: -1 }, options: { name: 'idx_createdAt' } },
    // IAM center audit feed (src/lib/iam/auditFeed.ts), newest-first: the refusals read
    // outcome:'denied', the change trail's token edits read event IN (...). Without these the
    // feed walks idx_createdAt filtering every row and hits its maxTimeMS on a large table.
    { key: { outcome: 1, createdAt: -1 }, options: { name: 'idx_outcome_createdAt' } },
    { key: { event: 1, createdAt: -1 }, options: { name: 'idx_event_createdAt' } },
    { key: { service: 1, action: 1, createdAt: -1 }, options: { name: 'idx_service_action_createdAt' } },
    { key: { actorUserId: 1, createdAt: -1 }, options: { name: 'idx_actor_createdAt' } },
    // Newest-first by service alone (data-retention "destruction records" reads
    // service:'retention'; without this it walks idx_createdAt over the whole
    // collection filtering rows, a full scan on Cosmos vCore).
    { key: { service: 1, createdAt: -1 }, options: { name: 'idx_service_createdAt' } },
    // The audit log list (and its export, which reads every page) sorts newest first with `_id` breaking createdAt
    // ties, so offset pages do not repeat or skip rows. A sort on (createdAt, _id) cannot use the indexes above, so
    // these serve it, one for each of them the list's filters use. They also serve every read the older ones serve,
    // which operations can drop once these are built. Built in the background where the backend still honours the
    // option (a no-op from MongoDB 4.2).
    { key: { createdAt: -1, _id: -1 }, options: { name: 'idx_createdAt_id', background: true } },
    { key: { outcome: 1, createdAt: -1, _id: -1 }, options: { name: 'idx_outcome_createdAt_id', background: true } },
    { key: { service: 1, action: 1, createdAt: -1, _id: -1 }, options: { name: 'idx_service_action_createdAt_id', background: true } },
    { key: { actorUserId: 1, createdAt: -1, _id: -1 }, options: { name: 'idx_actor_createdAt_id', background: true } },
    { key: { service: 1, createdAt: -1, _id: -1 }, options: { name: 'idx_service_createdAt_id', background: true } },
  ],
  // Prescriptions (automated analysis reports): list is project + newest-first;
  // eligibility looks up the latest ready report per subject.
  prescription_reports: [
    { key: { projectId: 1, createdAt: -1 }, options: { name: 'idx_project_createdAt' } },
    { key: { projectId: 1, subjectKind: 1, subjectName: 1, createdAt: -1 }, options: { name: 'idx_subject_createdAt' } },
  ],
  model_usage_logs: [
    { key: { modelKey: 1, createdAt: -1 }, options: { name: 'idx_modelKey_createdAt' } },
    { key: { projectId: 1, createdAt: -1 }, options: { name: 'idx_project_createdAt' } },
    { key: { tenantId: 1, userId: 1, createdAt: -1 }, options: { name: 'idx_user_createdAt' } },
    // Dynamic LLM analytics: routed rows by router.
    { key: { 'routing.routerKey': 1, createdAt: -1 }, options: { name: 'idx_routing_routerKey_createdAt' } },
    // Personal-device models: the fallback rows written for a device model (Logs tab, `includeServedFor`).
    { key: { servedFor: 1, createdAt: -1 }, options: { name: 'idx_servedFor_createdAt', partialFilterExpression: { servedFor: { $type: 'string' } }, background: true } },
    // Agent run ledger: the model calls of one turn (conversation + turn), newest first.
    { key: { conversationId: 1, turnId: 1, createdAt: -1 }, options: { name: 'idx_conversation_turn_createdAt' } },
    // A model's usage log list (and the snapshot scan, which reads every page) sorts newest first with `_id` breaking
    // createdAt ties; idx_modelKey_createdAt cannot serve that sort. This one serves it and every read the older one
    // serves.
    { key: { modelKey: 1, createdAt: -1, _id: -1 }, options: { name: 'idx_modelKey_createdAt_id', background: true } },
  ],
  // The unique dimension index is the upsert guard of the rollup (v3 adds the
  // metadataKey dimension; the usage mixin drops the superseded v1/v2 keys
  // before it ensures these); the rest are the report-query indexes.
  usage_daily: [
    {
      key: { tenantId: 1, projectId: 1, userId: 1, apiTokenId: 1, source: 1, service: 1, refKey: 1, agentKey: 1, metadataKey: 1, day: 1 },
      options: { name: 'uniq_usage_daily_dims_v3', unique: true },
    },
    { key: { tenantId: 1, day: -1 }, options: { name: 'idx_usage_daily_day' } },
    { key: { tenantId: 1, userId: 1, day: -1 }, options: { name: 'idx_usage_daily_user_day' } },
    { key: { tenantId: 1, agentKey: 1, day: -1 }, options: { name: 'idx_usage_daily_agent_day' } },
  ],
  // Entity health rollup. The entity-metrics mixin ensures these on its first write; the TTL pairs with the retention sweep.
  entity_metrics: [
    { key: { tenantId: 1, projectId: 1, entityType: 1, entityKey: 1, source: 1, bucketMs: 1 }, options: { name: 'uniq_entity_metrics_dims', unique: true } },
    { key: { tenantId: 1, projectId: 1, entityType: 1, bucketMs: 1 }, options: { name: 'idx_entity_metrics_type_bucket' } },
    { key: { bucketMs: 1 }, options: { name: 'idx_entity_metrics_bucket' } },
    { key: { expiresAt: 1 }, options: { name: 'ttl_entity_metrics_expiresAt', expireAfterSeconds: 0 } },
  ],
  // Alert evaluation state, one document per (rule, entity).
  alert_states: [
    { key: { tenantId: 1, ruleId: 1, entityKey: 1 }, options: { name: 'uniq_alert_states_rule_entity', unique: true } },
    { key: { tenantId: 1, projectId: 1, phase: 1 }, options: { name: 'idx_alert_states_project_phase' } },
    { key: { ruleId: 1 }, options: { name: 'idx_alert_states_rule' } },
    { key: { projectId: 1, phase: 1 }, options: { name: 'idx_alert_states_project_phase_notenant' } },
  ],
  // Exactly-once scheduler claims; `_id` is the claim key. expiresAt serves the explicit cleanup sweep.
  scheduler_claims: [
    { key: { expiresAt: 1 }, options: { name: 'idx_scheduler_claims_expiresAt' } },
  ],
  // Agent triggers: the APIs list by agent; the scheduler reads due ones tenant-wide.
  agent_triggers: [
    { key: { tenantId: 1, projectId: 1, agentKey: 1 }, options: { name: 'idx_tenant_project_agent' } },
    { key: { enabled: 1, nextFireAt: 1 }, options: { name: 'idx_enabled_nextFireAt' } },
    // An incoming webhook finds its trigger by the URL's hook id.
    { key: { 'webhook.hookId': 1 }, options: { name: 'idx_webhook_hookId' } },
    // The Connectors module finds the triggers bound to one subscription.
    { key: { 'connector.subscriptionId': 1 }, options: { name: 'idx_connector_subscription' } },
  ],
  // Webhook delivery log: listed per trigger newest first; expiresAt serves the retention sweep.
  agent_trigger_deliveries: [
    { key: { tenantId: 1, triggerId: 1, receivedAt: -1 }, options: { name: 'idx_tenant_trigger_receivedAt' } },
    { key: { expiresAt: 1 }, options: { name: 'idx_expiresAt' } },
  ],
  browser_session_events: [
    { key: { sessionId: 1, createdAt: 1 }, options: { name: 'idx_session_createdAt' } },
    // A session's events list in sequence order with createdAt and `_id` breaking ties; the index above cannot
    // serve that sort, so without this every page sorted all of the session's events in memory. Built in the
    // background where the backend still honours the option (a no-op from MongoDB 4.2).
    {
      key: { sessionId: 1, sequence: 1, createdAt: 1, _id: 1 },
      options: { name: 'idx_session_sequence_createdAt_id', background: true },
    },
  ],
  browser_flows: [
    { key: { tenantId: 1, key: 1 }, options: { name: 'idx_tenant_key', unique: true } },
    { key: { tenantId: 1, browserId: 1 }, options: { name: 'idx_tenant_browser' } },
  ],
  // Run history is read newest-first per flow, and swept per flow on delete.
  browser_flow_runs: [
    { key: { flowId: 1, createdAt: -1 }, options: { name: 'idx_flow_createdAt' } },
    { key: { tenantId: 1, createdAt: -1 }, options: { name: 'idx_tenant_createdAt' } },
  ],
  crawl_results: [
    { key: { jobId: 1, createdAt: 1 }, options: { name: 'idx_job_createdAt' } },
    // A job's results list oldest first with `_id` breaking createdAt ties (offset pages must not repeat or skip
    // rows). A sort on (createdAt, _id) cannot use the index above, so this one serves it; it supersedes the older
    // one, which operations can drop once this is built. Background build as for browser_session_events.
    { key: { jobId: 1, createdAt: 1, _id: 1 }, options: { name: 'idx_job_createdAt_id', background: true } },
  ],
  // Enforces "at most one queued/running run per conversation" at the DB
  // layer (docs/guide/agent-background-execution.md §6/§12.14) — a partial
  // unique index, not a read-then-write application check, so the guard is
  // race-free. `{status:1, heartbeatAt:1}` backs the reconciler's stale-run
  // sweep (§7.1); `{expiresAt:1}` backs retention cleanup (§12.10).
  agent_runs: [
    {
      key: { conversationId: 1 },
      options: {
        name: 'idx_agent_runs_active_per_conversation',
        unique: true,
        partialFilterExpression: { status: { $in: ['queued', 'running'] } },
      },
      // Cosmos DB (Mongo API) rejects partial indexes; the lock documents
      // (agent_run_locks) carry the one-active-run guarantee there.
      bestEffort: true,
    },
    { key: { status: 1, heartbeatAt: 1 }, options: { name: 'idx_status_heartbeat' } },
    { key: { status: 1, createdAt: 1 }, options: { name: 'idx_status_createdAt' } },
    { key: { expiresAt: 1 }, options: { name: 'idx_expiresAt' } },
    // The reconciler's sweep for callbacks that never settled.
    { key: { callbackStatus: 1, updatedAt: 1 }, options: { name: 'idx_callbackStatus_updatedAt' } },
    { key: { tenantId: 1, projectId: 1, idempotencyKey: 1 }, options: { name: 'idx_tenant_project_idempotencyKey' } },
    { key: { tenantId: 1, projectId: 1, agentKey: 1, createdAt: -1 }, options: { name: 'idx_tenant_project_agent_createdAt' } },
    // A caller who may not see other people's sessions lists only the runs they queued, newest first.
    { key: { tenantId: 1, projectId: 1, agentKey: 1, userId: 1, createdAt: -1 }, options: { name: 'idx_tenant_project_agent_user_createdAt' } },
    // Per-class queue visibility, the deferred dispatcher and the expiry sweep.
    { key: { tenantId: 1, status: 1, runClass: 1, createdAt: 1 }, options: { name: 'idx_tenant_status_class_createdAt' } },
    // The scheduled-run promotion sweep.
    { key: { status: 1, notBefore: 1 }, options: { name: 'idx_status_notBefore' } },
    { key: { tenantId: 1, triggerId: 1, createdAt: -1 }, options: { name: 'idx_tenant_trigger_createdAt' } },
  ],
  // Lease documents behind the one-active-run guarantee; expired ones are swept by expiresAt.
  agent_run_locks: [{ key: { expiresAt: 1 }, options: { name: 'idx_expiresAt' } }],
  // Durable-run checkpoints are deleted when their run ends; the TTL removes one a crash left behind.
  // The segments are read and deleted by _id range (`<runId>:…`), so the TTL is their only index.
  agent_run_checkpoints: [{ key: { expiresAt: 1 }, options: { name: 'ttl_expiresAt', expireAfterSeconds: 0 } }],
  agent_run_checkpoint_segments: [{ key: { expiresAt: 1 }, options: { name: 'ttl_expiresAt', expireAfterSeconds: 0 } }],
  rag_chunks: [
    { key: { documentId: 1, chunkIndex: 1 }, options: { name: 'idx_doc_chunk' } },
    { key: { vectorId: 1 }, options: { name: 'idx_vectorId' } },
    // Module teardown deletes every chunk the module owns in one statement.
    { key: { ragModuleKey: 1 }, options: { name: 'idx_ragModuleKey' } },
  ],
  // Listed per module (newest first) and deleted per module on teardown.
  rag_documents: [
    { key: { ragModuleKey: 1, createdAt: -1 }, options: { name: 'idx_ragModuleKey_createdAt' } },
  ],
  // Looked up on every Knowledge Engine query (findRagModuleByKey) and every
  // vector operation (findVectorIndexByKey). Unindexed these were full scans.
  rag_modules: [
    { key: { key: 1, projectId: 1 }, options: { name: 'idx_key_project' } },
    // "How many modules share this index?" runs on every module save.
    { key: { vectorIndexKey: 1 }, options: { name: 'idx_vectorIndexKey' } },
  ],
  // Re-index runs: resolved by key (the queue payload carries only that),
  // listed per module, and swept by status when a boot resumes interrupted runs.
  rag_reindex_runs: [
    { key: { key: 1 }, options: { name: 'idx_key', unique: true } },
    { key: { ragModuleKey: 1, createdAt: -1 }, options: { name: 'idx_module_createdAt' } },
    { key: { status: 1 }, options: { name: 'idx_status' } },
  ],
  // Knowledge Engine access control. Only these NEW collections get indexes: the
  // existing rag_* collections keep theirs (a folder listing filters rag_documents
  // by module and folder, which the module index already narrows).
  // The five collections are created by their first write, after the tenant pass
  // skipped them, so the access mixin also ensures each one before that write
  // (ensureTenantCollectionIndexes, from these same entries): the unique keys
  // must hold from the first insert, not from the next restart.
  // The folder tree of a module, and a connector's folder looked up by its id in the source.
  rag_folders: [
    { key: { ragModuleKey: 1, parentId: 1 }, options: { name: 'idx_module_parent' } },
    { key: { ragModuleKey: 1, 'source.sourceId': 1, 'source.externalId': 1 }, options: { name: 'idx_module_source' } },
  ],
  // Every query reads "which nodes hold one of my principals" (module + principal),
  // and every editor reads one node's entries (module + node).
  rag_acl_entries: [
    { key: { ragModuleKey: 1, principal: 1 }, options: { name: 'idx_module_principal' } },
    { key: { ragModuleKey: 1, nodeType: 1, nodeId: 1 }, options: { name: 'idx_module_node' } },
  ],
  rag_identity_domains: [{ key: { key: 1 }, options: { name: 'idx_key', unique: true } }],
  // Directory users: matched by e-mail / UPN / external id within one domain.
  rag_identity_users: [
    { key: { domain: 1, extId: 1 }, options: { name: 'idx_domain_extId', unique: true } },
    { key: { domain: 1, email: 1 }, options: { name: 'idx_domain_email' } },
    { key: { domain: 1, upn: 1 }, options: { name: 'idx_domain_upn' } },
  ],
  rag_identity_links: [
    { key: { consoleKind: 1, consoleId: 1 }, options: { name: 'idx_console' } },
    { key: { domain: 1, externalKind: 1, externalId: 1 }, options: { name: 'idx_domain_external' } },
    // One row per pair: a twin would outlive the unlinking of the other one.
    {
      key: { domain: 1, externalKind: 1, externalId: 1, consoleKind: 1, consoleId: 1 },
      options: { name: 'idx_link_pair', unique: true },
    },
  ],
  vector_indexes: [
    { key: { providerKey: 1, key: 1, projectId: 1 }, options: { name: 'idx_provider_key_project' } },
    { key: { providerKey: 1, externalId: 1, projectId: 1 }, options: { name: 'idx_provider_external_project' } },
  ],
  // Per-request RBAC/project resolution reads these on every authenticated call.
  group_members: [
    { key: { userId: 1 }, options: { name: 'idx_userId' } },
  ],
  user_projects: [
    { key: { userId: 1 }, options: { name: 'idx_userId' } },
    { key: { userId: 1, projectId: 1 }, options: { name: 'idx_user_project' } },
  ],
  projects: [
    { key: { tenantId: 1, key: 1 }, options: { name: 'idx_tenant_key' } },
  ],
  // Written once per vector query for the index stats dashboard.
  vector_query_logs: [
    { key: { indexKey: 1, timestamp: -1 }, options: { name: 'idx_indexKey_timestamp' } },
  ],
  // Vector index migrations: looked up by key (unique per tenant DB) and
  // scanned by status when the queue consumer resumes interrupted jobs.
  vector_migrations: [
    { key: { key: 1 }, options: { name: 'idx_key', unique: true } },
    { key: { projectId: 1, createdAt: -1 }, options: { name: 'idx_project_createdAt' } },
    { key: { status: 1 }, options: { name: 'idx_status' } },
  ],
  vector_migration_logs: [
    { key: { migrationKey: 1, attempt: -1, batchIndex: 1 }, options: { name: 'idx_migration_attempt_batch' } },
  ],
  // Queries filter on `ragModuleKey` (see rag.mixin.ts listRagQueryLogs); the
  // index must match that field name or every dashboard/history query does a
  // full collection scan instead. Renamed (not just re-keyed) because
  // createIndex throws on a same-name/different-key conflict with the old
  // `idx_module_createdAt` spec and that failure is swallowed — the stale
  // index is orphaned in already-provisioned tenant DBs, harmless but unused.
  // A PII policy's scans, newest first (`_id` breaks createdAt ties). Retention walks createdAt (RETENTION_AGE_INDEXES).
  pii_scan_logs: [
    { key: { policyId: 1, createdAt: -1, _id: -1 }, options: { name: 'idx_policyId_createdAt_id', background: true } },
  ],
  rag_query_logs: [
    { key: { ragModuleKey: 1, createdAt: -1 }, options: { name: 'idx_ragModuleKey_createdAt' } },
    // The zero-result feed filters on matchCount before sorting, which the
    // index above cannot serve without scanning the module's whole history.
    { key: { ragModuleKey: 1, matchCount: 1, createdAt: -1 }, options: { name: 'idx_ragModuleKey_match_createdAt' } },
    // Retention deletes across every module, so it has no ragModuleKey prefix.
    { key: { createdAt: 1 }, options: { name: 'idx_createdAt' } },
    // The log lists newest first with `_id` breaking createdAt ties (offset pages must not repeat or skip rows). A
    // sort on (createdAt, _id) cannot use the two indexes above, so these serve it; they supersede them for that
    // read, and the older two can be dropped by operations once these are built. Built in the background where the
    // backend still honours the option (a no-op from MongoDB 4.2).
    { key: { ragModuleKey: 1, createdAt: -1, _id: -1 }, options: { name: 'idx_ragModuleKey_createdAt_id', background: true } },
    { key: { ragModuleKey: 1, matchCount: 1, createdAt: -1, _id: -1 }, options: { name: 'idx_ragModuleKey_match_createdAt_id', background: true } },
  ],
  reranker_run_logs: [{ key: { rerankerKey: 1, createdAt: -1 }, options: { name: 'idx_reranker_createdAt' } }],
  websearch_instances: [
    { key: { tenantId: 1, key: 1 }, options: { name: 'idx_tenant_key', unique: true } },
    { key: { tenantId: 1, projectId: 1 }, options: { name: 'idx_tenant_project' } },
  ],
  websearch_run_logs: [{ key: { searchKey: 1, createdAt: -1 }, options: { name: 'idx_search_createdAt' } }],
  agent_conversations: [
    { key: { agentKey: 1, updatedAt: -1 }, options: { name: 'idx_agent_updatedAt' } },
    // A caller who may not see other people's sessions lists only their own: one agent's, by creator, newest first.
    { key: { agentKey: 1, createdBy: 1, updatedAt: -1 }, options: { name: 'idx_agent_creator_updatedAt' } },
    // The client API's session list: a project's sessions newest first (optionally one agent's, or one status).
    { key: { projectId: 1, createdAt: -1, _id: -1 }, options: { name: 'idx_project_createdAt' } },
    { key: { projectId: 1, agentKey: 1, createdAt: -1, _id: -1 }, options: { name: 'idx_project_agent_createdAt' } },
    { key: { projectId: 1, runtimeStatus: 1, createdAt: -1, _id: -1 }, options: { name: 'idx_project_status_createdAt' } },
    // The dashboard's cross-agent Sessions list: a project's sessions by last activity.
    { key: { projectId: 1, updatedAt: -1, _id: -1 }, options: { name: 'idx_project_updatedAt' } },
    // Analysis over agent sessions: the chosen agents' sessions in an updatedAt window, newest first.
    { key: { projectId: 1, agentKey: 1, updatedAt: -1, _id: -1 }, options: { name: 'idx_project_agent_updatedAt' } },
    // A chat-completions client that resends its transcript is matched back to its session by the transcript's digest.
    { key: { projectId: 1, agentKey: 1, createdBy: 1, transcriptHash: 1, updatedAt: -1 }, options: { name: 'idx_transcript_hash' } },
  ],
  // Latest analysis of one conversation per definition. The unique key is the upsert guard (the analysis mixin
  // ensures all of these before its first write); the rest serve the review queue and lists.
  analysis_results: [
    { key: { projectId: 1, definitionKey: 1, sourceKind: 1, sourceId: 1 }, options: { name: 'uniq_analysis_result_source', unique: true } },
    { key: { projectId: 1, definitionKey: 1, needsReview: 1, minConfidence: 1, analyzedAt: -1 }, options: { name: 'idx_analysis_result_review' } },
    { key: { projectId: 1, definitionKey: 1, analyzedAt: -1 }, options: { name: 'idx_analysis_result_definition' } },
    { key: { projectId: 1, analyzedAt: -1 }, options: { name: 'idx_analysis_result_project' } },
  ],
  agent_conversation_states: [{ key: { conversationId: 1 }, options: { name: 'uniq_conversationId', unique: true } }],
  // A conversation's transcript, one row per message. The unique pair is the place guard (the agent mixin ensures
  // these before its first write); a message is also found by its stable id, and a project's messages are searched.
  agent_conversation_messages: [
    { key: { conversationId: 1, seq: 1 }, options: { name: 'uniq_conversation_seq', unique: true } },
    { key: { conversationId: 1, messageId: 1 }, options: { name: 'idx_conversation_messageId' } },
    { key: { projectId: 1, conversationId: 1 }, options: { name: 'idx_project_conversation' } },
  ],
  // Quota and budget counters. A counter whose window ended is reset by its
  // next increment, so it is never read again: the TTL drops it shortly after
  // (otherwise every client address an IP limit ever counted stays forever).
  rate_limits: [{ key: { resetAt: 1 }, options: { name: 'ttl_resetAt', expireAfterSeconds: 300 } }],
  // Append-only session event log. The unique pair is the sequence guard; the
  // TTL index (expireAfterSeconds 0 = "at expiresAt") is the retention. The
  // agent mixin ensures both before its first write.
  agent_session_events: [
    { key: { conversationId: 1, seq: 1 }, options: { name: 'uniq_conversation_seq', unique: true } },
    { key: { expiresAt: 1 }, options: { name: 'ttl_expiresAt', expireAfterSeconds: 0 } },
  ],
  // Tool approvals / questions a turn paused on (human-in-the-loop).
  agent_pending_actions: [
    { key: { conversationId: 1, status: 1 }, options: { name: 'idx_conversation_status' } },
    { key: { status: 1, expiresAt: 1 }, options: { name: 'idx_status_expiresAt' } },
    { key: { tenantId: 1, projectId: 1, status: 1 }, options: { name: 'idx_tenant_project_status' } },
  ],
  // Session rooms (Enterprise `agent-rooms`; its mixin ensures them before it reads or writes).
  agent_session_rooms: [{ key: { conversationId: 1 }, options: { name: 'idx_conversation' } }],
  agent_session_participants: [
    { key: { conversationId: 1, createdAt: 1 }, options: { name: 'idx_conversation_createdAt' } },
    { key: { userId: 1, projectId: 1, updatedAt: -1 }, options: { name: 'idx_user_project_updatedAt' } },
  ],
  agent_session_bindings: [{ key: { conversationId: 1, createdAt: 1 }, options: { name: 'idx_conversation_createdAt' } }],
  agent_session_inbox: [
    { key: { conversationId: 1, status: 1, createdAt: 1 }, options: { name: 'idx_conversation_status_createdAt' } },
  ],
  agent_session_links: [
    { key: { conversationId: 1, createdAt: 1 }, options: { name: 'idx_conversation_createdAt' } },
    { key: { linkId: 1 }, options: { name: 'idx_linkId' } },
  ],
  // Canvases (src/modules/canvas/db/mongodb.mixin.ts): an owner's storage sum; a version is unique per canvas (of concurrent appends on one
  // version exactly one is inserted, so the mixin requires it before the first write); a conversation lists its links.
  canvases: [
    { key: { ownerId: 1 }, options: { name: 'idx_ownerId' } },
  ],
  canvas_versions: [
    { key: { canvasId: 1, version: 1 }, options: { name: 'idx_canvas_version', unique: true } },
  ],
  canvas_links: [
    { key: { canvasId: 1, conversationId: 1 }, options: { name: 'idx_canvas_conversation', unique: true } },
    { key: { conversationId: 1 }, options: { name: 'idx_conversationId' } },
  ],
  // A canvas shared with a person: one share per canvas and person (an upsert keys on it); a person lists what is shared with them.
  canvas_shares: [
    { key: { canvasId: 1, userId: 1 }, options: { name: 'idx_canvas_user', unique: true } },
    { key: { userId: 1 }, options: { name: 'idx_userId' } },
  ],
  // Personal-device models (src/modules/device-models/db/mongodb.mixin.ts): a profile key and a device key are unique per
  // workspace (ensured before a create); a person lists their devices.
  device_model_profiles: [
    { key: { key: 1 }, options: { name: 'uniq_device_model_profile_key', unique: true } },
  ],
  personal_devices: [
    { key: { keyHash: 1 }, options: { name: 'uniq_personal_device_key', unique: true } },
    { key: { userId: 1, status: 1 }, options: { name: 'idx_userId_status' } },
  ],
  // A person's rating of an assistant message: one per person per message, listed
  // per agent (newest first), per conversation and per portal.
  agent_message_feedback: [
    { key: { conversationId: 1, messageId: 1, userId: 1 }, options: { name: 'idx_message_user', unique: true } },
    { key: { projectId: 1, agentKey: 1, createdAt: -1 }, options: { name: 'idx_agent_createdAt' } },
    { key: { portalId: 1, createdAt: -1 }, options: { name: 'idx_portal_createdAt' } },
  ],
  // Outgoing webhooks: endpoints are listed per tenant/project; deliveries are
  // swept by (status, nextAttemptAt) and read per endpoint, newest first.
  webhook_endpoints: [{ key: { tenantId: 1, projectId: 1 }, options: { name: 'idx_tenant_project' } }],
  webhook_deliveries: [
    { key: { status: 1, nextAttemptAt: 1 }, options: { name: 'idx_status_nextAttemptAt' } },
    { key: { endpointId: 1, createdAt: -1 }, options: { name: 'idx_endpoint_createdAt' } },
    { key: { tenantId: 1, eventId: 1 }, options: { name: 'idx_tenant_eventId' } },
    { key: { status: 1, createdAt: 1 }, options: { name: 'idx_status_createdAt' } },
  ],
  // Hidden agents owned by a flow node are found by their flow (flow delete, lifecycle, the flow's agent summary); a
  // person's own agents (made in a portal) by their person.
  agents: [
    { key: { 'owner.flowId': 1 }, options: { name: 'idx_agents_owner_flow' } },
    { key: { 'owner.userId': 1 }, options: { name: 'idx_agents_owner_user', partialFilterExpression: { 'owner.userId': { $type: 'string' } } } },
  ],
  // MCP servers and skills created inside an agent are listed by their agent (its own list, and deleted with it); the
  // servers a person added in a portal by their person.
  mcp_servers: [
    { key: { 'owner.agentId': 1 }, options: { name: 'idx_mcp_servers_owner_agent' } },
    { key: { 'owner.userId': 1 }, options: { name: 'idx_mcp_servers_owner_user', partialFilterExpression: { 'owner.userId': { $type: 'string' } } } },
  ],
  // Workspace OAuth apps (oauth-apps.mixin.ts): the unique key is the guard of create; the unique owner key of a
  // connection is the guard of the sign-in's compare-and-set; a spent sign-in value is refused by its unique `_id`
  // (the value itself) and dropped after it ends. All required before the first read or write.
  oauth_apps: [
    { key: { key: 1 }, options: { name: 'uniq_oauth_apps_key', unique: true } },
  ],
  oauth_connections: [
    { key: { appId: 1, ownerType: 1, ownerId: 1, accountKey: 1 }, options: { name: 'uniq_oauth_connections_owner', unique: true } },
    { key: { ownerType: 1, ownerId: 1 }, options: { name: 'idx_oauth_connections_holder' } },
  ],
  // The TTL index is a convenience (the spend also drops ended values): an engine without TTL on a field keeps working.
  oauth_state_nonces: [
    { key: { expiresAt: 1 }, options: { name: 'ttl_oauth_state_nonces_expiresAt', expireAfterSeconds: 0 }, bestEffort: true },
  ],
  // Repeating reminders (agent-run.mixin.ts): the person's cap places are a partial unique key, the guard of every
  // write that takes one, so it is required before the first read or write (requireTenantCollectionIndexes).
  agent_reminder_series: [
    {
      key: { tenantId: 1, projectId: 1, userId: 1, agentKey: 1, capSlot: 1 },
      options: { name: 'idx_agent_reminder_series_cap', unique: true, partialFilterExpression: { capSlot: { $type: 'number' } }, background: true },
    },
    { key: { tenantId: 1, projectId: 1, userId: 1, updatedAt: -1 }, options: { name: 'idx_agent_reminder_series_user', background: true } },
    { key: { tenantId: 1, pendingAt: 1 }, options: { name: 'idx_agent_reminder_series_pending', partialFilterExpression: { pendingAt: { $type: 'date' } }, background: true } },
    { key: { tenantId: 1, expiresAt: 1 }, options: { name: 'idx_agent_reminder_series_expires', partialFilterExpression: { expiresAt: { $type: 'date' } }, background: true } },
  ],
  agent_skills: [{ key: { 'owner.agentId': 1 }, options: { name: 'idx_agent_skills_owner_agent' } }],
  agent_versions: [{ key: { agentId: 1, version: -1 }, options: { name: 'idx_agent_version' } }],
  mcp_request_logs: [
    { key: { serverKey: 1, createdAt: -1 }, options: { name: 'idx_server_createdAt' } },
    { key: { serverId: 1, createdAt: -1 }, options: { name: 'idx_serverId_createdAt' } },
  ],
  tool_request_logs: [{ key: { toolKey: 1, createdAt: -1 }, options: { name: 'idx_tool_createdAt' } }],
  ocr_job_items: [{ key: { jobId: 1, index: 1 }, options: { name: 'idx_job_index' } }],
  batch_job_items: [{ key: { batchId: 1, index: 1 }, options: { name: 'idx_batch_index' } }],
  // ── Evaluation service — key lookups + run listings were full scans ──
  evaluation_targets: [{ key: { projectId: 1, key: 1 }, options: { name: 'idx_project_key' } }],
  evaluation_datasets: [{ key: { projectId: 1, key: 1 }, options: { name: 'idx_project_key' } }],
  // The evaluation mixin ensures these before the first item write (the boot
  // pass only covers collections that already exist at tenant bind).
  evaluation_dataset_items: [
    { key: { datasetId: 1, position: 1 }, options: { name: 'idx_dataset_position' } },
    { key: { datasetId: 1, id: 1 }, options: { name: 'uniq_dataset_itemId', unique: true } },
  ],
  evaluation_suites: [{ key: { projectId: 1, key: 1 }, options: { name: 'idx_project_key' } }],
  evaluation_runs: [
    { key: { projectId: 1, suiteKey: 1, createdAt: -1 }, options: { name: 'idx_project_suite_createdAt' } },
    { key: { projectId: 1, status: 1 }, options: { name: 'idx_project_status' } },
    // Run list pages (newest first) and the tenant-wide reconciler scans
    // (status + age) both filtered without a usable index.
    { key: { projectId: 1, createdAt: -1 }, options: { name: 'idx_project_createdAt' } },
    { key: { status: 1, createdAt: 1 }, options: { name: 'idx_status_createdAt' } },
  ],
  // Red-team: keys are unique per project; the active-run check reads project + campaign
  // newest-first, the reaper reads by status and lease. Attempt rows are written by
  // upsert (ensureTenantCollectionIndexes runs before the first one).
  redteam_campaigns: [{ key: { projectId: 1, key: 1 }, options: { name: 'uniq_project_key', unique: true } }],
  redteam_custom_probes: [{ key: { projectId: 1, key: 1 }, options: { name: 'uniq_project_key', unique: true } }],
  redteam_runs: [
    { key: { projectId: 1, campaignKey: 1, createdAt: -1 }, options: { name: 'idx_project_campaign_createdAt' } },
    { key: { status: 1, leaseUntil: 1 }, options: { name: 'idx_status_lease' } },
    { key: { status: 1, createdAt: 1 }, options: { name: 'idx_status_createdAt' } },
  ],
  redteam_run_attempts: [
    { key: { runId: 1, attemptKey: 1 }, options: { name: 'uniq_run_attemptKey', unique: true } },
    { key: { runId: 1, seq: 1 }, options: { name: 'idx_run_seq' } },
  ],
  memory_items: [{ key: { storeKey: 1, createdAt: -1 }, options: { name: 'idx_store_createdAt' } }],
  alert_events: [
    { key: { ruleId: 1, firedAt: -1 }, options: { name: 'idx_rule_firedAt' } },
    { key: { tenantId: 1, projectId: 1, firedAt: -1 }, options: { name: 'idx_alert_events_project_firedAt' } },
  ],
  // Delivery log: per-incident timeline and per-rule history (newest first).
  alert_deliveries: [
    { key: { tenantId: 1, incidentId: 1, attemptAt: -1 }, options: { name: 'idx_alert_deliveries_incident_attemptAt' } },
    { key: { tenantId: 1, ruleId: 1, attemptAt: -1 }, options: { name: 'idx_alert_deliveries_rule_attemptAt' } },
  ],
  incidents: [
    { key: { projectId: 1, status: 1, firedAt: -1 }, options: { name: 'idx_incidents_project_status_firedAt' } },
    { key: { ruleId: 1, entityKey: 1 }, options: { name: 'idx_incidents_rule_entity' } },
    // listIncidents filtered by entity (newest first) and findIncidentByAlertEventId.
    { key: { projectId: 1, entityKey: 1, firedAt: -1 }, options: { name: 'idx_incidents_project_entity_firedAt' } },
    { key: { alertEventId: 1 }, options: { name: 'idx_incidents_alertEventId' } },
    // Live refresh (updatedAfter / sort by updatedAt).
    { key: { tenantId: 1, projectId: 1, updatedAt: 1 }, options: { name: 'idx_incidents_tenant_project_updatedAt' } },
  ],
  files: [
    { key: { providerKey: 1, bucketKey: 1, key: 1 }, options: { name: 'idx_provider_bucket_key' } },
    // Session files: the retention sweep, and a session's own files.
    { key: { purpose: 1, expiresAt: 1 }, options: { name: 'idx_purpose_expiresAt' } },
    { key: { conversationId: 1 }, options: { name: 'idx_conversationId' } },
  ],
  config_audit_logs: [{ key: { createdAt: -1 }, options: { name: 'idx_createdAt' } }],
  // ── Sandbox (enterprise) — created only in tenant DBs that have them ──
  sandbox_instances: [
    { key: { actualState: 1, createdAt: -1 }, options: { name: 'idx_state_createdAt' } },
    { key: { warm: 1, warmKey: 1 }, options: { name: 'idx_warm_key' } },
    { key: { id: 1 }, options: { name: 'idx_id' } },
    { key: { projectId: 1 }, options: { name: 'idx_projectId' } },
  ],
  sandbox_commands: [{ key: { runnerId: 1, status: 1, issuedAt: 1 }, options: { name: 'idx_runner_status_issued' } }],
  sandbox_events: [{ key: { runnerId: 1, sequence: 1 }, options: { name: 'idx_runner_sequence' } }],
  sandbox_runners: [
    { key: { id: 1 }, options: { name: 'idx_id' } },
    { key: { agentTokenHash: 1 }, options: { name: 'idx_agentTokenHash' } },
  ],
  sandbox_snapshots: [{ key: { instanceId: 1, createdAt: -1 }, options: { name: 'idx_instance_createdAt' } }],
  sandbox_volumes: [{ key: { id: 1 }, options: { name: 'idx_id' } }],
  // One host per machine key and tenant: the guard of an enrolment, required before a write that sets one
  // (device-center mongodb.mixin requireTenantCollectionIndexes).
  gpu_hosts: [
    {
      key: { tenantId: 1, machineKeyHash: 1 },
      options: { name: 'uniq_gpu_hosts_machine_key', unique: true, partialFilterExpression: { machineKeyHash: { $type: 'string' } }, background: true },
    },
  ],
  gpu_fleet_commands: [{ key: { hostId: 1, status: 1, issuedAt: 1 }, options: { name: 'idx_host_status_issued' } }],
  gpu_fleet_events: [{ key: { hostId: 1, sequence: -1 }, options: { name: 'idx_host_sequence' } }],
  // Unique keys the SQLite schema has too (idx_models_key / idx_providers_key), so a duplicate create fails at the
  // DB layer. Best-effort: a tenant that already holds duplicates cannot build them, which must not block a create.
  models: [{ key: { key: 1 }, options: { name: 'uniq_model_key', unique: true }, bestEffort: true }],
  providers: [{ key: { tenantId: 1, key: 1 }, options: { name: 'uniq_provider_tenant_key', unique: true }, bestEffort: true }],
  external_model_pricing: [
    { key: { tenantId: 1, projectId: 1, normalizedName: 1 }, options: { name: 'uniq_external_model_pricing', unique: true } },
  ],
  // Tracing. Upserting a session on (projectId, sessionId) only collapses concurrent inserts if the key is unique,
  // otherwise two simultaneous /start requests both create one and every aggregation counts the session twice.
  // Best-effort: a tenant that already accumulated duplicates keeps the old double-count until they are merged.
  // MongoDB holds one index per key pattern, so only one of the two (projectId, sessionId) entries can exist:
  // the unique one on a new tenant, the plain one on a tenant indexed before it. Both are best-effort, so the
  // one that is refused does not keep the collection from memoising.
  agent_tracing_sessions: [
    { key: { projectId: 1, sessionId: 1 }, options: { name: 'uniq_project_sessionId', unique: true }, bestEffort: true },
    { key: { sessionId: 1 }, options: { name: 'idx_sessionId' } },
    { key: { projectId: 1, sessionId: 1 }, options: { name: 'idx_project_sessionId' }, bestEffort: true },
    { key: { projectId: 1, startedAt: -1 }, options: { name: 'idx_project_startedAt' } },
    { key: { projectId: 1, threadId: 1, startedAt: -1 }, options: { name: 'idx_project_thread_startedAt' } },
    { key: { projectId: 1, status: 1, startedAt: -1 }, options: { name: 'idx_project_status_startedAt' } },
    { key: { projectId: 1, agentName: 1, startedAt: -1 }, options: { name: 'idx_project_agent_startedAt' } },
    // Stale-session finalizer: status 'in_progress' and updatedAt older than a cutoff, tenant-wide
    // (the project-first indexes above cannot serve it).
    { key: { status: 1, updatedAt: 1 }, options: { name: 'idx_status_updatedAt' } },
  ],
  agent_tracing_events: [
    { key: { sessionId: 1, sequence: 1, timestamp: 1 }, options: { name: 'idx_session_sequence_timestamp' } },
    { key: { projectId: 1, sessionId: 1, sequence: 1, timestamp: 1 }, options: { name: 'idx_project_session_sequence_timestamp' } },
    { key: { projectId: 1, sessionId: 1, id: 1 }, options: { name: 'idx_project_session_eventId' } },
  ],
  // Daily rollup of the sessions (services/tracing/tracingDailyRollup.ts): a day is replaced by `day`, coverage reads
  // the latest 'day' marker, the dashboards read a kind over a range of start days.
  agent_tracing_daily: [
    { key: { day: 1 }, options: { name: 'idx_day' } },
    { key: { kind: 1, day: -1 }, options: { name: 'idx_kind_day' } },
    { key: { kind: 1, startDay: 1 }, options: { name: 'idx_kind_startDay' } },
  ],
  agent_tracing_threads: [
    { key: { threadId: 1 }, options: { name: 'idx_threadId' } },
    { key: { projectId: 1, threadId: 1 }, options: { name: 'idx_project_threadId' } },
    { key: { projectId: 1, startedAt: -1 }, options: { name: 'idx_project_startedAt' } },
    { key: { projectId: 1, latestStatus: 1, startedAt: -1 }, options: { name: 'idx_project_latestStatus_startedAt' } },
  ],
};

// Per-process state. Key is scope-prefixed so a tenant DB that happens to share
// the main DB name can't collide. `ensured` is populated only AFTER a run
// succeeds, so a first touch that races connection (client not yet connected)
// does not permanently mark the DB done — the next touch retries. `inFlight`
// dedups concurrent first-touches of the same DB.
const ensured = new Set<string>();
const inFlight = new Map<string, Promise<void>>();

/**
 * How long a tenant DB's index pass stands before the next bind looks for
 * manifest collections created since (one listCollections per tenant DB per
 * interval, and only while some manifest collection is still missing).
 */
export const TENANT_INDEX_RECHECK_MS = 15 * 60_000;

/** Per tenant DB: the manifest collections already indexed, and when the last pass ran. */
const tenantPasses = new Map<string, { indexed: Set<string>; checkedAt: number }>();

/**
 * At most this many tenant DB index passes run at once in one process; the others wait their turn. A pass creates
 * its indexes one at a time, so this is also the most index builds one process runs at once. Without it, every
 * tenant bound soon after a deploy (workers and schedulers bind them all) starts its pass at the same moment, and an
 * index new in the manifest is built on a large collection in all of those tenant databases together. Passes are
 * fire-and-forget, so waiting delays no request.
 */
export const TENANT_INDEX_PASS_CONCURRENCY = 2;
let runningPasses = 0;
const waitingPasses: Array<() => void> = [];

async function inPassSlot(run: () => Promise<void>): Promise<void> {
  if (runningPasses < TENANT_INDEX_PASS_CONCURRENCY) runningPasses += 1;
  else await new Promise<void>((resolve) => waitingPasses.push(resolve));
  try {
    await run();
  } finally {
    const next = waitingPasses.shift();
    // The slot passes straight to the next waiting pass; only an idle slot is given back.
    if (next) next();
    else runningPasses -= 1;
  }
}

/**
 * How long a tenant collection whose required index failed waits before a write
 * tries it again (instead of every write re-running the whole set).
 */
export const TENANT_COLLECTION_RETRY_MS = 60_000;

/** Per tenant collection whose required index failed: when the next attempt may run. */
const collectionRetryAt = new Map<string, number>();

/**
 * The retention engine (src/lib/retention) selects expired rows by their age
 * field alone, in batches; without an index leading on that field every batch
 * (and every preview count) is a collection scan. One ascending index per
 * engine target, added only where no manifest index already leads on the
 * field; retention-registry-coverage.test.ts keeps the list in step with the
 * registry. `incidents` is left out: it holds a handful of rows per alert,
 * so its retention batches stay cheap without one.
 */
export const RETENTION_AGE_INDEXES: ReadonlyArray<readonly [collection: string, field: string]> = [
  ['model_usage_logs', 'createdAt'],
  ['guardrail_evaluation_logs', 'createdAt'],
  ['pii_scan_logs', 'createdAt'],
  ['mcp_request_logs', 'createdAt'],
  ['tool_request_logs', 'createdAt'],
  ['rag_query_logs', 'createdAt'],
  ['reranker_run_logs', 'createdAt'],
  ['websearch_run_logs', 'createdAt'],
  ['vector_query_logs', 'timestamp'],
  ['agent_tracing_sessions', 'createdAt'],
  ['agent_tracing_events', 'createdAt'],
  ['agent_tracing_threads', 'updatedAt'],
  ['agent_runs', 'completedAt'],
  ['agent_session_events', 'createdAt'],
  ['browser_session_events', 'createdAt'],
  ['browser_sessions', 'createdAt'],
  ['crawl_results', 'createdAt'],
  ['crawl_jobs', 'createdAt'],
  ['browser_flow_runs', 'createdAt'],
  ['flow_runs', 'createdAt'],
  ['batch_job_items', 'createdAt'],
  ['batch_jobs', 'completedAt'],
  ['ocr_job_items', 'createdAt'],
  ['vector_migration_logs', 'createdAt'],
  ['rag_reindex_runs', 'createdAt'],
  ['evaluation_runs', 'createdAt'],
  ['redteam_runs', 'createdAt'],
  ['redteam_run_attempts', 'createdAt'],
  ['analysis_runs', 'createdAt'],
  ['prescription_reports', 'createdAt'],
  ['alert_events', 'firedAt'],
  ['inference_server_metrics', 'createdAt'],
  ['gpu_fleet_events', 'createdAt'],
  ['usage_daily', 'day'],
  ['agent_tracing_daily', 'dayDate'],
  ['audit_logs', 'createdAt'],
  ['config_audit_logs', 'createdAt'],
  ['mcp_audit_logs', 'createdAt'],
  // Chat history (last activity) and memory past its store's TTL.
  ['agent_conversations', 'updatedAt'],
  ['memory_items', 'expiresAt'],
  // Enterprise collections (registered by the overlay); existence-guarded, so nothing happens in community.
  ['realtime_sessions', 'createdAt'],
  ['realtime_session_turns', 'createdAt'],
  ['sandbox_events', 'receivedAt'],
  ['sandbox_commands', 'issuedAt'],
  ['gpu_fleet_commands', 'issuedAt'],
  ['portal_audit', 'createdAt'],
  ['health_digest_runs', 'createdAt'],
  ['prompt_optimization_runs', 'createdAt'],
];

for (const [collection, field] of RETENTION_AGE_INDEXES) {
  const list = (TENANT_DB_INDEXES[collection] ??= []);
  const leads = list.some((def) => typeof def.key === 'object' && !Array.isArray(def.key) && Object.keys(def.key)[0] === field);
  if (!leads) list.push({ key: { [field]: 1 }, options: { name: `idx_retention_${field}` } });
}

function isNotConnected(error: unknown): boolean {
  return error instanceof Error && /not connected|MongoNotConnected/i.test(error.message);
}

/**
 * Builds one manifest index; when it is refused and the definition has a fallback, the same key with the fallback's
 * options. Throws the first refusal when there is no fallback or the fallback is refused too.
 */
async function createIndexDef(db: Db, coll: string, def: IndexDef): Promise<void> {
  try {
    await db.collection(coll).createIndex(def.key, def.options);
  } catch (error) {
    if (!def.fallback || isNotConnected(error)) throw error;
    try {
      await db.collection(coll).createIndex(def.key, def.fallback);
    } catch {
      throw error;
    }
    logger.warn('createIndex fell back', { coll, name: def.options.name, fallback: def.fallback.name, error: String(error) });
  }
}

async function applyIndexes(db: Db, manifest: Record<string, IndexDef[]>): Promise<void> {
  for (const [coll, defs] of Object.entries(manifest)) {
    for (const def of defs) {
      // createIndex is idempotent for an identical key+name; a pre-existing
      // index with the same name but different key throws — we swallow it so a
      // single bad spec can never wedge startup or a request.
      await createIndexDef(db, coll, def).catch((error) => {
        logger.warn('createIndex skipped', { coll, name: def.options.name, error: String(error) });
      });
    }
  }
}

function ensureOnce(memoKey: string, run: () => Promise<void>): Promise<void> {
  if (ensured.has(memoKey)) return Promise.resolve();
  return runDeduped(memoKey, run, () => {
    ensured.add(memoKey); // memoize only on success, so failures retry later
  });
}

function runDeduped(memoKey: string, run: () => Promise<void>, onSuccess: () => void): Promise<void> {
  let pending = inFlight.get(memoKey);
  if (!pending) {
    pending = run()
      .then(onSuccess)
      .catch((error) => {
        // A connection race (first touch before connect completes) is benign:
        // leave the key unmemoized so the next touch retries. Anything else is
        // worth a warning but must never reject into a fire-and-forget caller.
        if (!isNotConnected(error)) {
          logger.warn('ensureIndexes failed', { memoKey, error: String(error) });
        }
      })
      .finally(() => inFlight.delete(memoKey));
    inFlight.set(memoKey, pending);
  }
  return pending;
}

/**
 * Resolves once every index build this process has started (at connect, at a tenant's first bind, at a collection's
 * first write) has ended, and starts nothing. The builds are fire-and-forget, so a short-lived process (a script) that
 * disconnects when its work is done calls this first, or the client is closed under a build. Never rejects. It waits at
 * most `timeoutMs` (default 30 s): a build that does not end (an unreachable server) must not keep the script from
 * disconnecting. Returns whether every build ended.
 */
export async function settleIndexBuilds(timeoutMs = 30_000): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
    timer.unref?.();
  });
  const allEnded = (async () => {
    while (inFlight.size > 0) await Promise.allSettled([...inFlight.values()]);
    return 'ended' as const;
  })();
  try {
    return (await Promise.race([allEnded, timedOut])) === 'ended';
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Ensure control-plane indexes once per process. Call from connect(). */
export function ensureMainDbIndexes(db: Db, dbName: string): Promise<void> {
  return ensureOnce(`main:${dbName}`, () => applyIndexes(db, MAIN_DB_INDEXES));
}

/**
 * Ensure tenant indexes. Fire-and-forget from the tenant-bind path: the first
 * bind of a tenant DB in this process indexes every manifest collection that
 * exists; later binds re-check at most every TENANT_INDEX_RECHECK_MS and index
 * only the manifest collections that appeared since, so a collection created by
 * its first write (or a tenant created while the process runs) gets its indexes
 * without a restart. Once every manifest collection is indexed, nothing re-runs.
 */
export function ensureTenantDbIndexes(db: Db, dbName: string): Promise<void> {
  const memoKey = `tenant:${dbName}`;
  const pass = tenantPasses.get(memoKey);
  if (pass) {
    if (Date.now() - pass.checkedAt < TENANT_INDEX_RECHECK_MS) return Promise.resolve();
    if (Object.keys(TENANT_DB_INDEXES).every((coll) => pass.indexed.has(coll))) return Promise.resolve();
  }
  return runDeduped(
    memoKey,
    () => inPassSlot(async () => {
      const names = await db.listCollections({}, { nameOnly: true }).toArray();
      const existing = new Set(names.map((c) => c.name));
      const indexed = tenantPasses.get(memoKey)?.indexed ?? new Set<string>();
      // Existing collections only: never create empty collections.
      const pending = Object.fromEntries(
        Object.entries(TENANT_DB_INDEXES).filter(([coll]) => existing.has(coll) && !indexed.has(coll)),
      );
      await applyIndexes(db, pending);
      for (const coll of Object.keys(pending)) indexed.add(coll);
      tenantPasses.set(memoKey, { indexed, checkedAt: Date.now() });
    }),
    () => {},
  );
}

/**
 * Ensure the manifest's indexes of ONE tenant collection, once per tenant DB per
 * process, for a collection that its first write creates. The tenant pass above
 * skips a collection that does not exist yet and only looks again after
 * TENANT_INDEX_RECHECK_MS, so without this the first writes would land in a
 * bare collection (its unique indexes included) until that re-check. Call it
 * before that write: the indexes come from
 * the manifest itself, so the two paths can never disagree.
 *
 * Best-effort like the tenant pass: the returned promise never rejects and a
 * failure is logged. A required index that fails leaves the collection
 * un-memoised: the first write after TENANT_COLLECTION_RETRY_MS tries again
 * (the next write already, when the client was not connected yet).
 */
export function ensureTenantCollectionIndexes(db: Db, collection: string): Promise<void> {
  return ensureCollectionIndexes(db, TENANT_DB_INDEXES, 'tenant-collection', collection);
}

/**
 * ensureTenantCollectionIndexes for a control-plane collection of MAIN_DB_ON_WRITE_INDEXES: once per main DB per
 * process, best-effort, never rejects.
 */
export function ensureMainCollectionIndexes(db: Db, collection: string): Promise<void> {
  return ensureCollectionIndexes(db, MAIN_DB_ON_WRITE_INDEXES, 'main-collection', collection);
}

/** Tenant collections whose indexes requireTenantCollectionIndexes established (`<db>:<collection>`). */
const required = new Set<string>();
const requiredInFlight = new Map<string, Promise<void>>();

/**
 * ensureTenantCollectionIndexes for a collection whose reads and writes rely on a unique index being in place (a
 * claim that must succeed only once). Resolves once every required index of the collection exists (memoised per
 * tenant DB per process) and rejects while one is refused, on every call, so the caller fails closed instead of
 * running without the uniqueness it relies on. Best-effort indexes are logged, as elsewhere.
 */
export function requireTenantCollectionIndexes(db: Db, collection: string): Promise<void> {
  const defs = TENANT_DB_INDEXES[collection];
  if (!defs || defs.length === 0) return Promise.resolve();
  const memoKey = `${db.databaseName}:${collection}`;
  if (required.has(memoKey)) return Promise.resolve();
  let pending = requiredInFlight.get(memoKey);
  if (!pending) {
    pending = (async () => {
      for (const def of defs) {
        try {
          await createIndexDef(db, collection, def);
        } catch (error) {
          if (!def.bestEffort) throw error;
          logger.warn('createIndex skipped', { coll: collection, name: def.options.name, error: String(error) });
        }
      }
      required.add(memoKey);
    })().finally(() => requiredInFlight.delete(memoKey));
    requiredInFlight.set(memoKey, pending);
  }
  return pending;
}

function ensureCollectionIndexes(db: Db, manifest: Record<string, IndexDef[]>, scope: string, collection: string): Promise<void> {
  const defs = manifest[collection];
  if (!defs || defs.length === 0) return Promise.resolve();
  const memoKey = `${scope}:${db.databaseName}:${collection}`;
  const retryAt = collectionRetryAt.get(memoKey);
  if (retryAt !== undefined && Date.now() < retryAt) return Promise.resolve();
  return ensureOnce(memoKey, async () => {
    const failed: string[] = [];
    let onlyNotConnected = true;
    for (const def of defs) {
      try {
        await createIndexDef(db, collection, def);
      } catch (error) {
        if (def.bestEffort) {
          logger.warn('createIndex skipped', { coll: collection, name: def.options.name, error: String(error) });
        } else {
          failed.push(`${def.options.name ?? 'unnamed'}: ${String(error)}`);
          if (!isNotConnected(error)) onlyNotConnected = false;
        }
      }
    }
    if (failed.length === 0) {
      collectionRetryAt.delete(memoKey);
      return;
    }
    if (!onlyNotConnected) collectionRetryAt.set(memoKey, Date.now() + TENANT_COLLECTION_RETRY_MS);
    // Rejecting keeps the collection un-memoised (ensureOnce logs it once).
    throw new Error(`createIndex failed on ${collection}: ${failed.join('; ')}`);
  });
}

/** ensureTenantCollectionIndexes for several collections (one write path touching more than one). */
export async function ensureTenantCollectionsIndexes(db: Db, collections: readonly string[]): Promise<void> {
  await Promise.all(collections.map((collection) => ensureTenantCollectionIndexes(db, collection)));
}
