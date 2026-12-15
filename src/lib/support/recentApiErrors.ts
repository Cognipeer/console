// NOTE: This module is imported by 'use client' components (browser runtime).
// Do NOT use Winston logger here — only console.* is available in the browser.

import { useSyncExternalStore } from 'react';

/**
 * The failed API calls of this browser tab, newest first, so the Help menu can show their references and
 * Support can be told about them. Only what is needed to find the request in the server log is kept: the
 * request id, the status, the stable error code, the method and the path. No message, body, query string or
 * header other than the request id ever enters the list.
 *
 * The list is one person's:
 * - The dashboard binds it to the person signed in (`bindRecentApiErrors`) and unbinds it when it is left
 *   (`unbindRecentApiErrors`); signing out empties it (`clearRecentApiErrors`). Unbound, nothing is shown or kept.
 * - Every bind, unbind and sign-out starts a new binding. A failure is kept only when its request started under the
 *   binding still in force: the fetch wrapper takes `recentApiErrorsBinding()` before sending and passes it back to
 *   `noteApiResponse` with the answer. So an answer that arrives after a sign-out, or once someone else is signed in,
 *   is dropped, whatever the order.
 * - Whose it is: the server's SHA-256 digest of the workspace and the account (recentErrorsOwner.ts), never the
 *   email. The stored copy carries it, and only that person's binding reads the copy back.
 */
export type RecentApiError = {
  /** The `x-request-id` the API answered with. */
  requestId?: string;
  status: number;
  /** The stable code of the body (`code`, else `error.code`). */
  code?: string;
  /** Upper case. */
  method: string;
  /** Pathname only (no query, no hash), at most 200 characters. */
  path: string;
  /** ISO 8601: when the answer arrived. */
  at: string;
};

export const RECENT_API_ERRORS_LIMIT = 20;

const STORAGE_KEY = 'cgn:recent-api-errors';
const MAX_PATH_LENGTH = 200;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const ERROR_CODE_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;
const METHOD_PATTERN = /^[A-Za-z]{1,16}$/;
/** The server's SHA-256 digest of the workspace and the account (recentErrorsOwner.ts). */
const OWNER_PATTERN = /^[0-9a-f]{64}$/;

export function sanitizeRequestId(value: unknown): string | undefined {
  return typeof value === 'string' && REQUEST_ID_PATTERN.test(value) ? value : undefined;
}

export function sanitizeErrorCode(value: unknown): string | undefined {
  return typeof value === 'string' && ERROR_CODE_PATTERN.test(value) ? value : undefined;
}

/** The stable code of an error body: `code`, else `error.code`. */
export function errorCodeOf(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const record = payload as Record<string, unknown>;
  const direct = sanitizeErrorCode(record.code);
  if (direct) return direct;
  const inner = record.error;
  if (inner && typeof inner === 'object') return sanitizeErrorCode((inner as Record<string, unknown>).code);
  return undefined;
}

/**
 * Which failures are worth a person's attention, of the API answers of 400 or more:
 * - a failure of ours (500 and above) and a rate limit (429), always;
 * - not a 401: that is the session ending, and the client sends the person to the sign-in page;
 * - not another refusal of a read (GET, HEAD): the console asks such questions in the background (is this module
 *   licensed, does this record exist) and expects some of them to be refused;
 * - a refused change (POST, PUT, PATCH, DELETE), unless it is a 404 without a code: a record that is gone.
 */
export function shouldRecordApiFailure(failure: { status: number; method: string; path: string; code?: string }): boolean {
  const { status, path, code } = failure;
  if (status < 400 || !path.startsWith('/api/')) return false;
  if (status >= 500 || status === 429) return true;
  if (status === 401) return false;
  const method = failure.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD') return false;
  return !(status === 404 && !code);
}

/* ── Store ───────────────────────────────────────────────────────────────── */

const EMPTY: readonly RecentApiError[] = Object.freeze([]);

let entries: readonly RecentApiError[] = EMPTY;
/** Whose list it is: the owner token of `bindRecentApiErrors`, stored with the list. */
let owner: string | undefined;
/** Whether the dashboard of this page has bound the list to `owner`, and not left since. */
let bound = false;
/** The current binding: every bind, unbind and sign-out starts a new one. */
let binding = 0;
let loaded = false;
const listeners = new Set<() => void>();

function pathnameOf(path: string): string {
  const end = path.search(/[?#]/);
  return (end === -1 ? path : path.slice(0, end)).slice(0, MAX_PATH_LENGTH);
}

/** A well-formed entry from anything, or null: what is not valid is not kept. */
function normalizeEntry(raw: unknown): RecentApiError | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const { status, method, path, at } = record;
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 400 || status > 599) return null;
  if (typeof method !== 'string' || !METHOD_PATTERN.test(method)) return null;
  if (typeof path !== 'string' || !path.startsWith('/')) return null;
  if (typeof at !== 'string' || at.length > 40 || Number.isNaN(Date.parse(at))) return null;
  const requestId = sanitizeRequestId(record.requestId);
  const code = sanitizeErrorCode(record.code);
  return {
    ...(requestId ? { requestId } : {}),
    status,
    ...(code ? { code } : {}),
    method: method.toUpperCase(),
    path: pathnameOf(path),
    at,
  };
}

/** The same failure: the same call refused the same way. Only the newest of them is kept. */
function sameFailure(a: RecentApiError, b: RecentApiError): boolean {
  return a.method === b.method && a.path === b.path && a.status === b.status && a.code === b.code;
}

/** Newest first, one entry per failure, at most the limit. */
function compact(list: readonly RecentApiError[]): RecentApiError[] {
  const kept: RecentApiError[] = [];
  for (const entry of list) {
    if (kept.length === RECENT_API_ERRORS_LIMIT) break;
    if (!kept.some((other) => sameFailure(other, entry))) kept.push(entry);
  }
  return kept;
}

/** A stored copy as written: `{ owner, entries }` with a well-formed owner token; anything else is null. */
function parseStored(raw: string): { owner: string; entries: RecentApiError[] } | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const stored = parsed as Record<string, unknown>;
    if (typeof stored.owner !== 'string' || !OWNER_PATTERN.test(stored.owner) || !Array.isArray(stored.entries)) return null;
    const list = stored.entries.map(normalizeEntry).filter((entry): entry is RecentApiError => entry !== null);
    return { owner: stored.owner, entries: compact(list) };
  } catch {
    return null;
  }
}

/**
 * What an earlier page of this tab stored. A copy whose owner cannot be told (none, malformed, or the short hash an
 * earlier version wrote) is removed, not read: whose it is cannot be established.
 */
function readStored(): { owner: string; entries: RecentApiError[] } | null {
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const stored = parseStored(raw);
    if (!stored) window.sessionStorage.removeItem(STORAGE_KEY);
    return stored;
  } catch {
    return null;
  }
}

function persist(): void {
  if (typeof window === 'undefined') return;
  try {
    if (entries.length === 0 || !owner) window.sessionStorage.removeItem(STORAGE_KEY);
    else window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ owner, entries }));
  } catch {
    // Storage may be full or blocked: the list then lives in memory only.
  }
}

/** The first use on the client takes what an earlier page of this tab stored. */
function ensureLoaded(): void {
  if (loaded || typeof window === 'undefined') return;
  loaded = true;
  const stored = readStored();
  if (!stored) return;
  owner = stored.owner;
  entries = Object.freeze(stored.entries);
}

function notify(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // A listener's failure must not stop the others.
    }
  }
}

/** The binding a request starts under: taken before sending, passed back with the answer (`noteApiResponse`). */
export function recentApiErrorsBinding(): number {
  return binding;
}

/**
 * Adds a failure at the top. Kept only while the list is bound, and, given `startedIn`, only when the request started
 * under the binding still in force. An older entry for the same failure gives way to it, with its reference.
 */
export function recordApiFailure(entry: RecentApiError, startedIn?: number): void {
  if (!bound || (startedIn !== undefined && startedIn !== binding)) return;
  const normalized = normalizeEntry(entry);
  if (!normalized) return;
  entries = Object.freeze(compact([normalized, ...entries]));
  persist();
  notify();
}

/**
 * Binds the list to the person signed in; the dashboard calls it before its pages send their requests. `ownerToken`
 * is the server's SHA-256 digest of the workspace and the account (recentErrorsOwnerOf), compared whole: two people
 * never share one. The same person gets back their list, stored by an earlier page; anyone else starts with an empty
 * one, under a new binding. A malformed token binds nothing.
 */
export function bindRecentApiErrors(ownerToken: string): void {
  if (typeof window === 'undefined' || !OWNER_PATTERN.test(ownerToken)) return;
  ensureLoaded();
  if (bound && ownerToken === owner) return;
  binding += 1;
  bound = true;
  if (ownerToken !== owner) {
    owner = ownerToken;
    entries = EMPTY;
    persist();
  }
  notify();
}

/** The dashboard was left: nothing is shown or kept until it binds again. The list stays stored for the same person. */
export function unbindRecentApiErrors(): void {
  if (!bound) return;
  bound = false;
  binding += 1;
  notify();
}

/** The list, newest first; empty while unbound. The same array until the list changes. */
export function getRecentApiErrors(): readonly RecentApiError[] {
  return bound ? entries : EMPTY;
}

export function subscribeRecentApiErrors(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Signing out: empties the list and the stored copy, forgets whose it was and ends the binding. */
export function clearRecentApiErrors(): void {
  loaded = true;
  entries = EMPTY;
  owner = undefined;
  bound = false;
  binding += 1;
  if (typeof window !== 'undefined') {
    try {
      window.sessionStorage.removeItem(STORAGE_KEY);
    } catch {
      // Nothing stored that can be removed.
    }
  }
  notify();
}

export function useRecentApiErrors(): readonly RecentApiError[] {
  return useSyncExternalStore(subscribeRecentApiErrors, getRecentApiErrors, getServerSnapshot);
}

function getServerSnapshot(): readonly RecentApiError[] {
  return EMPTY;
}

/* ── Recording ───────────────────────────────────────────────────────────── */

function requestUrlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

/**
 * Notes a failed answer to a same-origin API call. `payload` is the parsed body when the caller has read it;
 * `startedIn` is `recentApiErrorsBinding()` as it was when the request was sent.
 * Never throws: noting a failure must not change the call.
 */
export function noteApiResponse(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  response: Response,
  payload: unknown,
  startedIn: number,
): void {
  try {
    if (typeof window === 'undefined' || response.status < 400) return;
    if (!bound || startedIn !== binding) return;
    const url = new URL(requestUrlOf(input), window.location.href);
    if (url.origin !== window.location.origin) return;
    const path = pathnameOf(url.pathname);
    const code = errorCodeOf(payload);
    const requestMethod = typeof input === 'object' && 'method' in input ? input.method : undefined;
    const method = (init?.method ?? requestMethod ?? 'GET').toUpperCase();
    if (!shouldRecordApiFailure({ status: response.status, method, path, code })) return;
    recordApiFailure(
      {
        requestId: sanitizeRequestId(response.headers.get('x-request-id')),
        status: response.status,
        code,
        method,
        path,
        at: new Date().toISOString(),
      },
      startedIn,
    );
  } catch {
    // Ignored: see above.
  }
}
