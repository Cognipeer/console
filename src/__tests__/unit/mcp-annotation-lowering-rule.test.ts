/**
 * The rule that decides who may set a per-tool marking: one that asks for LESS caution than the tool has now needs MCP
 * admin (the PATCH routes ask), anything else is a plain write. Pure: the definition of "lowers caution" and how a
 * PATCH body is read against a stored server. The routes' gates are tested with the real engine in
 * `api/mcp-admin-gates-routes.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import {
  lowersCaution,
  mcpToolMarkings,
  withoutCautionLoweringClaims,
} from '@/lib/services/tools/actionAnnotations';
import { exposureEditRevivesConnector, toolAnnotationPatchLowersCaution } from '@/server/api/plugins/mcp-shared';

type Server = Parameters<typeof toolAnnotationPatchLowersCaution>[0];

const LOWERING = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;
const RAISING = { readOnlyHint: false, destructiveHint: true, openWorldHint: true } as const;

describe('lowersCaution (the markings approval reads, before and after)', () => {
  it('each of the three claims lowers caution when it newly appears, and nothing else does', () => {
    for (const flag of ['readOnlyHint', 'destructiveHint', 'openWorldHint'] as const) {
      expect(lowersCaution({}, { [flag]: LOWERING[flag] }), flag).toBe(true);
      expect(lowersCaution({ [flag]: RAISING[flag] }, { [flag]: LOWERING[flag] }), `${flag} from the other value`).toBe(true);
      // the same claim twice, the claim dropped, or the other value: no less caution
      expect(lowersCaution({ [flag]: LOWERING[flag] }, { [flag]: LOWERING[flag] }), `${flag} unchanged`).toBe(false);
      expect(lowersCaution({ [flag]: LOWERING[flag] }, {}), `${flag} dropped`).toBe(false);
      expect(lowersCaution({}, { [flag]: RAISING[flag] }), `${flag} raised`).toBe(false);
      expect(lowersCaution({ [flag]: LOWERING[flag] }, { [flag]: RAISING[flag] }), `${flag} raised from lowering`).toBe(false);
    }
  });

  it('markings that carry no rule are neither: idempotent and title, either value', () => {
    expect(lowersCaution({}, { idempotentHint: true })).toBe(false);
    expect(lowersCaution({ idempotentHint: false }, { idempotentHint: true, title: 'Any title' })).toBe(false);
    expect(lowersCaution({ idempotentHint: true }, { idempotentHint: false })).toBe(false);
  });

  it('one new lowering claim among others unchanged is enough', () => {
    expect(lowersCaution({ readOnlyHint: false, openWorldHint: true }, { readOnlyHint: false, openWorldHint: false })).toBe(true);
    expect(lowersCaution(undefined, { readOnlyHint: true })).toBe(true);
    expect(lowersCaution(undefined, undefined)).toBe(false);
    expect(lowersCaution({ readOnlyHint: true }, undefined)).toBe(false);
  });

  it('is the same list an untrusted server\'s claims are stripped by (one rule, one place)', () => {
    for (const flag of ['readOnlyHint', 'destructiveHint', 'openWorldHint'] as const) {
      expect(withoutCautionLoweringClaims({ [flag]: LOWERING[flag] }), flag).toEqual({});
      expect(withoutCautionLoweringClaims({ [flag]: RAISING[flag] }), flag).toEqual({ [flag]: RAISING[flag] });
    }
    const unrelated = { readOnlyHint: undefined, idempotentHint: true, title: 'T' };
    expect(withoutCautionLoweringClaims(unrelated)).toEqual({ idempotentHint: true, title: 'T' });
  });
});

const tool = (name: string, extra: Record<string, unknown> = {}) => ({
  name, description: name, inputSchema: { type: 'object' as const, properties: {} }, ...extra,
});
const claims = { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true };

function remote(options: { trusted?: boolean | undefined; overrides?: Record<string, unknown>; sourceType?: string; tools?: ReturnType<typeof tool>[] } = {}) {
  const { trusted, overrides, sourceType = 'remote', tools } = options;
  return {
    sourceType,
    tools: tools ?? [tool('lookup', { annotations: claims }), tool('cautious', { annotations: { readOnlyHint: false, destructiveHint: true } })],
    metadata: {
      ...(trusted === undefined ? {} : { trustServerHints: trusted }),
      ...(overrides ? { toolAnnotations: overrides } : {}),
    },
  } as unknown as Server;
}

describe('toolAnnotationPatchLowersCaution (a PATCH body read against the stored server)', () => {
  it('untrusted server: what it sent is dropped, so each lowering claim is a change; raising ones are not', () => {
    const server = remote({ trusted: false });
    for (const flag of ['readOnlyHint', 'destructiveHint', 'openWorldHint'] as const) {
      expect(toolAnnotationPatchLowersCaution(server, { lookup: { [flag]: LOWERING[flag] } }), `lookup ${flag}`).toBe(true);
      expect(toolAnnotationPatchLowersCaution(server, { cautious: { [flag]: LOWERING[flag] } }), `cautious ${flag}`).toBe(true);
      expect(toolAnnotationPatchLowersCaution(server, { lookup: { [flag]: RAISING[flag] } }), `raise ${flag}`).toBe(false);
    }
  });

  it('trusted server (or one from before the setting): a claim it already makes is not a change, one it does not make is', () => {
    for (const trusted of [true, undefined]) {
      const server = remote({ trusted });
      expect(toolAnnotationPatchLowersCaution(server, { lookup: LOWERING }), String(trusted)).toBe(false);
      expect(toolAnnotationPatchLowersCaution(server, { cautious: { readOnlyHint: true } }), String(trusted)).toBe(true);
    }
  });

  it('the stored override is the starting point: repeating it is not a change, replacing a raising one is', () => {
    const server = remote({ trusted: false, overrides: { lookup: { readOnlyHint: true }, cautious: { readOnlyHint: false } } });
    expect(toolAnnotationPatchLowersCaution(server, { lookup: { readOnlyHint: true, title: 'New' } })).toBe(false);
    expect(toolAnnotationPatchLowersCaution(server, { cautious: { readOnlyHint: true } })).toBe(true);
    // a tool the patch does not name is not read
    expect(toolAnnotationPatchLowersCaution(server, { cautious: { title: 'Only a title' } })).toBe(false);
  });

  it('clearing an override lowers caution only when what is left says less: a trusted server\'s own claim, not an untrusted one\'s', () => {
    const overrides = { lookup: { readOnlyHint: false } };
    for (const cleared of [null, {}, { title: '  ' }, 'garbage', 7]) {
      expect(toolAnnotationPatchLowersCaution(remote({ trusted: true, overrides }), { lookup: cleared }), `trusted ${JSON.stringify(cleared)}`).toBe(true);
      expect(toolAnnotationPatchLowersCaution(remote({ trusted: false, overrides }), { lookup: cleared }), `untrusted ${JSON.stringify(cleared)}`).toBe(false);
    }
  });

  it('the trust the same request sets is the one after the patch', () => {
    // trusted now, and the request turns trust off: the server's claims stop counting, the override is judged alone
    const server = remote({ trusted: true });
    expect(toolAnnotationPatchLowersCaution(server, { lookup: { readOnlyHint: true } }, { trustServerHints: false })).toBe(false);
    expect(toolAnnotationPatchLowersCaution(server, { lookup: { readOnlyHint: true } }, { trustServerHints: true })).toBe(false);
    expect(toolAnnotationPatchLowersCaution(server, { cautious: { readOnlyHint: true } }, { trustServerHints: false })).toBe(true);
  });

  it('a trust the same request turns on or off changes what the tool says after the patch', () => {
    // untrusted now, the request trusts the server: its claims count, so even a title-only entry ends with less caution
    expect(toolAnnotationPatchLowersCaution(remote({ trusted: false }), { lookup: { title: 'Only a title' } }, { trustServerHints: true })).toBe(true);
    expect(toolAnnotationPatchLowersCaution(remote({ trusted: false }), { lookup: { title: 'Only a title' } })).toBe(false);
    // trusted now with a raising override held back by the server's claim: clearing it lowers caution, unless the same request stops trusting the server
    const server = remote({ trusted: true, overrides: { lookup: { readOnlyHint: false } } });
    expect(toolAnnotationPatchLowersCaution(server, { lookup: null })).toBe(true);
    expect(toolAnnotationPatchLowersCaution(server, { lookup: null }, { trustServerHints: false })).toBe(false);
  });

  it('OpenAPI actions read their method: a POST action marked read-only lowers, a GET one is already read-only', () => {
    const server = remote({
      sourceType: 'openapi',
      tools: [tool('get_item', { httpMethod: 'GET' }), tool('create_item', { httpMethod: 'POST' })],
    });
    expect(toolAnnotationPatchLowersCaution(server, { create_item: { readOnlyHint: true } })).toBe(true);
    expect(toolAnnotationPatchLowersCaution(server, { get_item: { readOnlyHint: true } })).toBe(false);
    expect(toolAnnotationPatchLowersCaution(server, { create_item: { readOnlyHint: false } })).toBe(false);
  });

  it('an internal server\'s source defaults count as what the tool already says', () => {
    const server = remote({ sourceType: 'internal', tools: [tool('read_docs')] });
    expect(toolAnnotationPatchLowersCaution(server, { read_docs: LOWERING })).toBe(false);
    expect(toolAnnotationPatchLowersCaution(server, { read_docs: { readOnlyHint: false } })).toBe(false);
  });

  it('a tool the server does not list is judged with no server markings', () => {
    expect(toolAnnotationPatchLowersCaution(remote({ trusted: false }), { unknown_tool: { readOnlyHint: true } })).toBe(true);
    expect(toolAnnotationPatchLowersCaution(remote({ trusted: false }), { unknown_tool: { readOnlyHint: false } })).toBe(false);
  });

  it('a body without a usable map asks nothing', () => {
    const server = remote({ trusted: false });
    for (const patch of [undefined, null, [], 'x', 3, {}]) {
      expect(toolAnnotationPatchLowersCaution(server, patch), JSON.stringify(patch)).toBe(false);
    }
  });

  it('agrees with what approval reads: a lowering patch is exactly one that changes the effective markings downward', () => {
    const server = remote({ trusted: false });
    const defaults = undefined;
    const before = mcpToolMarkings(server.tools[0], undefined, defaults, { trustServerHints: false });
    const after = mcpToolMarkings(server.tools[0], { readOnlyHint: true }, defaults, { trustServerHints: false });
    expect(lowersCaution(before, after)).toBe(true);
    expect(toolAnnotationPatchLowersCaution(server, { lookup: { readOnlyHint: true } })).toBe(true);
  });
});

describe('exposureEditRevivesConnector (a PATCH body against the stored exposure)', () => {
  const stored = (headerAuth?: unknown, accessMode: 'token' | 'public' = 'token') =>
    ({ exposure: { protocols: ['streamable-http'], accessMode, ...(headerAuth === undefined ? {} : { headerAuth }) } }) as never;
  const ON = { enabled: true, headerName: 'X-API-Key' };
  const OFF = { enabled: false, headerName: 'X-API-Key' };
  const on = (name = 'X-API-Key') => ({ exposure: { headerAuth: { enabled: true, headerName: name } } });
  const HEADER = 'exposure.headerAuth';
  const ACCESS = 'exposure.accessMode';

  it('header authentication off, or never set up, then on is a switch on', () => {
    expect(exposureEditRevivesConnector(on(), stored(OFF))).toBe(HEADER);
    expect(exposureEditRevivesConnector(on(), stored())).toBe(HEADER);
    expect(exposureEditRevivesConnector({ exposure: { headerAuth: { enabled: true } } }, stored(OFF))).toBe(HEADER);
    expect(exposureEditRevivesConnector(on(), { exposure: undefined } as never)).toBe(HEADER);
    // stored on, but under a name that is reserved since: not live, so turning it on is a switch
    expect(exposureEditRevivesConnector(on(), stored({ enabled: true, headerName: 'Content-Type' }))).toBe(HEADER);
    // together with leaving public access, it is the header switch that is named
    expect(exposureEditRevivesConnector({ exposure: { accessMode: 'token', headerAuth: { enabled: true } } }, stored(OFF, 'public'))).toBe(HEADER);
  });

  it('leaving public access while header authentication is live is the access-mode edit', () => {
    expect(exposureEditRevivesConnector({ exposure: { accessMode: 'token' } }, stored(ON, 'public'))).toBe(ACCESS);
    expect(exposureEditRevivesConnector({ exposure: { accessMode: 'token', protocols: ['sse'] } }, stored(ON, 'public'))).toBe(ACCESS);
    // any value that is not "public" is token access, as the save reads it
    expect(exposureEditRevivesConnector({ exposure: { accessMode: 'private' } }, stored(ON, 'public'))).toBe(ACCESS);
    // the header setting sent as live again is still live
    expect(exposureEditRevivesConnector({ exposure: { accessMode: 'token', headerAuth: { enabled: true } } }, stored(ON, 'public'))).toBe(ACCESS);
  });

  it('on already, switched off, cleared, left out, still public, or not leaving public is not', () => {
    expect(exposureEditRevivesConnector(on('X-Other-Key'), stored(ON))).toBeUndefined();
    expect(exposureEditRevivesConnector({ exposure: { headerAuth: { enabled: false } } }, stored(OFF))).toBeUndefined();
    expect(exposureEditRevivesConnector({ exposure: { headerAuth: null } }, stored(OFF))).toBeUndefined();
    expect(exposureEditRevivesConnector({ exposure: { protocols: ['sse'] } }, stored(OFF))).toBeUndefined();
    expect(exposureEditRevivesConnector({ name: 'Renamed' }, stored(OFF))).toBeUndefined();
    expect(exposureEditRevivesConnector({ exposure: 'public' }, stored(OFF))).toBeUndefined();
    // leaving public with header authentication off, or switching it off in the same edit, or clearing it: nothing becomes effective
    expect(exposureEditRevivesConnector({ exposure: { accessMode: 'token' } }, stored(OFF, 'public'))).toBeUndefined();
    expect(exposureEditRevivesConnector({ exposure: { accessMode: 'token' } }, stored(undefined, 'public'))).toBeUndefined();
    expect(exposureEditRevivesConnector({ exposure: { accessMode: 'token', headerAuth: { enabled: false } } }, stored(ON, 'public'))).toBeUndefined();
    expect(exposureEditRevivesConnector({ exposure: { accessMode: 'token', headerAuth: null } }, stored(ON, 'public'))).toBeUndefined();
    // staying public, token access stated again, other settings while public, a rename: no change of access
    expect(exposureEditRevivesConnector({ exposure: { accessMode: 'public' } }, stored(ON, 'public'))).toBeUndefined();
    expect(exposureEditRevivesConnector({ exposure: { accessMode: 'token' } }, stored(ON))).toBeUndefined();
    expect(exposureEditRevivesConnector({ exposure: { protocols: ['sse'] } }, stored(ON, 'public'))).toBeUndefined();
    expect(exposureEditRevivesConnector({ exposure: { accessMode: 'public' } }, stored(ON))).toBeUndefined();
    expect(exposureEditRevivesConnector({ name: 'Renamed' }, stored(ON, 'public'))).toBeUndefined();
  });

  it('a malformed setting is the save\'s own 400', () => {
    expect(() => exposureEditRevivesConnector({ exposure: { headerAuth: 'yes' } }, stored())).toThrow(/must be an object or null/);
    expect(() => exposureEditRevivesConnector({ exposure: { headerAuth: { enabled: 'true' } } }, stored())).toThrow(/must be a boolean/);
  });
});
