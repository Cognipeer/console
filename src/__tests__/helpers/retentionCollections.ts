/**
 * Which collections the console creates, and why each is or is not aged out by retention.
 *
 * Every collection is one of:
 *   - a retention target or a legacy entry (src/lib/retention/targets.ts, and the enterprise registry): it is a record
 *     of activity, and the Data retention page shows its duration;
 *   - listed here with the reason it is not a record of activity (a definition, an account, data a user wrote on
 *     purpose, current state): it is deleted with its owner, not by age.
 * A new collection that is neither fails the coverage tests, whatever its name: a table whose name does not look like
 * a log can still grow without bound.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

import { getLegacyRetentionTargets, getRetentionTargets } from '@/lib/retention/targets';

const DEFINITION = 'A definition a user or admin creates and edits; deleted with its owner, not by age.';
const VERSIONS = 'The saved versions of a definition (or comments on them); deleted with the definition.';
const USER_DATA = 'Data a user wrote, imported or picked on purpose (documents, datasets, conversations to analyse); deleted by its owner.';
const IDENTITY = 'An account, group, membership, access entry or credential; removed when it is deleted or deprovisioned.';
const STATE = 'Current state, one row per thing (overwritten, not appended); not a record of activity.';
const WORK_IN_PROGRESS = 'A lease or checkpoint of work in progress; removed when the work ends or expires.';
const COUNTERS = 'Quota and plan-limit counters per window; an ended window is removed or kept as a billing record.';

/** Community collections that are not records of activity, with the reason. */
export const CORE_NOT_ACTIVITY: Readonly<Record<string, string>> = {
  agent_run_checkpoint_segments: WORK_IN_PROGRESS,
  agent_run_checkpoints: WORK_IN_PROGRESS,
  agent_run_locks: WORK_IN_PROGRESS,
  agent_skills: DEFINITION,
  agent_triggers: DEFINITION,
  agent_versions: VERSIONS,
  agents: DEFINITION,
  alert_channel_library: DEFINITION,
  alert_rules: DEFINITION,
  alert_states: STATE,
  analysis_conversations: USER_DATA,
  analysis_definitions: DEFINITION,
  analysis_results: 'Latest decision per conversation and its human review; calibration history must not age out.',
  api_tokens: IDENTITY,
  beta_access_codes: DEFINITION,
  browser_flows: DEFINITION,
  browsers: DEFINITION,
  config_groups: DEFINITION,
  config_items: DEFINITION,
  crawlers: DEFINITION,
  evaluation_dataset_items: USER_DATA,
  evaluation_datasets: USER_DATA,
  evaluation_suites: DEFINITION,
  evaluation_targets: DEFINITION,
  external_model_pricing: DEFINITION,
  file_buckets: DEFINITION,
  group_members: IDENTITY,
  group_projects: IDENTITY,
  groups: IDENTITY,
  guardrail_word_lists: DEFINITION,
  guardrails: DEFINITION,
  iam_delegations: IDENTITY,
  iam_identities: IDENTITY,
  iam_meta: STATE,
  iam_policies: DEFINITION,
  inference_servers: DEFINITION,
  mcp_hubs: DEFINITION,
  mcp_oauth_connections: IDENTITY,
  mcp_servers: DEFINITION,
  memory_stores: DEFINITION,
  models: DEFINITION,
  oauth_apps: DEFINITION,
  oauth_connections: IDENTITY,
  oauth_state_nonces: WORK_IN_PROGRESS,
  // An OCR job is a lasting container (models, outputs, schema, storage) that files are sent to over time; its items
  // are the records, aged out by the ocr_job_items target.
  ocr_jobs: DEFINITION,
  pii_policies: DEFINITION,
  plan_usage_monthly: COUNTERS,
  plan_usage_peaks: COUNTERS,
  projects: DEFINITION,
  prompt_comments: VERSIONS,
  prompt_versions: VERSIONS,
  prompts: DEFINITION,
  providers: DEFINITION,
  quota_policies: DEFINITION,
  rag_acl_entries: IDENTITY,
  rag_chunks: USER_DATA,
  rag_documents: USER_DATA,
  rag_folders: DEFINITION,
  rag_identity_domains: IDENTITY,
  rag_identity_links: IDENTITY,
  rag_identity_users: IDENTITY,
  rag_modules: DEFINITION,
  rate_limits: COUNTERS,
  redteam_campaigns: DEFINITION,
  redteam_custom_probes: DEFINITION,
  rerankers: DEFINITION,
  retention_policies: DEFINITION,
  schema_migrations: STATE,
  tenant_user_directory: IDENTITY,
  tenants: 'A workspace; removed by tenant offboarding (src/lib/tenancy).',
  tools: DEFINITION,
  user_projects: IDENTITY,
  users: IDENTITY,
  vector_counters: STATE,
  vector_indexes: DEFINITION,
  // A named migration a user defines and runs; its batches are the vector_migration_logs target.
  vector_migrations: DEFINITION,
  webhook_endpoints: DEFINITION,
  websearch_instances: DEFINITION,
};

/**
 * Collections of enterprise modules whose names community files also hold (the MongoDB collection list, the SQLite
 * tenant schema). The enterprise registry test checks that each is registered there or listed with its reason.
 */
export const ENTERPRISE_OWNED: ReadonlySet<string> = new Set([
  'canvas_links', 'canvas_shares', 'canvas_versions', 'canvases',
  'gpu_fleet_commands', 'gpu_fleet_settings', 'gpu_host_metrics', 'gpu_hosts', 'gpu_slices',
  'instance_assignments', 'llm_deployments', 'llm_pools', 'nodes',
  'realtime_models', 'realtime_sessions',
  'sandbox_commands', 'sandbox_events', 'sandbox_instances', 'sandbox_runners', 'sandbox_settings', 'sandbox_snapshots',
  'sandbox_templates', 'sandbox_volumes',
]);

const CREATE_TABLE = /CREATE TABLE IF NOT EXISTS\s+(?:"([a-z0-9_]+)"|([a-z0-9_]+)|\$\{([A-Za-z_][\w.]*)\})\s*\(/g;
const NAMED_CONSTANT = /(?:\b(?:const|let)\s+([A-Za-z_]\w*)(?:\s*:\s*[^=]+)?\s*=|^\s*([A-Za-z_]\w*)\s*:)\s*'([a-z][a-z0-9_]*)'/gm;

export interface CollectionScan {
  names: Set<string>;
  /** `${…}` table names no constant of the scanned files defines (a name built at run time). */
  unresolved: string[];
}

/**
 * The tables the given source files create (`CREATE TABLE IF NOT EXISTS <name> (`). A `${NAME}` or `${TABLES.name}`
 * table is resolved against the constants (`const NAME = 'x'`, `name: 'x'`) of the same files when `resolve` is set,
 * and left out otherwise.
 */
export function scanCreatedTables(files: readonly string[], options: { resolve: boolean }): CollectionScan {
  const sources = files.map((file) => readFileSync(file, 'utf8'));
  // A file's own constants first (`TABLE` means a different table in each module), then any scanned file's.
  const constantsOf = (source: string) => new Map([...source.matchAll(NAMED_CONSTANT)].map((m) => [m[1] ?? m[2], m[3]] as const));
  const shared = new Map<string, string>();
  if (options.resolve) for (const source of sources) for (const [key, value] of constantsOf(source)) if (!shared.has(key)) shared.set(key, value);
  const names = new Set<string>();
  const unresolved = new Set<string>();
  for (const source of sources) {
    const own = options.resolve ? constantsOf(source) : new Map<string, string>();
    for (const match of source.matchAll(CREATE_TABLE)) {
      const literal = match[1] ?? match[2];
      if (literal) {
        names.add(literal);
        continue;
      }
      if (!options.resolve) continue;
      const key = match[3].split('.').pop() as string;
      // Another file's constant only for a module-level name (`NAME`, `TABLES.name`), never a local variable.
      const global = match[3].includes('.') || /^[A-Z][A-Z0-9_]*$/.test(key);
      const resolved = own.get(key) ?? (global ? shared.get(key) : undefined);
      if (resolved) names.add(resolved);
      else unresolved.add(match[3]);
    }
  }
  return { names, unresolved: [...unresolved].sort() };
}

/** The collection names of the MongoDB provider's `COLLECTIONS` list. */
export function mongoCollectionNames(baseFile: string): Set<string> {
  const source = readFileSync(baseFile, 'utf8');
  const start = source.indexOf('export const COLLECTIONS');
  const block = source.slice(start, source.indexOf('} as const;', start));
  return new Set([...block.matchAll(/^\s+[A-Za-z0-9]+: '([a-z0-9_]+)',/gm)].map((m) => m[1]));
}

/** The `.ts` files of a folder (not its tests), optionally recursive. */
export function sourceFiles(dir: string, options: { recursive?: boolean; skip?: RegExp } = {}): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (options.recursive && entry.name !== '__tests__' && entry.name !== 'node_modules') out.push(...sourceFiles(full, options));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') && !options.skip?.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/** Every collection the registry ages out or lists with its mechanism (targets, legacy entries, their `covers`). */
export function registeredCollections(): Set<string> {
  const covered = new Set<string>();
  for (const target of getRetentionTargets()) {
    covered.add(target.collection);
    for (const name of target.covers ?? []) covered.add(name);
    for (const child of target.cascade?.children ?? []) covered.add(child.collection);
  }
  for (const legacy of getLegacyRetentionTargets()) {
    covered.add(legacy.collection);
    for (const name of legacy.covers ?? []) covered.add(name);
  }
  return covered;
}
