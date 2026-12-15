/**
 * Central Configuration Module
 *
 * All application configuration flows through this module.
 * The ConfigSource abstraction allows swapping ENV for a settings page,
 * database, or any other source in the future.
 *
 * Usage:
 *   import { getConfig } from '@/lib/core/config';
 *   const cfg = getConfig();
 *   cfg.database.uri  // typed, validated, with defaults
 */

import { normalizeDocsBaseUrl } from '@/lib/docs/docsLinks';
import { RETENTION_CLASS_IDS, isRetentionClassId, type RetentionClassId } from '@/lib/retention/classes';

/* ------------------------------------------------------------------ */
/*  Config Source Abstraction                                          */
/* ------------------------------------------------------------------ */

export interface ConfigSource {
  /** Human-readable name for diagnostics */
  readonly name: string;
  /** Read a raw string value by key. Returns undefined when missing. */
  get(key: string): string | undefined;
}

/** Default source: reads from process.env */
class EnvConfigSource implements ConfigSource {
  readonly name = 'env';
  get(key: string): string | undefined {
    return process.env[key];
  }
}

/* ------------------------------------------------------------------ */
/*  Typed Config Shape                                                */
/* ------------------------------------------------------------------ */

/**
 * The values DB_PROVIDER accepts (read strictly, see `choice`). A provider an edition adds goes in this list:
 * `postgres` is enterprise-only (the community edition has no factory for it and refuses it at start-up).
 */
export const DATABASE_PROVIDERS = ['mongodb', 'sqlite', 'postgres'] as const;
export type DatabaseProviderName = (typeof DATABASE_PROVIDERS)[number];

/** Other spellings of a DB_PROVIDER value that environments already use: read as that value, with a warning. */
export const DATABASE_PROVIDER_ALIASES: Readonly<Record<string, DatabaseProviderName>> = { mongo: 'mongodb' };

export interface AppConfig {
  nodeEnv: string;

  /**
   * The settings read strictly because they decide where data goes or how strict a check is (`choice`): DB_PROVIDER,
   * DEPLOYMENT_MODE, QUEUE_PROVIDER, CACHE_PROVIDER, RATE_LIMIT_PROVIDER, AUTHZ_SHARED_RESOURCE_ON_OUTAGE. `errors`
   * holds the ones set to a value that is not recognised (validateConfig reports them, start-up refuses them in every
   * environment), `notices` the ones written as an alias or in another spelling (logged as warnings at start-up).
   * It also holds the errors of the two stdio package-source locks (MCP_STDIO_NPM_REGISTRY,
   * MCP_STDIO_PYTHON_INDEX_URL) when one is not an http(s) address; those stop a production start-up only.
   */
  settings: {
    errors: ConfigValidationError[];
    notices: string[];
  };

  /**
   * Services switched off for the whole deployment (see
   * src/lib/services/availability/serviceAvailability.ts). Both empty = nothing off.
   */
  services: {
    disabled: string[];
    enabled: string[];
  };

  deployment: {
    /** saas = Cognipeer-hosted, onprem = customer-hosted. */
    mode: 'saas' | 'onprem';
    isOnPrem: boolean;
  };

  build: {
    /**
     * The release this image was built as (CONSOLE_VERSION, passed by the release pipeline as a build argument).
     * Empty outside a released image. Shown by the diagnostics page and the doctor CLI.
     */
    version: string;
  };

  docs: {
    /**
     * Root of the docs site the docs panel and every docs link open (DOCS_BASE_URL): the public
     * site by default; a copy the browsers of a self-hosted install can reach, when they cannot
     * reach that one. Read by the server and handed to the page, so it changes with a restart,
     * not a rebuild.
     */
    baseUrl: string;
  };

  huggingFace: {
    /**
     * Where the server reaches the Hugging Face Hub API (HF_ENDPOINT, the variable the Hugging Face tools read):
     * https://huggingface.co by default; a mirror or proxy for installs that cannot reach it. No trailing slash.
     */
    endpoint: string;
    /** HF_ENDPOINT was set: the operator chose this host, so it may be on the private network. */
    custom: boolean;
  };

  cowork: {
    /**
     * One switch for every runtime Cognipeer offers devices for Cowork's commands (COWORK_RUNTIMES; on unless `off`,
     * `false`, `0` or `no`): today the Python tools. On, the Mac app downloads them in the background and its commands
     * use them. Off, the device downloads nothing and its commands use what the computer has. Sent to the device with
     * every Cowork call, one flag per runtime (`features.pythonTools`).
     */
    runtimes: boolean;
  };

  license: {
    offlinePublicKey: string;
    offlinePublicKeyPath: string;
    issuer: string;
    audience: string;
    /** Days after `exp` that an expired license still activates (with a warning). */
    graceDays: number;
  };

  storage: {
    /**
     * Root directory for all built-in on-disk data (vector indexes, file
     * storage, model caches). In Docker this points at the mounted
     * app-data volume (/app/data).
     */
    dataDir: string;
  };

  pii: {
    /**
     * Directory containing local ONNX NER models, laid out as
     * `<nerModelPath>/<modelId>/{config.json,tokenizer.json,onnx/model*.onnx}`
     * — the layout `@huggingface/transformers` expects for a local model.
     * Empty (default): the NER layer is unavailable and any policy asking
     * for `detection.mode: 'pattern+dictionary+ner'` runs dictionary-only
     * and reports itself degraded. This is the LOCAL stand-in for the
     * planned GitHub-Releases asset registry (see
     * `internal-notes/pii-v2-nlp-ve-asset-registry-plani.md` §3) — not
     * itself the registry.
     */
    nerModelPath: string;
    /** In-process concurrency cap on simultaneous NER inference calls. No
     *  worker pool (product decision, 2026-09-09): runs inline in the app
     *  process; isolation is deferred to a future sandbox-executor
     *  integration. */
    nerMaxConcurrent: number;
  };

  database: {
    /** `postgres` is enterprise-only (the community edition refuses it at start-up). */
    provider: DatabaseProviderName;
    uri: string;
    mainDbName: string;
    dataDir: string;
    minPoolSize: number;
    maxPoolSize: number;
    connectTimeoutMs: number;
    socketTimeoutMs: number;
    serverSelectionTimeoutMs: number;
    /**
     * What `switchToTenant(B)` does when the caller already runs inside a
     * `runWithTenant` scope for tenant A (the scope keeps serving A's queries).
     * `warn` (default) allows the switch (only the process-global handle moves)
     * and logs a rate-limited warning; `error` refuses the switch. `error`
     * becomes the default in a later release.
     * Env: DB_TENANT_SCOPE_MISMATCH.
     */
    tenantScopeMismatch: 'error' | 'warn';
    /**
     * When true, tenant-scoped MongoDB operations are bound to the main
     * database instead of a separate `tenant_{slug}` database. On-prem
     * deployments are single-organization by construction (REGISTRATION_MODE
     * disabled + BOOTSTRAP_* envs), so collapsing main+tenant collections into
     * one physical database removes an extra database to provision/back up
     * without any cross-tenant risk. Defaults on for onprem+mongodb; override
     * with MONGODB_SINGLE_DATABASE for edge cases.
     */
    singleDatabase: boolean;
    /**
     * When true (TENANT_SCOPE_STRICT=1), a tenant query issued outside a
     * runWithTenantScope() scope throws instead of logging a warning.
     */
    tenantScopeStrict: boolean;
    /** PostgreSQL (DB_PROVIDER=postgres): one database, one schema, tenants kept apart by row-level security. */
    postgres: {
      /** DATABASE_URL, e.g. postgresql://user:pass@host:5432/cognipeer. The application role: not the owner of the tables, no BYPASSRLS. */
      url: string;
      /** DATABASE_MIGRATION_URL: the role that owns the schema and runs migrations. Empty = DATABASE_URL (development only: the owner bypasses nothing under FORCE ROW LEVEL SECURITY, but it can drop the policies). */
      migrationUrl: string;
      /** PG_APP_ROLE: the role the migrations grant table access to. Empty = the user of DATABASE_URL. */
      appRole: string;
      /** Connections per process (PG_POOL_MAX). Size it against the server's max_connections and the replica count. */
      poolMax: number;
      poolMin: number;
      idleTimeoutMs: number;
      connectTimeoutMs: number;
      /**
       * Server-side statement_timeout of the application's transactions, and the bound on its waits for a writer lock,
       * in ms (PG_STATEMENT_TIMEOUT_MS; default 60000, 0 = none). The migrations at startup run without it.
       */
      statementTimeoutMs: number;
      /** Recycle a connection after this many seconds, 0 = never (PG_MAX_LIFETIME_S). */
      maxLifetimeSeconds: number;
      /**
       * PG_SSL: require (verify the certificate), no-verify, disable. When set, the only TLS policy: the URLs' TLS
       * parameters are ignored (postgres/tls.ts). Empty = whatever DATABASE_URL (and DATABASE_MIGRATION_URL) say.
       */
      ssl: 'require' | 'no-verify' | 'disable' | '';
    };
  };

  iam: {
    /** Validate every authorization request against the engine schema (IAM_VALIDATE_REQUESTS=1). Diagnostics only. */
    validateRequests: boolean;
    /** Refuse to register an /api route that declares no authorization (AUTHZ_STRICT_REGISTRATION=1; always on under NODE_ENV=test). */
    strictRegistration: boolean;
    /**
     * What the shared-resource decision does with a resource nobody restricted (an "open" resource) when the access
     * engine cannot answer (AUTHZ_SHARED_RESOURCE_ON_OUTAGE). `open` (default) keeps it in the run, as before;
     * `closed` leaves it out as well. A restricted resource is left out in both. Read strictly (`choice`): a value
     * that is neither is refused at start-up and reads as `closed`.
     */
    sharedResourceOnOutage: 'open' | 'closed';
  };

  evaluation: {
    /** How evaluation targets are invoked (EVALUATION_INVOKER). `gateway` routes through the gateway; otherwise in-process. */
    invoker: 'gateway' | 'direct';
    /** A running run without a heartbeat for this long is declared lost (EVALUATION_RUN_STALE_MS). */
    runStaleMs: number;
    /** How often a running run writes its heartbeat (EVALUATION_RUN_HEARTBEAT_MS). */
    runHeartbeatMs: number;
    /** How often a running executor looks for a cancel request (EVALUATION_RUN_CANCEL_POLL_MS). */
    runCancelPollMs: number;
    /** Timeout of one model / knowledge-base target call (EVALUATION_TARGET_TIMEOUT_MS). */
    targetTimeoutMs: number;
    /** Timeout of one agent target call (EVALUATION_AGENT_TIMEOUT_MS). */
    agentTimeoutMs: number;
    /** Timeout of one judge call (EVALUATION_JUDGE_TIMEOUT_MS). */
    judgeTimeoutMs: number;
  };

  auth: {
    jwtSecret: string;
    jwtExpiresIn: string;
    providerEncryptionSecret: string;
    /**
     * Earlier values of `providerEncryptionSecret` (PROVIDER_ENCRYPTION_SECRET_PREVIOUS, comma separated, most
     * recent first). Tried only to DECRYPT, after the current secret and before the JWT-secret fallback, so a
     * rotated secret keeps stored credentials readable; they are encrypted under the current secret the next time
     * they are saved. Empty (default) when unset. Never logged. Entries are trimmed, blanks and repeats dropped.
     */
    providerEncryptionSecretPrevious: string[];
    /**
     * Sign-in without a workspace finds the account through the cross-tenant
     * user directory. When true (legacy), the address is also looked up in
     * every tenant the directory does not list for it, one tenant database
     * after the other, and registered in the directory when found
     * (AUTH_LOGIN_TENANT_SCAN). Default true for this release, because the
     * directory can be incomplete for older accounts; it will default to false
     * in a later release. A note is logged at startup while it is on.
     */
    loginTenantScan: boolean;
    /**
     * Sign-in attempts one account (by normalized email) may make in 15
     * minutes, from any address, counted across replicas when
     * RATE_LIMIT_PROVIDER=redis. 0 turns the per-account limit off
     * (AUTH_LOGIN_ACCOUNT_MAX_ATTEMPTS, default 20).
     */
    loginAccountMaxAttempts: number;
    /**
     * Changing or resetting a password ends the sessions issued before it.
     * false keeps them valid until they expire (legacy); a startup warning is
     * logged then (AUTH_PASSWORD_CHANGE_ENDS_SESSIONS, default true).
     */
    passwordChangeEndsSessions: boolean;
  };

  registration: {
    /**
     * open     – anyone can sign up (default; current behavior)
     * beta     – signup requires a valid beta access code (SaaS beta)
     * disabled – public signup is off (on-prem; use the bootstrap envs below)
     */
    mode: 'open' | 'beta' | 'disabled';
    /** On-prem bootstrap: create a single organization + owner on boot when no tenant exists. */
    bootstrapOrgName: string;
    bootstrapAdminEmail: string;
    bootstrapAdminPassword: string;
    bootstrapAdminName: string;
  };

  /**
   * Cognipeer Support handoff. Console never sends the secret to the browser:
   * it exchanges it server-to-server for a single-use CRM code.
   */
  support: {
    /** Public Support app URL. Every Support entry point stays hidden while this is empty. */
    baseUrl: string;
    /** CRM API that issues handoff codes. */
    crmApiUrl: string;
    /** Must equal CRM's SUPPORT_HANDOFF_SECRET_CONSOLE. */
    handoffSecret: string;
  };

  /**
   * OAuth apps the deployment offers every workspace (Settings → OAuth apps lists them as the deployment's): for each
   * provider, `OAUTH_APP_<PROVIDER>_CLIENT_ID` and `OAUTH_APP_<PROVIDER>_CLIENT_SECRET` (PROVIDER one of
   * {@link DEPLOYMENT_OAUTH_PROVIDERS}, upper case), and for Microsoft `OAUTH_APP_MICROSOFT_DIRECTORY` (default
   * `organizations`: a multi-tenant app). Offered when both are set. A workspace can turn one off or limit it, never
   * change its client; the secret is read here at each use and never stored. Sign-ins only (no client-credentials grant).
   */
  oauthApps: {
    deployment: DeploymentOAuthClient[];
  };

  /**
   * The native apps (Mac, iPhone and iPad) as the portal offers them to its end users: the "Apps" menu with the download
   * links, the portal address to type into an app and the app sessions the person is signed in with. `enabled` only shows
   * or hides that in the portal; it does not change native sign-in. A download URL that is empty hides that platform's card.
   */
  nativeApps: {
    /** NATIVE_APPS_ENABLED, default true. */
    enabled: boolean;
    /** NATIVE_APPS_MAC_DOWNLOAD_URL (http or https; unset = the official link, empty = hidden). */
    macDownloadUrl: string;
    /** NATIVE_APPS_IOS_DOWNLOAD_URL (http or https; empty = hidden). */
    iosDownloadUrl: string;
    /**
     * NATIVE_APPS_TUNNEL_MAC_DOWNLOAD_URL: Cognipeer Tunnel (device agent) for Mac, shown on the gateway's Device agent tab
     * (http or https; empty = hidden, the default: the tunnel is opened to chosen workspaces only).
     */
    tunnelMacDownloadUrl: string;
    /** NATIVE_APPS_TUNNEL_WINDOWS_DOWNLOAD_URL: Cognipeer Tunnel for Windows (http or https; empty = hidden). */
    tunnelWindowsDownloadUrl: string;
  };

  smtp: {
    host: string;
    port: number;
    secure: boolean;
    user: string;
    pass: string;
    from: string;
  };

  gateway: {
    requestTimeoutMs: number;
    retryEnabled: boolean;
    retryMaxAttempts: number;
    retryInitialDelayMs: number;
    circuitBreakerEnabled: boolean;
    circuitBreakerThreshold: number;
    circuitBreakerResetMs: number;
  };

  guardrail: {
    /**
     * Fail mode a new guardrail gets when the request names none. `auto`
     * (default): `closed` for presets that run PII or prompt-shield checks,
     * `open` otherwise. `open`: the previous behavior for every guardrail.
     */
    defaultFailMode: 'auto' | 'open';
  };

  cache: {
    provider: 'none' | 'memory' | 'redis';
    ttlSeconds: number;
    redis: {
      url: string;
      keyPrefix: string;
    };
  };

  rateLimit: {
    provider: 'mongodb' | 'memory' | 'redis';
    syncIntervalMs: number;
    /**
     * Distinct counters the in-process limiter (auth endpoints, public MCP
     * endpoints) keeps at once. Past it, counters whose window has ended are
     * dropped, then the ones counted least recently. A whole number from 1; any
     * other value takes the default.
     */
    maxTrackedKeys: number;
    /**
     * Requests one client address may make to the client and public APIs per
     * minute, counted before authentication. 0 turns it off. Unset it is
     * DEFAULT_SAAS_CLIENT_API_IP_RATE_LIMIT_PER_MINUTE on a hosted deployment
     * (`DEPLOYMENT_MODE=saas`) that has TRUSTED_PROXIES set, and 0 otherwise: the
     * limit counts the address the server vouches for, which without
     * TRUSTED_PROXIES is the proxy's own, so every caller would share one counter.
     */
    clientApiIpPerMinute: number;
  };

  quota: {
    /** TTL for the cached tenant license + policy set. 0 disables the cache. */
    policyCacheTtlSeconds: number;
  };

  logging: {
    level: 'error' | 'warn' | 'info' | 'debug';
    format: 'json' | 'pretty';
    logRequestBody: boolean;
    logResponseBody: boolean;
  };

  cors: {
    enabled: boolean;
    allowedOrigins: string[];
    maxAge: number;
  };

  health: {
    endpointEnabled: boolean;
    /** How often buffered entity metric increments are flushed to the database. */
    entityMetricsFlushMs: number;
    /** Entity metric buckets older than this are expired (TTL + hourly purge). */
    entityMetricsRetentionDays: number;
    /** Cap on distinct buffered rows per process; new rows beyond it are dropped and counted. */
    entityMetricsMaxBufferedRows: number;
    /** Share of the buffer one tenant may hold, so one tenant cannot starve the others; excess new rows are dropped and counted per tenant. */
    entityMetricsMaxBufferedRowsPerTenant: number;
    /** A tracing session still 'in_progress' this long after its last activity is marked 'abandoned'. */
    tracingStaleSessionMinutes: number;
    /** How often the stale tracing-session finalizer runs. */
    tracingFinalizerIntervalMs: number;
    /** Per-channel timeout when delivering an alert notification. */
    alertChannelTimeoutMs: number;
    /** New projects get the default alert rules (the default set of the rule templates). */
    defaultAlertRulesOnCreate: boolean;
  };

  network: {
    /**
     * Which immediate peers Fastify's `trustProxy` (and everything that
     * reads `request.ip`/X-Forwarded-For through it, e.g. the auth rate
     * limiter and audit IP logging) trusts to have set X-Forwarded-For
     * honestly. Empty (default) preserves the existing `trustProxy: true`
     * behaviour -- every hop is trusted, including one the caller
     * themselves controls if a request can reach this process directly.
    * Set to your real reverse proxy/load balancer's IP(s) or CIDR(s) to
    * close that gap. Numeric hop counts are intentionally unsupported:
    * they cannot authenticate the immediate peer and fail closed. Anything
    * not matching this list falls back to the raw socket address instead of
    * a spoofable header.
     */
    trustedProxies: string[];
  };

  limits: {
    bodySize: string;
    tracingMaxBodySizeMb: number;
    fileUploadMaxMb: number;
    fileUploadAllowedMimeTypes: string[];
  };

  /**
   * Document text extraction (OCR): the tunables of `services/extraction`. Read through `ocrDefaults()` there, which
   * falls back to the same defaults when a hand-built config (a test's partial mock) has no such block.
   */
  ocr: {
    /** ISO 639-1 languages tried when a setting names none. */
    defaultLanguages: string[];
    /** Pages OCR'd per document when a setting names no limit. */
    maxPages: number;
    /** The largest `maxPages` a setting may ask for. */
    maxPagesLimit: number;
    /** Concurrent calls to an OCR / vision model inside one document. */
    modelConcurrency: number;
    /** Pages recognised in parallel inside one document by the local engine. */
    localConcurrency: number;
    /** Documents the local engine reads at once per node. */
    localMaxDocs: number;
    /** One OCR call (a page, an image, a whole-document request). */
    callTimeoutMs: number;
    /** A whole document when nobody waits for the answer (a job). */
    documentTimeoutMs: number;
    /** A whole document when the request is waiting for the answer. */
    inlineTimeoutMs: number;
    /** Directory that holds `<lang>.traineddata.gz`; empty = the bundled data copied under the data dir. */
    tessdataDir: string;
  };

  app: {
    /**
     * Canonical external URL for server-generated links. Resolved from APP_URL
     * first, with NEXT_PUBLIC_APP_URL retained as a legacy fallback.
     */
    url: string;
    shutdownTimeoutMs: number;
  };

  /**
   * The portals' own address (see `@/lib/portalHost/host`). Both hosts empty: portals stay at
   * `/p/{key}` on the Console host.
   */
  portalHost: {
    /**
     * `PORTAL_BASE_DOMAIN`, e.g. `portal.cognipeer.com`: every workspace's portals at
     * `<workspace slug>.<base>` (a wildcard DNS record and certificate for `*.<base>`).
     */
    baseDomain: string;
    /**
     * `PORTAL_HOST`, e.g. `asistan.example.com`: one host without a wildcard. It serves the portals
     * of one workspace (`PORTAL_HOST_TENANT`), or, like `/p` on the Console host, those of the
     * workspace the person signed in to.
     */
    fixedHost: string;
    /** `PORTAL_HOST_TENANT`: the slug of the workspace `PORTAL_HOST` serves; empty = the workspace of the person's session. */
    fixedHostTenant: string;
  };

  providerRuntime: {
    cacheTtlSeconds: number;
    /**
     * How long an evicted runtime is held before its connections are closed.
     * Covers requests still holding a reference. 0 closes immediately.
     */
    disposeGraceSeconds: number;
  };

  browser: {
    /** Concurrency limiter provider (in-memory or future redis). */
    concurrencyProvider: 'memory';
    /** Default per-tenant maximum concurrent live browser sessions. */
    defaultMaxConcurrent: number;
    /** Auto-close session after N ms with no activity. */
    defaultIdleTimeoutMs: number;
    /** Hard upper bound on session lifetime (ms). */
    defaultMaxLifetimeMs: number;
    /** Default per-action timeout (click/hover/type/snapshot) in ms. */
    defaultActionTimeoutMs: number;
    /** Default navigation timeout (goto) in ms. */
    defaultNavigationTimeoutMs: number;
    /** Default Playwright headless mode. */
    headless: boolean;
    /** Default viewport width. */
    viewportWidth: number;
    /** Default viewport height. */
    viewportHeight: number;
    /** Reaper sweep interval (ms). */
    reaperIntervalMs: number;
    /** Bucket key used for browser artifacts when none is provided. */
    defaultArtifactBucketKey: string;
    /** Block localhost/private network egress from managed browser sessions. */
    blockPrivateNetwork: boolean;
    /**
     * Extra Chromium command-line flags, appended after the built-in
     * `--no-sandbox`/`--disable-dev-shm-usage` set on every launch — an
     * operator-controlled escape hatch for whatever a specific network
     * requires (e.g. `--proxy-bypass-list=...`,
     * `--ignore-certificate-errors-spki-list=...`) without needing a code
     * change and a new release for each one.
     */
    chromiumExtraArgs: string[];
    /**
     * Passes `--ignore-certificate-errors` to Chromium. For networks with a
     * TLS-inspecting corporate proxy (the browser-side equivalent of setting
     * `NODE_EXTRA_CA_CERTS`/`NODE_TLS_REJECT_UNAUTHORIZED=0` for Node's own
     * TLS stack, which Chromium does not read either) whose intercepting
     * certificate Chromium has no independent way to trust. This disables
     * certificate validation for EVERY page the managed browser navigates
     * to — only turn it on for a network you already control end-to-end.
     */
    ignoreCertificateErrors: boolean;
  };

  outboundHttp: {
    /**
     * Block requests to loopback/private/link-local/metadata address space
     * from services that fetch tenant-supplied URLs (tools, MCP, rerankers,
     * connected agents, inference pollers).
     */
    blockPrivateNetwork: boolean;
    /**
     * Hosts exempt from the private-network block. Exact hostnames, or
     * `.suffix` entries matching any subdomain (e.g. `.internal.example.com`).
     */
    allowedHosts: string[];
    /**
     * Whether a crawler may opt in (`http.allowPrivateNetwork`) to fetching
     * private-network targets. Default: on for self-hosted (`onprem`), off for
     * hosted (`saas`), where the per-crawler flag is ignored.
     */
    crawlerAllowPrivateOptIn: boolean;
    /**
     * What crawler fetches and webhooks do with a host NAME that resolves to
     * private, loopback, link-local, CGNAT or metadata address space (literal
     * addresses and `localhost` are always refused). `refuse` blocks the
     * request; `warn` allows it and logs a rate-limited warning per host.
     * Default: `warn` for self-hosted (`onprem`), `refuse` for hosted (`saas`).
     */
    crawlerResolvedPrivatePolicy: 'refuse' | 'warn';
    /**
     * Private networks a provider endpoint may reach even though private targets are blocked, per organization.
     * Raw `PROVIDER_PRIVATE_NETWORKS` entries (`<tenantId or *>=<cidr>[,<cidr>...]`, separated by `;`). Read and
     * checked by `lib/security/providerPrivateNetworks`; nothing is opened unless an entry is valid.
     */
    providerPrivateNetworks: string[];
    /**
     * CIDR ranges (`PROVIDER_PRIVATE_NETWORKS_DENY`) that stay refused even inside an opened network.
     */
    providerPrivateNetworksDeny: string[];
    /** Default timeout applied to guarded outbound requests (ms). */
    defaultTimeoutMs: number;
    /**
     * What happens to a provider runtime call (model, embedding, image, speech, moderation, OCR and web search
     * requests) whose target the outbound guard refuses. `enforce` refuses it. `warn` keeps the path the call took
     * before this setting existed (plain `fetch`, or the outbound guard where the call was already made through it)
     * and logs a rate-limited warning beside it. The endpoint checks made when a
     * provider is saved are the same in both modes.
     */
    providerRuntimeGuard: 'enforce' | 'warn';
  };

  systemModels: {
    openai: {
      apiKey: string;
      organizationId: string;
    };
    bedrock: {
      accessKeyId: string;
      secretAccessKey: string;
      region: string;
    };
    together: {
      apiKey: string;
    };
    vertex: {
      projectId: string;
      location: string;
      /** Full service account key JSON string */
      serviceAccountKey: string;
    };
  };

  node: {
    /** Deployment role of this process. */
    role: 'main' | 'worker' | 'all';
    /** Unique name across the cluster. Defaults to hostname-pid when empty. */
    name: string;
    /** Public URL of this node (informational). */
    url: string;
    /** Free-form tags for grouping. */
    tags: string[];
    /** Heartbeat write interval in ms. */
    heartbeatMs: number;
    /** Nodes with last heartbeat older than this are marked offline. */
    offlineAfterMs: number;
    /** Default node name for instance assignments. Empty = first main node. */
    defaultNodeName: string;
  };

  queue: {
    /** auto = bullmq when Redis is configured, otherwise memory. */
    provider: 'auto' | 'memory' | 'bullmq';
    redis: {
      /** Falls back to cache.redis.url when empty. */
      url: string;
      prefix: string;
    };
    defaultAttempts: number;
    defaultBackoffMs: number;
  };

  /** Per-node concurrency and limits of the background job consumers. Every value is a positive integer. */
  queues: {
    redteamScanConcurrency: number;
    datasetGenConcurrency: number;
    evaluationRunConcurrency: number;
    analysisRunConcurrency: number;
    analysisMaxRunConversations: number;
    ragIngestConcurrency: number;
    ragIngestBootResumeMax: number;
    ragReindexConcurrency: number;
    vectorMigrationConcurrency: number;
    crawlerRunConcurrency: number;
    /** Re-queue crawl runs whose process stopped — handed back at shutdown or orphaned (CRAWLER_RESTART_ORPHANED_RUNS, default on); off fails them. */
    crawlerRestartOrphanedRuns: boolean;
    browserActionConcurrency: number;
    batchItemConcurrency: number;
    batchMaxRequests: number;
    snapshotJobConcurrency: number;
    mcpInvokeConcurrency: number;
  };

  /**
   * Agent background execution (docs/guide/agent-background-execution.md).
   * Both timeouts are server-operated ceilings, distinct from the agent's
   * own `runtime.limits.maxWallClockMs` (§5, §12.5/§12.13) — deploy-time
   * config must keep `syncTimeoutMs` below the shortest infrastructure
   * timeout in the deployment (Decision 6).
   */
  agent: {
    /** How long a synchronous call waits for its run; after it the call answers 202 and the run continues. Default 10 min. */
    syncTimeoutMs: number;
    /** Wall-clock ceiling of any run (inline after it detached, background, deferred). */
    backgroundMaxDurationMs: number;
    /** Retention TTL for AgentRun records (§12.10), following the tracing-retention precedent. */
    runRetentionDays: number;
    /** Retention TTL for `agent_session_events` (the append-only session event log). */
    sessionEventRetentionDays: number;
    /**
     * Cap on one stored conversation state document (the turn snapshot plus, while a run is paused, the
     * paused copy) AS STORED: compressed and base64. The default suits Cosmos DB for MongoDB (RU, 2 MB
     * document limit); MongoDB and Cosmos vCore (16 MB) can go up to 15 MB. A state over the cap is
     * trimmed, and a pause that still does not fit fails the run.
     */
    stateMaxBytes: number;
    /** How often a background worker writes heartbeatAt while a run is `running`. */
    runHeartbeatIntervalMs: number;
    /** A `running` run whose heartbeat is older than this is considered orphaned by the reconciler (§7.1). */
    runHeartbeatStaleMs: number;
    /** Background runs executed at once per node (own queue, so they never starve chat). */
    runConcurrency: number;
    /** A `queued` run older than this with no worker is republished by the reconciler. */
    runRequeueAfterMs: number;
    /**
     * Durable runs (`AGENT_DURABLE_RUNS`, on by default): a background run's turn writes
     * sparse checkpoints, a shutting-down node hands its runs to another node, and the reconciler
     * continues an orphaned run from its checkpoint instead of failing it `worker_lost`.
     * See docs/guide/agent-background-execution.md "Durable runs".
     */
    durableRuns: boolean;
    /** Least time between two checkpoints a turn writes on its own (a side-effecting tool always writes one first). */
    checkpointIntervalMs: number;
    /** How many times one run is continued on another node before it fails `worker_lost` (a run that keeps killing nodes). */
    runMaxRecoveries: number;
    /** Default class: queued+running runs per tenant, every mode (sync, inline, background); 0 = no cap. The tenant quota `maxConcurrentAgentRuns` lowers it. */
    runMaxActivePerTenant: number;
    /** Default class: queued+running runs per project; 0 = off. */
    runMaxActivePerProject: number;
    /** Deferred class: runs executing at once per tenant. */
    deferredMaxRunningPerTenant: number;
    /** Deferred class: queued+scheduled runs per tenant; over it a new run is refused (429). */
    deferredMaxQueuedPerTenant: number;
    /** Deferred queue workers per node (the deferred share of a node; default half of `runConcurrency`, at least 1). */
    deferredConcurrency: number;
    /** A deferred / scheduled run that has not started this long after it became due is failed as `expired`. */
    deferredMaxWaitMs: number;
    /** Callback delivery workers per node (own queue). */
    runCallbackConcurrency: number;
    /** On shutdown: how long to wait for runs executing on this node before marking them `interrupted`. Below the shutdown timeout. */
    runDrainTimeoutMs: number;
    /** How often the trigger scheduler looks for due slots. */
    triggerTickMs: number;
    /** A missed trigger slot older than this is skipped (at most one catch-up fire). */
    triggerMisfireGraceMs: number;
    /** Concurrent agent chat turns per node (the `agent` queue). */
    chatConcurrency: number;
    /**
     * The message store migration at boot (conversationStoreBootMigration.ts): a tenant whose conversations still keep
     * their transcript inline, or carry room rotation fields, is migrated before the node serves. Off: the boot only
     * warns, and `scripts/migrate-conversation-messages.ts` is run by hand.
     */
    messageStoreBootMigration: boolean;
    /** Incoming trigger webhooks (`POST /api/public/hooks/:tenantId/:hookId`). */
    webhooks: {
      /** Largest accepted delivery body (min 16 KiB, max 25 MiB). */
      bodyLimitBytes: number;
      /** Runs one trigger's webhook starts per minute; 0 = off. */
      rateLimitPerMinute: number;
    };
    /** Importing an agent from a definition document (`POST /api/agents/import/document[/preview]`). */
    import: {
      /** Largest document accepted, in bytes (min 16 KiB, max 25 MiB). */
      maxDocumentBytes: number;
    };
    /** Reminders agents set for themselves (`reminder_set`): the platform ceilings over every agent's own settings. */
    reminders: {
      /** Off = the reminder tools are never offered and due reminders are not run. */
      enabled: boolean;
      minDelaySeconds: number;
      maxHorizonHours: number;
      maxActivePerSession: number;
      maxFiresPerSession: number;
      /** Repeating reminders: the ceilings over every agent's `reminders.recurring`. */
      recurring: {
        /** Off = no agent is offered `repeat` and running series stop at their next occurrence. */
        enabled: boolean;
        maxActiveSeriesPerUser: number;
        maxDurationDays: number;
        maxOccurrences: number;
        maxPerMonth: number;
      };
    };
    /** Canvases (src/lib/canvas): the limits every agent's canvas tools and the people editing canvases work within. */
    canvas: {
      /** Off = no agent is offered the canvas tools (the stored canvases stay readable). */
      enabled: boolean;
      /** Largest content of one version, in bytes (UTF-8). */
      maxContentBytes: number;
      /** Canvases one conversation may make. */
      maxPerConversation: number;
      /** Versions kept per canvas besides version 1 (older ones are pruned). */
      maxVersions: number;
      /** Bytes of every version of one person's canvases. */
      maxBytesPerOwner: number;
      /** Find/replace pairs in one `canvas_edit` call. */
      maxEditsPerCall: number;
      /** The active canvas's content is put in the turn's context up to this many bytes. */
      stateInlineBytes: number;
      /** Bytes `canvas_read` returns per call. */
      readChunkBytes: number;
    };
  };

  /**
   * Outgoing webhook subscriptions (`webhook_endpoints` / `webhook_deliveries`).
   * The retry schedule is the wait after each failed attempt, in seconds: with
   * the default seven entries a delivery is tried up to eight times.
   */
  webhooks: {
    /** Per-attempt timeout. */
    timeoutMs: number;
    /** Deliveries sent at once per node. */
    concurrency: number;
    /** Wait before retry 1, 2, ... after a failed attempt (seconds). */
    retryScheduleSeconds: number[];
    /** An endpoint failing continuously for longer than this is disabled. */
    autoDisableHours: number;
    /** Delivery rows older than this are deleted by the reconciler's retention pass. */
    deliveryRetentionDays: number;
  };

  /**
   * Central log retention (src/lib/retention, docs/guide/data-retention.md):
   * one queue-driven sweep ages out every registered log collection by its
   * data class. Durations here are the deployment defaults; a tenant policy
   * may change them within each class's range.
   */
  retention: {
    /** Off = no scheduled sweep. A manual purge ("Clean now") still runs: every node keeps consuming the queue. */
    enabled: boolean;
    /**
     * Scheduled sweeps only count what they would remove, except for the classes in `enforceClasses` and a pilot
     * tenant's `enforceTenants` (manual purges always act). Off = every class acts.
     */
    dryRun: boolean;
    /**
     * Classes the scheduled sweep enforces while `dryRun` is on (`RETENTION_ENFORCE_CLASSES`, comma-separated):
     * they delete or redact, every other class only counts. An unknown class name refuses start-up.
     */
    enforceClasses: RetentionClassId[];
    /**
     * Pilot tenants (`RETENTION_ENFORCE_TENANTS`, `slug:class,class;slug2:class`): classes enforced for that tenant
     * on top of `enforceClasses`, while `dryRun` is on. Keyed by tenant slug or database name.
     */
    enforceTenants: Record<string, RetentionClassId[]>;
    /** Seconds between scheduled sweeps (min 60). */
    intervalSeconds: number;
    /** Wall-clock budget of one sweep job before it hands the rest to a follow-up job (10..840 s). */
    budgetSeconds: number;
    /** Rows deleted or redacted per statement (50..5000). */
    batchSize: number;
    /** A shortened duration takes effect this many hours after it is saved (0..168; 0 = at once). */
    shortenDelayHours: number;
    /** The audit class floor no tenant setting or manual purge can go below (min 30). */
    auditMinDays: number;
    /** How long destruction records (audit rows of service `retention`) are kept (min 1095). */
    recordsDays: number;
    /** Deployment default per data class (`RETENTION_<CLASS>_DAYS`); unset = the class's built-in default. */
    classDays: Partial<Record<'content' | 'telemetry' | 'trace' | 'jobs' | 'metrics' | 'alerts' | 'audit' | 'usage' | 'results' | 'conversations', number>>;
    /**
     * The longest duration per data class on this deployment (`RETENTION_<CLASS>_MAX_DAYS`, optional): it lowers the
     * class ceiling (the class maximum on SaaS; on-prem none, so 3650 days) for every tenant, policy and per-entity
     * setting alike; unset = no deployment cap. Never below the class floor (a floor beats every cap).
     */
    classMaxDays: Partial<Record<'content' | 'telemetry' | 'trace' | 'jobs' | 'metrics' | 'alerts' | 'audit' | 'usage' | 'results' | 'conversations', number>>;
    /**
     * Days a lower cap waits before it shortens anything (0..90): a lower plan cap over the policy, and any new or lower
     * cap over a per-entity setting (src/lib/retention/planCaps.ts).
     */
    planDowngradeGraceDays: number;
  };

  /** Tenant offboarding (src/lib/tenancy/offboarding.ts, docs/guide/data-retention.md "Tenant offboarding"). */
  offboarding: {
    /** Export window: days between a deletion request and the purge, when the request names none (0..365). */
    windowDays: number;
    /** Years the billing records (credit ledger, monthly plan meters) outlive the tenant (1..30). */
    billingYears: number;
  };

  /**
   * MCP gateway bounds (docs/guide/configuration.md, "MCP Gateway"): how much a
   * failed tool call and an MCP server's request log keep, how many SSE streams
   * the process holds, and what the public (unauthenticated) endpoints accept.
   * Each is clamped to a floor that keeps it usable; where a limit can be
   * switched off, `0` does it.
   */
  mcp: {
    /** Longest error message (chars) a failed tool call hands back to its caller. Min 256. */
    errorMessageMaxChars: number;
    /** Longest `lastError.message` (chars) stored on an MCP server record. Min 64. */
    lastErrorMaxChars: number;
    /** An identical `lastError` is not written again within this window (ms); 0 = write every time. */
    lastErrorThrottleMs: number;
    /** Longest tool name (chars) stored in an MCP request-log row. Min 16. */
    logToolNameMaxChars: number;
    /** Longest caller user-agent (chars) stored with an MCP request-log row. Min 16. */
    logUserAgentMaxChars: number;
    /** Store the `params._meta` an MCP host sends with a tool call in the request-log row's `_client.meta`. */
    logClientMeta: boolean;
    /** Largest serialized `_client.meta` (bytes) kept per request-log row; keys beyond it are dropped. Min 256. */
    logClientMetaMaxBytes: number;
    /**
     * Browser origins allowed to call the MCP endpoints, besides the app's own
     * (`APP_URL`). A request that sends an `Origin` header not on the list is
     * refused with 403; a request without one (server-side MCP clients) is not
     * affected. Entries are exact origins or `*.example.com` wildcards.
     */
    allowedOrigins: string[];
    /** `serverInfo.name` the gateway answers `initialize` with. */
    serverInfoName: string;

    /**
     * OAuth 2.0 upstreams (`upstreamAuth.type: 'oauth2'`): whose connection a call uses. A server shares one
     * connection (`tenant`) or uses each person's own (`user`); the rest decides what happens when a person's own
     * connection is needed and cannot be asked for.
     */
    oauth: {
      /** `MCP_OAUTH_DEFAULT_CONNECTION_MODE`: the mode of a server that has none set (and the form's default). */
      defaultConnectionMode: 'tenant' | 'user';
      /**
       * `MCP_OAUTH_TENANT_FALLBACK`: a server may choose "the person's own, else the shared connection"
       * (`user_then_tenant`). Off (default): that mode is refused when saved and a stored one acts as `user`.
       */
      tenantFallback: boolean;
      /**
       * `MCP_OAUTH_UNATTENDED_RUNS`: a per-user server in a run with no one present (trigger, schedule, flow,
       * background): `deny` (default) refuses the call; `accountable_user` uses the connection of the person the
       * run is accountable to (who set the trigger up).
       */
      unattendedRuns: 'deny' | 'accountable_user';
      /**
       * `MCP_OAUTH_PERSON_CHANNELS`: a per-user server called for a verified person where no sign-in can be asked
       * for (a messaging channel, the API, an MCP client, a voice session): `own` (default) uses that person's own
       * connection when they have one; `deny` always refuses.
       */
      personChannels: 'own' | 'deny';
      /** `MCP_OAUTH_NOTIFY_REFUSED`: e-mail the person whose connection a refused call needed (at most once a day per server). */
      notifyRefused: boolean;
      /** `MCP_OAUTH_AUTHORIZE_TIMEOUT_SECONDS`: how long a paused agent turn waits for the person to connect. Min 60. */
      authorizeTimeoutSeconds: number;
    };

    /**
     * What a server's tool list may bring in when its tools are discovered (create, refresh, the Tools service's MCP
     * tools). Each is a positive number with a floor; a blank, zero, negative or unreadable value takes the default,
     * so the bound cannot be switched off by a slip (raise it to allow more).
     */
    discovery: {
      /** `MCP_MAX_TOOLS_PER_SERVER`: most tools kept from one server's list, the rest dropped. Min 1. */
      maxTools: number;
      /** `MCP_MAX_DISCOVERY_BYTES`: most bytes of the whole tool list (as received). Min 64 KiB. */
      maxBytes: number;
      /** `MCP_MAX_TOOL_SCHEMA_BYTES`: most bytes of one tool's input schema; a bigger one is flagged for review. Min 1 KiB. */
      maxSchemaBytes: number;
    };

    /**
     * `MCP_DEFAULT_CALL_RATE_LIMIT_PER_MINUTE`: tool calls per caller and server per minute for a server that has no
     * rate-limit rules of its own; its own rules replace this. 0 = no default limit. Whole number 0..1,000,000 (the
     * largest a server rule may be); blank, negative or unreadable takes the default.
     */
    defaultCallRateLimitPerMinute: number;

    /** Calls to the upstream an OpenAPI or remote MCP server points at. */
    upstream: {
      /** Largest response body (bytes) read from an upstream; a bigger one fails the call. Min 64 KiB. */
      maxResponseBytes: number;
      /** Longest a whole upstream call may take (ms), headers and body together. Min 1000. */
      timeoutMs: number;
    };

    /** The SSE transport: `GET .../sse` opens a stream, `POST .../message?sessionId=` feeds it. */
    sse: {
      /** Open streams per process; 0 = no cap. Public streams stop at 75% of it so token callers keep room. */
      maxSessions: number;
      /** Open streams one client address may hold on the public endpoints; 0 = no cap. */
      maxSessionsPerIp: number;
      /** A stream that has received no message for this long (ms) is closed; 0 = never. */
      idleTimeoutMs: number;
      /** A stream whose unsent backlog exceeds this many bytes is closed; 0 = unbounded. */
      maxBufferedBytes: number;
      /** Interval (ms) of the comment frame that keeps an idle stream alive; 0 = none. */
      keepaliveMs: number;
    };

    /** Stdio (npx/uvx) servers run as subprocesses of this process, from one pool shared by all tenants. */
    stdio: {
      /**
       * Whether stdio servers may run as subprocesses of this process. A
       * subprocess is a process of this host under the gateway's own operating
       * system user, with that user's file access and network reach: it is not
       * isolated, and creating or editing such a server needs admin-level MCP
       * permission. Default: on for a self-hosted deployment, off for a hosted
       * (`saas`) one; `MCP_STDIO_ENABLED` set to `false`, `0`, `no` or `off`
       * (any case) turns it off and any other value turns it on. Sandbox
       * execution is a separate mode and is not affected.
       */
      enabled: boolean;
      /** Subprocesses running at once, all tenants together. */
      maxConcurrent: number;
      /** Subprocesses one tenant may run at once; 0 = only `maxConcurrent` limits. Default: half the pool, at least 1. */
      maxConcurrentPerTenant: number;
      /** Longest one stdio run may take (ms), from start to answer. Min 1000; an unset, blank, zero or unreadable value takes the default. */
      timeoutMs: number;
      /** Most one stdio run may write to its standard output (bytes). Min 65536; an unset, blank, zero or unreadable value takes the default. */
      maxOutputBytes: number;
      /**
       * `MCP_STDIO_PACKAGE_ALLOWLIST`: the packages a stdio server may name, comma separated: an exact package name,
       * `@scope/*` or a `prefix*` pattern. Empty (default) = no restriction. Entries are kept as written (trimmed,
       * blanks and repeats dropped; matching is the runner's), and no entry is ever dropped for its shape, so a
       * mistyped list restricts instead of silently allowing everything.
       */
      packageAllowlist: string[];
      /**
       * `MCP_STDIO_NPM_REGISTRY`: the npm registry every stdio child uses, forced over the server's own settings.
       * Empty (default) = not locked. An http(s) address; anything else is not applied and is reported as a
       * configuration error (a production start-up refuses it). May hold credentials: never logged.
       */
      npmRegistry: string;
      /** `MCP_STDIO_PYTHON_INDEX_URL`: the same for the Python package index (uv / pip). Empty = not locked. */
      pythonIndexUrl: string;
      /**
       * `MCP_STDIO_ENFORCE_PIN_AT_RUN` (default on): a stdio server whose package is not an exact version fails at
       * run time, not only when it is saved. Off for a transition (`false`, `0`, `no` or `off`, any case; any other
       * value, blank included, is on).
       */
      enforcePinAtRun: boolean;
      /**
       * `MCP_STDIO_ISOLATE_HOME` (default on): each tenant's children get their own HOME and package cache under the
       * data directory. Off (`false`, `0`, `no` or `off`, any case) = the gateway user's HOME and caches, as before;
       * any other value, blank included, is on.
       */
      isolateHome: boolean;
    };

    /** `/api/public/mcp/...`, the endpoints of servers whose access mode is `public`. */
    public: {
      /** Requests per client address and endpoint per minute; 0 = no limit. */
      rateLimitPerMinute: number;
      /**
       * Requests per endpoint per minute from all callers together, whatever
       * address they appear to come from; 0 = no limit. Default: twenty times
       * `rateLimitPerMinute`.
       */
      endpointRateLimitPerMinute: number;
      /** Largest request body (bytes) a public POST may carry. Min 1024. */
      bodyLimitBytes: number;
      /** Tool calls one tenant may have running at once across its public endpoints; 0 = no limit. */
      maxInflightPerTenant: number;
      /** Largest request/response payload (bytes) a public call stores in the request log. Min 256. */
      logPayloadLimitBytes: number;
      /** Longest string (chars) a public tool call may carry in its arguments, at any depth. Min 256. */
      maxArgumentChars: number;
    };
  };
}

/* ------------------------------------------------------------------ */
/*  Helpers                                                           */
/* ------------------------------------------------------------------ */

/**
 * The run-timing knobs, clamped to values that cannot wedge the system: a 0
 * heartbeat would spin a hot interval, a stale window at or below the
 * heartbeat would fail every live run as `worker_lost`, and a 0 sync timeout
 * would 504 every call before it starts.
 */
function boundedAgentRunConfig(source: ConfigSource) {
  const atLeast = (value: number, min: number) => (Number.isFinite(value) ? Math.max(value, min) : min);
  const runHeartbeatIntervalMs = atLeast(int(source, 'AGENT_RUN_HEARTBEAT_INTERVAL_MS', 15_000), 1_000);
  const runConcurrency = atLeast(int(source, 'AGENT_RUN_CONCURRENCY', 4), 1);
  return {
    runHeartbeatIntervalMs,
    runHeartbeatStaleMs: atLeast(int(source, 'AGENT_RUN_HEARTBEAT_STALE_MS', 45_000), runHeartbeatIntervalMs * 3),
    runConcurrency,
    runRequeueAfterMs: atLeast(int(source, 'AGENT_RUN_REQUEUE_AFTER_MS', 120_000), 10_000),
    runMaxActivePerTenant: atLeast(int(source, 'AGENT_RUN_MAX_ACTIVE_PER_TENANT', 250), 0),
    runMaxActivePerProject: atLeast(int(source, 'AGENT_RUN_MAX_ACTIVE_PER_PROJECT', 0), 0),
    deferredMaxRunningPerTenant: atLeast(int(source, 'AGENT_DEFERRED_MAX_RUNNING_PER_TENANT', 2), 1),
    deferredMaxQueuedPerTenant: atLeast(int(source, 'AGENT_DEFERRED_MAX_QUEUED_PER_TENANT', 10_000), 1),
    deferredConcurrency: atLeast(int(source, 'AGENT_DEFERRED_CONCURRENCY', Math.max(1, Math.floor(runConcurrency / 2))), 1),
    deferredMaxWaitMs: atLeast(int(source, 'AGENT_DEFERRED_MAX_WAIT_MS', 86_400_000), 60_000),
    runCallbackConcurrency: atLeast(int(source, 'AGENT_RUN_CALLBACK_CONCURRENCY', 4), 1),
    // Shutdown also has to stop servers and flush; the drain gets what is left after 3 s of that.
    runDrainTimeoutMs: Math.min(
      atLeast(int(source, 'AGENT_RUN_DRAIN_TIMEOUT_MS', 10_000), 0),
      atLeast(int(source, 'SHUTDOWN_TIMEOUT_MS', 15_000) - 3_000, 0),
    ),
    triggerTickMs: atLeast(int(source, 'AGENT_TRIGGER_TICK_MS', 30_000), 5_000),
    triggerMisfireGraceMs: atLeast(int(source, 'AGENT_TRIGGER_MISFIRE_GRACE_MS', 3_600_000), 0),
    chatConcurrency: atLeast(int(source, 'AGENT_CHAT_CONCURRENCY', 4), 1),
    messageStoreBootMigration: bool(source, 'AGENT_MESSAGE_STORE_BOOT_MIGRATION', true),
    webhooks: {
      bodyLimitBytes: Math.min(atLeast(int(source, 'AGENT_WEBHOOK_BODY_LIMIT_BYTES', 5_242_880), 16_384), 26_214_400),
      rateLimitPerMinute: atLeast(int(source, 'AGENT_WEBHOOK_RATE_LIMIT_PER_MINUTE', 60), 0),
    },
    import: {
      maxDocumentBytes: Math.min(atLeast(int(source, 'AGENT_IMPORT_MAX_DOCUMENT_BYTES', 2 * 1024 * 1024), 16_384), 26_214_400),
    },
    reminders: {
      enabled: bool(source, 'AGENT_REMINDERS_ENABLED', true),
      minDelaySeconds: atLeast(int(source, 'AGENT_REMINDER_MIN_DELAY_SECONDS', 60), 30),
      // A scheduled run may start at most 30 days ahead.
      maxHorizonHours: Math.min(atLeast(int(source, 'AGENT_REMINDER_MAX_HORIZON_HOURS', 168), 1), 720),
      maxActivePerSession: atLeast(int(source, 'AGENT_REMINDER_MAX_ACTIVE_PER_SESSION', 10), 1),
      maxFiresPerSession: atLeast(int(source, 'AGENT_REMINDER_MAX_FIRES_PER_SESSION', 100), 1),
      recurring: {
        enabled: bool(source, 'AGENT_REMINDER_SERIES_ENABLED', true),
        maxActiveSeriesPerUser: Math.min(atLeast(int(source, 'AGENT_REMINDER_SERIES_MAX_ACTIVE_PER_USER', 20), 1), 100),
        maxDurationDays: Math.min(atLeast(int(source, 'AGENT_REMINDER_SERIES_MAX_DAYS', 90), 1), 366),
        maxOccurrences: Math.min(atLeast(int(source, 'AGENT_REMINDER_SERIES_MAX_OCCURRENCES', 90), 1), 1000),
        maxPerMonth: Math.min(atLeast(int(source, 'AGENT_REMINDER_SERIES_MAX_PER_MONTH', 744), 1), 744),
      },
    },
    canvas: {
      enabled: bool(source, 'AGENT_CANVAS_ENABLED', true),
      // A version is one database row: at most 4 MB whatever is set.
      maxContentBytes: Math.min(atLeast(int(source, 'AGENT_CANVAS_MAX_CONTENT_BYTES', 256 * 1024), 1024), 4 * 1024 * 1024),
      maxPerConversation: atLeast(int(source, 'AGENT_CANVAS_MAX_PER_CONVERSATION', 20), 1),
      maxVersions: atLeast(int(source, 'AGENT_CANVAS_MAX_VERSIONS', 100), 2),
      maxBytesPerOwner: atLeast(int(source, 'AGENT_CANVAS_MAX_BYTES_PER_OWNER', 50 * 1024 * 1024), 64 * 1024),
      maxEditsPerCall: Math.min(atLeast(int(source, 'AGENT_CANVAS_MAX_EDITS_PER_CALL', 20), 1), 100),
      stateInlineBytes: Math.min(atLeast(int(source, 'AGENT_CANVAS_STATE_INLINE_BYTES', 24 * 1024), 0), 256 * 1024),
      readChunkBytes: Math.min(atLeast(int(source, 'AGENT_CANVAS_READ_CHUNK_BYTES', 64 * 1024), 4 * 1024), 1024 * 1024),
    },
  };
}

/**
 * `MCP_STDIO_ENABLED` when set (`false`, `0`, `no` or `off`, any case, turn it
 * off). Unset: on for a self-hosted deployment, off for a hosted (SaaS) one,
 * where a subprocess would run on a host shared by tenants. The self-hosted
 * default stays on (creating such a server needs admin-level MCP permission);
 * the runner's own notes and the configuration guide describe what that means.
 */
function stdioEnabled(source: ConfigSource, onPrem: boolean): boolean {
  const raw = source.get('MCP_STDIO_ENABLED');
  if (raw === undefined || raw.trim() === '') return onPrem;
  return !['false', '0', 'no', 'off'].includes(raw.trim().toLowerCase());
}

/** On unless set to `false`, `0`, `no` or `off` (any case): unset, blank or any other value is on. */
function onUnlessOff(source: ConfigSource, key: string): boolean {
  const raw = source.get(key);
  if (raw === undefined || raw.trim() === '') return true;
  return !['false', '0', 'no', 'off'].includes(raw.trim().toLowerCase());
}

/**
 * The stdio subprocess pool and one tenant's share of it. The share defaults to
 * half the pool (at least 1) so that one tenant cannot hold every slot; an unset,
 * negative or unreadable value takes the default, and 0 leaves the pool as the
 * only limit. A run's time and output limits are bounded like the other MCP time
 * and byte limits: a minimum, and the default for anything that is not a
 * positive number.
 */
function stdioPoolConfig(source: ConfigSource, onPrem: boolean, problems: SettingProblems) {
  const maxConcurrent = Math.max(int(source, 'MCP_STDIO_MAX_CONCURRENT', 8), 0);
  const share = int(source, 'MCP_STDIO_MAX_CONCURRENT_PER_TENANT', -1);
  return {
    enabled: stdioEnabled(source, onPrem),
    maxConcurrent,
    maxConcurrentPerTenant: share >= 0 ? share : Math.max(Math.floor(maxConcurrent / 2), 1),
    // A limit of 0 (or NaN) would stop every run at once, so these two never take one: blank, zero, negative or
    // unreadable falls back to the default, and a value under the minimum is raised to it.
    timeoutMs: Math.max(positiveInt(source, 'MCP_STDIO_TIMEOUT_MS', 90_000), 1000),
    maxOutputBytes: Math.max(positiveInt(source, 'MCP_STDIO_MAX_OUTPUT_BYTES', 8 * 1024 * 1024), 64 * 1024),
    // The package controls. The two switches are on unless switched off, like MCP_STDIO_ENABLED: a value that is
    // not "off" must never turn a protection off. The list keeps every entry it is given (see `AppConfig`).
    packageAllowlist: [...new Set(list(source, 'MCP_STDIO_PACKAGE_ALLOWLIST', []))],
    npmRegistry: packageSourceUrl(source, 'MCP_STDIO_NPM_REGISTRY', problems),
    pythonIndexUrl: packageSourceUrl(source, 'MCP_STDIO_PYTHON_INDEX_URL', problems),
    enforcePinAtRun: onUnlessOff(source, 'MCP_STDIO_ENFORCE_PIN_AT_RUN'),
    isolateHome: onUnlessOff(source, 'MCP_STDIO_ISOLATE_HOME'),
  };
}

/**
 * What a server's tool list may bring in. The floors keep each bound usable; a blank, zero, negative or unreadable
 * value takes the default (`positiveInt`), so a slip cannot remove the bound. Raise it to allow more.
 */
function mcpDiscoveryConfig(source: ConfigSource) {
  return {
    maxTools: positiveInt(source, 'MCP_MAX_TOOLS_PER_SERVER', 500),
    maxBytes: Math.max(positiveInt(source, 'MCP_MAX_DISCOVERY_BYTES', 8 * 1024 * 1024), 64 * 1024),
    maxSchemaBytes: Math.max(positiveInt(source, 'MCP_MAX_TOOL_SCHEMA_BYTES', 64 * 1024), 1024),
  };
}

/** The largest `max` an operator's own MCP rate-limit rule may have (`MCP_RATE_LIMIT_MAX`, rateLimitRules.ts). */
const MCP_DEFAULT_RATE_LIMIT_CEILING = 1_000_000;

/**
 * Whole number from 0 (digits only, spaces around it ignored). A blank, a sign, a fraction, an exponent, text or a
 * number too large to be exact takes the fallback: `int` would read `-5` as -5, and `1e5` as 1.
 */
function wholeNumber(source: ConfigSource, key: string, fallback: number): number {
  const raw = source.get(key)?.trim();
  if (!raw || !/^\d+$/.test(raw)) return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : fallback;
}

/**
 * The address of a package source the gateway forces on every stdio child (an npm registry, a Python index). Unset or
 * blank: '' (not locked). An http(s) address is kept as written, trimmed; the credentials it may hold are the
 * operator's choice and are never logged. Anything else is not applied ('') and is reported as an error (a production
 * start-up refuses it): a lock that quietly does nothing is worse than none. The message does not repeat the value.
 */
function packageSourceUrl(source: ConfigSource, key: string, problems: SettingProblems): string {
  const raw = source.get(key);
  if (raw === undefined || raw.trim() === '') return '';
  const value = raw.trim();
  try {
    const url = new URL(value);
    if ((url.protocol === 'http:' || url.protocol === 'https:') && url.hostname !== '') return value;
  } catch {
    // reported below
  }
  problems.errors.push({
    key,
    message: `${key} is not an http or https address (value not shown), so the package source is not locked. `
      + `Use a full address such as https://registry.example.com/, or leave ${key} unset.`,
  });
  return '';
}

/** The endpoint-wide request rate defaults to this many times the per-address one. */
const ENDPOINT_RATE_FACTOR = 20;

/**
 * The public MCP endpoints' request rates. The rate for an endpoint as a whole
 * defaults to twenty times the per-address one; an unset or negative value takes
 * that default, and 0 turns the endpoint-wide rate off on its own.
 */
function publicRateConfig(source: ConfigSource) {
  const rateLimitPerMinute = Math.max(int(source, 'MCP_PUBLIC_RATE_LIMIT_PER_MINUTE', 300), 0);
  const endpointRate = int(source, 'MCP_PUBLIC_ENDPOINT_RATE_LIMIT_PER_MINUTE', -1);
  return {
    rateLimitPerMinute,
    endpointRateLimitPerMinute: endpointRate >= 0 ? endpointRate : rateLimitPerMinute * ENDPOINT_RATE_FACTOR,
  };
}

/** A list of retention class names; an unknown one is an error start-up refuses (enforcement decides what is deleted). */
function retentionClassList(key: string, raw: string[], problems: SettingProblems): RetentionClassId[] {
  const unknown = raw.filter((name) => !isRetentionClassId(name));
  if (unknown.length > 0) {
    problems.errors.push({
      key,
      message: `${key} names unknown retention classes: ${unknown.map(printableSetting).join(', ')}. `
        + `Use: ${RETENTION_CLASS_IDS.join(', ')}.`,
      alwaysFatal: true,
    });
  }
  return [...new Set(raw.filter(isRetentionClassId))];
}

function retentionEnforceTenants(source: ConfigSource, problems: SettingProblems): Record<string, RetentionClassId[]> {
  const key = 'RETENTION_ENFORCE_TENANTS';
  // No prototype: an entry named `__proto__` or `constructor` is an entry like any other.
  const out: Record<string, RetentionClassId[]> = Object.create(null);
  for (const [index, entry] of semicolonList(source, key, []).entries()) {
    const colon = entry.indexOf(':');
    const tenant = colon > 0 ? entry.slice(0, colon).trim() : '';
    const classes = colon > 0 ? entry.slice(colon + 1).split(',').map((s) => s.trim()).filter(Boolean) : [];
    if (!tenant || classes.length === 0) {
      problems.errors.push({
        key,
        message: `${key} entry ${index + 1} is not \`<tenant slug>:<class>[,<class>...]\`.`,
        alwaysFatal: true,
      });
      continue;
    }
    out[tenant] = [...new Set([...(Object.hasOwn(out, tenant) ? out[tenant] : []), ...retentionClassList(key, classes, problems)])];
  }
  return out;
}

function retentionConfig(source: ConfigSource, problems: SettingProblems): AppConfig['retention'] {
  const classDays: AppConfig['retention']['classDays'] = {};
  const classMaxDays: AppConfig['retention']['classMaxDays'] = {};
  for (const id of ['content', 'telemetry', 'trace', 'jobs', 'metrics', 'alerts', 'audit', 'usage', 'results', 'conversations'] as const) {
    const days = positiveInt(source, `RETENTION_${id.toUpperCase()}_DAYS`, 0);
    if (days > 0) classDays[id] = days;
    const maxDays = positiveInt(source, `RETENTION_${id.toUpperCase()}_MAX_DAYS`, 0);
    if (maxDays > 0) classMaxDays[id] = maxDays;
  }
  return {
    enabled: bool(source, 'RETENTION_ENGINE_ENABLED', true),
    // Upgrades must not start deleting data unannounced: an operator turns the sweep on, class by class.
    dryRun: bool(source, 'RETENTION_DRY_RUN', true),
    enforceClasses: retentionClassList('RETENTION_ENFORCE_CLASSES', list(source, 'RETENTION_ENFORCE_CLASSES', []), problems),
    enforceTenants: retentionEnforceTenants(source, problems),
    intervalSeconds: Math.max(int(source, 'RETENTION_INTERVAL_SECONDS', 3600), 60),
    budgetSeconds: Math.min(Math.max(int(source, 'RETENTION_BUDGET_SECONDS', 240), 10), 840),
    batchSize: Math.min(Math.max(int(source, 'RETENTION_BATCH_SIZE', 500), 50), 5000),
    shortenDelayHours: Math.min(Math.max(int(source, 'RETENTION_SHORTEN_DELAY_HOURS', 24), 0), 168),
    auditMinDays: Math.max(int(source, 'RETENTION_AUDIT_MIN_DAYS', 365), 30),
    recordsDays: Math.max(int(source, 'RETENTION_RECORDS_DAYS', 1095), 1095),
    classDays,
    classMaxDays,
    planDowngradeGraceDays: Math.min(Math.max(int(source, 'RETENTION_PLAN_DOWNGRADE_GRACE_DAYS', 14), 0), 90),
  };
}

function str(source: ConfigSource, key: string, fallback: string): string {
  return source.get(key) ?? fallback;
}

/** The providers a deployment can offer an OAuth app of (`OAUTH_APP_<PROVIDER>_CLIENT_ID`); see `AppConfig.oauthApps`. */
export const DEPLOYMENT_OAUTH_PROVIDERS = [
  'google', 'microsoft', 'atlassian', 'github', 'salesforce', 'notion', 'asana', 'monday', 'calendly', 'bitbucket',
] as const;
export type DeploymentOAuthProvider = (typeof DEPLOYMENT_OAUTH_PROVIDERS)[number];

export interface DeploymentOAuthClient {
  provider: DeploymentOAuthProvider;
  clientId: string;
  clientSecret: string;
  /** Microsoft only: the Entra directory the app signs in to. */
  directory?: string;
}

function deploymentOAuthClients(source: ConfigSource): DeploymentOAuthClient[] {
  const clients: DeploymentOAuthClient[] = [];
  for (const provider of DEPLOYMENT_OAUTH_PROVIDERS) {
    const env = `OAUTH_APP_${provider.toUpperCase()}`;
    const clientId = str(source, `${env}_CLIENT_ID`, '').trim();
    const clientSecret = str(source, `${env}_CLIENT_SECRET`, '').trim();
    if (!clientId || !clientSecret) continue;
    const directory = provider === 'microsoft' ? str(source, `${env}_DIRECTORY`, '').trim() || 'organizations' : undefined;
    clients.push({ provider, clientId, clientSecret, ...(directory ? { directory } : {}) });
  }
  return clients;
}

/** The official public download of the Mac app (the default of NATIVE_APPS_MAC_DOWNLOAD_URL). */
export const DEFAULT_NATIVE_MAC_DOWNLOAD_URL = 'https://cognipeerappreleases.blob.core.windows.net/releases/macos/stable/Cognipeer.dmg';

/** An http(s) URL: unset gives the fallback, an empty value gives '' (hidden), anything that is not http(s) gives ''. */
function httpUrl(source: ConfigSource, key: string, fallback: string): string {
  const raw = source.get(key);
  if (raw === undefined) return fallback;
  const value = raw.trim();
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? value : '';
  } catch {
    return '';
  }
}

function int(source: ConfigSource, key: string, fallback: number): number {
  const raw = source.get(key);
  if (raw === undefined || raw === '') return fallback;
  const parsed = parseInt(raw, 10);
  return Number.isNaN(parsed) ? fallback : parsed;
}

/**
 * A plain positive integer (digits only). Anything else, including zero, '1e5'
 * or '100,000', is treated as unset and falls back; `int` would read the last
 * two as 1 and 100.
 */
function positiveInt(source: ConfigSource, key: string, fallback: number): number {
  const raw = source.get(key)?.trim();
  if (!raw || !/^\d+$/.test(raw)) return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 1 ? value : fallback;
}

function bool(source: ConfigSource, key: string, fallback: boolean): boolean {
  const raw = source.get(key);
  if (raw === undefined || raw === '') return fallback;
  return raw === 'true' || raw === '1';
}

function list(source: ConfigSource, key: string, fallback: string[]): string[] {
  const raw = source.get(key);
  if (!raw || raw.trim() === '') return fallback;
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

/** The per-address limit on the client and public APIs a hosted deployment starts with (CLIENT_API_IP_RATE_LIMIT_PER_MINUTE unset). */
export const DEFAULT_SAAS_CLIENT_API_IP_RATE_LIMIT_PER_MINUTE = 600;

/** Like `list`, split on `;` (for entries whose own value is a comma-separated list). */
function semicolonList(source: ConfigSource, key: string, fallback: string[]): string[] {
  const raw = source.get(key);
  if (!raw || raw.trim() === '') return fallback;
  return raw.split(';').map((s) => s.trim()).filter(Boolean);
}

/**
 * An unrecognised value silently becomes `fallback`. Only for settings where that is harmless (a log format);
 * a setting that decides where data goes, or how strict a security check is, uses `choice`.
 */
function oneOf<T extends string>(
  source: ConfigSource,
  key: string,
  allowed: T[],
  fallback: T,
): T {
  const raw = source.get(key);
  if (raw && allowed.includes(raw as T)) return raw as T;
  return fallback;
}

type SettingProblems = AppConfig['settings'];

/** A value short and plain enough to repeat in a log line (never a pasted connection string or secret). */
function printableSetting(raw: string): string {
  return /^[A-Za-z0-9_.-]{1,32}$/.test(raw.trim()) ? `"${raw.trim()}"` : '(value not shown)';
}

/**
 * A setting that decides where data goes, or how strict a security check is. Unset or blank keeps `fallback`. A
 * value is matched trimmed and in any case, against `allowed` and then `aliases`; a match written differently is
 * used and noted in `problems.notices`. Any other value is an error in `problems.errors`, which start-up refuses in
 * every environment: `oneOf` would use the fallback instead, and a typo would quietly send the data elsewhere (an
 * empty, ephemeral database, a queue that lives in one process's memory) or relax a check (open signup, a warning
 * where a refusal was meant).
 *
 * A refused value reads as `refusedAs` (by default `fallback`), for code that reads the config without the start-up
 * check, such as a script. A security setting passes its strictest value there.
 */
function choice<T extends string>(
  source: ConfigSource,
  key: string,
  allowed: readonly T[],
  fallback: T,
  problems: SettingProblems,
  aliases: Readonly<Record<string, T>> = {},
  refusedAs: T = fallback,
): T {
  const raw = source.get(key);
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = raw.trim().toLowerCase();
  const resolved = (allowed as readonly string[]).includes(value)
    ? (value as T)
    : Object.prototype.hasOwnProperty.call(aliases, value) ? aliases[value] : undefined;
  if (resolved === undefined) {
    problems.errors.push({
      key,
      message: `${key}=${printableSetting(raw)} is not a value this build recognises. `
        + `Use one of: ${[...allowed, ...Object.keys(aliases)].join(', ')}; or leave ${key} unset for ${fallback}.`,
      alwaysFatal: true,
    });
    return refusedAs;
  }
  if (resolved !== raw) {
    problems.notices.push(`${key}=${printableSetting(raw)} is read as ${resolved}; set ${key}=${resolved}.`);
  }
  return resolved;
}

/**
 * A duration in milliseconds that must not be misread: digits only, 0 included. Anything else is an error start-up
 * refuses in every environment (`int` would read `60s` as 60 ms, and `1e5` as 1).
 */
function strictMilliseconds(source: ConfigSource, key: string, fallback: number, problems: SettingProblems): number {
  const raw = source.get(key);
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw.trim());
  if (/^\d+$/.test(raw.trim()) && Number.isSafeInteger(value)) return value;
  problems.errors.push({
    key,
    message: `${key}=${printableSetting(raw)} is not a whole number of milliseconds. Use digits only (0 turns it off), `
      + `or leave ${key} unset for ${fallback}.`,
    alwaysFatal: true,
  });
  return fallback;
}

const DEFAULT_APP_URL = 'http://localhost:3000';

function resolveAppUrl(source: ConfigSource): string {
  return source.get('APP_URL')?.trim()
    || source.get('NEXT_PUBLIC_APP_URL')?.trim()
    || DEFAULT_APP_URL;
}

/** A host name as written in a setting: lower-case, without a leading `*.` or surrounding dots. */
function hostSetting(source: ConfigSource, key: string): string {
  return (source.get(key) ?? '').trim().toLowerCase().replace(/^\*\./, '').replace(/^\.+|\.+$/g, '');
}

const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** Why a configured host name is not one (a scheme, a port, a path or a bad label), or null. */
function hostNameProblem(value: string): string | null {
  if (value.length > 253) return 'is longer than 253 characters';
  const labels = value.split('.');
  if (labels.length < 2) return 'must have at least two labels (e.g. portal.example.com)';
  if (!labels.every((label) => DNS_LABEL.test(label))) {
    return 'must be a host name only: letters, digits and hyphens per label, no scheme, port or path';
  }
  return null;
}

/** Lower-case host of a URL, or '' when it does not parse. */
function urlHost(value: string): string {
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** The portal host settings that cannot work: a bad name, or one that would swallow the Console host. */
function validatePortalHost(cfg: AppConfig): ConfigValidationError[] {
  const errors: ConfigValidationError[] = [];
  const { baseDomain, fixedHost, fixedHostTenant } = cfg.portalHost;
  const consoleHost = urlHost(cfg.app.url);
  if (baseDomain) {
    const problem = hostNameProblem(baseDomain);
    if (problem) {
      errors.push({ key: 'PORTAL_BASE_DOMAIN', message: `PORTAL_BASE_DOMAIN ${problem}.` });
    } else if (consoleHost === baseDomain || consoleHost.endsWith(`.${baseDomain}`)) {
      // `console.example.com` under `example.com` would be read as the portals of a workspace named "console".
      errors.push({
        key: 'PORTAL_BASE_DOMAIN',
        message: `PORTAL_BASE_DOMAIN must not contain the Cognipeer host (${consoleHost}, from APP_URL). Use a domain of its own, e.g. portal.${baseDomain}.`,
      });
    }
  }
  if (fixedHost) {
    const problem = hostNameProblem(fixedHost);
    if (problem) {
      errors.push({ key: 'PORTAL_HOST', message: `PORTAL_HOST ${problem}.` });
    } else if (fixedHost === consoleHost) {
      errors.push({ key: 'PORTAL_HOST', message: 'PORTAL_HOST must not be the Cognipeer host (APP_URL): portals need a host of their own.' });
    }
  }
  if (fixedHostTenant && !fixedHost) {
    errors.push({ key: 'PORTAL_HOST_TENANT', message: 'PORTAL_HOST_TENANT is set without PORTAL_HOST.' });
  }
  return errors;
}

function validateProductionAppUrl(value: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return 'must be an absolute http(s) URL';
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return 'must use the http or https protocol';
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    hostname === 'localhost'
    || hostname.endsWith('.localhost')
    || hostname === '::1'
    || hostname === '0.0.0.0'
    || hostname.startsWith('127.')
  ) {
    return 'must not point to a loopback address';
  }

  return null;
}

/* ------------------------------------------------------------------ */
/*  Config Builder                                                    */
/* ------------------------------------------------------------------ */

/** `WEBHOOK_RETRY_SCHEDULE_SECONDS`: positive integers, comma separated; unusable input keeps the default. */
const DEFAULT_WEBHOOK_RETRY_SCHEDULE_SECONDS = [60, 300, 1800, 7200, 21600, 43200, 86400];
function webhookRetrySchedule(source: ConfigSource): number[] {
  const parsed = list(source, 'WEBHOOK_RETRY_SCHEDULE_SECONDS', [])
    .map((entry) => Number(entry))
    .filter((seconds) => Number.isFinite(seconds) && seconds > 0)
    .map((seconds) => Math.floor(seconds));
  return parsed.length > 0 ? parsed : DEFAULT_WEBHOOK_RETRY_SCHEDULE_SECONDS;
}

/** `HF_ENDPOINT`: an http(s) URL of a Hugging Face mirror or proxy; anything else keeps the public Hub. */
const DEFAULT_HF_ENDPOINT = 'https://huggingface.co';
function huggingFaceEndpoint(raw: string | undefined): AppConfig['huggingFace'] {
  const value = (raw ?? '').trim().replace(/\/+$/, '');
  if (!value) return { endpoint: DEFAULT_HF_ENDPOINT, custom: false };
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return { endpoint: DEFAULT_HF_ENDPOINT, custom: false };
    return { endpoint: value, custom: value !== DEFAULT_HF_ENDPOINT };
  } catch {
    return { endpoint: DEFAULT_HF_ENDPOINT, custom: false };
  }
}

function buildConfig(source: ConfigSource): AppConfig {
  const nodeEnv = str(source, 'NODE_ENV', 'development');
  const settings: SettingProblems = { errors: [], notices: [] };
  const databaseProvider = choice(source, 'DB_PROVIDER', DATABASE_PROVIDERS, 'sqlite', settings, DATABASE_PROVIDER_ALIASES);
  const smtpUser = str(source, 'SMTP_USER', '');
  const smtpPass = str(source, 'SMTP_PASS', '');
  const sendGridApiKey = str(source, 'SENDGRID_API_KEY', '');
  const hasExplicitSmtpTransport = Boolean(
    source.get('SMTP_HOST') || smtpUser || smtpPass,
  );
  const useSendGrid = Boolean(sendGridApiKey && !hasExplicitSmtpTransport);
  // SQLite is the self-hosted default, so it decides the mode unless an operator says otherwise.
  // It also decides the MongoDB layout (MONGODB_SINGLE_DATABASE defaults to on for onprem), so it is read strictly.
  const deploymentMode = choice(
    source,
    'DEPLOYMENT_MODE',
    ['saas', 'onprem'],
    databaseProvider === 'sqlite' ? 'onprem' : 'saas',
    settings,
  );

  return {
    nodeEnv,
    settings,

    deployment: {
      mode: deploymentMode,
      isOnPrem: deploymentMode === 'onprem',
    },

    build: {
      version: str(source, 'CONSOLE_VERSION', '').trim(),
    },

    docs: {
      baseUrl: normalizeDocsBaseUrl(source.get('DOCS_BASE_URL')),
    },

    huggingFace: huggingFaceEndpoint(source.get('HF_ENDPOINT')),

    cowork: {
      runtimes: onUnlessOff(source, 'COWORK_RUNTIMES'),
    },

    services: {
      disabled: list(source, 'CONSOLE_DISABLED_SERVICES', []),
      enabled: list(source, 'CONSOLE_ENABLED_SERVICES', []),
    },

    license: {
      offlinePublicKey: str(source, 'OFFLINE_LICENSE_PUBLIC_KEY', ''),
      offlinePublicKeyPath: str(source, 'OFFLINE_LICENSE_PUBLIC_KEY_PATH', ''),
      issuer: str(source, 'OFFLINE_LICENSE_ISSUER', 'cognipeer'),
      audience: str(source, 'OFFLINE_LICENSE_AUDIENCE', 'cognipeer-console'),
      graceDays: int(source, 'LICENSE_GRACE_DAYS', 14),
    },

    storage: {
      dataDir: str(source, 'DATA_DIR', './data'),
    },

    pii: {
      nerModelPath: str(source, 'PII_NER_MODEL_PATH', ''),
      nerMaxConcurrent: int(source, 'PII_NER_MAX_CONCURRENT', 2),
    },

    database: {
      provider: databaseProvider,
      uri: str(source, 'MONGODB_URI', ''),
      mainDbName: str(source, 'MAIN_DB_NAME', 'console_main'),
      dataDir: str(source, 'SQLITE_DATA_DIR', './data'),
      minPoolSize: int(source, 'MONGODB_MIN_POOL_SIZE', 2),
      maxPoolSize: int(source, 'MONGODB_MAX_POOL_SIZE', 10),
      connectTimeoutMs: int(source, 'MONGODB_CONNECT_TIMEOUT_MS', 10000),
      socketTimeoutMs: int(source, 'MONGODB_SOCKET_TIMEOUT_MS', 45000),
      serverSelectionTimeoutMs: int(source, 'MONGODB_SERVER_SELECTION_TIMEOUT_MS', 30000),
      tenantScopeMismatch: choice(source, 'DB_TENANT_SCOPE_MISMATCH', ['error', 'warn'], 'warn', settings, {}, 'error'),
      singleDatabase: bool(
        source,
        'MONGODB_SINGLE_DATABASE',
        deploymentMode === 'onprem' && databaseProvider === 'mongodb',
      ),
      tenantScopeStrict: source.get('TENANT_SCOPE_STRICT') === '1',
      postgres: {
        url: str(source, 'DATABASE_URL', ''),
        migrationUrl: str(source, 'DATABASE_MIGRATION_URL', ''),
        appRole: str(source, 'PG_APP_ROLE', ''),
        poolMax: int(source, 'PG_POOL_MAX', 10),
        poolMin: int(source, 'PG_POOL_MIN', 0),
        idleTimeoutMs: int(source, 'PG_IDLE_TIMEOUT_MS', 30000),
        connectTimeoutMs: int(source, 'PG_CONNECT_TIMEOUT_MS', 10000),
        statementTimeoutMs: strictMilliseconds(source, 'PG_STATEMENT_TIMEOUT_MS', 60_000, settings),
        maxLifetimeSeconds: int(source, 'PG_MAX_LIFETIME_S', 0),
        ssl: choice<'require' | 'no-verify' | 'disable' | ''>(source, 'PG_SSL', ['require', 'no-verify', 'disable'], '', settings, {}, 'require'),
      },
    },

    iam: {
      validateRequests: source.get('IAM_VALIDATE_REQUESTS') === '1',
      strictRegistration: source.get('AUTHZ_STRICT_REGISTRATION') === '1',
      // Decides how strict an access check is, so it is read strictly: a typo is refused at start-up (and reads as
      // `closed` for code that skips the start-up check), never quietly the open default.
      sharedResourceOnOutage: choice<'open' | 'closed'>(
        source, 'AUTHZ_SHARED_RESOURCE_ON_OUTAGE', ['open', 'closed'], 'open', settings, {}, 'closed',
      ),
    },

    evaluation: {
      invoker: source.get('EVALUATION_INVOKER') === 'gateway' ? 'gateway' : 'direct',
      runStaleMs: positiveInt(source, 'EVALUATION_RUN_STALE_MS', 600_000),
      runHeartbeatMs: positiveInt(source, 'EVALUATION_RUN_HEARTBEAT_MS', 30_000),
      runCancelPollMs: positiveInt(source, 'EVALUATION_RUN_CANCEL_POLL_MS', 5_000),
      targetTimeoutMs: positiveInt(source, 'EVALUATION_TARGET_TIMEOUT_MS', 180_000),
      agentTimeoutMs: positiveInt(source, 'EVALUATION_AGENT_TIMEOUT_MS', 600_000),
      judgeTimeoutMs: positiveInt(source, 'EVALUATION_JUDGE_TIMEOUT_MS', 120_000),
    },

    auth: {
      jwtSecret: str(source, 'JWT_SECRET', 'jwt-key-change-me'),
      jwtExpiresIn: str(source, 'JWT_EXPIRES_IN', '7d'),
      providerEncryptionSecret: str(source, 'PROVIDER_ENCRYPTION_SECRET', ''),
      providerEncryptionSecretPrevious: [...new Set(list(source, 'PROVIDER_ENCRYPTION_SECRET_PREVIOUS', []))],
      loginTenantScan: bool(source, 'AUTH_LOGIN_TENANT_SCAN', true),
      loginAccountMaxAttempts: Math.max(0, int(source, 'AUTH_LOGIN_ACCOUNT_MAX_ATTEMPTS', 20)),
      passwordChangeEndsSessions: bool(source, 'AUTH_PASSWORD_CHANGE_ENDS_SESSIONS', true),
    },

    registration: {
      mode: choice(source, 'REGISTRATION_MODE', ['open', 'beta', 'disabled'], 'open', settings, {}, 'disabled'),
      bootstrapOrgName: str(source, 'BOOTSTRAP_ORG_NAME', ''),
      bootstrapAdminEmail: str(source, 'BOOTSTRAP_ADMIN_EMAIL', ''),
      bootstrapAdminPassword: str(source, 'BOOTSTRAP_ADMIN_PASSWORD', ''),
      bootstrapAdminName: str(source, 'BOOTSTRAP_ADMIN_NAME', 'Administrator'),
    },

    support: {
      baseUrl: str(source, 'SUPPORT_BASE_URL', '').replace(/\/$/, ''),
      crmApiUrl: str(source, 'SUPPORT_CRM_API_URL', '').replace(/\/$/, ''),
      handoffSecret: str(source, 'SUPPORT_HANDOFF_SECRET', ''),
    },

    oauthApps: {
      deployment: deploymentOAuthClients(source),
    },

    nativeApps: {
      enabled: bool(source, 'NATIVE_APPS_ENABLED', true),
      macDownloadUrl: httpUrl(source, 'NATIVE_APPS_MAC_DOWNLOAD_URL', DEFAULT_NATIVE_MAC_DOWNLOAD_URL),
      iosDownloadUrl: httpUrl(source, 'NATIVE_APPS_IOS_DOWNLOAD_URL', ''),
      tunnelMacDownloadUrl: httpUrl(source, 'NATIVE_APPS_TUNNEL_MAC_DOWNLOAD_URL', ''),
      tunnelWindowsDownloadUrl: httpUrl(source, 'NATIVE_APPS_TUNNEL_WINDOWS_DOWNLOAD_URL', ''),
    },

    smtp: {
      host: str(source, 'SMTP_HOST', useSendGrid ? 'smtp.sendgrid.net' : 'smtp.gmail.com'),
      port: int(source, 'SMTP_PORT', 587),
      secure: bool(source, 'SMTP_SECURE', false),
      user: smtpUser || (useSendGrid ? 'apikey' : ''),
      pass: smtpPass || (useSendGrid ? sendGridApiKey : ''),
      from: str(source, 'SMTP_FROM', '')
        || (useSendGrid ? str(source, 'SENDGRID_FROM_EMAIL', '') : smtpUser),
    },

    gateway: {
      requestTimeoutMs: int(source, 'GATEWAY_REQUEST_TIMEOUT_MS', 120000),
      retryEnabled: bool(source, 'GATEWAY_RETRY_ENABLED', true),
      retryMaxAttempts: int(source, 'GATEWAY_RETRY_MAX_ATTEMPTS', 3),
      retryInitialDelayMs: int(source, 'GATEWAY_RETRY_INITIAL_DELAY_MS', 200),
      circuitBreakerEnabled: bool(source, 'GATEWAY_CIRCUIT_BREAKER_ENABLED', true),
      circuitBreakerThreshold: int(source, 'GATEWAY_CIRCUIT_BREAKER_THRESHOLD', 5),
      circuitBreakerResetMs: int(source, 'GATEWAY_CIRCUIT_BREAKER_RESET_MS', 30000),
    },

    guardrail: {
      defaultFailMode: oneOf(source, 'GUARDRAIL_DEFAULT_FAIL_MODE', ['auto', 'open'], 'auto'),
    },

    cache: {
      provider: choice(source, 'CACHE_PROVIDER', ['none', 'memory', 'redis'], 'memory', settings),
      ttlSeconds: int(source, 'CACHE_TTL_SECONDS', 300),
      redis: {
        url: str(source, 'REDIS_URL', ''),
        keyPrefix: str(source, 'REDIS_KEY_PREFIX', 'console:'),
      },
    },

    rateLimit: {
      provider: choice(source, 'RATE_LIMIT_PROVIDER', ['mongodb', 'memory', 'redis'], 'mongodb', settings),
      syncIntervalMs: int(source, 'RATE_LIMIT_SYNC_INTERVAL_MS', 5000),
      maxTrackedKeys: positiveInt(source, 'RATE_LIMIT_MAX_TRACKED_KEYS', 100_000),
      clientApiIpPerMinute: Math.max(0, int(
        source,
        'CLIENT_API_IP_RATE_LIMIT_PER_MINUTE',
        deploymentMode === 'saas' && list(source, 'TRUSTED_PROXIES', []).length > 0
          ? DEFAULT_SAAS_CLIENT_API_IP_RATE_LIMIT_PER_MINUTE
          : 0,
      )),
    },

    quota: {
      policyCacheTtlSeconds: int(source, 'QUOTA_POLICY_CACHE_TTL_SECONDS', 30),
    },

    logging: {
      level: oneOf(source, 'LOG_LEVEL', ['error', 'warn', 'info', 'debug'], nodeEnv === 'production' ? 'info' : 'debug'),
      format: oneOf(source, 'LOG_FORMAT', ['json', 'pretty'], nodeEnv === 'production' ? 'json' : 'pretty'),
      logRequestBody: bool(source, 'LOG_REQUEST_BODY', false),
      logResponseBody: bool(source, 'LOG_RESPONSE_BODY', false),
    },

    cors: {
      enabled: bool(source, 'CORS_ENABLED', false),
      allowedOrigins: list(source, 'CORS_ALLOWED_ORIGINS', []),
      maxAge: int(source, 'CORS_MAX_AGE', 86400),
    },

    health: {
      endpointEnabled: bool(source, 'HEALTH_ENDPOINT_ENABLED', true),
      entityMetricsFlushMs: Math.max(int(source, 'ENTITY_METRICS_FLUSH_MS', 30_000), 1_000),
      entityMetricsRetentionDays: Math.max(int(source, 'ENTITY_METRICS_RETENTION_DAYS', 45), 1),
      entityMetricsMaxBufferedRows: Math.max(int(source, 'ENTITY_METRICS_MAX_BUFFERED_ROWS', 50_000), 100),
      entityMetricsMaxBufferedRowsPerTenant: Math.max(int(source, 'ENTITY_METRICS_MAX_BUFFERED_ROWS_PER_TENANT', 10_000), 100),
      tracingStaleSessionMinutes: Math.max(int(source, 'TRACING_STALE_SESSION_MINUTES', 360), 5),
      tracingFinalizerIntervalMs: Math.max(int(source, 'TRACING_FINALIZER_INTERVAL_MS', 300_000), 10_000),
      alertChannelTimeoutMs: Math.max(int(source, 'ALERT_CHANNEL_TIMEOUT_MS', 10_000), 1_000),
      defaultAlertRulesOnCreate: bool(source, 'ALERT_DEFAULT_RULES_ON_CREATE', true),
    },

    network: {
      trustedProxies: list(source, 'TRUSTED_PROXIES', []),
    },

    limits: {
      bodySize: str(source, 'NEXT_BODY_SIZE_LIMIT', '10mb'),
      tracingMaxBodySizeMb: int(source, 'TRACING_MAX_BODY_SIZE_MB', 10),
      fileUploadMaxMb: int(source, 'FILE_UPLOAD_MAX_MB', 50),
      // Empty list disables the allowlist (any MIME accepted). When non-empty,
      // only listed types are accepted. Wildcards like "image/*" are honored.
      fileUploadAllowedMimeTypes: list(source, 'FILE_UPLOAD_ALLOWED_MIME_TYPES', []),
    },

    ocr: {
      defaultLanguages: list(source, 'OCR_DEFAULT_LANGUAGES', ['tr', 'en']),
      maxPages: positiveInt(source, 'OCR_MAX_PAGES', 100),
      maxPagesLimit: positiveInt(source, 'OCR_MAX_PAGES_LIMIT', 500),
      modelConcurrency: positiveInt(source, 'OCR_MODEL_CONCURRENCY', 4),
      localConcurrency: positiveInt(source, 'OCR_LOCAL_CONCURRENCY', 1),
      localMaxDocs: positiveInt(source, 'OCR_LOCAL_MAX_DOCS', 1),
      callTimeoutMs: positiveInt(source, 'OCR_CALL_TIMEOUT_MS', 180_000),
      documentTimeoutMs: positiveInt(source, 'OCR_DOCUMENT_TIMEOUT_MS', 900_000),
      inlineTimeoutMs: positiveInt(source, 'OCR_INLINE_TIMEOUT_MS', 120_000),
      tessdataDir: str(source, 'OCR_TESSDATA_DIR', '').trim(),
    },

    app: {
      url: resolveAppUrl(source),
      shutdownTimeoutMs: int(source, 'SHUTDOWN_TIMEOUT_MS', 15000),
    },

    portalHost: {
      baseDomain: hostSetting(source, 'PORTAL_BASE_DOMAIN'),
      fixedHost: hostSetting(source, 'PORTAL_HOST'),
      fixedHostTenant: str(source, 'PORTAL_HOST_TENANT', '').trim().toLowerCase(),
    },

    providerRuntime: {
      cacheTtlSeconds: int(source, 'PROVIDER_RUNTIME_CACHE_TTL_SECONDS', 300),
      disposeGraceSeconds: int(source, 'PROVIDER_RUNTIME_DISPOSE_GRACE_SECONDS', 300),
    },

    browser: {
      concurrencyProvider: oneOf(source, 'BROWSER_CONCURRENCY_PROVIDER', ['memory'] as const, 'memory'),
      defaultMaxConcurrent: int(source, 'BROWSER_DEFAULT_MAX_CONCURRENT', 10),
      defaultIdleTimeoutMs: int(source, 'BROWSER_DEFAULT_IDLE_TIMEOUT_MS', 5 * 60 * 1000),
      defaultMaxLifetimeMs: int(source, 'BROWSER_DEFAULT_MAX_LIFETIME_MS', 30 * 60 * 1000),
      defaultActionTimeoutMs: int(source, 'BROWSER_DEFAULT_ACTION_TIMEOUT_MS', 15 * 1000),
      defaultNavigationTimeoutMs: int(source, 'BROWSER_DEFAULT_NAVIGATION_TIMEOUT_MS', 30 * 1000),
      headless: bool(source, 'BROWSER_HEADLESS', true),
      viewportWidth: int(source, 'BROWSER_VIEWPORT_WIDTH', 1280),
      viewportHeight: int(source, 'BROWSER_VIEWPORT_HEIGHT', 800),
      reaperIntervalMs: int(source, 'BROWSER_REAPER_INTERVAL_MS', 30 * 1000),
      defaultArtifactBucketKey: str(source, 'BROWSER_DEFAULT_ARTIFACT_BUCKET', 'browser-artifacts'),
      blockPrivateNetwork: bool(source, 'BROWSER_BLOCK_PRIVATE_NETWORK', true),
      chromiumExtraArgs: list(source, 'BROWSER_CHROMIUM_EXTRA_ARGS', []),
      ignoreCertificateErrors: bool(source, 'BROWSER_IGNORE_CERTIFICATE_ERRORS', false),
    },

    outboundHttp: {
      blockPrivateNetwork: bool(source, 'OUTBOUND_HTTP_BLOCK_PRIVATE_NETWORK', true),
      allowedHosts: list(source, 'OUTBOUND_HTTP_ALLOWED_HOSTS', []),
      crawlerAllowPrivateOptIn: bool(
        source,
        'CRAWLER_ALLOW_PRIVATE_NETWORK_OPT_IN',
        deploymentMode === 'onprem',
      ),
      crawlerResolvedPrivatePolicy: choice(
        source,
        'CRAWLER_RESOLVED_PRIVATE_POLICY',
        ['refuse', 'warn'],
        deploymentMode === 'onprem' ? 'warn' : 'refuse',
        settings,
        {},
        'refuse',
      ),
      providerPrivateNetworks: semicolonList(source, 'PROVIDER_PRIVATE_NETWORKS', []),
      providerPrivateNetworksDeny: list(source, 'PROVIDER_PRIVATE_NETWORKS_DENY', []),
      defaultTimeoutMs: int(source, 'OUTBOUND_HTTP_DEFAULT_TIMEOUT_MS', 30_000),
      providerRuntimeGuard: choice(source, 'PROVIDER_RUNTIME_GUARD', ['enforce', 'warn'], 'warn', settings, {}, 'enforce'),
    },

    systemModels: {
      openai: {
        apiKey: str(source, 'SYSTEM_OPENAI_API_KEY', ''),
        organizationId: str(source, 'SYSTEM_OPENAI_ORG_ID', ''),
      },
      bedrock: {
        accessKeyId: str(source, 'SYSTEM_BEDROCK_ACCESS_KEY_ID', ''),
        secretAccessKey: str(source, 'SYSTEM_BEDROCK_SECRET_ACCESS_KEY', ''),
        region: str(source, 'SYSTEM_BEDROCK_REGION', 'us-east-1'),
      },
      together: {
        apiKey: str(source, 'SYSTEM_TOGETHER_API_KEY', ''),
      },
      vertex: {
        projectId: str(source, 'SYSTEM_VERTEX_PROJECT_ID', ''),
        location: str(source, 'SYSTEM_VERTEX_LOCATION', 'us-central1'),
        serviceAccountKey: str(source, 'SYSTEM_VERTEX_SERVICE_ACCOUNT_KEY', ''),
      },
    },

    node: {
      role: oneOf(source, 'NODE_ROLE', ['main', 'worker', 'all'] as const, 'all'),
      name: str(source, 'NODE_NAME', ''),
      url: str(source, 'NODE_URL', ''),
      tags: list(source, 'NODE_TAGS', []),
      heartbeatMs: int(source, 'NODE_HEARTBEAT_MS', 10_000),
      offlineAfterMs: int(source, 'NODE_OFFLINE_AFTER_MS', 30_000),
      defaultNodeName: str(source, 'CLUSTER_DEFAULT_NODE_NAME', ''),
    },

    queue: {
      provider: choice(source, 'QUEUE_PROVIDER', ['auto', 'memory', 'bullmq'] as const, 'auto', settings),
      redis: {
        url: str(source, 'QUEUE_REDIS_URL', ''),
        prefix: str(source, 'QUEUE_PREFIX', 'console:q:'),
      },
      defaultAttempts: int(source, 'QUEUE_DEFAULT_ATTEMPTS', 3),
      defaultBackoffMs: int(source, 'QUEUE_DEFAULT_BACKOFF_MS', 1_000),
    },

    queues: {
      redteamScanConcurrency: positiveInt(source, 'REDTEAM_SCAN_CONCURRENCY', 2),
      datasetGenConcurrency: positiveInt(source, 'DATASET_GEN_CONCURRENCY', 2),
      evaluationRunConcurrency: positiveInt(source, 'EVALUATION_RUN_CONCURRENCY', 2),
      analysisRunConcurrency: positiveInt(source, 'ANALYSIS_RUN_CONCURRENCY', 2),
      analysisMaxRunConversations: positiveInt(source, 'ANALYSIS_MAX_RUN_CONVERSATIONS', 5000),
      ragIngestConcurrency: positiveInt(source, 'RAG_INGEST_CONCURRENCY', 2),
      ragIngestBootResumeMax: positiveInt(source, 'RAG_INGEST_BOOT_RESUME_MAX', 500),
      ragReindexConcurrency: positiveInt(source, 'RAG_REINDEX_CONCURRENCY', 1),
      vectorMigrationConcurrency: positiveInt(source, 'VECTOR_MIGRATION_CONCURRENCY', 2),
      crawlerRunConcurrency: positiveInt(source, 'CRAWLER_RUN_CONCURRENCY', 2),
      crawlerRestartOrphanedRuns: source.get('CRAWLER_RESTART_ORPHANED_RUNS') !== 'false',
      browserActionConcurrency: positiveInt(source, 'BROWSER_ACTION_CONCURRENCY', 4),
      batchItemConcurrency: positiveInt(source, 'BATCH_ITEM_CONCURRENCY', 4),
      batchMaxRequests: positiveInt(source, 'BATCH_MAX_REQUESTS', 10_000),
      snapshotJobConcurrency: positiveInt(source, 'SNAPSHOT_JOB_CONCURRENCY', 2),
      mcpInvokeConcurrency: positiveInt(source, 'MCP_INVOKE_CONCURRENCY', 4),
    },

    agent: {
      syncTimeoutMs: Math.max(int(source, 'AGENT_SYNC_TIMEOUT_MS', 600_000), 5_000),
      backgroundMaxDurationMs: Math.max(int(source, 'AGENT_BACKGROUND_MAX_DURATION_MS', 1_800_000), 10_000),
      runRetentionDays: Math.max(int(source, 'AGENT_RUN_RETENTION_DAYS', 30), 1),
      sessionEventRetentionDays: Math.max(int(source, 'AGENT_SESSION_EVENT_RETENTION_DAYS', 30), 1),
      stateMaxBytes: Math.min(Math.max(int(source, 'AGENT_STATE_MAX_BYTES', DEFAULT_AGENT_STATE_MAX_BYTES), 100_000), 15_000_000),
      ...boundedAgentRunConfig(source),
      durableRuns: bool(source, 'AGENT_DURABLE_RUNS', true),
      checkpointIntervalMs: Math.max(int(source, 'AGENT_CHECKPOINT_INTERVAL_MS', 10_000), 1_000),
      runMaxRecoveries: Math.min(Math.max(int(source, 'AGENT_RUN_MAX_RECOVERIES', 2), 0), 10),
    },

    webhooks: {
      timeoutMs: Math.max(int(source, 'WEBHOOK_TIMEOUT_MS', 10_000), 1_000),
      concurrency: Math.max(int(source, 'WEBHOOK_CONCURRENCY', 8), 1),
      retryScheduleSeconds: webhookRetrySchedule(source),
      autoDisableHours: Math.max(int(source, 'WEBHOOK_AUTO_DISABLE_HOURS', 72), 1),
      deliveryRetentionDays: Math.max(int(source, 'WEBHOOK_DELIVERY_RETENTION_DAYS', 30), 1),
    },

    retention: retentionConfig(source, settings),

    offboarding: {
      windowDays: Math.min(Math.max(int(source, 'TENANT_OFFBOARDING_WINDOW_DAYS', 30), 0), 365),
      billingYears: Math.min(Math.max(int(source, 'TENANT_OFFBOARDING_BILLING_YEARS', 10), 1), 30),
    },

    mcp: {
      errorMessageMaxChars: Math.max(int(source, 'MCP_ERROR_MESSAGE_MAX_CHARS', 8 * 1024), 256),
      lastErrorMaxChars: Math.max(int(source, 'MCP_LAST_ERROR_MAX_CHARS', 2 * 1024), 64),
      lastErrorThrottleMs: Math.max(int(source, 'MCP_LAST_ERROR_THROTTLE_MS', 60_000), 0),
      logToolNameMaxChars: Math.max(int(source, 'MCP_LOG_TOOL_NAME_MAX_CHARS', 200), 16),
      logUserAgentMaxChars: Math.max(int(source, 'MCP_LOG_USER_AGENT_MAX_CHARS', 300), 16),
      logClientMeta: bool(source, 'MCP_LOG_CLIENT_META', true),
      logClientMetaMaxBytes: Math.max(int(source, 'MCP_LOG_CLIENT_META_MAX_BYTES', 2048), 256),
      allowedOrigins: list(source, 'MCP_ALLOWED_ORIGINS', []),
      serverInfoName: str(source, 'MCP_SERVER_INFO_NAME', 'cognipeer-mcp-gateway').trim() || 'cognipeer-mcp-gateway',
      discovery: mcpDiscoveryConfig(source),
      defaultCallRateLimitPerMinute: Math.min(
        wholeNumber(source, 'MCP_DEFAULT_CALL_RATE_LIMIT_PER_MINUTE', 1200),
        MCP_DEFAULT_RATE_LIMIT_CEILING,
      ),
      oauth: {
        defaultConnectionMode: oneOf(source, 'MCP_OAUTH_DEFAULT_CONNECTION_MODE', ['tenant', 'user'], 'tenant'),
        tenantFallback: bool(source, 'MCP_OAUTH_TENANT_FALLBACK', false),
        unattendedRuns: oneOf(source, 'MCP_OAUTH_UNATTENDED_RUNS', ['deny', 'accountable_user'], 'deny'),
        personChannels: oneOf(source, 'MCP_OAUTH_PERSON_CHANNELS', ['own', 'deny'], 'own'),
        notifyRefused: bool(source, 'MCP_OAUTH_NOTIFY_REFUSED', true),
        authorizeTimeoutSeconds: Math.max(int(source, 'MCP_OAUTH_AUTHORIZE_TIMEOUT_SECONDS', 900), 60),
      },
      upstream: {
        maxResponseBytes: Math.max(int(source, 'MCP_UPSTREAM_MAX_RESPONSE_BYTES', 8 * 1024 * 1024), 64 * 1024),
        timeoutMs: Math.max(int(source, 'MCP_UPSTREAM_TIMEOUT_MS', 90_000), 1000),
      },
      sse: {
        maxSessions: Math.max(int(source, 'MCP_SSE_MAX_SESSIONS', 2000), 0),
        maxSessionsPerIp: Math.max(int(source, 'MCP_SSE_MAX_SESSIONS_PER_IP', 50), 0),
        idleTimeoutMs: Math.max(int(source, 'MCP_SSE_IDLE_TIMEOUT_MS', 30 * 60 * 1000), 0),
        maxBufferedBytes: Math.max(int(source, 'MCP_SSE_MAX_BUFFERED_BYTES', 8 * 1024 * 1024), 0),
        keepaliveMs: Math.max(int(source, 'MCP_SSE_KEEPALIVE_MS', 25_000), 0),
      },
      stdio: stdioPoolConfig(source, deploymentMode === 'onprem', settings),
      public: {
        ...publicRateConfig(source),
        bodyLimitBytes: Math.max(int(source, 'MCP_PUBLIC_BODY_LIMIT_BYTES', 1024 * 1024), 1024),
        maxInflightPerTenant: Math.max(int(source, 'MCP_PUBLIC_MAX_INFLIGHT_PER_TENANT', 100), 0),
        logPayloadLimitBytes: Math.max(int(source, 'MCP_PUBLIC_LOG_PAYLOAD_LIMIT_BYTES', 16 * 1024), 256),
        maxArgumentChars: Math.max(int(source, 'MCP_PUBLIC_MAX_ARGUMENT_CHARS', 32 * 1024), 256),
      },
    },
  };
}

/* ------------------------------------------------------------------ */
/*  Validation                                                        */
/* ------------------------------------------------------------------ */

export interface ConfigValidationError {
  key: string;
  message: string;
  /**
   * Start-up refuses it in every environment, not only in production (configRefusesToStart): running on would
   * put the data somewhere else than the operator asked for, or relax a security check.
   */
  alwaysFatal?: boolean;
}

/** Whether start-up must stop on these errors: any error in production, an `alwaysFatal` one everywhere. */
export function configRefusesToStart(cfg: AppConfig, errors: readonly ConfigValidationError[]): boolean {
  if (errors.length === 0) return false;
  return cfg.nodeEnv === 'production' || errors.some((error) => error.alwaysFatal);
}

/** A DNS name (labels of letters, digits, `-` and `_`), an IPv4 address, or a bracketed IPv6 address. */
const LOG_HOST_RE = /^(?:[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?(?:\.[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?)*|\[[0-9A-Fa-f:.]{2,45}\])$/;

/** `host` or `host:port` (port 1-65535), or null. */
function hostEntryForLog(entry: string, allowPort: boolean): string | null {
  const match = /^(\[[^\]]*\]|[^:]*)(?::([0-9]{1,5}))?$/.exec(entry);
  if (!match || !LOG_HOST_RE.test(match[1])) return null;
  if (match[2] === undefined) return entry;
  const port = Number(match[2]);
  return allowPort && port >= 1 && port <= 65535 ? entry : null;
}

/**
 * Where a MongoDB connection string points, for a log line: the scheme and the hosts, never the credentials, the
 * database path or the options. Nothing of the string is shown unless it passes the rules of the driver's parser
 * (mongodb-connection-string-url) and stricter ones; otherwise a fixed text says why, without any part
 * of the string:
 *
 * - The user part must be separated by the only `@` in the string, with `: / ? # [ ] @` percent-encoded in the user
 *   name and password, as the driver requires.
 * - Without a user part nothing tells the hosts apart from a user and password whose `@` is missing (in
 *   `mongodb://user:1234/db` the driver reads a host `user` on port 1234), so they are not shown.
 * - Every host is a DNS name, an IPv4 or a bracketed IPv6 address with an optional port 1-65535; `mongodb+srv` takes
 *   one host and no port.
 */
export function mongoTargetForLog(uri: string): string {
  const notParsed = 'target not shown (URI could not be parsed)';
  const match = /^(mongodb|mongodb\+srv):\/\/(.*)$/.exec(uri);
  if (!match || /[^\x21-\x7e]/.test(uri)) return notParsed; // blanks, control or non-ASCII characters
  const [, scheme, afterScheme] = match;
  const at = afterScheme.indexOf('@');
  if (at === -1) return 'hosts not shown (the URI has no user part to tell them apart from)';
  if (afterScheme.indexOf('@', at + 1) !== -1) return notParsed;
  const userInfo = afterScheme.slice(0, at);
  const colon = userInfo.indexOf(':');
  const user = colon === -1 ? userInfo : userInfo.slice(0, colon);
  const password = colon === -1 ? '' : userInfo.slice(colon + 1);
  if (user === '' || /[:/?#[\]@]/.test(user) || /[:/?#[\]@]/.test(password)) return notParsed;
  try {
    decodeURIComponent(user);
    decodeURIComponent(password);
  } catch {
    return notParsed;
  }
  const afterUser = afterScheme.slice(at + 1);
  const hostsEnd = afterUser.search(/[/?]/);
  const hosts = (hostsEnd === -1 ? afterUser : afterUser.slice(0, hostsEnd)).split(',');
  const srv = scheme === 'mongodb+srv';
  if (srv && hosts.length !== 1) return notParsed;
  const shown = hosts.map((entry) => hostEntryForLog(entry, !srv));
  if (shown.some((entry) => entry === null)) return notParsed;
  return `${scheme}://${shown.join(',')}`;
}

/**
 * Where a PostgreSQL connection URL points, for a log line: `host:port/database`, never the user, the password or the
 * parameters. Nothing of the URL is shown unless it passes the rules of the driver's parser (pg-connection-string)
 * and stricter ones; otherwise a fixed text says why, without any part of the URL:
 *
 * - Only the URL form (`postgres://`, `postgresql://`); a key=value string is not shown.
 * - The user part must be separated by the only `@` in the URL, with `: / ? # [ ] @` percent-encoded in the user name
 *   and password.
 * - Without a user part nothing tells the host apart from a user and password whose `@` is missing (in
 *   `postgresql://user:1234/db` the driver reads a host `user` on port 1234), so it is not shown.
 * - One host (a DNS name, an IPv4 or a bracketed IPv6 address) with an optional port 1-65535, a plain database name,
 *   and no parameter that names another host, port or database (`host`, `hostaddr`, `port`, `dbname`).
 */
export function postgresTargetForLog(url: string): string {
  const notParsed = 'target not shown (URL could not be parsed)';
  const match = /^postgres(?:ql)?:\/\/(.*)$/.exec(url);
  if (!match || /[^\x21-\x7e]/.test(url)) return notParsed; // blanks, control or non-ASCII characters
  const afterScheme = match[1];
  const at = afterScheme.indexOf('@');
  if (at === -1) return 'host not shown (the URL has no user part to tell it apart from)';
  if (afterScheme.indexOf('@', at + 1) !== -1) return notParsed;
  const userInfo = afterScheme.slice(0, at);
  const colon = userInfo.indexOf(':');
  const user = colon === -1 ? userInfo : userInfo.slice(0, colon);
  const password = colon === -1 ? '' : userInfo.slice(colon + 1);
  if (user === '' || /[:/?#[\]@]/.test(user) || /[:/?#[\]@]/.test(password)) return notParsed;
  try {
    decodeURIComponent(user);
    decodeURIComponent(password);
  } catch {
    return notParsed;
  }
  const parts = /^([^/?#]*)(?:\/([^/?#]*))?(?:\?([^#]*))?$/.exec(afterScheme.slice(at + 1));
  if (!parts) return notParsed;
  const [, hostEntry, database = '', query = ''] = parts;
  const host = hostEntryForLog(hostEntry, true);
  if (host === null || (database !== '' && !/^[A-Za-z0-9_.-]{1,63}$/.test(database))) return notParsed;
  const redirects = query.split('&').some((pair) => ['host', 'hostaddr', 'port', 'dbname'].includes(pair.split('=')[0].toLowerCase()));
  if (redirects) return notParsed;
  return database === '' ? host : `${host}/${database}`;
}

/** A path or name from a setting, for a log line, when it is plain enough to repeat. */
function plainForLog(value: string, pattern: RegExp, what: string): string {
  return pattern.test(value) ? value : `(${what} not shown)`;
}

/** One start-up log line: the database provider in use and where it points, without credentials. */
export function describeDatabaseTarget(cfg: AppConfig): string {
  const { database } = cfg;
  const mainDb = plainForLog(database.mainDbName, /^[A-Za-z0-9_-]{1,64}$/, 'name');
  switch (database.provider) {
    case 'sqlite':
      return `Database: sqlite, data directory ${plainForLog(database.dataDir, /^[A-Za-z0-9_.\/~-]{1,256}$/, 'path')}, `
        + `main database ${mainDb}`;
    case 'mongodb':
      return `Database: mongodb, ${mongoTargetForLog(database.uri)}, main database ${mainDb}, `
        + (database.singleDatabase ? 'one database for every tenant' : 'one database per tenant');
    case 'postgres': {
      const timeout = database.postgres.statementTimeoutMs;
      return `Database: postgres, ${postgresTargetForLog(database.postgres.url)}, main database ${mainDb}, `
        + `statement timeout ${timeout > 0 ? `${timeout} ms` : 'off'}`;
    }
    default:
      // A provider added to DATABASE_PROVIDERS: give it a case above that names its target (without credentials).
      return `Database: ${String(database.provider)}`;
  }
}

/**
 * Validate critical config values.  Returns an array of problems.
 * An empty array means the config is valid.
 */
/**
 * Mirrors jose's own `secs()` duration grammar (the parser `SignJWT
 * .setExpirationTime` runs on a string), plus a bare number of seconds,
 * which jose accepts only as an actual number — so `JWT_EXPIRES_IN=604800`,
 * a perfectly reasonable thing for an operator to write, stays valid.
 * `token-manager.ts` normalizes it the same way.
 */
const JWT_DURATION_RE =
  /^(\d+|\d+\.\d+) ?(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w|years?|yrs?|y)$/i;

export function isParsableJwtDuration(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) return false;
  if (/^\d+$/.test(trimmed)) return true; // bare seconds
  return JWT_DURATION_RE.test(trimmed);
}

export function validateConfig(cfg: AppConfig): ConfigValidationError[] {
  const errors: ConfigValidationError[] = [...cfg.settings.errors];

  if (cfg.database.provider === 'mongodb' && !cfg.database.uri) {
    errors.push({ key: 'MONGODB_URI', message: 'MongoDB connection string is required when DB_PROVIDER=mongodb' });
  }
  if (cfg.database.provider === 'postgres' && !cfg.database.postgres.url) {
    errors.push({ key: 'DATABASE_URL', message: 'PostgreSQL connection string is required when DB_PROVIDER=postgres' });
  }
  if (!cfg.auth.jwtSecret) {
    errors.push({ key: 'JWT_SECRET', message: 'JWT secret is required for authentication' });
  } else if (cfg.auth.jwtSecret.length < 32) {
    errors.push({
      key: 'JWT_SECRET',
      message: 'JWT_SECRET must be at least 32 characters (use a high-entropy random value)',
    });
  }
  // Checked at BOOT, not at first login: `generateToken` hands this string
  // straight to jose's duration parser now (it used to silently coerce
  // anything unrecognised to 7 days), so an unparseable value would
  // otherwise surface as every login failing at runtime rather than as a
  // config error the operator sees while starting the process.
  if (!isParsableJwtDuration(cfg.auth.jwtExpiresIn)) {
    errors.push({
      key: 'JWT_EXPIRES_IN',
      message:
        `JWT_EXPIRES_IN="${cfg.auth.jwtExpiresIn}" is not a duration this build can parse. `
        + 'Use a number of seconds ("604800") or a value with a unit ("30m", "12h", "7d", "2 weeks").',
    });
  }
  if (!cfg.auth.providerEncryptionSecret) {
    errors.push({
      key: 'PROVIDER_ENCRYPTION_SECRET',
      message: 'PROVIDER_ENCRYPTION_SECRET is required to encrypt provider credentials at rest',
    });
  } else if (cfg.auth.providerEncryptionSecret.length < 32) {
    errors.push({
      key: 'PROVIDER_ENCRYPTION_SECRET',
      message: 'PROVIDER_ENCRYPTION_SECRET must be at least 32 characters',
    });
  } else if (cfg.auth.providerEncryptionSecret === cfg.auth.jwtSecret) {
    errors.push({
      key: 'PROVIDER_ENCRYPTION_SECRET',
      message: 'PROVIDER_ENCRYPTION_SECRET must not equal JWT_SECRET (use independent secrets)',
    });
  }
  const bootstrapEnvs = [
    cfg.registration.bootstrapOrgName,
    cfg.registration.bootstrapAdminEmail,
    cfg.registration.bootstrapAdminPassword,
  ];
  if (bootstrapEnvs.some(Boolean) && !bootstrapEnvs.every(Boolean)) {
    errors.push({
      key: 'BOOTSTRAP_ORG_NAME',
      message:
        'BOOTSTRAP_ORG_NAME, BOOTSTRAP_ADMIN_EMAIL and BOOTSTRAP_ADMIN_PASSWORD must all be set together to bootstrap an organization',
    });
  }
  if (cfg.cache.provider === 'redis' && !cfg.cache.redis.url) {
    errors.push({ key: 'REDIS_URL', message: 'Redis URL is required when CACHE_PROVIDER=redis' });
  }
  if (cfg.rateLimit.provider === 'redis' && !cfg.cache.redis.url) {
    errors.push({ key: 'REDIS_URL', message: 'Redis URL is required when RATE_LIMIT_PROVIDER=redis' });
  }
  if (
    (cfg.rateLimit.provider === 'redis' || cfg.rateLimit.provider === 'memory')
    && cfg.cache.provider !== cfg.rateLimit.provider
  ) {
    errors.push({
      key: 'CACHE_PROVIDER',
      message: `CACHE_PROVIDER must be ${cfg.rateLimit.provider} when RATE_LIMIT_PROVIDER=${cfg.rateLimit.provider}`,
    });
  }

  errors.push(...validatePortalHost(cfg));

  // Hard-fail if request/response body logging is enabled in production.
  // These flags expose secrets (auth headers, API keys, prompts) to logs.
  if (cfg.nodeEnv === 'production') {
    const appUrlError = validateProductionAppUrl(cfg.app.url);
    if (appUrlError) {
      errors.push({
        key: 'APP_URL',
        message:
          `APP_URL ${appUrlError} in production. Set APP_URL (preferred) or `
          + 'NEXT_PUBLIC_APP_URL (legacy) to the public Cognipeer origin.',
      });
    }
    if (cfg.logging.logRequestBody) {
      errors.push({
        key: 'LOG_REQUEST_BODY',
        message: 'LOG_REQUEST_BODY must be false in production (leaks secrets / PII into logs)',
      });
    }
    if (cfg.logging.logResponseBody) {
      errors.push({
        key: 'LOG_RESPONSE_BODY',
        message: 'LOG_RESPONSE_BODY must be false in production (leaks secrets / PII into logs)',
      });
    }
  }

  return errors;
}

/** Default of `AGENT_STATE_MAX_BYTES` (see `agent.stateMaxBytes`). */
export const DEFAULT_AGENT_STATE_MAX_BYTES = 1_500_000;

/* ------------------------------------------------------------------ */
/*  Singleton                                                         */
/* ------------------------------------------------------------------ */

let currentSource: ConfigSource = new EnvConfigSource();
let cachedConfig: AppConfig | null = null;

/**
 * Replace the config source (e.g. switch from ENV to database-backed config).
 * Invalidates the cached config so the next getConfig() call rebuilds.
 */
export function setConfigSource(source: ConfigSource): void {
  currentSource = source;
  cachedConfig = null;
}

/**
 * Get the current config source (for diagnostics / testing).
 */
export function getConfigSource(): ConfigSource {
  return currentSource;
}

/**
 * Get the application configuration (built & cached on first call).
 */
export function getConfig(): AppConfig {
  if (!cachedConfig) {
    cachedConfig = buildConfig(currentSource);
  }
  return cachedConfig;
}

/**
 * Force config reload (e.g. after ENV changes in tests).
 */
export function reloadConfig(): AppConfig {
  cachedConfig = null;
  return getConfig();
}
