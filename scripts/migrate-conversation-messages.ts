/**
 * The message store migration: run it once, after deploying the release that keeps a conversation's messages in the
 * message store (`agent_conversation_messages`) instead of on the conversation.
 *
 * Per tenant (src/lib/services/agents/conversationStoreMigration.ts):
 *   1. moves every transcript still kept on its conversation into the message store (each message keeps its id), and
 *      raises the session's spend to what its answers cost when the stored total is below it;
 *   2. merges the rooms a scope rotated through (Enterprise) into the latest one, which stays open;
 *   3. removes the room rotation fields (`rotatedFrom`, `closedAt`, `metadata.roomCarry`, `config.session.rotate`).
 *
 * Until it has run, a conversation from before the release shows no earlier messages: run it in the same window as the
 * deploy. Live traffic may go on meanwhile: messages written since the release keep their places after the moved ones,
 * and a turn's spend counts once whichever side of the move it settles on. An earlier room being merged refuses writes
 * (and is not found) from the moment its messages are taken; a room a turn is running in, or with messages waiting for
 * a turn, is left for the next run. It is safe to run again (after a stop, or to check that nothing is left). Merging
 * rooms on MongoDB needs transactions (a replica set or mongos). A tenant whose run left something (`held`) is reported
 * with a notice where nothing is lost: on a MongoDB without transactions its rotated rooms stay separate conversations
 * (messages migrated), and a scope that was busy is left for a later run. A tenant with transcripts left inline
 * (`transcript_conflicts`) is a failure: their earlier messages stay hidden until they move. The exit code is 1 for a
 * failure (an error for a tenant, transcripts left inline, or no tenant matched `--tenant`).
 *
 * A server starting the release runs the same migration on its own before it serves
 * (src/lib/services/agents/conversationStoreBootMigration.ts; off with AGENT_MESSAGE_STORE_BOOT_MIGRATION=false). This
 * script is for a run by hand, and its dry run checks that nothing is left: every tenant shows 0 and no rotation fields.
 *
 * Usage:
 *   npx tsx scripts/migrate-conversation-messages.ts                  # dry run: what would change, nothing written
 *   npx tsx scripts/migrate-conversation-messages.ts --apply
 *   npx tsx scripts/migrate-conversation-messages.ts --apply --tenant acme
 */
import { loadEnvConfig } from '@next/env';

loadEnvConfig(process.cwd(), process.env.NODE_ENV !== 'production');

function parseArgs(argv: string[]): { apply: boolean; tenant?: string } {
  const args: { apply: boolean; tenant?: string } = { apply: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--apply') {
      args.apply = true;
    } else if (argv[i] === '--tenant') {
      args.tenant = argv[i + 1];
      if (!args.tenant) throw new Error('--tenant expects a tenant slug or dbName');
      i += 1;
    } else {
      throw new Error(`Unknown option: ${argv[i]}`);
    }
  }
  return args;
}

/** What a tenant's `held` means, in plain words, when nothing is lost by it (a notice, not a failure). */
function heldNotice(report: { held?: string; heldReason?: string; rooms: { skipped: number } }): string {
  switch (report.heldReason) {
    case 'transactions_required':
      return 'rooms kept as separate conversations: merging them needs a MongoDB replica set or mongos; messages are migrated, nothing is lost';
    case 'scopes_busy':
      return `${report.rooms.skipped} scope(s) left (a turn was running or input was queued): run again later`;
    default:
      return `${report.held ?? 'something is left'}: run again later`;
  }
}

/**
 * A hold that is a failure: transcripts left inline, whose places hold other messages (or are being written to). Their
 * earlier messages stay hidden until they move, and a conflict may not clear by itself.
 */
function isHeldFailure(report: { heldReason?: string }): boolean {
  return report.heldReason === 'transcript_conflicts';
}

/** Waits for the index builds the MongoDB provider started and does not wait for itself (other providers have none). */
async function settleMongoIndexBuilds(): Promise<void> {
  try {
    const { getConfig } = await import('../src/lib/core/config');
    if (getConfig().database.provider !== 'mongodb') return;
    const { settleIndexBuilds } = await import('../src/lib/database/mongodb/indexManifest');
    if (!(await settleIndexBuilds())) console.warn('An index build is still running; disconnecting anyway (the server builds it again on its next start).');
  } catch {
    // Best effort: a warning at exit is all that is lost.
  }
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const { getDatabase, disconnectDatabase } = await import('../src/lib/database');
  // The Enterprise overlay registers the room merge (the community edition has no rotated rooms).
  await import('../src/enterprise/registry');
  const { migrateConversationStore } = await import('../src/lib/services/agents/conversationStoreMigration');
  const db = await getDatabase();
  const { getConfig } = await import('../src/lib/core/config');
  const isMongoDb = getConfig().database.provider === 'mongodb';
  try {
    let tenants = (await db.listTenants()).filter((tenant) => tenant.dbName);
    if (args.tenant) {
      tenants = tenants.filter((tenant) => tenant.slug === args.tenant || tenant.dbName === args.tenant);
      if (tenants.length === 0) {
        console.error(`No tenant matched --tenant ${args.tenant}`);
        return 1;
      }
    }
    console.log(args.apply ? 'Applying the message store migration.' : 'Dry run: nothing is written (add --apply to migrate).');
    // A tenant counts as migrated (would migrate, in a dry run), with a notice when the run left something that costs
    // nothing (`held`: rooms not merged, a busy scope), or as failed (an error, or transcripts left inline). Only a
    // failure is an exit code: what a notice names is not lost, and a later run (or the next boot) finishes it.
    let migrated = 0;
    let withNotice = 0;
    let failed = 0;
    for (const tenant of tenants) {
      try {
        await db.switchToTenant(tenant.dbName);
        const report = await migrateConversationStore(db, {
          apply: args.apply,
          onProgress: (line) => console.log(`  ${tenant.slug}: ${line}`),
        });
        const { transcripts, rooms, rotation, held } = report;
        console.log(`${tenant.slug}:`);
        console.log(`  transcripts: ${transcripts.conversations} conversation(s), ${transcripts.messages} message(s) moved`
          + (args.apply ? `, ${transcripts.alreadyMoved} already in the store, ${transcripts.spendRaised} spend total(s) raised` : '')
          + (transcripts.conflicts ? `, ${transcripts.conflicts} LEFT INLINE (their places hold other messages)` : ''));
        console.log(`  rooms: ${rooms.scopes} scope(s) with several rooms, ${rooms.rooms} room(s) ${args.apply ? 'merged into the latest' : 'would be merged into the latest'}`
          + `, ${rooms.messages} message(s)${args.apply ? '' : ' already in the store'}, ${rooms.references} reference(s) moved`
          + (rooms.skipped ? `, ${rooms.skipped} scope(s) not merged` : ''));
        if (!args.apply && rooms.scopes > 0 && rooms.skipped === 0 && isMongoDb) {
          // A dry run cannot see the hold: the database only says it has no transactions when a merge is tried.
          console.log('  note: merging rooms needs a MongoDB replica set or mongos; on a standalone server they stay separate conversations');
        }
        if (held && isHeldFailure(report)) {
          failed += 1;
          console.error(`  FAILED: ${held}. ${transcripts.conflicts} transcript(s) stay inline, so their earlier messages stay hidden;`
            + ' run again, and if it stays, find what is writing to those conversations');
        } else if (held) {
          console.log(`  notice: ${heldNotice(report)}`);
          withNotice += 1;
        } else {
          if (args.apply) {
            console.log(`  rotation fields removed: ${rotation.conversations} conversation(s), ${rotation.agents} agent(s), ${rotation.versions} version(s)`);
          } else {
            console.log(`  rotation fields: ${(await db.hasAgentRoomRotationFields()) ? 'present (removed by --apply)' : 'none'}`);
          }
          migrated += 1;
        }
      } catch (error) {
        failed += 1;
        console.error(`${tenant.slug}: failed:`, error instanceof Error ? error.message : error);
      }
    }
    console.log(`Done: ${tenants.length} tenant(s): ${migrated} ${args.apply ? 'migrated' : 'would migrate'}, ${withNotice} with notice, ${failed} failed`
      + `${failed ? ' (run again for the failed ones with --tenant)' : ''}.`);
    return failed > 0 ? 1 : 0;
  } finally {
    // The provider starts index builds at connect and at the first use of a tenant, without waiting for them: a run that
    // has little to do would close the connection under them (a 'createIndex skipped' warning, MongoClientClosedError).
    await settleMongoIndexBuilds();
    await disconnectDatabase();
  }
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
