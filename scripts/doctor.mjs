#!/usr/bin/env node
/**
 * The doctor CLI launcher: the Diagnostics report from a shell, for when the console does not open.
 *
 *   npm run -s doctor                       # readable summary
 *   npm run -s doctor -- --json             # full report (the support bundle's content) on stdout
 *   npm run -s doctor -- --bundle /tmp      # writes the support bundle file
 *   docker exec <console> node scripts/doctor.mjs --bundle /tmp
 *
 * Run it from the app directory (the image's working directory): it reads the environment the server reads
 * (`.env*` files outside production, the container's variables in production) and the server port ($PORT, 3000 by
 * default) to read the running server's health report on this host. The report itself is built by
 * src/lib/diagnostics/report.ts, the code behind the Diagnostics page; see src/lib/diagnostics/doctor.ts.
 *
 * stdout carries only the report: the application's log lines go to stderr.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import nextEnv from '@next/env';

// The report is TypeScript: run under the tsx loader, as the server does (`node --import tsx`). Started without it
// (`node scripts/doctor.mjs`), start again with it.
const tsxLoaded = process.execArgv.some((arg, index, all) =>
  arg === '--import=tsx' || (arg === 'tsx' && all[index - 1] === '--import'));
if (!tsxLoaded) {
  const child = spawnSync(
    process.execPath,
    ['--import', 'tsx', fileURLToPath(import.meta.url), ...process.argv.slice(2)],
    { stdio: 'inherit' },
  );
  process.exit(child.status ?? 1);
}

nextEnv.loadEnvConfig(process.cwd(), process.env.NODE_ENV !== 'production', { info: () => {}, error: console.error });
// Quieter by default: the database's connect lines are not what the person asked for.
if (!process.env.LOG_LEVEL) process.env.LOG_LEVEL = 'warn';

const stdout = process.stdout.write.bind(process.stdout);
// Everything else written to stdout (the logger's console transport) goes to stderr, so `--json > file` is clean.
process.stdout.write = process.stderr.write.bind(process.stderr);

const { parseDoctorArgs, runDoctor, defaultDoctorDeps, DOCTOR_USAGE } = await import('../src/lib/diagnostics/doctor.ts');

const port = Number.parseInt(String(process.env.PORT ?? '').trim() || '3000', 10);
let options;
try {
  options = parseDoctorArgs(process.argv.slice(2), { port: Number.isFinite(port) && port > 0 ? port : 3000 });
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${DOCTOR_USAGE}\n`);
  process.exit(2);
}

const io = {
  out: (text) => { stdout(text); },
  err: (text) => { process.stderr.write(text); },
  writeFile: (filePath, data) => fs.writeFile(filePath, data, { encoding: 'utf8', mode: 0o600 }),
  isDirectory: async (filePath) => (await fs.stat(filePath).catch(() => null))?.isDirectory() ?? false,
  getJson: async (url, timeoutMs) => {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' } });
    const body = await response.json().catch(() => null);
    return { status: response.status, body };
  },
};

const code = options.help
  ? await runDoctor(options, io, { buildReport: null, resolveTenant: null, close: async () => {} })
  : await runDoctor(options, io, await defaultDoctorDeps());
process.exit(code);
