import { Router, Request, Response } from 'express'
import rateLimit from 'express-rate-limit'
import { clientIpFromNodeRequest } from '@/lib/security/client-ip'
import { prisma } from '@/lib/db'
import { workspaceRawClient } from '@/lib/data-plane/regional'
import { hashPassword } from '@/lib/auth/password'
import { checkEndUserPassword, endUserPasswordWriter, replaceImportedPasswordHash, startPasswordCheckTimer } from '@/lib/auth/end-user-password'
import { executeWithUserContext } from '@/lib/services/workspace-rls'
import { ensureAuthUsersTable, buildUserInsert, AuthNotProvisionedError, resolveEndUserByEmail } from '@/lib/services/end-user-auth-table'
import { isCheckAccountAddress } from '@/lib/services/check-accounts'
import { sanitizeDiagnostic } from '@/lib/errors/diagnostic-sanitize'
import { sendError, sendSuccess, ErrorCodes } from '../lib/response'
import {
  refreshEndUserToken,
  logoutEndUser,
  parseLogoutScope,
  listEndUserSessions,
  revokeEndUserSession,
  currentEndUser,
  forgotEndUserPassword,
  resetEndUserPassword,
  requestEmailVerification,
  addEmailVerifiedColumn,
  verifyEndUserEmail,
  requestMagicLink,
  verifyMagicLink,
  VERIFY_BEFORE_SIGN_IN_MESSAGE,
  PASSWORD_RESET_SENT_MESSAGE,
  type AuthFlowResult,
} from '@/lib/services/end-user-auth-flows'
import {
  adminCreateUser,
  adminDeleteUser,
  adminGetUser,
  adminListUserSessions,
  adminListUsers,
  adminRevokeUserSessions,
  adminUpdateUser,
  SERVICE_ROLE_REQUIRED_CODE,
  SERVICE_ROLE_REQUIRED_MESSAGE,
  type AdminContext,
} from '@/lib/services/end-user-admin'
import { checkCapability, v1AuthMiddleware } from '../lib/auth'
import { requestEmailCode, throttleEmailSignIn, verifyEmailCode } from '@/lib/services/end-user-email-codes'
import { codeLinkPage, submitCodeLink } from '@/lib/services/end-user-code-link-page'
import { getAuthEmailContext } from '@/lib/services/end-user-auth-email'
import { startSessionFor } from '@/lib/auth/end-user-session'
import { SIGNUP_CLOSED_CODE, SIGNUP_CLOSED_MESSAGE, signUpsAllowed } from '@/lib/services/end-user-signup-policy'
import { z } from 'zod'
import { signInSchema, signUpSchema } from '@/lib/api/v1/schemas'
import { describeIssues, plainErrorMap } from '@/lib/validation/plain-issues'
import { JWTSecretManager, resolveJwtSecret } from '@/lib/services/jwtSecretManager'
import { asyncRoute } from '../lib/async-route'
import { sentEndUserToken } from '@/lib/security/end-user-bearer'
import { touchProjectActivity } from '@/lib/projects/activity'
import { emitEndUserCreated } from '@/lib/services/end-user-auth-events'
import { canAcceptNewEndUser, trackEndUserActive } from '@/lib/quota/kernel'
import {
  resolveAuthEnvironment,
  SKIPPED_ON_BRANCH_SIGNUP,
  type AuthEnvironment,
} from '@/lib/branches/auth-environment'
import { ENVIRONMENT_HEADER, environmentHeaderValue } from '@/lib/branches/key-scope'
import { admitSigninAttempt, admitSigninRequest } from '@/lib/security/end-user-signin-limit'
import { admitExistenceCheck, admitSignupRequest } from '@/lib/security/end-user-signup-limit'
import { carriesInternalToken, isPlatformProbe } from '@/lib/security/platform-probe'
import { throttleDecision } from '@/lib/security/rate-limit-decision'
import { AUTH_LIMITS, consume, endUserResetKey, type RateLimitResult } from '@/lib/security/auth-rate-limit'
import { platformLimiterStore } from '@/lib/security/shared-key-rate'
import {
  RESET_PAGE_HEADERS,
  resetPasswordPage,
  submitResetPasswordForm,
  throttledResetPage,
  type ResetPage,
} from '@/lib/services/end-user-reset-page'

const router = Router()

/** The answer to a sign-up with the address of one of Backenly's own check accounts. */
const RESERVED_ADDRESS = 'This email address is reserved. Sign up with another one.'

/**
 * A throttled end-user auth request, answered exactly as the Next routes answer
 * it: 429 RATE_LIMITED, the documented code, for a budget that ran out, 503
 * when the limiter's store cannot be reached.
 */
function sendThrottled(res: Response, result: RateLimitResult) {
  const d = throttleDecision(result, 'RATE_LIMITED')
  res.set(d.headers)
  sendError(res, d.code, d.message, d.status)
}

/**
 * The environment this request's key chose, production or its preview branch,
 * with the response header saying which; or null once the refusal is sent.
 * See lib/branches/auth-environment.ts.
 */
async function authEnvironment(req: Request, res: Response): Promise<AuthEnvironment | null> {
  const result = await resolveAuthEnvironment(
    req.params.projectId,
    { get: (name: string) => req.get(name) },
    new URL(req.originalUrl, 'http://runtime.internal'),
  )
  if (!result.env) {
    res.status(result.refusal!.status).json(result.refusal!.body)
    return null
  }
  res.setHeader(ENVIRONMENT_HEADER, environmentHeaderValue(result.env.branch?.name))
  return result.env
}

// End-user passwords must be at least 8 chars. Project owners can opt into
// stricter rules via their auth config; this is the floor that the runtime
// enforces regardless of project config. The schemas and their words are the
// web tier's own (lib/api/v1/schemas.ts), so a body is refused the same way here.

// Every throttle here uses the same policies, keys and store as the Next
// routes of the same paths (lib/security/auth-rate-limit.ts and the end-user
// sign-up and sign-in limits), so the two implementations of one endpoint
// cannot hold two different limits. The emailed flows (recovery, verification,
// magic links) used to count in this process's memory, ten an hour, against
// Next's five per fifteen minutes in the shared store. The address is the one
// lib/security/client-ip.ts resolves.
function ipFrom(req: Request): string {
  return clientIpFromNodeRequest(req) ?? 'unknown'
}

/** One of the shared budgets: false once the refusal is sent. */
async function admitted(res: Response, key: string, policy: { limit: number; windowMs: number }): Promise<boolean> {
  const result = await consume(key, policy.limit, policy.windowMs)
  if (result.allowed) return true
  sendThrottled(res, result)
  return false
}

/**
 * POST /api/v1/:projectId/auth/signup  (also /auth/register)
 * Register an end user in workspace_{projectId}.users, or in the preview
 * branch's `users` when the request presents that branch's key.
 */
async function handleSignUp(req: Request, res: Response) {
  const { projectId } = req.params

  // Every attempt counts against the address's cap, before any DB lookup.
  // Backenly's own contract probe is not counted, exactly as on the Next route:
  // it needs the signed internal-traffic token AND the address of one of
  // Backenly's own check accounts (lib/security/platform-probe.ts).
  const ip = ipFrom(req)
  const bodyEmail = (req.body as { email?: unknown })?.email
  const probe = isPlatformProbe({ headers: { get: (name: string) => req.get(name) ?? null } }, bodyEmail)
  // The probe's sign-ups are Backenly's own checks: they do not use the
  // project's monthly active users or trip its cap, and need no verified
  // address. Every other sign-up does, whatever its address.
  const isInternalTest = probe
  if (!probe) {
    const limit = await admitSignupRequest(projectId, ip)
    if (!limit.allowed) {
      sendThrottled(res, limit)
      return
    }
  }

  try {
    const project = await prisma.project.findUnique({ where: { id: projectId } })
    if (!project) {
      sendError(res, ErrorCodes.NOT_FOUND, 'Project not found', 404)
      return
    }
    const env = await authEnvironment(req, res)
    if (!env) return

    const parsed = signUpSchema.safeParse(req.body, { errorMap: plainErrorMap })
    if (!parsed.success) {
      const refused = describeIssues(parsed.error)
      sendError(res, ErrorCodes.VALIDATION_ERROR, refused.message, 400, { fields: refused.fields })
      return
    }

    // A project whose team creates its accounts (lib/services/end-user-signup-policy.ts):
    // the same refusal for every address, before anything looks one up, so it
    // says nothing about which addresses have accounts. Backenly's signed
    // probe still signs up its check accounts, or the contract sweep would
    // report the refusal as the project's sign-up being down.
    if (!probe && !(await signUpsAllowed(projectId))) {
      sendError(res, SIGNUP_CLOSED_CODE, SIGNUP_CLOSED_MESSAGE, 403)
      return
    }

    // Built-in auth works out of the box: the signing secret is provisioned
    // lazily on the first signup, exactly like the users table below. Before
    // this, a fresh project 503'd here ("Authentication is not configured")
    // even though the APIs page advertises /auth/signup as live.
    let signingSecret: string
    if (project.jwtSecret && project.jwtSecret.length >= 32) {
      signingSecret = resolveJwtSecret(project.jwtSecret)
    } else {
      try {
        signingSecret = await JWTSecretManager.getOrCreateSecret(projectId)
      } catch (err: any) {
        console.error('[Auth] jwtSecret provisioning failed:', err?.message ?? 'unknown')
        sendError(res, ErrorCodes.INTERNAL_ERROR, 'Authentication is not configured for this project.', 503)
        return
      }
    }

    const { email, password, name } = parsed.data

    // The addresses of Backenly's own check accounts are signed up by its
    // signed probe only (lib/services/check-accounts.ts).
    if (isCheckAccountAddress(email) && !probe) {
      sendError(res, ErrorCodes.VALIDATION_ERROR, RESERVED_ADDRESS, 400, { fields: { email: [RESERVED_ADDRESS] } })
      return
    }

    // Guarantee the users table satisfies the auth contract before we touch
    // it — creates it when missing, self-heals a drifted one (e.g. an
    // AI-generated `users` table with no `role` column). This is what
    // previously failed signup with `column "role" does not exist`.
    // On a preview branch it is the branch's own `users` table.
    const schema = await ensureAuthUsersTable(projectId, { email }, env.schemaName)
    const schemaName = schema.schemaName

    // Service-role: workspace users tables may have FORCE ROW LEVEL SECURITY.
    // Anonymous signups need the service-role bypass; without it, both the
    // SELECT-existing and the INSERT below hit PG 42501.
    //
    // The answer is the existence oracle, so it is budgeted before it is looked
    // up, and given back when the address turns out to be free.
    const check = probe ? null : await admitExistenceCheck(projectId, ip)
    if (check?.denied) {
      sendThrottled(res, check.denied)
      return
    }
    const existing = await executeWithUserContext<any>(
      projectId,
      '',
      true,
      // Whatever its capitals: an account made before addresses were stored
      // lowercased may hold `Ana@…`, and this sign-up's `ana@…` is the same address.
      `SELECT id FROM "${schemaName}"."users" WHERE lower(email) = lower($1) LIMIT 1`,
      [email],
    )
    if (existing.length > 0) {
      sendError(res, ErrorCodes.CONFLICT, 'An account with this email already exists', 409)
      return
    }
    await check?.addressFree()

    // The account's MAU cap, as on the Next signup route: only a NEW end user
    // is refused, existing users keep working. This route serves signups on
    // the single-box layout, and skipping the check here made the cap depend
    // on which process happened to answer. A preview branch's test users are
    // not the month's active users, so they neither count nor get capped.
    if (!isInternalTest && !env.branch) {
      const mau = await canAcceptNewEndUser(projectId)
      if (!mau.allowed) {
        sendError(res, ErrorCodes.FORBIDDEN, mau.message ?? 'Sign-ups are temporarily unavailable for this app.', 403)
        return
      }
    }

    // Email verification is the project's choice, exactly as on the Next
    // signup route: off by default, and where it is on and the column is still
    // missing, the column goes in BEFORE the insert as a governed change (see
    // addEmailVerifiedColumn). Never on a preview branch: the emailed link
    // carries no key, so it could not say which branch it belongs to
    // (SKIPPED_ON_BRANCH_SIGNUP).
    const requireVerification =
      !isInternalTest && !env.branch && (await getAuthEmailContext(projectId)).requireEmailVerification
    if (requireVerification) await addEmailVerifiedColumn(projectId, schemaName)

    const hashedPassword = await hashPassword(password)
    const displayName = name || email.split('@')[0]

    // INSERT column list AND RETURNING clause are both built from the live
    // schema — a column the table does not have is never referenced.
    const plan = await buildUserInsert(schema, {
      id: crypto.randomUUID(),
      email,
      name: displayName,
      username: email.split('@')[0],
      password: hashedPassword,
      password_hash: hashedPassword,
      // Verified unless the project requires it, as on the Next route.
      email_verified: !requireVerification,
    })

    // Service-role INSERT — see comment on `existing` SELECT above.
    const created = await executeWithUserContext<any>(projectId, '', true, plan.sql, plan.values)
    const user = created[0]

    // A session of its own, as every sign-in starts one (lib/auth/end-user-sessions.ts),
    // except while sign-in requires a verified email: then the person verifies
    // from the emailed link and signs in, as on the Next route. A branch
    // session is signed with the branch's own secret, so it cannot be
    // presented to production (lib/branches/auth-environment.ts).
    const session = requireVerification
      ? null
      : await startSessionFor({
          projectId,
          env,
          projectSecret: signingSecret,
          user: { id: user.id, email: user.email, role: user.role },
          method: 'password',
          userAgent: req.get('user-agent') ?? null,
          ip: ipFrom(req),
        })

    // Production side effects. None of them runs for a preview branch, whose
    // response lists what it skipped: functions and webhooks are production
    // code and endpoints, and the active-user count is the bill.
    if (!env.branch) {
      // A new end user is active this month (MAU; never blocks). The Next.js
      // signup route always did this; this one, which serves single-box
      // installs, did not.
      trackEndUserActive(projectId, String(user.id), user.email, { platformProbe: probe }).catch(() => {})

      // auth.user.created and on_signup functions (#599), through the emitter
      // the Next route also uses. The probe's own accounts are skipped there.
      void emitEndUserCreated(projectId, user, { platformProbe: probe })
    }

    // Non-blocking: the branded verification email (24h token), only where the
    // project requires verification. This used to go to every new user of every
    // project, which sent an unasked-for "verify your email" and added the
    // column to tables that never wanted it. Signup never waits on SMTP;
    // sign-in enforces. Reserved verifier accounts are excluded above.
    if (requireVerification) {
      requestEmailVerification(projectId, email).catch(
        (err: any) => console.warn('[EmailVerification] signup send failed (non-fatal):', err?.message)
      )
    }

    // An end user signing up is the backend being used.
    void touchProjectActivity(projectId)
    res.status(201).json({
      data: session
        ? { user, token: session.token, ...(env.branch ? { skippedOnBranch: SKIPPED_ON_BRANCH_SIGNUP } : {}) }
        : { user, token: null, emailVerificationRequired: true, message: VERIFY_BEFORE_SIGN_IN_MESSAGE },
    })
  } catch (error: any) {
    if (error instanceof AuthNotProvisionedError) {
      sendError(res, error.code, error.message, 503)
      return
    }
    console.error('Signup error:', error)
    // Never leak Prisma / Postgres internals to the end user's app.
    const safe = sanitizeDiagnostic(error)
    sendError(
      res,
      ErrorCodes.INTERNAL_ERROR,
      safe ? `Could not create the account — ${safe}` : 'Could not create the account.',
      500,
    )
  }
}

/**
 * POST /api/v1/:projectId/auth/signin  (also /auth/login)
 * Authenticate an end user from workspace_{projectId}.users, or from the
 * preview branch's `users` when the request presents that branch's key.
 */
async function handleSignIn(req: Request, res: Response) {
  const { projectId } = req.params

  // The all-attempts ceiling, before any lookup. The failure budgets follow
  // once the body names the account.
  const ip = ipFrom(req)
  const source = await admitSigninRequest(projectId, ip)
  if (!source.allowed) {
    sendThrottled(res, source)
    return
  }

  try {
    const project = await prisma.project.findUnique({ where: { id: projectId } })
    if (!project) {
      sendError(res, ErrorCodes.NOT_FOUND, 'Project not found', 404)
      return
    }

    const env = await authEnvironment(req, res)
    if (!env) return

    const parsed = signInSchema.safeParse(req.body, { errorMap: plainErrorMap })
    if (!parsed.success) {
      const refused = describeIssues(parsed.error)
      sendError(res, ErrorCodes.VALIDATION_ERROR, refused.message, 400, { fields: refused.fields })
      return
    }

    const { email, password } = parsed.data
    const schemaName = env.schemaName

    // Failed attempts per address and per account, spent now and refunded
    // once the password proves correct.
    const attempt = await admitSigninAttempt(projectId, ip, email)
    if (attempt.denied) {
      sendThrottled(res, attempt.denied)
      return
    }

    // The users table is in the project's database, in its region. Asked of
    // any other database it would not exist, and sign-in would answer that
    // authentication is not enabled.
    const db = await workspaceRawClient(projectId)
    const tableCheck = await db.$queryRawUnsafe<{ exists: boolean }[]>(
      `SELECT EXISTS (
        SELECT 1 FROM information_schema.tables
        WHERE table_schema = $1 AND table_name = 'users'
      ) AS exists`,
      schemaName
    )
    if (!tableCheck[0]?.exists) {
      sendError(res, ErrorCodes.NOT_FOUND, 'Authentication is not enabled for this project.', 404)
      return
    }

    // Service-role: same RLS bypass rationale as signup — the caller is
    // unauthenticated at this point (we are issuing the JWT), so no
    // app.current_user_id exists yet. Without the bypass, the SELECT below
    // returns zero rows on a users table with own_rows RLS, producing a
    // misleading "Invalid email or password" for an account that exists.
    //
    // SELECT * — schema-tolerant. The AI may generate users tables with any
    // combination of `password` vs `password_hash`, with or without
    // `is_blocked`, `role`, etc. A hardcoded column list breaks signin the
    // moment a column doesn't exist (PG 42703 → 500 → "Failed to
    // authenticate user", but the real cause is schema mismatch, not bad
    // credentials).
    //
    // The account stored with exactly the spelling typed wins; otherwise the
    // one whose address differs from it only in capitals, as on the Next route.
    const { user } = await resolveEndUserByEmail<any>(projectId, schemaName, email, '*')
    const storedHash: string | undefined = user ? (user.password ?? user.password_hash) : undefined

    // Both paths cost the same, as on the Next route. An unknown address used
    // to answer at once while a real one paid for a bcrypt comparison first: the
    // same message, and a measurable difference in time. So an absent user is
    // compared against a decoy hash at the product's cost factor, which cannot
    // match; only the work is wanted. A hash an import brought (Firebase's
    // scrypt) is accepted here too, once: lib/auth/end-user-password.ts. The
    // paths still do different work, so every failure is held to the same
    // moment after the check began, as on the Next route.
    const checkTimer = startPasswordCheckTimer()
    const check = await checkEndUserPassword(password, storedHash)
    if (!check.valid) {
      await checkTimer.failed()
      sendError(res, ErrorCodes.UNAUTHORIZED, 'Invalid email or password', 401)
      return
    }

    // The password is right, so this attempt was not a guess.
    await attempt.credentialsVerified()

    // An imported hash is replaced with Backenly's bcrypt now that the password
    // is known. A failure leaves the imported hash, which still works next time.
    if (check.rehash && storedHash) {
      const passwordColumn = user.password != null ? 'password' : 'password_hash'
      await replaceImportedPasswordHash(password, storedHash, endUserPasswordWriter(projectId, schemaName, passwordColumn, user.email))
        .catch((e) => console.warn('[signin] could not replace an imported password hash:', e?.message ?? 'unknown'))
    }

    // Suspension is disclosed only to someone who proved the password. It was
    // checked first, so any address with a junk password answered 403 for a
    // suspended account and 401 for the rest: enumeration, and moderation state,
    // with no credential at all.
    if (user.is_blocked === true) {
      sendError(res, ErrorCodes.FORBIDDEN, 'This account has been suspended.', 403)
      return
    }

    // Email-verification gate — opt-in via ProjectAuthConfig. Only blocks when
    // the column exists AND is explicitly false, so legacy users tables
    // without the column are unaffected. Not on a preview branch, which cannot
    // send the verification email whose link would lift it.
    if (user.email_verified === false && !env.branch) {
      const emailCtx = await getAuthEmailContext(projectId)
      if (emailCtx.requireEmailVerification) {
        sendError(
          res,
          ErrorCodes.FORBIDDEN,
          'Please verify your email before signing in. Check your inbox for the verification link.',
          403,
          { reason: 'EMAIL_NOT_VERIFIED' },
        )
        return
      }
    }

    if (!project.jwtSecret || project.jwtSecret.length < 32) {
      sendError(res, ErrorCodes.NOT_FOUND, 'Authentication is not configured for this project.', 503)
      return
    }
    // A new session every time: its sign-in time is what "signed in within the
    // last N minutes" rules read, so a sign-in never reuses one.
    const { token } = await startSessionFor({
      projectId,
      env,
      projectSecret: resolveJwtSecret(project.jwtSecret),
      user: { id: user.id, email: user.email, role: user.role },
      method: 'password',
      userAgent: req.get('user-agent') ?? null,
      ip: ipFrom(req),
    })
    // Only a SUCCESSFUL sign-in counts: failed attempts are not use, and
    // counting them would let a credential-stuffing bot keep a project awake.
    void touchProjectActivity(projectId)
    if (!env.branch) {
      const probe = isPlatformProbe({ headers: { get: (name: string) => req.get(name) ?? null } }, user.email)
      trackEndUserActive(projectId, String(user.id), user.email, { platformProbe: probe }).catch(() => {})
    }
    sendSuccess(res, { user: { id: user.id, email: user.email, name: user.name }, token })
  } catch (error: any) {
    console.error('Signin error:', error?.message ?? 'unknown')
    sendError(res, ErrorCodes.INTERNAL_ERROR, 'Failed to authenticate user', 500)
  }
}

// ── Session lifecycle flows (shared kernel) ──────────────────────────────────
// refresh-token / logout / forgot-password / reset-password live in
// lib/services/end-user-auth-flows.ts, shared with the Next.js dev routes.
// These MUST be mounted here: nginx routes all of /api/v1/ to this Express
// server in production, and the dynamic catch-all hard-404s auth paths — so
// before these handlers existed, all four endpoints were dead in prod while
// the API Builder advertised them.

/** Extract a bearer token from Authorization header or JSON body. */
function tokenFrom(req: Request, bodyKeys: string[] = ['token']): string | null {
  const authHeader = req.headers['authorization'] as string | undefined
  if (authHeader?.startsWith('Bearer ')) return authHeader.substring(7)
  for (const k of bodyKeys) {
    const v = req.body?.[k]
    if (typeof v === 'string' && v) return v
  }
  return null
}

async function handleRefreshToken(req: Request, res: Response) {
  const env = await authEnvironment(req, res)
  if (!env) return
  const result = await refreshEndUserToken(
    req.params.projectId,
    tokenFrom(req, ['token', 'refreshToken']),
    env,
  )
  res.status(result.status).json(result.body)
}

async function handleLogout(req: Request, res: Response) {
  const env = await authEnvironment(req, res)
  if (!env) return
  // Supabase's scopes: local (this session, the default), others, global.
  const scope = parseLogoutScope(req.body?.scope ?? req.query?.scope)
  if (!scope) {
    sendError(res, ErrorCodes.VALIDATION_ERROR, 'scope must be "local", "others" or "global".', 400)
    return
  }
  const result = await logoutEndUser(
    req.params.projectId,
    // Wherever the client put it, as on the Next route (sentEndUserToken).
    sentEndUserToken({ authorization: req.get('authorization'), bodyToken: req.body?.token, userTokenHeader: req.get('x-user-token') }),
    env,
    { carriesProbeToken: carriesInternalToken({ headers: { get: (name: string) => req.get(name) ?? null } }) },
    scope,
  )
  res.status(result.status).json(result.body)
}

/**
 * The signed-in user's token on the sessions routes: `Authorization: Bearer`,
 * or `X-User-Token` as the SDK sends it on every request after sign-in, and as
 * the Next.js routes of the same paths read it.
 */
function userTokenFrom(req: Request): string | null {
  const bearer = tokenFrom(req, [])
  if (bearer) return bearer
  const header = req.get('x-user-token')
  return header && header.trim() ? header.trim() : null
}

/** GET /auth/sessions: the signed-in user's live sessions, this one marked. */
async function handleListSessions(req: Request, res: Response) {
  const env = await authEnvironment(req, res)
  if (!env) return
  const result = await listEndUserSessions(req.params.projectId, userTokenFrom(req), env)
  res.status(result.status).json(result.body)
}

/** DELETE /auth/sessions/:sessionId: sign out one of the signed-in user's own sessions. */
async function handleRevokeSession(req: Request, res: Response) {
  const env = await authEnvironment(req, res)
  if (!env) return
  const result = await revokeEndUserSession(req.params.projectId, userTokenFrom(req), req.params.sessionId, env)
  res.status(result.status).json(result.body)
}

/**
 * Reads of /auth/me from one address, per project (AUTH_LIMITS.endUserMe), in
 * the platform's shared store so every runtime process counts the same
 * window. The address is lib/security/client-ip.ts's, never req.ip.
 */
const meReadsFromAnAddress = rateLimit({
  windowMs: AUTH_LIMITS.endUserMe.ip.windowMs,
  limit: AUTH_LIMITS.endUserMe.ip.limit,
  keyGenerator: (req) => `end-user-me:${req.params.projectId}:${ipFrom(req)}`,
  store: platformLimiterStore(AUTH_LIMITS.endUserMe.ip.limit, AUTH_LIMITS.endUserMe.ip.windowMs),
  standardHeaders: false,
  legacyHeaders: false,
  validate: { ip: false, trustProxy: false, xForwardedForHeader: false },
  handler: (req, res) => {
    const resetAt = (req as Request & { rateLimit?: { resetTime?: Date } }).rateLimit?.resetTime?.getTime()
      ?? Date.now() + AUTH_LIMITS.endUserMe.ip.windowMs
    sendThrottled(res, {
      allowed: false,
      outcome: 'limit_exceeded',
      remaining: 0,
      resetAt,
      retryAfter: Math.max(1, Math.ceil((resetAt - Date.now()) / 1000)),
    })
  },
})

/**
 * GET /api/v1/:projectId/auth/me
 * The signed-in end user. The token is read from Authorization (Bearer) or
 * X-User-Token, the header the SDK sends it in. Mounted before the OAuth
 * router, whose /auth/:provider used to answer this path with a 404.
 */
async function handleMe(req: Request, res: Response) {
  const env = await authEnvironment(req, res)
  if (!env) return
  const header = req.headers['x-user-token']
  const token = tokenFrom(req) ?? (typeof header === 'string' && header ? header : null)
  const result = await currentEndUser(req.params.projectId, token, env)
  res.status(result.status).json(result.body)
}

async function handleForgotPassword(req: Request, res: Response) {
  const { projectId } = req.params
  // IP rate limit — this endpoint can trigger emails, so it needs its own
  // brake against abuse (same pattern as signup/signin above).
  const ip = ipFrom(req)
  if (!(await admitted(res, `v1:endUserRecover:${projectId}:${ip}`, AUTH_LIMITS.endUserRecover.ip))) return
  // And per TARGET address, as on the Next route: past it, the answer every
  // address gets, and nothing is sent.
  const target = await consume(
    `v1:endUserRecover:target:${projectId}:${String(req.body?.email ?? '').trim().toLowerCase()}`,
    AUTH_LIMITS.endUserRecover.ip.limit,
    AUTH_LIMITS.endUserRecover.ip.windowMs,
  )
  if (!target.allowed) {
    res.status(200).json({ data: { message: PASSWORD_RESET_SENT_MESSAGE } })
    return
  }
  const result = await forgotEndUserPassword(projectId, req.body?.email)
  res.status(result.status).json(result.body)
}

async function handleResetPassword(req: Request, res: Response) {
  // Its own budget, as on the Next route (endUserResetKey); this route had none.
  if (!(await admitted(res, endUserResetKey(req.params.projectId, ipFrom(req)), AUTH_LIMITS.endUserRecover.ip))) return
  const result = await resetEndUserPassword(
    req.params.projectId,
    req.body?.token,
    req.body?.password,
  )
  res.status(result.status).json(result.body)
}

function sendResetPage(res: Response, page: ResetPage) {
  res.status(page.status).set(RESET_PAGE_HEADERS).type('html').send(page.html)
}

/**
 * GET /auth/reset?token=… — where a reset email links when the project has no
 * App URL: Backenly's own reset form (lib/services/end-user-reset-page.ts).
 * Opening it never spends the link.
 */
async function handleResetPage(req: Request, res: Response) {
  sendResetPage(res, await resetPasswordPage(req.params.projectId, req.query.token))
}

/**
 * POST /auth/reset — the hosted form's submission. Limited per address from
 * the same budget as POST /auth/reset-password, so the form is not a way
 * around it.
 */
async function handleResetForm(req: Request, res: Response) {
  const { projectId } = req.params
  const limit = await consume(
    endUserResetKey(projectId, ipFrom(req)),
    AUTH_LIMITS.endUserRecover.ip.limit,
    AUTH_LIMITS.endUserRecover.ip.windowMs,
  )
  if (!limit.allowed) {
    const d = throttleDecision(limit)
    res.set(d.headers)
    sendResetPage(res, await throttledResetPage(projectId, d.status, limit.retryAfter))
    return
  }
  sendResetPage(res, await submitResetPasswordForm(projectId, req.body ?? {}))
}

// ── Email verification + magic links ─────────────────────────────────────────

async function handleVerifyEmail(req: Request, res: Response) {
  const result = await verifyEndUserEmail(req.params.projectId, req.body?.token)
  res.status(result.status).json(result.body)
}

async function handleResendVerification(req: Request, res: Response) {
  const { projectId } = req.params
  const ip = ipFrom(req)
  if (!(await admitted(res, `v1:endUserResendVerify:${projectId}:${ip}`, AUTH_LIMITS.endUserRecover.ip))) return
  // And per TARGET address, as on the Next route: past it the flow answers as
  // it answers any address (verification off included) and sends nothing.
  const target = await consume(
    `v1:endUserResendVerify:target:${projectId}:${String(req.body?.email ?? '').trim().toLowerCase().slice(0, 320)}`,
    AUTH_LIMITS.endUserRecover.ip.limit,
    AUTH_LIMITS.endUserRecover.ip.windowMs,
  )
  const result = await requestEmailVerification(projectId, req.body?.email, { throttled: !target.allowed })
  res.status(result.status).json(result.body)
}

async function handleMagicLinkRequest(req: Request, res: Response) {
  const { projectId } = req.params
  const ip = ipFrom(req)
  if (!(await admitted(res, `v1:endUserMagicLink:${projectId}:${ip}`, AUTH_LIMITS.endUserRecover.ip))) return
  // And per TARGET address, with the code request's numbers
  // (lib/services/end-user-email-codes.ts). Answered as a sent link, so the
  // limit says nothing about whether the address has an account.
  const target = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase().slice(0, 320) : ''
  if (target && (await throttleEmailSignIn(projectId, target, ip, 'link'))) {
    res.status(200).json({ data: { message: 'If that email is valid, a sign-in link has been sent.' } })
    return
  }
  const result = await requestMagicLink(projectId, req.body?.email)
  res.status(result.status).json(result.body)
}

/** POST /auth/otp: email a six-digit sign-in code and its link (lib/services/end-user-email-codes.ts). */
async function handleEmailCodeRequest(req: Request, res: Response) {
  const env = await authEnvironment(req, res)
  if (!env) return
  const result = await requestEmailCode(
    req.params.projectId,
    { email: req.body?.email, createUser: req.body?.createUser },
    { ip: ipFrom(req), env },
  )
  if (result.throttled) {
    sendThrottled(res, result.throttled)
    return
  }
  res.status(result.status).json(result.body)
}

/** POST /auth/otp/verify: sign in with the emailed code; one neutral 400 for every failure. */
async function handleEmailCodeVerify(req: Request, res: Response) {
  const env = await authEnvironment(req, res)
  if (!env) return
  const result = await verifyEmailCode(
    req.params.projectId,
    // `token` is Supabase's name for the code in verifyOtp.
    { email: req.body?.email, code: req.body?.code ?? req.body?.token },
    { ip: ipFrom(req), env, userAgent: req.get('user-agent') ?? null },
  )
  if (result.throttled) {
    sendThrottled(res, result.throttled)
    return
  }
  res.status(result.status).json(result.body)
}

/** GET /auth/otp/link?token=…: the code email's link asks before it signs in (lib/services/end-user-code-link-page.ts). */
async function handleCodeLinkPage(req: Request, res: Response) {
  const page = await codeLinkPage(req.params.projectId, req.query.token)
  res.set(page.headers)
  res.status(page.status).type('html').send(page.html)
}

/** POST /auth/otp/link: sign in on this device, then back to the app. */
async function handleCodeLinkSubmit(req: Request, res: Response) {
  const page = await submitCodeLink(req.params.projectId, (req.body ?? {}) as Record<string, unknown>, {
    ip: ipFrom(req),
    userAgent: req.get('user-agent') ?? null,
  })
  res.set(page.headers)
  if (page.redirect) {
    res.redirect(303, page.redirect)
    return
  }
  res.status(page.status).type('html').send(page.html)
}

async function handleMagicLinkVerify(req: Request, res: Response) {
  const result = await verifyMagicLink(req.params.projectId, req.body?.token)
  res.status(result.status).json(result.body)
}

/** Minimal hosted page for emailed links — works with zero developer setup. */
function hostedPage(title: string, message: string, appUrl: string | null, appName: string): string {
  const esc = (t: string) =>
    t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
  const back = appUrl
    ? `<a href="${esc(appUrl)}" style="display:inline-block;margin-top:20px;background:#8b5cf6;color:#fff;font-weight:700;text-decoration:none;padding:12px 28px;border-radius:12px;">Back to ${esc(appName)}</a>`
    : ''
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title></head>
<body style="margin:0;background:#0e0f13;color:#f0f0f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;">
<div style="max-width:420px;padding:40px 32px;text-align:center;">
<p style="color:#8b5cf6;font-weight:700;font-size:13px;letter-spacing:.08em;text-transform:uppercase;margin:0 0 16px;">${esc(appName)}</p>
<h1 style="font-size:22px;font-weight:800;margin:0 0 12px;">${esc(title)}</h1>
<p style="color:#9ca3af;font-size:15px;margin:0;">${esc(message)}</p>
${back}
</div></body></html>`
}

/**
 * GET /auth/verify-email?token=… — the target of the emailed verification
 * link. Completes server-side and shows a confirmation page, so verification
 * works even when the developer has built nothing.
 */
async function handleVerifyEmailPage(req: Request, res: Response) {
  const { projectId } = req.params
  const token = typeof req.query.token === 'string' ? req.query.token : undefined
  const emailCtx = await getAuthEmailContext(projectId).catch(
    () => ({ appName: 'your app', appUrl: null as string | null, requireEmailVerification: false, magicLinksEnabled: true }),
  )
  const result = await verifyEndUserEmail(projectId, token)
  const html = result.status === 200
    ? hostedPage('Email verified', 'Your email address has been confirmed. You can now sign in.', emailCtx.appUrl, emailCtx.appName)
    : hostedPage('Link not valid', result.body?.error?.message || 'This verification link is invalid or has expired.', emailCtx.appUrl, emailCtx.appName)
  res.status(result.status === 200 ? 200 : 400).type('html').send(html)
}

/**
 * GET /auth/magic?token=… — the target of the emailed magic link. On success:
 * redirects to the app with the session token in the URL fragment
 * ({appUrl}#backenly_token=…), which the SDK picks up automatically. Without a
 * configured App URL it shows a hosted confirmation instead.
 */
async function handleMagicPage(req: Request, res: Response) {
  const { projectId } = req.params
  const token = typeof req.query.token === 'string' ? req.query.token : undefined
  const emailCtx = await getAuthEmailContext(projectId).catch(
    () => ({ appName: 'your app', appUrl: null as string | null, requireEmailVerification: false, magicLinksEnabled: true }),
  )
  const result = await verifyMagicLink(projectId, token)
  if (result.status !== 200) {
    res.status(400).type('html').send(
      hostedPage('Link not valid', result.body?.error?.message || 'This sign-in link is invalid or has expired.', emailCtx.appUrl, emailCtx.appName),
    )
    return
  }
  const sessionToken: string = result.body?.data?.token
  if (emailCtx.appUrl) {
    // Fragment (not query): never sent to the app's server or logged there.
    res.redirect(302, `${emailCtx.appUrl}#backenly_token=${encodeURIComponent(sessionToken)}`)
    return
  }
  res.status(200).type('html').send(
    hostedPage(
      "You're signed in",
      'Sign-in succeeded, but this app has not configured its App URL yet — add it in Backenly → Auth settings so this link can return users to the app automatically.',
      null,
      emailCtx.appName,
    ),
  )
}

// ─── Admin users API (lib/services/end-user-admin.ts) ─────────────────────────

/**
 * What every admin users route checks after the key itself (v1AuthMiddleware:
 * a valid key of this project, and a service-role key never from a browser):
 * the key is a service-role key, it may use auth, and the environment it
 * chose, production or its preview branch. Null once the refusal is sent.
 */
async function adminContext(req: Request, res: Response): Promise<AdminContext | null> {
  const ctx = req.v1Context
  if (!ctx?.apiKey.serviceRole) {
    sendError(res, SERVICE_ROLE_REQUIRED_CODE, SERVICE_ROLE_REQUIRED_MESSAGE, 403)
    return null
  }
  if (!checkCapability(res, ctx, '/auth')) return null
  const env = await authEnvironment(req, res)
  if (!env) return null
  return { projectId: req.params.projectId, env }
}

/** A route of the admin users API: the gate above, then the operation, answered as it answers. */
function adminRoute(work: (admin: AdminContext, req: Request) => Promise<AuthFlowResult>) {
  return async (req: Request, res: Response) => {
    const admin = await adminContext(req, res)
    if (!admin) return
    const result = await work(admin, req)
    res.status(result.status).json(result.body)
  }
}

const handleAdminCreate = adminRoute((admin, req) => adminCreateUser(admin, req.body))
const handleAdminList = adminRoute((admin, req) =>
  adminListUsers(admin, { page: req.query.page, perPage: req.query.perPage ?? req.query.per_page, email: req.query.email }),
)
const handleAdminGet = adminRoute((admin, req) => adminGetUser(admin, req.params.userId))
const handleAdminUpdate = adminRoute((admin, req) => adminUpdateUser(admin, req.params.userId, req.body))
const handleAdminDelete = adminRoute((admin, req) => adminDeleteUser(admin, req.params.userId))
const handleAdminSessions = adminRoute((admin, req) => adminListUserSessions(admin, req.params.userId))
const handleAdminSignOut = adminRoute((admin, req) => adminRevokeUserSessions(admin, req.params.userId))

router.post('/:projectId/auth/admin/users', asyncRoute(v1AuthMiddleware), asyncRoute(handleAdminCreate))
router.get('/:projectId/auth/admin/users', asyncRoute(v1AuthMiddleware), asyncRoute(handleAdminList))
router.get('/:projectId/auth/admin/users/:userId', asyncRoute(v1AuthMiddleware), asyncRoute(handleAdminGet))
router.patch('/:projectId/auth/admin/users/:userId', asyncRoute(v1AuthMiddleware), asyncRoute(handleAdminUpdate))
router.put('/:projectId/auth/admin/users/:userId', asyncRoute(v1AuthMiddleware), asyncRoute(handleAdminUpdate))
router.delete('/:projectId/auth/admin/users/:userId', asyncRoute(v1AuthMiddleware), asyncRoute(handleAdminDelete))
router.get('/:projectId/auth/admin/users/:userId/sessions', asyncRoute(v1AuthMiddleware), asyncRoute(handleAdminSessions))
router.delete('/:projectId/auth/admin/users/:userId/sessions', asyncRoute(v1AuthMiddleware), asyncRoute(handleAdminSignOut))

// Primary routes
router.post('/:projectId/auth/signup', asyncRoute(handleSignUp))
router.post('/:projectId/auth/signin', asyncRoute(handleSignIn))
router.post('/:projectId/auth/refresh-token', asyncRoute(handleRefreshToken))
router.post('/:projectId/auth/logout', asyncRoute(handleLogout))
router.get('/:projectId/auth/sessions', asyncRoute(meReadsFromAnAddress), asyncRoute(handleListSessions))
router.delete('/:projectId/auth/sessions/:sessionId', asyncRoute(meReadsFromAnAddress), asyncRoute(handleRevokeSession))
router.get('/:projectId/auth/me', asyncRoute(meReadsFromAnAddress), asyncRoute(handleMe))
router.post('/:projectId/auth/verify-email', asyncRoute(handleVerifyEmail))
router.get('/:projectId/auth/verify-email', asyncRoute(handleVerifyEmailPage))
router.post('/:projectId/auth/resend-verification', asyncRoute(handleResendVerification))
router.post('/:projectId/auth/magic-link', asyncRoute(handleMagicLinkRequest))
router.post('/:projectId/auth/magic-link/verify', asyncRoute(handleMagicLinkVerify))
router.get('/:projectId/auth/magic', asyncRoute(handleMagicPage))
router.post('/:projectId/auth/otp', asyncRoute(handleEmailCodeRequest))
router.post('/:projectId/auth/otp/verify', asyncRoute(handleEmailCodeVerify))
router.get('/:projectId/auth/otp/link', asyncRoute(handleCodeLinkPage))
router.post('/:projectId/auth/otp/link', asyncRoute(handleCodeLinkSubmit))
router.post('/:projectId/auth/forgot-password', asyncRoute(handleForgotPassword))
router.post('/:projectId/auth/reset-password', asyncRoute(handleResetPassword))
router.get('/:projectId/auth/reset', asyncRoute(handleResetPage))
router.post('/:projectId/auth/reset', asyncRoute(handleResetForm))

// Aliases — AI platforms (Lovable, Replit, Base44) generate /auth/login and
// /auth/register instead of Backenly's /auth/signin and /auth/signup.
// Without these, requests fall through to the dynamic catch-all which tries
// to validate an Authorization header and returns 401 "Invalid or expired token".
router.post('/:projectId/auth/login', asyncRoute(handleSignIn))
router.post('/:projectId/auth/register', asyncRoute(handleSignUp))
// Alias — /auth/refresh for SDKs that use the short form.
router.post('/:projectId/auth/refresh', asyncRoute(handleRefreshToken))

export default router
