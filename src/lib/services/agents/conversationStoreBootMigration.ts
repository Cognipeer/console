/**
 * The message store migration at boot. An installation that upgrades from a release that kept each conversation's
 * transcript on the conversation (1.43 and earlier) is migrated by the node that starts, before that node serves:
 * src/server/bootstrap.ts runs this after tenant reconciliation and before the schedulers and queue consumers, and the
 * API answers 503 until the boot ends. It is `migrateConversationStore` (conversationStoreMigration.ts), what
 * `scripts/migrate-conversation-messages.ts --apply` runs, for every tenant that still has something to migrate: a
 * conversation with an inline transcript, or a record with a room rotation field. A tenant with neither is not touched,
 * so a node of an installation migrated already (or created on this release) reads a few small queries per tenant and
 * goes on.
 *
 * One node migrates at a time: it holds a cluster lock (several nodes need `CACHE_PROVIDER=redis`) and renews it while
 * it works. Another node waits as long as the lock is held, then takes the lock itself and reads the tenants again: what
 * the other node finished is no longer there, and what a node that died left is migrated now. A node whose lock may have
 * expired (no renewal got through in time) or was taken stops after the tenant it is on, and goes back to taking the
 * lock or waiting for the node that holds it, so that the tenants it left are migrated by it (once the lock is free) or
 * by the holder. A boot holds the lock in at most three rounds in all (`MAX_LOST_LOCK_ROUNDS`, so two re-takes): then it
 * logs the tenants left as an error and the boot goes on. A tenant this node handled is not handled again in the same
 * boot.
 *
 * A tenant that fails (a thrown error) is logged as an error and does not stop the boot; the next boot tries it again.
 * A tenant the migration left unfinished (`held`) is one log per tenant per boot, that says which hold it is
 * (`heldReason`). Two of them are warnings, because nothing is lost and only the rooms it could not merge stay as they
 * are: `transactions_required` (MongoDB without transactions, as the bundled on-prem charts run it: the rotated rooms
 * stay separate conversations, the room showing its latest period, until the database is a replica set or mongos) and
 * `scopes_busy` (a turn was running or input was queued: the next boot merges them). A boot does not wait for a room in
 * use (`BOOT_ROOM_WAIT_MS`): it leaves the scope at once, so the node is ready without delay; the script still waits
 * its 10 s for each such room. `transcript_conflicts` stays an
 * error: transcripts were left inline, so their earlier messages stay hidden, and a conflict may not clear by itself.
 * Its conversations keep working: those from before the upgrade show their earlier messages once it is migrated.
 *
 * No node of the earlier release may still serve while it runs: that release writes the whole transcript on the
 * conversation, so a turn it ran after the migration would be left out of the message store. The deployment stops the
 * old nodes before this one starts (Kubernetes `strategy: Recreate`, or scaled to 0 first).
 *
 * `AGENT_MESSAGE_STORE_BOOT_MIGRATION=false` turns it off: the boot then only warns about the tenants left, for the
 * script to be run by hand.
 */
import { getCache } from '@/lib/core/cache';
import type { CacheProvider } from '@/lib/core/cache/cacheProvider.interface';
import { getConfig } from '@/lib/core/config';
import { createLogger } from '@/lib/core/logger';
import { getDatabase, runWithTenantScope } from '@/lib/database';
import { isTenantClosed } from '@/lib/tenancy/offboarding';
import { migrateConversationStore, type ConversationStoreMigrationReport } from './conversationStoreMigration';

const logger = createLogger('agents:message-store-migration');

export const MESSAGE_STORE_MIGRATION_LOCK_KEY = 'agents:message-store-boot-migration';

/** How many rounds of holding the lock a boot has in all (the first, and a re-take after each loss), before it leaves the rest. */
export const MAX_LOST_LOCK_ROUNDS = 3;

/**
 * How long a boot's room merge waits for a room in use: not at all. Rooms are merged one after the other while the node
 * is not ready yet, and a turn that looks running in an earlier room is, at boot, mostly one the previous release was
 * running when it stopped: its mark clears only after the longest turn time, so waiting would delay readiness for each
 * such room and leave it all the same. The scope is merged at the next boot (or by the script).
 */
export const BOOT_ROOM_WAIT_MS = 0;

interface TenantRef {
  name: string;
  dbName: string;
}

/** Timings (tests shorten them). */
export interface BootMigrationDeps {
  sleep?: (ms: number) => Promise<void>;
  /** How long the lock lives without a renewal: how soon a node that died frees it. */
  lockTtlSeconds?: number;
  /** How often the migrating node renews the lock. Well below the TTL. */
  renewEveryMs?: number;
  /** How often a waiting node tries the lock. */
  waitStepMs?: number;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Whether the tenant has a conversation with an inline transcript, or a record with a room rotation field. */
async function hasSomethingToMigrate(tenant: TenantRef): Promise<boolean> {
  return runWithTenantScope(tenant.dbName, async (db) => {
    if ((await db.listInlineAgentConversationTranscripts({ limit: 1 })).length > 0) return true;
    return db.hasAgentRoomRotationFields();
  });
}

/**
 * The open tenants that have something to migrate, but those in `handled` (this node dealt with them in this boot already:
 * migrated, held or failed). A tenant whose check fails is logged and left for the next boot.
 */
async function tenantsToMigrate(handled: ReadonlySet<string> = new Set()): Promise<TenantRef[]> {
  const tenants = await (await getDatabase()).listTenants();
  const pending: TenantRef[] = [];
  for (const tenant of tenants) {
    if (!tenant.dbName || isTenantClosed(tenant) || handled.has(tenant.dbName)) continue;
    const ref = { name: tenant.slug || tenant.dbName, dbName: tenant.dbName };
    try {
      if (await hasSomethingToMigrate(ref)) pending.push(ref);
    } catch (error) {
      logger.error('Message store migration: could not check the tenant; the next boot checks it again', {
        tenant: ref.name,
        error: errorText(error),
      });
    }
  }
  return pending;
}

/** A tenant the migration left unfinished: a warning where nothing is lost, an error for transcripts left inline (see the module comment). */
function logHeld(report: ConversationStoreMigrationReport, summary: Record<string, unknown>): void {
  const meta = { ...summary, heldReason: report.heldReason, held: report.held };
  switch (report.heldReason) {
    case 'transactions_required':
      logger.warn(
        'Message store migration: the tenant\'s messages are migrated and nothing is lost, but its rotated rooms stay as separate'
          + ' conversations (a room shows its latest period) until the database supports transactions (a MongoDB replica set or'
          + ' mongos); the next boot on such a database merges them',
        { ...meta, scopesNotMerged: report.rooms.skipped },
      );
      return;
    case 'transcript_conflicts':
      logger.error(
        `Message store migration: the tenant has ${report.transcripts.conflicts} transcript(s) left inline, so their earlier messages stay hidden;`
          + ' the next boot tries again (a conversation was being written to, or its places hold other messages)',
        { ...meta, transcriptsLeft: report.transcripts.conflicts },
      );
      return;
    default:
      logger.warn(
        `Message store migration: the tenant has ${report.rooms.skipped} scope(s) left for the next boot`
          + ' (a turn was running or input was queued)',
        { ...meta, scopesLeft: report.rooms.skipped },
      );
  }
}

async function migrateTenant(tenant: TenantRef): Promise<void> {
  try {
    const report = await runWithTenantScope(tenant.dbName, (db) => migrateConversationStore(db, {
      apply: true,
      fenceWaitMs: BOOT_ROOM_WAIT_MS,
      onProgress: (line) => logger.info(`Message store migration: ${line}`, { tenant: tenant.name }),
    }));
    const summary = { tenant: tenant.name, transcripts: report.transcripts, rooms: report.rooms, rotation: report.rotation };
    if (report.held) {
      logHeld(report, summary);
    } else {
      logger.info('Message store migration: tenant migrated', summary);
    }
  } catch (error) {
    logger.error('Message store migration failed for the tenant; the next boot tries again', {
      tenant: tenant.name,
      error: errorText(error),
    });
  }
}

type LockOutcome = { finished: true } | { finished: false; left: string[]; reason: string };

/**
 * Migrates what is left, holding the lock `token` (asked for at `askedAt`): renewed every `renewEveryMs`, released at
 * the end. The tenants are read under the lock, so a node that took over from one that finished finds nothing, and one
 * that took over from one that died finds what it left.
 *
 * The node counts the lock as its own only until it would expire: the TTL from when the lock, or its last renewal that
 * got through, was asked for. A renewal that failed or has not answered yet does not move that, and a renewal that
 * found the lock gone ends it. A tenant starts only while the lock is the node's own.
 *
 * Says whether it finished (no tenant left to start) or stopped for the lock, with the tenants it left. A tenant it
 * starts is added to `handled`.
 */
async function migrateHoldingLock(
  cache: CacheProvider,
  token: string,
  askedAt: number,
  timing: Required<Omit<BootMigrationDeps, 'sleep'>>,
  handled: Set<string>,
): Promise<LockOutcome> {
  const ttlMs = timing.lockTtlSeconds * 1000;
  let heldUntil = askedAt + ttlMs;
  let lost = false;
  const renewal = setInterval(() => {
    const sentAt = Date.now();
    cache.extendLock(MESSAGE_STORE_MIGRATION_LOCK_KEY, token, timing.lockTtlSeconds).then((held) => {
      if (lost) return;
      if (held) {
        heldUntil = Math.max(heldUntil, sentAt + ttlMs);
      } else {
        lost = true;
        logger.warn('Message store migration: the lock was taken from this node; it stops after the tenant it is on');
      }
    }, (error: unknown) => {
      // The lock may still be held until `heldUntil`; the next renewal may get through.
      logger.warn('Message store migration: the lock could not be renewed', { error: errorText(error) });
    });
  }, timing.renewEveryMs);
  renewal.unref?.();
  try {
    const tenants = await tenantsToMigrate(handled);
    if (tenants.length === 0) return { finished: true };
    logger.info('Message store migration: migrating', { tenants: tenants.map((tenant) => tenant.name) });
    for (const [index, tenant] of tenants.entries()) {
      if (lost || Date.now() >= heldUntil) {
        return {
          finished: false,
          left: tenants.slice(index).map((left) => left.name),
          reason: lost ? 'lock taken by another node' : 'lock not renewed in time',
        };
      }
      handled.add(tenant.dbName);
      await migrateTenant(tenant);
    }
    return { finished: true };
  } finally {
    clearInterval(renewal);
    await cache.releaseLock(MESSAGE_STORE_MIGRATION_LOCK_KEY, token).catch((error: unknown) => {
      logger.warn('Message store migration: the lock could not be released; it expires on its own', { error: errorText(error) });
    });
  }
}

/**
 * One boot's run (see the module comment). Never throws for a tenant; throws only when the tenants cannot be listed or
 * the cache cannot be reached.
 */
export async function migrateConversationStoreOnBoot(deps: BootMigrationDeps = {}): Promise<void> {
  const sleep = deps.sleep ?? defaultSleep;
  const timing = {
    lockTtlSeconds: deps.lockTtlSeconds ?? 60,
    renewEveryMs: deps.renewEveryMs ?? 15_000,
    waitStepMs: deps.waitStepMs ?? 5_000,
  };
  const pending = await tenantsToMigrate();
  if (pending.length === 0) return;

  if (!getConfig().agent.messageStoreBootMigration) {
    logger.warn(
      'Message store migration is off (AGENT_MESSAGE_STORE_BOOT_MIGRATION=false) and tenants have conversations to migrate:'
        + ' their earlier messages stay hidden until scripts/migrate-conversation-messages.ts --apply runs',
      { tenants: pending.map((tenant) => tenant.name) },
    );
    return;
  }

  const cache = await getCache();
  const waitingSince = Date.now();
  let lastNotice = 0;
  const handled = new Set<string>();
  let lostRounds = 0;
  for (;;) {
    const askedAt = Date.now();
    const token = await cache.acquireLock(MESSAGE_STORE_MIGRATION_LOCK_KEY, timing.lockTtlSeconds);
    if (token) {
      const outcome = await migrateHoldingLock(cache, token, askedAt, timing, handled);
      if (outcome.finished) return;
      // The lock was lost (taken, or not renewed in time): the tenants left are for this node to take again, once the
      // lock is free, or for the node that holds it. Bounded, so a lock that is lost every time cannot keep the boot.
      lostRounds += 1;
      if (lostRounds >= MAX_LOST_LOCK_ROUNDS) {
        logger.error('Message store migration: tenants left to the node that holds the lock, or to the next boot', {
          tenants: outcome.left,
          reason: outcome.reason,
        });
        return;
      }
      logger.warn('Message store migration: this node lost the lock; it takes it again or waits for the node that holds it', {
        tenants: outcome.left,
        reason: outcome.reason,
        round: lostRounds,
      });
      continue;
    }
    // Another node migrates and renews the lock while it does; a node that died stops renewing, and its lock expires.
    const waited = Date.now() - waitingSince;
    if (lastNotice === 0 || waited - lastNotice >= 60_000) {
      lastNotice = Math.max(waited, 1);
      logger.info('Message store migration: another node is migrating; waiting for it', { waitedSeconds: Math.round(waited / 1000) });
    }
    await sleep(timing.waitStepMs);
  }
}
