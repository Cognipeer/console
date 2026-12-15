import { createLogger } from '@/lib/core/logger';
import { getDatabase } from '@/lib/database';
import type { DatabaseProvider, IMcpServer, IMcpStdioConfig } from '@/lib/database';
import { openStdioEnv } from './secretVault';
import { mcpSandboxRunner } from '@/enterprise/registry';

const logger = createLogger('mcp-sandbox-host');

export async function resolveSandboxRunner(server: IMcpServer) {
  const runner = mcpSandboxRunner.current;
  if (!runner) {
    throw new Error('Sandbox execution requires the enterprise sandbox module');
  }
  const db = await getDatabase();
  const tenant = await db.findTenantById(server.tenantId);
  if (!tenant?.dbName) {
    throw new Error('Could not resolve tenant database for sandbox execution');
  }
  const config = server.stdioConfig!;
  return {
    runner,
    ref: {
      tenantDbName: tenant.dbName,
      tenantId: server.tenantId,
      projectId: server.projectId,
      serverId: String(server._id ?? ''),
      serverKey: server.key,
    },
    runnerConfig: {
      runtime: config.runtime,
      packageName: config.packageName,
      args: config.args,
      env: openStdioEnv(config),
      templateKey: config.sandbox?.templateKey,
      resources: config.sandbox?.resources,
      instanceId: config.sandbox?.instanceId,
    },
  };
}

/** Tries of recording an instance id when the server is saved meanwhile. */
const INSTANCE_RECORD_TRIES = 5;

const withInstanceId = (config: IMcpStdioConfig, instanceId: string): IMcpStdioConfig => ({
  ...config,
  sandbox: { ...config.sandbox, instanceId },
});

/**
 * Records `instanceId` on the server as it is stored now (not on the copy read before the sandbox started, which
 * would undo a save made meanwhile), fenced: when the server is saved between the read and the write, it is read
 * again and tried again. The instance id is runtime state: it is kept whatever else changed.
 */
async function recordInstanceId(db: DatabaseProvider, serverId: string, instanceId: string): Promise<void> {
  for (let attempt = 0; attempt < INSTANCE_RECORD_TRIES; attempt += 1) {
    const current = await db.findMcpServerById(serverId);
    if (!current?.stdioConfig) return;
    if (current.stdioConfig.sandbox?.instanceId === instanceId) return;
    const stored = await db.updateMcpServer(
      serverId,
      { stdioConfig: withInstanceId(current.stdioConfig, instanceId) },
      { updatedAt: current.updatedAt },
    );
    if (stored) return;
  }
  logger.warn('The sandbox instance id was not recorded: the server kept changing', { serverId });
}

/**
 * Ensure the backing sandbox instance exists and persist a newly provisioned
 * instance id onto the server record so restarts reuse the same sandbox.
 */
export async function ensureSandboxInstance(
  server: IMcpServer,
  runner: NonNullable<typeof mcpSandboxRunner.current>,
  ref: { tenantDbName: string; tenantId: string; projectId?: string; serverId: string; serverKey: string },
  runnerConfig: { instanceId?: string } & Record<string, unknown>,
): Promise<void> {
  const { instanceId } = await runner.ensureRunning(ref, runnerConfig as never);
  if (instanceId && instanceId !== server.stdioConfig?.sandbox?.instanceId && server._id) {
    runnerConfig.instanceId = instanceId;
    server.stdioConfig = withInstanceId(server.stdioConfig!, instanceId);
    const db = await getDatabase();
    await db.runWithTenant?.(ref.tenantDbName, () => recordInstanceId(db, String(server._id), instanceId));
  }
}
