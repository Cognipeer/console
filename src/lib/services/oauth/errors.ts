/** A refused request about OAuth apps or connections: `code` and `field` go back to the UI, the message is safe to show. */
export class OAuthAppError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status = 400,
    readonly field?: string,
    /** Extra, non-secret details for the UI (`{ connections: 3 }`). */
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'OAuthAppError';
  }
}

export function isOAuthAppError(error: unknown): error is OAuthAppError {
  return error instanceof OAuthAppError;
}

/**
 * Why a token of an app cannot be used for a call: the app does not allow it (`host_not_allowed`, `scope_not_allowed`,
 * `consumer_not_allowed`, `project_not_allowed`, `app_disabled`), or the owner must connect (again): `not_connected`,
 * `needs_reauth`, `scope_missing`.
 */
export type OAuthUseRefusal =
  | 'app_missing'
  | 'app_disabled'
  | 'consumer_not_allowed'
  | 'project_not_allowed'
  | 'host_not_allowed'
  | 'scope_not_allowed'
  | 'not_connected'
  | 'needs_reauth'
  | 'scope_missing';

export class OAuthUseError extends Error {
  constructor(message: string, readonly reason: OAuthUseRefusal) {
    super(message);
    this.name = 'OAuthUseError';
  }

  /** The owner can fix it by connecting (again); the other reasons are the app's settings. */
  get needsConnect(): boolean {
    return this.reason === 'not_connected' || this.reason === 'needs_reauth' || this.reason === 'scope_missing';
  }
}

export function isOAuthUseError(error: unknown): error is OAuthUseError {
  return error instanceof OAuthUseError;
}
