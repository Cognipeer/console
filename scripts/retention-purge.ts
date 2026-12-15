/**
 * A purge the platform operator runs by hand, for one tenant. It is the only manual purge that may include the audit
 * trail (a tenant's "Clean now" never does); audit still stays above its floor (RETENTION_AUDIT_MIN_DAYS), and
 * destruction records are never purged by hand. Data under a legal hold is left alone (release the hold first).
 *
 * Without `--confirm <tenant slug>` it only counts what it would delete. With it, it runs to the end and leaves a
 * `retention.purge` record (origin operator, who and why) and, for audit rows, a `retention.audit.deleted` record.
 *
 * Usage:
 *   npm run retention:purge -- --tenant acme --classes audit --older-than 730 --by "ops on-call" [--reason "..."]
 *   npm run retention:purge -- --tenant acme --classes audit,telemetry --policy --by "ops on-call" --confirm acme
 *   Options: [--project <projectId>]
 */
import { loadEnvConfig } from '@next/env';

loadEnvConfig(process.cwd(), process.env.NODE_ENV !== 'production');

interface CliArgs {
  tenant?: string;
  classes: string[];
  olderThan?: number;
  policy: boolean;
  project?: string;
  by?: string;
  reason?: string;
  confirm?: string;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { classes: [], policy: false };
  const value = (i: number, name: string): string => {
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) throw new Error(`${name} expects a value`);
    return next;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--tenant': args.tenant = value(i, arg); i += 1; break;
      case '--classes': args.classes = value(i, arg).split(',').map((c) => c.trim()).filter(Boolean); i += 1; break;
      case '--older-than': {
        const days = Number(value(i, arg));
        if (!Number.isInteger(days) || days < 0 || days > 3650) throw new Error('--older-than expects whole days (0-3650)');
        args.olderThan = days;
        i += 1;
        break;
      }
      case '--policy': args.policy = true; break;
      case '--project': args.project = value(i, arg); i += 1; break;
      case '--by': args.by = value(i, arg); i += 1; break;
      case '--reason': args.reason = value(i, arg); i += 1; break;
      case '--confirm': args.confirm = value(i, arg); i += 1; break;
      default: throw new Error(`Unknown option: ${arg}`);
    }
  }
  if (!args.tenant) throw new Error('--tenant <slug> is required');
  if (args.classes.length === 0) throw new Error('--classes <class,...> is required');
  if (!args.by?.trim()) throw new Error('--by "<who runs it>" is required');
  if (args.policy === (args.olderThan !== undefined)) throw new Error('give exactly one of --older-than <days> or --policy');
  return args;
}

/** The legal holds whose rows the purge left alone (release a hold first to purge what it keeps). */
function printHolds(holds: Array<{ id: string; name: string; scope: { kind: string; projectId?: string }; classes: string[] | 'all' }>): void {
  if (holds.length === 0) return;
  console.log(`\nLeft alone under ${holds.length} legal hold(s):`);
  for (const hold of holds) {
    const scope = hold.scope.kind === 'project' ? `project ${hold.scope.projectId}` : 'whole workspace';
    const classes = hold.classes === 'all' ? 'all classes' : hold.classes.join(',');
    console.log(`  ${hold.id}  ${hold.name}  (${scope}; ${classes})`);
  }
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const { getDatabase, disconnectDatabase } = await import('../src/lib/database');
  const { isRetentionClassId } = await import('../src/lib/retention/classes');
  const { previewOperatorPurge, runOperatorPurge } = await import('../src/lib/retention/scheduler');
  // The enterprise edition registers its collections (portal change log, …) here; the community stub adds none.
  await import('../src/enterprise/registry');

  const unknown = args.classes.filter((id) => !isRetentionClassId(id));
  if (unknown.length > 0) {
    console.error(`Unknown retention class(es): ${unknown.join(', ')}`);
    return 1;
  }
  const db = await getDatabase();
  try {
    const tenant = (await db.listTenants()).find((t) => t.dbName && (t.slug === args.tenant || t.dbName === args.tenant));
    if (!tenant) {
      console.error(`No tenant matched --tenant ${args.tenant}`);
      return 1;
    }
    const ref = { tenantDbName: tenant.dbName, tenantId: String(tenant._id), tenantSlug: tenant.slug };
    const input = {
      mode: args.policy ? { kind: 'policy' as const } : { kind: 'olderThan' as const, days: args.olderThan ?? 0 },
      classes: args.classes as Parameters<typeof previewOperatorPurge>[1]['classes'],
      ...(args.project ? { projectId: args.project } : {}),
    };

    if (args.confirm !== tenant.slug) {
      const { items, holds } = await previewOperatorPurge(ref, input);
      console.log(`Operator purge preview for ${tenant.slug} (nothing is deleted without --confirm ${tenant.slug})\n`);
      for (const item of items) {
        const note = item.error ? `  ERROR ${item.error}` : '';
        console.log(`  ${item.targetId.padEnd(28)} ${item.class.padEnd(10)} ${String(item.days).padStart(5)}d  ${item.action} ${String(item.affected).padStart(9)} rows${note}`);
      }
      printHolds(holds);
      return 0;
    }

    const result = await runOperatorPurge(ref, { ...input, by: args.by!.trim(), ...(args.reason ? { reason: args.reason } : {}) });
    console.log(`Operator purge of ${tenant.slug} finished: ${result.deleted} deleted, ${result.redacted} redacted, ${result.errors} error(s).`);
    printHolds(result.holds ?? []);
    return result.errors > 0 ? 2 : 0;
  } finally {
    await disconnectDatabase();
  }
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
