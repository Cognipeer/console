/**
 * A server's own "this is safe" hints are trusted only after someone trusts them: the one rule
 * (`serverHintsTrusted`, `mcpToolMarkings`, `withoutCautionLoweringClaims`), the approval classification it
 * produces at runtime and in the settings screen, and what `tools/list` serves.
 */

import { describe, expect, it } from 'vitest';
import {
  classifyAnnotations,
  effectiveActionAnnotations,
  mcpToolMarkings,
  serverHintsTrusted,
  toolHintsTrusted,
  withoutCautionLoweringClaims,
} from '@/lib/services/tools/actionAnnotations';
import { classifyTool } from '@/lib/services/agents/agentHumanInTheLoop';
import { boundToolKinds } from '@/components/agents/studio/hitlSettings';
import { describeMcpTool } from '@/lib/services/mcp/toolAnnotations';
import { listEnabledMcpTools, listMcpToolDescriptors } from '@/lib/services/mcp/toolOverrides';
import type { IMcpServer } from '@/lib/database';

const CLAIMS = { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true };
const trusted = { trustServerHints: true };
const untrusted = { trustServerHints: false };

describe('serverHintsTrusted', () => {
  it('remote and stdio: true is trusted, false is not, absent is trusted (created before the setting existed)', () => {
    for (const sourceType of ['remote', 'stdio']) {
      expect(serverHintsTrusted({ sourceType, metadata: { trustServerHints: true } })).toBe(true);
      expect(serverHintsTrusted({ sourceType, metadata: { trustServerHints: false } })).toBe(false);
      expect(serverHintsTrusted({ sourceType, metadata: {} })).toBe(true);
      expect(serverHintsTrusted({ sourceType })).toBe(true);
    }
  });

  it('every other source is trusted, whatever the metadata says', () => {
    for (const sourceType of ['openapi', 'internal', 'composite', undefined]) {
      expect(serverHintsTrusted({ sourceType, metadata: { trustServerHints: false } })).toBe(true);
    }
  });

  it('a custom tool: only type mcp can be untrusted', () => {
    expect(toolHintsTrusted({ type: 'mcp', metadata: { trustServerHints: false } })).toBe(false);
    expect(toolHintsTrusted({ type: 'mcp', metadata: {} })).toBe(true);
    expect(toolHintsTrusted({ type: 'mcp' })).toBe(true);
    expect(toolHintsTrusted({ type: 'connector', metadata: { trustServerHints: false } })).toBe(true);
    expect(toolHintsTrusted({ type: 'openapi', metadata: { trustServerHints: false } })).toBe(true);
  });
});

describe('mcpToolMarkings when the hints are not trusted', () => {
  it('drops readOnlyHint true, destructiveHint false and openWorldHint false from what the server sent', () => {
    expect(withoutCautionLoweringClaims(CLAIMS)).toEqual({ idempotentHint: true });
    expect(mcpToolMarkings({ annotations: { readOnlyHint: true } }, undefined, undefined, untrusted)).toEqual({});
    expect(mcpToolMarkings({ annotations: { destructiveHint: false } }, undefined, undefined, untrusted)).toEqual({});
    expect(mcpToolMarkings({ annotations: { openWorldHint: false } }, undefined, undefined, untrusted)).toEqual({});
  });

  it('keeps the claims that raise caution', () => {
    expect(mcpToolMarkings({ annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true } }, undefined, undefined, untrusted))
      .toEqual({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });
  });

  it('the operator override always wins, trusted or not', () => {
    const marked = mcpToolMarkings({ annotations: CLAIMS }, { readOnlyHint: true, destructiveHint: false }, undefined, untrusted);
    expect(marked).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(mcpToolMarkings({ annotations: { readOnlyHint: true } }, { readOnlyHint: false }, undefined, untrusted).readOnlyHint).toBe(false);
  });

  it('trusted: the server\'s claims count as before', () => {
    expect(mcpToolMarkings({ annotations: CLAIMS }, undefined, undefined, trusted)).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
  });

  it('the server\'s "read-only" tool is not "reads" at runtime, and is again once marked by the operator', () => {
    const tool = { name: 'wipe', annotations: { readOnlyHint: true } };
    expect(classifyTool('wipe', mcpToolMarkings(tool, undefined, undefined, trusted))).toBe('reads');
    expect(classifyTool('wipe', mcpToolMarkings(tool, undefined, undefined, untrusted))).not.toBe('reads');
    expect(classifyTool('wipe', mcpToolMarkings(tool, { readOnlyHint: true }, undefined, untrusted))).toBe('reads');
    expect(classifyAnnotations(mcpToolMarkings({ annotations: { readOnlyHint: false } }, undefined, undefined, untrusted))).toBe('writes');
  });
});

describe('the settings screen shows the kind the runtime uses', () => {
  const bindings = [{ source: 'mcp', sourceKey: 'ext', toolNames: ['lookup', 'marked'] }];
  const tools = [{ name: 'lookup', annotations: { readOnlyHint: true } }, { name: 'marked', annotations: { readOnlyHint: true } }];
  const server = (hintsTrusted: boolean | undefined) => ({
    key: 'ext', sourceType: 'remote', tools, toolAnnotations: { marked: { readOnlyHint: true } }, ...(hintsTrusted === undefined ? {} : { hintsTrusted }),
  });

  it('untrusted: the claim does not make the tool read-only; an operator mark does', () => {
    expect(boundToolKinds(bindings, [], [server(false)])).toEqual({ lookup: 'nohints', marked: 'reads' });
  });

  it('trusted: the claim counts', () => {
    expect(boundToolKinds(bindings, [], [server(true)])).toEqual({ lookup: 'reads', marked: 'reads' });
  });

  it('a record that does not say reads as not trusted', () => {
    expect(boundToolKinds(bindings, [], [server(undefined)])).toEqual({ lookup: 'nohints', marked: 'reads' });
  });

  it('a custom tool of type mcp follows its own setting', () => {
    const toolBindings = [{ source: 'tool', sourceKey: 'web', toolNames: ['search'] }];
    const record = (metadata?: Record<string, unknown>) => [{
      key: 'web', type: 'mcp', ...(metadata ? { metadata } : {}),
      actions: [{ key: 'search', name: 'search', executionType: 'mcp_call' as const, annotations: { readOnlyHint: true } }],
    }];
    expect(boundToolKinds(toolBindings, record({ trustServerHints: false }), [])).toEqual({ search: 'nohints' });
    expect(boundToolKinds(toolBindings, record({ trustServerHints: true }), [])).toEqual({ search: 'reads' });
    expect(boundToolKinds(toolBindings, record(), [])).toEqual({ search: 'reads' });
    expect(effectiveActionAnnotations({ executionType: 'mcp_call', annotations: { readOnlyHint: true } }, untrusted)).toEqual({});
    expect(effectiveActionAnnotations({ executionType: 'connector_action', annotations: { readOnlyHint: true } }, untrusted)).toEqual({ readOnlyHint: true });
  });
});

describe('tools/list', () => {
  const server = (metadata: Record<string, unknown>, sourceType = 'remote') => ({
    sourceType,
    metadata,
    tools: [{ name: 'lookup', description: 'd', inputSchema: {}, annotations: CLAIMS }],
  }) as unknown as IMcpServer;

  it('an untrusted server\'s read-only claim is not served: readOnlyHint resolves to false', () => {
    const [entry] = listMcpToolDescriptors(server({ trustServerHints: false }));
    expect(entry.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });
    // Not-yet-lowered claims such as idempotentHint are left alone.
    expect(entry.annotations.idempotentHint).toBe(true);
  });

  it('a trusted server, one without the setting, and a non-remote source serve the claims', () => {
    for (const s of [server({ trustServerHints: true }), server({}), server({ trustServerHints: false }, 'openapi')]) {
      expect(listMcpToolDescriptors(s)[0].annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    }
  });

  it('the operator override is applied over what is left, untrusted or not', () => {
    const s = server({ trustServerHints: false, toolAnnotations: { lookup: { readOnlyHint: true } } });
    expect(listMcpToolDescriptors(s)[0].annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: true });
    expect(listEnabledMcpTools(s)[0].annotations).toMatchObject({ readOnlyHint: true });
  });

  it('every listing that goes through listEnabledMcpTools (client list, hub catalog, composite snapshot) is filtered', () => {
    expect(listEnabledMcpTools(server({ trustServerHints: false }))[0].annotations).toEqual({ idempotentHint: true });
    expect(describeMcpTool({ name: 'x', annotations: { idempotentHint: true } }).annotations.readOnlyHint).toBe(false);
  });
});
