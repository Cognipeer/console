import { describe, expect, it } from 'vitest';
import { classifyMcpLogOutcome } from '@/lib/services/mcp/logOutcome';
import { isMcpOAuthRequiredMessage, McpOAuthRequiredError } from '@/lib/services/mcp/errors';
import {
  MCP_LOG_MESSAGE_RULES,
  mcpMessageOutcomeOf,
  mcpOutcomeLikePatterns,
  mcpOutcomeSqlCondition,
} from '@/lib/database/provider/mcpLogOutcome';

describe('classifyMcpLogOutcome', () => {
  it('a successful call is a success whatever its message', () => {
    expect(classifyMcpLogOutcome({ status: 'success' })).toBe('success');
    expect(classifyMcpLogOutcome({ status: 'success', errorMessage: 'Rate limit reached' })).toBe('success');
  });

  it('tells the refusals apart by the start of the message', () => {
    expect(classifyMcpLogOutcome({ status: 'error', errorMessage: 'Blocked by guardrail "pii": email' })).toBe('blocked');
    expect(classifyMcpLogOutcome({ status: 'error', errorMessage: 'Response blocked by guardrail "x"' })).toBe('blocked');
    expect(classifyMcpLogOutcome({ status: 'error', errorMessage: 'Rate limit reached for tool "a"' })).toBe('rate_limited');
    expect(classifyMcpLogOutcome({ status: 'error', errorMessage: 'Tool "a" is disabled on MCP server "s"' })).toBe('not_allowed');
    expect(classifyMcpLogOutcome({ status: 'error', errorMessage: 'Tool "a" is awaiting review on MCP server "s"' })).toBe('not_allowed');
    expect(classifyMcpLogOutcome({ status: 'error', errorMessage: 'Unknown tool' })).toBe('not_allowed');
  });

  it('agrees with the OAuth sign-in message of the executor', () => {
    const message = new McpOAuthRequiredError({ serverId: 's1', serverKey: 'crm', serverName: 'crm', reason: 'not_connected', ownerType: 'user' }).message;
    expect(isMcpOAuthRequiredMessage(message)).toBe(true);
    expect(classifyMcpLogOutcome({ status: 'error', errorMessage: message })).toBe('auth_required');
    expect(mcpMessageOutcomeOf(message)).toBe('auth_required');
  });

  it('any other failure is an error, with or without a message', () => {
    expect(classifyMcpLogOutcome({ status: 'error', errorMessage: 'connect ECONNREFUSED' })).toBe('error');
    expect(classifyMcpLogOutcome({ status: 'error' })).toBe('error');
    expect(classifyMcpLogOutcome({ status: 'error', errorMessage: 'The Rate limit reached' })).toBe('error');
  });
});

describe('outcome filter rules', () => {
  it('escapes the LIKE wildcards of a pattern', () => {
    expect(mcpOutcomeLikePatterns('not_allowed')).toContain('Tool "%" is disabled on MCP server %');
    expect(MCP_LOG_MESSAGE_RULES.rate_limited).toEqual([['Rate limit reached']]);
    expect(mcpOutcomeLikePatterns('rate_limited')).toEqual(['Rate limit reached%']);
  });

  it('binds its patterns as parameters, never inline', () => {
    const params: Record<string, unknown> = {};
    const sql = mcpOutcomeSqlCondition('blocked', params);
    expect(sql).not.toContain('guardrail');
    expect(Object.values(params)).toEqual(['Blocked by guardrail%', 'Response blocked by guardrail%']);
  });
});
