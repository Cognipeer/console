/**
 * The resource verbs nothing asks about: `mcp-server.call`, `tool.execute`, `rag-module.query`, `model.infer`.
 *
 * They sit in the Write group and a rule can name them, but no handler asks the engine about them (the HTTP gates
 * ask about whole services; an MCP call is decided by `mcp.write` plus the server's own access list, `mcp-server.use`).
 * Two things keep that honest and are pinned here, through the real catalog and the real policy compiler:
 *
 *  - the policy compiler REFUSES a deny rule that can only meet such a verb (it would look like protection and be none)
 *    and only warns for an allow rule, in the guided form and as raw Cedar;
 *  - the catalog says so: every action carries `enforced`, false for these verbs, so the policy editor can label them
 *    "not enforced by a runtime check".
 *
 * Wiring one of them into a call path is a product decision (who may call tools changes). The day one is wired,
 * `RUNTIME_ENFORCED_ACTIONS` lists it and these tests fail on purpose: the label, the compiler pin and the docs change
 * with it.
 */
import { describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

import { RUNTIME_ENFORCED_ACTIONS } from '@/lib/iam/actions';
import { buildCatalog } from '@/lib/iam/catalog';
import { compileSpec, parsePolicySpec, type PolicySpec } from '@/lib/iam/policySpec';
import { validateCustomPolicyText } from '@/lib/iam/policyText';
import { isRuntimeEnforced } from '@/lib/iam/runtimeEnforced';

const UNENFORCED_VERBS = ['mcp-server.call', 'tool.execute', 'rag-module.query', 'model.infer'] as const;

const spec = (over: Partial<PolicySpec> = {}): PolicySpec => {
  const parsed = parsePolicySpec({ effect: 'forbid', principals: { any: true }, actions: ['mcp-server.call'], resources: { any: true }, ...over });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
  return parsed.spec;
};
const codes = (issues: Array<{ code?: string }>) => issues.map((i) => i.code).sort();

describe('the catalog says which actions a real request is decided on', () => {
  const catalog = buildCatalog();
  const by = (id: string) => catalog.actions.find((a) => a.id === id)!;

  it.each(UNENFORCED_VERBS)('%s is not enforced: no channel decides it', (id) => {
    expect(by(id)).toBeDefined();
    expect(by(id).enforced).toBe(false);
    expect(by(id).enforcedIn).toBeUndefined();
  });

  it('marks the verbs that something does ask as enforced: service actions, the shared-resource and session verbs', () => {
    expect(by('mcp.write')).toMatchObject({ enforced: true, enforcedIn: ['dashboard', 'api'] });
    expect(by('agents.read')).toMatchObject({ enforced: true });
    expect(by('mcp-server.use')).toMatchObject({ enforced: true });
    expect(by('skill.use')).toMatchObject({ enforced: true });
    expect(by('agent.approve')).toMatchObject({ enforced: true });
    expect(by('agent.session_view_others')).toMatchObject({ enforced: true });
  });

  it('says false for the plain create / read / update verbs too, which only the Access check evaluates', () => {
    for (const id of ['agent.delete', 'mcp-server.get', 'mcp-server.update', 'tool.create']) expect(by(id).enforced, id).toBe(false);
  });

  it('leaves the level groups alone: a group is never asked itself, so it is not labelled', () => {
    for (const id of ['Read', 'Write', 'Admin']) expect(by(id)).toMatchObject({ kind: 'group', enforced: true });
  });

  it('agrees with the runtime table for every action: enforced = decided in some channel, or a group', () => {
    for (const action of catalog.actions) {
      expect(action.enforced, action.id).toBe(action.kind === 'group' || (action.enforcedIn?.length ?? 0) > 0);
      if (action.kind === 'resource') expect(action.enforced, action.id).toBe(isRuntimeEnforced(action.id));
    }
    // the four verbs are not in the table: wiring one in is the change that must update this file
    for (const id of UNENFORCED_VERBS) expect(RUNTIME_ENFORCED_ACTIONS[id], id).toBeUndefined();
  });
});

describe('a deny rule that can only meet one of these verbs is refused, in the guided form', () => {
  it.each(UNENFORCED_VERBS)('forbid on %s is refused with the reason', async (verb) => {
    const out = await compileSpec(spec({ actions: [verb] }));
    expect(out.ok).toBe(false);
    expect(codes(out.errors)).toContain('not_enforced_actions');
    expect(out.errors.find((e) => e.code === 'not_enforced_actions')?.message).toMatch(/individual resources|not check/i);
  });

  it('is refused for a whole service or a project as the target as well', async () => {
    expect((await compileSpec(spec({ resources: { services: ['mcp'] } }))).ok).toBe(false);
    expect((await compileSpec(spec({ resources: { projects: ['proj-1'] } }))).ok).toBe(false);
  });

  it('is refused for every verb together, and saved when a service action is named beside it, with a warning', async () => {
    expect((await compileSpec(spec({ actions: [...UNENFORCED_VERBS] }))).ok).toBe(false);
    const partly = await compileSpec(spec({ actions: ['mcp.write', 'mcp-server.call'], resources: { services: ['mcp'] } }));
    expect(partly.ok).toBe(true);
    expect(codes(partly.warnings)).toContain('partly_enforced_actions');
  });

  it('is not refused when it names a verb that IS asked (the control): mcp-server.use', async () => {
    const out = await compileSpec(spec({ actions: ['mcp-server.use'] }));
    expect(out.errors).toEqual([]);
    expect(out.ok).toBe(true);
  });

  it('only warns for an allow rule: it changes nothing, and says so', async () => {
    const out = await compileSpec(spec({ effect: 'permit', actions: ['mcp-server.call'] }));
    expect(out.ok).toBe(true);
    expect(codes(out.warnings)).toContain('not_enforced_actions');
  });
});

describe('the same rule written as raw Cedar', () => {
  const deny = (action: string, resource = 'resource') => `forbid (principal, action == Action::"${action}", ${resource});`;
  const allow = (action: string, resource = 'resource') => `permit (principal, action == Action::"${action}", ${resource});`;

  it.each(UNENFORCED_VERBS)('a forbid that names only %s is refused, and a permit is valid with a warning', (verb) => {
    const forbid = validateCustomPolicyText(deny(verb));
    expect(forbid.valid).toBe(false);
    expect(forbid.errors[0]!.message).toMatch(/would never block anything/);
    const permit = validateCustomPolicyText(allow(verb));
    expect(permit.valid).toBe(true);
    expect(permit.warnings.map((w) => w.message).join(' ')).toMatch(/would never grant anything/);
  });

  it('is refused whatever resource the statement is limited to', () => {
    expect(validateCustomPolicyText(deny('mcp-server.call', 'resource is McpServer')).valid).toBe(false);
    expect(validateCustomPolicyText(deny('mcp-server.call', 'resource == McpServer::"srv-1"')).valid).toBe(false);
  });

  it('accepts a forbid on a verb that is asked (the control): mcp-server.use', () => {
    expect(validateCustomPolicyText(deny('mcp-server.use'))).toMatchObject({ valid: true, errors: [] });
  });
});
