/**
 * The error catalog: which topic a failure belongs to (a known code first, then the status) and the docs
 * page of each topic. Every page must exist in the docs registry.
 */

import { describe, expect, it } from 'vitest';
import { isDocId } from '@/lib/docs/docsLinks';
import { ERROR_CODE_TOPICS, ERROR_TOPIC_DOCS, errorTopic, errorTopicDocs, knownErrorTopic, type ErrorTopic } from '@/lib/support/errorCatalog';

describe('errorTopic', () => {
  it('lets a known code decide, whatever the status', () => {
    expect(errorTopic(403, 'module_not_licensed')).toBe('licence');
    expect(errorTopic(402, 'insufficient_credits')).toBe('limit');
    expect(errorTopic(429, 'monthly_allowance_exhausted')).toBe('limit');
    expect(errorTopic(503, 'authorization_unavailable')).toBe('server');
    expect(errorTopic(401, 'session_expired')).toBe('session');
    expect(errorTopic(403, 'tenant_rate_limited')).toBe('rateLimit');
    expect(errorTopic(403, 'forbidden')).toBe('permission');
  });

  it('falls back to the status for an unknown or missing code', () => {
    expect(errorTopic(401)).toBe('session');
    expect(errorTopic(402)).toBe('licence');
    expect(errorTopic(403, 'something_new')).toBe('permission');
    expect(errorTopic(429)).toBe('rateLimit');
    expect(errorTopic(500)).toBe('server');
    expect(errorTopic(503, 'unknown')).toBe('server');
    expect(errorTopic(400)).toBe('request');
    expect(errorTopic(404)).toBe('request');
    expect(errorTopic(409, 'conflict')).toBe('request');
  });

  it('does not take an inherited object property for a code', () => {
    expect(errorTopic(400, 'constructor')).toBe('request');
    expect(errorTopic(400, 'toString')).toBe('request');
  });
});

describe('knownErrorTopic', () => {
  it('names the topic of a platform code only, never guessing from a status', () => {
    expect(knownErrorTopic('session_expired')).toBe('session');
    expect(knownErrorTopic('internal_error')).toBe('server');
    for (const code of [undefined, '', 'platform_unavailable', 'NOT_FOUND', 'constructor']) {
      expect(knownErrorTopic(code)).toBeUndefined();
    }
  });
});

describe('the catalog', () => {
  it('lists the codes of the central refusals', () => {
    expect(ERROR_CODE_TOPICS).toMatchObject({
      unauthenticated: 'session',
      session_expired: 'session',
      tenant_context_missing: 'session',
      module_not_licensed: 'licence',
      module_requires_on_prem: 'licence',
      internal_error: 'server',
      server_starting: 'server',
      server_shutting_down: 'server',
      session_unverifiable: 'server',
    });
  });

  it('names a code once, as a stable lower-case identifier', () => {
    for (const code of Object.keys(ERROR_CODE_TOPICS)) expect(code).toMatch(/^[a-z][a-z0-9_]*$/);
  });

  it('points every topic that has a page at a page the docs registry has', () => {
    for (const [topic, id] of Object.entries(ERROR_TOPIC_DOCS)) {
      expect(isDocId(id as string), topic).toBe(true);
    }
    expect(errorTopicDocs('session')).toBe('auth-sessions');
    expect(errorTopicDocs('permission')).toBe('iam-overview');
    expect(errorTopicDocs('licence')).toBe('licensing');
    expect(errorTopicDocs('limit')).toBe('licensing');
    expect(errorTopicDocs('rateLimit')).toBe('api-rate-limits');
    expect(errorTopicDocs('server')).toBe('operate-diagnostics');
  });

  it('has no page for a plain refused request', () => {
    const topic: ErrorTopic = 'request';
    expect(errorTopicDocs(topic)).toBeUndefined();
  });
});
