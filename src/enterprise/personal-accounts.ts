/**
 * Personal accounts seam — COMMUNITY (open-source) edition.
 *
 * A person's own accounts are listed, connected and disconnected in one place: "My connections" on the Console
 * (`/api/users/me/mcp-connections*`, plugins/mcp-oauth.ts) and the "Connect your account" card of an agent turn. MCP
 * servers that sign in with each person's own account are community code; another module whose tools act as the
 * person the call is for (the enterprise Connectors module) registers its accounts here. Each of its accounts has an
 * id of its own (one the provider `owns`, never an MCP server's id), in the same id alphabet as a server id
 * (`[A-Za-z0-9_-]{1,64}`), so every client that lists, links and disconnects a server's account does the same with it.
 *
 * Nothing is registered in the community edition: the lists hold MCP servers only.
 *
 * Leaf module on purpose: only types are imported, so the enterprise registry can import it at load time without a
 * cycle, and it is a separate community file (NOT replaced by the overlay), so the `registry.ts` seam shape and
 * SEAM_CONTRACT_VERSION do not change because of it. Never read a registered value at module scope.
 */
import type { OAuthPortalReturn } from '@/lib/services/oauth/flow';

/** The person's own account on one entry (never a token). Same fields as an MCP server's connection view. */
export interface PersonalAccountConnection {
  connected: boolean;
  status?: 'active' | 'needs_reauth';
  account?: { label?: string; subject?: string; instanceUrl?: string };
  expiresAt?: string;
  hasRefreshToken?: boolean;
  connectedAt?: string;
  lastError?: { message: string; code?: string; at: string };
}

/** One thing a person connects their own account to. */
export interface PersonalAccountEntry {
  /** The provider's id of it (see the module note). */
  id: string;
  key: string;
  name: string;
  connection: PersonalAccountConnection;
}

/** The person, in their workspace. */
export interface PersonalAccountContext {
  tenantId: string;
  tenantDbName: string;
  userId: string;
  /** The Console project the person is in (Console calls); a portal's call names none (its agents decide what it lists). */
  projectId?: string;
}

export interface PersonalAccountStart {
  /** `account`: the Console's "My connections"; `portal`: a portal's connect link. */
  origin: 'account' | 'portal';
  /** SHA-256 (hex) of the browser binding cookie the caller sets. */
  binding: string;
  /** `portal` only: the portal page the sign-in goes back to (already checked against the workspace's portal addresses). */
  returnTo?: OAuthPortalReturn;
}

export interface PersonalAccountProvider {
  /** Whether `id` is one of this provider's ids (it answers for it; nothing else does). */
  owns(id: string): boolean;
  /**
   * "My connections" on the Console: what the person may connect their own account to in `projectId`, and every one
   * they hold an account on wherever it is (so they can always disconnect it).
   */
  listMine(ctx: PersonalAccountContext & { projectId: string }): Promise<PersonalAccountEntry[]>;
  /** Whether the person holds a usable account of their own on this entry now (a "Connect your account" card's answer). */
  isConnected(ctx: PersonalAccountContext, id: string): Promise<boolean>;
  /** The entries behind these tools (the tools an agent binds) that take each person's own account. */
  listForTools(ctx: PersonalAccountContext, toolIds: readonly string[]): Promise<PersonalAccountEntry[]>;
  /** One entry, for the person; null when it is not there (or not one that takes a personal account). */
  entry(ctx: PersonalAccountContext, id: string): Promise<PersonalAccountEntry | null>;
  /**
   * Starts the person's own sign-in; null when there is no such entry for them. Throws an `OAuthAppError`
   * (`@/lib/services/oauth/errors`: its status and code are what the caller answers) when it cannot start now.
   */
  start(ctx: PersonalAccountContext, id: string, options: PersonalAccountStart): Promise<{ authorizationUrl: string } | null>;
  /** Disconnects the person's own account (revoked where the service offers it); null when there is no such entry. */
  disconnect(ctx: PersonalAccountContext, id: string): Promise<{ disconnected: boolean; revoked: boolean } | null>;
  /** The person was deleted: every account of theirs goes (revoked where the service offers it). Never throws; how many went. */
  removeAllOf(ctx: PersonalAccountContext): Promise<number>;
}

/**
 * A call that acts as the person it is made for found no usable account of theirs: they connect it (and the call can
 * run again). An agent turn in front of the person turns it into the "Connect your account" card; anywhere else its
 * message, which says what to do, reaches the caller and the model.
 */
export class PersonalAccountRequiredError extends Error {
  readonly detail: { id: string; key: string; name: string; reason: 'not_connected' | 'needs_reauth' };

  constructor(message: string, detail: PersonalAccountRequiredError['detail']) {
    super(message);
    this.name = 'PersonalAccountRequiredError';
    this.detail = detail;
  }
}

export function isPersonalAccountRequiredError(error: unknown): error is PersonalAccountRequiredError {
  return error instanceof PersonalAccountRequiredError;
}

let provider: PersonalAccountProvider | null = null;

export function registerPersonalAccountProvider(fn: PersonalAccountProvider): void {
  provider = fn;
}

export function getPersonalAccountProvider(): PersonalAccountProvider | null {
  return provider;
}

/** Tests only: forget the registered provider (the enterprise registry registers one when it loads). */
export function __resetPersonalAccountProviderForTests(): void {
  provider = null;
}
