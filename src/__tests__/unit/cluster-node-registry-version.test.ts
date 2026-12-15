/**
 * The version a node reports in the cluster table (diagnostics page, doctor CLI): the release the image was built
 * as (CONSOLE_VERSION), the same value the diagnostics summary shows. Outside a released image there is none, and
 * app/package.json's version stands in, as before.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  upsertNode: vi.fn(async (record: Record<string, unknown>) => record),
}));

vi.mock('@/lib/database', () => ({
  getDatabase: vi.fn(async () => ({ upsertNode: h.upsertNode })),
}));

import { registerThisNode, resetNodeRegistryForTests } from '@/lib/core/cluster/nodeRegistry';
import { reloadConfig } from '@/lib/core/config';
import pkg from '../../../package.json';

const ORIGINAL = process.env.CONSOLE_VERSION;

function setConsoleVersion(value: string | undefined): void {
  if (value === undefined) delete process.env.CONSOLE_VERSION;
  else process.env.CONSOLE_VERSION = value;
  reloadConfig();
}

/** Registers this node with CONSOLE_VERSION set to `value` and returns the version written to its row. */
async function registeredVersion(value: string | undefined): Promise<unknown> {
  setConsoleVersion(value);
  resetNodeRegistryForTests();
  await registerThisNode();
  return h.upsertNode.mock.calls.at(-1)?.[0]?.version;
}

beforeEach(() => {
  h.upsertNode.mockClear();
});

afterEach(() => {
  // Stops the heartbeat and stale-node timers the registration started.
  resetNodeRegistryForTests();
  setConsoleVersion(ORIGINAL);
});

describe('node registry: the version a node reports', () => {
  it('is the release the image was built as (CONSOLE_VERSION)', async () => {
    expect(await registeredVersion('1.41.4')).toBe('1.41.4');
  });

  it("is app/package.json's version outside a released image", async () => {
    expect(await registeredVersion(undefined)).toBe(pkg.version);
    expect(await registeredVersion('')).toBe(pkg.version);
    expect(await registeredVersion('   ')).toBe(pkg.version);
  });
});
