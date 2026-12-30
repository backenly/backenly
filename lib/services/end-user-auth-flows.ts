/**
 * END-USER AUTH FLOWS — shared kernel
 * ====================================
 * Framework-free implementations of the "session lifecycle" auth flows:
 *
 *   refreshEndUserToken   POST /auth/refresh-token
 *   logoutEndUser         POST /auth/logout
 *   currentEndUser        GET  /auth/me
 *   forgotEndUserPassword POST /auth/forgot-password
 *   resetEndUserPassword  POST /auth/reset-password
 *
 * WHY THIS FILE EXISTS: the public runtime surface (/api/v1/*) is served by
 * the Express runtime in production (nginx routes ALL of /api/v1/ to port
 * 3001), while the same routes also exist as Next.js handlers for local dev.
 * The logic used to live only in the Next.js handlers — which made these four
 * endpoints hard-404 in production even though the API Builder advertised
 * them. Both surfaces now call these functions, so behavior can never drift
 * between dev and prod again.
 *
 * Every function returns { status, body } and never throws — callers just
 * serialize the result. Body shapes match the platform-wide contract:
 * success → { data: ... }, failure → { error: { code, message, details? } }.
 */

import { prisma } from '@/lib/db'
import { isRegionError, workspaceRawClient, type WorkspaceRawClient } from '@/lib/data-plane/regional'
import { hashPassword } from '@/lib/auth/password'
import { executeWithUserContext } from '@/lib/services/workspace-rls'
import { ensureAuthUsersTable, introspectAuthUsersTable, stampLastLogin, isReservedTestEmail, userIdCast, resolveEndUserByEmail } from '@/lib/services/end-user-auth-table'
import { canAcceptNewEndUser, trackEndUserActive } from '@/lib/quota/kernel'
import { emitEndUserCreated } from '@/lib/services/end-user-auth-events'
import { resolveJwtSecret } from '@/lib/services/jwtSecretManager'
import { workspaceSchemaName } from '@/lib/security/workspace-schema'
// Existence and the signing secret, from the region's copy while it is fresh
// (lib/auth-projection/read.ts): nothing else of the project is read here.
import { authorizingProject } from '@/lib/auth-projection/read'
import {
  mainAuthEnvironment,
  endUserTokenSecret,
  endUserTokenClaims,
  crossEnvironmentToken,
  type AuthEnvironment,
} from '@/lib/branches/auth-environment'
import { resolveEndUserFromToken } from '@/server/lib/end-user-identity'
import { isDeliverableAddress } from '@/lib/email/address'
import { startSessionFor } from '@/lib/auth/end-user-session'
import {
  checkEndUserSession,
  listUserSessions,
  revokeSession,
  revokeUserSessions,
  rotateSession,
  sessionClaimsOf,
  sessionRefusalMessage,
  signSessionToken,
  type SessionInfo,
} from '@/lib/auth/end-user-sessions'
import { isCustomerManaged } from '@/lib/security/security-mode'
import { signUpsAllowed } from '@/lib/services/end-user-signup-policy'
import jwt from 'jsonwebtoken'
import crypto from 'crypto'

export interface AuthFlowResult {
  status: number
  body: any
}

function ok(data: any): AuthFlowResult {
  return { status: 200, body: { data } }
}

function err(code: string, message: string, status: number, details?: Record<string, any>): AuthFlowResult {
  return { status, body: { error: { code, message, ...(details && { details }) } } }
}

/** Sign-in's answer to an account whose address is not verified yet, while the project requires it. */
export const EMAIL_NOT_VERIFIED_MESSAGE =
  'Please verify your email before signing in. Check your inbox for the verification link.'

/** Sign-up's answer while sign-in requires a verified email: the account exists, with no session yet. */
export const VERIFY_BEFORE_SIGN_IN_MESSAGE = 'Account created. Check your inbox for a link to verify your email, then sign in.'

/**
 * Whether the project requires a verified email at sign-in. Read where a
 * session would be issued or renewed for an unverified account.
 */
export async function requiresVerifiedEmail(projectId: string): Promise<boolean> {
  const { getAuthEmailContext } = await import('@/lib/services/end-user-auth-email')
  return (await getAuthEmailContext(projectId)).requireEmailVerification
}

/** How long past its expiry /auth/refresh-token still renews a session. */
export const REFRESH_GRACE_SECONDS = 7 * 24 * 60 * 60

/**
 * How long a sign-out's revocation is kept past the session's expiry: the
 * whole refresh grace and an hour more, so that no difference between this
 * server's clock and the database's lets a prune run while the session can
 * still be renewed. A token with no expiry is kept revoked for good.
 */
export const REVOCATION_KEPT_PAST_EXPIRY_SECONDS = REFRESH_GRACE_SECONDS + 60 * 60
const REVOKED_FOR_GOOD = new Date('9999-12-31T00:00:00Z')

/**
 * Whether a Postgres error, as pg or Prisma reports it, carries one of these
 * SQLSTATEs: pg's `code`, Prisma's `meta.code`, or the "Code: `42P01`" line of
 * Prisma's message (lib/db/query-errors.ts reads it the same way). Never a bare
 * search of the message: a project id or a host name in it can hold the same
 * five digits, and a false match here would read a failed list as "not signed
 * out".
 */
function hasSqlState(e: any, codes: string[]): boolean {
  const fromText = /Code:\s*`?([0-9A-Z]{5})`?/.exec(String(e?.message ?? ''))?.[1]
  return codes.some((code) => e?.code === code || e?.meta?.code === code || fromText === code)
}

/**
 * Whether a session was signed out: its jti is on the environment's revocation
 * list, the one /auth/logout writes and every data door reads. A project that
 * has never signed anyone out has no list yet, and a list of another shape (no
 * jti column, or not a text one) could never have recorded a sign-out, because
 * /auth/logout's write fails on it. Any other failure throws: the caller is
 * about to issue a new session and must not on an unread list.
 */
async function sessionSignedOut(projectId: string, schemaName: string, jti: string): Promise<boolean> {
  const db = await workspaceRawClient(projectId)
  try {
    const rows = await db.$queryRawUnsafe<{ jti: string }[]>(
      `SELECT jti FROM "${schemaName}"."_token_blacklist" WHERE jti = $1 LIMIT 1`,
      jti,
    )
    return rows.length > 0
  } catch (e: any) {
    if (hasSqlState(e, ['42P01', '42703', '42883', '22P02'])) return false
    throw e
  }
}

/**
 * POST /auth/refresh-token
 * Issues a new access token from a still-valid token (sliding window) or an
 * expired one within a 7-day grace window.
 *
 * `env` is the environment the request's key chose (lib/branches/auth-environment.ts).
 * On a preview branch the token is verified and re-issued with that branch's
 * secret against its own `users` table, so a branch session never becomes a
 * production one by being refreshed.
 */
export async function refreshEndUserToken(
  projectId: string,
  rawToken: string | null,
  env: AuthEnvironment = mainAuthEnvironment(projectId),
): Promise<AuthFlowResult> {
  try {
    const project = await authorizingProject(projectId)
    if (!project) return err('NOT_FOUND', 'Project not found', 404)

    if (!rawToken) {
      return err(
        'UNAUTHORIZED',
        'Token required. Pass your current token in the Authorization header (Bearer <token>) or request body as { token }.',
        401,
      )
    }

    if (!project.jwtSecret || project.jwtSecret.length < 32) {
      return err('NOT_FOUND', 'Authentication is not configured for this project.', 503)
    }

    // Verify token with the environment's secret: the project's own jwtSecret on
    // production, the branch's derived one on a preview branch.
    const projectSecret = resolveJwtSecret(project.jwtSecret)
    const secret = endUserTokenSecret(projectSecret, env.branch)
    const invalid = (): AuthFlowResult => {
      const other = crossEnvironmentToken(rawToken, projectSecret, env.branch)
      return other
        ? err(other.code, other.error, 401)
        : err('UNAUTHORIZED', 'Invalid token. Please sign in again.', 401)
    }
    let payload: any = null
    try {
      payload = jwt.verify(rawToken, secret, { algorithms: ['HS256'] }) as any
    } catch (e: any) {
      // If expired, retry with ignoreExpiration to enforce the 7-day grace window
      if (e?.name === 'TokenExpiredError') {
        try {
          payload = jwt.verify(rawToken, secret, {
            algorithms: ['HS256'],
            ignoreExpiration: true,
          }) as any
          const exp: number = payload?.exp ?? 0
          const secondsSinceExpiry = Math.floor(Date.now() / 1000) - exp
          if (secondsSinceExpiry >= REFRESH_GRACE_SECONDS) {
            return err('UNAUTHORIZED', 'Token has expired beyond the refresh grace period. Please sign in again.', 401)
          }
        } catch {
          return invalid()
        }
      } else {
        return invalid()
      }
    }

    // Token must be scoped to THIS project, and to this environment
    if (!payload || payload.projectId !== projectId) {
      return err('UNAUTHORIZED', 'Token is not valid for this project.', 401)
    }
    if ((payload.br ?? null) !== (env.branch?.id ?? null)) return invalid()

    // Only a session is renewed. A realtime ticket (typ 'sse') is signed with
    // the same secret and names its user, and it travels in a URL, so logs
    // keep it: renewing it would turn a spent 30-second ticket into a
    // seven-day session. A token with no expiry or no session id (jti) was not
    // issued by sign-in: renewing it would copy a token that never ends, or one
    // that cannot be signed out and should end when it expires.
    if (payload.typ !== undefined || typeof payload.exp !== 'number' || !payload.jti || !payload.userId) {
      return err('UNAUTHORIZED', 'This token is not a session that can be renewed. Please sign in again.', 401)
    }

    const schemaName = env.schemaName

    // A signed-out session stays signed out. Renewing it would issue a live
    // session under a new jti that no revocation names, so signing out would
    // last only until someone holding the old token refreshed it.
    if (payload.jti && (await sessionSignedOut(projectId, schemaName, String(payload.jti)))) {
      return err('UNAUTHORIZED', 'This session was signed out. Please sign in again.', 401)
    }

    // Read only columns that actually exist — an AI-generated users table may
    // lack `role` / `is_blocked` / `name`. A hardcoded list would 42703 → 500.
    const schema = await introspectAuthUsersTable(projectId, schemaName)
    const selectCols = ['id', 'email']
    if (schema.hasName) selectCols.push('name')
    if (schema.hasRole) selectCols.push('role')
    if (schema.hasIsBlocked) selectCols.push('is_blocked')
    if (schema.columns.has('email_verified')) selectCols.push('email_verified')

    // Service-role read: the users table is FORCE RLS (service-role-only
    // policy), so a plain query would see zero rows and 401 every refresh. The
    // id is bound as the column's own type: a bare $1 arrives as text, and on a
    // uuid `id` (the canonical shape) every refresh failed with 42883.
    const users = await executeWithUserContext<any>(
      projectId,
      '',
      true,
      `SELECT ${selectCols.map(c => `"${c}"`).join(', ')} FROM "${schemaName}"."users" WHERE id = $1${userIdCast(schema)} LIMIT 1`,
      [String(payload.userId)],
    )

    const user = users[0]
    if (!user) return err('UNAUTHORIZED', 'User not found. Please sign in again.', 401)
    if (user.is_blocked) return err('FORBIDDEN', 'This account has been suspended.', 403)
    // While sign-in requires a verified email, an unverified account's session
    // is not renewed either, with sign-in's answer: a token issued before the
    // address had to be verified would otherwise keep it signed in for good.
    // Not on a preview branch, which cannot send the email that lifts it.
    if (user.email_verified === false && !env.branch && (await requiresVerifiedEmail(projectId))) {
      return err('FORBIDDEN', EMAIL_NOT_VERIFIED_MESSAGE, 403, { reason: 'EMAIL_NOT_VERIFIED' })
    }

    let newToken: string
    if (payload.session_id !== undefined) {
      // A session's token (lib/auth/end-user-sessions.ts): the session moves
      // on to a new token and keeps who signed in, how and when, so a rule
      // reading auth_time sees the sign-in, not the refresh. The token it
      // replaces works for a few seconds more; a second refresh racing this
      // one gets the same new token instead of a refusal.
      const rotated = await rotateSession(await workspaceRawClient(projectId), schemaName, payload)
      if ('reason' in rotated) return err('UNAUTHORIZED', sessionRefusalMessage(rotated.reason), 401)
      newToken = signSessionToken({
        secret,
        projectId,
        user: { id: user.id, email: user.email, role: user.role },
        jti: rotated.jti,
        claims: rotated.claims,
        notAfter: rotated.notAfter,
        extraClaims: endUserTokenClaims(env.branch),
      })
    } else {
      // A token from before sessions keeps being renewed, as it always was,
      // except on a project whose own rules may read the session it lacks.
      if (await isCustomerManaged(projectId)) return err('UNAUTHORIZED', sessionRefusalMessage('no_session'), 401)
      // Nor once its user was signed out of every session after it was issued
      // (lib/auth/end-user-sessions.ts revokeUserSessions): renewing it would
      // undo the sign-out for whoever holds it.
      const verdict = await checkEndUserSession(await workspaceRawClient(projectId), schemaName, payload, { requireSession: false })
      if ('reason' in verdict) return err('UNAUTHORIZED', sessionRefusalMessage(verdict.reason), 401)
      newToken = jwt.sign(
        {
          userId: user.id, email: user.email, projectId, role: user.role ?? 'user', jti: crypto.randomUUID(),
          ...endUserTokenClaims(env.branch),
        },
        secret,
        { expiresIn: '7d' },
      )
    }

    // A token refresh means the end-user is still active this month. A preview
    // branch's test users are not the month's active users.
    if (!env.branch) trackEndUserActive(projectId, String(user.id), user.email).catch(() => {})
    // Stamp last_login so the Auth dashboard's "active · 30d" metric is real.
    stampLastLogin(projectId, user.id, schemaName).catch(() => {})

    return ok({ token: newToken, user: { id: user.id, email: user.email, name: user.name } })
  } catch (error: any) {
    console.error('Refresh token error:', error?.message ?? error)
    if (isRegionError(error)) {
      return err(error.code, 'The session could not be renewed: this project\'s data region is not reachable from this server.', 503)
    }
    return err('INTERNAL_ERROR', 'Failed to refresh token', 500)
  }
}

const SIGN_OUT_FAILED_MESSAGE =
  'The session could not be signed out: its revocation was not recorded, so it still works. Try again.'

const NO_SESSION_TOKEN_MESSAGE =
  'No session token was sent, so nothing was signed out. Send the token sign-in returned as X-User-Token, ' +
  'as Authorization: Bearer <token>, or as { "token": "<token>" } in the body.'

/**
 * POST /auth/logout
 * Server-side token invalidation: stores the session's JWT ID (jti) in a
 * per-workspace blacklist table (lazily created), kept until the session could
 * no longer be renewed either (REVOCATION_KEPT_PAST_EXPIRY_SECONDS).
 *
 * 200 means signed out: now, or before, or the token is no session of this
 * environment's project, so there is nothing to sign out. Every other answer
 * means the session still works: 401 with a code for a token of the other
 * environment (a branch token on production, or the reverse), 422
 * SIGN_OUT_UNSUPPORTED for a token with no session id, and 503 when the
 * revocation could not be recorded (SIGN_OUT_FAILED, or the region's code when
 * the project's region cannot be reached).
 *
 * On a preview branch the token is checked against the branch's secret and
 * revoked in the branch's own blacklist, which is the one the data plane reads
 * for that branch's requests.
 *
 * `scope`, Supabase's: 'local' (the default) signs out this token's session,
 * 'others' every other session of the same user (this one keeps working), and
 * 'global' all of them (lib/auth/end-user-sessions.ts), with the user's tokens
 * from before sessions. A token from before sessions has no session of its
 * own: 'others' and 'global' still end every session of its user, and only
 * 'local' and 'global' revoke the token itself.
 *
 * 'others' and 'global' act for the user on sessions this token is not, so
 * they need a token that works now: not expired, signed out or replaced by a
 * newer one, which answers 401. Anyone who once saw an old token could
 * otherwise sign its user out of every device. 'local' takes any token of the
 * project, an expired one included: it ends only its own session.
 */
export type LogoutScope = 'local' | 'others' | 'global'

export function parseLogoutScope(value: unknown): LogoutScope | null {
  if (value === undefined || value === null || value === '') return 'local'
  return value === 'local' || value === 'others' || value === 'global' ? value : null
}

export async function logoutEndUser(
  projectId: string,
  rawToken: string | null,
  env: AuthEnvironment = mainAuthEnvironment(projectId),
  caller: { carriesProbeToken?: boolean } = {},
  scope: LogoutScope = 'local',
): Promise<AuthFlowResult> {
  const signedOut = () => ok({ message: 'Logged out successfully.' })
  try {
    const project = await authorizingProject(projectId)
    if (!project) return err('NOT_FOUND', 'Project not found', 404)
    // No token at all: nothing was signed out, and saying it was hid a client
    // that sent its token where this route did not look.
    if (!rawToken) return err('UNAUTHORIZED', NO_SESSION_TOKEN_MESSAGE, 401)
    // A project that signs no tokens has no session to sign out.
    if (!project.jwtSecret) return signedOut()

    // Read outside the verify below: a secret this server cannot read is its
    // own failure, not a token that is not this project's.
    const projectSecret = resolveJwtSecret(project.jwtSecret)
    let payload: any = null
    try {
      // Expired sessions are signed out too: refresh renews them for a while.
      payload = jwt.verify(rawToken, endUserTokenSecret(projectSecret, env.branch), {
        algorithms: ['HS256'],
        ignoreExpiration: true,
      }) as any
    } catch {
      // A token of the other environment is explained, as refresh and
      // /auth/me explain it: signing it out here would sign nothing out.
      const other = crossEnvironmentToken(rawToken, projectSecret, env.branch)
      return other ? err(other.code, other.error, 401) : signedOut()
    }
    // Another project's token, or a realtime ticket (single-use, and over in
    // seconds): no session of this project to sign out.
    if (payload?.projectId !== projectId || payload.typ !== undefined || !payload.userId) return signedOut()
    if (!payload.jti) {
      return err(
        'SIGN_OUT_UNSUPPORTED',
        'This token carries no session id (jti), so it cannot be signed out: it works until it expires, and one with ' +
          "no expiry until the project's signing secret is rotated. Sessions issued by sign-in can always be signed out.",
        422,
      )
    }

    // The platform's signed probe signing its own check account out keeps no
    // revocation row: the account is deleted moments later, and the row would
    // be left in the developer's `_token_blacklist`. Every other session is
    // revoked, whatever its address (lib/security/platform-probe.ts).
    if (caller.carriesProbeToken === true && isReservedTestEmail(payload.email)) return signedOut()

    const schemaName = env.schemaName
    // Kept while the session can still be renewed, not only while it is valid:
    // every pruner of this list deletes the rows past their expires_at.
    const expiresAt =
      typeof payload.exp === 'number'
        ? new Date((payload.exp + REVOCATION_KEPT_PAST_EXPIRY_SECONDS) * 1000)
        : REVOKED_FOR_GOOD

    // The blacklist the data routes read, in the project's database in its region.
    const db = await workspaceRawClient(projectId)

    // A revocation that is not recorded leaves the session working, so saying
    // it was signed out would be false: answer that it was not. Signing the
    // same session out again keeps the longer of the two retentions (a row
    // written before this one may have kept only the token's own expiry).
    const session = sessionClaimsOf(payload)

    // Ending sessions other than its own takes a token that works now.
    if (scope !== 'local') {
      if (typeof payload.exp !== 'number' || payload.exp <= Math.floor(Date.now() / 1000)) {
        return err('UNAUTHORIZED', 'This token has expired. Sign in again to sign out of your other sessions.', 401)
      }
      if (await sessionSignedOut(projectId, schemaName, String(payload.jti))) {
        return err('UNAUTHORIZED', sessionRefusalMessage('revoked'), 401)
      }
      const verdict = await checkEndUserSession(db, schemaName, payload, { requireSession: false })
      if ('reason' in verdict) return err('UNAUTHORIZED', sessionRefusalMessage(verdict.reason), 401)
    }

    try {
      // This token itself: on the revocation list every door reads, unless
      // only the user's other sessions are being signed out.
      if (scope !== 'others') {
        await db
          .$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "${schemaName}"."_token_blacklist" (
              jti        TEXT        PRIMARY KEY,
              expires_at TIMESTAMPTZ NOT NULL,
              revoked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
          `)
          .catch((e: any) => {
            // Created at the same moment by another sign-out or a realtime
            // ticket: the table is there, which is all the write below needs.
            if (!hasSqlState(e, ['42P07', '23505'])) throw e
          })
        await db.$executeRawUnsafe(
          `INSERT INTO "${schemaName}"."_token_blacklist" (jti, expires_at)
           VALUES ($1, $2)
           ON CONFLICT (jti) DO UPDATE SET expires_at = GREATEST("_token_blacklist".expires_at, EXCLUDED.expires_at)`,
          payload.jti,
          expiresAt,
        )
      }
      // And the sessions the scope names (lib/auth/end-user-sessions.ts).
      if (scope === 'local') {
        if (session) await revokeSession(db, schemaName, session.session_id, 'logout')
      } else {
        await revokeUserSessions(db, schemaName, String(payload.userId), {
          reason: scope === 'others' ? 'logout_others' : 'logout_global',
          except: scope === 'others' ? session?.session_id ?? null : null,
          // A token from before sessions signing out the others stays working
          // itself: only such tokens issued before it end.
          tokensBefore: scope === 'others' && !session && typeof payload.iat === 'number' ? payload.iat - 1 : undefined,
        })
      }
    } catch (writeError: any) {
      if (isRegionError(writeError)) throw writeError
      console.error(`Logout: the revocation for project ${projectId} was not recorded:`, writeError?.message ?? writeError)
      return err('SIGN_OUT_FAILED', SIGN_OUT_FAILED_MESSAGE, 503)
    }

    // Drop revocations no session can use any more, to keep the list small.
    // Best effort: a prune that fails leaves rows, never a live session.
    await db
      .$executeRawUnsafe(`DELETE FROM "${schemaName}"."_token_blacklist" WHERE expires_at < NOW()`)
      .catch(() => {})
    return signedOut()
  } catch (error: any) {
    console.error('Logout error:', error?.message ?? error)
    // A project whose region this process cannot reach was not logged out:
    // its token is not on the blacklist the data routes read, so it is still
    // live, and answering "logged out" would say otherwise.
    if (isRegionError(error)) {
      return err(error.code, 'The token could not be revoked: this project\'s data region is not reachable from this server.', 503)
    }
    // Nor was one whose project, secret or database could not be read. With
    // no token there was nothing to sign out.
    return rawToken ? err('SIGN_OUT_FAILED', SIGN_OUT_FAILED_MESSAGE, 503) : err('UNAUTHORIZED', NO_SESSION_TOKEN_MESSAGE, 401)
  }
}

/**
 * GET /auth/me
 * The signed-in end user: { data: { user: { id, email, name, role } } }.
 *
 * There was no such endpoint: the path fell through to the OAuth route and
 * answered 404 'Provider "me" is not supported'. The token is checked the way
 * every data request checks it (server/lib/end-user-identity.ts): signed for
 * this project and environment, not revoked by /auth/logout, its user not
 * blocked. The user is then read from the users table, so the answer is the
 * account as it is now, not as the token remembers it.
 */
export async function currentEndUser(
  projectId: string,
  rawToken: string | null,
  env: AuthEnvironment = mainAuthEnvironment(projectId),
): Promise<AuthFlowResult> {
  try {
    const project = await authorizingProject(projectId)
    if (!project) return err('NOT_FOUND', 'Project not found', 404)
    if (!rawToken) {
      return err(
        'UNAUTHORIZED',
        'Not signed in. Pass the token sign-in returned in the Authorization header (Bearer <token>).',
        401,
      )
    }

    const identity = await resolveEndUserFromToken(
      projectId,
      rawToken,
      env.branch ? { ...env.branch, schemaName: env.schemaName } : null,
    )
    if (identity === 'blocked') return err('FORBIDDEN', 'This account has been suspended.', 403)
    if (!identity) {
      const other = project.jwtSecret ? crossEnvironmentToken(rawToken, resolveJwtSecret(project.jwtSecret), env.branch) : null
      return other ? err(other.code, other.error, 401) : err('UNAUTHORIZED', 'Invalid token. Please sign in again.', 401)
    }

    // Only the columns this users table has, read as the service role: the
    // table is FORCE RLS, as refreshEndUserToken explains.
    const schema = await introspectAuthUsersTable(projectId, env.schemaName)
    const selectCols = ['id', 'email']
    if (schema.hasName) selectCols.push('name')
    if (schema.hasRole) selectCols.push('role')
    const users = await executeWithUserContext<any>(
      projectId,
      '',
      true,
      `SELECT ${selectCols.map(c => `"${c}"`).join(', ')} FROM "${env.schemaName}"."users" WHERE id = $1${userIdCast(schema)} LIMIT 1`,
      [identity.userId],
    )
    const user = users[0]
    if (!user) return err('UNAUTHORIZED', 'User not found. Please sign in again.', 401)

    return ok({ user: { id: user.id, email: user.email, name: user.name ?? null, role: user.role ?? 'user' } })
  } catch (error: any) {
    console.error('Current user error:', error?.message ?? error)
    if (isRegionError(error)) {
      return err(error.code, 'The signed-in user could not be read: this project\'s data region is not reachable from this server.', 503)
    }
    return err('INTERNAL_ERROR', 'Failed to read the signed-in user', 500)
  }
}

/** The signed-in end user behind a token, checked as every data door checks it; or the answer to send. */
async function signedInUser(
  projectId: string,
  rawToken: string | null,
  env: AuthEnvironment,
): Promise<{ userId: string; sessionId: string | null } | AuthFlowResult> {
  const project = await authorizingProject(projectId)
  if (!project) return err('NOT_FOUND', 'Project not found', 404)
  if (!rawToken) {
    return err('UNAUTHORIZED', 'Not signed in. Pass the token sign-in returned in the Authorization header (Bearer <token>).', 401)
  }
  const identity = await resolveEndUserFromToken(
    projectId,
    rawToken,
    env.branch ? { ...env.branch, schemaName: env.schemaName } : null,
    { countActivity: false },
  )
  if (identity === 'blocked') return err('FORBIDDEN', 'This account has been suspended.', 403)
  if (!identity) {
    const other = project.jwtSecret ? crossEnvironmentToken(rawToken, resolveJwtSecret(project.jwtSecret), env.branch) : null
    return other ? err(other.code, other.error, 401) : err('UNAUTHORIZED', 'Invalid token. Please sign in again.', 401)
  }
  return { userId: identity.userId, sessionId: identity.session?.session_id ?? null }
}

/**
 * GET /auth/sessions
 * The signed-in user's live sessions, newest first: { data: { sessions } },
 * each with how and when it signed in, when it was last refreshed, when it
 * ends, its user agent and address, and `current` on the one this token
 * belongs to (lib/auth/end-user-sessions.ts).
 */
export async function listEndUserSessions(
  projectId: string,
  rawToken: string | null,
  env: AuthEnvironment = mainAuthEnvironment(projectId),
): Promise<AuthFlowResult> {
  try {
    const who = await signedInUser(projectId, rawToken, env)
    if ('status' in who) return who
    const db = await workspaceRawClient(projectId)
    const sessions: Array<SessionInfo & { current: boolean }> = (await listUserSessions(db, env.schemaName, who.userId)).map(
      (s) => ({ ...s, current: s.id === who.sessionId }),
    )
    return ok({ sessions })
  } catch (error: any) {
    console.error('List sessions error:', error?.message ?? error)
    if (isRegionError(error)) {
      return err(error.code, 'The sessions could not be read: this project\'s data region is not reachable from this server.', 503)
    }
    return err('INTERNAL_ERROR', 'Failed to read the sessions', 500)
  }
}

/**
 * DELETE /auth/sessions/:sessionId
 * Sign out one of the signed-in user's own sessions: another device's, or this
 * one. Every other session keeps working. 404 when the user has no live
 * session with that id, which includes another user's.
 */
export async function revokeEndUserSession(
  projectId: string,
  rawToken: string | null,
  sessionId: unknown,
  env: AuthEnvironment = mainAuthEnvironment(projectId),
): Promise<AuthFlowResult> {
  try {
    const who = await signedInUser(projectId, rawToken, env)
    if ('status' in who) return who
    const db = await workspaceRawClient(projectId)
    const revoked =
      typeof sessionId === 'string' && (await revokeSession(db, env.schemaName, sessionId, 'user_revoked', who.userId))
    if (!revoked) return err('NOT_FOUND', 'You have no live session with that id.', 404)
    return ok({ message: 'Session signed out.', sessionId })
  } catch (error: any) {
    console.error('Revoke session error:', error?.message ?? error)
    if (isRegionError(error)) {
      return err(error.code, 'The session could not be signed out: this project\'s data region is not reachable from this server.', 503)
    }
    return err('SIGN_OUT_FAILED', SIGN_OUT_FAILED_MESSAGE, 503)
  }
}

/**
 * POST /auth/forgot-password
 * Generates a single-use, 1-hour reset token and emails it. The token is never
 * returned. Always 200 for unknown emails (no user enumeration).
 */
/**
 * Run the part of an unauthenticated request that depends on whether an
 * account exists after the answer has gone, so the answer is the same in time
 * as well as in words. Awaited, it was not: a reset for an existing account
 * stored a token and sent an email before answering (2.9-3.2 s on production,
 * 2026-11-09) while an unknown address answered in 0.24 s, so the response
 * time said which addresses have accounts. Failures are logged, never shown.
 */
export function afterAnswering(label: string, work: () => Promise<unknown>): void {
  void Promise.resolve()
    .then(work)
    .catch((error: any) => console.warn(`[${label}] failed after answering:`, error?.message ?? error))
}

/**
 * Whether the project has an end-user account for this address (already
 * lowercased). Service-role, as the caller has no session yet. A project with
 * no users table has no accounts; any other failure is reported as no account,
 * so a request it cannot check is a request that sends nothing.
 */
export async function endUserExists(projectId: string, schemaName: string, email: string): Promise<boolean> {
  try {
    const rows = await executeWithUserContext<{ found: number }>(
      projectId,
      '',
      true,
      `SELECT 1 AS found FROM "${schemaName}"."users" WHERE lower(email) = lower($1) LIMIT 1`,
      [email],
    )
    return rows.length > 0
  } catch (error: any) {
    if (!hasSqlState(error, ['42P01'])) console.warn('[EndUserLookup] account check failed:', error?.message ?? error)
    return false
  }
}

/** Forgot-password's answer, the same for every address. */
export const PASSWORD_RESET_SENT_MESSAGE = 'If an account with that email exists, a password reset link has been sent.'

export async function forgotEndUserPassword(projectId: string, emailRaw: unknown): Promise<AuthFlowResult> {
  try {
    const project = await authorizingProject(projectId)
    if (!project) return err('NOT_FOUND', 'Project not found', 404)

    const email = typeof emailRaw === 'string' ? emailRaw.toLowerCase().trim() : undefined
    if (!email) return err('BAD_REQUEST', 'email is required', 400)

    // The outcome is deliberately discarded, and the work happens after the
    // answer: this route is unauthenticated, so it must answer identically,
    // in words and in time, whether or not the account exists.
    afterAnswering('ForgotPassword', () => issueEndUserPasswordReset(projectId, email))

    // Generic success — never reveal whether the email was found
    return ok({ message: PASSWORD_RESET_SENT_MESSAGE })
  } catch (error: any) {
    console.error('Forgot password error:', error?.message ?? error)
    return err('INTERNAL_ERROR', 'Failed to process password reset request', 500)
  }
}

/**
 * Issue a single-use, one-hour password reset for an end user and email the
 * link to them. Shared by the public forgot-password route and the operator's
 * reset tool, so both reset a password the same way: the person who owns the
 * account receives the link, and nobody else ever sees a credential.
 *
 * Reports whether the account exists and whether the email went out, for a
 * caller entitled to know (an authenticated project operator). The public
 * route discards both, so it cannot be used to enumerate accounts. The token
 * itself is never returned to any caller.
 */
export async function issueEndUserPasswordReset(
  projectId: string,
  emailRaw: string,
): Promise<{ found: boolean; emailSent: boolean }> {
  const typed = emailRaw.toLowerCase().trim()
  const schemaName = `workspace_${projectId}`
  // The project's database, in its region. Resolved before the user lookup's
  // fail-soft catch, so an unreachable region is never read as "no user".
  const db = await workspaceRawClient(projectId)

  // Lazily create the password resets table (no migration required)
  await db.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "${schemaName}"."_password_resets" (
      id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
      email      TEXT        NOT NULL,
      token      TEXT        NOT NULL UNIQUE,
      expires_at TIMESTAMPTZ NOT NULL,
      used_at    TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `)
  await db.$executeRawUnsafe(
    `CREATE INDEX IF NOT EXISTS "_pw_resets_token_idx"
       ON "${schemaName}"."_password_resets" (token)`,
  )

  // Purge expired tokens so the table stays small
  await db.$executeRawUnsafe(
    `DELETE FROM "${schemaName}"."_password_resets" WHERE expires_at < NOW()`,
  )

  // Look up user — do NOT leak existence via the response.
  // Service-role: caller has no session user id yet, RLS would hide the row.
  // Whatever its capitals (resolveEndUserByEmail): an account made as `Ana@…`
  // before addresses were stored lowercased is the one `ana@…` names.
  const account = (
    await resolveEndUserByEmail<{ id: string; email: string }>(projectId, schemaName, typed, '"id", "email"').catch(() => null)
  )?.user ?? null

  let emailSent = false
  if (account) {
    // The reset is stored and sent for the address as the account holds it.
    const email = account.email
    const token = crypto.randomBytes(32).toString('hex')
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000) // 1 hour

    // The new link replaces every unused one for this address, in one
    // transaction that holds a lock on the address: as two statements, two
    // requests a moment apart (the work runs after each answer, so they
    // overlap) both deleted before either inserted, and left two working
    // links. Supabase keeps one recovery token per user the same way.
    await db.$transaction([
      db.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, `${schemaName}:password-reset:${email}`),
      db.$executeRawUnsafe(
        `DELETE FROM "${schemaName}"."_password_resets" WHERE email = $1 AND used_at IS NULL`,
        email,
      ),
      db.$executeRawUnsafe(
        `INSERT INTO "${schemaName}"."_password_resets" (email, token, expires_at)
         VALUES ($1, $2, $3)`,
        email,
        token,
        expiresAt,
      ),
    ])

    // Branded delivery: the email carries the app's name and links back to
    // the app's URL (ProjectAuthConfig), never to backenly.com.
    try {
      const { getAuthEmailContext, sendEndUserPasswordResetEmail } =
        await import('@/lib/services/end-user-auth-email')
      const emailCtx = await getAuthEmailContext(projectId)
      emailSent = await sendEndUserPasswordResetEmail(projectId, email, token, emailCtx)
    } catch (emailErr: any) {
      console.warn('[ForgotPassword] Email send failed (non-fatal):', emailErr?.message)
    }

    if (!emailSent) {
      // NEVER return the token to any caller — the forgot-password route is
      // unauthenticated, so echoing it back would let anyone take over any
      // account just by knowing the email address. If SMTP isn't configured
      // the token sits unused in _password_resets until it expires; the
      // developer must configure SMTP_HOST/SMTP_USER/SMTP_PASS for the flow
      // to complete.
      console.warn(
        `[ForgotPassword] Reset token for project ${projectId} could not be emailed ` +
        '(SMTP not configured or send failed). The reset flow is broken for this ' +
        'project until SMTP delivery works.',
      )
    }
  }

  return { found: account !== null, emailSent }
}

/** The shortest password a reset accepts: the API and the hosted reset page check the same number. */
export const MIN_END_USER_PASSWORD_LENGTH = 8

export type PasswordResetLinkState =
  | { state: 'usable'; email: string }
  | { state: 'invalid' | 'used' | 'expired' }

/**
 * Whether a password reset link can still be used, without using it, and the
 * address it was sent to. The hosted reset page (lib/services/end-user-hosted-pages.ts)
 * asks before it shows its form, so a spent or expired link says so before
 * anyone types a password.
 */
export async function passwordResetLinkState(projectId: string, tokenRaw: unknown): Promise<PasswordResetLinkState> {
  const token = typeof tokenRaw === 'string' ? tokenRaw.trim() : ''
  let schemaName: string
  try {
    schemaName = workspaceSchemaName(projectId)
  } catch {
    return { state: 'invalid' }
  }
  if (!token || !(await authorizingProject(projectId))) return { state: 'invalid' }

  // Resolved before the lookup's fail-soft catch: an unreachable region is
  // not an invalid link. No table yet means no reset was ever issued.
  const db = await workspaceRawClient(projectId)
  const rows = await db.$queryRawUnsafe<Array<{ email: string; expires_at: Date; used_at: Date | null }>>(
    `SELECT email, expires_at, used_at FROM "${schemaName}"."_password_resets" WHERE token = $1 LIMIT 1`,
    token,
  ).catch(() => [] as Array<{ email: string; expires_at: Date; used_at: Date | null }>)

  const reset = rows[0]
  if (!reset) return { state: 'invalid' }
  if (reset.used_at) return { state: 'used' }
  if (new Date(reset.expires_at) < new Date()) return { state: 'expired' }
  return { state: 'usable', email: reset.email }
}

/**
 * POST /auth/reset-password
 * Consumes a reset token, updates the password, and returns a fresh JWT so
 * the user is immediately signed in.
 */
export async function resetEndUserPassword(
  projectId: string,
  tokenRaw: unknown,
  passwordRaw: unknown,
): Promise<AuthFlowResult> {
  try {
    const project = await authorizingProject(projectId)
    if (!project) return err('NOT_FOUND', 'Project not found', 404)

    if (!project.jwtSecret || project.jwtSecret.length < 32) {
      return err('INTERNAL_ERROR', 'Authentication is not configured for this project.', 503)
    }

    const token = typeof tokenRaw === 'string' ? tokenRaw.trim() : undefined
    const newPassword = typeof passwordRaw === 'string' ? passwordRaw : undefined

    if (!token) return err('BAD_REQUEST', '"token" is required', 400)
    if (!newPassword || newPassword.length < MIN_END_USER_PASSWORD_LENGTH) {
      return err('BAD_REQUEST', `"password" must be at least ${MIN_END_USER_PASSWORD_LENGTH} characters`, 400)
    }

    const schemaName = `workspace_${projectId}`

    // Bring the users table to the auth contract so the password UPDATE below
    // targets columns that actually exist — handles `password` vs
    // `password_hash` and `updatedAt` vs `updated_at` schema drift.
    const usersSchema = await ensureAuthUsersTable(projectId, { email: null })

    // The project's database, in its region. Resolved before the token
    // lookup's fail-soft catch: an unreachable region is not an invalid token.
    const db = await workspaceRawClient(projectId)

    const resets = await db.$queryRawUnsafe<any[]>(
      `SELECT id, email, expires_at, used_at
         FROM "${schemaName}"."_password_resets"
         WHERE token = $1
         LIMIT 1`,
      token,
    ).catch(() => [] as any[])

    if (resets.length === 0) {
      return err('BAD_REQUEST', 'Invalid or expired password reset token.', 400)
    }

    const reset = resets[0]

    if (reset.used_at) {
      return err('BAD_REQUEST', 'This password reset link has already been used.', 400)
    }

    if (new Date(reset.expires_at) < new Date()) {
      return err('BAD_REQUEST', 'This password reset link has expired. Please request a new one.', 400)
    }

    // Fetch the user — service-role since the caller is not yet authenticated.
    // The address the reset was stored for, whatever its capitals.
    const userCols = ['"id"', '"email"', '"name"']
    if (usersSchema.hasRole) userCols.push('"role"')
    if (usersSchema.hasIsBlocked) userCols.push('"is_blocked"')
    const user = (
      await resolveEndUserByEmail<any>(projectId, schemaName, reset.email, userCols.join(', ')).catch(
        () => null,
      )
    )?.user

    if (!user) {
      return err('NOT_FOUND', 'User account not found.', 404)
    }

    // A suspended account is refused before its password changes or a session
    // is issued, with the answer sign-in and refresh give it. The link stays
    // unused.
    if (user.is_blocked) return err('FORBIDDEN', 'This account has been suspended.', 403)
    const hashedPassword = await hashPassword(newPassword)

    // Update the user's password — service-role so the UPDATE bypasses
    // own_rows RLS that would otherwise gate the row on app.current_user_id.
    // Column names come from the live schema descriptor, never hardcoded, and
    // the id is bound as the column's own type: a bare $2 arrives as text, and
    // on a uuid `id` (the canonical shape) every reset failed with 42883.
    const setParts = [`"${usersSchema.passwordColumn}" = $1`]
    if (usersSchema.updatedAtColumn) setParts.push(`"${usersSchema.updatedAtColumn}" = NOW()`)
    await executeWithUserContext(
      projectId,
      '',
      true,
      `UPDATE "${schemaName}"."users"
         SET ${setParts.join(', ')}
         WHERE id = $2${userIdCast(usersSchema)}`,
      [hashedPassword, user.id],
    )

    // Mark the reset token as used (single-use enforcement). The table's id is
    // the uuid this file creates it with.
    await db.$executeRawUnsafe(
      `UPDATE "${schemaName}"."_password_resets"
         SET used_at = NOW()
         WHERE id = $1::uuid`,
      reset.id,
    )

    // Revoke all existing sessions and pre-session tokens so compromised
    // sessions cannot survive a password reset.
    await revokeUserSessions(db, schemaName, String(user.id), { reason: 'password_reset' })

    // A session of its own whose sign-in method says how: an emailed reset
    // link, Supabase's 'recovery'.
    const { token: newToken } = await startSessionFor({
      projectId,
      env: mainAuthEnvironment(projectId),
      projectSecret: resolveJwtSecret(project.jwtSecret!),
      user: { id: user.id, email: user.email, role: user.role },
      method: 'recovery',
    })

    return ok({
      message: 'Password has been reset successfully.',
      token: newToken,
      user: { id: user.id, email: user.email, name: user.name },
    })
  } catch (error: any) {
    console.error('Reset password error:', error?.message ?? error)
    return err('INTERNAL_ERROR', 'Failed to reset password', 500)
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// EMAIL VERIFICATION + MAGIC LINKS
// ═══════════════════════════════════════════════════════════════════════════════

/** Lazily create a single-use auth-token table (same pattern as _password_resets). */
async function ensureTokenTable(db: WorkspaceRawClient, schemaName: string, tableName: string): Promise<void> {
  await db.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "${schemaName}"."${tableName}" (
      id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
      email      TEXT        NOT NULL,
      token      TEXT        NOT NULL UNIQUE,
      expires_at TIMESTAMPTZ NOT NULL,
      used_at    TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `)
  await db.$executeRawUnsafe(
    `CREATE INDEX IF NOT EXISTS "${tableName}_token_idx" ON "${schemaName}"."${tableName}" (token)`,
  )
  // Every resend/verify flow looks rows up by email. Reserved (_-prefixed)
  // tables are platform-managed and excluded from the autonomy probes, so this
  // table must ship with its indexes — nothing will retrofit them later.
  await db.$executeRawUnsafe(
    `CREATE INDEX IF NOT EXISTS "${tableName}_email_idx" ON "${schemaName}"."${tableName}" (email)`,
  )
  // Opportunistic cleanup keeps these tables tiny.
  await db.$executeRawUnsafe(
    `DELETE FROM "${schemaName}"."${tableName}" WHERE expires_at < NOW()`,
  ).catch(() => {})
}

/**
 * Ensure the users table can record verification state (metadata-only ADD).
 *
 * Accounts that already exist when the column is first added are recorded as
 * VERIFIED: they signed up while the project asked nothing of them, and adding
 * the column used to mark every one of them unverified, so a project that then
 * required verification locked out its whole existing user base at sign-in.
 * Rows inserted afterwards start unverified (the default flips to FALSE in the
 * same transaction, and buildUserInsert writes `false` explicitly anyway).
 *
 * Once the column exists this is a catalog read, not an ALTER, so it takes no
 * table lock on the sign-up path.
 */
export async function ensureEmailVerifiedColumn(projectId: string, schemaName: string): Promise<void> {
  // The project's database, in its region. Outside the catches below: an
  // unreachable region must fail the caller, not skip the column silently.
  const db = await workspaceRawClient(projectId)
  const present = await db.$queryRawUnsafe<unknown[]>(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = 'users' AND column_name = 'email_verified'`,
    schemaName,
  ).catch(() => [] as unknown[])
  if (present.length > 0) return
  await db.$transaction([
    db.$executeRawUnsafe(
      `ALTER TABLE "${schemaName}"."users" ADD COLUMN IF NOT EXISTS "email_verified" BOOLEAN NOT NULL DEFAULT TRUE`,
    ),
    db.$executeRawUnsafe(
      `ALTER TABLE "${schemaName}"."users" ALTER COLUMN "email_verified" SET DEFAULT FALSE`,
    ),
  ]).catch(() => {})
}

/**
 * Whether the users table records verification at all. A table without the
 * column has never been asked to, so every account in it counts as verified.
 */
export async function hasEmailVerifiedColumn(projectId: string, schemaName: string): Promise<boolean> {
  const db = await workspaceRawClient(projectId)
  const rows = await db.$queryRawUnsafe<unknown[]>(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = 'users' AND column_name = 'email_verified'`,
    schemaName,
  )
  return rows.length > 0
}

/**
 * Add the column for a request that needs it: a sign-up while verification is
 * required on a project that turned it on before the switch added the column,
 * or the admin users API setting `emailVerified`. As one governed change
 * (lib/changes/ledger.ts), so it is in the project's history and the schema
 * baseline moves with it. Added any other way, Backenly's own drift check
 * reported it as a change made outside the governed pipeline.
 *
 * A preview branch's schema is not in production's history: it gets the
 * column directly, as everything else on a branch does.
 */
export async function addEmailVerifiedColumn(projectId: string, schemaName: string): Promise<void> {
  if (await hasEmailVerifiedColumn(projectId, schemaName)) return
  if (schemaName !== workspaceSchemaName(projectId)) return ensureEmailVerifiedColumn(projectId, schemaName)
  const { governedChange } = await import('@/lib/changes/ledger')
  await governedChange(projectId, 'Record whether each user’s email is verified', () =>
    ensureEmailVerifiedColumn(projectId, schemaName),
  )
}

/**
 * Turning "Require a verified email" on: every account that exists at that
 * moment counts as verified, as the Auth page says ("People who signed up
 * earlier count as verified"). The column is added with them recorded as
 * verified or, where it is already there, set for them: a row written false
 * before this (by a sign-up while verification was off) would otherwise be
 * locked out by the switch. Runs inside the governed change that saves the
 * setting (lib/services/auth-email-policy.ts).
 */
export async function verifyExistingUsers(projectId: string, schemaName: string): Promise<void> {
  if (!(await hasEmailVerifiedColumn(projectId, schemaName))) return ensureEmailVerifiedColumn(projectId, schemaName)
  await executeWithUserContext(
    projectId,
    '',
    true,
    `UPDATE "${schemaName}"."users" SET "email_verified" = TRUE WHERE "email_verified" IS DISTINCT FROM TRUE`,
  )
}

/** Look up a single-use token row and validate expiry/reuse. */
async function consumeToken(
  db: WorkspaceRawClient,
  schemaName: string,
  tableName: string,
  token: string,
): Promise<{ email: string } | { error: string }> {
  const rows = await db.$queryRawUnsafe<any[]>(
    `SELECT id, email, expires_at, used_at FROM "${schemaName}"."${tableName}" WHERE token = $1 LIMIT 1`,
    token,
  ).catch(() => [] as any[])
  if (rows.length === 0) return { error: 'Invalid or expired link.' }
  const row = rows[0]
  if (row.used_at) return { error: 'This link has already been used.' }
  if (new Date(row.expires_at) < new Date()) return { error: 'This link has expired. Please request a new one.' }
  // ensureTokenTable creates the id as uuid. A bare $1 arrives as text, which a
  // uuid column refuses (42883), so no link could be consumed.
  await db.$executeRawUnsafe(
    `UPDATE "${schemaName}"."${tableName}" SET used_at = NOW() WHERE id = $1::uuid`,
    row.id,
  )
  return { email: row.email }
}

/** The resend answer while sign-in requires a verified email, the same for every address. */
export const VERIFICATION_LINK_SENT_MESSAGE = 'If an account with that email exists, a verification link has been sent.'
/** The resend answer while it does not: nothing is sent to anyone, so it says so. */
export const VERIFICATION_OFF_MESSAGE = 'Email verification is off for this project, so no link was sent.'

/**
 * POST /auth/resend-verification (also fired non-blocking on signup)
 * Generates a 24h verification token and emails it. Always 200, and the same
 * answer for every address: it never says whether the email exists or is
 * already verified. While the project does not require verification nothing
 * is sent, and the answer says that instead of claiming a link went out.
 *
 * `throttled`: the route's per-address budget ran out. The answer is the one
 * any address gets, and nothing is sent.
 */
export async function requestEmailVerification(
  projectId: string,
  emailRaw: unknown,
  opts: { throttled?: boolean } = {},
): Promise<AuthFlowResult> {
  try {
    const project = await authorizingProject(projectId)
    if (!project) return err('NOT_FOUND', 'Project not found', 404)

    const email = typeof emailRaw === 'string' ? emailRaw.toLowerCase().trim() : undefined
    if (!email) return err('BAD_REQUEST', 'email is required', 400)

    const { getAuthEmailContext } = await import('@/lib/services/end-user-auth-email')
    if (!(await getAuthEmailContext(projectId)).requireEmailVerification) return ok({ message: VERIFICATION_OFF_MESSAGE })

    // After the answer, as for a reset: whether a link goes out depends on the
    // account existing and being unverified, and the time must not say which.
    if (!opts.throttled) afterAnswering('EmailVerification', () => issueEmailVerification(projectId, email))
    return ok({ message: VERIFICATION_LINK_SENT_MESSAGE })
  } catch (error: any) {
    console.error('Request email verification error:', error?.message ?? error)
    return err('INTERNAL_ERROR', 'Failed to send verification email', 500)
  }
}

/**
 * Store a verification token for an unverified account and email it. Nothing
 * for any other address, and nothing where the users table does not record
 * verification: nobody there is waiting for a link. It never adds the column
 * itself; only the governed switch does (verifyExistingUsers).
 */
async function issueEmailVerification(projectId: string, typed: string): Promise<void> {
  const schemaName = `workspace_${projectId}`
  if (!(await hasEmailVerifiedColumn(projectId, schemaName))) return
  const db = await workspaceRawClient(projectId)
  await ensureTokenTable(db, schemaName, '_email_verifications')

  // Whatever its capitals; the link is stored and sent for the address as the account holds it.
  const account = (
    await resolveEndUserByEmail<{ id: string; email: string; email_verified: boolean }>(
      projectId, schemaName, typed, '"id", "email", "email_verified"',
    ).catch(() => null)
  )?.user
  const email = account?.email ?? typed

  if (account && !account.email_verified) {
    const token = crypto.randomBytes(32).toString('hex')
    await db.$executeRawUnsafe(
      `DELETE FROM "${schemaName}"."_email_verifications" WHERE email = $1 AND used_at IS NULL`,
      email,
    )
    await db.$executeRawUnsafe(
      `INSERT INTO "${schemaName}"."_email_verifications" (email, token, expires_at) VALUES ($1, $2, $3)`,
      email, token, new Date(Date.now() + 24 * 60 * 60 * 1000),
    )
    try {
      const { getAuthEmailContext, sendEndUserVerificationEmail } =
        await import('@/lib/services/end-user-auth-email')
      const emailCtx = await getAuthEmailContext(projectId)
      await sendEndUserVerificationEmail(projectId, email, token, emailCtx)
    } catch (mailErr: any) {
      console.warn('[EmailVerification] send failed (non-fatal):', mailErr?.message)
    }
  }
}

/**
 * POST /auth/verify-email { token } (also served as a hosted GET link target)
 * Consumes the token and marks the user verified.
 */
export async function verifyEndUserEmail(projectId: string, tokenRaw: unknown): Promise<AuthFlowResult> {
  try {
    const project = await authorizingProject(projectId)
    if (!project) return err('NOT_FOUND', 'Project not found', 404)

    const token = typeof tokenRaw === 'string' ? tokenRaw.trim() : undefined
    if (!token) return err('BAD_REQUEST', 'token is required', 400)

    const schemaName = `workspace_${projectId}`
    const db = await workspaceRawClient(projectId)
    // No table, no column added: a link exists only where a sign-up was asked
    // to verify, which needed both, and a made-up token finds no row either way.
    const consumed = await consumeToken(db, schemaName, '_email_verifications', token)
    if ('error' in consumed) return err('BAD_REQUEST', consumed.error, 400)

    await executeWithUserContext(
      projectId,
      '', true,
      `UPDATE "${schemaName}"."users" SET "email_verified" = TRUE WHERE email = $1`,
      [consumed.email],
    )

    return ok({ verified: true, email: consumed.email, message: 'Email verified successfully.' })
  } catch (error: any) {
    console.error('Verify email error:', error?.message ?? error)
    return err('INTERNAL_ERROR', 'Failed to verify email', 500)
  }
}

/**
 * POST /auth/magic-link { email }
 * Passwordless sign-in: emails a single-use, 15-minute link. Creates the
 * account on first use (standard magic-link semantics) with a random password
 * hash, so the flow works for both new and returning users. Always 200.
 */
export async function requestMagicLink(projectId: string, emailRaw: unknown, redirectToRaw?: unknown): Promise<AuthFlowResult> {
  try {
    const project = await authorizingProject(projectId)
    if (!project) return err('NOT_FOUND', 'Project not found', 404)
    if (!project.jwtSecret || project.jwtSecret.length < 32) {
      return err('INTERNAL_ERROR', 'Authentication is not configured for this project.', 503)
    }

    // The plain form sign-up accepts, at most 254 characters: anything else is
    // refused here, before it is stored or mailed (lib/email/address.ts).
    const email = typeof emailRaw === 'string' ? emailRaw.toLowerCase().trim() : undefined
    if (!email || !isDeliverableAddress(email)) {
      return err('BAD_REQUEST', 'A valid email is required', 400)
    }

    const { getAuthEmailContext, sendEndUserMagicLinkEmail } =
      await import('@/lib/services/end-user-auth-email')
    const emailCtx = await getAuthEmailContext(projectId)
    if (!emailCtx.magicLinksEnabled) {
      return err('FORBIDDEN', 'Magic-link sign-in is disabled for this project.', 403)
    }

    // Where the link sends the person once they sign in: `redirectTo`, when
    // it is the App URL's origin or a connected frontend of the project
    // (allowedSignInRedirect, the OAuth start's rule), and the App URL
    // otherwise. Refused here, not after the link is opened, so the app's
    // developer sees it. It depends only on the address asked for, so it says
    // nothing about which emails have accounts.
    let redirectTo: string | null = null
    if (redirectToRaw !== undefined && redirectToRaw !== null && redirectToRaw !== '') {
      if (typeof redirectToRaw !== 'string') return err('VALIDATION_ERROR', 'redirectTo must be a URL.', 400)
      const { allowedSignInRedirect } = await import('@/lib/services/end-user-redirect')
      const allowed = await allowedSignInRedirect(projectId, redirectToRaw, emailCtx.appUrl)
      if ('refused' in allowed) return err('REDIRECT_NOT_ALLOWED', `The link was not sent: redirectTo ${allowed.refused}`, 400)
      redirectTo = allowed.url
    }

    const schemaName = `workspace_${projectId}`
    const db = await workspaceRawClient(projectId)
    const issue = async () => {
      await ensureTokenTable(db, schemaName, '_magic_links')
      const token = crypto.randomBytes(32).toString('hex')
      await db.$executeRawUnsafe(
        `DELETE FROM "${schemaName}"."_magic_links" WHERE email = $1 AND used_at IS NULL`,
        email,
      )
      await db.$executeRawUnsafe(
        `INSERT INTO "${schemaName}"."_magic_links" (email, token, expires_at) VALUES ($1, $2, $3)`,
        email, token, new Date(Date.now() + 15 * 60 * 1000),
      )
      try {
        await sendEndUserMagicLinkEmail(projectId, email, token, emailCtx, redirectTo)
      } catch (mailErr: any) {
        console.warn('[MagicLink] send failed (non-fatal):', mailErr?.message)
      }
    }

    if (await signUpsAllowed(projectId)) {
      await issue()
    } else {
      // A project whose team creates its accounts (lib/services/end-user-signup-policy.ts):
      // a link only for an address that has an account, decided after the
      // answer, so the answer and its time are the same for every address and
      // nothing is stored or sent for one with no account.
      afterAnswering('MagicLink', async () => {
        if (await endUserExists(projectId, schemaName, email)) await issue()
      })
    }

    return ok({ message: 'If that email is valid, a sign-in link has been sent.' })
  } catch (error: any) {
    console.error('Request magic link error:', error?.message ?? error)
    return err('INTERNAL_ERROR', 'Failed to send magic link', 500)
  }
}

/**
 * POST /auth/magic-link/verify { token } (also served by the hosted GET /auth/magic)
 * Consumes the token, creates the user if this is their first sign-in, marks
 * the email verified (they proved inbox ownership), and returns a session JWT.
 */
export async function verifyMagicLink(projectId: string, tokenRaw: unknown): Promise<AuthFlowResult> {
  try {
    const project = await authorizingProject(projectId)
    if (!project) return err('NOT_FOUND', 'Project not found', 404)
    if (!project.jwtSecret || project.jwtSecret.length < 32) {
      return err('INTERNAL_ERROR', 'Authentication is not configured for this project.', 503)
    }

    const token = typeof tokenRaw === 'string' ? tokenRaw.trim() : undefined
    if (!token) return err('BAD_REQUEST', 'token is required', 400)

    const schemaName = `workspace_${projectId}`
    const db = await workspaceRawClient(projectId)
    await ensureTokenTable(db, schemaName, '_magic_links')

    const consumed = await consumeToken(db, schemaName, '_magic_links', token)
    if ('error' in consumed) return err('BAD_REQUEST', consumed.error, 400)
    const email = consumed.email

    const usersSchema = await ensureAuthUsersTable(projectId, { email })
    // Recorded only where the table records verification; without the column
    // every account already counts as verified, and none is added here.
    const tracksVerification = usersSchema.columns.has('email_verified')

    // The account the link's address names, whatever its capitals: a first
    // link to `ana@…` for an account made as `Ana@…` signs that account in,
    // instead of creating a second one.
    const found = (
      await resolveEndUserByEmail<any>(
        projectId,
        schemaName,
        email,
        `"id", "email"${usersSchema.hasName ? ', "name"' : ''}${usersSchema.hasRole ? ', "role"' : ''}${usersSchema.hasIsBlocked ? ', "is_blocked"' : ''}`,
      ).catch(() => null)
    )
    let users: any[] = found?.user ? [found.user] : []
    // Two accounts that differ only in capitals: the link names neither, and
    // no third one is made. The answer an expired link gets.
    if (found?.ambiguous) return err('BAD_REQUEST', 'Invalid or expired link.', 400)

    // A suspended account is refused before it is verified or signed in, with
    // the answer sign-in and refresh give it.
    if (users[0]?.is_blocked) return err('FORBIDDEN', 'This account has been suspended.', 403)

    if (users.length === 0) {
      // A project whose team creates its accounts never makes one here
      // (lib/services/end-user-signup-policy.ts). The link was consumed, and
      // the answer is the one an expired link gets.
      if (!(await signUpsAllowed(projectId))) {
        return err('BAD_REQUEST', 'Invalid or expired link.', 400)
      }
      // A first link is a sign-up, so a new account is held to the plan's
      // monthly active users cap like every other way in (sign-up, email codes,
      // OAuth and the admin users API); people who have an account keep
      // signing in. This path alone skipped it.
      const mau = await canAcceptNewEndUser(projectId)
      if (!mau.allowed) return err('FORBIDDEN', mau.message ?? 'Sign-ups are temporarily unavailable for this app.', 403)
      // First sign-in: create the account with an unguessable password hash.
      const { buildUserInsert } = await import('@/lib/services/end-user-auth-table')
      const randomPassword = await hashPassword(crypto.randomBytes(32).toString('hex'))
      const plan = await buildUserInsert(usersSchema, {
        email,
        [usersSchema.passwordColumn]: randomPassword,
        name: email.split('@')[0],
        email_verified: true,
      })
      users = await executeWithUserContext<any>(projectId, '', true, plan.sql, plan.values)
      if (users.length === 0) {
        return err('INTERNAL_ERROR', 'Failed to create account', 500)
      }
      // A first magic-link sign-in IS a sign-up — subscribers to
      // auth.user.created must hear about it like any password sign-up.
      void emitEndUserCreated(projectId, {
        id: users[0]?.id,
        email,
        name: users[0]?.name ?? null,
        created_at: users[0]?.created_at,
      })
    } else if (tracksVerification) {
      // Clicking the emailed link proves inbox ownership.
      await executeWithUserContext(
        projectId,
        '', true,
        `UPDATE "${schemaName}"."users" SET "email_verified" = TRUE WHERE email = $1`,
        [users[0].email],
      ).catch(() => {})
    }

    const user = users[0]
    // An emailed one-time link: 'otp', as Supabase names a link and a code alike.
    const { token: sessionToken } = await startSessionFor({
      projectId,
      env: mainAuthEnvironment(projectId),
      projectSecret: resolveJwtSecret(project.jwtSecret!),
      user: { id: user.id, email: user.email, role: user.role },
      method: 'otp',
    })

    trackEndUserActive(projectId, String(user.id), user.email).catch(() => {})
    stampLastLogin(projectId, user.id).catch(() => {})

    return ok({
      token: sessionToken,
      user: { id: user.id, email: user.email, name: user.name ?? null },
    })
  } catch (error: any) {
    console.error('Verify magic link error:', error?.message ?? error)
    return err('INTERNAL_ERROR', 'Failed to verify magic link', 500)
  }
}
