/**
 * Internal MCP provider: Agent Observability (reporting only).
 *
 * Read-only tools over agent tracing data for the project the MCP server
 * belongs to — list agents, list sessions, and inspect one session. No
 * mutation tools are exposed; this is strictly a reporting surface.
 */

import { createLogger } from '@/lib/core/logger';
import { runWithTenantScope } from '@/lib/database';
import { AgentTracingService } from '@/lib/services/agentTracing';
import { mapLimit } from '@/lib/services/files/concurrency';
import { restrictedKnowledgeTagsOf } from '@/lib/services/rag/access/exposure';
import { parseDateQueryRange } from '@/lib/utils/dateQueryParam';
import { McpToolInputError } from '../errors';
import type {
  InternalMcpInstanceOption,
  InternalMcpProvider,
  InternalMcpProviderContext,
} from './types';

/** This provider isn't scoped to a per-instance resource (unlike a Knowledge
 *  Base module) — one MCP server covers all agent activity in the project. */
const INSTANCE_KEY = 'project';

/** Longest piece of a caller-supplied id an error repeats back. */
const ECHOED_ID_MAX_CHARS = 100;

/** How many sessions of one list page have their access facts read at the same time (a page holds at most 100). */
const ACCESS_FACTS_CONCURRENCY = 8;

const logger = createLogger('mcp-agent-observability');

const TOOL_LIST_AGENTS = 'list_agents';
const TOOL_LIST_SESSIONS = 'list_sessions';
const TOOL_GET_SESSION_DETAIL = 'get_session_detail';

/** Reporting only — no writes, no calls outside the console. */
const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

type SessionAccessFacts = NonNullable<Awaited<ReturnType<typeof AgentTracingService.getSessionAccessFacts>>>;

/** What is known of the agent conversation a session's thread is: not marked, marked (and by whom), or not known. */
type ThreadMarks = { createdBy?: string | null } | 'unmarked' | 'unknown';

/**
 * Whether the session (or the agent session its thread is) carried passages of knowledge base documents not open to
 * everyone and the caller is not the person it was made for. A call through this server has no request to put the
 * admin exception to, so it is not applied here. Detail and list answer from this one rule.
 * `unknown` (the conversation's marks could not be read) counts as marked: the check never opens on a failed read.
 */
function isRestrictedFor(facts: SessionAccessFacts, thread: ThreadMarks, callerUserId: string | undefined): boolean {
  const askers = new Set<string>(facts.userId ? [facts.userId] : []);
  let restricted = restrictedKnowledgeTagsOf(facts.kbRestricted).length > 0;
  if (thread !== 'unmarked') {
    restricted = true;
    if (thread !== 'unknown' && thread.createdBy) askers.add(String(thread.createdBy));
  }
  return restricted && !(callerUserId && askers.has(String(callerUserId)));
}

async function isRestrictedForCaller(
  tenantDbName: string,
  projectId: string,
  sessionId: string,
  callerUserId: string | undefined,
): Promise<boolean> {
  const facts = await AgentTracingService.getSessionAccessFacts(tenantDbName, projectId, sessionId);
  if (!facts) return false;
  let thread: ThreadMarks = 'unmarked';
  if (facts.threadId) {
    const [conversation] = await runWithTenantScope(tenantDbName, (db) => db.findRestrictedAgentConversations([facts.threadId!]));
    if (conversation) thread = conversation;
  }
  return isRestrictedFor(facts, thread, callerUserId);
}

interface SessionListRow {
  sessionId: string;
  threadId?: string | null;
  metadata?: unknown;
  flow?: unknown;
}

/**
 * The list answers what `get_session_detail` answers: a row of a session that is restricted for the caller keeps its
 * numbers (status, timing, tokens, event counts) and loses what was written into it. The detail drops the summary, the
 * metadata and the error messages; a list row holds only the metadata (and the flow name taken from it), so those go.
 * One batched read of the page's conversations, and one access-facts read per row with a small number at a time.
 * A read that fails restricts the row: a failure never shows more than a success.
 */
async function withRestrictedRowsHidden<T extends SessionListRow>(
  tenantDbName: string,
  projectId: string,
  rows: readonly T[],
  callerUserId: string | undefined,
): Promise<Array<T | (Omit<T, 'metadata' | 'flow'> & { restricted: true })>> {
  const facts = await mapLimit(rows, ACCESS_FACTS_CONCURRENCY, async (row): Promise<SessionAccessFacts | 'failed'> => {
    try {
      // A session that vanished since the list was read has no facts; its thread (the row has it) is still checked.
      return (await AgentTracingService.getSessionAccessFacts(tenantDbName, projectId, row.sessionId))
        ?? { threadId: row.threadId ?? null, userId: null, kbRestricted: [] };
    } catch (error) {
      logger.warn('Agent Observability: could not read the access facts of a session', {
        projectId,
        error: error instanceof Error ? error.message : String(error),
      });
      return 'failed';
    }
  });

  const threadIds = [...new Set(facts.flatMap((fact) => (fact !== 'failed' && fact.threadId ? [fact.threadId] : [])))];
  let marked: Map<string, { createdBy?: string | null }> | 'unknown' = new Map();
  if (threadIds.length > 0) {
    try {
      const conversations = await runWithTenantScope(tenantDbName, (db) => db.findRestrictedAgentConversations(threadIds));
      marked = new Map(conversations.map((conversation) => [String(conversation._id), conversation] as const));
    } catch (error) {
      logger.warn('Agent Observability: could not read the marks of the conversations of a session page', {
        projectId,
        error: error instanceof Error ? error.message : String(error),
      });
      marked = 'unknown';
    }
  }

  return rows.map((row, index) => {
    const fact = facts[index];
    const restricted = fact === 'failed' || isRestrictedFor(
      fact,
      !fact.threadId ? 'unmarked' : marked === 'unknown' ? 'unknown' : marked.get(fact.threadId) ?? 'unmarked',
      callerUserId,
    );
    if (!restricted) return row;
    const { metadata: _metadata, flow: _flow, ...numbers } = row;
    void _metadata; void _flow;
    return { ...numbers, restricted: true as const };
  });
}

const optionalString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;

/** `from` / `to` as ISO text; a value that is not a date is the model's to correct, not a database error. */
function tracingRangeOf(args: Record<string, unknown>): { from?: string; to?: string } {
  const range = parseDateQueryRange({ from: optionalString(args.from), to: optionalString(args.to) });
  if ('error' in range) throw new McpToolInputError(range.error);
  return range;
}

const boundedInt = (value: unknown, fallback: number, max: number): number => {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.floor(n), max);
};

function requireProjectId(ctx: InternalMcpProviderContext): string {
  if (!ctx.projectId) {
    throw new Error('Agent Observability tools require a project-scoped MCP server');
  }
  return ctx.projectId;
}

export const agentObservabilityProvider: InternalMcpProvider = {
  id: 'agent-observability',
  label: 'Agent Observability',
  description: 'Read-only reporting over agent tracing: list agents, list sessions, and inspect a session.',
  configFields: [],

  async listInstances(_ctx: InternalMcpProviderContext): Promise<InternalMcpInstanceOption[]> {
    return [
      {
        key: INSTANCE_KEY,
        label: 'Agent Observability',
        description: 'Reporting tools over this project\'s agent tracing sessions.',
      },
    ];
  },

  async validateInstance(_ctx, instanceKey) {
    if (instanceKey !== INSTANCE_KEY) {
      throw new Error(`Unknown Agent Observability instance "${instanceKey}"`);
    }
  },

  async buildTools() {
    return {
      tools: [
        {
          name: TOOL_LIST_AGENTS,
          description:
            'List agents that have recorded tracing sessions in this project, with session '
            + 'counts and the most recent session status/time per agent.',
          inputSchema: {
            type: 'object',
            properties: {
              from: { type: 'string', format: 'date-time', description: 'ISO start timestamp (inclusive).' },
              to: { type: 'string', format: 'date-time', description: 'ISO end timestamp (inclusive).' },
              limit: { type: 'integer', minimum: 1, maximum: 200, default: 50, description: 'Max agents to return.' },
            },
            additionalProperties: false,
          },
          annotations: { ...READ_ONLY_ANNOTATIONS, title: 'List agents' },
        },
        {
          name: TOOL_LIST_SESSIONS,
          description:
            'List recent agent tracing sessions. Supports filtering by agent name, status, and a '
            + 'free-text search across sessionId, threadId and agent name.',
          inputSchema: {
            type: 'object',
            properties: {
              agent: { type: 'string', description: 'Filter by exact or partial agent name.' },
              status: { type: 'string', enum: ['success', 'error', 'running'], description: 'Filter by session status.' },
              query: { type: 'string', description: 'Free-text search on sessionId, threadId or agent name.' },
              from: { type: 'string', format: 'date-time', description: 'ISO start timestamp (inclusive).' },
              to: { type: 'string', format: 'date-time', description: 'ISO end timestamp (inclusive).' },
              limit: { type: 'integer', minimum: 1, maximum: 100, default: 20, description: 'Max sessions to return.' },
            },
            additionalProperties: false,
          },
          annotations: { ...READ_ONLY_ANNOTATIONS, title: 'List sessions' },
        },
        {
          name: TOOL_GET_SESSION_DETAIL,
          description:
            'Fetch one agent tracing session by sessionId — status, timing, token usage, '
            + 'models/tools used, and error summary (without per-event payloads).',
          inputSchema: {
            type: 'object',
            properties: {
              sessionId: { type: 'string', description: 'The sessionId to look up.' },
            },
            required: ['sessionId'],
            additionalProperties: false,
          },
          annotations: { ...READ_ONLY_ANNOTATIONS, title: 'Get session detail' },
        },
      ],
      suggestedName: 'Agent Observability',
      suggestedDescription: 'Read-only reporting over this project\'s agent tracing sessions.',
      instructions:
        `Read-only reports over this project's agent tracing sessions. "${TOOL_LIST_AGENTS}" shows which `
        + `agents ran; "${TOOL_LIST_SESSIONS}" finds sessions by agent, status, time range or text; `
        + `"${TOOL_GET_SESSION_DETAIL}" takes a sessionId from that list and returns one session's timing, `
        + 'token usage and errors. Time ranges are ISO 8601 timestamps.',
    };
  },

  async execute(ctx, _instanceKey, _config, toolName, args) {
    const projectId = requireProjectId(ctx);

    if (toolName === TOOL_LIST_AGENTS) {
      const range = tracingRangeOf(args);
      return AgentTracingService.listRecentAgents(ctx.tenantDbName, projectId, {
        from: range.from,
        to: range.to,
        limit: boundedInt(args.limit, 50, 200),
      });
    }

    if (toolName === TOOL_LIST_SESSIONS) {
      const range = tracingRangeOf(args);
      const page = await AgentTracingService.listSessions(ctx.tenantDbName, projectId, {
        agent: optionalString(args.agent),
        status: optionalString(args.status),
        query: optionalString(args.query),
        from: range.from,
        to: range.to,
        limit: String(boundedInt(args.limit, 20, 100)),
      });
      // The same rule as `get_session_detail`: what a restricted session holds is not listed to a caller it was not made for.
      return { ...page, sessions: await withRestrictedRowsHidden(ctx.tenantDbName, projectId, page.sessions, ctx.identity?.userId) };
    }

    if (toolName === TOOL_GET_SESSION_DETAIL) {
      const sessionId = optionalString(args.sessionId);
      if (!sessionId) {
        throw new McpToolInputError('"sessionId" is required');
      }
      const result = await AgentTracingService.getSessionDetail(ctx.tenantDbName, projectId, sessionId, {
        includeEventContent: false,
      });
      if (!result) {
        throw new McpToolInputError(`Session ${sessionId.slice(0, ECHOED_ID_MAX_CHARS)} not found`);
      }
      if (await isRestrictedForCaller(ctx.tenantDbName, projectId, sessionId, ctx.identity?.userId)) {
        // Passages of knowledge base documents not open to everyone went through it: its numbers, not its text.
        const { summary: _summary, metadata: _metadata, errors, ...stats } = result.session;
        void _summary; void _metadata;
        return { session: { ...stats, errorCount: errors?.length ?? 0 }, eventCount: result.events.length, restricted: true };
      }
      return { session: result.session, eventCount: result.events.length };
    }

    throw new Error(`Unknown tool "${toolName}" on Agent Observability provider`);
  },
};
