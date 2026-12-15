/**
 * MCP queue consumer — invokes the local handler on whichever node owns
 * the assignment.
 *
 * A job is sealed by the producing node (`mcpJobSeal.ts`): this node opens it, and refuses a job that is not sealed,
 * does not open, or is too old, before anything is loaded or run. The answer goes back sealed.
 */

import { getConfig } from '@/lib/core/config';
import { createLogger } from '@/lib/core/logger';
import { getQueue, type JobContext, type QueuePayload } from '@/lib/core/queue';
import { queueNameFor } from '@/lib/core/cluster';
import { getDatabase, runWithTenantScope } from '@/lib/database';
import { executeMcpToolLocal } from './mcpService';
import { McpInvokeSealError, openMcpInvokeJob, sealMcpInvokeResult } from './mcpJobSeal';

const log = createLogger('mcp.consumer');
let started = false;

/**
 * Concurrent MCP tool invocations per node. Stdio servers stay bounded by
 * MCP_STDIO_MAX_CONCURRENT underneath this.
 */
const concurrency = () => getConfig().queues.mcpInvokeConcurrency;

/**
 * Run one job: open the seal, bind the server's tenant database for the whole execution, load the server record from
 * it, and execute against THAT record. Nothing in the message but what the seal carries is trusted, and nothing in it
 * is acted on before the seal has opened.
 */
async function invokeMcpJob(data: unknown, jobId: string): Promise<unknown> {
  const opened = openMcpInvokeJob(data);
  if (!opened.ok) {
    // The reason only: nothing of the job (it may hold a person's headers) reaches the log or the answer.
    log.warn('mcp.invoke_job_rejected', { reason: opened.reason, jobId: jobId.slice(0, 64) });
    throw new McpInvokeSealError(opened.reason);
  }
  const { job, ref } = opened;

  const db = await getDatabase();
  const tenant = await db.findTenantById(job.tenantId);
  if (!tenant?.dbName) {
    throw new Error('MCP invoke job refers to an unknown tenant');
  }

  const outcome = await runWithTenantScope(tenant.dbName, async (scoped) => {
    const server = await scoped.findMcpServerById(job.serverId);
    if (!server || server.tenantId !== job.tenantId) {
      throw new Error('MCP server not found');
    }
    // The producer checked the server was active when it enqueued the call;
    // the job may have waited since.
    if (server.status !== 'active') {
      throw new Error('MCP server is disabled');
    }
    // The person a call is for travels sealed; this node checks the account and mints the token.
    return executeMcpToolLocal(
      server,
      job.toolName,
      job.args,
      job.runtimeHeaders,
      job.identity,
      job.clientIp ? { clientIp: job.clientIp } : undefined,
    );
  });
  return sealMcpInvokeResult(outcome, ref);
}

export async function startMcpQueueConsumer(): Promise<void> {
  if (started) return;
  const queue = await getQueue();
  queue.consume(queueNameFor('mcp'), async (ctx: JobContext<QueuePayload>) => {
    if (ctx.name === 'invoke') {
      return invokeMcpJob(ctx.data, String(ctx.id ?? ''));
    }
    throw new Error(`Unknown mcp job: ${ctx.name}`);
  }, { concurrency: concurrency() });
  started = true;
  log.info('MCP queue consumer registered', { concurrency: concurrency() });
}
