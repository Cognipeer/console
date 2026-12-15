/**
 * Model Hub deletion seam — COMMUNITY (open-source) edition.
 *
 * A provider or model that another module published into the Model Hub (for example a GPU pool of Device Center)
 * belongs to that module while it is published: deleting it in the Model Hub would leave the module pointing at
 * nothing. Two hooks, both answered without I/O for a record they have nothing to do with:
 *
 * - The guard is asked before each deletion. It refuses one by throwing `ModelHubRowInUseError` (HTTP 409), whose
 *   message says where the row is removed instead; nothing is deleted then.
 * - The listener hears about each deletion after it succeeded, with the record as it was, so the module can revoke a
 *   credential it minted for that row alone. The Model Hub's own delete never waits on a failure of it: the caller logs
 *   and goes on.
 *
 * Nothing is registered in the community edition: a deletion is just a deletion.
 *
 * Leaf module on purpose: only types are imported, so the overlay registry can import it at load time without
 * creating a cycle, and it is a separate community file (NOT replaced by the overlay), so the `registry.ts` seam
 * shape and SEAM_CONTRACT_VERSION do not change because of it. Never read a registered value at module scope:
 * resolve it at call time.
 */
import type { IModel, IProviderRecord } from '@/lib/database';

/** What is deleted, or was, as it was read before the deletion. */
export type ModelHubDeletion =
  | { kind: 'provider'; tenantDbName: string; tenantId: string; record: IProviderRecord }
  | { kind: 'model'; tenantDbName: string; tenantId: string; record: IModel };

/**
 * The row is in use by the module that published it: removed there, not in the Model Hub (HTTP 409 `{ error, code,
 * ...details }`; `details` names what uses it, for the UI's own wording).
 */
export class ModelHubRowInUseError extends Error {
  readonly status = 409;

  constructor(
    message: string,
    public readonly code: string,
    public readonly details: Record<string, string> = {},
  ) {
    super(message);
    this.name = 'ModelHubRowInUseError';
  }
}

/** Called before a provider or model is deleted; throws `ModelHubRowInUseError` to refuse the deletion. */
export type ModelHubDeletionGuard = (deletion: ModelHubDeletion) => Promise<void>;

/** Called after a provider or model was deleted. */
export type ModelHubDeletionListener = (deletion: ModelHubDeletion) => Promise<void>;

let guard: ModelHubDeletionGuard | null = null;
let listener: ModelHubDeletionListener | null = null;

export function registerModelHubDeletionGuard(fn: ModelHubDeletionGuard): void {
  guard = fn;
}

export function registerModelHubDeletionListener(fn: ModelHubDeletionListener): void {
  listener = fn;
}

/** Asks the registered guard, if any: rejects with what it threw (`ModelHubRowInUseError` when it refuses). */
export async function assertModelHubDeletionAllowed(deletion: ModelHubDeletion): Promise<void> {
  if (guard) await guard(deletion);
}

/** Tells the registered listener, if any. Rejects with what the listener threw: the caller decides what to do. */
export async function notifyModelHubDeletion(deletion: ModelHubDeletion): Promise<void> {
  if (listener) await listener(deletion);
}

/** Tests only: forget the registered guard and listener (the enterprise registry registers both when it loads). */
export function __resetModelHubDeletionHooksForTests(): void {
  guard = null;
  listener = null;
}
