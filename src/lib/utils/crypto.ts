import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'crypto';
import { getConfig } from '@/lib/core/config';
import { createLogger } from '@/lib/core/logger';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12; // 96 bits for GCM
const AUTH_TAG_LENGTH = 16;

function deriveKey(secret: string): Buffer {
  return createHash('sha256').update(secret).digest();
}

/**
 * The secret used to ENCRYPT new payloads: the dedicated provider secret when
 * configured, otherwise — outside production only — the JWT secret.
 *
 * Production refuses the JWT-secret fallback so that signing and at-rest
 * encryption never share one key: with a shared key, disclosure of the session
 * signing secret would also decrypt every stored provider credential.
 * Decryption still tries both (see candidateSecrets), so payloads written under
 * the fallback stay readable and are re-encrypted on their next save.
 */
function primarySecret(): string {
  const cfg = getConfig();
  const secret =
    cfg.nodeEnv === 'production'
      ? cfg.auth.providerEncryptionSecret
      : cfg.auth.providerEncryptionSecret || cfg.auth.jwtSecret;
  if (!secret) {
    throw new Error(
      'Encryption secret is not configured. Set PROVIDER_ENCRYPTION_SECRET.',
    );
  }
  return secret;
}

/**
 * All secrets a stored KEYED DIGEST may have been made with, most-preferred first and de-duplicated (see
 * `keyedDigestCandidates`).
 *
 * Backward compatibility: a deployment that stored credentials under
 * `JWT_SECRET` and later introduced `PROVIDER_ENCRYPTION_SECRET` would
 * otherwise be unable to check its existing digests, because the code
 * prefers the new secret. Trying both keeps old digests checkable.
 *
 * The earlier secrets of a rotation (`PROVIDER_ENCRYPTION_SECRET_PREVIOUS`) are for decrypting only
 * (`decryptionSecrets`): what a digest accepts does not widen with them.
 */
function candidateSecrets(): string[] {
  const cfg = getConfig();
  const secrets = [cfg.auth.providerEncryptionSecret, cfg.auth.jwtSecret].filter(
    (s): s is string => Boolean(s),
  );
  if (secrets.length === 0) {
    throw new Error(
      'Encryption secret is not configured. Set PROVIDER_ENCRYPTION_SECRET or JWT_SECRET.',
    );
  }
  return [...new Set(secrets)];
}

type SecretSource = 'current' | 'previous' | 'jwt';

/**
 * All secrets to TRY when decrypting, most-preferred first and de-duplicated: the current provider secret, the
 * earlier ones of a rotation (`PROVIDER_ENCRYPTION_SECRET_PREVIOUS`, most recent first), then the JWT secret.
 *
 * Backward compatibility: a deployment that stored credentials under `JWT_SECRET` and later introduced
 * `PROVIDER_ENCRYPTION_SECRET` would otherwise be unable to decrypt its existing credentials, because the code
 * prefers the new secret; and a rotated secret would make every stored credential unreadable. Trying them all keeps
 * old payloads readable; the next save re-encrypts them under the primary secret.
 */
function decryptionSecrets(): Array<{ secret: string; source: SecretSource }> {
  const cfg = getConfig();
  const entries: Array<{ secret: string; source: SecretSource }> = [];
  const seen = new Set<string>();
  const add = (secret: string | undefined, source: SecretSource): void => {
    if (!secret || seen.has(secret)) return;
    seen.add(secret);
    entries.push({ secret, source });
  };
  add(cfg.auth.providerEncryptionSecret, 'current');
  for (const previous of cfg.auth.providerEncryptionSecretPrevious ?? []) add(previous, 'previous');
  add(cfg.auth.jwtSecret, 'jwt');
  if (entries.length === 0) {
    throw new Error(
      'Encryption secret is not configured. Set PROVIDER_ENCRYPTION_SECRET or JWT_SECRET.',
    );
  }
  return entries;
}

let jwtSecretOpenedWarned = false;

/** Test hook: the production warning below is once per process. */
export function resetCryptoWarningsForTests(): void {
  jwtSecretOpenedWarned = false;
}

/**
 * Production never seals with the JWT secret, so a payload that only it opens was written by an earlier version (or
 * before the dedicated secret was set). Say so once per process, with nothing about the payload or the secrets: the
 * credential is re-encrypted under the dedicated secret the next time it is saved.
 */
function noteOpenedByJwtSecret(): void {
  if (jwtSecretOpenedWarned || getConfig().nodeEnv !== 'production') return;
  jwtSecretOpenedWarned = true;
  try {
    createLogger('crypto').warn(
      'A stored credential was opened with JWT_SECRET instead of PROVIDER_ENCRYPTION_SECRET. '
      + 'Save such credentials again so they are encrypted under the dedicated secret.',
    );
  } catch {
    // A logging problem never fails a decryption that worked.
  }
}

/** Runs `open` with the key of each decryption secret in turn and returns the first result that does not throw. */
function openWithAnySecret<T>(open: (key: Buffer) => T): T {
  let lastError: unknown;
  for (const { secret, source } of decryptionSecrets()) {
    let value: T;
    try {
      value = open(deriveKey(secret));
    } catch (error) {
      // GCM auth failure with this key — try the next candidate secret.
      lastError = error;
      continue;
    }
    if (source === 'jwt') noteOpenedByJwtSecret();
    return value;
  }
  throw lastError instanceof Error ? lastError : new Error('Failed to decrypt payload');
}

export function encryptObject(value: unknown): string {
  const key = deriveKey(primarySecret());
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const payload = Buffer.from(JSON.stringify(value), 'utf8');
  const encrypted = Buffer.concat([cipher.update(payload), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const buffer = Buffer.concat([iv, authTag, encrypted]);
  return buffer.toString('base64');
}

export function decryptObject<T = unknown>(payload: string): T {
  const buffer = Buffer.from(payload, 'base64');
  const iv = buffer.subarray(0, IV_LENGTH);
  const authTag = buffer.subarray(IV_LENGTH, IV_LENGTH + AUTH_TAG_LENGTH);
  const ciphertext = buffer.subarray(IV_LENGTH + AUTH_TAG_LENGTH);

  return openWithAnySecret((key) => {
    const decipher = createDecipheriv(ALGORITHM, key, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return JSON.parse(decrypted.toString('utf8')) as T;
  });
}

/** A bound payload starts with this marker, so it is never mistaken for (or opened as) an unbound one. */
const BOUND_PREFIX = 'b1.';
const MAX_BINDING_LENGTH = 512;

function bindingBytes(binding: string): Buffer {
  if (typeof binding !== 'string' || !binding || binding.length > MAX_BINDING_LENGTH) {
    throw new Error('A sealed value needs a binding (1 to 512 characters)');
  }
  return Buffer.from(binding, 'utf8');
}

/**
 * Like {@link encryptObject}, but the ciphertext is bound to `binding` (GCM additional authenticated data): it opens
 * only with the same binding. Bind a stored secret to the record and field it belongs to (`<tenant>:<record>:<field>`),
 * so a sealed value copied into another record, field or tenant does not open there.
 */
export function encryptObjectBound(value: unknown, binding: string): string {
  const aad = bindingBytes(binding);
  const key = deriveKey(primarySecret());
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  cipher.setAAD(aad);
  const payload = Buffer.from(JSON.stringify(value), 'utf8');
  const encrypted = Buffer.concat([cipher.update(payload), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return BOUND_PREFIX + Buffer.concat([iv, authTag, encrypted]).toString('base64');
}

/** Opens a value sealed by {@link encryptObjectBound} with the same `binding`; throws for any other binding or payload. */
export function decryptObjectBound<T = unknown>(payload: string, binding: string): T {
  const aad = bindingBytes(binding);
  if (typeof payload !== 'string' || !payload.startsWith(BOUND_PREFIX)) throw new Error('Not a bound payload');
  const buffer = Buffer.from(payload.slice(BOUND_PREFIX.length), 'base64');
  if (buffer.length < IV_LENGTH + AUTH_TAG_LENGTH) throw new Error('Not a bound payload');
  const iv = buffer.subarray(0, IV_LENGTH);
  const authTag = buffer.subarray(IV_LENGTH, IV_LENGTH + AUTH_TAG_LENGTH);
  const ciphertext = buffer.subarray(IV_LENGTH + AUTH_TAG_LENGTH);
  return openWithAnySecret((key) => {
    const decipher = createDecipheriv(ALGORITHM, key, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return JSON.parse(decrypted.toString('utf8')) as T;
  });
}

// ── Keyed digests (HMAC-SHA256) ────────────────────────────────────────────

const MAX_DIGEST_PURPOSE_LENGTH = 64;
const MAX_DIGEST_MESSAGE_LENGTH = 4096;

function digestPurpose(purpose: string): string {
  if (typeof purpose !== 'string' || !purpose || purpose.length > MAX_DIGEST_PURPOSE_LENGTH) {
    throw new Error('A keyed digest needs a purpose label (1 to 64 characters)');
  }
  return purpose;
}

function digestMessage(message: string): Buffer {
  if (typeof message !== 'string' || message.length > MAX_DIGEST_MESSAGE_LENGTH) {
    throw new Error('A keyed digest needs a message of at most 4096 characters');
  }
  return Buffer.from(message, 'utf8');
}

/**
 * HMAC-SHA256 of `message` under a key derived from `secret` for `purpose`: the same message under another purpose
 * (or another secret) gives an unrelated digest, so a digest made for one use never verifies for another.
 */
function digestUnder(secret: string, purpose: string, message: Buffer): string {
  const subKey = createHmac('sha256', deriveKey(secret)).update(`cognipeer/keyed-digest/${purpose}`).digest();
  return createHmac('sha256', subKey).update(message).digest('hex');
}

/**
 * A keyed digest (hex, 64 characters) of `message` for `purpose`, under the at-rest encryption secret that new
 * payloads are sealed with. For credentials that are only ever compared, never read back, and that a person may have
 * chosen (so a plain hash of a stolen row could be guessed offline): without the secret the digest cannot be checked.
 * Put everything the digest must be bound to (tenant, record, generation, salt) in `message`. Fast on purpose.
 * Throws when no encryption secret is configured.
 */
export function keyedDigest(purpose: string, message: string): string {
  return digestUnder(primarySecret(), digestPurpose(purpose), digestMessage(message));
}

/**
 * The digests of `message` under every secret a stored digest may have been made with, most-preferred first and
 * de-duplicated (the same order `decryptObject` tries: a digest written under the fallback secret stays checkable
 * after the dedicated one is introduced). Compare the stored digest with each of them. Throws when no encryption secret
 * is configured.
 */
export function keyedDigestCandidates(purpose: string, message: string): string[] {
  const label = digestPurpose(purpose);
  const bytes = digestMessage(message);
  return [...new Set(candidateSecrets().map((secret) => digestUnder(secret, label, bytes)))];
}
