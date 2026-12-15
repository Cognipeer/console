/**
 * TEST ONLY: the capability answers a test caller of `createMcpServer` / `updateMcpServer` hands the service.
 *
 * The service refuses a stdio server (subprocess or sandbox) and an internal server on a sandbox provider unless the
 * caller answers the matching question with a callback (`services/mcp/capabilityGate.ts`; a missing callback is a
 * refusal). A test that creates such a server through the real service to test something else uses
 * `ALL_MCP_OPTIONS`; a test of the gate itself builds answers with `capabilitiesAnswering` and reads the spies.
 * There is deliberately nothing like this in production code: no environment switch, no bypass flag.
 */

import { vi } from 'vitest';
import type { McpCapabilities } from '@/lib/services/mcp/capabilityGate';

/** A caller who may start stdio subprocesses (MCP admin) and work in sandboxes (Sandbox write). */
export const ALL_MCP_CAPABILITIES: McpCapabilities = {
  stdioSubprocess: async () => true,
  sandboxServing: async () => true,
};

/**
 * `createMcpServer(..., audit, ALL_MCP_OPTIONS)`; for `updateMcpServer` spread it into the options. A composite server
 * is saved only when the caller says the saver may use each member (`canUseCompositeMember`, `serverAccess.ts`; a
 * missing answer refuses every member), so this also answers yes to that.
 */
export const ALL_MCP_OPTIONS = {
  capabilities: ALL_MCP_CAPABILITIES,
  canUseCompositeMember: async () => true,
} as const;

export type CapabilityAnswer = boolean | Error;

/** Answers with spies: `true` / `false` as given, an `Error` is thrown (the engine could not decide). */
export function capabilitiesAnswering(answers: { stdioSubprocess?: CapabilityAnswer; sandboxServing?: CapabilityAnswer }) {
  const ask = (answer: CapabilityAnswer) => vi.fn(async () => {
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const stdioSubprocess = ask(answers.stdioSubprocess ?? false);
  const sandboxServing = ask(answers.sandboxServing ?? false);
  return { capabilities: { stdioSubprocess, sandboxServing } as McpCapabilities, stdioSubprocess, sandboxServing };
}
