/**
 * Boot modes — COMMUNITY edition: there are none.
 *
 * A boot mode is another server the same image runs instead of the application (src/server/bootMode.ts). The
 * community edition has no mode, so it refuses every mode's flag rather than start the application.
 */

export interface BootModeOptions {
  host: string;
  port: number;
  dev: boolean;
}

/** Starts the mode's server and resolves once it listens. A refused start throws: the process exits 1. */
export type BootModeStart = (options: BootModeOptions) => Promise<void>;

export const bootModes: Readonly<Record<string, () => Promise<BootModeStart>>> = {};
