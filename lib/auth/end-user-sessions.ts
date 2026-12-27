/**
 * AN END USER'S SESSIONS
 * ======================
 *
 * Every sign-in starts a session: a row in the project's `_sessions` table (in
 * its workspace schema, created on first use like `_token_blacklist`; the `_`
 * keeps it off the REST API) and a token that names it. The token carries,
 * beside the claims it always had (userId, email, projectId, role, jti):
 *
 *   sub         the user's id, as Supabase and OIDC name it
 *   session_id  the session's id: stable for the session's whole life
 *   amr         how the user signed in, Supabase's shape: [{ method, timestamp }]
 *               where method is password, otp (an emailed link or code),
 *               oauth, recovery (a password reset) or custom (a function's
 *               createSession)
 *   aal         'aal1' (one factor)
 *   auth_time   when the user signed in, in seconds; a refresh never moves it
 *
 * Every check of a token that carries a session (checkEndUserSession) reads the
 * row: a session that is missing, revoked, past its absolute limit (not_after)
 * or whose current token is a newer one refuses. The limit is the one the
 * project sets; one that sets none has none, as before sessions, unless its own
 * migrations manage its security, where it is 30 days
 * (projectSessionLifetimeDays). A refresh keeps the session, its sign-in method
 * and time, and gives the token a new jti; the previous one keeps working for
 * REFRESH_REUSE_GRACE_SECONDS, so two refreshes racing on one device both end
 * with a working token rather than one of them signed out.
 *
 * The row is read for every request, never remembered. It used to be kept for
 * five seconds in each process, so a session ended from another device, by the
 * app's server or by blocking its user went on answering until every process
 * had let go of its copy. Reading it is one primary-key lookup in the project's
 * own database, beside the two the same check already makes there, and it makes
 * "signed out" true from the next request, wherever it lands.
 *
 * A token without session_id was issued before sessions existed. It keeps
 * working until it expires, as it always did, except on a project whose own
 * migrations manage its security (lib/security/security-mode.ts), which
 * refuses it: such a project's rules may read the session. Signing a user out
 * of every session, or every other one, also ends their tokens from before
 * sessions: the time it happened is kept per user (`_session_cutoffs`), and
 * such a token issued before it is refused like a revoked session.
 */

import crypto from 'crypto'
import jwt from 'jsonwebtoken'
import type { WorkspaceRawClient } from '@/lib/data-plane/regional'
import { ensureAuthSchemaOrWarn } from '@/lib/postgrest/auth-schema'
import { JWT_CLAIM_FN, jwtClaimFunctionSql, SESSION_HELPER_FUNCTIONS, sessionHelperStatements } from '@/lib/postgrest/rls-translation'

export type AuthMethod = 'password' | 'otp' | 'oauth' | 'recovery' | 'custom'

export const SESSIONS_TABLE = '_sessions'

/** Per user, when every token of theirs from before sessions stopped working (revokeUserSessions). */
export const CUTOFFS_TABLE = '_session_cutoffs'

/** How long one token lasts: END_USER_TOKEN_LIFETIME, in seconds. */
export const ACCESS_TOKEN_LIFETIME_SECONDS = 7 * 24 * 60 * 60

/** A session's absolute limit on a customer-managed project that sets none (projectSessionLifetimeDays). */
export const DEFAULT_SESSION_LIFETIME_DAYS = 30
export const MIN_SESSION_LIFETIME_DAYS = 1
export const MAX_SESSION_LIFETIME_DAYS = 365

/** How long the token a refresh replaced keeps working. */
export const REFRESH_REUSE_GRACE_SECONDS = 30

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface SessionClaims {
  sub: string
  session_id: string
  amr: Array<{ method: AuthMethod; timestamp: number }>
  aal: 'aal1'
  auth_time: number
}

/** A session as its owner may see it. */
export interface SessionInfo {
  id: string
  createdAt: string
  authTime: string
  amr: Array<{ method: AuthMethod; timestamp: number }>
  refreshedAt: string | null
  /** When the session ends however often it is refreshed; null when it has no limit. */
  notAfter: string | null
  userAgent: string | null
  ip: string | null
}

const qs = (schemaName: string) => `"${schemaName.replace(/"/g, '""')}"."${SESSIONS_TABLE}"`
const qc = (schemaName: string) => `"${schemaName.replace(/"/g, '""')}"."${CUTOFFS_TABLE}"`

/** Whether a Postgres error carries one of these SQLSTATEs (pg's code, Prisma's meta.code or message). */
function hasSqlState(e: any, codes: string[]): boolean {
  const fromText = /Code:\s*`?([0-9A-Z]{5})`?/.exec(String(e?.message ?? ''))?.[1]
  return codes.some((code) => e?.code === code || e?.meta?.code === code || fromText === code)
}

/** The session lifetime a project chose, clamped; null (no limit) when it chose none. */
export function sessionLifetimeDays(chosen: number | null | undefined): number | null {
  if (typeof chosen !== 'number' || !Number.isFinite(chosen)) return null
  return Math.min(MAX_SESSION_LIFETIME_DAYS, Math.max(MIN_SESSION_LIFETIME_DAYS, Math.floor(chosen)))
}

/** Schemas this process has seen holding a sessions table, so a sign-in does not ask again. */
const ensured = new Set<string>()

/**
 * Create the project's sessions table if it is missing. Two sign-ins creating
 * it at the same moment is fine: the loser finds it there.
 *
 * Asked before anything is created, and remembered: every sign-in calls this,
 * and DDL on each one would take locks and wake the schema's event triggers
 * for nothing.
 */
export async function ensureSessionsTable(db: WorkspaceRawClient, schemaName: string): Promise<void> {
  if (ensured.has(schemaName)) return
  const table = qs(schemaName)
  const [present] = await db.$queryRawUnsafe<Array<{ t: boolean }>>(
    `SELECT to_regclass($1) IS NOT NULL AS t`,
    `"${schemaName.replace(/"/g, '""')}"."${SESSIONS_TABLE}"`,
  )
  if (present?.t) {
    await ensureSessionHelpers(db, schemaName)
    await ensureAuthSchemaOrWarn(db, schemaName, 'sign-in')
    ensured.add(schemaName)
    return
  }
  try {
    await db.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS ${table} (
        id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id        text        NOT NULL,
        created_at     timestamptz NOT NULL DEFAULT now(),
        auth_time      timestamptz NOT NULL DEFAULT now(),
        amr            jsonb       NOT NULL,
        aal            text        NOT NULL DEFAULT 'aal1',
        refreshed_at   timestamptz,
        current_jti    text        NOT NULL,
        previous_jti   text,
        rotated_at     timestamptz,
        not_after      timestamptz,
        revoked_at     timestamptz,
        revoked_reason text,
        user_agent     text,
        ip             text
      )`)
    await db.$executeRawUnsafe(
      `CREATE INDEX IF NOT EXISTS "_sessions_live_by_user" ON ${table} (user_id) WHERE revoked_at IS NULL`,
    )
  } catch (e) {
    if (!hasSqlState(e, ['42P07', '23505'])) throw e
  }
  await ensureSessionHelpers(db, schemaName)
  // auth.sessions reads this table from here on (lib/postgrest/auth-schema.ts).
  await ensureAuthSchemaOrWarn(db, schemaName, 'first sign-in')
  ensured.add(schemaName)
}

/**
 * Which of the claim reader and the session helpers a schema has, read from
 * pg_proc with the statement's own snapshot: backenly_jwt_claim(text), and the
 * three helpers, which take no arguments.
 *
 * Not to_regprocedure, which reads the session's catalog cache: inside a
 * transaction begun before another session committed the functions, it still
 * answers "missing", so an installer that waited on the lock below found
 * nothing there and installed them again.
 */
async function sessionHelpersIn(
  db: Pick<WorkspaceRawClient, '$queryRawUnsafe'>,
  schemaName: string,
): Promise<{ claim: boolean; helpers: boolean }> {
  const [have] = await db.$queryRawUnsafe<Array<{ claim: boolean; helpers: number }>>(
    `SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
                     WHERE n.nspname = $1 AND p.proname = $2 AND p.proargtypes = '25'::pg_catalog.oidvector) AS claim,
            (SELECT count(*)::int FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname = $1 AND p.proname = ANY($3::name[]) AND p.pronargs = 0) AS helpers`,
    schemaName,
    JWT_CLAIM_FN,
    [...SESSION_HELPER_FUNCTIONS],
  )
  return { claim: have?.claim === true, helpers: have?.helpers === SESSION_HELPER_FUNCTIONS.length }
}

/**
 * Install the claim reader and the session helpers in a schema, where any is
 * missing (lib/postgrest/rls-translation.ts): backenly_jwt_claim, backenly_jwt,
 * backenly_auth_time and backenly_session_is_live, which a project's own
 * policies and functions call. Asked before anything is created, as above.
 * Answers whether it installed anything.
 *
 * Not only at a schema's first sign-in: a developer's migrations run before
 * anyone signs in, and a policy or a SQL function naming a helper that is not
 * there fails with 42883 (production, 2026-12-03). So they are also installed
 * when a project is created (lib/projects/provision.ts, scripts/bootstrap.ts),
 * whenever its grants are synced, which issuing a direct login and allowing
 * schema changes both do (lib/services/direct-access.ts), and by the hourly
 * pass over every project with a login.
 *
 * Installed in one transaction under a lock on the schema. Two installers at
 * the same moment collided inside CREATE OR REPLACE (the loser failed 23505
 * when the winner committed) and the loser then found the schema half done;
 * under the lock the second waits, finds them all there and installs nothing,
 * so exactly one caller answers true. The statements also commit together, so
 * a schema never holds some helpers and not the others, and PostgREST is told
 * to reload once. Another path can still create the claim reader without the
 * lock (a row-security change installs it with its policies), so a failure is
 * tried once more under the lock, which then adds only what is still missing.
 */
export async function ensureSessionHelpers(db: WorkspaceRawClient, schemaName: string): Promise<boolean> {
  const have = await sessionHelpersIn(db, schemaName)
  if (have.claim && have.helpers) return false
  try {
    return await installSessionHelpersLocked(db, schemaName)
  } catch {
    return installSessionHelpersLocked(db, schemaName)
  }
}

/** Arbitrary and fixed: the advisory lock namespace for installing one schema's helpers ('shlp'). */
const SESSION_HELPERS_LOCK_NAMESPACE = 0x73686c70

/** One locked transaction: re-read what is there, then create only what is missing. */
function installSessionHelpersLocked(db: WorkspaceRawClient, schemaName: string): Promise<boolean> {
  return db.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock($1::int4, hashtext($2))`, SESSION_HELPERS_LOCK_NAMESPACE, schemaName)
      const now = await sessionHelpersIn(tx, schemaName)
      if (now.claim && now.helpers) return false
      if (!now.claim) await tx.$executeRawUnsafe(jwtClaimFunctionSql(schemaName))
      if (!now.helpers) for (const statement of sessionHelperStatements(schemaName)) await tx.$executeRawUnsafe(statement)
      return true
    },
    // Waiting for another installer's lock is part of the work, and short.
    { maxWait: 10_000, timeout: 30_000 },
  )
}

/**
 * ensureSessionHelpers for a caller that must not fail because of it: project
 * creation, the grants sync after DDL, the hourly pass. A failure is logged,
 * naming `where`, and answered 'failed'; the next of those, or the next
 * sign-in, installs them.
 */
export async function ensureSessionHelpersOrWarn(
  db: WorkspaceRawClient,
  schemaName: string,
  where: string,
): Promise<'installed' | 'present' | 'failed'> {
  try {
    return (await ensureSessionHelpers(db, schemaName)) ? 'installed' : 'present'
  } catch (err) {
    console.warn(
      `[sessions] ${where}: the SQL helpers were not installed in ${schemaName}: ${err instanceof Error ? err.message : String(err)}`,
    )
    return 'failed'
  }
}

export interface StartedSession {
  token: string
  sessionId: string
  claims: SessionClaims
}

/**
 * Start a session for `user` and sign its first token. `secret` is the
 * environment's signing secret and `extraClaims` the claims the caller's token
 * always carried beyond the common ones (a preview branch's, OAuth's provider).
 */
export async function startEndUserSession(input: {
  db: WorkspaceRawClient
  schemaName: string
  projectId: string
  secret: string
  user: { id: string | number; email: string | null; role?: string | null }
  method: AuthMethod
  extraClaims?: Record<string, unknown>
  /** Days until the session ends however often it is refreshed; null or absent for none. */
  lifetimeDays?: number | null
  userAgent?: string | null
  ip?: string | null
}): Promise<StartedSession> {
  const { db, schemaName } = input
  await ensureSessionsTable(db, schemaName)
  const jti = crypto.randomUUID()
  const days = sessionLifetimeDays(input.lifetimeDays)
  const insert = () =>
    db.$queryRawUnsafe<Array<{ id: string; auth_time: string | number; not_after: string | number | null }>>(
      `INSERT INTO ${qs(schemaName)} (user_id, amr, current_jti, not_after, user_agent, ip)
       VALUES ($1, jsonb_build_array(jsonb_build_object('method', $2::text, 'timestamp', floor(extract(epoch FROM now()))::bigint)),
               $3, CASE WHEN $4::int IS NULL THEN NULL ELSE now() + make_interval(days => $4::int) END, $5, $6)
       RETURNING id::text AS id,
                 floor(extract(epoch FROM auth_time))::bigint AS auth_time,
                 floor(extract(epoch FROM not_after))::bigint AS not_after`,
      String(input.user.id),
      input.method,
      jti,
      days,
      (input.userAgent ?? null)?.slice(0, 512) ?? null,
      (input.ip ?? null)?.slice(0, 64) ?? null,
    )
  let rows: Awaited<ReturnType<typeof insert>>
  try {
    rows = await insert()
  } catch (e) {
    // The schema was replaced since this process saw its table (a snapshot
    // restore from before sessions): make it again, once.
    if (!hasSqlState(e, ['42P01'])) throw e
    ensured.delete(schemaName)
    await ensureSessionsTable(db, schemaName)
    rows = await insert()
  }
  const [row] = rows
  const authTime = Number(row.auth_time)
  const claims: SessionClaims = {
    sub: String(input.user.id),
    session_id: row.id,
    amr: [{ method: input.method, timestamp: authTime }],
    aal: 'aal1',
    auth_time: authTime,
  }
  const token = signSessionToken({
    secret: input.secret,
    projectId: input.projectId,
    user: input.user,
    jti,
    claims,
    notAfter: row.not_after === null ? null : Number(row.not_after),
    extraClaims: input.extraClaims,
  })
  return { token, sessionId: row.id, claims }
}

/** One token of a session: the claims it always had, the session's, and a lifetime that ends by not_after, if it has one. */
export function signSessionToken(input: {
  secret: string
  projectId: string
  user: { id: string | number; email: string | null; role?: string | null }
  jti: string
  claims: SessionClaims
  /** The session's absolute limit, in seconds; null when it has none. */
  notAfter: number | null
  extraClaims?: Record<string, unknown>
}): string {
  const now = Math.floor(Date.now() / 1000)
  const expiresIn =
    input.notAfter === null ? ACCESS_TOKEN_LIFETIME_SECONDS : Math.max(1, Math.min(ACCESS_TOKEN_LIFETIME_SECONDS, input.notAfter - now))
  return jwt.sign(
    {
      userId: input.user.id,
      email: input.user.email,
      projectId: input.projectId,
      role: input.user.role ?? 'user',
      jti: input.jti,
      ...(input.extraClaims ?? {}),
      ...input.claims,
    },
    input.secret,
    { expiresIn, algorithm: 'HS256' },
  )
}

interface SessionRow {
  user_id: string
  current_jti: string
  previous_jti: string | null
  rotated_recently: boolean
  live: boolean
  revoked: boolean
}

/** A session's row as it is now, or null when there is none. */
async function readSession(db: WorkspaceRawClient, schemaName: string, sessionId: string): Promise<SessionRow | null> {
  try {
    const rows = await db.$queryRawUnsafe<SessionRow[]>(
      `SELECT user_id, current_jti, previous_jti,
              (rotated_at IS NOT NULL AND rotated_at > now() - make_interval(secs => $2)) AS rotated_recently,
              (revoked_at IS NULL AND (not_after IS NULL OR not_after > now())) AS live,
              (revoked_at IS NOT NULL) AS revoked
         FROM ${qs(schemaName)} WHERE id = $1::uuid`,
      sessionId,
      REFRESH_REUSE_GRACE_SECONDS,
    )
    return rows[0] ?? null
  } catch (e) {
    // No table: no session was ever started in this schema, so a token that
    // names one names nothing that exists.
    if (hasSqlState(e, ['42P01'])) return null
    throw e
  }
}

/**
 * Why the session a realtime stream was opened under can no longer carry it
 * (signed out, past its limit, or gone), or null while it can: for a stream,
 * which is checked when it opens and then lives on (lib/realtime/visibility.ts).
 * The session and its user only, never the token: a stream outlives the token
 * it was opened with, and a refresh on the same device must not end it.
 */
export async function endedSessionMessage(
  db: WorkspaceRawClient,
  schemaName: string,
  session: { session_id: string; sub: string },
): Promise<string | null> {
  if (!UUID.test(session.session_id)) return sessionRefusalMessage('unknown_session')
  const row = await readSession(db, schemaName, session.session_id)
  if (!row) return sessionRefusalMessage('unknown_session')
  if (row.user_id !== session.sub) return sessionRefusalMessage('wrong_user')
  if (row.revoked) return sessionRefusalMessage('revoked')
  return row.live ? null : sessionRefusalMessage('expired')
}

export type SessionVerdict =
  | { ok: true; claims: SessionClaims | null }
  | { ok: false; reason: 'no_session' | 'unknown_session' | 'revoked' | 'expired' | 'superseded' | 'wrong_user' }

/** The session claims of a verified token, or null when it carries none or they are malformed. */
export function sessionClaimsOf(payload: any): SessionClaims | null {
  if (!payload || typeof payload.session_id !== 'string' || !UUID.test(payload.session_id)) return null
  const amr = Array.isArray(payload.amr)
    ? payload.amr
        .filter((m: any) => m && typeof m.method === 'string' && typeof m.timestamp === 'number')
        .map((m: any) => ({ method: m.method as AuthMethod, timestamp: m.timestamp }))
    : []
  if (typeof payload.auth_time !== 'number' || amr.length === 0) return null
  const sub = payload.sub ?? payload.userId
  if (sub === undefined || sub === null || String(sub) === '') return null
  return { sub: String(sub), session_id: payload.session_id, amr, aal: 'aal1', auth_time: payload.auth_time }
}

/**
 * Whether a verified token's session is live. The one check every door that
 * accepts an end user's token makes (server/lib/end-user-identity.ts,
 * lib/api/v1/middleware.ts, the auth flows).
 *
 * A token with no session claim is a token from before sessions: allowed
 * unless `requireSession`. One whose session claim is there but malformed is
 * refused: it cannot be a token Backenly signed. A failed read throws, so the
 * door fails the request rather than honouring a session it could not see.
 */
export async function checkEndUserSession(
  db: WorkspaceRawClient,
  schemaName: string,
  payload: any,
  opts: { requireSession: boolean },
): Promise<SessionVerdict> {
  if (payload?.session_id === undefined) {
    if (opts.requireSession) return { ok: false, reason: 'no_session' }
    // Signed out of every session since it was issued (revokeUserSessions).
    const user = payload?.userId ?? payload?.sub
    if (user !== undefined && user !== null && String(user) !== '') {
      const cutoff = await readCutoff(db, schemaName, String(user))
      if (cutoff !== null && !(typeof payload.iat === 'number' && payload.iat > cutoff)) return { ok: false, reason: 'revoked' }
    }
    return { ok: true, claims: null }
  }
  const claims = sessionClaimsOf(payload)
  if (!claims) return { ok: false, reason: 'unknown_session' }
  const judge = (row: SessionRow | null): SessionVerdict => {
    if (!row) return { ok: false, reason: 'unknown_session' }
    if (row.user_id !== claims.sub || (payload.userId !== undefined && String(payload.userId) !== row.user_id)) {
      return { ok: false, reason: 'wrong_user' }
    }
    if (row.revoked) return { ok: false, reason: 'revoked' }
    if (!row.live) return { ok: false, reason: 'expired' }
    const jti = typeof payload.jti === 'string' ? payload.jti : ''
    if (jti && jti === row.current_jti) return { ok: true, claims }
    if (jti && jti === row.previous_jti && row.rotated_recently) return { ok: true, claims }
    return { ok: false, reason: 'superseded' }
  }
  return judge(await readSession(db, schemaName, claims.session_id))
}

/** What a refused session says to whoever presented its token. */
export function sessionRefusalMessage(reason: Exclude<SessionVerdict, { ok: true }>['reason']): string {
  switch (reason) {
    case 'no_session':
      return 'This token was issued before sessions and is not accepted by this project. Please sign in again.'
    case 'revoked':
      return 'This session was signed out. Please sign in again.'
    case 'expired':
      return 'This session has ended. Please sign in again.'
    case 'superseded':
      return 'This token was replaced by a newer one from the same session. Use the newest token, or sign in again.'
    default:
      return 'This session is not valid. Please sign in again.'
  }
}

export type RotateOutcome =
  | { ok: true; jti: string; claims: SessionClaims; notAfter: number | null }
  | { ok: false; reason: 'unknown_session' | 'revoked' | 'expired' | 'superseded' | 'wrong_user' }

/**
 * Give a session a new current token for a refresh. The session, its sign-in
 * method and time stay. Atomic: one conditional UPDATE moves the token on, so
 * of two refreshes presenting the same token one rotates, and the other, which
 * finds the token it presented is the previous one and was replaced moments
 * ago, is handed the token the first one made rather than a refusal.
 */
export async function rotateSession(db: WorkspaceRawClient, schemaName: string, payload: any): Promise<RotateOutcome> {
  const claims = sessionClaimsOf(payload)
  if (!claims) return { ok: false, reason: 'unknown_session' }
  const presented = typeof payload.jti === 'string' ? payload.jti : ''
  if (!presented) return { ok: false, reason: 'superseded' }
  const next = crypto.randomUUID()
  try {
    const rotated = await db.$queryRawUnsafe<Array<{ not_after: string | number | null }>>(
      `UPDATE ${qs(schemaName)}
          SET previous_jti = current_jti, current_jti = $3, rotated_at = now(), refreshed_at = now()
        WHERE id = $1::uuid AND user_id = $2 AND current_jti = $4 AND revoked_at IS NULL AND (not_after IS NULL OR not_after > now())
        RETURNING floor(extract(epoch FROM not_after))::bigint AS not_after`,
      claims.session_id,
      claims.sub,
      next,
      presented,
    )
    const limit = (value: string | number | null) => (value === null ? null : Number(value))
    if (rotated.length === 1) return { ok: true, jti: next, claims, notAfter: limit(rotated[0].not_after) }

    const [row] = await db.$queryRawUnsafe<
      Array<SessionRow & { not_after: string | number | null }>
    >(
      `SELECT user_id, current_jti, previous_jti,
              (rotated_at IS NOT NULL AND rotated_at > now() - make_interval(secs => $2)) AS rotated_recently,
              (revoked_at IS NULL AND (not_after IS NULL OR not_after > now())) AS live,
              (revoked_at IS NOT NULL) AS revoked,
              floor(extract(epoch FROM not_after))::bigint AS not_after
         FROM ${qs(schemaName)} WHERE id = $1::uuid`,
      claims.session_id,
      REFRESH_REUSE_GRACE_SECONDS,
    )
    if (!row) return { ok: false, reason: 'unknown_session' }
    if (row.user_id !== claims.sub) return { ok: false, reason: 'wrong_user' }
    if (row.revoked) return { ok: false, reason: 'revoked' }
    if (!row.live) return { ok: false, reason: 'expired' }
    if (presented === row.previous_jti && row.rotated_recently) {
      return { ok: true, jti: row.current_jti, claims, notAfter: limit(row.not_after) }
    }
    return { ok: false, reason: 'superseded' }
  } catch (e) {
    if (hasSqlState(e, ['42P01'])) return { ok: false, reason: 'unknown_session' }
    throw e
  }
}

/** Revoke one session. True when it was live and now is not. */
export async function revokeSession(
  db: WorkspaceRawClient,
  schemaName: string,
  sessionId: string,
  reason: string,
  onlyForUser?: string,
): Promise<boolean> {
  if (!UUID.test(sessionId)) return false
  try {
    const rows = await db.$queryRawUnsafe<Array<{ id: string }>>(
      `UPDATE ${qs(schemaName)} SET revoked_at = now(), revoked_reason = $2
        WHERE id = $1::uuid AND revoked_at IS NULL ${onlyForUser !== undefined ? 'AND user_id = $3' : ''}
        RETURNING id::text AS id`,
      ...(onlyForUser !== undefined ? [sessionId, reason, onlyForUser] : [sessionId, reason]),
    )
    return rows.length > 0
  } catch (e) {
    if (hasSqlState(e, ['42P01'])) return false
    throw e
  }
}

/**
 * Revoke every live session of a user, but the one named in `except`, and end
 * their tokens from before sessions issued up to `tokensBefore` (seconds; now
 * when absent): those name no session to revoke, so the time is kept per user
 * and checkEndUserSession refuses them. The number of sessions revoked. Throws
 * when either could not be recorded, so a caller never says "signed out" of a
 * token that still works.
 */
export async function revokeUserSessions(
  db: WorkspaceRawClient,
  schemaName: string,
  userId: string,
  opts: { reason: string; except?: string | null; tokensBefore?: number },
): Promise<number> {
  let revoked = 0
  try {
    const except = opts.except && UUID.test(opts.except) ? opts.except : null
    const rows = await db.$queryRawUnsafe<Array<{ id: string }>>(
      `UPDATE ${qs(schemaName)} SET revoked_at = now(), revoked_reason = $2
        WHERE user_id = $1 AND revoked_at IS NULL ${except ? 'AND id <> $3::uuid' : ''}
        RETURNING id::text AS id`,
      ...(except ? [userId, opts.reason, except] : [userId, opts.reason]),
    )
    revoked = rows.length
  } catch (e) {
    if (!hasSqlState(e, ['42P01'])) throw e
  }
  await writeCutoff(db, schemaName, userId, opts.tokensBefore)
  return revoked
}

/** Revoke every live session `method` started, whoever it signed in. The number revoked: none where no session was ever started. */
export async function revokeSessionsStartedBy(
  db: WorkspaceRawClient,
  schemaName: string,
  method: AuthMethod,
  reason: string,
): Promise<number> {
  const [table] = await db.$queryRawUnsafe<Array<{ there: boolean }>>(`SELECT to_regclass($1) IS NOT NULL AS there`, qs(schemaName))
  if (!table?.there) return 0
  const rows = await db.$queryRawUnsafe<Array<{ id: string }>>(
    `UPDATE ${qs(schemaName)} SET revoked_at = now(), revoked_reason = $2
      WHERE revoked_at IS NULL AND amr @> jsonb_build_array(jsonb_build_object('method', $1::text))
      RETURNING id::text AS id`,
    method,
    reason,
  )
  return rows.length
}

/** When the user's tokens from before sessions stopped working, in seconds; null when they never did. */
async function readCutoff(db: WorkspaceRawClient, schemaName: string, userId: string): Promise<number | null> {
  try {
    const rows = await db.$queryRawUnsafe<Array<{ at: string | number }>>(
      `SELECT floor(extract(epoch FROM not_before))::bigint AS at FROM ${qc(schemaName)} WHERE user_id = $1`,
      userId,
    )
    return rows[0] ? Number(rows[0].at) : null
  } catch (e) {
    // No table: nobody of this schema was ever signed out of every session.
    if (hasSqlState(e, ['42P01'])) return null
    throw e
  }
}

/** Record that the user's tokens from before sessions issued up to `before` (seconds; now when absent) no longer work. */
async function writeCutoff(db: WorkspaceRawClient, schemaName: string, userId: string, before?: number): Promise<void> {
  const write = () =>
    db.$executeRawUnsafe(
      `INSERT INTO ${qc(schemaName)} (user_id, not_before)
       VALUES ($1, CASE WHEN $2::bigint IS NULL THEN date_trunc('second', now()) ELSE to_timestamp($2::bigint) END)
       ON CONFLICT (user_id) DO UPDATE SET not_before = GREATEST(${qc(schemaName)}.not_before, EXCLUDED.not_before)`,
      userId,
      typeof before === 'number' && Number.isFinite(before) ? Math.floor(before) : null,
    )
  try {
    await write()
  } catch (e) {
    if (!hasSqlState(e, ['42P01'])) throw e
    await db
      .$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS ${qc(schemaName)} (user_id text PRIMARY KEY, not_before timestamptz NOT NULL)`)
      .catch((err: any) => {
        if (!hasSqlState(err, ['42P07', '23505'])) throw err
      })
    await write()
  }
}

/** A user's live sessions, newest first. */
export async function listUserSessions(db: WorkspaceRawClient, schemaName: string, userId: string): Promise<SessionInfo[]> {
  try {
    const rows = await db.$queryRawUnsafe<
      Array<{ id: string; created_at: Date; auth_time: Date; amr: any; refreshed_at: Date | null; not_after: Date | null; user_agent: string | null; ip: string | null }>
    >(
      `SELECT id::text AS id, created_at, auth_time, amr, refreshed_at, not_after, user_agent, ip
         FROM ${qs(schemaName)}
        WHERE user_id = $1 AND revoked_at IS NULL AND (not_after IS NULL OR not_after > now())
        ORDER BY created_at DESC LIMIT 100`,
      userId,
    )
    return rows.map((r) => ({
      id: r.id,
      createdAt: new Date(r.created_at).toISOString(),
      authTime: new Date(r.auth_time).toISOString(),
      amr: Array.isArray(r.amr) ? r.amr : [],
      refreshedAt: r.refreshed_at ? new Date(r.refreshed_at).toISOString() : null,
      notAfter: r.not_after ? new Date(r.not_after).toISOString() : null,
      userAgent: r.user_agent,
      ip: r.ip,
    }))
  } catch (e) {
    if (hasSqlState(e, ['42P01'])) return []
    throw e
  }
}

/**
 * How many days a new session of the project lasts however often it is
 * refreshed: the lifetime the project chose (ProjectAuthConfig.sessionLifetimeDays);
 * none, as before sessions, when it chose none, so a project that never asked
 * signs no one out; and DEFAULT_SESSION_LIFETIME_DAYS on a project whose own
 * migrations manage its security (lib/security/security-mode.ts), whose rules
 * expect sessions that end. When the choice or the mode cannot be read, the
 * default: a limit, never none on a guess.
 */
export async function projectSessionLifetimeDays(projectId: string): Promise<number | null> {
  try {
    const { prisma } = await import('@/lib/db/prisma')
    const row = await prisma.projectAuthConfig.findUnique({ where: { projectId }, select: { sessionLifetimeDays: true } })
    const chosen = sessionLifetimeDays(row?.sessionLifetimeDays ?? null)
    if (chosen !== null) return chosen
    const { getSecurityMode } = await import('@/lib/security/security-mode')
    return (await getSecurityMode(projectId)) === 'customer' ? DEFAULT_SESSION_LIFETIME_DAYS : null
  } catch {
    return DEFAULT_SESSION_LIFETIME_DAYS
  }
}

/** Forget which schemas hold a sessions table, so the next sign-in looks again: for tests and tools that drop one. */
export function forgetSessionsTables(): void {
  ensured.clear()
}
