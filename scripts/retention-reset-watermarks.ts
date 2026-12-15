/**
 * Forgets the retention redaction watermarks of every tenant (or one via
 * --tenant), so the next scheduled sweep looks at every row older than each
 * redaction cut-off again.
 *
 * Run it after rows arrived with old timestamps: a restore from backup, a copy
 * from another database (the MongoDB → Postgres copier), a re-import. Without
 * it those rows keep their content until their delete phase, because each
 * sweep only looks at rows newer than the watermark (src/lib/retention/engine.ts).
 *
 * It changes nothing in the database: the watermarks are cache keys. It
 * starts a new watermark generation per tenant, so every watermark is
 * forgotten at once (whatever project scope wrote it), and a sweep running at
 * that moment writes into the old generation, which nothing reads. With
 * CACHE_PROVIDER=memory or none they live in each app process, and restarting
 * the app forgets them.
 *
 * Usage:
 *   npm run retention:reset-watermarks
 *   npm run retention:reset-watermarks -- --tenant acme
 */
import { loadEnvConfig } from '@next/env';

loadEnvConfig(process.cwd(), process.env.NODE_ENV !== 'production');

function parseArgs(argv: string[]): { tenant?: string } {
  const args: { tenant?: string } = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--tenant') {
      args.tenant = argv[i + 1];
      if (!args.tenant) throw new Error('--tenant expects a tenant slug or dbName');
      i += 1;
    } else {
      throw new Error(`Unknown option: ${argv[i]}`);
    }
  }
  return args;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const { getCache, destroyCache } = await import('../src/lib/core/cache');
  const cache = await getCache();
  if (cache.name !== 'redis') {
    console.log(`CACHE_PROVIDER is ${cache.name}: the watermarks live in each app process. Restart the app to forget them.`);
    await destroyCache();
    return 0;
  }

  const { getDatabase, disconnectDatabase } = await import('../src/lib/database');
  const { resetWatermarks } = await import('../src/lib/retention/scheduler');
  const db = await getDatabase();
  try {
    let tenants = (await db.listTenants()).filter((tenant) => tenant.dbName);
    if (args.tenant) {
      tenants = tenants.filter((tenant) => tenant.slug === args.tenant || tenant.dbName === args.tenant);
      if (tenants.length === 0) {
        console.error(`No tenant matched --tenant ${args.tenant}`);
        return 1;
      }
    }
    for (const tenant of tenants) {
      await resetWatermarks(tenant.dbName);
      console.log(`${tenant.slug}: watermarks reset`);
    }
    console.log(`Done: ${tenants.length} tenant(s). The next sweep looks at every expired row again.`);
    return 0;
  } finally {
    await disconnectDatabase();
    await destroyCache();
  }
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
