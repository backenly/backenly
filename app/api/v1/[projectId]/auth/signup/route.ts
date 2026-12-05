export const dynamic = 'force-dynamic'

import { NextRequest } from 'next/server'
import { clientIp } from '@/lib/security/auth-rate-limit'
import { admitExistenceCheck, admitSignupRequest } from '@/lib/security/end-user-signup-limit'
import { throttledV1Response } from '@/lib/security/rate-limit-response'
import { carriesInternalToken, isPlatformProbe } from '@/lib/security/platform-probe'
import { createErrorResponse, createSuccessResponse, ErrorCodes } from '@/lib/api/v1/errors'
import { signUpSchema } from '@/lib/api/v1/schemas'
import { validateRequestBody } from '@/lib/validation/schemas'
import { prisma } from '@/lib/db'
import { hashPassword } from '@/lib/auth/password'
import { executeWithUserContext } from '@/lib/services/workspace-rls'
import { ensureAuthUsersTable, buildUserInsert, AuthNotProvisionedError } from '@/lib/services/end-user-auth-table'
import { isCheckAccountAddress } from '@/lib/services/check-accounts'
import { canAcceptNewEndUser, trackEndUserActive } from '@/lib/quota/kernel'
import { sanitizeDiagnostic } from '@/lib/errors/diagnostic-sanitize'
import crypto from 'crypto'
import { recordedV1 } from '@/lib/traffic/recorded-v1'
import { emitEndUserCreated } from '@/lib/services/end-user-auth-events'
import { getAuthEmailContext } from '@/lib/services/end-user-auth-email'
import { addEmailVerifiedColumn, requestEmailVerification, VERIFY_BEFORE_SIGN_IN_MESSAGE } from '@/lib/services/end-user-auth-flows'
import { resolveJwtSecret } from '@/lib/services/jwtSecretManager'
import { startSessionFor } from '@/lib/auth/end-user-session'
import { SIGNUP_CLOSED_CODE, SIGNUP_CLOSED_MESSAGE, signUpsAllowed } from '@/lib/services/end-user-signup-policy'
import {
  SKIPPED_ON_BRANCH_SIGNUP,
  type AuthEnvironment,
} from '@/lib/branches/auth-environment'
import { inAuthEnvironment } from '@/lib/branches/next-auth-environment'
import { authorizingProject } from '@/lib/auth-projection/read'

/**
 * POST /v1/{projectId}/auth/signup
 *
 * Registers an END USER of the project — NOT a Backenly platform developer.
 * Users are stored in the project's own workspace schema: workspace_{projectId}.users
 * Completely isolated from the Backenly platform User table.
 *
 * The users table is brought to the auth contract by `ensureAuthUsersTable`
 * before any column is referenced — both the INSERT column list and the
 * RETURNING clause are built from the live schema, so an AI-generated table
 * with a missing column (e.g. no `role`) can no longer 500 signup.
 *
 * A request that presents a preview branch's key signs the user up on that
 * branch instead: its own `users` table, a token only that branch accepts, and
 * none of production's side effects (lib/branches/auth-environment.ts).
 */

/** The answer to a sign-up with the address of one of Backenly's own check accounts. */
const RESERVED_ADDRESS = 'This email address is reserved. Sign up with another one.'
async function handlePOST(request: NextRequest, props: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await props.params
  return inAuthEnvironment(request, projectId, (env) => signUp(request, projectId, env))
}

async function signUp(request: NextRequest, projectId: string, env: AuthEnvironment): Promise<Response> {
  try {
    // Throttled per project and address: every attempt under one cap, and the
    // "already registered" answer under a much tighter one, because it is the
    // existence oracle (lib/security/end-user-signup-limit.ts).
    const ip = clientIp(request)
    // Backenly's own contract probe is not counted (lib/security/platform-probe.ts),
    // and whether a request is the probe depends on the address in its body. So a
    // request carrying the internal-traffic token is counted once that address is
    // known, below; every other request is counted here, before anything else.
    const mayBeProbe = carriesInternalToken(request)
    if (!mayBeProbe) {
      const limit = await admitSignupRequest(projectId, ip)
      if (!limit.allowed) return throttledV1Response(limit, 'RATE_LIMITED')
    }

    // Validate project exists. Existence and the signing secret are all this
    // route reads of it: the region's copy while it is fresh, home otherwise.
    const project = await authorizingProject(projectId)

    if (!project) {
      return createErrorResponse(ErrorCodes.NOT_FOUND, 'Project not found', 404)
    }

    // Ensure project has a jwtSecret — generate one if missing
    let jwtSecret = project.jwtSecret
    if (!jwtSecret || jwtSecret.length < 32) {
      jwtSecret = crypto.randomBytes(48).toString('hex')
      await prisma.project.update({
        where: { id: projectId },
        data: { jwtSecret },
      })
    }

    // Validate request body
    const validation = await validateRequestBody(signUpSchema, request)
    if (!validation.success) {
      const refused = validation as { success: false; error: string; fields?: Record<string, string[]> }
      return createErrorResponse(ErrorCodes.VALIDATION_ERROR, refused.error, 400, refused.fields ? { fields: refused.fields } : undefined)
    }

    const { email, password, name } = validation.data

    const probe = mayBeProbe && isPlatformProbe(request, email)
    if (mayBeProbe && !probe) {
      const limit = await admitSignupRequest(projectId, ip)
      if (!limit.allowed) return throttledV1Response(limit, 'RATE_LIMITED')
    }

    // A project whose team creates its accounts (lib/services/end-user-signup-policy.ts):
    // the same refusal for every address, before anything looks one up, so it
    // says nothing about which addresses have accounts. Backenly's signed
    // probe still signs up its check accounts, or the contract sweep would
    // report the refusal as the project's sign-up being down.
    if (!probe && !(await signUpsAllowed(projectId))) {
      return createErrorResponse(SIGNUP_CLOSED_CODE, SIGNUP_CLOSED_MESSAGE, 403)
    }

    // The addresses of Backenly's own check accounts are signed up by its
    // signed probe only (lib/services/check-accounts.ts).
    if (isCheckAccountAddress(email) && !probe) {
      return createErrorResponse(ErrorCodes.VALIDATION_ERROR, RESERVED_ADDRESS, 400, { fields: { email: [RESERVED_ADDRESS] } })
    }

    // The probe's sign-ups are Backenly's own checks: they do not use the
    // project's monthly active users or trip its cap, and need no verified
    // address. Every other sign-up does, whatever its address.
    const isInternalTest = probe

    // Guarantee the users table satisfies the auth contract — creates it when
    // missing, self-heals a drifted one (adds `role` / `is_blocked` / a
    // password column / timestamps as needed). All additions are
    // non-destructive metadata-only operations on PG 11+. On a preview branch
    // it is the branch's own `users` table.
    const schema = await ensureAuthUsersTable(projectId, { email }, env.schemaName)
    const schemaName = schema.schemaName

    // Check if user already exists in workspace schema.
    // Signup is a server-side admin operation — the user does NOT yet have a
    // session-context user id, so we run as service-role to bypass RLS that
    // would otherwise reject the SELECT/INSERT (PG 42501).
    //
    // The answer is the existence oracle, so it is budgeted before it is looked
    // up, and given back when the address turns out to be free.
    const check = probe ? null : await admitExistenceCheck(projectId, ip)
    if (check?.denied) return throttledV1Response(check.denied, 'RATE_LIMITED')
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
      return createErrorResponse(ErrorCodes.CONFLICT, 'An account with this email already exists', 409)
    }
    await check?.addressFree()

    // MAU cap (Plan-driven): once this project hits its monthly-active-user
    // limit, NEW sign-ups are blocked — existing users keep working. The
    // owner is prompted (in-app) to upgrade. Fail-open inside the kernel. A
    // preview branch's test users are not the month's active users, so they
    // neither count nor get capped.
    if (!isInternalTest && !env.branch) {
      const mau = await canAcceptNewEndUser(projectId)
      if (!mau.allowed) {
        return createErrorResponse(ErrorCodes.FORBIDDEN, mau.message ?? 'Sign-ups are temporarily unavailable for this app.', 403)
      }
    }

    // Email verification is the project's choice (ProjectAuthConfig, off by
    // default). A project that never turned it on is left exactly as it was: no
    // column added, no email sent. One that did has the column from the switch
    // that turned it on; a project that turned it on before the switch added
    // it gets it here, BEFORE this insert, as a governed change, because
    // adding it grandfathers rows that exist at that moment and this new
    // account must not be one. Never on a preview branch: the emailed link
    // carries no key, so it could not say which branch it belongs to
    // (SKIPPED_ON_BRANCH_SIGNUP).
    const requireVerification =
      !isInternalTest && !env.branch && (await getAuthEmailContext(projectId)).requireEmailVerification
    if (requireVerification) await addEmailVerifiedColumn(projectId, schemaName)

    const hashedPassword = await hashPassword(password)
    const displayName = name || email.split('@')[0]

    // Build a schema-tolerant INSERT: only columns that exist are referenced,
    // CHECK constraints are honoured, and RETURNING lists existing columns
    // only. `password` / `password_hash` are both supplied — the builder
    // keeps whichever the developer's table actually uses.
    const plan = await buildUserInsert(schema, {
      id: crypto.randomUUID(),
      email,
      name: displayName,
      username: email.split('@')[0],
      password: hashedPassword,
      password_hash: hashedPassword,
      // Where the table records verification: verified unless the project
      // requires it, as Supabase records an address confirmed at sign-up while
      // confirmation is off. Written false, a sign-up while verification was
      // off was locked out the day the project turned it on.
      email_verified: !requireVerification,
    })

    // INSERT under service-role so RLS policies (own_rows, public_read, etc.)
    // on the users table don't block the very first signup — the policies'
    // service-role escape hatch (current_setting('app.is_service_role')) is
    // designed exactly for this internal-platform path.
    const created = await executeWithUserContext<any>(projectId, '', true, plan.sql, plan.values)

    const user = created[0]

    // While sign-in requires a verified email, the new account gets no session:
    // the person verifies from the emailed link, then signs in. Supabase's
    // signUp answers the same way while email confirmation is on (a user and no
    // session). A session here let an unverified account read and write as
    // itself, and renew its token for good, while sign-in refused it.
    //
    // Otherwise signed with the RESOLVED secret, as every verifier reads it.
    // Provisioning stores the secret encrypted (JWTSecretManager.getOrCreateSecret),
    // and this route signed with the stored ciphertext, so a sign-up token
    // verified nowhere: the data plane served its holder as anonymous and
    // refresh refused it, until the user signed in again. A branch session is
    // signed with the branch's own secret, derived from that one, so it cannot
    // be presented to production (lib/branches/auth-environment.ts).
    const session = requireVerification
      ? null
      : await startSessionFor({
          projectId,
          env,
          projectSecret: resolveJwtSecret(jwtSecret),
          user: { id: user.id, email: user.email, role: user.role },
          method: 'password',
          userAgent: request.headers.get('user-agent'),
          ip,
        })

    // Production side effects. None of them runs for a preview branch, whose
    // response lists what it skipped: functions and webhooks are production
    // code and endpoints, and the active-user count is the bill.
    if (!env.branch) {
      // Count this new end-user toward the project's MAU for the month. Verifier
      // accounts are excluded inside trackEndUserActive itself.
      trackEndUserActive(projectId, String(user.id), email, { platformProbe: probe }).catch(() => {})

      // Notify webhook subscribers and fire on_signup AI functions (#599).
      // Emitted here, not by a database trigger: the `users` table deliberately
      // carries none, since it holds the bcrypt hash (Realtime once leaked it
      // by broadcasting row_to_json(NEW) from this table). The shared emitter
      // builds the payload from a fixed field list and skips reserved test accounts.
      void emitEndUserCreated(projectId, user, { platformProbe: probe })
    }

    // Non-blocking: the branded verification email (24h token), only where the
    // project requires verification. Sign-in enforces it; signup never waits on
    // SMTP. Reserved verifier accounts never get here (requireVerification is
    // false for them), so no orphaned `_email_verifications` row is left behind.
    if (requireVerification) {
      requestEmailVerification(projectId, email).catch(
        (err: any) => console.warn('[EmailVerification] signup send failed (non-fatal):', err?.message)
      )
    }

    // 201, as the runtime's signup answers and the contract probe expects: the
    // two implementations of one endpoint must not disagree on success (#147).
    // The account exists either way; without a session, the person is told to
    // verify the address and then sign in.
    if (!session) {
      return createSuccessResponse(
        { user, token: null, emailVerificationRequired: true, message: VERIFY_BEFORE_SIGN_IN_MESSAGE },
        undefined,
        201,
      )
    }
    return createSuccessResponse(
      { user, token: session.token, ...(env.branch ? { skippedOnBranch: SKIPPED_ON_BRANCH_SIGNUP } : {}) },
      undefined,
      201,
    )
  } catch (error: any) {
    if (error instanceof AuthNotProvisionedError) {
      return createErrorResponse(error.code, error.message, 503)
    }
    console.error('Signup error:', error)
    const safe = sanitizeDiagnostic(error)
    return createErrorResponse(
      ErrorCodes.INTERNAL_ERROR,
      safe ? `Could not create the account — ${safe}` : 'Could not create the account.',
      500,
    )
  }
}

export const POST = recordedV1(handlePOST)
