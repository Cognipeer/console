import { createHash, randomBytes } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import bcrypt from 'bcryptjs';
import { fireAndForget } from '@/lib/core/asyncTask';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { getConfig } from '@/lib/core/config';
import { createLogger } from '@/lib/core/logger';
import { getDatabase, runWithTenantScope, type ITenant, type IUser } from '@/lib/database';
import { LicenseManager, type LicenseType } from '@/lib/license/license-manager';
import { TokenManager } from '@/lib/license/token-manager';
import { isTenantSuspended, TENANT_SUSPENDED_STATUS, tenantSuspendedBody } from '@/enterprise/tenant-access';
import { sendEmail } from '@/lib/email/mailer';
import { INVITATION_TOKEN_PURPOSE } from '@/lib/services/auth/invitation';
import {
  checkRateLimit,
  clientRateLimitKey,
  LOGIN_RATE_LIMIT,
  PASSWORD_RESET_RATE_LIMIT,
  REGISTER_RATE_LIMIT,
  SESSION_ISSUANCE_RATE_LIMIT,
  type RateLimitConfig,
} from '@/lib/services/auth/rateLimiter';
import { checkSharedRateLimit, peekSharedRateLimit } from '@/lib/services/auth/sharedRateCounter';
import { isDirectoryManaged, providerOf, readOnlyFieldsOf, signsInWithPassword } from '@/lib/iam/identity';
import { recordPeopleAudit } from '@/lib/services/users/peopleAudit';
import {
  BCRYPT_ROUNDS,
  validatePassword,
} from '@/lib/services/auth/passwordPolicy';
import {
  DEFAULT_PROJECT_KEY,
  ensureDefaultProject,
} from '@/lib/services/projects/projectService';
import { defaultAlertRulesOnCreate, seedDefaultAlertRules } from '@/lib/services/alerts/alertTemplates';
import { notifyTenantCreated } from '@/enterprise/tenant-lifecycle';
import { normalizeServicePermissions } from '@/lib/security/rbac';
import { safeWorkspaceHint } from '@/lib/security/returnTo';
import { authz } from '@/lib/iam/routeAuthz';
import { PUBLIC_AUTH_BODY_LIMIT_BYTES } from '../bodyLimits';
import { computeSessionEffectivePermissions } from '@/lib/iam/effective';
import { collectAccessibleProjectIds } from '@/lib/services/projects/accessibleProjects';
import { tryExternalAuthenticate } from '@/enterprise/external-auth';
import { isUserDisabled, isUserLoginBlocked } from '@/lib/services/users/userAuthState';
import {
  clearSessionCookies,
  getAuthzClientIp,
  getClientIp,
  getSessionContext,
  readJsonBody,
  setSessionCookies,
  withApiRequestContext,
} from '../fastify-utils';

const logger = createLogger('api:auth');
const RESET_TOKEN_EXPIRY_SECONDS = 3600;
/** Password-change attempts per person: a signed-in session guessing the current password is still a guess. */
const PASSWORD_CHANGE_RATE_LIMIT: RateLimitConfig = { maxAttempts: 10, windowSeconds: 15 * 60 };
/** Edits of one's own profile per person and minute. */
const PROFILE_EDIT_RATE_LIMIT: RateLimitConfig = { maxAttempts: 30, windowSeconds: 60 };
/**
 * Password-reset requests per account, whatever the client address: a mailbox gets only a few reset
 * mails an hour. Past it the answer stays the same generic one and no mail is sent.
 */
export const FORGOT_PASSWORD_ACCOUNT_RATE_LIMIT: RateLimitConfig = { maxAttempts: 3, windowSeconds: 60 * 60 };
const MIN_PROFILE_NAME_LENGTH = 2;
const MAX_PROFILE_NAME_LENGTH = 120;
/**
 * Window of the per-account sign-in limit (AUTH_LOGIN_ACCOUNT_MAX_ATTEMPTS failed attempts per account
 * and client address, counted across replicas when RATE_LIMIT_PROVIDER=redis). Successful sign-ins do
 * not count. Sits next to the per-address login limit.
 */
export const LOGIN_ACCOUNT_RATE_LIMIT_WINDOW_SECONDS = 15 * 60;

/** Longest value each field of the sign-in, sign-up and password-reset bodies takes. */
const MAX_EMAIL_LENGTH = 320;
const MAX_PASSWORD_LENGTH = 4096;
const MAX_SLUG_LENGTH = 128;
const MAX_NAME_LENGTH = 200;
const MAX_TOKEN_LENGTH = 8192;

/**
 * The named fields of a JSON body, each a string or absent. A field that is missing or null reads as
 * undefined; a field of any other type, or one longer than its limit, makes the body invalid (null).
 * A body that is not an object has none of the fields.
 */
function readStringFields<K extends string>(
  body: unknown,
  limits: Record<K, number>,
): Partial<Record<K, string>> | null {
  const input = body !== null && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {};
  const fields: Partial<Record<K, string>> = {};
  for (const key of Object.keys(limits) as K[]) {
    const value = input[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string' || value.length > limits[key]) return null;
    fields[key] = value;
  }
  return fields;
}

function invalidBody(reply: FastifyReply): FastifyReply {
  return reply.code(400).send({ error: 'Invalid request body', code: 'invalid_body' });
}

/**
 * Rate-limit key for the failed sign-ins of one account from one client address; the account
 * is stored as a digest.
 */
function loginAccountRateLimitKey(normalizedEmail: string, clientAddress: string | null | undefined): string {
  const digest = createHash('sha256').update(normalizedEmail).digest('base64url');
  return clientRateLimitKey(`login-account:${digest}`, clientAddress);
}

/** Rate-limit key for the password-reset requests of one account; the account is stored as a digest. */
function forgotPasswordAccountRateLimitKey(normalizedEmail: string): string {
  return `forgot-account:${createHash('sha256').update(normalizedEmail).digest('base64url')}`;
}

/**
 * A hash no password matches, compared when no account was found, so that a sign-in for an unknown
 * address takes about as long as one for a known address with a wrong password.
 */
let unmatchedPasswordHash: Promise<string> | null = null;
async function compareWithUnmatchedHash(password: string): Promise<void> {
  try {
    unmatchedPasswordHash ??= Promise.resolve(bcrypt.hash(randomBytes(32).toString('hex'), BCRYPT_ROUNDS));
    await bcrypt.compare(password, await unmatchedPasswordHash);
  } catch {
    unmatchedPasswordHash = null;
  }
}

/** What `GET /auth/me` answers (and `PATCH /auth/profile` repeats): the person and what of it they can change themselves. */
function describeAccount(user: IUser, userId: string) {
  // An account of a directory keeps its name and email there, and its password unless it signs in with one (the owner).
  return {
    userId,
    name: user.name,
    email: user.email,
    role: user.role,
    authProvider: providerOf(user),
    canLogin: user.canLogin !== false,
    canChangePassword: signsInWithPassword(user),
    managedFields: readOnlyFieldsOf(user),
  };
}

type LoginBody = {
  email?: string;
  password?: string;
  slug?: string;
  /**
   * The workspace the sign-in is for: a portal's own address, a single sign-on that failed, or the
   * person's answer to `workspace_choice_required` (the login page passes it on). Unlike `slug` it
   * never selects an external authenticator, so a link cannot send a typed password to another
   * workspace's directory: it decides which of the workspaces the password opens is opened.
   */
  workspace?: string;
};

/** How a person signed in, as the sign-in logs name it. */
export type SignInMethod = 'password' | 'ldap' | 'external' | 'sso';

/**
 * What the sign-in logs say about a session issued by `issueSessionForAuthenticatedUser`: the
 * authenticator, and for a password how the workspace was decided (`slug`: named by the client,
 * `hint`: the workspace the sign-in was for, `single`: the only one the password opens).
 */
export interface SignInContext {
  method: SignInMethod;
  via?: 'slug' | 'hint' | 'single';
}

/** A workspace the typed password opens, with the account there. */
interface PasswordMatch {
  tenant: ITenant;
  user: IUser;
}

/**
 * The hinted workspace, looked up by its slug (whether or not the person's directory entries list
 * it), and the entries with it first.
 */
async function preferWorkspace<T extends { tenantId: string }>(
  db: Awaited<ReturnType<typeof getDatabase>>,
  entries: T[],
  hint: string,
): Promise<{ entries: T[]; hintedTenant: ITenant | null; hintedTenantId: string }> {
  if (!hint) return { entries, hintedTenant: null, hintedTenantId: '' };
  const hinted = await db.findTenantBySlug(hint);
  const hintedTenantId = hinted?._id ? String(hinted._id) : '';
  if (!hinted || !hintedTenantId) return { entries, hintedTenant: null, hintedTenantId: '' };
  return {
    entries: [...entries.filter((e) => e.tenantId === hintedTenantId), ...entries.filter((e) => e.tenantId !== hintedTenantId)],
    hintedTenant: hinted,
    hintedTenantId,
  };
}

/**
 * Which workspace a password sign-in opens, of those the password opens (`matches`). The hinted
 * workspace when the password opens it. Otherwise the only one, but only when every workspace of the
 * person was read (`complete`) and the person has no account in the hinted workspace that this
 * password does not open: in every other case, as with more than one, the person chooses. A password
 * that opens one workspace never silently opens it in place of the workspace the sign-in was for (a
 * person who owns a personal workspace and was sent back by the company's single sign-on would land in
 * the personal one), nor in place of a workspace that could not be read.
 */
function decidePasswordWorkspace(
  matches: PasswordMatch[],
  isHinted: (tenant: ITenant) => boolean,
  hintedHasAccount: boolean,
  complete: boolean,
): { signIn: PasswordMatch; via: 'hint' | 'single' } | { choose: PasswordMatch[] } | null {
  if (matches.length === 0) return null;
  const hinted = matches.find((m) => isHinted(m.tenant));
  if (hinted) return { signIn: hinted, via: 'hint' };
  if (matches.length === 1 && !hintedHasAccount && complete) return { signIn: matches[0], via: 'single' };
  return { choose: matches };
}

/** The 409 that asks which workspace to open: only workspaces the typed password has opened. */
function workspaceChoiceBody(matches: PasswordMatch[]) {
  return {
    code: 'workspace_choice_required',
    error: 'Choose the workspace to sign in to.',
    workspaces: matches
      .map((m) => ({ slug: m.tenant.slug, name: m.tenant.companyName || m.tenant.slug }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.slug.localeCompare(b.slug)),
  };
}

type RegisterBody = {
  accessCode?: string;
  companyName?: string;
  email?: string;
  name?: string;
  password?: string;
};

function sendRateLimitHeaders(
  headers: Record<string, string | undefined>,
  target: { header: (name: string, value: string) => void },
): void {
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) {
      target.header(key, value);
    }
  }
}

/**
 * Issues a session (JWT + cookies) for an already-authenticated user and sends
 * the standard login response. This is the shared tail of every login path —
 * local password, and any external authenticator (LDAP, OIDC/SSO) that has
 * already verified the caller and just needs a session. Runs inside the
 * tenant's DB scope for its whole duration. Logs the outcome with `context`
 * (ids and codes only: never the email, a password or the token).
 */
export async function issueSessionForAuthenticatedUser(
  db: Awaited<ReturnType<typeof getDatabase>>,
  authenticatedTenant: ITenant,
  authenticatedUser: IUser,
  request: FastifyRequest,
  reply: FastifyReply,
  context?: SignInContext,
): Promise<FastifyReply> {
  const signIn = {
    method: context?.method ?? 'unspecified',
    ...(context?.via ? { via: context.via } : {}),
    tenantId: String(authenticatedTenant._id ?? ''),
    userId: String(authenticatedUser._id ?? ''),
  };
  // Every authenticator ends up here — local password (already rate-limited
  // at the top of /auth/login, which guards against password-guessing before
  // any of this runs), LDAP, and OIDC/SSO's ticket-exchange callback. This is
  // the one place that's guaranteed to run regardless of which of those
  // called it, so it's where a shared, can't-forget-it limit belongs.
  const clientIp = getAuthzClientIp(request);
  const rl = await checkSharedRateLimit(clientRateLimitKey('session', clientIp), SESSION_ISSUANCE_RATE_LIMIT);
  if (!rl.allowed) {
    logger.warn('Sign-in refused', { outcome: 'rate_limited', ...signIn });
    sendRateLimitHeaders(
      {
        'Retry-After': String(rl.retryAfterSeconds),
        'X-RateLimit-Remaining': '0',
        'X-RateLimit-Reset': rl.resetAt.toISOString(),
      },
      reply,
    );
    return reply.code(429).send({ error: 'Too many sign-in attempts. Please try again later.' });
  }

  // Last line of defense for every authenticator (local, LDAP, SSO): a
  // disabled account never gets a session, whatever vouched for it. Same
  // generic failure as a wrong password — no account enumeration.
  // An external account (a person of a host application) never gets a dashboard session either.
  if (isUserDisabled(authenticatedUser) || authenticatedUser.kind === 'external') {
    logger.info('Sign-in refused', {
      outcome: authenticatedUser.kind === 'external' ? 'external_account' : 'account_disabled',
      ...signIn,
    });
    return reply.code(401).send({ error: 'Invalid email or password' });
  }

  // A suspended tenant (hosted: the vendor switched it off) gets no new session, whichever authenticator vouched. The
  // caller has proven who they are by now, so saying why is no enumeration.
  if (isTenantSuspended(String(authenticatedTenant._id ?? ''))) {
    logger.info('Sign-in refused', { outcome: 'tenant_suspended', ...signIn });
    return reply.code(TENANT_SUSPENDED_STATUS).send(tenantSuspendedBody());
  }

  return runWithTenantScope(authenticatedTenant.dbName, async () => {
    const tenantIdStr =
      typeof authenticatedTenant._id === 'string'
        ? authenticatedTenant._id
        : authenticatedTenant._id!.toString();
    const userIdStr =
      typeof authenticatedUser._id === 'string'
        ? authenticatedUser._id
        : authenticatedUser._id!.toString();

    const defaultProject = await ensureDefaultProject(
      authenticatedTenant.dbName,
      tenantIdStr,
      userIdStr,
    );
    const defaultProjectId =
      typeof defaultProject._id === 'string'
        ? defaultProject._id
        : defaultProject._id?.toString();

    let activeProjectId = request.cookies.active_project_id;

    if (authenticatedUser.role === 'user' || authenticatedUser.role === 'project_admin' || authenticatedUser.role === 'portal_user') {
      const allowed = await collectAccessibleProjectIds(
        db,
        userIdStr,
        authenticatedUser.projectIds,
      );
      if (!activeProjectId || !allowed.includes(activeProjectId)) {
        activeProjectId = allowed[0];
      }
    } else if (!activeProjectId) {
      const allProjects = await db.listProjects(tenantIdStr);
      const preferred = allProjects.find(
        (project) =>
          project.key !== DEFAULT_PROJECT_KEY
          && String(project._id) !== defaultProjectId,
      );
      activeProjectId = preferred
        ? (
          typeof preferred._id === 'string'
            ? preferred._id
            : preferred._id?.toString()
        )
        : defaultProjectId;
    }

    const effectiveLicense = LicenseManager.getEffectiveLicenseForTenant(authenticatedTenant);
    const token = await TokenManager.generateToken({
      email: authenticatedUser.email,
      features: effectiveLicense.features,
      licenseExpiresAt: effectiveLicense.expiresAt?.toISOString(),
      licenseId: effectiveLicense.licenseId,
      licenseType: effectiveLicense.licenseType,
      role: authenticatedUser.role!,
      tenantDbName: authenticatedTenant.dbName,
      tenantId: tenantIdStr,
      tenantSlug: authenticatedTenant.slug,
      userId: userIdStr,
    });

    if (authenticatedUser.invitedBy && !authenticatedUser.inviteAcceptedAt) {
      try {
        await db.updateUser(userIdStr, { inviteAcceptedAt: new Date() });
        authenticatedUser.inviteAcceptedAt = new Date();
      } catch (error) {
        logger.error('Failed to mark invite accepted', { error });
      }
    }

    setSessionCookies(reply, {
      activeProjectId,
      token,
    });
    logger.info('Sign-in finished', { outcome: 'signed_in', ...signIn });

    return reply.code(200).send({
      message: 'Login successful',
      mustChangePassword: Boolean(authenticatedUser.mustChangePassword),
      tenant: {
        companyName: authenticatedTenant.companyName,
        id: authenticatedTenant._id,
        slug: authenticatedTenant.slug,
      },
      user: {
        email: authenticatedUser.email,
        features: effectiveLicense.features,
        id: authenticatedUser._id,
        licenseType: effectiveLicense.licenseType,
        name: authenticatedUser.name,
        role: authenticatedUser.role,
        servicePermissions: normalizeServicePermissions(authenticatedUser.servicePermissions),
      },
    });
  });
}

/**
 * Replaces the request's session cookie with one issued now (same claims). Used after the password
 * changed, which ends every session issued before it. Best effort: on failure the person signs in again.
 */
async function reissueSessionCookie(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const current = request.cookies?.token;
  if (!current) return;
  try {
    const token = await TokenManager.refreshToken(current);
    if (token) {
      setSessionCookies(reply, { token, activeProjectId: request.cookies.active_project_id });
    }
  } catch (error) {
    logger.warn('Could not reissue the session after a password change', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export const authApiPlugin: FastifyPluginAsync = async (app) => {
  app.post('/auth/login', { config: authz.public(), bodyLimit: PUBLIC_AUTH_BODY_LIMIT_BYTES }, async (request, reply) => {
    try {
      const clientIp = getAuthzClientIp(request);
      const rl = await checkSharedRateLimit(clientRateLimitKey('login', clientIp), LOGIN_RATE_LIMIT);
      if (!rl.allowed) {
        sendRateLimitHeaders(
          {
            'Retry-After': String(rl.retryAfterSeconds),
            'X-RateLimit-Remaining': '0',
            'X-RateLimit-Reset': rl.resetAt.toISOString(),
          },
          reply,
        );
        return reply
          .code(429)
          .send({ error: 'Too many login attempts. Please try again later.' });
      }

      const loginFields = readStringFields<keyof LoginBody>(readJsonBody<unknown>(request), {
        email: MAX_EMAIL_LENGTH,
        password: MAX_PASSWORD_LENGTH,
        slug: MAX_SLUG_LENGTH,
        workspace: MAX_SLUG_LENGTH,
      });
      if (!loginFields) {
        return invalidBody(reply);
      }
      const { email, password, slug, workspace } = loginFields;
      if (!email || !password) {
        return reply
          .code(400)
          .send({ error: 'Email and password are required' });
      }

      const normalizedEmail = email.trim().toLowerCase();

      const accountMaxAttempts = getConfig().auth.loginAccountMaxAttempts;
      const accountRateConfig: RateLimitConfig = {
        maxAttempts: accountMaxAttempts,
        windowSeconds: LOGIN_ACCOUNT_RATE_LIMIT_WINDOW_SECONDS,
      };
      const accountRateKey = loginAccountRateLimitKey(normalizedEmail, clientIp);
      const accountLimit = accountMaxAttempts > 0
        ? await peekSharedRateLimit(accountRateKey, accountRateConfig)
        : null;
      if (accountLimit && !accountLimit.allowed) {
        sendRateLimitHeaders(
          {
            'Retry-After': String(accountLimit.retryAfterSeconds),
            'X-RateLimit-Remaining': '0',
            'X-RateLimit-Reset': accountLimit.resetAt.toISOString(),
          },
          reply,
        );
        return reply
          .code(429)
          .send({ error: 'Too many login attempts. Please try again later.' });
      }

      const recordFailedAccountAttempt = async (): Promise<void> => {
        if (accountMaxAttempts > 0) await checkSharedRateLimit(accountRateKey, accountRateConfig);
      };

      const db = await getDatabase();

      let tenant: ITenant | null = null;
      let user = null;
      let signInContext: SignInContext = { method: 'password' };

      if (slug) {
        tenant = await db.findTenantBySlug(slug);
        if (!tenant) {
          logger.info('Sign-in refused', { outcome: 'unknown_workspace', method: 'password' });
          return reply
            .code(401)
            .send({ error: 'Invalid company identifier' });
        }

        // External directory (LDAP/SSO, enterprise overlay) gets first refusal
        // when the tenant has it configured. 'skip' falls through to the local
        // email + bcrypt path; 'fail' is a rejected external login (no fallback).
        const slugAuthResult = await runWithTenantScope(tenant.dbName, async () => {
          const external = await tryExternalAuthenticate({
            email: normalizedEmail,
            password,
            tenant: tenant!,
          });

          if (external.outcome === 'fail') {
            return null;
          }

          if (external.outcome === 'pass') {
            // Same rule as every other path to a session below: a
            // login-disabled ("Programmatic User") account never
            // authenticates, even when an external authenticator (LDAP/SSO)
            // vouches for it.
            if (isUserLoginBlocked(external.user)) {
              return null;
            }

            const method: SignInMethod = providerOf(external.user) === 'ldap' ? 'ldap' : 'external';
            return { user: external.user, method };
          }

          const candidateUser =
            (await db.findUserByEmail(normalizedEmail))
            || (await db.findUserByEmail(email));

          if (!candidateUser) {
            await compareWithUnmatchedHash(password);
            return null;
          }

          // Login-disabled ("Programmatic User") accounts never authenticate
          // via password, regardless of whether the password would match.
          // Same generic failure as any other auth rejection — never leak
          // that the account exists but can't log in.
          if (isUserLoginBlocked(candidateUser)) {
            await compareWithUnmatchedHash(password);
            return null;
          }

          // An account its directory (SSO, LDAP) signs in is never opened by a password here, whatever the row
          // still holds (the owner excepted, see `signsInWithPassword`). Same generic failure.
          if (!signsInWithPassword(candidateUser)) {
            await compareWithUnmatchedHash(password);
            return null;
          }

          const isPasswordValid = await bcrypt.compare(password, candidateUser.password);
          if (!isPasswordValid) {
            return null;
          }

          return { user: candidateUser, method: 'password' as const };
        });

        if (!slugAuthResult) {
          await recordFailedAccountAttempt();
          logger.info('Sign-in refused', { outcome: 'invalid_credentials', method: 'password', via: 'slug' });
          return reply
            .code(401)
            .send({ error: 'Invalid email or password' });
        }

        user = slugAuthResult.user;
        signInContext = { method: slugAuthResult.method, via: 'slug' };
      } else {
        const hint = safeWorkspaceHint(workspace);
        const { entries: tenantEntries, hintedTenant, hintedTenantId } = await preferWorkspace(
          db,
          await db.listTenantsForUser(normalizedEmail),
          hint,
        );
        const isHinted = (candidate: ITenant): boolean =>
          Boolean(hint) && (candidate.slug === hint || (hintedTenantId !== '' && String(candidate._id) === hintedTenantId));
        const checkedTenantIds = new Set<string>();
        // Every workspace the password opens, not only the first: which one is opened is decided below.
        const matches: PasswordMatch[] = [];
        // Password comparisons this request has paid for; a refusal always costs at least one.
        let comparisons = 0;
        let hintedHasAccount = false;
        // A workspace that could not be read may be one the password opens, or the one the sign-in is
        // for: then no workspace is opened on its own (the person chooses).
        let lookupFailed = false;

        // Each candidate gets its own isolated tenant scope: nothing about one
        // candidate's DB binding should leak into the next one or into a
        // concurrent request for another tenant.
        const tryPassword = (candidateTenant: ITenant): Promise<PasswordMatch | null> =>
          runWithTenantScope(candidateTenant.dbName, async () => {
            const foundUser =
              (await db.findUserByEmail(normalizedEmail))
              || (await db.findUserByEmail(email));
            if (foundUser) {
              if (isHinted(candidateTenant)) hintedHasAccount = true;
            }

            // Login-disabled ("Programmatic User") accounts never
            // authenticate via password — same generic failure as
            // "not found" or "wrong password".
            if (!foundUser) return null;
            // A blocked account, and one its directory signs in (see `signsInWithPassword`), is skipped without a
            // comparison; the request pays for one dummy below when none ran.
            if (isUserLoginBlocked(foundUser) || !signsInWithPassword(foundUser)) return null;

            comparisons += 1;
            const isPasswordValid = await bcrypt.compare(password, foundUser.password);
            return isPasswordValid ? { tenant: candidateTenant, user: foundUser } : null;
          });

        for (const entry of tenantEntries) {
          // The directory may hold the same workspace twice (its email index is not unique): one
          // workspace is one candidate, checked once.
          if (checkedTenantIds.has(entry.tenantId)) {
            continue;
          }
          checkedTenantIds.add(entry.tenantId);

          try {
            const candidateTenant = await db.findTenantById(entry.tenantId);
            if (!candidateTenant) {
              continue;
            }

            const match = await tryPassword(candidateTenant);
            if (match) matches.push(match);
          } catch (error) {
            lookupFailed = true;
            logger.error('Tenant lookup failed', { error });
          }
        }

        // The workspace the sign-in is for is read even when the directory does not list it, so an
        // incomplete directory never lets the password open another workspace in its place.
        if (hintedTenant && hintedTenantId && !checkedTenantIds.has(hintedTenantId)) {
          checkedTenantIds.add(hintedTenantId);
          try {
            const match = await tryPassword(hintedTenant);
            if (match) matches.push(match);
          } catch (error) {
            lookupFailed = true;
            logger.error('Tenant lookup failed', { error });
          }
        }

        // With the legacy scan the directory may miss accounts, so every tenant it does not list is
        // read before deciding, not only when it gave no match: a directory that lists one of the
        // person's workspaces must not make that one look like the only one. Skipped only when the
        // workspace the sign-in is for has opened, which decides on its own.
        if (getConfig().auth.loginTenantScan && !matches.some((m) => isHinted(m.tenant))) {
          const allTenants = await db.listTenants();

          for (const candidateTenant of allTenants) {
            const candidateTenantId =
              typeof candidateTenant._id === 'string'
                ? candidateTenant._id
                : candidateTenant._id?.toString();

            if (
              !candidateTenantId
              || checkedTenantIds.has(candidateTenantId)
            ) {
              continue;
            }

            checkedTenantIds.add(candidateTenantId);
            let match: PasswordMatch | null;
            try {
              match = await tryPassword(candidateTenant);
            } catch (error) {
              lookupFailed = true;
              logger.error('Tenant fallback lookup failed', { error });
              continue;
            }
            if (!match) {
              continue;
            }

            matches.push(match);
            try {
              await db.registerUserInDirectory({
                email: match.user.email,
                tenantCompanyName: candidateTenant.companyName,
                tenantDbName: candidateTenant.dbName,
                tenantId: candidateTenantId,
                tenantSlug: candidateTenant.slug,
              });
            } catch (error) {
              logger.error('Could not add the account to the user directory', { error });
            }
          }
        }

        // Every search is done: a request that compared against no usable account (unknown address, or only
        // blocked accounts) pays for exactly one dummy comparison, whatever the scan setting.
        if (comparisons === 0) await compareWithUnmatchedHash(password);

        const decision = decidePasswordWorkspace(matches, isHinted, hintedHasAccount, !lookupFailed);
        if (!decision) {
          await recordFailedAccountAttempt();
          logger.info('Sign-in refused', { outcome: 'invalid_credentials', method: 'password' });
          return reply
            .code(401)
            .send({ error: 'Invalid email or password' });
        }

        // The password is right for every workspace listed, so the list tells
        // the caller nothing it has not proven; a workspace it does not open is
        // never named. Not a failed attempt.
        if ('choose' in decision) {
          logger.info('Sign-in needs a workspace choice', {
            outcome: 'workspace_choice_required',
            method: 'password',
            workspaces: decision.choose.length,
            ...(lookupFailed ? { lookupFailed: true } : {}),
          });
          return reply.code(409).send(workspaceChoiceBody(decision.choose));
        }

        tenant = decision.signIn.tenant;
        user = decision.signIn.user;
        signInContext = { method: 'password', via: decision.via };
      }

      // `tenant`/`user` are guaranteed non-null past this point (every branch
      // above either returned early or set both). Alias to const so the
      // post-authentication tail below runs inside a single tenant scope tied
      // to the tenant that actually authenticated.
      const authenticatedTenant = tenant;
      const authenticatedUser = user;

      return await issueSessionForAuthenticatedUser(
        db,
        authenticatedTenant,
        authenticatedUser,
        request,
        reply,
        signInContext,
      );
    } catch (error) {
      logger.error('Login error', { error });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  // Public: tells the signup UI which registration mode is active so it can
  // show the access-code field (beta) or a "registration disabled" notice.
  app.get('/auth/register/options', { config: authz.public() }, async (_request, reply) => {
    return reply.send({ mode: getConfig().registration.mode });
  });

  app.post('/auth/register', { config: authz.public(), bodyLimit: PUBLIC_AUTH_BODY_LIMIT_BYTES }, async (request, reply) => {
    // Set once a beta access code is claimed, so a failure later in the
    // handler can put the code back instead of burning it.
    let claimedAccessCode: string | null = null;

    try {
      const registrationMode = getConfig().registration.mode;
      if (registrationMode === 'disabled') {
        return reply.code(403).send({
          error: 'Registration is disabled on this deployment. Contact your administrator.',
        });
      }

      const clientIp = getAuthzClientIp(request);
      const rl = await checkSharedRateLimit(clientRateLimitKey('register', clientIp), REGISTER_RATE_LIMIT);
      if (!rl.allowed) {
        sendRateLimitHeaders(
          {
            'Retry-After': String(rl.retryAfterSeconds),
            'X-RateLimit-Remaining': '0',
            'X-RateLimit-Reset': rl.resetAt.toISOString(),
          },
          reply,
        );
        return reply.code(429).send({
          error: 'Too many registration attempts. Please try again later.',
        });
      }

      const registerFields = readStringFields<keyof RegisterBody>(readJsonBody<unknown>(request), {
        accessCode: MAX_TOKEN_LENGTH,
        companyName: MAX_NAME_LENGTH,
        email: MAX_EMAIL_LENGTH,
        name: MAX_NAME_LENGTH,
        password: MAX_PASSWORD_LENGTH,
      });
      if (!registerFields) {
        return invalidBody(reply);
      }
      const { email, password, name, companyName, accessCode } = registerFields;

      if (!email || !password || !name || !companyName) {
        return reply.code(400).send({
          error: 'Email, password, name, and company name are required',
        });
      }

      const slug = companyName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');

      const pwResult = validatePassword(password);
      if (!pwResult.valid) {
        return reply.code(400).send({
          error: pwResult.errors.join('. '),
        });
      }

      const db = await getDatabase();
      const existingTenant = await db.findTenantBySlug(slug);
      if (existingTenant) {
        return reply.code(409).send({
          error:
            'A company with this name already exists. Please choose a different name.',
        });
      }

      if (registrationMode === 'beta') {
        const trimmedCode = (accessCode ?? '').trim();
        if (!trimmedCode) {
          return reply.code(400).send({
            error: 'An access code is required to register during the beta.',
          });
        }

        // Atomic active→used claim; released in the catch below if anything
        // after this point fails.
        const claimed = await db.consumeBetaAccessCode(trimmedCode, { email });
        if (!claimed) {
          return reply.code(400).send({
            error: 'Invalid or already used access code.',
          });
        }
        claimedAccessCode = trimmedCode;
      }

      const finalLicenseType: LicenseType = 'FREE';
      const features = LicenseManager.getFeaturesForLicense(finalLicenseType);
      const dbName = `tenant_${slug}`;

      const tenant = await db.createTenant({
        companyName,
        dbName,
        licenseId: 'FREE',
        licenseType: finalLicenseType,
        licenseStatus: 'free',
        ownerId: '',
        slug,
      });

      return await runWithTenantScope(dbName, async () => {
        const hashedPassword = await bcrypt.hash(password, BCRYPT_ROUNDS);

        const tenantIdStr =
          typeof tenant._id === 'string' ? tenant._id : tenant._id!.toString();

        const user = await db.createUser({
          email,
          features,
          licenseId: finalLicenseType,
          name,
          password: hashedPassword,
          role: 'owner',
          tenantId: tenantIdStr,
        });

        const userIdStr =
          typeof user._id === 'string' ? user._id : user._id!.toString();

        const defaultProject = await ensureDefaultProject(
          dbName,
          tenantIdStr,
          userIdStr,
        );
        void notifyTenantCreated({ tenantId: tenantIdStr, tenantSlug: slug, tenantDbName: dbName });
        const defaultProjectId =
          typeof defaultProject._id === 'string'
            ? defaultProject._id
            : defaultProject._id?.toString();
        // A new workspace starts with the default alert rules on its default project (best effort).
        if (defaultProjectId && defaultAlertRulesOnCreate()) {
          await seedDefaultAlertRules(dbName, tenantIdStr, defaultProjectId, userIdStr);
        }

        await db.updateTenant(tenantIdStr, { ownerId: userIdStr });

        const token = await TokenManager.generateToken({
          email: user.email,
          features: user.features || [],
          licenseId: user.licenseId,
          licenseType: finalLicenseType,
          role: user.role!,
          tenantDbName: tenant.dbName,
          tenantId: tenantIdStr,
          tenantSlug: tenant.slug,
          userId: userIdStr,
        });

        sendEmail(email, 'welcome', {
          companyName,
          email,
          licenseType: finalLicenseType,
          name,
          slug,
        }).catch((error: Error) => {
          logger.error('Failed to send welcome email', { error });
        });

        setSessionCookies(reply, {
          activeProjectId: defaultProjectId,
          token,
        });
        logger.info('Sign-up finished', {
          outcome: 'registered',
          tenantId: tenantIdStr,
          userId: userIdStr,
          licenseType: finalLicenseType,
          registrationMode,
        });

        return reply.code(201).send({
          message: 'Company and user registered successfully',
          tenant: {
            companyName: tenant.companyName,
            id: tenant._id,
            slug: tenant.slug,
          },
          user: {
            email: user.email,
            features: user.features,
            id: user._id,
            licenseType: finalLicenseType,
            name: user.name,
            role: user.role,
          },
        });
      });
    } catch (error) {
      if (claimedAccessCode) {
        try {
          const db = await getDatabase();
          await db.releaseBetaAccessCode(claimedAccessCode);
        } catch (releaseError) {
          logger.error('Failed to release beta access code after error', {
            error: releaseError,
          });
        }
      }
      logger.error('Registration error', { error });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  // Any signed-in session may end it (the global hook already requires a valid cookie).
  app.post('/auth/logout', { config: authz.authenticated() }, async (_request, reply) => {
    clearSessionCookies(reply);
    return reply.code(200).send({ message: 'Logged out successfully' });
  });

  app.get('/auth/session', { config: authz.authenticated() }, withApiRequestContext(async (request, reply) => {
    try {
      const session = getSessionContext(request);
      if (!session) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }

      // Tenant DB is bound for the whole handler by withApiRequestContext
      // (runWithTenant) — no manual switchToTenant needed.
      const db = await getDatabase();

      const user = await db.findUserById(session.userId);
      if (!user || String(user.tenantId) !== String(session.tenantId)) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }

      const accessibleProjectIds = await collectAccessibleProjectIds(
        db,
        session.userId,
        user.projectIds,
      );

      // What the engine allows this user in the active project, for navigation.
      // Computed from the cached principal; if the engine cannot answer, the
      // fields are null and the client falls back to the role-based view (this
      // is a hint for the menu - the gates decide every request on their own).
      let effectivePermissions: Record<string, string> | null = null;
      let effectiveProjectId: string | null = null;
      try {
        const effective = await computeSessionEffectivePermissions({
          tenantDbName: session.tenantDbName,
          tenantId: session.tenantId,
          user,
          activeProjectId: request.cookies.active_project_id,
          ip: getAuthzClientIp(request),
        });
        effectivePermissions = effective.levels;
        effectiveProjectId = effective.projectId;
      } catch (error) {
        logger.warn('Could not compute the effective permissions of the session', {
          error: error instanceof Error ? error.message : String(error),
        });
      }

      return reply.code(200).send({
        authenticated: true,
        mustChangePassword: Boolean(user.mustChangePassword),
        projectCount: accessibleProjectIds.length,
        userId: session.userId,
        // The workspace of the session: /login passes on with it only when a sign-in is not for another one.
        tenantSlug: session.tenantSlug,
        role: user.role,
        servicePermissions: normalizeServicePermissions(user.servicePermissions),
        effectivePermissions,
        effectiveProjectId,
      });
    } catch (error) {
      logger.error('Session endpoint error', { error });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  // Own password only; the handler re-checks the current password. An account a directory (LDAP, SSO) signs in has
  // nothing to change here, except the owner, who keeps a password (`signsInWithPassword`); the attempts are rate
  // limited per person.
  const changeOwnPassword = withApiRequestContext(async (request, reply) => {
    try {
      const session = getSessionContext(request);
      if (!session) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }

      const limit = checkRateLimit(`password-change:${session.userId}`, PASSWORD_CHANGE_RATE_LIMIT);
      if (!limit.allowed) {
        sendRateLimitHeaders(
          {
            'Retry-After': String(limit.retryAfterSeconds),
            'X-RateLimit-Remaining': '0',
            'X-RateLimit-Reset': limit.resetAt.toISOString(),
          },
          reply,
        );
        return reply.code(429).send({
          error: 'Too many password change attempts. Please try again later.',
          code: 'rate_limited',
        });
      }

      const body = readJsonBody<{
        currentPassword?: string;
        newPassword?: string;
      }>(request);

      if (!body.currentPassword || !body.newPassword) {
        return reply.code(400).send({
          error: 'currentPassword and newPassword are required',
          code: 'invalid_body',
        });
      }

      const pwResult = validatePassword(body.newPassword);
      if (!pwResult.valid) {
        return reply.code(400).send({
          error: pwResult.errors.join('. '),
          code: 'invalid_password',
        });
      }

      // Tenant DB is bound by withApiRequestContext (runWithTenant).
      const db = await getDatabase();

      const user = await db.findUserById(session.userId);
      if (!user || String(user.tenantId) !== String(session.tenantId)) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }

      if (!signsInWithPassword(user)) {
        return reply.code(409).send({
          error: 'The password of this account is managed by your organization\'s directory',
          code: 'password_managed_externally',
        });
      }

      const isValid = await bcrypt.compare(
        body.currentPassword,
        user.password,
      );
      if (!isValid) {
        return reply.code(401).send({ error: 'Invalid current password', code: 'invalid_current_password' });
      }

      const hashed = await bcrypt.hash(body.newPassword, BCRYPT_ROUNDS);
      const changedAt = new Date();
      const updated = await db.updateUser(session.userId, {
        mustChangePassword: false,
        password: hashed,
        passwordChangedAt: changedAt,
        updatedAt: changedAt,
      });

      if (!updated) {
        return reply.code(500).send({ error: 'Failed to update password' });
      }

      // Sessions issued before the change no longer count; this one carries on
      // with a session issued now.
      await reissueSessionCookie(request, reply);

      return reply.code(200).send({ success: true });
    } catch (error) {
      logger.error('Change password error', { error });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });
  app.post('/auth/change-password', { config: authz.authenticated() }, changeOwnPassword);
  // The same operation under the account's own path, next to GET /auth/me (the Account page uses this pair).
  app.post('/auth/me/password', { config: authz.authenticated() }, changeOwnPassword);

  // Who the signed-in person is and what of it they can change themselves. Read from the account, so the role is
  // the one the account has now; GET /auth/session is the navigation payload and is not touched by this.
  app.get('/auth/me', { config: authz.authenticated() }, withApiRequestContext(async (request, reply) => {
    try {
      const session = getSessionContext(request);
      if (!session) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }

      const db = await getDatabase();
      const user = await db.findUserById(session.userId);
      if (!user || String(user.tenantId) !== String(session.tenantId)) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }

      return reply.code(200).send(describeAccount(user, session.userId));
    } catch (error) {
      logger.error('Account endpoint error', { error });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  // The one thing a person edits about themselves: their display name (an email is the administrators' to change).
  // An account of a directory keeps its name there. Audited as what it is, so the generic request row is skipped.
  app.patch('/auth/profile', { config: { ...authz.authenticated(), skipAuditOnSuccess: true } }, withApiRequestContext(async (request, reply) => {
    try {
      const session = getSessionContext(request);
      if (!session) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }

      let body: unknown;
      try {
        body = readJsonBody<unknown>(request);
      } catch {
        return reply.code(400).send({ error: 'The request body must be a JSON object', code: 'invalid_body' });
      }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        return reply.code(400).send({ error: 'The request body must be a JSON object', code: 'invalid_body' });
      }
      const input = body as Record<string, unknown>;
      const extraKeys = Object.keys(input).filter((key) => key !== 'name');
      if (extraKeys.length > 0 || input.name === undefined) {
        return reply.code(400).send({
          error: 'Only the name can be changed',
          code: 'invalid_body',
          details: extraKeys.map((field) => ({ field, message: 'Unknown field' })),
        });
      }
      const name = typeof input.name === 'string' ? input.name.trim() : '';
      if (name.length < MIN_PROFILE_NAME_LENGTH || name.length > MAX_PROFILE_NAME_LENGTH) {
        return reply.code(400).send({
          error: `name must be between ${MIN_PROFILE_NAME_LENGTH} and ${MAX_PROFILE_NAME_LENGTH} characters`,
          code: 'invalid_body',
          details: [{ field: 'name', message: `Between ${MIN_PROFILE_NAME_LENGTH} and ${MAX_PROFILE_NAME_LENGTH} characters` }],
        });
      }

      const limit = checkRateLimit(`profile-edit:${session.userId}`, PROFILE_EDIT_RATE_LIMIT);
      if (!limit.allowed) {
        sendRateLimitHeaders({ 'Retry-After': String(limit.retryAfterSeconds) }, reply);
        return reply.code(429).send({ error: 'Too many requests. Please try again shortly.', code: 'rate_limited' });
      }

      const db = await getDatabase();
      const user = await db.findUserById(session.userId);
      if (!user || String(user.tenantId) !== String(session.tenantId)) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }
      if (isDirectoryManaged(user)) {
        return reply.code(409).send({
          error: 'The name of this account is managed by your organization\'s directory',
          code: 'directory_managed',
        });
      }
      if (name === user.name) {
        return reply.code(200).send({ ...describeAccount(user, session.userId), changed: [] });
      }

      const updated = await db.updateUser(session.userId, { name });
      if (!updated) {
        return reply.code(500).send({ error: 'Failed to update the profile' });
      }
      recordPeopleAudit(
        { tenantDbName: session.tenantDbName, tenantId: session.tenantId },
        {
          type: 'user',
          userId: session.userId,
          email: session.userEmail,
          role: session.userRole,
          requestId: session.requestId,
          ipAddress: getClientIp(request),
          userAgent: typeof request.headers['user-agent'] === 'string' ? request.headers['user-agent'] : undefined,
          method: request.method.toUpperCase(),
          path: (request.raw.url ?? '').split('?')[0],
        },
        { event: 'user.profile.update', resourceType: 'user', resourceId: session.userId, metadata: { changedFields: ['name'], self: true } },
      );
      return reply.code(200).send({ ...describeAccount(updated, session.userId), changed: ['name'] });
    } catch (error) {
      logger.error('Update profile error', { error });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  app.post('/auth/forgot-password', { config: authz.public(), bodyLimit: PUBLIC_AUTH_BODY_LIMIT_BYTES }, async (request, reply) => {
    // Constant-time response: always wait at least this long before responding,
    // regardless of whether the email/tenant exists. Mitigates user enumeration via timing.
    const MIN_RESPONSE_MS = 250;
    const startedAt = Date.now();
    const successPayload = {
      message: 'If that email exists, a password reset link has been sent.',
    };
    const finishWithSuccess = async () => {
      const elapsed = Date.now() - startedAt;
      if (elapsed < MIN_RESPONSE_MS) {
        await new Promise((resolve) => setTimeout(resolve, MIN_RESPONSE_MS - elapsed));
      }
      return reply.code(200).send(successPayload);
    };

    try {
      const forgotFields = readStringFields(readJsonBody<unknown>(request), { email: MAX_EMAIL_LENGTH });
      if (!forgotFields) {
        return invalidBody(reply);
      }
      const { email } = forgotFields;

      if (!email) {
        return reply.code(400).send({ error: 'Email is required' });
      }

      const clientIp = getAuthzClientIp(request);
      const rl = await checkSharedRateLimit(
        clientRateLimitKey('forgot-password', clientIp),
        PASSWORD_RESET_RATE_LIMIT,
      );
      if (!rl.allowed) {
        reply.header('Retry-After', String(rl.retryAfterSeconds));
        return reply.code(429).send({
          error:
            'Too many password reset requests. Please try again later.',
        });
      }

      // Counted for every address, known or not, so the answer does not tell them apart.
      const accountRl = await checkSharedRateLimit(
        forgotPasswordAccountRateLimitKey(email.trim().toLowerCase()),
        FORGOT_PASSWORD_ACCOUNT_RATE_LIMIT,
      );
      if (!accountRl.allowed) {
        logger.info('Password reset request not mailed', { outcome: 'account_rate_limited' });
        return finishWithSuccess();
      }

      // The organizations come from the address, as on login: one message
      // carries a reset link for each organization the account belongs to.
      const db = await getDatabase();
      const secret = new TextEncoder().encode(getConfig().auth.jwtSecret);
      const organizations: Array<{ name: string; resetUrl: string }> = [];
      let recipient: IUser | null = null;

      for (const entry of await db.listTenantsForUser(email)) {
        const tenant = await db.findTenantById(entry.tenantId);
        if (!tenant) {
          continue;
        }

        const user = await runWithTenantScope(tenant.dbName, () => db.findUserByEmail(email));
        // A login-disabled (service) account has no password to reset: treat it
        // exactly like an unknown email — no token minted, no link mailed — so
        // the flow neither burns a reset token nor lets a user-chosen password
        // be planted on a no-login record. The same goes for an account its
        // directory (LDAP, SSO) signs in: its password is the directory's, and a
        // local one planted here would open a second door. The owner keeps a
        // password, so it can be reset (`signsInWithPassword`).
        if (!user || isUserLoginBlocked(user) || !signsInWithPassword(user)) {
          continue;
        }

        const resetToken = await new SignJWT({
          email: user.email,
          purpose: 'password-reset',
          slug: tenant.slug,
          sub: String(user._id),
        })
          .setProtectedHeader({ alg: 'HS256' })
          .setIssuedAt()
          .setExpirationTime(
            Math.floor(Date.now() / 1000) + RESET_TOKEN_EXPIRY_SECONDS,
          )
          .sign(secret);

        // Built from the configured app URL, never from Origin/Host: this endpoint is
        // unauthenticated, so a caller-supplied header would let an attacker have a
        // genuine reset token mailed to the victim pointing at a host they control.
        const resetUrl = `${getConfig().app.url}/reset-password?token=${resetToken}`;

        // Local development only: print the link, so a password can be reset
        // on a machine with no mail transport configured. Never in any other
        // environment — the token is a live credential for this account.
        if (getConfig().nodeEnv === 'development') {
          console.info(`\n[dev] Password reset link for ${user.email} (${tenant.slug}):\n${resetUrl}\n`);
        }

        organizations.push({ name: tenant.companyName, resetUrl });
        recipient ??= user;
      }

      if (!recipient) {
        return finishWithSuccess();
      }

      // Sent after the response: the time to answer must not depend on whether an account exists.
      const mailTo = recipient;
      fireAndForget('password-reset-email', async () => {
        const emailSent = await sendEmail(mailTo.email, 'password-reset', {
          expiryTime: '1 hour',
          name: mailTo.name,
          organizations,
        });
        if (!emailSent) {
          logger.warn('Password reset email failed to send', {
            userId: String(mailTo._id),
          });
        }
      });

      return finishWithSuccess();
    } catch (error) {
      logger.error('Forgot password error', { error });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });

  app.post('/auth/reset-password', { config: authz.public(), bodyLimit: PUBLIC_AUTH_BODY_LIMIT_BYTES }, async (request, reply) => {
    try {
      const clientIp = getAuthzClientIp(request);
      const rl = await checkSharedRateLimit(
        clientRateLimitKey('reset-password', clientIp),
        PASSWORD_RESET_RATE_LIMIT,
      );
      if (!rl.allowed) {
        reply.header('Retry-After', String(rl.retryAfterSeconds));
        return reply.code(429).send({
          error: 'Too many password reset attempts. Please try again later.',
        });
      }

      const resetFields = readStringFields(readJsonBody<unknown>(request), {
        token: MAX_TOKEN_LENGTH,
        newPassword: MAX_PASSWORD_LENGTH,
      });
      if (!resetFields) {
        return invalidBody(reply);
      }
      const { token, newPassword } = resetFields;

      if (!token || !newPassword) {
        return reply.code(400).send({
          error: 'Token and new password are required',
        });
      }

      const pwResult = validatePassword(newPassword);
      if (!pwResult.valid) {
        return reply.code(400).send({
          error: pwResult.errors.join('. '),
        });
      }

      const secret = new TextEncoder().encode(getConfig().auth.jwtSecret);
      let payload: {
        email?: string;
        purpose?: string;
        slug?: string;
        sub?: string;
        iat?: number;
      };

      try {
        const verified = await jwtVerify(token, secret, { algorithms: ['HS256'] });
        payload = verified.payload as typeof payload;
      } catch {
        return reply.code(400).send({
          error: 'Invalid or expired reset token',
        });
      }

      const isInvitation = payload.purpose === INVITATION_TOKEN_PURPOSE;
      if (
        (payload.purpose !== 'password-reset' && !isInvitation)
        || !payload.sub
        || !payload.slug
        || typeof payload.iat !== 'number'
      ) {
        return reply.code(400).send({ error: 'Invalid reset token' });
      }

      const db = await getDatabase();
      const tenant = await db.findTenantBySlug(payload.slug);
      if (!tenant) {
        return reply.code(400).send({ error: 'Invalid reset token' });
      }

      return await runWithTenantScope(tenant.dbName, async () => {
        const user = await db.findUserById(payload.sub!);
        // Same generic answer as an invalid token for a login-disabled account:
        // a token minted before `canLogin` was turned off must not be able to
        // set a password on a record that is never supposed to log in. A
        // disabled account is rejected the same way, and so is an account its
        // directory signs in (a token minted before it was linked to SSO or LDAP),
        // the owner excepted (`signsInWithPassword`).
        if (
          !user
          || isUserLoginBlocked(user)
          || !signsInWithPassword(user)
          || (isInvitation && (
            !user.invitedBy
            || user.inviteAcceptedAt
            || payload.email !== user.email
          ))
        ) {
          return reply.code(400).send({ error: 'Invalid reset token' });
        }

        // Single-use enforcement: token must have been issued AFTER the last
        // password change. Any prior reset (or password change) invalidates
        // every reset token that was outstanding before it.
        const lastChangedAtMs = user.passwordChangedAt?.getTime() ?? 0;
        const tokenIatMs = payload.iat! * 1000;
        if (lastChangedAtMs && tokenIatMs <= lastChangedAtMs) {
          return reply.code(400).send({
            error: 'Reset token has already been used or is no longer valid',
          });
        }

        const changedAt = new Date();
        const hashedPassword = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
        const updated = await db.updateUser(payload.sub!, {
          ...(isInvitation ? { inviteAcceptedAt: changedAt } : {}),
          mustChangePassword: false,
          password: hashedPassword,
          passwordChangedAt: changedAt,
          updatedAt: changedAt,
        });

        if (!updated) {
          return reply.code(500).send({
            error: 'Failed to reset password',
          });
        }

        logger.info('Password reset successful', { userId: payload.sub });
        return reply.code(200).send({
          message: 'Password has been reset successfully',
        });
      });
    } catch (error) {
      logger.error('Reset password error', { error });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });
};
