/**
 * Retention registry: every log-shaped collection the console writes, and what
 * happens to its rows as they age.
 *
 * Two kinds of entry, and every one has a default duration:
 *   - targets          the engine ages them out by class (engine.ts);
 *   - legacy targets   an older, working mechanism keeps doing it (agent run
 *                      reconciler, entity-metrics purge...); listed with its
 *                      default so the retention page shows every duration in
 *                      one place.
 * The coverage test (retention-registry-coverage.test.ts) fails when a new log
 * collection lands in neither: a delete method nobody calls is how
 * `rag_query_logs` grew without bound.
 *
 * Enterprise modules add their own entries through `registerRetentionTarget`
 * and `registerLegacyRetentionTarget` (overlay registry).
 */

import { getConfig } from '@/lib/core/config';
import type { DatabaseProvider } from '@/lib/database';
import type { RetentionFilter, RetentionRedactField, RetentionWhere } from '@/lib/database/provider/types';
import { AGENT_RUN_CALLBACK_MAX_ATTEMPTS } from '@/lib/services/agents/agentRunCallbackLimits';
import type { RetentionClassId } from './classes';
import { hasPendingCleanups, type ResumeOutcome } from './pendingCleanup';

const NOTHING_RESUMED: ResumeOutcome = { finished: 0, failed: 0 };

export interface RetentionPhase {
  class: RetentionClassId;
  action: 'delete' | 'redact';
  /** `redact` only: the content fields cleared. Empty when the phase only removes the target's files (`files.clearWith`). */
  fields?: RetentionRedactField[];
  /** A duration that is not policy-driven (destruction records). */
  fixedDays?: () => number;
  /**
   * The shortest duration this phase acts at, whatever the policy or a manual purge asks: a shorter class duration
   * applies to the other targets of the class, this one waits until then (the agent session event log, which a live
   * session resumes from).
   */
  minDays?: number;
  /**
   * Rows this phase alone requires, on top of the target's `guard` (two phases with the same fields can cover rows in
   * different states). Like a guard it can change while a row ages, so the phase never skips ahead with a watermark.
   */
  where?: RetentionWhere[];
}

/** Child rows deleted together with each batch of parent rows. */
export interface RetentionCascade {
  parentField: string;
  children: Array<{ collection: string; field: string }>;
}

export interface RetentionRemoveContext {
  db: DatabaseProvider;
  tenantDbName: string;
  tenantId: string;
  /** The filter that selected the ids: its age cut-off, project scope and guards. */
  filter: RetentionFilter;
}

/**
 * Rows deleted through their service, not by a bulk delete: the engine selects the ids of a batch of expired rows and
 * the service deletes each one with everything that belongs to it (objects in storage, vectors, derived copies), the
 * same way a user's delete does. Returns the rows deleted and the child rows that went with them.
 *
 * A row can change between its selection and its deletion (a turn starts, an expiry is renewed). Before it removes
 * anything, the remover claims each row with `db.retentionDeleteIfMatches(collection, ctx.filter, id)`, which deletes the
 * row only if it still matches, and skips a row it could not claim.
 *
 * What the cleanup of a claimed row needs is written down before the claim (./pendingCleanup.ts): a cleanup that fails
 * after the row is gone is finished by `resume`, which the engine calls at the start of every acting run, whether or
 * not the run plans an item of the target (engine.ts `resumeCleanups`). It goes through the records page by page until
 * `deadline`; one that fails again stays and does not stop the others.
 */
export interface RetentionRemover {
  remove(ids: string[], ctx: RetentionRemoveContext): Promise<{ deleted: number; cascaded: number }>;
  resume?(ctx: Omit<RetentionRemoveContext, 'filter'>, options: { pageSize: number; deadline: number }): Promise<ResumeOutcome>;
}

/** What a row's file pointer is; the remover (files.ts) knows how to find and check each kind. */
export type RetentionFileKind = 'browser-artifact' | 'ocr-original' | 'batch-output';

/**
 * A stored file a row points at (a screenshot, an uploaded original). The file
 * goes first and the pointer second: before the row is deleted, or before the
 * pointer is cleared by a redact phase. A file the row does not own (a file a
 * job only read) stays; only the pointer goes.
 */
export interface RetentionFileRef {
  /** The column holding the pointer. */
  field: string;
  kind: RetentionFileKind;
  /** Other columns the remover needs to find the file and its owner. */
  rowFields: string[];
  /** The redact phase of this class also removes the file and clears the pointer. Without it, the file goes with the row. */
  clearWith?: RetentionClassId;
}

export interface RetentionTarget {
  id: string;
  collection: string;
  edition: 'core' | 'enterprise';
  /** What the rows are, for the retention page. */
  label: string;
  timeField: string;
  /** Present when rows carry a project, so project overrides apply. */
  projectField?: string;
  /** Applied in order of the policy: deletes before redactions (fewer rows left to rewrite). */
  phases: RetentionPhase[];
  /**
   * Only rows matching all of these are touched (not a running job, an open incident, a rollup's marker). A guard is
   * about a row's state, which changes: a redaction under a guard never skips ahead with a watermark, so a row it left
   * alone is found again once the guard lets it through.
   */
  guard?: RetentionWhere[];
  cascade?: RetentionCascade;
  /** Delete phases go through this service instead of a bulk delete (and `cascade`). Not combined with `files`. */
  remove?: RetentionRemover;
  /** The stored file each row may point at. Not combined with `cascade`. */
  files?: RetentionFileRef;
  /** Further collections this entry accounts for (cascade children). */
  covers?: string[];
  /**
   * Targets with a content phase: the text and JSON fields that stay once the content is cleared (names, statuses,
   * codes, labels). Together with the content fields they account for every such column of the table: the field
   * coverage test fails on a new column that is in neither list. Ids, keys and timestamps (`id`, `…Id`, `…Key`,
   * `…At`) need no entry.
   */
  keeps?: string[];
  /**
   * The history rollup built from these rows after the fact (rollupCoverage.ts). Row deletes (with their cascade)
   * stop where the rollup's coverage stops, and wait altogether while it has none; redaction phases do not wait.
   */
  rolledUpInto?: string;
}

/**
 * The daily tracing rollup (sessions per project, agent, version, model, source, status and day), built by the
 * closed-day compactor (services/tracing/tracingDailyRollup.ts); its coverage reader is in ./builtinRollups.
 */
export const TRACING_DAILY_ROLLUP = 'agent_tracing_daily';

export interface LegacyRetentionTarget {
  id: string;
  collection: string;
  edition: 'core' | 'enterprise';
  label: string;
  class: RetentionClassId;
  /** What deletes the rows today. */
  managedBy: string;
  /** Where the duration is set. */
  setting: string;
  /** The default duration in days (the longest one when it can be set per record or per entity). */
  days: () => number;
  /**
   * The duration is set per entity (a gateway, an agent) and its sweep cuts it to the class cap in force
   * (src/lib/retention/planCaps.ts, `entity`).
   */
  entityCapped?: boolean;
  covers?: string[];
}

const NOT_RUNNING: RetentionWhere[] = [{ field: 'status', notIn: ['pending', 'queued', 'running'] }];

/** The agent session event log is kept at least this long whatever the content days (the default event TTL). */
export const SESSION_EVENT_MIN_DAYS = 30;

/** A finished agent run's content stays at least this long after its end (see the agent_runs target). */
export const AGENT_RUN_CONTENT_MIN_DAYS = 1;

const clear = (field: string): RetentionRedactField => ({ field, clearTo: 'null' });
/** For columns the SQLite schema declares NOT NULL. */
const blank = (field: string): RetentionRedactField => ({ field, clearTo: 'empty' });

/** A background run's input and output, and its callback secret (`agent_runs`). */
const AGENT_RUN_CONTENT: RetentionRedactField[] = [
  blank('userMessage'), clear('attachments'), clear('runtimeContext'), clear('result'), clear('errorMessage'),
  clear('metadata'), clear('variables'), clear('literalVariables'), clear('triggerData'), clear('callbackSecret'),
];

function contentAndTelemetry(fields: RetentionRedactField[]): RetentionPhase[] {
  return [
    { class: 'telemetry', action: 'delete' },
    { class: 'content', action: 'redact', fields },
  ];
}

const CORE_TARGETS: RetentionTarget[] = [
  {
    id: 'model_usage_logs', collection: 'model_usage_logs', edition: 'core',
    label: 'Model calls (prompt and response, tokens, cost)',
    timeField: 'createdAt', projectField: 'projectId',
    phases: contentAndTelemetry([clear('providerRequest'), clear('providerResponse')]),
    // `served` / `servedFor`: which device or fallback model answered (no prompt or response text).
    keeps: ['route', 'status', 'errorMessage', 'finishReason', 'pricingSnapshot', 'routing', 'actorType', 'channel', 'kbRestricted', 'served', 'servedFor'],
  },
  {
    id: 'guardrail_evaluation_logs', collection: 'guardrail_evaluation_logs', edition: 'core',
    label: 'Guardrail evaluations (the evaluated text, the findings\' messages)',
    timeField: 'createdAt', projectField: 'projectId',
    // A finding's message can quote the evaluated text (a webhook's reason, an LLM judge's explanation, a matched
    // word) and its `value` keeps a matched value's first characters; `message` is the first finding's message. The
    // findings go with the content and leave their shells (type, category, severity, action) for the history and its
    // counts (../shared/guardrailFindingShells).
    phases: contentAndTelemetry([
      clear('inputText'),
      clear('message'),
      { field: 'findings', clearTo: 'null', keepAs: { field: 'findingShells', derive: 'findingShells' } },
    ]),
    keeps: ['guardrailName', 'guardrailType', 'target', 'action', 'findingShells', 'source', 'actorType', 'hook', 'decision'],
  },
  {
    // Metadata of each PII API call: no text, value, output or vault is stored, so there is no content to clear.
    id: 'pii_scan_logs', collection: 'pii_scan_logs', edition: 'core',
    label: 'PII API calls (counts per category, no text)',
    timeField: 'createdAt', projectField: 'projectId',
    phases: [{ class: 'telemetry', action: 'delete' }],
  },
  {
    id: 'mcp_request_logs', collection: 'mcp_request_logs', edition: 'core',
    label: 'MCP tool calls (request and response bodies, error text)',
    timeField: 'createdAt', projectField: 'projectId',
    // The error text of a tool often repeats what the tool was given or answered.
    phases: contentAndTelemetry([clear('requestPayload'), clear('responsePayload'), clear('errorMessage')]),
    keeps: ['toolName', 'status', 'callerType', 'transport', 'sourceType', 'actorType'],
  },
  {
    id: 'tool_request_logs', collection: 'tool_request_logs', edition: 'core',
    label: 'Tool calls (request and response bodies, error text)',
    timeField: 'createdAt', projectField: 'projectId',
    phases: contentAndTelemetry([clear('requestPayload'), clear('responsePayload'), clear('errorMessage')]),
    keeps: ['actionName', 'status', 'callerType', 'actorType'],
  },
  {
    id: 'rag_query_logs', collection: 'rag_query_logs', edition: 'core',
    label: 'Knowledge Engine queries',
    timeField: 'createdAt', projectField: 'projectId',
    phases: contentAndTelemetry([blank('query')]),
    keeps: ['metadata', 'actorType'],
  },
  {
    id: 'reranker_run_logs', collection: 'reranker_run_logs', edition: 'core',
    label: 'Reranker runs',
    timeField: 'createdAt', projectField: 'projectId',
    phases: contentAndTelemetry([blank('query')]),
    keeps: ['strategy', 'status', 'errorMessage', 'source', 'metadata', 'actorType'],
  },
  {
    id: 'websearch_run_logs', collection: 'websearch_run_logs', edition: 'core',
    label: 'Web searches (query, answer, results)',
    timeField: 'createdAt', projectField: 'projectId',
    phases: contentAndTelemetry([blank('query'), clear('answer'), clear('results'), clear('metadata')]),
    keeps: ['driver', 'status', 'errorMessage', 'source', 'actorType'],
  },
  {
    id: 'vector_query_logs', collection: 'vector_query_logs', edition: 'core',
    label: 'Vector queries',
    timeField: 'timestamp', projectField: 'projectId',
    phases: [{ class: 'telemetry', action: 'delete' }],
  },
  {
    id: 'agent_tracing_sessions', collection: 'agent_tracing_sessions', edition: 'core',
    label: 'Agent traces (sessions and their events; deleted once the daily tracing rollup holds their day; the session\'s error text and client records)',
    timeField: 'createdAt', projectField: 'projectId',
    phases: [
      { class: 'trace', action: 'delete' },
      // The counters, status and timing stay (the trace); the error text and the client's agent and config records
      // go. `summary` holds the counters and `metadata` the report tags: both stay.
      { class: 'content', action: 'redact', fields: [clear('errors'), clear('config'), clear('agent')] },
    ],
    cascade: { parentField: 'sessionId', children: [{ collection: 'agent_tracing_events', field: 'sessionId' }] },
    covers: ['agent_tracing_events'],
    keeps: [
      'source', 'agentName', 'agentVersion', 'agentModel', 'metadata', 'summary', 'status', 'modelsUsed', 'toolsUsed',
      'eventCounts', 'metricsOutcome', 'actorType', 'kbRestricted',
    ],
    // Tracing dashboards and agent totals read past days from the daily rollup: a session (and its events) is
    // deleted only once that rollup holds its createdAt day (the compactor runs before each sweep).
    // Only the delete waits: the content of a held session and of its steps still expires with the content class.
    rolledUpInto: TRACING_DAILY_ROLLUP,
  },
  {
    // The trace stays, the content goes: a step older than the content days loses its prompts, tool payloads and
    // error details, and keeps its shells (kind, actor, tool, human decision) and error type, so the timeline
    // still reads. The step itself goes with its session (trace class, above).
    id: 'agent_tracing_events', collection: 'agent_tracing_events', edition: 'core',
    label: 'Agent trace steps (content)',
    timeField: 'createdAt', projectField: 'projectId',
    phases: [{
      class: 'content',
      action: 'redact',
      fields: [
        { field: 'sections', clearTo: 'null', keepAs: { field: 'sectionShells', derive: 'sectionShells' } },
        clear('metadata'),
        { field: 'error', clearTo: 'null', keepAs: { field: 'errorType', derive: 'errorType' } },
      ],
    }],
    keeps: [
      'type', 'label', 'timestamp', 'status', 'actor', 'actorName', 'actorRole', 'model', 'modelNames', 'toolName',
      'finishReason', 'sectionShells', 'errorType',
    ],
  },
  {
    id: 'agent_tracing_threads', collection: 'agent_tracing_threads', edition: 'core',
    label: 'Agent trace threads (rollups)',
    timeField: 'updatedAt', projectField: 'projectId',
    phases: [{ class: 'trace', action: 'delete' }],
  },
  {
    // A finished run loses its input and output at the content days: the message, attachments, answer, variables,
    // trigger payload, caller labels and error text, and its callback secret once no callback is owed. The run itself
    // (status, timing, actor, reason codes) stays until the agent run reconciler deletes it (legacy entry below). A
    // run that waits for an approval or a caller is left alone: it resumes from its input. A callback still owed
    // (pending, a caller waiting, or failed with retries left) is rebuilt from the stored result and signed with the
    // stored secret, so the run keeps both until the callback is delivered, answered or given up on.
    // The days count from the run's end (`completedAt`, set by every terminal write), never less than one, in a manual
    // purge too. A run that ends writes its terminal status first and reserves the callback that end owes (`pending`)
    // right after; until then the row still shows the previous event's callback state (a delivered `requires_action`
    // callback). The floor keeps such a row's content and secret far longer than that gap.
    id: 'agent_runs', collection: 'agent_runs', edition: 'core',
    label: 'Background agent runs (input, answer, variables, trigger payload)',
    timeField: 'completedAt', projectField: 'projectId',
    phases: [
      // No callback owed: none asked for, delivered, or answered.
      {
        class: 'content',
        action: 'redact',
        fields: AGENT_RUN_CONTENT,
        where: [{ field: 'callbackStatus', notIn: ['pending', 'waiting', 'failed'] }],
        minDays: AGENT_RUN_CONTENT_MIN_DAYS,
      },
      // A failed callback the reconciler no longer retries.
      {
        class: 'content',
        action: 'redact',
        fields: AGENT_RUN_CONTENT,
        where: [{ field: 'callbackStatus', in: ['failed'] }, { field: 'callbackAttempts', atLeast: AGENT_RUN_CALLBACK_MAX_ATTEMPTS }],
        minDays: AGENT_RUN_CONTENT_MIN_DAYS,
      },
    ],
    guard: [{ field: 'status', in: ['succeeded', 'failed', 'canceled'] }],
    keeps: [
      'mode', 'tenantDbName', 'idempotencyRequestHash', 'status', 'errorReason', 'stopReason', 'resumeActionIds',
      'callbackUrl', 'callbackStatus', 'actorType', 'runClass', 'channel', 'runTrigger', 'responseFormat',
      'resumeTrigger', 'lastRecoveryReason', 'notBefore',
    ],
  },
  {
    // Every field of a row is content (the session's messages, tool calls and results), so the row goes at the
    // content days, but never before SESSION_EVENT_MIN_DAYS: a live session resumes from this log. The TTL and the
    // agent run reconciler still delete it at AGENT_SESSION_EVENT_RETENTION_DAYS (legacy entry below).
    id: 'agent_session_events', collection: 'agent_session_events', edition: 'core',
    label: `Agent session event log (kept at least ${SESSION_EVENT_MIN_DAYS} days, so a live session can resume)`,
    timeField: 'createdAt', projectField: 'projectId',
    phases: [{ class: 'content', action: 'delete', minDays: SESSION_EVENT_MIN_DAYS }],
  },
  {
    id: 'browser_session_events', collection: 'browser_session_events', edition: 'core',
    label: 'Browser session steps (step data, visited URL, error text, screenshots and PDFs)',
    timeField: 'createdAt', projectField: 'projectId',
    phases: [
      { class: 'trace', action: 'delete' },
      { class: 'content', action: 'redact', fields: [clear('data'), clear('url'), clear('errorMessage')] },
    ],
    // `artifact` points at a stored file: it is cleared with that file (`files` below), never before it.
    keeps: ['type', 'status', 'selector', 'ref', 'artifact'],
    // A screenshot or PDF is page content: it goes with the content phase, and with the row at the latest.
    files: { field: 'artifact', kind: 'browser-artifact', rowFields: ['projectId'], clearWith: 'content' },
  },
  {
    id: 'browser_sessions', collection: 'browser_sessions', edition: 'core',
    label: 'Browser sessions (last screenshot, current page)',
    timeField: 'createdAt', projectField: 'projectId',
    phases: [
      { class: 'trace', action: 'delete' },
      { class: 'content', action: 'redact', fields: [clear('lastScreenshot'), clear('currentUrl'), clear('pageTitle')] },
    ],
    guard: [{ field: 'status', in: ['closed', 'errored', 'expired'] }],
    keeps: ['name', 'status', 'config', 'errorMessage', 'metadata', 'actorType', 'ownerNode', 'createdBy', 'updatedBy'],
  },
  {
    id: 'crawl_results', collection: 'crawl_results', edition: 'core',
    label: 'Crawled pages (page body)',
    timeField: 'createdAt', projectField: 'projectId',
    phases: [
      { class: 'jobs', action: 'delete' },
      { class: 'content', action: 'redact', fields: [clear('bodyMarkdown')] },
    ],
    keeps: ['url', 'parentUrl', 'type', 'contentType', 'title', 'description', 'engine', 'ragStatus', 'errorMessage'],
  },
  {
    // The run itself (counts, plan snapshot, error). Its pages are the crawl_results above, aged out on their own.
    id: 'crawl_jobs', collection: 'crawl_jobs', edition: 'core',
    label: 'Crawl runs',
    timeField: 'createdAt', projectField: 'projectId',
    phases: [{ class: 'jobs', action: 'delete' }],
    guard: NOT_RUNNING,
  },
  {
    id: 'browser_flow_runs', collection: 'browser_flow_runs', edition: 'core',
    label: 'Browser flow runs',
    timeField: 'createdAt', projectField: 'projectId',
    phases: [{ class: 'jobs', action: 'delete' }],
    guard: NOT_RUNNING,
  },
  {
    id: 'batch_job_items', collection: 'batch_job_items', edition: 'core',
    label: 'Batch API items (request and response bodies)',
    timeField: 'createdAt',
    phases: [
      { class: 'jobs', action: 'delete' },
      { class: 'content', action: 'redact', fields: [blank('requestBody'), clear('responseBody')] },
    ],
    guard: NOT_RUNNING,
    keeps: ['status', 'errorMessage', 'usage', 'finishReason'],
  },
  {
    // The job row stays (its counts and usage); the output JSONL it wrote is content.
    id: 'batch_jobs', collection: 'batch_jobs', edition: 'core',
    label: 'Batch API jobs (output file)',
    timeField: 'completedAt', projectField: 'projectId',
    phases: [{ class: 'content', action: 'redact', fields: [] }],
    guard: [{ field: 'status', in: ['completed'] }],
    files: { field: 'outputFile', kind: 'batch-output', rowFields: ['projectId'], clearWith: 'content' },
  },
  {
    id: 'ocr_job_items', collection: 'ocr_job_items', edition: 'core',
    label: 'OCR job items (extracted text, uploaded originals)',
    timeField: 'createdAt',
    phases: [
      { class: 'jobs', action: 'delete' },
      { class: 'content', action: 'redact', fields: [clear('result')] },
    ],
    guard: NOT_RUNNING,
    // `source` of an inline item holds the document itself (base64) and stays until the jobs class deletes the row:
    // it is NOT NULL and its readers expect a document reference, so clearing it needs its own tombstone (follow-up).
    keeps: ['source', 'fileName', 'status', 'usage', 'costCurrency', 'callbackStatus', 'errorMessage'],
    // The original uploaded with the job goes with its item; a bucket file the job only read stays.
    files: { field: 'source', kind: 'ocr-original', rowFields: ['jobId'] },
  },
  {
    id: 'vector_migration_logs', collection: 'vector_migration_logs', edition: 'core',
    label: 'Vector migration batches',
    timeField: 'createdAt', projectField: 'projectId',
    phases: [{ class: 'jobs', action: 'delete' }],
  },
  {
    id: 'rag_reindex_runs', collection: 'rag_reindex_runs', edition: 'core',
    label: 'Knowledge Engine re-index runs',
    timeField: 'createdAt', projectField: 'projectId',
    phases: [{ class: 'jobs', action: 'delete' }],
    guard: NOT_RUNNING,
  },
  {
    id: 'evaluation_runs', collection: 'evaluation_runs', edition: 'core',
    label: 'Evaluation runs and their results',
    timeField: 'createdAt', projectField: 'projectId',
    phases: [{ class: 'results', action: 'delete' }],
    guard: NOT_RUNNING,
  },
  {
    id: 'redteam_runs', collection: 'redteam_runs', edition: 'core',
    label: 'Red-team runs and their attempts',
    timeField: 'createdAt', projectField: 'projectId',
    phases: [{ class: 'results', action: 'delete' }],
    guard: NOT_RUNNING,
  },
  {
    id: 'redteam_run_attempts', collection: 'redteam_run_attempts', edition: 'core',
    label: 'Red-team run attempts',
    timeField: 'createdAt', projectField: 'projectId',
    phases: [{ class: 'results', action: 'delete' }],
  },
  {
    id: 'analysis_runs', collection: 'analysis_runs', edition: 'core',
    label: 'Analysis runs and their results',
    timeField: 'createdAt', projectField: 'projectId',
    phases: [{ class: 'results', action: 'delete' }],
    guard: NOT_RUNNING,
  },
  {
    id: 'prescription_reports', collection: 'prescription_reports', edition: 'core',
    label: 'Cost prescription reports',
    timeField: 'createdAt', projectField: 'projectId',
    phases: [{ class: 'results', action: 'delete' }],
    guard: NOT_RUNNING,
  },
  {
    id: 'alert_events', collection: 'alert_events', edition: 'core',
    label: 'Resolved alerts',
    timeField: 'firedAt', projectField: 'projectId',
    phases: [{ class: 'alerts', action: 'delete' }],
    guard: [{ field: 'status', in: ['resolved'] }],
  },
  {
    id: 'incidents', collection: 'incidents', edition: 'core',
    label: 'Resolved and closed incidents',
    timeField: 'firedAt', projectField: 'projectId',
    phases: [{ class: 'alerts', action: 'delete' }],
    guard: [{ field: 'status', in: ['resolved', 'closed'] }],
  },
  {
    id: 'inference_server_metrics', collection: 'inference_server_metrics', edition: 'core',
    label: 'Inference server metrics',
    timeField: 'createdAt',
    phases: [{ class: 'metrics', action: 'delete' }],
  },
  {
    id: 'gpu_fleet_events', collection: 'gpu_fleet_events', edition: 'core',
    label: 'Device Center events',
    timeField: 'createdAt',
    phases: [{ class: 'metrics', action: 'delete' }],
  },
  {
    id: 'usage_daily', collection: 'usage_daily', edition: 'core',
    label: 'Daily usage totals',
    timeField: 'day', projectField: 'projectId',
    phases: [{ class: 'usage', action: 'delete' }],
  },
  {
    id: TRACING_DAILY_ROLLUP, collection: 'agent_tracing_daily', edition: 'core',
    label: 'Daily tracing totals (sessions per agent, model, tool and day)',
    timeField: 'dayDate', projectField: 'projectId',
    phases: [{ class: 'usage', action: 'delete' }],
    // The 'day' markers are the rollup's coverage (how far the compactor got), not totals: retention never deletes
    // them (one row a day). Deleted with the totals, the coverage would go back to none, so the compactor would start
    // over at the oldest session and the trace deletes it waits for would never come.
    guard: [{ field: 'kind', notIn: ['day'] }],
  },
  {
    id: 'audit_logs', collection: 'audit_logs', edition: 'core',
    label: 'Audit log',
    timeField: 'createdAt', projectField: 'projectId',
    phases: [{ class: 'audit', action: 'delete' }],
    // Destruction records have their own, longer duration (below).
    guard: [{ field: 'service', notIn: ['retention'] }],
  },
  {
    id: 'retention_records', collection: 'audit_logs', edition: 'core',
    label: 'Destruction records (what retention deleted)',
    timeField: 'createdAt',
    phases: [{ class: 'audit', action: 'delete', fixedDays: () => getConfig().retention.recordsDays }],
    guard: [{ field: 'service', in: ['retention'] }],
  },
  {
    id: 'config_audit_logs', collection: 'config_audit_logs', edition: 'core',
    label: 'Config change log',
    timeField: 'createdAt', projectField: 'projectId',
    phases: [{ class: 'audit', action: 'delete' }],
  },
  {
    id: 'mcp_audit_logs', collection: 'mcp_audit_logs', edition: 'core',
    label: 'MCP server change log',
    timeField: 'createdAt', projectField: 'projectId',
    phases: [{ class: 'audit', action: 'delete' }],
  },
  {
    // Chat history: agent sessions, Portal chats included. Kept until the user deletes it unless the tenant sets
    // `conversations` days, counted from the last activity. A conversation goes the way a user's delete takes it: its
    // state, event log, approvals, feedback, files, sandbox, room records, session memory and analysis results with it
    // (agentConversations.ts `deleteConversation`). Never while a turn is running: the row is claimed first, and only
    // while it is still idle and past the cut-off, so a turn that started after the selection keeps it.
    id: 'agent_conversations', collection: 'agent_conversations', edition: 'core',
    label: 'Agent conversations (chat history)',
    timeField: 'updatedAt', projectField: 'projectId',
    phases: [{ class: 'conversations', action: 'delete' }],
    guard: [{ field: 'runtimeStatus', notIn: ['running'] }],
    remove: {
      async remove(ids, ctx) {
        const { deleteConversation } = await import('@/lib/services/agents/agentConversations');
        let deleted = 0;
        for (const id of ids) {
          const claim = (db: DatabaseProvider) => db.retentionDeleteIfMatches('agent_conversations', ctx.filter, id);
          if (await deleteConversation(ctx.tenantDbName, id, { claim })) deleted += 1;
        }
        return { deleted, cascaded: 0 };
      },
      async resume(ctx, options) {
        if (!(await hasPendingCleanups(ctx.db, 'agent_conversations'))) return NOTHING_RESUMED;
        const { resumeConversationCleanups } = await import('@/lib/services/agents/agentConversations');
        return resumeConversationCleanups(ctx.tenantDbName, options);
      },
    },
    covers: ['agent_conversation_messages', 'agent_conversation_states', 'agent_message_feedback', 'agent_pending_actions'],
  },
  {
    // A memory store's `ttlDays` used to only hide an item once it expired; the item and its vector stayed. Past its
    // `expiresAt` it is now deleted, vector included (memoryService.ts `deleteMemoryItemsById`). Only while it is still
    // expired: an item whose expiry was renewed after the selection stays, with its vector.
    id: 'memory_items', collection: 'memory_items', edition: 'core',
    label: 'Memory items past their store\'s TTL',
    timeField: 'expiresAt', projectField: 'projectId',
    phases: [{ class: 'conversations', action: 'delete', fixedDays: () => 0 }],
    remove: {
      async remove(ids, ctx) {
        const { deleteMemoryItemsById } = await import('@/lib/services/memory/memoryService');
        const claim = (db: DatabaseProvider, id: string) => db.retentionDeleteIfMatches('memory_items', ctx.filter, id);
        return { deleted: await deleteMemoryItemsById(ctx.tenantDbName, ctx.tenantId, ids, claim), cascaded: 0 };
      },
      async resume(ctx, options) {
        if (!(await hasPendingCleanups(ctx.db, 'memory_items'))) return NOTHING_RESUMED;
        const { resumeMemoryVectorCleanups } = await import('@/lib/services/memory/memoryService');
        return resumeMemoryVectorCleanups(ctx.tenantDbName, ctx.tenantId, options);
      },
    },
  },
];

const CORE_LEGACY_TARGETS: LegacyRetentionTarget[] = [
  {
    id: 'agent_runs', collection: 'agent_runs', edition: 'core', label: 'Background agent runs', class: 'jobs',
    managedBy: 'Agent run reconciler', setting: 'AGENT_RUN_RETENTION_DAYS', days: () => getConfig().agent.runRetentionDays,
  },
  {
    id: 'agent_reminder_series', collection: 'agent_reminder_series', edition: 'core', label: 'Repeating reminders (ended or paused)', class: 'jobs',
    managedBy: 'Agent run reconciler', setting: 'AGENT_RUN_RETENTION_DAYS', days: () => getConfig().agent.runRetentionDays,
  },
  {
    id: 'agent_session_events', collection: 'agent_session_events', edition: 'core', label: 'Agent session event log', class: 'trace',
    managedBy: 'TTL index + agent run reconciler', setting: 'AGENT_SESSION_EVENT_RETENTION_DAYS',
    days: () => getConfig().agent.sessionEventRetentionDays,
  },
  {
    id: 'webhook_deliveries', collection: 'webhook_deliveries', edition: 'core', label: 'Outgoing webhook deliveries', class: 'delivery',
    managedBy: 'Agent run reconciler', setting: 'WEBHOOK_DELIVERY_RETENTION_DAYS', days: () => getConfig().webhooks.deliveryRetentionDays,
  },
  {
    id: 'agent_trigger_deliveries', collection: 'agent_trigger_deliveries', edition: 'core', label: 'Incoming trigger webhooks', class: 'delivery',
    managedBy: 'Agent run reconciler', setting: 'Built in', days: () => 7,
  },
  {
    id: 'alert_deliveries', collection: 'alert_deliveries', edition: 'core', label: 'Alert notification attempts', class: 'delivery',
    managedBy: 'Alert delivery log', setting: 'Built in', days: () => 30,
  },
  {
    id: 'scheduler_claims', collection: 'scheduler_claims', edition: 'core', label: 'Scheduler claims', class: 'delivery',
    managedBy: 'Agent run reconciler', setting: 'Built in (expiry stored on each claim)', days: () => 7,
  },
  {
    id: 'entity_metrics', collection: 'entity_metrics', edition: 'core', label: 'Entity health buckets', class: 'metrics',
    managedBy: 'TTL index + entity metrics rollup', setting: 'ENTITY_METRICS_RETENTION_DAYS',
    days: () => getConfig().health.entityMetricsRetentionDays,
  },
  {
    id: 'session_files', collection: 'files', edition: 'core', label: 'Agent session files', class: 'jobs',
    managedBy: 'Agent run reconciler', setting: 'Each agent\'s attachments.retentionDays', days: () => 30,
    entityCapped: true,
  },
  {
    // Main database; pruned by the event writer (RETENTION_MS in src/lib/limits/events.ts).
    id: 'plan_limit_events', collection: 'plan_limit_events', edition: 'core', label: 'Plan limit refusals and warnings', class: 'usage',
    managedBy: 'Plan limit event writer', setting: 'Built in', days: () => 90,
  },
];

const extraTargets: RetentionTarget[] = [];
const extraLegacy: LegacyRetentionTarget[] = [];

/** Adds an engine-managed target (enterprise modules). Registering the same id again is ignored. */
export function registerRetentionTarget(target: RetentionTarget): void {
  if (getRetentionTargets().some((t) => t.id === target.id)) return;
  extraTargets.push(target);
}

/** Lists a collection whose rows another mechanism ages out (enterprise modules). */
export function registerLegacyRetentionTarget(target: LegacyRetentionTarget): void {
  if (getLegacyRetentionTargets().some((t) => t.id === target.id)) return;
  extraLegacy.push(target);
}

export function getRetentionTargets(): RetentionTarget[] {
  return [...CORE_TARGETS, ...extraTargets];
}

export function getLegacyRetentionTargets(): LegacyRetentionTarget[] {
  return [...CORE_LEGACY_TARGETS, ...extraLegacy];
}

/** The classes at least one engine target uses: the ones a tenant policy can change. */
export function policyDrivenClasses(): Set<RetentionClassId> {
  const classes = new Set<RetentionClassId>();
  for (const target of getRetentionTargets()) {
    for (const phase of target.phases) {
      if (!phase.fixedDays) classes.add(phase.class);
    }
  }
  return classes;
}
