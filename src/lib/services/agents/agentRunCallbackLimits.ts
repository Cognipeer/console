/**
 * How many times a background run's callback is tried before it is given up on. A run whose callback `failed` with
 * fewer attempts is still owed one: the reconciler hands it out again (`listAgentRunsWithUndeliveredCallbacks`), from
 * the run's stored result and callback secret. Kept apart from agentRunService.ts so retention can read it.
 */
export const AGENT_RUN_CALLBACK_MAX_ATTEMPTS = 5;
