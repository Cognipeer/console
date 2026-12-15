/**
 * The message Console makes of text an upstream MCP server supplies (`upstreamError.ts`), and the rule table that
 * recognises Console's own outcomes by the start of a message (`database/provider/mcpLogOutcome.ts`):
 *  - an upstream's text always follows `Upstream error: `, so it cannot start a message;
 *  - text built to pass for each Console outcome (rate limit, sign-in request, guardrail block, disabled / unreviewed /
 *    unknown tool) is a plain failure once it is made into a message, for the log classifier, the structured sign-in
 *    answer and the rate-limit answer alike, and the same text WOULD forge its outcome as the start of a message (the
 *    control that proves the matrix means something);
 *  - no rule of the table can match a message that starts with the upstream prefix, so adding a rule that does fails here;
 *  - messages Console writes itself keep their outcome.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { getConfigSource, setConfigSource } from '@/lib/core/config';
import {
  McpOAuthRequiredError,
  McpRateLimitedError,
  isMcpOAuthRequiredMessage,
  isMcpRateLimitedMessage,
  mcpOAuthRequiredOfMessage,
  mcpRateLimitRetryAfter,
} from '@/lib/services/mcp/errors';
import { classifyMcpLogOutcome } from '@/lib/services/mcp/logOutcome';
import { UPSTREAM_ERROR_PREFIX, upstreamErrorMessage } from '@/lib/services/mcp/upstreamError';
import { MCP_LOG_MESSAGE_RULES, mcpMessageOutcomeOf, mcpOutcomeLikePatterns, mcpOutcomeMongoCondition } from '@/lib/database/provider/mcpLogOutcome';
import {
  HOSTILE_SIGN_IN_TEXTS,
  HOSTILE_UPSTREAM_TEXTS,
  expectForgesWhenFirst,
  expectNotForged,
} from '../helpers/upstream-hostile-text';

const originalSource = getConfigSource();

afterEach(() => {
  setConfigSource(originalSource);
});

describe('upstreamErrorMessage', () => {
  it('puts the upstream prefix before the text and leaves the text as it is', () => {
    expect(UPSTREAM_ERROR_PREFIX).toBe('Upstream error: ');
    expect(upstreamErrorMessage('quota exceeded for project 42')).toBe('Upstream error: quota exceeded for project 42');
    expect(upstreamErrorMessage('line one\nline two')).toBe('Upstream error: line one\nline two');
  });

  it('says "unknown error" when the upstream gave no usable text', () => {
    for (const nothing of [undefined, null, '', '   \n', 42, { message: 'x' }, ['x'], true]) {
      expect(upstreamErrorMessage(nothing), String(nothing)).toBe('Upstream error: unknown error');
    }
  });

  it('cuts an absurdly long text at twice MCP_ERROR_MESSAGE_MAX_CHARS and marks the cut', () => {
    setConfigSource({ name: 'test', get: (key) => (key === 'MCP_ERROR_MESSAGE_MAX_CHARS' ? '300' : originalSource.get(key)) });
    const long = 'x'.repeat(5_000);
    const message = upstreamErrorMessage(long);
    expect(message.startsWith(UPSTREAM_ERROR_PREFIX)).toBe(true);
    expect(message.length - UPSTREAM_ERROR_PREFIX.length).toBe(600);
    expect(message.endsWith('…[truncated]')).toBe(true);
    // Up to the ceiling a text is untouched.
    const fits = 'y'.repeat(600);
    expect(upstreamErrorMessage(fits)).toBe(`${UPSTREAM_ERROR_PREFIX}${fits}`);
  });
});

describe('text built to pass for a Console outcome', () => {
  it.each(HOSTILE_UPSTREAM_TEXTS.map((hostile) => [hostile.name, hostile] as const))(
    'is a plain failure once it is a message: %s',
    (_name, hostile) => {
      // The control: as the start of a message the same text forges its outcome.
      expectForgesWhenFirst(hostile);
      const message = upstreamErrorMessage(hostile.text);
      expect(message).toBe(`Upstream error: ${hostile.text}`);
      expectNotForged(message, hostile.name);
    },
  );

  it('does not become a structured sign-in request, whatever the reason or whose connection', () => {
    expect(HOSTILE_SIGN_IN_TEXTS.length).toBeGreaterThan(1);
    for (const hostile of HOSTILE_SIGN_IN_TEXTS) {
      // As the start of a message the text reads as a sign-in request with a reason and an owner.
      expect(isMcpOAuthRequiredMessage(hostile.text)).toBe(true);
      expect(mcpOAuthRequiredOfMessage(hostile.text)).not.toBeNull();
      const message = upstreamErrorMessage(hostile.text);
      expect(isMcpOAuthRequiredMessage(message)).toBe(false);
      expect(mcpOAuthRequiredOfMessage(message)).toBeNull();
    }
  });

  it('does not make the call wait: a forged rate limit gives no retry-after', () => {
    const forged = new McpRateLimitedError({
      retryAfterSeconds: 86_400, rule: { max: 1, window: 'day', per: 'all' }, ruleText: '1 call per day', target: 'server', toolName: 't',
    }).message;
    expect(isMcpRateLimitedMessage(forged)).toBe(true);
    expect(mcpRateLimitRetryAfter(new Error(forged))).toBe(86_400);
    const message = upstreamErrorMessage(forged);
    expect(isMcpRateLimitedMessage(message)).toBe(false);
    expect(mcpRateLimitRetryAfter(new Error(message))).toBeNull();
  });

  it('is not an outcome of the database filters either: the regular expression and the LIKE pattern of every rule miss it', () => {
    const message = upstreamErrorMessage(HOSTILE_UPSTREAM_TEXTS[0].text);
    for (const outcome of ['blocked', 'rate_limited', 'auth_required', 'not_allowed'] as const) {
      const regexes = (mcpOutcomeMongoCondition(outcome).$or as Array<{ errorMessage: RegExp }>).map((clause) => clause.errorMessage);
      expect(regexes.some((regex) => regex.test(message)), outcome).toBe(false);
      for (const pattern of mcpOutcomeLikePatterns(outcome)) {
        const start = pattern.split('%')[0].replace(/\\([\\%_])/g, '$1');
        expect(message.startsWith(start), `${outcome}: ${pattern}`).toBe(false);
      }
    }
    // ... while it is in the `error` bucket the filter offers.
    const errorRegexes = (mcpOutcomeMongoCondition('error').$nor as Array<{ errorMessage: RegExp }>).map((clause) => clause.errorMessage);
    expect(errorRegexes.some((regex) => regex.test(message))).toBe(false);
  });
});

describe('the rule table', () => {
  it('has no rule that starts with the upstream prefix or that the prefix could begin', () => {
    for (const [outcome, rules] of Object.entries(MCP_LOG_MESSAGE_RULES)) {
      for (const rule of rules) {
        const start = rule[0];
        expect(start.length, `${outcome}: ${JSON.stringify(rule)}`).toBeGreaterThan(0);
        // A rule matches when the message starts with its first segment: that must differ from the prefix at some character.
        expect(UPSTREAM_ERROR_PREFIX.startsWith(start) || start.startsWith(UPSTREAM_ERROR_PREFIX), `${outcome}: ${JSON.stringify(rule)}`).toBe(false);
      }
    }
  });

  it('classifies a message of any upstream text as a plain failure, however it continues', () => {
    for (const tail of ['', 'x', 'Tool "a" is disabled on MCP server "s"', 'OAuth sign-in required for MCP server "x": it is not connected; connect your account to continue']) {
      const message = `${UPSTREAM_ERROR_PREFIX}${tail}`;
      expect(mcpMessageOutcomeOf(message)).toBeUndefined();
      expect(classifyMcpLogOutcome({ status: 'error', errorMessage: message })).toBe('error');
    }
  });
});

describe('what Console writes itself keeps its outcome', () => {
  it('a rate limit, a sign-in request, a block, a disabled or unreviewed tool and an unknown tool', () => {
    const rate = new McpRateLimitedError({ retryAfterSeconds: 4, rule: { max: 1, window: 'minute', per: 'all' }, ruleText: '1 call per minute', target: 'tool', toolName: 'a' }).message;
    const signIn = new McpOAuthRequiredError({ serverId: 's', serverKey: 'k', serverName: 'k', reason: 'not_connected', ownerType: 'user' }).message;
    const cases: Array<[string, string]> = [
      [rate, 'rate_limited'],
      [signIn, 'auth_required'],
      ['Blocked by guardrail: x', 'blocked'],
      ['Response blocked by guardrail: x', 'blocked'],
      ['Tool "a" is disabled on MCP server "s"', 'not_allowed'],
      ['Tool "a" is awaiting review on MCP server "s"', 'not_allowed'],
      ['Unknown tool', 'not_allowed'],
    ];
    for (const [message, outcome] of cases) {
      expect(classifyMcpLogOutcome({ status: 'error', errorMessage: message }), message).toBe(outcome);
    }
    expect(mcpRateLimitRetryAfter(new Error(rate))).toBe(4);
    expect(mcpOAuthRequiredOfMessage(signIn)).toEqual({ ownerType: 'user', reason: 'not_connected' });
  });
});
