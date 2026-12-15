/**
 * Operator legal holds: place, list and release holds on a tenant's data.
 *
 * A hold placed here has origin `operator`: the tenant sees it on the
 * retention page but cannot release it (the API refuses). Use it for a hold
 * the platform operator must keep (a regulator's or a court's request about a
 * tenant, an incident under investigation). Tenant admins place their own
 * holds on the retention page.
 *
 * Every place and release writes an audit row (service `retention`) in the
 * tenant's database, naming the operator given with --by.
 *
 * Usage:
 *   npm run retention:hold -- list --tenant acme
 *   npm run retention:hold -- place --tenant acme --name "Case 42" --by "ops on-call" \
 *       [--project <projectId>] [--classes content,trace] [--reason "..."] [--ref CASE-42]
 *   npm run retention:hold -- release --tenant acme --id <holdId> --by "ops on-call"
 */
import { loadEnvConfig } from '@next/env';

loadEnvConfig(process.cwd(), process.env.NODE_ENV !== 'production');

type Command = 'list' | 'place' | 'release';

interface CliArgs {
  command: Command;
  tenant: string;
  name?: string;
  by?: string;
  project?: string;
  classes?: string[];
  reason?: string;
  ref?: string;
  id?: string;
  json: boolean;
}

const VALUE_OPTIONS = ['--tenant', '--name', '--by', '--project', '--classes', '--reason', '--ref', '--id'] as const;

function parseArgs(argv: string[]): CliArgs {
  const [command, ...rest] = argv;
  if (command !== 'list' && command !== 'place' && command !== 'release') {
    throw new Error('First argument must be list, place or release');
  }
  const values: Record<string, string> = {};
  let json = false;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--json') {
      json = true;
    } else if ((VALUE_OPTIONS as readonly string[]).includes(arg)) {
      const value = rest[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} expects a value`);
      values[arg.slice(2)] = value;
      i += 1;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  if (!values.tenant) throw new Error('--tenant <slug or dbName> is required');
  if (command !== 'list' && !values.by) throw new Error('--by <operator> is required: the audit row names who acted');
  if (command === 'place' && !values.name) throw new Error('--name is required');
  if (command === 'release' && !values.id) throw new Error('--id is required');
  return {
    command,
    tenant: values.tenant,
    name: values.name,
    by: values.by,
    project: values.project,
    classes: values.classes ? values.classes.split(',').map((c) => c.trim()).filter(Boolean) : undefined,
    reason: values.reason,
    ref: values.ref,
    id: values.id,
    json,
  };
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const { getDatabase, disconnectDatabase, runWithTenantScope } = await import('../src/lib/database');
  const { RetentionHoldError, listHolds, parseHoldInput, placeHold, releaseHold } = await import('../src/lib/retention/holds');

  const db = await getDatabase();
  try {
    const tenant = (await db.listTenants()).find((t) => t.dbName && (t.slug === args.tenant || t.dbName === args.tenant));
    if (!tenant) {
      console.error(`No tenant matched --tenant ${args.tenant}`);
      return 1;
    }
    const tenantId = String(tenant._id ?? '');

    return await runWithTenantScope(tenant.dbName, async (tenantDb) => {
      try {
        if (args.command === 'list') {
          const holds = await listHolds(tenantDb);
          if (args.json) {
            console.log(JSON.stringify(holds, null, 2));
            return 0;
          }
          if (holds.length === 0) console.log(`No holds for ${tenant.slug}`);
          for (const hold of holds) {
            const scope = hold.scope.kind === 'project' ? `project ${hold.scope.projectId}` : 'whole workspace';
            const classes = hold.classes === 'all' ? 'all classes' : hold.classes.join(',');
            const state = hold.releasedAt ? `released ${hold.releasedAt}` : 'ACTIVE';
            console.log(`${hold.id}  ${state.padEnd(32)} ${hold.origin.padEnd(8)} ${scope}; ${classes}  "${hold.name}"${hold.ref ? ` [${hold.ref}]` : ''}`);
          }
          return 0;
        }

        if (args.command === 'place') {
          const input = parseHoldInput({
            name: args.name,
            scope: args.project ? { kind: 'project', projectId: args.project } : { kind: 'tenant' },
            classes: args.classes ?? 'all',
            reason: args.reason,
            ref: args.ref,
          });
          const hold = await placeHold(tenantDb, tenantId, input, args.by ?? null, 'operator');
          console.log(args.json ? JSON.stringify(hold, null, 2) : `Placed hold ${hold.id} on ${tenant.slug}`);
          return 0;
        }

        const hold = await releaseHold(tenantDb, tenantId, args.id ?? '', args.by ?? null, 'operator');
        console.log(args.json ? JSON.stringify(hold, null, 2) : `Released hold ${hold.id} on ${tenant.slug}`);
        return 0;
      } catch (error) {
        if (error instanceof RetentionHoldError) {
          console.error(error.message);
          return 1;
        }
        throw error;
      }
    });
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
