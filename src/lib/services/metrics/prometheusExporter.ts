/**
 * Prometheus Metrics Exporter
 *
 * Collects item-based metrics from all modules for a tenant and renders
 * them in the Prometheus text exposition format (version 0.0.4).
 *
 * Reference: https://prometheus.io/docs/instrumenting/exposition_formats/
 */

import { getTenantDatabase, type DatabaseProvider } from '@/lib/database';
import { RETENTION_CLASS_IDS, type RetentionClassId } from '@/lib/retention/classes';
import { getLastSweep, type SweepSummary } from '@/lib/retention/scheduler';
import { getRetentionTargets, policyDrivenClasses } from '@/lib/retention/targets';

// ── Prometheus text format helpers ─────────────────────────────────────────

type Labels = Record<string, string>;

interface MetricSample {
  labels?: Labels;
  value: number;
}

interface MetricFamily {
  name: string;
  help: string;
  type: 'counter' | 'gauge';
  samples: MetricSample[];
}

function labelStr(labels?: Labels): string {
  if (!labels || Object.keys(labels).length === 0) return '';
  const pairs = Object.entries(labels)
    .map(([k, v]) => `${k}="${escapeLabelValue(v)}"`)
    .join(',');
  return `{${pairs}}`;
}

function escapeLabelValue(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function renderFamily(family: MetricFamily): string {
  const lines: string[] = [
    `# HELP ${family.name} ${family.help}`,
    `# TYPE ${family.name} ${family.type}`,
  ];
  for (const s of family.samples) {
    lines.push(`${family.name}${labelStr(s.labels)} ${s.value}`);
  }
  return lines.join('\n');
}

function renderFamilies(families: MetricFamily[]): string {
  return families.map(renderFamily).join('\n\n') + '\n';
}

// ── Entity health windows ───────────────────────────────────────────────────

/** Window every health gauge covers; named in each help text and metric name. */
const HEALTH_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Scrapes are typically 15-60 s apart; one grouped read per tenant per TTL. */
const HEALTH_CACHE_TTL_MS = 45_000;
const HEALTH_CACHE_MAX_TENANTS = 200;

const healthCache = new Map<string, { expiresAt: number; families: MetricFamily[] }>();
const healthInflight = new Map<string, Promise<MetricFamily[]>>();

/** Test hook: the cache is module-level state. */
export function __resetPrometheusHealthCacheForTests(): void {
  healthCache.clear();
  healthInflight.clear();
}

async function buildHealthWindowFamilies(
  tenantId: string,
  db: DatabaseProvider,
): Promise<MetricFamily[]> {
  const toMs = Date.now();
  const fromMs = toMs - HEALTH_WINDOW_MS;
  const families: MetricFamily[] = [];

  // Entity health rollup, tenant-wide (every project). Two grouped reads
  // regardless of how many entities exist. The tracing session gauges come from
  // the agent rows of the same rollup: the tracing sessions collection has no
  // tenant-wide time index, so aggregating it here scanned every session.
  try {
    const [byType, agents] = await Promise.all([
      db.aggregateEntityMetrics({ tenantId, fromMs, toMs, groupBy: ['entityType'] }),
      db.aggregateEntityMetrics({
        tenantId,
        entityType: 'agent',
        fromMs,
        toMs,
        groupBy: ['entityKey'],
      }),
    ]);
    const agentTotals = byType.find((row) => row.entityType === 'agent');
    const finished = agentTotals?.requests ?? 0;
    const failed = agentTotals?.errors ?? 0;
    const abandoned = agentTotals?.abandoned ?? 0;
    families.push(
      {
        name: 'console_tracing_sessions_total',
        help: 'Number of finished agent tracing sessions per status in the last 24 hours (running sessions are not counted until they end).',
        type: 'gauge',
        samples: [
          { labels: { status: 'success' }, value: Math.max(finished - failed - abandoned, 0) },
          { labels: { status: 'error' }, value: Math.max(failed, 0) },
          { labels: { status: 'abandoned' }, value: Math.max(abandoned, 0) },
        ],
      },
      // Renamed from console_tracing_{input,output}_tokens_total: these are
      // 24h window gauges, not monotonic counters, so the _total suffix misled
      // rate() queries. Dashboards on the old names need updating.
      {
        name: 'console_tracing_input_tokens_24h',
        help: 'Input tokens across agent tracing sessions finished in the last 24 hours.',
        type: 'gauge',
        samples: [{ value: agentTotals?.inputTokens ?? 0 }],
      },
      {
        name: 'console_tracing_output_tokens_24h',
        help: 'Output tokens across agent tracing sessions finished in the last 24 hours.',
        type: 'gauge',
        samples: [{ value: agentTotals?.outputTokens ?? 0 }],
      },
      // Counts distinct agents from the entity rollup, so hosted agents are
      // included alongside externally traced ones.
      {
        name: 'console_tracing_agents_total',
        help: 'Number of distinct agents with at least one session in the last 24 hours.',
        type: 'gauge',
        samples: [{ value: agents.filter((row) => row.requests > 0).length }],
      },
      {
        name: 'console_entity_requests_24h',
        help: 'Requests per entity type (agent, model, tool, mcp, kb) in the last 24 hours. MCP counts include composite member hops.',
        type: 'gauge',
        samples: byType
          .filter((row) => row.entityType)
          .map((row) => ({ labels: { entity_type: String(row.entityType) }, value: row.requests })),
      },
      {
        name: 'console_entity_errors_24h',
        help: 'Failed requests per entity type (agent, model, tool, mcp, kb) in the last 24 hours. MCP counts include composite member hops.',
        type: 'gauge',
        samples: byType
          .filter((row) => row.entityType)
          .map((row) => ({ labels: { entity_type: String(row.entityType) }, value: row.errors })),
      },
    );
  } catch {
    // non-fatal
  }

  return families;
}

/** Per-tenant cached (45 s) so a tight scrape interval does not re-aggregate. */
async function collectHealthWindowFamilies(
  tenantDbName: string,
  tenantId: string,
  db: DatabaseProvider,
): Promise<MetricFamily[]> {
  const cacheKey = `${tenantDbName}|${tenantId}`;
  const now = Date.now();
  const cached = healthCache.get(cacheKey);
  if (cached && cached.expiresAt > now) return cached.families;
  const inflight = healthInflight.get(cacheKey);
  if (inflight) return inflight;

  const promise = buildHealthWindowFamilies(tenantId, db)
    .then((families) => {
      if (healthCache.size >= HEALTH_CACHE_MAX_TENANTS) {
        const oldest = healthCache.keys().next().value;
        if (oldest !== undefined) healthCache.delete(oldest);
      }
      healthCache.set(cacheKey, { expiresAt: Date.now() + HEALTH_CACHE_TTL_MS, families });
      return families;
    })
    .finally(() => {
      healthInflight.delete(cacheKey);
    });
  healthInflight.set(cacheKey, promise);
  return promise;
}

// ── Retention ───────────────────────────────────────────────────────────────

/**
 * The tenant's last scheduled retention sweep (slice), from the cache: when it ran, what it removed per class, what
 * the classes not enforced would remove (the backlog enforcing them would clear) and which classes are enforced.
 */
export function retentionFamilies(sweep: SweepSummary): MetricFamily[] {
  // Every class/action the engine runs, in both modes, zero included: a backlog that drains to zero reads 0, not
  // a missing series.
  const combos = new Map<string, { cls: RetentionClassId; action: 'delete' | 'redact' }>();
  for (const target of getRetentionTargets()) {
    for (const phase of target.phases) combos.set(`${phase.class}:${phase.action}`, { cls: phase.class, action: phase.action });
  }
  const rows: MetricSample[] = [];
  for (const id of RETENTION_CLASS_IDS) {
    for (const action of ['delete', 'redact'] as const) {
      if (!combos.has(`${id}:${action}`)) continue;
      const totals = sweep.byClass?.[id];
      const enforcedRows = action === 'delete' ? totals?.deleted : totals?.redacted;
      const dryRows = action === 'delete' ? totals?.wouldDelete : totals?.wouldRedact;
      rows.push({ labels: { class: id, action, mode: 'enforced' }, value: enforcedRows ?? 0 });
      rows.push({ labels: { class: id, action, mode: 'dry_run' }, value: dryRows ?? 0 });
    }
  }
  const editable = policyDrivenClasses();
  const enforced = sweep.enforced === 'all' ? null : new Set(sweep.enforced ?? []);
  return [
    {
      name: 'console_retention_last_sweep_timestamp_seconds',
      help: 'When the last scheduled retention sweep (slice) ran, Unix seconds.',
      type: 'gauge',
      samples: [{ value: Math.floor(Date.parse(sweep.at) / 1000) }],
    },
    {
      name: 'console_retention_last_sweep_done',
      help: 'Whether the last sweep slice finished every item (0 = it continues in another slice).',
      type: 'gauge',
      samples: [{ value: sweep.done ? 1 : 0 }],
    },
    {
      name: 'console_retention_last_sweep_rows',
      help: 'Rows the last sweep slice deleted or redacted (mode="enforced"), or would have for a class not enforced (mode="dry_run").',
      type: 'gauge',
      samples: rows,
    },
    {
      name: 'console_retention_last_sweep_errors',
      help: 'Items of the last sweep slice that failed.',
      type: 'gauge',
      samples: [{ value: sweep.errors }],
    },
    {
      name: 'console_retention_class_enforced',
      help: 'Whether scheduled sweeps act on a retention class for this tenant (0 = they only count).',
      type: 'gauge',
      samples: RETENTION_CLASS_IDS.filter((id) => editable.has(id)).map((id) => ({
        labels: { class: id },
        value: enforced === null || enforced.has(id) ? 1 : 0,
      })),
    },
  ];
}

// ── Metrics collection ──────────────────────────────────────────────────────

export async function collectPrometheusMetrics(
  tenantDbName: string,
  tenantId: string,
): Promise<string> {
  const db = await getTenantDatabase(tenantDbName);
  const families: MetricFamily[] = [];

  // ── Projects ──────────────────────────────────────────────────────────
  try {
    const projects = await db.listProjects(tenantId);
    families.push({
      name: 'console_projects_total',
      help: 'Total number of projects for this tenant.',
      type: 'gauge',
      samples: [{ value: projects.length }],
    });
  } catch {
    // non-fatal
  }

  // ── Users ─────────────────────────────────────────────────────────────
  try {
    const users = await db.listUsers();
    const byRole: Record<string, number> = {};
    for (const u of users) {
      byRole[u.role] = (byRole[u.role] ?? 0) + 1;
    }
    families.push({
      name: 'console_users_total',
      help: 'Total number of users per role.',
      type: 'gauge',
      samples: Object.entries(byRole).map(([role, count]) => ({
        labels: { role },
        value: count,
      })),
    });
  } catch {
    // non-fatal
  }

  // ── API Tokens ────────────────────────────────────────────────────────
  try {
    const tokens = await db.listTenantApiTokens(tenantId);
    families.push({
      name: 'console_api_tokens_total',
      help: 'Total number of API tokens for this tenant.',
      type: 'gauge',
      samples: [{ value: tokens.length }],
    });
  } catch {
    // non-fatal
  }

  // ── Models ────────────────────────────────────────────────────────────
  try {
    const models = await db.listModels();
    const byCat: Record<string, number> = {};
    for (const m of models) {
      byCat[m.category] = (byCat[m.category] ?? 0) + 1;
    }
    families.push({
      name: 'console_models_total',
      help: 'Total number of configured models per category.',
      type: 'gauge',
      samples: Object.entries(byCat).map(([category, count]) => ({
        labels: { category },
        value: count,
      })),
    });

    // Per-model usage aggregates (last 30 days)
    const from = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const requestSamples: MetricSample[] = [];
    const inputTokenSamples: MetricSample[] = [];
    const outputTokenSamples: MetricSample[] = [];
    const cachedTokenSamples: MetricSample[] = [];
    const latencySamples: MetricSample[] = [];
    const costSamples: MetricSample[] = [];
    const errorSamples: MetricSample[] = [];

    for (const model of models) {
      try {
        const agg = await db.aggregateModelUsage(model.key, { from });
        requestSamples.push({
          labels: { model: model.key },
          value: agg.totalCalls,
        });
        inputTokenSamples.push({
          labels: { model: model.key },
          value: agg.totalInputTokens,
        });
        outputTokenSamples.push({
          labels: { model: model.key },
          value: agg.totalOutputTokens,
        });
        cachedTokenSamples.push({
          labels: { model: model.key },
          value: agg.totalCachedInputTokens,
        });
        if (agg.avgLatencyMs !== null) {
          latencySamples.push({
            labels: { model: model.key },
            value: agg.avgLatencyMs / 1000,
          });
        }
        if (agg.costSummary?.totalCost !== undefined) {
          costSamples.push({
            labels: { model: model.key, currency: agg.costSummary.currency ?? 'USD' },
            value: agg.costSummary.totalCost,
          });
        }
        errorSamples.push({
          labels: { model: model.key },
          value: agg.errorCalls,
        });
      } catch {
        // skip model on error
      }
    }

    if (requestSamples.length > 0) {
      families.push({
        name: 'console_model_requests_total',
        help: 'Total number of model API requests in the last 30 days per model.',
        type: 'counter',
        samples: requestSamples,
      });
    }
    if (inputTokenSamples.length > 0) {
      families.push({
        name: 'console_model_input_tokens_total',
        help: 'Total input tokens consumed in the last 30 days per model.',
        type: 'counter',
        samples: inputTokenSamples,
      });
    }
    if (outputTokenSamples.length > 0) {
      families.push({
        name: 'console_model_output_tokens_total',
        help: 'Total output tokens generated in the last 30 days per model.',
        type: 'counter',
        samples: outputTokenSamples,
      });
    }
    if (cachedTokenSamples.length > 0) {
      families.push({
        name: 'console_model_cached_tokens_total',
        help: 'Total cached input tokens in the last 30 days per model.',
        type: 'counter',
        samples: cachedTokenSamples,
      });
    }
    if (latencySamples.length > 0) {
      families.push({
        name: 'console_model_avg_latency_seconds',
        help: 'Average model request latency in seconds over the last 30 days.',
        type: 'gauge',
        samples: latencySamples,
      });
    }
    if (costSamples.length > 0) {
      families.push({
        name: 'console_model_cost_total',
        help: 'Total estimated cost in the last 30 days per model.',
        type: 'counter',
        samples: costSamples,
      });
    }
    if (errorSamples.length > 0) {
      families.push({
        name: 'console_model_errors_total',
        help: 'Total number of failed model requests in the last 30 days per model.',
        type: 'counter',
        samples: errorSamples,
      });
    }
  } catch {
    // non-fatal
  }

  // ── Providers ─────────────────────────────────────────────────────────
  try {
    const providers = await db.listProviders(tenantId);
    const key = (type: string, status: string) => `${type}__${status}`;
    const byTypeStatus: Record<string, number> = {};
    for (const p of providers) {
      const k = key(p.type, p.status);
      byTypeStatus[k] = (byTypeStatus[k] ?? 0) + 1;
    }
    families.push({
      name: 'console_providers_total',
      help: 'Total number of configured providers per type and status.',
      type: 'gauge',
      samples: Object.entries(byTypeStatus).map(([k, count]) => {
        const [type, status] = k.split('__');
        return { labels: { type, status }, value: count };
      }),
    });
  } catch {
    // non-fatal
  }

  // ── Vector Indexes ────────────────────────────────────────────────────
  try {
    const indexes = await db.listVectorIndexes();
    families.push({
      name: 'console_vector_indexes_total',
      help: 'Total number of vector indexes per provider.',
      type: 'gauge',
      samples: (() => {
        const byProvider: Record<string, number> = {};
        for (const idx of indexes) {
          byProvider[idx.providerKey] = (byProvider[idx.providerKey] ?? 0) + 1;
        }
        return Object.entries(byProvider).map(([provider_key, count]) => ({
          labels: { provider_key },
          value: count,
        }));
      })(),
    });
  } catch {
    // non-fatal
  }

  // ── Files ─────────────────────────────────────────────────────────────
  try {
    const [fileCount, fileBytes] = await Promise.all([
      db.countFileRecords(),
      db.sumFileRecordBytes(),
    ]);
    families.push(
      {
        name: 'console_files_total',
        help: 'Total number of file records stored.',
        type: 'gauge',
        samples: [{ value: fileCount }],
      },
      {
        name: 'console_files_bytes_total',
        help: 'Total bytes of files stored.',
        type: 'gauge',
        samples: [{ value: fileBytes }],
      },
    );
  } catch {
    // non-fatal
  }

  // ── Agent tracing + entity health (last 24h windows) ────────────────
  try {
    families.push(...(await collectHealthWindowFamilies(tenantDbName, tenantId, db)));
  } catch {
    // non-fatal
  }

  // ── Guardrails ────────────────────────────────────────────────────────
  try {
    const guardrails = await db.listGuardrails();
    const byEnabledType: Record<string, number> = {};
    for (const g of guardrails) {
      const k = `${g.type}__${g.enabled ? 'true' : 'false'}`;
      byEnabledType[k] = (byEnabledType[k] ?? 0) + 1;
    }
    families.push({
      name: 'console_guardrails_total',
      help: 'Total number of guardrails per type and enabled state.',
      type: 'gauge',
      samples: Object.entries(byEnabledType).map(([k, count]) => {
        const [type, enabled] = k.split('__');
        return { labels: { type, enabled }, value: count };
      }),
    });

    // Per-guardrail evaluation stats (last 30 days)
    const from = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const evalTotalSamples: MetricSample[] = [];
    const evalPassedSamples: MetricSample[] = [];
    const evalFailedSamples: MetricSample[] = [];

    for (const g of guardrails) {
      try {
        const agg = await db.aggregateGuardrailEvaluations(String(g._id), { from });
        evalTotalSamples.push({ labels: { guardrail: g.key }, value: agg.totalEvaluations });
        evalPassedSamples.push({ labels: { guardrail: g.key }, value: agg.passedCount });
        evalFailedSamples.push({ labels: { guardrail: g.key }, value: agg.failedCount });
      } catch {
        // skip
      }
    }

    if (evalTotalSamples.length > 0) {
      families.push(
        {
          name: 'console_guardrail_evaluations_total',
          help: 'Total guardrail evaluations in the last 30 days per guardrail.',
          type: 'counter',
          samples: evalTotalSamples,
        },
        {
          name: 'console_guardrail_evaluations_passed_total',
          help: 'Guardrail evaluations that passed in the last 30 days per guardrail.',
          type: 'counter',
          samples: evalPassedSamples,
        },
        {
          name: 'console_guardrail_evaluations_failed_total',
          help: 'Guardrail evaluations that failed in the last 30 days per guardrail.',
          type: 'counter',
          samples: evalFailedSamples,
        },
      );
    }
  } catch {
    // non-fatal
  }

  // ── Inference Servers ─────────────────────────────────────────────────
  try {
    const servers = await db.listInferenceServers(tenantId);
    const byStatus: Record<string, number> = {};
    for (const s of servers) {
      byStatus[s.status] = (byStatus[s.status] ?? 0) + 1;
    }
    families.push({
      name: 'console_inference_servers_total',
      help: 'Total number of inference servers per status.',
      type: 'gauge',
      samples: Object.entries(byStatus).map(([status, count]) => ({
        labels: { status },
        value: count,
      })),
    });

    // Latest metrics per server
    const gpuSamples: MetricSample[] = [];
    const cpuSamples: MetricSample[] = [];
    const runningReqSamples: MetricSample[] = [];
    const waitingReqSamples: MetricSample[] = [];
    const promptThroughputSamples: MetricSample[] = [];
    const genThroughputSamples: MetricSample[] = [];

    for (const server of servers) {
      try {
        const metrics = await db.listInferenceServerMetrics(server.key, { limit: 1 });
        if (metrics.length === 0) continue;
        const m = metrics[0];
        const lbl = { server: server.key };
        if (m.gpuCacheUsagePercent !== undefined) {
          gpuSamples.push({ labels: lbl, value: m.gpuCacheUsagePercent / 100 });
        }
        if (m.cpuCacheUsagePercent !== undefined) {
          cpuSamples.push({ labels: lbl, value: m.cpuCacheUsagePercent / 100 });
        }
        if (m.numRequestsRunning !== undefined) {
          runningReqSamples.push({ labels: lbl, value: m.numRequestsRunning });
        }
        if (m.numRequestsWaiting !== undefined) {
          waitingReqSamples.push({ labels: lbl, value: m.numRequestsWaiting });
        }
        if (m.promptTokensThroughput !== undefined) {
          promptThroughputSamples.push({ labels: lbl, value: m.promptTokensThroughput });
        }
        if (m.generationTokensThroughput !== undefined) {
          genThroughputSamples.push({ labels: lbl, value: m.generationTokensThroughput });
        }
      } catch {
        // skip server
      }
    }

    if (gpuSamples.length > 0) {
      families.push({
        name: 'console_inference_server_gpu_cache_usage_ratio',
        help: 'GPU KV-cache usage ratio (0–1) per inference server (latest poll).',
        type: 'gauge',
        samples: gpuSamples,
      });
    }
    if (cpuSamples.length > 0) {
      families.push({
        name: 'console_inference_server_cpu_cache_usage_ratio',
        help: 'CPU KV-cache usage ratio (0–1) per inference server (latest poll).',
        type: 'gauge',
        samples: cpuSamples,
      });
    }
    if (runningReqSamples.length > 0) {
      families.push({
        name: 'console_inference_server_running_requests',
        help: 'Number of requests currently running per inference server (latest poll).',
        type: 'gauge',
        samples: runningReqSamples,
      });
    }
    if (waitingReqSamples.length > 0) {
      families.push({
        name: 'console_inference_server_waiting_requests',
        help: 'Number of requests currently waiting per inference server (latest poll).',
        type: 'gauge',
        samples: waitingReqSamples,
      });
    }
    if (promptThroughputSamples.length > 0) {
      families.push({
        name: 'console_inference_server_prompt_tokens_throughput',
        help: 'Prompt token throughput (tokens/s) per inference server (latest poll).',
        type: 'gauge',
        samples: promptThroughputSamples,
      });
    }
    if (genThroughputSamples.length > 0) {
      families.push({
        name: 'console_inference_server_generation_tokens_throughput',
        help: 'Generation token throughput (tokens/s) per inference server (latest poll).',
        type: 'gauge',
        samples: genThroughputSamples,
      });
    }
  } catch {
    // non-fatal
  }

  // ── RAG Modules ───────────────────────────────────────────────────────
  try {
    const ragModules = await db.listRagModules();
    const byStatus: Record<string, number> = {};
    for (const m of ragModules) {
      byStatus[m.status] = (byStatus[m.status] ?? 0) + 1;
    }
    families.push({
      name: 'console_rag_modules_total',
      help: 'Total number of RAG modules per status.',
      type: 'gauge',
      samples: Object.entries(byStatus).map(([status, count]) => ({
        labels: { status },
        value: count,
      })),
    });

    // Per-module document counts and chunk counts
    const docSamples: MetricSample[] = [];
    const chunkSamples: MetricSample[] = [];
    for (const mod of ragModules) {
      try {
        const docCount = await db.countRagDocuments(mod.key);
        docSamples.push({ labels: { rag_module: mod.key }, value: docCount });
        if (mod.totalChunks !== undefined) {
          chunkSamples.push({ labels: { rag_module: mod.key }, value: mod.totalChunks });
        }
      } catch {
        // skip
      }
    }
    if (docSamples.length > 0) {
      families.push({
        name: 'console_rag_documents_total',
        help: 'Total number of documents per RAG module.',
        type: 'gauge',
        samples: docSamples,
      });
    }
    if (chunkSamples.length > 0) {
      families.push({
        name: 'console_rag_chunks_total',
        help: 'Total number of indexed chunks per RAG module.',
        type: 'gauge',
        samples: chunkSamples,
      });
    }
  } catch {
    // non-fatal
  }

  // ── Memory Stores ─────────────────────────────────────────────────────
  try {
    const stores = await db.listMemoryStores();
    const byStatus: Record<string, number> = {};
    let totalItems = 0;
    for (const s of stores) {
      byStatus[s.status] = (byStatus[s.status] ?? 0) + 1;
    }
    families.push({
      name: 'console_memory_stores_total',
      help: 'Total number of memory stores per status.',
      type: 'gauge',
      samples: Object.entries(byStatus).map(([status, count]) => ({
        labels: { status },
        value: count,
      })),
    });

    const itemSamples: MetricSample[] = [];
    for (const store of stores) {
      try {
        const count = await db.countMemoryItems(store.key);
        totalItems += count;
        itemSamples.push({ labels: { memory_store: store.key }, value: count });
      } catch {
        // skip
      }
    }
    if (itemSamples.length > 0) {
      families.push({
        name: 'console_memory_items_total',
        help: 'Total number of memory items per store.',
        type: 'gauge',
        samples: itemSamples,
      });
    }
    families.push({
      name: 'console_memory_items_all_total',
      help: 'Total number of memory items across all stores.',
      type: 'gauge',
      samples: [{ value: totalItems }],
    });
  } catch {
    // non-fatal
  }

  // ── Alerts ────────────────────────────────────────────────────────────
  try {
    const [alertRules, activeAlerts] = await Promise.all([
      db.listAlertRules(tenantId),
      db.countActiveAlerts(tenantId),
    ]);
    const byEnabled: Record<string, number> = {};
    for (const r of alertRules) {
      const k = r.enabled ? 'true' : 'false';
      byEnabled[k] = (byEnabled[k] ?? 0) + 1;
    }
    families.push(
      {
        name: 'console_alert_rules_total',
        help: 'Total number of alert rules per enabled state.',
        type: 'gauge',
        samples: Object.entries(byEnabled).map(([enabled, count]) => ({
          labels: { enabled },
          value: count,
        })),
      },
      {
        name: 'console_active_alerts_total',
        help: 'Total number of currently active (fired, unresolved) alert events.',
        type: 'gauge',
        samples: [{ value: activeAlerts }],
      },
    );
  } catch {
    // non-fatal
  }

  // ── Prompts ───────────────────────────────────────────────────────────
  try {
    const prompts = await db.listPrompts();
    families.push({
      name: 'console_prompts_total',
      help: 'Total number of prompt templates.',
      type: 'gauge',
      samples: [{ value: prompts.length }],
    });
  } catch {
    // non-fatal
  }

  // ── Retention ─────────────────────────────────────────────────────────
  try {
    const sweep = await getLastSweep(tenantDbName);
    if (sweep) families.push(...retentionFamilies(sweep));
  } catch {
    // non-fatal
  }

  return renderFamilies(families);
}
