/**
 * SIX-DIGIT EMAIL CODES FOR AN APP'S OWN USERS
 * ============================================
 *
 *   POST /v1/{projectId}/auth/otp          { email, createUser? }  always the same 200
 *   POST /v1/{projectId}/auth/otp/verify   { email, code }         a session, or one neutral 400
 *   GET  /v1/{projectId}/auth/otp/link     the email's link: a page that asks before signing in
 *   POST /v1/{projectId}/auth/otp/link     signs in on this device
 *
 * An emailed link opens the phone's browser, outside an installed app, so a
 * person signing in to the app needs something to type into it instead. One
 * email carries both: the code first, then a link for whoever reads it on the
 * device they sign in on. Either one signs in, once: they are one row, and
 * using either consumes it.
 *
 * Off until a project turns it on (ProjectAuthConfig.emailCodesEnabled), like
 * magic links, so no project gains a way in it did not choose.
 *
 * ── What makes six digits enough ──────────────────────────────────────────────
 *
 * The rules of the platform's own codes (lib/auth/email-code.ts), in the
 * project's schema:
 *
 *   - only an HMAC of the code is stored, keyed from the environment's signing
 *     secret and bound to the purpose and the address, so a row that leaks is
 *     no code, and a code is good for one address only;
 *   - every guess is counted BEFORE it is compared, in one conditional UPDATE,
 *     so parallel guesses cannot spend more than five tries on a code; the
 *     fifth wrong one kills it;
 *   - success consumes it in one conditional UPDATE, so two parallel verifies
 *     of the right code start one session;
 *   - a new request replaces every unconsumed code for the address.
 *
 * ── Nothing here says who has an account ────────────────────────────────────
 *
 * A request is answered before anything that depends on the account runs
 * (afterAnswering), so the answer and its time are the same for every address.
 * Whether a code is then issued: for an address with an account, always; for
 * one without, only when an account may be created (`createUser`, which closed
 * sign-up forces false, lib/services/end-user-signup-policy.ts). Every failure
 * to verify, whatever its reason, is the same 400.
 *
 * Throttles are keyed before any lookup, so they say nothing either: per
 * address one a minute and five an hour, per address of origin twenty an hour,
 * a ceiling per project, and thirty verify attempts an hour per address of
 * origin. The email-link request takes the same per-address limit.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'crypto'
import { generateEmailCode, normalizeCode } from '@/lib/auth/email-code'
import { hashPassword } from '@/lib/auth/password'
import { startSessionFor } from '@/lib/auth/end-user-session'
import { authorizingProject } from '@/lib/auth-projection/read'
import { endUserTokenSecret, mainAuthEnvironment, type AuthEnvironment } from '@/lib/branches/auth-environment'
import { isRegionError, workspaceRawClient, type WorkspaceRawClient } from '@/lib/data-plane/regional'
import { sqlStateOf } from '@/lib/db/existing-rows'
import { isDeliverableAddress } from '@/lib/email/address'
import { canAcceptNewEndUser, trackEndUserActive } from '@/lib/quota/kernel'
import { AUTH_LIMITS, consume, refund, type RateLimitResult } from '@/lib/security/auth-rate-limit'
import { emitEndUserCreated } from '@/lib/services/end-user-auth-events'
import { getAuthEmailContext, sendEndUserEmailCode } from '@/lib/services/end-user-auth-email'
import {
  afterAnswering,
  endUserExists,
  type AuthFlowResult,
} from '@/lib/services/end-user-auth-flows'
import { buildUserInsert, ensureAuthUsersTable, resolveEndUserByEmail, stampLastLogin } from '@/lib/services/end-user-auth-table'
import { JWTSecretManager, resolveJwtSecret } from '@/lib/services/jwtSecretManager'
import { signUpsAllowed } from '@/lib/services/end-user-signup-policy'
import { executeWithUserContext } from '@/lib/services/workspace-rls'

export const EMAIL_CODES_TABLE = '_email_codes'
export const EMAIL_CODE_PURPOSE = 'signin'
export const EMAIL_CODE_MAX_ATTEMPTS = 5

/** The answer to every code request that is not refused outright. */
export const CODE_REQUESTED_MESSAGE = 'If that address can sign in here, a code is on its way to it.'
/** The answer to every failed verification: unknown address, wrong code, expired, used or locked. */
export const CODE_REFUSED_MESSAGE = 'That code is not valid. Check it, or ask for a new one.'
export const LINK_REFUSED_MESSAGE = 'This sign-in link is invalid, used or expired. Ask for a new code.'
export const CODES_OFF_MESSAGE = 'Sign-in by email code is off for this project.'

/** A code flow's answer; `throttled` when a limit refused it, for the route to answer as its runtime does. */
export interface CodeFlowResult extends AuthFlowResult {
  throttled?: RateLimitResult
}

const ok = (data: unknown): CodeFlowResult => ({ status: 200, body: { data } })
const err = (code: string, message: string, status: number): CodeFlowResult => ({ status, body: { error: { code, message } } })
const refused = (): CodeFlowResult => err('INVALID_CODE', CODE_REFUSED_MESSAGE, 400)
const throttledBy = (result: RateLimitResult): CodeFlowResult => ({
  status: result.outcome === 'store_unavailable' ? 503 : 429,
  body: { error: { code: 'RATE_LIMITED', message: 'Too many requests. Try again later.' } },
  throttled: result,
})

const qs = (schema: string) => `"${schema.replace(/"/g, '""')}"."${EMAIL_CODES_TABLE}"`
const normalizeEmail = (raw: unknown): string | null => {
  const email = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  return email && isDeliverableAddress(email) ? email : null
}

// ─── Throttles ────────────────────────────────────────────────────────────────

/**
 * The project-wide ceiling's key: every code one project mails in an hour. A
 * request that turns out to mail nothing gives its unit back (requestEmailCode),
 * so requests for addresses that get no code cannot use it up and stop code
 * sign-in for everyone.
 */
export const projectCodeCeilingKey = (projectId: string) => `v1:endUserEmailCode:project:${projectId}`

/**
 * The limits on mailing one address something that signs it in, keyed before
 * any lookup. `kind` keeps codes and links in their own buckets, with the same
 * numbers. The address-of-origin and project limits are the code request's own;
 * the link request keeps its existing per-origin limit beside this.
 */
export async function throttleEmailSignIn(
  projectId: string,
  email: string,
  ip: string,
  kind: 'code' | 'link',
): Promise<RateLimitResult | null> {
  const limits = AUTH_LIMITS.endUserEmailSignIn
  const checks: Array<[string, { limit: number; windowMs: number }]> = []
  if (kind === 'code') checks.push([`v1:endUserEmailCode:ip:${projectId}:${ip}`, limits.ip])
  checks.push(
    [`v1:endUserEmailSignIn:${kind}:cooldown:${projectId}:${email}`, limits.cooldown],
    [`v1:endUserEmailSignIn:${kind}:hour:${projectId}:${email}`, limits.hourly],
  )
  if (kind === 'code') checks.push([projectCodeCeilingKey(projectId), limits.project])
  for (const [key, policy] of checks) {
    const result = await consume(key, policy.limit, policy.windowMs)
    if (!result.allowed) return result
  }
  return null
}

// ─── Storage ──────────────────────────────────────────────────────────────────

/** Schemas this process has seen holding the table, so a request does not ask again. */
const ensured = new Set<string>()

/** Create the codes table where it is missing, as _magic_links is: on first use, no migration. */
export async function ensureEmailCodesTable(db: WorkspaceRawClient, schemaName: string): Promise<void> {
  if (ensured.has(schemaName)) return
  const table = qs(schemaName)
  try {
    await db.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS ${table} (
        id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
        email           text        NOT NULL,
        purpose         text        NOT NULL DEFAULT '${EMAIL_CODE_PURPOSE}',
        code_hash       text        NOT NULL,
        link_token_hash text        UNIQUE,
        expires_at      timestamptz NOT NULL,
        attempts        integer     NOT NULL DEFAULT 0,
        max_attempts    integer     NOT NULL DEFAULT ${EMAIL_CODE_MAX_ATTEMPTS},
        consumed_at     timestamptz,
        created_at      timestamptz NOT NULL DEFAULT now(),
        request_ip      text
      )`)
    await db.$executeRawUnsafe(
      `CREATE INDEX IF NOT EXISTS "_email_codes_live" ON ${table} (email, purpose) WHERE consumed_at IS NULL`,
    )
  } catch (e) {
    // Created at the same moment by another request: the table is there.
    if (!['42P07', '23505'].includes(sqlStateOf(e) ?? '')) throw e
  }
  ensured.add(schemaName)
}

/** Forget which schemas hold the table: for tests and tools that drop it. */
export function clearEmailCodesTableCache(): void {
  ensured.clear()
}

/**
 * The key codes and links are hashed with: derived from the environment's
 * signing secret (a preview branch has its own), so a branch's code is never
 * good on production, and no stored hash is anything without the secret.
 */
function codeKey(projectSecret: string, env: AuthEnvironment): Buffer {
  return createHmac('sha256', endUserTokenSecret(projectSecret, env.branch)).update('backenly-end-user-email-code').digest()
}

const hashCode = (key: Buffer, email: string, code: string) =>
  createHmac('sha256', key).update(`${EMAIL_CODE_PURPOSE}:${email}:${code}`).digest('hex')
const hashLink = (key: Buffer, token: string) =>
  createHmac('sha256', key).update(`${EMAIL_CODE_PURPOSE}-link:${token}`).digest('hex')

function hexEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex')
  const right = Buffer.from(b, 'hex')
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right)
}

/** The project's signing secret, resolved; provisioned when it has none yet, as the first sign-up does. */
async function projectSecretOf(projectId: string, stored: string | null | undefined): Promise<string> {
  if (stored && stored.length >= 32) return resolveJwtSecret(stored)
  return JWTSecretManager.getOrCreateSecret(projectId)
}

// ─── Request ──────────────────────────────────────────────────────────────────

/**
 * POST /auth/otp. Answers before any account-dependent work, the same 200 for
 * every address; then issues and mails a code to an address with an account,
 * or to one without when `createUser` holds and sign-up is open.
 */
export async function requestEmailCode(
  projectId: string,
  input: { email?: unknown; createUser?: unknown },
  ctx: { ip: string; env: AuthEnvironment },
): Promise<CodeFlowResult> {
  try {
    const project = await authorizingProject(projectId)
    if (!project) return err('NOT_FOUND', 'Project not found', 404)

    const email = normalizeEmail(input.email)
    if (!email) return err('BAD_REQUEST', 'A valid email is required', 400)

    const emailCtx = await getAuthEmailContext(projectId)
    if (!emailCtx.emailCodesEnabled) return err('FORBIDDEN', CODES_OFF_MESSAGE, 403)

    const limited = await throttleEmailSignIn(projectId, email, ctx.ip, 'code')
    if (limited) return throttledBy(limited)

    // Supabase's default is to create the account; closed sign-up never does.
    const mayCreate = input.createUser !== false && (await signUpsAllowed(projectId))
    const secret = await projectSecretOf(projectId, project.jwtSecret)
    const db = await workspaceRawClient(projectId)

    afterAnswering('EmailCode', async () => {
      if (!mayCreate && !(await endUserExists(projectId, ctx.env.schemaName, email))) {
        // Nothing is mailed: the project's ceiling gets its unit back. The
        // answer was the same as for any address; only the count differs.
        await refund(projectCodeCeilingKey(projectId)).catch(() => {})
        return
      }
      await issueEmailCode(db, { projectId, env: ctx.env, email, ip: ctx.ip, secret, minutes: emailCtx.emailCodeMinutes, emailCtx })
    })

    return ok({ message: CODE_REQUESTED_MESSAGE })
  } catch (error: any) {
    if (isRegionError(error)) {
      return err(error.code, 'A code could not be sent: this project\'s data region is not reachable from this server.', 503)
    }
    console.error('[EmailCode] request failed:', error?.message ?? error)
    return err('INTERNAL_ERROR', 'A code could not be sent. Try again.', 500)
  }
}

/** Issue a code (and its link), replacing every unconsumed one for the address, and mail both in one email. */
async function issueEmailCode(
  db: WorkspaceRawClient,
  a: {
    projectId: string
    env: AuthEnvironment
    email: string
    ip: string
    secret: string
    minutes: number
    emailCtx: Awaited<ReturnType<typeof getAuthEmailContext>>
  },
): Promise<void> {
  await ensureEmailCodesTable(db, a.env.schemaName)
  const key = codeKey(a.secret, a.env)
  const code = generateEmailCode()
  // A preview branch's code carries no link: the page a link opens serves
  // production, and a branch is reached only with its own key. Nor does a code
  // for an app with no App URL: signing in on that page takes nobody back to
  // the app, and pressing it used the code up, so the code typed in the app was
  // refused. Magic links stay off without an App URL for the same reason.
  const linkToken = a.env.branch || !a.emailCtx.appUrl ? null : randomBytes(32).toString('hex')
  const table = qs(a.env.schemaName)

  const write = () =>
    db.$transaction([
      db.$executeRawUnsafe(`DELETE FROM ${table} WHERE expires_at < now() - interval '1 day'`),
      db.$executeRawUnsafe(
        `DELETE FROM ${table} WHERE email = $1 AND purpose = $2 AND consumed_at IS NULL`,
        a.email,
        EMAIL_CODE_PURPOSE,
      ),
      db.$executeRawUnsafe(
        `INSERT INTO ${table} (email, purpose, code_hash, link_token_hash, expires_at, max_attempts, request_ip)
         VALUES ($1, $2, $3, $4, now() + make_interval(mins => $5::int), $6, $7)`,
        a.email,
        EMAIL_CODE_PURPOSE,
        hashCode(key, a.email, code),
        linkToken ? hashLink(key, linkToken) : null,
        a.minutes,
        EMAIL_CODE_MAX_ATTEMPTS,
        a.ip.slice(0, 64),
      ),
    ])
  try {
    await write()
  } catch (e) {
    // The table went away since this process last saw it (a restore, a drop).
    if (sqlStateOf(e) !== '42P01') throw e
    ensured.delete(a.env.schemaName)
    await ensureEmailCodesTable(db, a.env.schemaName)
    await write()
  }

  try {
    await sendEndUserEmailCode(a.projectId, a.email, code, linkToken, a.emailCtx)
  } catch (mailErr: any) {
    console.warn('[EmailCode] send failed (non-fatal):', mailErr?.message ?? mailErr)
  }
}

// ─── Verify ───────────────────────────────────────────────────────────────────

/** POST /auth/otp/verify: a session for the right code, one neutral 400 for every failure. */
export async function verifyEmailCode(
  projectId: string,
  input: { email?: unknown; code?: unknown },
  ctx: { ip: string; env: AuthEnvironment; userAgent?: string | null },
): Promise<CodeFlowResult> {
  try {
    const project = await authorizingProject(projectId)
    if (!project) return err('NOT_FOUND', 'Project not found', 404)

    const limits = AUTH_LIMITS.endUserEmailSignIn
    const limited = await consume(`v1:endUserEmailCode:verify:${projectId}:${ctx.ip}`, limits.verify.limit, limits.verify.windowMs)
    if (!limited.allowed) return throttledBy(limited)

    const emailCtx = await getAuthEmailContext(projectId)
    if (!emailCtx.emailCodesEnabled) return err('FORBIDDEN', CODES_OFF_MESSAGE, 403)

    const email = normalizeEmail(input.email)
    const code = typeof input.code === 'string' || typeof input.code === 'number' ? normalizeCode(String(input.code)) : null
    if (!email || !code || !project.jwtSecret || project.jwtSecret.length < 32) return refused()

    const key = codeKey(resolveJwtSecret(project.jwtSecret), ctx.env)
    const db = await workspaceRawClient(projectId)
    const table = qs(ctx.env.schemaName)

    let row: { id: string; code_hash: string } | undefined
    try {
      ;[row] = await db.$queryRawUnsafe<Array<{ id: string; code_hash: string }>>(
        `SELECT id::text AS id, code_hash FROM ${table}
          WHERE email = $1 AND purpose = $2 AND consumed_at IS NULL AND expires_at > now() AND attempts < max_attempts
          ORDER BY created_at DESC LIMIT 1`,
        email,
        EMAIL_CODE_PURPOSE,
      )
    } catch (e) {
      if (sqlStateOf(e) === '42P01') return refused()
      throw e
    }
    if (!row) return refused()

    // The try is spent before the comparison, conditional on the budget and on
    // the code still being the one read, so parallel guesses cannot exceed it.
    const [counted] = await db.$queryRawUnsafe<Array<{ id: string }>>(
      `UPDATE ${table} SET attempts = attempts + 1
        WHERE id = $1::uuid AND code_hash = $2 AND consumed_at IS NULL AND expires_at > now() AND attempts < max_attempts
        RETURNING id::text AS id`,
      row.id,
      row.code_hash,
    )
    if (!counted || !hexEquals(hashCode(key, email, code), row.code_hash)) return refused()

    // One statement: of two verifies of the right code, one consumes it.
    const [consumed] = await db.$queryRawUnsafe<Array<{ email: string }>>(
      `UPDATE ${table} SET consumed_at = now()
        WHERE id = $1::uuid AND consumed_at IS NULL AND expires_at > now()
        RETURNING email`,
      row.id,
    )
    if (!consumed) return refused()

    return await signInByEmail(projectId, project.jwtSecret, consumed.email, ctx)
  } catch (error: any) {
    if (isRegionError(error)) {
      return err(error.code, 'The code could not be checked: this project\'s data region is not reachable from this server.', 503)
    }
    console.error('[EmailCode] verify failed:', error?.message ?? error)
    return err('INTERNAL_ERROR', 'The code could not be checked. Try again.', 500)
  }
}

/**
 * The email's link, from the page it opens (POST, after the person chose to
 * sign in on that device). Consumes the code with it. Production only: the
 * page has no key to say otherwise, and a branch's code has no link.
 */
export async function consumeEmailCodeLink(
  projectId: string,
  tokenRaw: unknown,
  ctx: { ip: string; userAgent?: string | null },
): Promise<CodeFlowResult> {
  try {
    const project = await authorizingProject(projectId)
    if (!project) return err('NOT_FOUND', 'Project not found', 404)
    const token = typeof tokenRaw === 'string' && /^[0-9a-f]{64}$/.test(tokenRaw) ? tokenRaw : null
    if (!token || !project.jwtSecret || project.jwtSecret.length < 32) return err('BAD_REQUEST', LINK_REFUSED_MESSAGE, 400)

    const emailCtx = await getAuthEmailContext(projectId)
    if (!emailCtx.emailCodesEnabled) return err('FORBIDDEN', CODES_OFF_MESSAGE, 403)

    const env = mainAuthEnvironment(projectId)
    const key = codeKey(resolveJwtSecret(project.jwtSecret), env)
    const db = await workspaceRawClient(projectId)
    let consumed: { email: string } | undefined
    try {
      ;[consumed] = await db.$queryRawUnsafe<Array<{ email: string }>>(
        `UPDATE ${qs(env.schemaName)} SET consumed_at = now()
          WHERE link_token_hash = $1 AND consumed_at IS NULL AND expires_at > now() AND attempts < max_attempts
          RETURNING email`,
        hashLink(key, token),
      )
    } catch (e) {
      if (sqlStateOf(e) === '42P01') return err('BAD_REQUEST', LINK_REFUSED_MESSAGE, 400)
      throw e
    }
    if (!consumed) return err('BAD_REQUEST', LINK_REFUSED_MESSAGE, 400)
    const signedIn = await signInByEmail(projectId, project.jwtSecret, consumed.email, { ...ctx, env })
    return signedIn.status === 400 ? err('BAD_REQUEST', LINK_REFUSED_MESSAGE, 400) : signedIn
  } catch (error: any) {
    if (isRegionError(error)) {
      return err(error.code, 'The link could not be used: this project\'s data region is not reachable from this server.', 503)
    }
    console.error('[EmailCode] link failed:', error?.message ?? error)
    return err('INTERNAL_ERROR', 'The link could not be used. Try again.', 500)
  }
}

// ─── Signing in ───────────────────────────────────────────────────────────────

/**
 * Sign in the owner of an address that just proved it read its mail: their
 * account, or a new one where sign-up is open (checked again now, as it may
 * have closed since the code was sent). The address is marked verified.
 */
async function signInByEmail(
  projectId: string,
  storedSecret: string,
  email: string,
  ctx: { ip: string; env: AuthEnvironment; userAgent?: string | null },
): Promise<CodeFlowResult> {
  const { env } = ctx
  const usersSchema = await ensureAuthUsersTable(projectId, { email }, env.schemaName)
  // Recorded only where the table records verification; without the column
  // every account already counts as verified, and none is added here.
  const tracksVerification = usersSchema.columns.has('email_verified')
  const cols = ['id', 'email']
  if (usersSchema.hasName) cols.push('name')
  if (usersSchema.hasRole) cols.push('role')
  if (usersSchema.hasIsBlocked) cols.push('is_blocked')
  // The account the address names, whatever its capitals: a code for `ana@…`
  // signs in the account made as `Ana@…` instead of creating a second one.
  const found = await resolveEndUserByEmail<any>(projectId, env.schemaName, email, cols.map((c) => `"${c}"`).join(', '))
  // Two accounts that differ only in capitals: the code names neither, and no
  // third one is made.
  if (found.ambiguous) return refused()
  let users: any[] = found.user ? [found.user] : []

  // A suspended account is refused with the answer every sign-in gives it.
  if (users[0]?.is_blocked) return err('FORBIDDEN', 'This account has been suspended.', 403)

  if (users.length === 0) {
    if (!(await signUpsAllowed(projectId))) return refused()
    if (!env.branch) {
      const mau = await canAcceptNewEndUser(projectId)
      if (!mau.allowed) return err('FORBIDDEN', mau.message ?? 'Sign-ups are temporarily unavailable for this app.', 403)
    }
    const plan = await buildUserInsert(usersSchema, {
      email,
      [usersSchema.passwordColumn]: await hashPassword(randomBytes(32).toString('hex')),
      name: email.split('@')[0],
      email_verified: true,
    })
    users = await executeWithUserContext<any>(projectId, '', true, plan.sql, plan.values)
    if (users.length === 0) return err('INTERNAL_ERROR', 'The account could not be created.', 500)
    // A first sign-in by code is a sign-up, as a first magic link is.
    if (!env.branch) {
      void emitEndUserCreated(projectId, { id: users[0]?.id, email, name: users[0]?.name ?? null, created_at: users[0]?.created_at })
    }
  } else if (tracksVerification) {
    // Typing the emailed code proves the inbox, as clicking a link does.
    await executeWithUserContext(projectId, '', true, `UPDATE "${env.schemaName}"."users" SET "email_verified" = TRUE WHERE email = $1`, [
      users[0].email,
    ]).catch(() => {})
  }

  const user = users[0]
  const { token } = await startSessionFor({
    projectId,
    env,
    projectSecret: resolveJwtSecret(storedSecret),
    user: { id: user.id, email: user.email, role: user.role },
    // An emailed one-time code: 'otp', as Supabase names a code and a link alike.
    method: 'otp',
    userAgent: ctx.userAgent ?? null,
    ip: ctx.ip,
  })
  if (!env.branch) {
    trackEndUserActive(projectId, String(user.id), user.email).catch(() => {})
    stampLastLogin(projectId, user.id).catch(() => {})
  }
  return ok({ token, user: { id: user.id, email: user.email, name: user.name ?? null } })
}
