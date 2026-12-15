/**
 * One capability gate for the MCP servers whose creation or change starts something on the gateway's side.
 *
 * Most MCP servers only make the gateway call another host. Two kinds do more, and whoever stores one needs the
 * matching capability, whichever entry point the request came through (dashboard, token authoring, agent import,
 * hub attach), so the check lives here, in the service every path calls, and not in each route:
 *
 *  - `stdio_subprocess`: a stdio server in the default execution mode starts `npx` / `uvx` with a caller-chosen
 *    package and arguments as a process of the gateway host. Held by MCP admin. An internal server on the browser
 *    provider asks the same question (the same callback, the same level): its tools drive a managed browser that
 *    reaches addresses the console itself can reach.
 *  - `sandbox_serving`: a stdio server that runs in a sandbox, or an internal server on a sandbox provider, hands
 *    its callers the right to run code in the project's sandboxes. Held by Sandbox write in the project.
 *
 * The caller answers each question with a callback (the routes build them from the request, the policy engine
 * decides). A missing callback refuses, so a caller that forgets to pass one fails closed; a callback that throws
 * (the engine could not decide: 503) propagates and nothing is written.
 */

import type { IMcpServer, IMcpStdioConfig, McpSourceType } from '@/lib/database';
import { browserProvider } from './internal/browserProvider';
import { sandboxInstanceProvider, sandboxProvider } from './internal/sandboxProvider';
import { stdioLaunchChanged } from './storedSecretsGuard';

export type McpLaunchCapability = 'stdio_subprocess' | 'sandbox_serving';

/** The part of the input the refusal names (the body field a client would correct). */
export type McpLaunchField = 'stdioConfig' | 'internalConfig';

/** The questions a caller can answer; an absent one means "no". */
export interface McpCapabilities {
  /** May the caller start a stdio server as a process of this host (MCP admin)? */
  stdioSubprocess?: () => Promise<boolean>;
  /** May the caller serve a sandbox over MCP, or run a server in one (Sandbox write in the project)? */
  sandboxServing?: () => Promise<boolean>;
}

export interface McpLaunchRequirement {
  capability: McpLaunchCapability;
  field: McpLaunchField;
}

/**
 * Internal providers that serve a sandbox, by id (compared as strings: this file is community code and the sandbox
 * module is not). A server on one of them is created, or pointed at another template or sandbox, only with
 * Sandbox write.
 */
export const SANDBOX_MCP_PROVIDER_IDS: ReadonlySet<string> = new Set([sandboxProvider.id, sandboxInstanceProvider.id]);

/**
 * Internal providers whose server needs MCP admin, by id: a server on one of them is created, or pointed at another
 * instance, only by someone who holds the same capability a stdio subprocess server needs (`stdio_subprocess`,
 * MCP admin), not by MCP write alone.
 */
export const ADMIN_MCP_PROVIDER_IDS: ReadonlySet<string> = new Set([browserProvider.id]);

/** Thrown when a create or update needs a capability the caller does not hold. */
export class McpCapabilityForbiddenError extends Error {
  readonly code: McpLaunchCapability;
  readonly field: McpLaunchField;

  constructor(requirement: McpLaunchRequirement) {
    super(
      requirement.capability === 'sandbox_serving'
        ? 'Running or serving a sandbox over MCP needs write access to Sandbox in this project.'
        : requirement.field === 'internalConfig'
          ? 'Serving a browser over MCP needs admin access to MCP.'
          : 'Starting a stdio MCP server as a process of the gateway needs admin access to MCP.',
    );
    this.name = 'McpCapabilityForbiddenError';
    this.code = requirement.capability;
    this.field = requirement.field;
  }
}

export function isMcpCapabilityForbiddenError(error: unknown): error is McpCapabilityForbiddenError {
  return error instanceof McpCapabilityForbiddenError;
}

/** What a create (or an import of an embedded server) asks for, from the settings that decide how the server runs. */
export interface McpLaunchInput {
  sourceType?: McpSourceType;
  stdioConfig?: Pick<IMcpStdioConfig, 'executionMode'> | undefined;
  internalConfig?: { provider?: string } | undefined;
}

/** Each capability once (the first field that needs it is the one a refusal names): the caller is asked once. */
function dedupe(requirements: McpLaunchRequirement[]): McpLaunchRequirement[] {
  const seen = new Set<McpLaunchCapability>();
  return requirements.filter((r) => {
    if (seen.has(r.capability)) return false;
    seen.add(r.capability);
    return true;
  });
}

/**
 * What creating a server with these settings needs. A stdio launch config counts whatever the source type says
 * (nothing legitimate sends one with another source type, and a stored one must never be left ungated): in the
 * sandbox mode it needs `sandbox_serving`, in any other mode (the default) `stdio_subprocess`. An internal server on
 * a sandbox provider needs `sandbox_serving`, one on the browser provider `stdio_subprocess` (MCP admin). Remote,
 * OpenAPI, composite and the other internal providers need nothing here.
 */
export function launchRequirementsForCreate(input: McpLaunchInput): McpLaunchRequirement[] {
  const requirements: McpLaunchRequirement[] = [];
  if (input.sourceType === 'stdio' || input.stdioConfig) {
    requirements.push({
      capability: input.stdioConfig?.executionMode === 'sandbox' ? 'sandbox_serving' : 'stdio_subprocess',
      field: 'stdioConfig',
    });
  }
  const provider = input.internalConfig?.provider?.trim();
  if (provider && SANDBOX_MCP_PROVIDER_IDS.has(provider)) {
    requirements.push({ capability: 'sandbox_serving', field: 'internalConfig' });
  }
  if (provider && ADMIN_MCP_PROVIDER_IDS.has(provider)) {
    requirements.push({ capability: 'stdio_subprocess', field: 'internalConfig' });
  }
  return dedupe(requirements);
}

/** The stored settings without the instance the sandbox host recorded when it provisioned the server (not a launch setting). */
function withoutProvisionedInstance(config: IMcpStdioConfig): IMcpStdioConfig {
  if (!config.sandbox) return config;
  const { instanceId: _instanceId, ...sandbox } = config.sandbox;
  void _instanceId;
  return { ...config, sandbox };
}

/** The update an `updateMcpServer` call asks for, as far as the gate reads it. */
export interface McpLaunchUpdate {
  stdioConfig?: IMcpStdioConfig;
  internalConfig?: { provider?: string };
}

/**
 * What an update needs. Only a request that SENDS the settings is asked:
 *  - a stdio config in any mode but the sandbox one needs `stdio_subprocess` (re-saving a subprocess server asks
 *    too, as it always did: the request names how a host process is started);
 *  - a stdio config in the sandbox mode needs `sandbox_serving` only when it changes how the server launches
 *    (package, runtime, arguments, environment, template, resources, or a switch of the mode): re-saving the same
 *    launch settings asks nothing;
 *  - an internal config on a sandbox provider (the sent provider, else the stored one) needs `sandbox_serving`, one on
 *    the browser provider `stdio_subprocess` (MCP admin: a switch to it, and a re-save of it, ask like a stdio config).
 * Other edits (name, exposure, tools, access, ...) ask nothing here.
 */
export function launchRequirementsForUpdate(existing: IMcpServer, update: McpLaunchUpdate): McpLaunchRequirement[] {
  const requirements: McpLaunchRequirement[] = [];
  const next = update.stdioConfig;
  if (next) {
    if (next.executionMode !== 'sandbox') {
      requirements.push({ capability: 'stdio_subprocess', field: 'stdioConfig' });
    } else {
      const stored = existing.stdioConfig;
      const comparable = stored && !next.sandbox?.instanceId ? withoutProvisionedInstance(stored) : stored;
      if (!comparable || stdioLaunchChanged(comparable, next)) {
        requirements.push({ capability: 'sandbox_serving', field: 'stdioConfig' });
      }
    }
  }
  if (update.internalConfig) {
    const stored = (existing.metadata as { internal?: { provider?: unknown } } | undefined)?.internal?.provider;
    const provider = (update.internalConfig.provider?.trim() || (typeof stored === 'string' ? stored : '')).trim();
    if (provider && SANDBOX_MCP_PROVIDER_IDS.has(provider)) {
      requirements.push({ capability: 'sandbox_serving', field: 'internalConfig' });
    }
    if (provider && ADMIN_MCP_PROVIDER_IDS.has(provider)) {
      requirements.push({ capability: 'stdio_subprocess', field: 'internalConfig' });
    }
  }
  return dedupe(requirements);
}

/**
 * Asks the caller for each capability the requirements name. Throws `McpCapabilityForbiddenError` for the first one
 * the caller does not hold (an absent callback is a "no"); an error the callback throws propagates.
 */
export async function assertLaunchCapabilities(
  requirements: readonly McpLaunchRequirement[],
  capabilities: McpCapabilities | undefined,
): Promise<void> {
  for (const requirement of requirements) {
    const ask = requirement.capability === 'stdio_subprocess'
      ? capabilities?.stdioSubprocess
      : capabilities?.sandboxServing;
    if (!ask || !(await ask())) throw new McpCapabilityForbiddenError(requirement);
  }
}

/**
 * The same questions, each asked at most once: a caller that checks a batch up front (an import that creates several
 * servers) and then creates them one by one answers every question a single time, so the answer cannot change halfway
 * (nor an engine outage surface in the middle of the batch), and the engine is not asked again per server.
 */
export function memoizedCapabilities(capabilities: McpCapabilities | undefined): McpCapabilities {
  const once = (ask: (() => Promise<boolean>) | undefined): (() => Promise<boolean>) | undefined => {
    if (!ask) return undefined;
    let answer: Promise<boolean> | undefined;
    return () => (answer ??= ask());
  };
  return {
    stdioSubprocess: once(capabilities?.stdioSubprocess),
    sandboxServing: once(capabilities?.sandboxServing),
  };
}
