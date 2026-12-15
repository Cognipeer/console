'use client';

/**
 * Where the agent's tool sources reach the Connectors module (whose account a connector's tool acts as).
 *
 * Connectors ship with the Enterprise overlay. The community build gets this file: no connector tools, no labels.
 * The Enterprise overlay replaces it at the same path, so keep every export and its shape as they are.
 */

/** Whose account each connector acts as, by connector id. */
export type ConnectorAccountModes = Record<string, 'org' | 'user'>;

/** The project's connectors' account modes, or null where Connectors are not available. */
export function useConnectorAccountModes(enabled: boolean): ConnectorAccountModes | null {
  void enabled;
  return null;
}
