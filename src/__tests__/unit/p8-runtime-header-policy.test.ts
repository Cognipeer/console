/**
 * Caller headers reach a Tools-service tool only by name: a tool that "accepts caller headers" with no list of header names
 * forwards none (and says so once), exactly as an MCP server does. A named list passes the named headers only, so a caller
 * cannot replace the tool's own credential header unless the owner listed it. A connected agent's policy has no list of names
 * in its settings and keeps its behaviour.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

vi.mock('@/lib/core/logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/core/logger')>()),
  createLogger: () => hoisted.log,
}));

import {
  mcpRuntimeHeaderPolicyError,
  resolveRuntimeHeaders,
  runtimeHeaderPolicyFromMetadata,
  type AgentRuntimeContext,
} from '@/lib/services/runtimeContext';

const ctx: AgentRuntimeContext = {
  headers: { Authorization: 'Bearer caller-token', 'X-Tenant': 'acme', 'X-Trace': 't-1' },
  connections: { 'tool:crm': { headers: { 'X-Tenant': 'scoped-acme' } } },
};

beforeEach(() => vi.clearAllMocks());

describe('a Tools-service tool that accepts caller headers', () => {
  it('with no list of names passes nothing, however many headers the caller offers', () => {
    expect(resolveRuntimeHeaders(ctx, 'tool', 'crm', { allow: true })).toBeUndefined();
    expect(resolveRuntimeHeaders(ctx, 'tool', 'crm', { allow: true, allowedNames: [] })).toBeUndefined();
    // a stored policy as the metadata reader hands it over
    expect(resolveRuntimeHeaders(ctx, 'tool', 'crm', runtimeHeaderPolicyFromMetadata({ runtimeHeaders: { allow: true } }))).toBeUndefined();
  });

  it('with a list passes the listed headers only, case-insensitively; the owner\'s credential header is not among them', () => {
    expect(resolveRuntimeHeaders(ctx, 'tool', 'crm', { allow: true, allowedNames: ['x-tenant', 'X-TRACE'] }))
      .toEqual({ 'X-Tenant': 'scoped-acme', 'X-Trace': 't-1' });
    // `Authorization` was offered and not listed: it does not pass, so the tool keeps calling with its own credential
    expect(resolveRuntimeHeaders(ctx, 'tool', 'crm', { allow: true, allowedNames: ['X-Tenant'] })).not.toHaveProperty('Authorization');
    // listed by the owner: it passes (the owner chose it)
    expect(resolveRuntimeHeaders(ctx, 'tool', 'other', { allow: true, allowedNames: ['Authorization'] })).toEqual({ Authorization: 'Bearer caller-token' });
  });

  it('a list that names nothing the caller offered passes nothing', () => {
    expect(resolveRuntimeHeaders(ctx, 'tool', 'crm', { allow: true, allowedNames: ['X-Region'] })).toBeUndefined();
  });

  it('is still default-deny without the opt-in, and with no caller context', () => {
    expect(resolveRuntimeHeaders(ctx, 'tool', 'crm', undefined)).toBeUndefined();
    expect(resolveRuntimeHeaders(ctx, 'tool', 'crm', { allow: false, allowedNames: ['X-Tenant'] })).toBeUndefined();
    expect(resolveRuntimeHeaders(undefined, 'tool', 'crm', { allow: true, allowedNames: ['X-Tenant'] })).toBeUndefined();
  });

  it('says once per tool that nothing is passed on and names the tool, not the headers', () => {
    resolveRuntimeHeaders(ctx, 'tool', 'ledger', { allow: true });
    resolveRuntimeHeaders(ctx, 'tool', 'ledger', { allow: true });
    resolveRuntimeHeaders(ctx, 'tool', 'ledger', { allow: true });
    expect(hoisted.log.warn).toHaveBeenCalledTimes(1);
    const [message, fields] = hoisted.log.warn.mock.calls[0] as [string, Record<string, unknown>];
    expect(message).toMatch(/^Tool accepts caller headers but lists no header names/);
    expect(fields).toMatchObject({ toolKey: 'ledger' });
    expect(JSON.stringify(hoisted.log.warn.mock.calls)).not.toContain('caller-token');

    resolveRuntimeHeaders(ctx, 'tool', 'invoicing', { allow: true });
    expect(hoisted.log.warn).toHaveBeenCalledTimes(2);
    // the warning is remembered per target for the life of the process, so this test uses keys no other test touches;
    // a tool and an MCP server of the same key are two targets
    resolveRuntimeHeaders(ctx, 'mcp', 'ledger', { allow: true });
    expect(hoisted.log.warn).toHaveBeenCalledTimes(3);
    expect(hoisted.log.warn.mock.calls[2][0]).toMatch(/^MCP server accepts caller headers/);
  });

  it('a policy that lists names never warns', () => {
    resolveRuntimeHeaders(ctx, 'tool', 'crm', { allow: true, allowedNames: ['X-Tenant'] });
    expect(hoisted.log.warn).not.toHaveBeenCalled();
  });
});

describe('the other kinds of target', () => {
  it('an MCP server keeps passing nothing without a list', () => {
    expect(resolveRuntimeHeaders(ctx, 'mcp', 'crm', { allow: true })).toBeUndefined();
    expect(resolveRuntimeHeaders(ctx, 'mcp', 'crm', { allow: true, allowedNames: ['X-Trace'] })).toEqual({ 'X-Trace': 't-1' });
  });

  it('a connected agent keeps its behaviour: its settings have no list of names, so "allow" passes what is offered', () => {
    expect(resolveRuntimeHeaders(ctx, 'agent', 'helper', { allow: true })).toEqual(ctx.headers);
    expect(hoisted.log.warn).not.toHaveBeenCalled();
  });
});

describe('the policy a tool may store', () => {
  it('needs at least one header name when caller headers are accepted', () => {
    expect(mcpRuntimeHeaderPolicyError({ allow: true })).toMatch(/must list at least one header name/);
    expect(mcpRuntimeHeaderPolicyError({ allow: true, allowedNames: [] })).toMatch(/must list at least one header name/);
    expect(mcpRuntimeHeaderPolicyError({ allow: true, allowedNames: ['   '] })).toMatch(/must list at least one header name/);
    expect(mcpRuntimeHeaderPolicyError({ allow: true, allowedNames: ['X-Tenant'] })).toBeUndefined();
  });

  it('refuses a header that never passes, a name that is not a header name, and a list that is not names', () => {
    expect(mcpRuntimeHeaderPolicyError({ allow: true, allowedNames: ['Host'] })).toMatch(/cannot be forwarded/);
    expect(mcpRuntimeHeaderPolicyError({ allow: true, allowedNames: ['bad name'] })).toMatch(/cannot be forwarded/);
    expect(mcpRuntimeHeaderPolicyError({ allow: true, allowedNames: [1] })).toMatch(/array of header names/);
  });

  it('turning it off, and clearing it, need no list', () => {
    expect(mcpRuntimeHeaderPolicyError({ allow: false })).toBeUndefined();
    expect(mcpRuntimeHeaderPolicyError(null)).toBeUndefined();
    expect(mcpRuntimeHeaderPolicyError(undefined)).toBeUndefined();
  });
});
