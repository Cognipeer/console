/**
 * Which server this process runs: the application, or a boot mode (`@/enterprise/boot-modes`) that replaces it.
 *
 * A mode is chosen by its flag, read strictly: off when unset, empty, `0` or `false`; on when `1` or `true`. Any other
 * value, two modes at once, or a mode this edition does not have stops the start-up. Starting the application instead
 * would be the wrong way to fail: whoever sets a mode's flag expects the application not to run (no user writes, no
 * schedulers or workers).
 */
import { bootModes as editionModes, type BootModeStart } from '@/enterprise/boot-modes';

/** Each mode's flag. */
export const BOOT_MODE_FLAGS: Readonly<Record<string, string>> = {
  PG_MIGRATION_MODE: 'pg-migration',
};

const ON = new Set(['1', 'true']);
const OFF = new Set(['', '0', 'false']);

export type BootModeChoice =
  | { mode: null }
  | { mode: string; flag: string; load: () => Promise<BootModeStart> };

export class BootModeError extends Error {
  override name = 'BootModeError';
}

export function chooseBootMode(
  env: Readonly<Record<string, string | undefined>>,
  modes: Readonly<Record<string, () => Promise<BootModeStart>>> = editionModes,
  flags: Readonly<Record<string, string>> = BOOT_MODE_FLAGS,
): BootModeChoice {
  const on: [flag: string, mode: string][] = [];
  for (const [flag, mode] of Object.entries(flags)) {
    const value = (env[flag] ?? '').trim().toLowerCase();
    if (OFF.has(value)) continue;
    if (!ON.has(value)) throw new BootModeError(`${flag} must be 1 or true (on), or 0, false or unset (off)`);
    on.push([flag, mode]);
  }
  if (on.length === 0) return { mode: null };
  if (on.length > 1) throw new BootModeError(`one boot mode at a time: ${on.map(([flag]) => flag).join(' and ')} are on`);
  const [flag, mode] = on[0];
  if (!Object.hasOwn(modes, mode)) {
    throw new BootModeError(`${flag} is on, but this edition has no ${mode} mode: unset ${flag} to start the application`);
  }
  return { mode, flag, load: modes[mode] };
}
