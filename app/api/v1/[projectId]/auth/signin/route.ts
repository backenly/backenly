export const dynamic = 'force-dynamic'

import { NextRequest } from 'next/server'
import { clientIp } from '@/lib/security/auth-rate-limit'
import { admitSigninAttempt, admitSigninRequest } from '@/lib/security/end-user-signin-limit'
import { throttledV1Response } from '@/lib/security/rate-limit-response'
import { carriesInternalToken, isPlatformProbe } from '@/lib/security/platform-probe'
import { createErrorResponse, createSuccessResponse, ErrorCodes } from '@/lib/api/v1/errors'
import { signInSchema } from '@/lib/api/v1/schemas'
import { validateRequestBody } from '@/lib/validation/schemas'
import { workspaceRawClient } from '@/lib/data-plane/regional'
import { checkEndUserPassword, endUserPasswordWriter, replaceImportedPasswordHash, startPasswordCheckTimer } from '@/lib/auth/end-user-password'
import { resolveEndUserByEmail, stampLastLogin } from '@/lib/services/end-user-auth-table'
import { trackEndUserActive } from '@/lib/quota/kernel'
import { sanitizeDiagnostic } from '@/lib/errors/diagnostic-sanitize'
import { startSessionFor } from '@/lib/auth/end-user-session'
import { resolveJwtSecret } from '@/lib/services/jwtSecretManager'
import { recordedV1 } from '@/lib/traffic/recorded-v1'
import { type AuthEnvironment } from '@/lib/branches/auth-environment'
import { inAuthEnvironment } from '@/lib/branches/next-auth-environment'
import { authorizingProject } from '@/lib/auth-projection/read'

/**
 * POST /v1/{projectId}/auth/signin
 *
 * Authenticates an END USER of the project — NOT a Backenly platform developer.
 * Reads from workspace_{projectId}.users — isolated from the platform User table.
 * With a preview branch's key it reads the branch's `users` and issues a token
 * only that branch accepts (lib/branches/auth-environment.ts).
 */
async function handlePOST(request: NextRequest, props: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await props.params
  return inAuthEnvironment(request, projectId, (env) => signIn(request, projectId, env))
}

async function signIn(request: NextRequest, projectId: string, env: AuthEnvironment): Promise<Response> {
  try {

    // Throttled per project, on FAILED attempts per address and per account,
    // under a ceiling on all attempts per address. Successful sign-ins are
    // never what runs a budget out: lib/security/end-user-signin-limit.ts has
    // what counting them did to real users.
    const ip = clientIp(request)
    // Backenly's own contract probe is not counted (lib/security/platform-probe.ts),
    // and whether a request is the probe depends on the address in its body. So a
    // request carrying the internal-traffic token is counted once that address is
    // known, below; every other request is counted here, before anything else.
    const mayBeProbe = carriesInternalToken(request)
    if (!mayBeProbe) {
      const limit = await admitSigninRequest(projectId, ip)
      if (!limit.allowed) return throttledV1Response(limit, 'RATE_LIMITED')
    }

    // Validate project exists. Existence and the signing secret are all this
    // route reads of it: the region's copy while it is fresh, home otherwise.
    const project = await authorizingProject(projectId)

    if (!project) {
      return createErrorResponse(ErrorCodes.NOT_FOUND, 'Project not found', 404)
    }

    if (!project.jwtSecret || project.jwtSecret.length < 32) {
      return createErrorResponse(
        ErrorCodes.NOT_FOUND,
        'Authentication is not configured for this project.',
        503
      )
    }

    // Validate request body
    const validation = await validateRequestBody(signInSchema, request)
    if (!validation.success) {
      const refused = validation as { success: false; error: string; fields?: Record<string, string[]> }
      return createErrorResponse(ErrorCodes.VALIDATION_ERROR, refused.error, 400, refused.fields ? { fields: refused.fields } : undefined)
    }

    const { email, password } = validation.data

    const probe = mayBeProbe && isPlatformProbe(request, email)
    if (mayBeProbe && !probe) {
      const limit = await admitSigninRequest(projectId, ip)
      if (!limit.allowed) return throttledV1Response(limit, 'RATE_LIMITED')
    }

    // The failure budgets, per address and per account. The account one is
    // what stops distributed stuffing: a botnet spends one attempt per address
    // and never trips a per-address limit, but every guess at one account
    // lands in the same bucket.
    //
    // Spent now and refunded once the password proves correct, below. Keyed on
    // the address as typed (normalised), never on whether it exists: a
    // different answer for real accounts would confirm which ones are real.
    const attempt = probe ? null : await admitSigninAttempt(projectId, ip, email)
    if (attempt?.denied) return throttledV1Response(attempt.denied, 'RATE_LIMITED')
    const schemaName = env.schemaName
    // The users table is in the project's database, in its region. Asked of
    // any other database it would not exist, and sign-in would answer that
    // authentication is not enabled.
    const db = await workspaceRawClient(projectId)

    // Check if users table exists
    const tableCheck = await db.$queryRawUnsafe<{ exists: boolean }[]>(
      `SELECT EXISTS (
        SELECT 1 FROM information_schema.tables
        WHERE table_schema = $1 AND table_name = 'users'
      ) AS exists`,
      schemaName
    )

    if (!tableCheck[0]?.exists) {
      return createErrorResponse(
        ErrorCodes.NOT_FOUND,
        'Authentication is not enabled for this project.',
        404
      )
    }

    // Detect which column stores the password hash — some schemas use 'password', others 'password_hash'
    const pwColRows = await db.$queryRawUnsafe<{ column_name: string }[]>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = 'users'
       AND column_name IN ('password', 'password_hash') LIMIT 1`,
      schemaName
    )
    const pwCol = pwColRows[0]?.column_name ?? 'password'

    // Detect optional columns
    const optColRows = await db.$queryRawUnsafe<{ column_name: string }[]>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = 'users'
       AND column_name IN ('role', 'is_blocked', 'email_verified')`,
      schemaName
    )
    const optCols = new Set(optColRows.map(r => r.column_name))
    const selectCols = ['id', 'email', `"${pwCol}"`, 'name', ...(optCols.has('role') ? ['"role"'] : []), ...(optCols.has('is_blocked') ? ['"is_blocked"'] : []), ...(optCols.has('email_verified') ? ['"email_verified"'] : [])].join(', ')

    // Sign-in must read the users row to verify the password hash. At this
    // moment the caller has no session-context user id yet, so RLS would
    // hide the row. Run as service-role — sign-in is a platform-internal
    // privileged operation, exactly what the service-role escape hatch is for.
    //
    // The account stored with exactly the spelling typed wins; otherwise the
    // one whose address differs from it only in capitals. Two of those, and
    // neither typed exactly, is no account: the same refusal as a wrong password.
    const { user } = await resolveEndUserByEmail<any>(projectId, schemaName, email, selectCols)
    const storedHash: string | undefined = user
      ? (user[pwCol] ?? user.password ?? user.password_hash)
      : undefined

    // ── Both paths cost the same ────────────────────────────────────────────
    //
    // The message for an unknown address and a wrong password was already
    // identical, and the TIMING was not: a missing user returned immediately
    // while a real one paid for a bcrypt comparison first. bcrypt is tuned to
    // be slow, so that gap is tens of milliseconds and trivially measurable
    // over a few samples. It is a working account-enumeration oracle wearing
    // the right error message.
    //
    // So an absent user is compared against a decoy hash generated at the same
    // cost factor the product issues. The comparison cannot succeed and its
    // result is discarded; the only thing wanted is the work.
    // A hash an import brought (Firebase's scrypt) is accepted here too, once:
    // lib/auth/end-user-password.ts.
    //
    // The paths still do different work (a Firebase hash costs one scrypt more),
    // so every failure is held to the same moment after the check began, and a
    // wrong password never tells which kind of account, or none, it met.
    const checkTimer = startPasswordCheckTimer()
    const check = await checkEndUserPassword(password, storedHash)

    if (!check.valid) {
      await checkTimer.failed()
      return createErrorResponse(ErrorCodes.UNAUTHORIZED, 'Invalid email or password', 401)
    }

    // The password is right, so this attempt was not a guess: it gives back
    // what it drew from the failure budgets. Before the suspension and
    // verification answers, which refuse someone who knows the password.
    await attempt?.credentialsVerified()

    // An imported hash is replaced with Backenly's bcrypt now that the password
    // is known. A failure leaves the imported hash, which still works next time.
    if (check.rehash && storedHash) {
      await replaceImportedPasswordHash(password, storedHash, endUserPasswordWriter(projectId, schemaName, pwCol, user.email))
        .catch((e) => console.warn('[signin] could not replace an imported password hash:', e?.message ?? 'unknown'))
    }

    // ── Suspension is disclosed only to someone who proved the password ─────
    //
    // This check used to run BEFORE the password was verified, so anyone could
    // submit any address with a junk password and learn from the 403 both that
    // the account exists and that it is suspended. That is enumeration with no
    // credential at all, and it undid the matched messages above.
    //
    // After verification, the only caller who can see it is the account holder,
    // who is entitled to know why they cannot get in.
    if (user.is_blocked) {
      return createErrorResponse(ErrorCodes.FORBIDDEN, 'This account has been suspended.', 403)
    }

    // Email-verification gate — opt-in via ProjectAuthConfig. Only blocks when
    // the column exists AND is explicitly false, so legacy users tables
    // without the column are unaffected. Not on a preview branch, which cannot
    // send the verification email whose link would lift it.
    if (user.email_verified === false && !env.branch) {
      const { getAuthEmailContext } = await import('@/lib/services/end-user-auth-email')
      const emailCtx = await getAuthEmailContext(projectId)
      if (emailCtx.requireEmailVerification) {
        return createErrorResponse(
          ErrorCodes.FORBIDDEN,
          'Please verify your email before signing in. Check your inbox for the verification link.',
          403,
          { reason: 'EMAIL_NOT_VERIFIED' },
        )
      }
    }

    // A session of its own (lib/auth/end-user-sessions.ts), started as every sign-in starts one.
    const { token } = await startSessionFor({
      projectId,
      env,
      projectSecret: resolveJwtSecret(project.jwtSecret),
      user: { id: user.id, email: user.email, role: user.role },
      method: 'password',
      userAgent: request.headers.get('user-agent'),
      ip,
    })

    // Count this end-user as active for the month (MAU tracking — never blocks).
    // A preview branch's test users are not the month's active users.
    if (!env.branch) trackEndUserActive(projectId, String(user.id), user.email, { platformProbe: probe }).catch(() => {})
    // Stamp last_login so the Auth dashboard's "active · 30d" metric is real.
    stampLastLogin(projectId, user.id, schemaName).catch(() => {})

    return createSuccessResponse({
      user: { id: user.id, email: user.email, name: user.name, role: user.role ?? 'user' },
      token,
    })
  } catch (error: any) {
    console.error('Signin error:', error)
    const safe = sanitizeDiagnostic(error)
    return createErrorResponse(
      ErrorCodes.INTERNAL_ERROR,
      safe ? `Could not sign in — ${safe}` : 'Could not sign in.',
      500,
    )
  }
}

export const POST = recordedV1(handlePOST)
