/**
 * Boot modes (src/server/bootMode.ts): a mode's flag replaces the application with the mode's server. Off unless the
 * flag is on; any doubt (an unknown value, two modes, a mode the edition lacks) stops the start-up rather than start
 * the application.
 */
import { describe, expect, it } from 'vitest';
import { BOOT_MODE_FLAGS, BootModeError, chooseBootMode } from '@/server/bootMode';
import type { BootModeStart } from '@/enterprise/boot-modes';

const start: BootModeStart = async () => undefined;
const modes = { alpha: async () => start, beta: async () => start };
const flags = { ALPHA_MODE: 'alpha', BETA_MODE: 'beta', GAMMA_MODE: 'gamma' };

describe('chooseBootMode', () => {
  it('runs the application when no flag is on', () => {
    expect(chooseBootMode({}, modes, flags)).toEqual({ mode: null });
    for (const off of ['', ' ', '0', 'false', 'FALSE']) {
      expect(chooseBootMode({ ALPHA_MODE: off }, modes, flags)).toEqual({ mode: null });
    }
  });

  it('picks the mode whose flag is on', async () => {
    for (const on of ['1', 'true', 'TRUE', ' 1 ']) {
      const choice = chooseBootMode({ ALPHA_MODE: on }, modes, flags);
      expect(choice).toMatchObject({ mode: 'alpha', flag: 'ALPHA_MODE' });
      if (choice.mode) expect(await choice.load()).toBe(start);
    }
  });

  it('refuses a value that is neither on nor off', () => {
    for (const value of ['yes', 'on', '2', 'enabled']) {
      expect(() => chooseBootMode({ ALPHA_MODE: value }, modes, flags)).toThrow(BootModeError);
    }
  });

  it('refuses two modes at once', () => {
    expect(() => chooseBootMode({ ALPHA_MODE: '1', BETA_MODE: '1' }, modes, flags)).toThrow(/one boot mode at a time/);
  });

  it('refuses a mode this edition does not have, instead of starting the application', () => {
    expect(() => chooseBootMode({ GAMMA_MODE: '1' }, modes, flags)).toThrow(/this edition has no gamma mode/);
    expect(() => chooseBootMode({ GAMMA_MODE: '1' }, {}, flags)).toThrow(BootModeError);
  });

  it('does not read a mode from the prototype', () => {
    expect(() => chooseBootMode({ X: '1' }, modes, { X: 'constructor' })).toThrow(/no constructor mode/);
  });

  it('knows the migration mode flag', () => {
    expect(BOOT_MODE_FLAGS.PG_MIGRATION_MODE).toBe('pg-migration');
  });
});
