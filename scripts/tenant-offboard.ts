/**
 * Tenant offboarding by the platform operator (src/lib/tenancy/offboarding.ts): schedule a workspace's deletion,
 * cancel it before the purge starts, read its status and destruction certificate, or run what is due now.
 *
 * The purge itself runs on the server's hourly `tenant-offboarding` tick; `--run` does the same for one tenant at
 * once (quiet periods and legal holds still apply). A window shorter than 7 days needs `--confirm <tenant slug>`,
 * whether `--window-days` or the deployment default (TENANT_OFFBOARDING_WINDOW_DAYS) sets it.
 *
 * `--preview` shows what a deletion would remove and keep (stores and their disposition, rows per table, holds); it
 * reads only.
 *
 * Usage:
 *   npm run tenant:offboard -- --tenant acme --preview [--window-days 30]
 *   npm run tenant:offboard -- --tenant acme --schedule --by "ops on-call" [--reason "..."] [--window-days 30]
 *   npm run tenant:offboard -- --tenant acme --cancel --by "ops on-call"
 *   npm run tenant:offboard -- --tenant acme --status
 *   npm run tenant:offboard -- --tenant acme --run
 */
import { loadEnvConfig } from '@next/env';

loadEnvConfig(process.cwd(), process.env.NODE_ENV !== 'production');

type Command = 'preview' | 'schedule' | 'cancel' | 'status' | 'run';
const COMMANDS = 'give one of --preview, --schedule, --cancel, --status or --run';

interface CliArgs {
  tenant?: string;
  command?: Command;
  by?: string;
  reason?: string;
  windowDays?: number;
  confirm?: string;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {};
  const value = (i: number, name: string): string => {
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) throw new Error(`${name} expects a value`);
    return next;
  };
  const setCommand = (command: Command) => {
    if (args.command) throw new Error(COMMANDS);
    args.command = command;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--tenant': args.tenant = value(i, arg); i += 1; break;
      case '--preview': setCommand('preview'); break;
      case '--schedule': setCommand('schedule'); break;
      case '--cancel': setCommand('cancel'); break;
      case '--status': setCommand('status'); break;
      case '--run': setCommand('run'); break;
      case '--by': args.by = value(i, arg); i += 1; break;
      case '--reason': args.reason = value(i, arg); i += 1; break;
      case '--window-days': {
        const days = Number(value(i, arg));
        if (!Number.isInteger(days) || days < 0 || days > 365) throw new Error('--window-days expects whole days (0-365)');
        args.windowDays = days;
        i += 1;
        break;
      }
      case '--confirm': args.confirm = value(i, arg); i += 1; break;
      default: throw new Error(`Unknown option: ${arg}`);
    }
  }
  if (!args.tenant) throw new Error('--tenant <slug> is required');
  if (!args.command) throw new Error(COMMANDS);
  if ((args.command === 'schedule' || args.command === 'cancel') && !args.by?.trim()) {
    throw new Error('--by "<who runs it>" is required');
  }
  return args;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const { getDatabase, disconnectDatabase } = await import('../src/lib/database');
  const offboarding = await import('../src/lib/tenancy/offboarding');
  const { previewTenantOffboarding } = await import('../src/lib/tenancy/offboardingPreview');
  // The enterprise edition registers its tables (audit collections, credit records, …) here; the community stub adds none.
  await import('../src/enterprise/registry');

  const db = await getDatabase();
  try {
    const tenant = await db.findTenantBySlug(args.tenant!);
    if (!tenant?._id) {
      console.error(`No tenant has the slug ${args.tenant}`);
      return 1;
    }
    const tenantId = String(tenant._id);
    switch (args.command) {
      case 'preview': {
        // The confirmation token is for the CRM's request; the operator's --schedule does not take one.
        const { confirmation: _token, ...preview } = await previewTenantOffboarding(
          tenant, args.windowDays !== undefined ? { windowDays: args.windowDays } : {},
        );
        void _token;
        console.log(JSON.stringify(preview, null, 2));
        return 0;
      }
      case 'schedule': {
        // The window in effect (the argument or the deployment default) is the one checked and the one scheduled.
        const windowDays = offboarding.operatorWindow(tenant, { windowDays: args.windowDays, confirm: args.confirm });
        const updated = await offboarding.requestTenantOffboarding(tenantId, {
          requestedBy: args.by!,
          origin: 'operator',
          ...(args.reason ? { reason: args.reason } : {}),
          windowDays,
        });
        console.log(JSON.stringify(offboarding.describeOffboarding(updated), null, 2));
        return 0;
      }
      case 'cancel': {
        const updated = await offboarding.cancelTenantOffboarding(tenantId, { cancelledBy: args.by! });
        console.log(JSON.stringify(offboarding.describeOffboarding(updated), null, 2));
        return 0;
      }
      case 'status':
        console.log(JSON.stringify(offboarding.describeOffboarding(tenant), null, 2));
        return 0;
      case 'run': {
        const outcome = await offboarding.runTenantOffboarding(tenantId);
        const after = await db.findTenantById(tenantId);
        console.log(JSON.stringify({ outcome, offboarding: after ? offboarding.describeOffboarding(after) : null }, null, 2));
        return 0;
      }
      default:
        return 1;
    }
  } catch (error) {
    if (error instanceof offboarding.OffboardingError) {
      console.error(`${error.code}: ${error.message}`);
      return 1;
    }
    throw error;
  } finally {
    await disconnectDatabase().catch(() => undefined);
  }
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  },
);
