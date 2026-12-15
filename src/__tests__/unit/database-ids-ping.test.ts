import { describe, expect, it, vi } from 'vitest';
import { isValidMongoId, isValidSqliteId, toMongoObjectIds } from '@/lib/database/ids';
import { MongoDBProviderBase } from '@/lib/database/mongodb/base';
import { SQLiteProviderBase } from '@/lib/database/sqlite/base';

describe('provider-neutral ids', () => {
  it('accepts ObjectId strings on MongoDB and rejects junk and non-strings', () => {
    expect(isValidMongoId('507f1f77bcf86cd799439011')).toBe(true);
    expect(isValidMongoId('not-an-id')).toBe(false);
    expect(isValidMongoId('')).toBe(false);
    expect(isValidMongoId(undefined)).toBe(false);
    expect(isValidMongoId(42)).toBe(false);
  });

  it('accepts any non-empty string on SQLite', () => {
    expect(isValidSqliteId('7c9e6679-7425-40de-944b-e07fc1f90ae7')).toBe(true);
    expect(isValidSqliteId('')).toBe(false);
    expect(isValidSqliteId(null)).toBe(false);
  });

  it('toMongoObjectIds drops invalid values and keeps the rest', () => {
    const out = toMongoObjectIds(['507f1f77bcf86cd799439011', 'nope', '507f1f77bcf86cd799439012']);
    expect(out.map(String)).toEqual(['507f1f77bcf86cd799439011', '507f1f77bcf86cd799439012']);
    expect(toMongoObjectIds(['x'])).toEqual([]);
  });

  it('providers expose isValidId', () => {
    const mongo = new MongoDBProviderBase('mongodb://localhost:27017');
    const sqlite = new SQLiteProviderBase('/tmp/unused', 'x');
    expect(mongo.isValidId('507f1f77bcf86cd799439011')).toBe(true);
    expect(mongo.isValidId('abc')).toBe(false);
    expect(sqlite.isValidId('abc')).toBe(true);
  });
});

describe('provider ping', () => {
  it('rejects before connect on both providers', async () => {
    await expect(new MongoDBProviderBase('mongodb://localhost:27017').ping()).rejects.toThrow('No client');
    await expect(new SQLiteProviderBase('/tmp/unused', 'x').ping()).rejects.toThrow('No database handle');
  });

  it('MongoDB pings the admin database', async () => {
    const command = vi.fn().mockResolvedValue({ ok: 1 });
    const db = vi.fn().mockReturnValue({ command });
    const p = new MongoDBProviderBase('mongodb://localhost:27017');
    (p as unknown as { client: unknown }).client = { db };
    await p.ping();
    expect(db).toHaveBeenCalledWith('admin');
    expect(command).toHaveBeenCalledWith({ ping: 1 });
  });

  it('SQLite runs SELECT 1 on the main database', async () => {
    const get = vi.fn();
    const prepare = vi.fn().mockReturnValue({ get });
    const p = new SQLiteProviderBase('/tmp/unused', 'x');
    (p as unknown as { mainDb: unknown }).mainDb = { prepare };
    await p.ping();
    expect(prepare).toHaveBeenCalledWith('SELECT 1');
    expect(get).toHaveBeenCalled();
  });
});
