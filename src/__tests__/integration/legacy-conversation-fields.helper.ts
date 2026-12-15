/**
 * Writes conversation / agent fields the app no longer writes (an inline transcript, room rotation fields) the way an
 * older release stored them, straight into the provider's tables, so a test can set up what the migration finds.
 */
import { Collection, ObjectId } from 'mongodb';
import { vi } from 'vitest';
import type { DatabaseProvider, IAgentConversationMessage } from '@/lib/database';
import { parityKindOf } from './db-parity.helper';

type InsertMany = (this: Collection, ...args: unknown[]) => Promise<unknown>;

/**
 * MongoDB: holds the next insert into the message store until `release()`: an append that has taken its places on the
 * conversation and not written its rows yet. `reached` settles once it is held; `restore()` ends the hold for good.
 * With `fail`, the held insert then fails with it instead of writing.
 */
export function holdNextMessageInsert(options: { fail?: Error } = {}): { reached: Promise<void>; release: () => void; restore: () => void } {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let reach!: () => void;
  const reached = new Promise<void>((resolve) => { reach = resolve; });
  const prototype = Collection.prototype as unknown as { insertMany: InsertMany };
  const original = prototype.insertMany;
  let held = false;
  const spy = vi.spyOn(prototype, 'insertMany').mockImplementation(async function (this: Collection, ...args: unknown[]) {
    if (!held && this.collectionName === 'agent_conversation_messages') {
      held = true;
      reach();
      await gate;
      if (options.fail) throw options.fail;
    }
    return original.apply(this, args);
  });
  return { reached, release, restore: () => spy.mockRestore() };
}

export async function writeLegacy(db: DatabaseProvider, table: 'agent_conversations' | 'agents', id: string, fields: Record<string, unknown>): Promise<void> {
  // A Mongo tenant database (collection) or a SQL one (prepare), depending on the provider.
  const raw = db as unknown as {
    getTenantDb(): {
      collection(name: string): { updateOne(filter: object, update: object): Promise<unknown> };
      prepare(sql: string): { run(params: object): unknown };
    };
  };
  if (parityKindOf(db) === 'mongodb') {
    await raw.getTenantDb().collection(table).updateOne({ _id: new ObjectId(id) }, { $set: fields });
    return;
  }
  const params: Record<string, unknown> = { id };
  const sets = Object.entries(fields).map(([key, value]) => {
    params[key] = value instanceof Date ? value.toISOString() : typeof value === 'object' && value !== null ? JSON.stringify(value) : value;
    return `${key} = @${key}`;
  });
  await raw.getTenantDb().prepare(`UPDATE ${table} SET ${sets.join(', ')} WHERE id = @id`).run(params);
}

/** Resolves after `ms` (lets a write that is now waiting reach its wait). */
export const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A minute of a fixed day, so message timestamps sort as written. */
export const at = (minute: number) => new Date(Date.UTC(2026, 10, 20, 9, minute));

export const say = (role: 'user' | 'assistant', content: string, minute: number, extra: Partial<IAgentConversationMessage> = {}): IAgentConversationMessage =>
  ({ role, content, timestamp: at(minute), ...extra });
