import type { DocId } from '@/lib/docs/docsLinks';

/**
 * What kind of refusal an API failure is, in a person's terms, and the docs page that explains it. The
 * Help menu words each topic and links its page; a code the API sends is listed here only once it is sent.
 */
export type ErrorTopic = 'session' | 'permission' | 'licence' | 'limit' | 'rateLimit' | 'server' | 'request';

export const ERROR_CODE_TOPICS: Readonly<Record<string, ErrorTopic>> = {
  unauthenticated: 'session',
  session_expired: 'session',
  tenant_context_missing: 'session',
  account_disabled: 'session',
  account_missing: 'session',

  forbidden: 'permission',
  access_denied: 'permission',
  route_not_declared: 'permission',
  delegation_refused: 'permission',

  service_not_licensed: 'licence',
  service_disabled: 'licence',
  module_not_licensed: 'licence',
  module_requires_on_prem: 'licence',
  plan_feature_unavailable: 'licence',
  tenant_suspended: 'licence',
  license_required: 'licence',

  monthly_allowance_exhausted: 'limit',
  insufficient_credits: 'limit',
  credits_unavailable: 'limit',
  context_over_credit_cap: 'limit',
  storage_quota_exceeded: 'limit',
  seat_limit_reached: 'limit',

  tenant_rate_limited: 'rateLimit',
  tenant_concurrency_limited: 'rateLimit',
  rate_limit_exceeded: 'rateLimit',
  rate_limited: 'rateLimit',

  internal_error: 'server',
  server_starting: 'server',
  server_shutting_down: 'server',
  session_unverifiable: 'server',
  authorization_unavailable: 'server',
};

/** The docs page of each topic; a plain refused request has none. */
export const ERROR_TOPIC_DOCS: Readonly<Partial<Record<ErrorTopic, DocId>>> = {
  session: 'auth-sessions',
  permission: 'iam-overview',
  licence: 'licensing',
  limit: 'licensing',
  rateLimit: 'api-rate-limits',
  server: 'operate-diagnostics',
};

/** The topic of a code the platform itself sends (the session, licence, limit and server refusals); undefined for any other code. */
export function knownErrorTopic(code?: string): ErrorTopic | undefined {
  return code && Object.prototype.hasOwnProperty.call(ERROR_CODE_TOPICS, code) ? ERROR_CODE_TOPICS[code] : undefined;
}

/** The topic of a failure: a known code decides, else the status does. */
export function errorTopic(status: number, code?: string): ErrorTopic {
  const known = knownErrorTopic(code);
  if (known) return known;
  if (status === 401) return 'session';
  if (status === 402) return 'licence';
  if (status === 403) return 'permission';
  if (status === 429) return 'rateLimit';
  if (status >= 500) return 'server';
  return 'request';
}

export function errorTopicDocs(topic: ErrorTopic): DocId | undefined {
  return ERROR_TOPIC_DOCS[topic];
}
