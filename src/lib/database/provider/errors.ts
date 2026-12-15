/**
 * Typed database-layer errors that call sites need to distinguish from a
 * generic thrown error, so they can map them to a specific HTTP status
 * instead of a 500.
 */

/**
 * Thrown when an `AgentRun` insert reuses an `Idempotency-Key` another run in
 * the same tenant+project already holds. The service resolves it to a replay
 * (same request) or a 409 (different request); it exists so two CONCURRENT
 * requests with one key cannot both execute.
 */
export class AgentRunIdempotencyKeyTakenError extends Error {
  readonly idempotencyKey: string;

  constructor(idempotencyKey: string) {
    super(`Idempotency-Key "${idempotencyKey}" is already bound to another agent run`);
    this.name = 'AgentRunIdempotencyKeyTakenError';
    this.idempotencyKey = idempotencyKey;
  }
}

/**
 * Thrown when an `AgentRun` insert violates the one-active-run guard on
 * `conversationId` (SQLite: a partial unique index; Mongo: agent_run_locks
 * documents) for active (`queued`/`running`) statuses (§6/§12.14 of
 * docs/guide/agent-background-execution.md). Both database providers must
 * catch their driver-specific unique-constraint violation and re-throw this
 * instead of letting the raw driver error propagate, so `createAgentRun`
 * callers can map it directly to `409 Conflict` without inspecting
 * driver-specific error shapes.
 */
export class AgentRunConflictError extends Error {
  readonly conversationId: string;

  constructor(conversationId: string) {
    super(
      `An active AgentRun already exists for conversationId "${conversationId}"`,
    );
    this.name = 'AgentRunConflictError';
    this.conversationId = conversationId;
  }
}

/**
 * Thrown by `appendAgentSessionEvents` when an event's `(conversationId, seq)` is
 * already taken. The session event writer re-reads the conversation's max seq and
 * retries once; a second conflict surfaces as a dropped batch (events are best
 * effort — they must never fail the turn they describe).
 *
 * `writtenIds` lists the events of THIS call that were stored before the conflict
 * (an ordered Mongo insert keeps what precedes the failing document; SQLite rolls
 * the whole batch back, so it is empty there). A retry skips those instead of
 * storing them a second time under new seq numbers.
 */
export class AgentSessionEventSeqConflictError extends Error {
  readonly conversationId: string;
  readonly writtenIds: string[];

  constructor(conversationId: string, writtenIds: string[] = []) {
    super(`Session event sequence conflict on conversation "${conversationId}"`);
    this.name = 'AgentSessionEventSeqConflictError';
    this.conversationId = conversationId;
    this.writtenIds = writtenIds;
  }
}

/**
 * Thrown when a write hits a unique key (a natural key such as a project's `key`, or a primary key) that another
 * record of the same scope already holds. It names the table and the key's columns, never their values or the
 * tenant, and carries HTTP 409 (`statusCode`), so an uncaught one answers Conflict instead of 500.
 *
 * The message keeps SQLite's wording ("UNIQUE constraint failed: table.column, …") and `code` keeps the driver's
 * code (Postgres '23505'), so the existing duplicate-key checks of services and mixins recognise it unchanged.
 */
export class DuplicateKeyError extends Error {
  readonly statusCode = 409;
  /** The driver's code for the violation (Postgres: '23505'). */
  readonly code: string | number;
  /** The table (collection) written, when the driver reports it. */
  readonly table: string | null;
  /** The columns of the violated key, in key order, without any internal scope column. */
  readonly fields: readonly string[];
  /** The name of the violated index or constraint, when the driver reports it. */
  readonly keyName: string | null;

  constructor(options: { table?: string | null; fields: readonly string[]; code: string | number; keyName?: string | null }) {
    const table = options.table ?? null;
    const names = options.fields.map((f) => (table ? `${table}.${f}` : f));
    super(`UNIQUE constraint failed: ${names.length > 0 ? names.join(', ') : 'a unique key'}`);
    this.name = 'DuplicateKeyError';
    this.code = options.code;
    this.table = table;
    this.fields = [...options.fields];
    this.keyName = options.keyName ?? null;
  }
}
