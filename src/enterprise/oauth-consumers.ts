/**
 * OAuth sign-in consumers seam — COMMUNITY (open-source) edition.
 *
 * The one OAuth callback (`GET /api/oauth/callback`, server/api/plugins/oauth-apps.ts) finishes every sign-in made
 * with a workspace OAuth app. A sign-in started for something that uses the app (its sealed state names it as the
 * consumer) is finished with that consumer's hook: who may finish it, what follows, where the browser lands. MCP
 * servers' hook is community code; the enterprise Connectors module registers the connectors' one here.
 *
 * Nothing is registered in the community edition: a sign-in for a connector cannot start there, and one that names
 * a consumer without a hook is refused at the callback.
 *
 * Leaf module on purpose: only types are imported, so the enterprise registry can import it at load time without a
 * cycle, and it is a separate community file (NOT replaced by the overlay), so the `registry.ts` seam shape and
 * SEAM_CONTRACT_VERSION do not change because of it. Never read a registered value at module scope.
 */
import type { FastifyRequest } from 'fastify';
import type { OAuthConnectConsumer, OAuthConnectDone, OAuthConnectState, OAuthStagedSignIn } from '@/lib/services/oauth/flow';

export interface OAuthCallbackConsumer {
  /** Before the sign-in is finished; throws an `OAuthAppError` to refuse it. */
  gate(request: FastifyRequest, state: OAuthConnectState): Promise<void>;
  /**
   * The new grant, after the code exchange and before it is stored; throws an `OAuthAppError` to refuse it (nothing is
   * stored then). What it returns reaches `finish` as `done.validated`.
   */
  check?(request: FastifyRequest, staged: OAuthStagedSignIn): Promise<unknown>;
  /** After it is stored: what follows (an audit entry, reading tools again); returns where the browser goes. */
  finish(request: FastifyRequest, done: OAuthConnectDone): Promise<string>;
  /** Where the browser goes when the sign-in failed with `code`. */
  failureLanding(state: OAuthConnectState, code: string): string;
}

type RegisteredKind = Exclude<OAuthConnectConsumer['kind'], 'mcp'>;

const consumers = new Map<RegisteredKind, OAuthCallbackConsumer>();

export function registerOAuthCallbackConsumer(kind: RegisteredKind, consumer: OAuthCallbackConsumer): void {
  consumers.set(kind, consumer);
}

export function getOAuthCallbackConsumer(kind: RegisteredKind): OAuthCallbackConsumer | null {
  return consumers.get(kind) ?? null;
}

/** Tests only: forget what was registered. */
export function __resetOAuthCallbackConsumersForTests(): void {
  consumers.clear();
}
