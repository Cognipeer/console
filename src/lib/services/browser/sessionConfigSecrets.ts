/**
 * Secret handling for browser session settings (a profile's
 * `defaultSessionConfig`, a flow's `sessionConfig`, a session row's `config`).
 *
 * The secret parts are `httpCredentials.password`, `proxy.password` and every
 * value of `extraHTTPHeaders` (any header can carry a key). Same conventions as
 * the crawler (`@/lib/services/crawler/httpConfigSecrets`):
 *
 * - `sealSessionConfig` moves those parts into the encrypted `sealed` payload;
 *   names, usernames, the proxy server and the other settings stay readable.
 * - `openSessionConfig` restores the full plaintext config for running a
 *   session. A row that was stored before sealing existed (no `sealed`) passes
 *   through unchanged and is sealed the next time it is saved.
 * - `maskSessionConfig` is what every read returns: the secret parts become the
 *   placeholder, header names stay.
 * - `mergeSessionConfigUpdate` turns an update into the stored shape: the
 *   placeholder keeps the stored value (a proxy password only for the same proxy
 *   server), an empty value clears it.
 */

import { decryptObject, encryptObject } from '@/lib/utils/crypto';
import type { IBrowserSessionConfig } from '@/lib/database';

export const BROWSER_SECRET_MASK = '••••••';

/** Answered with 400 (see `errors.ts`). */
export const PROXY_PASSWORD_NEEDED = 'The proxy server changed: enter the proxy password again.';

interface SealedSessionSecrets {
  httpCredentialsPassword?: string;
  proxyPassword?: string;
  headers?: Record<string, string>;
}

/** A config as stored/returned: `storageState` never belongs in it. */
type Config = IBrowserSessionConfig;

function nonEmpty(value: string | undefined): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** Drop the sealed payload and the live-login slot; the rest is copied. */
function stripInternal(config: Config): Config {
  const { sealed: _sealed, storageState: _state, ...rest } = config;
  return rest;
}

/** Encrypt the secret parts of a plaintext config for storage. */
export function sealSessionConfig(config: Config | undefined): Config | undefined {
  if (!config) return config;
  const plain = stripInternal(config);
  const secrets: SealedSessionSecrets = {};

  if (plain.httpCredentials) {
    if (nonEmpty(plain.httpCredentials.password)) {
      secrets.httpCredentialsPassword = plain.httpCredentials.password;
    }
    plain.httpCredentials = { username: plain.httpCredentials.username, password: '' };
  }
  if (plain.proxy) {
    const { password, ...proxyRest } = plain.proxy;
    if (nonEmpty(password)) secrets.proxyPassword = password;
    plain.proxy = proxyRest;
  }
  if (plain.extraHTTPHeaders) {
    const names = Object.keys(plain.extraHTTPHeaders);
    if (names.length) {
      secrets.headers = { ...plain.extraHTTPHeaders };
      plain.extraHTTPHeaders = Object.fromEntries(names.map((name) => [name, '']));
    }
  }

  if (Object.keys(secrets).length === 0) return plain;
  return { ...plain, sealed: encryptObject(secrets) };
}

/** Decrypt a stored config for running a session. Rows without `sealed` pass through. */
export function openSessionConfig(config: Config | undefined): Config {
  if (!config) return {};
  const { sealed, ...rest } = config;
  if (!sealed) return { ...rest };
  const secrets = decryptObject<SealedSessionSecrets>(sealed);
  const opened: Config = { ...rest };
  if (opened.httpCredentials && secrets.httpCredentialsPassword !== undefined) {
    opened.httpCredentials = {
      username: opened.httpCredentials.username,
      password: secrets.httpCredentialsPassword,
    };
  }
  if (opened.proxy && secrets.proxyPassword !== undefined) {
    opened.proxy = { ...opened.proxy, password: secrets.proxyPassword };
  }
  if (opened.extraHTTPHeaders && secrets.headers) {
    opened.extraHTTPHeaders = { ...opened.extraHTTPHeaders, ...secrets.headers };
  }
  return opened;
}

/** The read shape: secret parts replaced by the placeholder; never throws. */
export function maskSessionConfig(config: Config | undefined): Config | undefined {
  if (!config) return config;
  let opened: Config;
  try {
    opened = openSessionConfig(config);
  } catch {
    // Unreadable ciphertext (rotated key): show what is stored, secrets as set.
    opened = { ...config };
    delete opened.sealed;
    if (opened.httpCredentials) opened.httpCredentials = { ...opened.httpCredentials, password: BROWSER_SECRET_MASK };
    if (opened.proxy) opened.proxy = { ...opened.proxy, password: BROWSER_SECRET_MASK };
    if (opened.extraHTTPHeaders) {
      opened.extraHTTPHeaders = Object.fromEntries(Object.keys(opened.extraHTTPHeaders).map((n) => [n, BROWSER_SECRET_MASK]));
    }
  }
  const masked = stripInternal(opened);
  if (masked.httpCredentials) {
    masked.httpCredentials = {
      username: masked.httpCredentials.username,
      password: nonEmpty(masked.httpCredentials.password) ? BROWSER_SECRET_MASK : '',
    };
  }
  if (masked.proxy) {
    const { password, ...proxyRest } = masked.proxy;
    masked.proxy = nonEmpty(password) ? { ...proxyRest, password: BROWSER_SECRET_MASK } : proxyRest;
  }
  if (masked.extraHTTPHeaders) {
    masked.extraHTTPHeaders = Object.fromEntries(
      Object.keys(masked.extraHTTPHeaders).map((name) => [name, BROWSER_SECRET_MASK]),
    );
  }
  return masked;
}

/**
 * Resolve the placeholder in a plaintext config against a base (already opened)
 * config: the placeholder takes the base's value, an empty value clears it.
 */
export function resolveSessionConfigPlaceholders(incoming: Config, base: Config | undefined): Config {
  const out = stripInternal(incoming);
  // `storageState` is taken out of `stripInternal`, but a caller that supplies one
  // for a single session (see createBrowserSession) must keep it.
  if (incoming.storageState !== undefined) out.storageState = incoming.storageState;

  if (out.httpCredentials) {
    const { username, password } = out.httpCredentials;
    out.httpCredentials = {
      username,
      password: password === BROWSER_SECRET_MASK ? base?.httpCredentials?.password ?? '' : password,
    };
  }
  if (out.proxy) {
    const { password, ...proxyRest } = out.proxy;
    const kept = password === BROWSER_SECRET_MASK;
    const next = kept ? base?.proxy?.password : password;
    // The password belongs to the server it was entered for: it is not carried over to another one.
    if (kept && nonEmpty(next) && proxyRest.server !== base?.proxy?.server) {
      throw new Error(PROXY_PASSWORD_NEEDED);
    }
    out.proxy = nonEmpty(next) ? { ...proxyRest, password: next } : proxyRest;
  }
  if (out.extraHTTPHeaders) {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(out.extraHTTPHeaders)) {
      const next = value === BROWSER_SECRET_MASK ? base?.extraHTTPHeaders?.[name] : value;
      if (nonEmpty(next)) headers[name] = next;
    }
    out.extraHTTPHeaders = headers;
  }
  return out;
}

/**
 * An update coming from the UI/API (a full replacement of the settings) onto the
 * stored config, in the stored (sealed) shape.
 */
export function mergeSessionConfigUpdate(
  current: Config | undefined,
  incoming: Config,
): Config | undefined {
  return sealSessionConfig(resolveSessionConfigPlaceholders(incoming, openSessionConfig(current)));
}

/**
 * What a session row keeps: no live login, no passwords, header values hidden.
 * The real values stay in the in-memory config the context is opened with.
 */
export function persistableSessionConfig(config: Config): Config {
  const row = stripInternal(config);
  delete row.httpCredentials;
  if (row.proxy) {
    const { password: _password, ...proxyRest } = row.proxy;
    row.proxy = proxyRest;
  }
  if (row.extraHTTPHeaders) {
    row.extraHTTPHeaders = Object.fromEntries(
      Object.keys(row.extraHTTPHeaders).map((name) => [name, BROWSER_SECRET_MASK]),
    );
  }
  return row;
}
