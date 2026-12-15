/**
 * MongoDB Provider – Composed class
 *
 * Combines the base class with all domain-specific mixins to build the full
 * `MongoDBProvider` implementation that satisfies `DatabaseProvider`.
 *
 * Each mixin lives in its own file under `./mongodb/` for maintainability.
 */

import type { DatabaseProvider } from './provider.interface';

// Base class & mixins
import { MongoDBProviderBase } from './mongodb/base';
import type { Constructor } from './mongodb/types';
import { TenantMixin } from './mongodb/tenant.mixin';
import { UserMixin } from './mongodb/user.mixin';
import { ProjectMixin } from './mongodb/project.mixin';
import { PromptMixin } from './mongodb/prompt.mixin';
import { QuotaMixin } from './mongodb/quota.mixin';
import { ApiTokenMixin } from './mongodb/api-token.mixin';
import { TracingMixin } from './mongodb/tracing.mixin';
import { ModelMixin } from './mongodb/model.mixin';
import { VectorMixin } from './mongodb/vector.mixin';
import { FileMixin } from './mongodb/file.mixin';
import { ProviderRecordMixin } from './mongodb/provider-record.mixin';
import { InferenceMixin } from './mongodb/inference.mixin';
import { GuardrailMixin } from './mongodb/guardrail.mixin';
import { EvaluationMixin } from './mongodb/evaluation.mixin';
import { RedTeamMixin } from './mongodb/redteam.mixin';
import { AnalysisMixin } from './mongodb/analysis.mixin';
import { PiiPolicyMixin } from './mongodb/pii-policy.mixin';
import { AlertMixin } from './mongodb/alert.mixin';
import { IncidentMixin } from './mongodb/incident.mixin';
import { RagMixin } from './mongodb/rag.mixin';
import { RagReindexMixin } from './mongodb/rag-reindex.mixin';
import { RagAccessMixin } from './mongodb/rag-access.mixin';
import { RerankerMixin } from './mongodb/reranker.mixin';
import { WebSearchMixin } from './mongodb/websearch.mixin';
import { MemoryMixin } from './mongodb/memory.mixin';
import { ConfigMixin } from './mongodb/config.mixin';
import { McpServerMixin } from './mongodb/mcp-server.mixin';
import { OAuthAppsMixin } from './mongodb/oauth-apps.mixin';
import { ToolMixin } from './mongodb/tool.mixin';
import { AgentMixin } from './mongodb/agent.mixin';
import { SkillMixin } from './mongodb/skill.mixin';
import { VectorMigrationMixin } from './mongodb/vector-migration.mixin';
import { BrowserMixin } from './mongodb/browser.mixin';
import { CrawlerMixin } from './mongodb/crawler.mixin';
import { AgentRunMixin } from './mongodb/agent-run.mixin';
import { OcrJobMixin } from './mongodb/ocr-jobs.mixin';
import { WebhookMixin } from './mongodb/webhook.mixin';
import { BatchJobMixin } from './mongodb/batch.mixin';
import { UsageRollupMixin } from './mongodb/usage.mixin';
import { EntityMetricsMixin } from './mongodb/entity-metrics.mixin';
import { AlertStateMixin } from './mongodb/alert-state.mixin';
import { SchedulerClaimMixin } from './mongodb/scheduler-claim.mixin';
import { RetentionMixin } from './mongodb/retention.mixin';
import { AgentTriggerMixin } from './mongodb/agent-trigger.mixin';
import { AlertChannelLibraryMixin } from './mongodb/alert-channel-library.mixin';
import { ExternalModelPricingMixin } from './mongodb/external-model-pricing.mixin';
import { AuditMixin } from './mongodb/audit.mixin';
import { UserProjectMixin } from './mongodb/user-project.mixin';
import { ClusterMixin } from './mongodb/cluster.mixin';
import { BetaAccessCodeMixin } from './mongodb/beta-access-code.mixin';
import { PlanLimitsMixin } from './mongodb/plan-limits.mixin';
import { IamInvalidationMixin } from './iam-invalidation.mixin';
import { IamDocsMixin } from './mongodb/iam-docs.mixin';
import { IamDirectoryMixin } from './mongodb/iam-directory.mixin';
import { applyEnterpriseMongoDbMixins } from '@/enterprise/db-mixins';

// ── Compose mixins in domain groups ──────────────────────────────────────
// Order matters where there are cross-mixin dependencies.
// UserMixin depends on TenantMixin (WithTenantOps constraint).

// Group 1 – Core identity
const CoreBase = UserProjectMixin(ProjectMixin(UserMixin(TenantMixin(MongoDBProviderBase))));

// Group 2 – Content & auth
const ContentBase = ApiTokenMixin(QuotaMixin(PromptMixin(CoreBase)));

// Group 3 – AI operations
const AIBase = VectorMixin(ModelMixin(TracingMixin(ContentBase)));

// Group 4 – Storage & providers
const StorageBase = ProviderRecordMixin(FileMixin(AIBase));

// Group 5 – Advanced features
// Split into intermediate steps (rather than one deeply-nested call) so no
// single expression is deep enough to trip esbuild/tsc's parser nesting limit.
// Application order (inner → outer) is preserved exactly.
const CoreServicesBase = GuardrailMixin(InferenceMixin(StorageBase));
const EvalAnalysisBase = RedTeamMixin(AnalysisMixin(EvaluationMixin(CoreServicesBase)));
const AlertingBase = IncidentMixin(AlertMixin(PiiPolicyMixin(EvalAnalysisBase)));
const RagBase = RagAccessMixin(RagReindexMixin(RagMixin(AlertingBase)));
const KnowledgeBase = MemoryMixin(WebSearchMixin(RerankerMixin(RagBase)));
const PlatformBase = OAuthAppsMixin(McpServerMixin(ConfigMixin(KnowledgeBase)));
const ToolingBase = VectorMigrationMixin(SkillMixin(AgentMixin(ToolMixin(PlatformBase))));
const AdvancedBase = OcrJobMixin(CrawlerMixin(AuditMixin(BrowserMixin(ToolingBase))));
const BulkBase = UsageRollupMixin(BatchJobMixin(AgentRunMixin(AdvancedBase)));
// A named instance type here caps how deep the checker walks the mixin chain:
// past ~50 nested mixins the composed class fails with "type instantiation is
// excessively deep" (TS2589). Same seam as the SQLite provider.
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- an interface (not an alias) is what caps the depth
interface BulkInstance extends InstanceType<typeof BulkBase> {}
const BulkFlat: Constructor<BulkInstance> = BulkBase;
const PricingBase = AgentTriggerMixin(RetentionMixin(SchedulerClaimMixin(WebhookMixin(ExternalModelPricingMixin(BulkFlat)))));

// Group 6 – Cluster (system-wide; uses main DB). Single-node node registry
// stays in the community edition; cluster orchestration/admin is enterprise.
// Entity health rollup + alert evaluation state (split steps keep the nesting shallow).
const HealthBase = EntityMetricsMixin(AlertChannelLibraryMixin(AlertStateMixin(PricingBase)));
const ClusterBase = ClusterMixin(HealthBase);

// Group 7 – Signup gating (main database; beta access codes) + plan limits usage
const SignupBase = PlanLimitsMixin(BetaAccessCodeMixin(ClusterBase));

// Group 8 – IAM document store (tenant-scoped, lazily created collections/tables)
const IamBase = IamDirectoryMixin(IamDocsMixin(SignupBase));

// ── Enterprise overlay seam ───────────────────────────────────────────────
// Enterprise DB mixins (sandbox runtime + device-center) are contributed by the
// overlay registry; no-op in the community edition.
const FinalBase = applyEnterpriseMongoDbMixins(IamBase);

// ── Final composed class ─────────────────────────────────────────────────

// Outermost: observes writes of every layer (core + enterprise overlay) so the
// policy engine's principal cache drops stale slices (src/lib/iam).
const ObservedBase = IamInvalidationMixin(FinalBase);

export class MongoDBProvider extends ObservedBase implements DatabaseProvider {}
