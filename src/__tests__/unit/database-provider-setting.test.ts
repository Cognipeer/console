/**
 * An unrecognised DB_PROVIDER reads as the default (sqlite) in the config, so the database factory refuses it
 * itself: a process that reaches the database without the start-up check (a script, a worker entry) never opens
 * an SQLite database in place of the one the operator meant.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { getConfigSource, setConfigSource } from '@/lib/core/config';
import { disconnectDatabase, getDatabase } from '@/lib/database';

const originalSource = getConfigSource();
const dirs: string[] = [];

afterEach(async () => {
  await disconnectDatabase();
  setConfigSource(originalSource);
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function useSettings(values: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-provider-setting-'));
  dirs.push(dir);
  const dataDir = path.join(dir, 'data');
  setConfigSource({ name: 'test', get: (key) => ({ SQLITE_DATA_DIR: dataDir, ...values })[key] });
  return dataDir;
}

describe('getDatabase and DB_PROVIDER', () => {
  it('refuses an unrecognised value and opens nothing', async () => {
    const dataDir = useSettings({ DB_PROVIDER: 'mongdb' });
    await expect(getDatabase()).rejects.toThrow('DB_PROVIDER="mongdb" is not a value this build recognises');
    expect(fs.existsSync(dataDir)).toBe(false);
  });

  it('opens SQLite when DB_PROVIDER is unset', async () => {
    const dataDir = useSettings({});
    const db = await getDatabase();
    expect(db).toBeTruthy();
    expect(fs.existsSync(dataDir)).toBe(true);
  });
});
