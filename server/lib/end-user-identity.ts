/**
 * Shared end-user identity resolution for Express v1 routes.
 *
 * Every data route that touches workspace tables must resolve the caller's
 * RLS identity the same way, or own_rows policies drift between paths:
 *   - service-role API key            → bypass RLS
 *   - non-service key + X-User-Token  → act as that end-user
 *   - non-service key, no user token  → no user context (own_rows → no rows)
 */

import crypto from 'crypto'
import { isCheckAccountAddress } from '@/lib/services/check-accounts'
import { verify } from 'jsonwebtoken'
import { workspaceRawClient } from '@/lib/data-plane/regional'
import { authorizingProject } from '@/lib/auth-projection/read'
import { resolveJwtSecret } from '@/lib/services/jwtSecretManager'
import { noteEndUserActivity } from '@/lib/quota/kernel'
import { crossEnvironmentToken, endUserTokenSecret } from '@/lib/branches/auth-environment'
import { readEndUserBlocked } from '@/lib/services/end-user-blocked'
import { checkEndUserSession, sessionRefusalMessage, type SessionClaims } from '@/lib/auth/end-user-sessions'
import { isCustomerManagedForRequest } from '@/lib/security/security-mode'
import { userTokenRejection, type UserTokenRejection } from '@/lib/security/user-token-rejection'

export interface EndUserIdentity {
  userId: string
  role: string
  /** The session the token belongs to, and how and when its user signed in; null for a token from before sessions. */
  session?: SessionClaims | null
  email?: string | null
  /** The token's own issued-at and expiry, in seconds. */
  iat?: number | null
  exp?: number | null
}

/** The preview branch a request's key is bound to, for end-user tokens. */
export interface EndUserBranch {
  id: string
  name: string
  schemaName: string
}

function bareToken(rawTokenInput: string): string {
  return rawTokenInput.startsWith('Bearer ') ? rawTokenInput.substring(7) : rawTokenInput
}

/**
 * Verify an end-user's X-User-Token / Authorization JWT for a given project and
 * return their id + role — or null if the token is missing, invalid, for a
 * different project, or has been revoked via /auth/logout.
 *
 * With `branch`, the token must have been issued on that branch: it is verified
 * with the branch's derived secret and checked against the branch's own
 * blacklist (lib/branches/auth-environment.ts). Without it, only a production
 * token verifies.
 */
export async function resolveEndUserFromToken(
  projectId: string,
  rawTokenInput: string | undefined,
  branch: EndUserBranch | null = null,
  /**
   * countActivity: false checks a session without counting its user active
   * this month, for a token that is not the caller's own (a function's
   * verifyToken reads every session a request carries, lib/services/ai-functions/route-module-runner.ts).
   */
  caller: {
    carriesProbeToken?: boolean
    countActivity?: boolean
    /**
     * Told when the token is the project's own but its session is refused
     * (signed out, ended, replaced by a newer token), so a door that would
     * otherwise serve the request anonymously can answer 401 instead.
     */
    onSessionRefused?: (message: string) => void
    /**
     * Told when a token was sent but is not a session token of this project:
     * expired, badly signed, malformed, another project's, another
     * environment's, or a typed token such as a realtime ticket. A door that
     * would otherwise serve the request as a signed-out visitor answers 401
     * instead (lib/security/user-token-rejection.ts).
     */
    onTokenRejected?: (rejection: UserTokenRejection) => void
  } = {},
): Promise<EndUserIdentity | 'blocked' | null> {
  if (!rawTokenInput) return null
  const rawToken = bareToken(rawTokenInput)
  const rejected = (cause: unknown): null => {
    caller.onTokenRejected?.(userTokenRejection(cause))
    return null
  }
  // The region's copy while it is fresh, home otherwise (lib/auth-projection/read.ts).
  const project = await authorizingProject(projectId)
  // Without a secret the project has issued no end-user token, so this is not one.
  if (!project?.jwtSecret) return rejected(null)
  let payload: any
  try {
    payload = verify(rawToken, endUserTokenSecret(resolveJwtSecret(project.jwtSecret), branch), { algorithms: ['HS256'] })
  } catch (err) {
    return rejected(err)
  }
  if (payload?.projectId !== projectId || !payload.userId) return rejected(null)
  // A realtime ticket (typ 'sse'), or any other typed token, is not a session:
  // only the door it was minted for redeems it (lib/realtime/sse-ticket.ts).
  if (payload.typ !== undefined) return rejected(null)
  if ((payload.br ?? null) !== (branch?.id ?? null)) return rejected(null)
  // The blacklist and the users table are in the project's database, in its
  // region. Resolved before the fail-open checks below: they accept a token
  // when its status cannot be read, which for a region this process cannot
  // reach would honour every revoked and blocked token. The error fails the
  // request instead.
  const db = await workspaceRawClient(projectId)
  // Honour /auth/logout revocations.
  if (payload.jti) {
    try {
      const schemaName = branch?.schemaName ?? `workspace_${projectId}`
      const rows = await db.$queryRawUnsafe<{ jti: string }[]>(
        `SELECT jti FROM "${schemaName}"."_token_blacklist" WHERE jti = $1 LIMIT 1`,
        payload.jti,
      )
      if (rows.length > 0) {
        // Signed out with /auth/logout: refused as a signed-out session is
        // below, rather than read as a signed-out visitor.
        caller.onSessionRefused?.(sessionRefusalMessage('revoked'))
        return null
      }
    } catch (err: any) {
      // A project that has never revoked a token has no `_token_blacklist`
      // table, so 42P01 genuinely means "nothing can have been revoked" and
      // accepting the token is correct.
      //
      // ANY OTHER failure means revocation status could not be determined, and
      // the token is accepted anyway. That is a deliberate FAIL-OPEN policy, not
      // an accident: failing closed would reject every token during a transient
      // database error, turning a blip into a total auth outage for every
      // end user of every project. Accepting a small revocation window is the
      // better trade at this scale — but it IS a trade, and it was previously
      // made by an empty `catch {}` that nobody could see or revisit.
      //
      // So the unexpected case is now loud. If this ever fires, a revoked token
      // was honoured, and that is a security event worth a human reading.
      const text = String(err?.message ?? err)
      const tableMissing = err?.code === '42P01' || text.includes('42P01')
      if (!tableMissing) {
        console.error(
          `[EndUserIdentity] token revocation check FAILED OPEN for project ${projectId} ` +
          `(jti=${String(payload.jti).slice(0, 8)}…): ${text}. ` +
          `A revoked token would have been accepted.`,
        )
      }
    }
  }
  // The session the token names (lib/auth/end-user-sessions.ts): one signed
  // out, ended or moved on to a newer token is no user. Unlike the checks
  // around it this one fails closed: a read that fails throws and fails the
  // request, rather than honouring a session nobody could see. A token from
  // before sessions passes as it always did, except on a project whose own
  // rules may read the session it does not have.
  const sessionSchema = branch?.schemaName ?? `workspace_${projectId}`
  const verdict = await checkEndUserSession(db, sessionSchema, payload, {
    requireSession: payload.session_id === undefined ? await isCustomerManagedForRequest(projectId) : false,
  })
  if ('reason' in verdict) {
    caller.onSessionRefused?.(sessionRefusalMessage(verdict.reason))
    return null
  }
  // Blocking promises "existing JWT tokens stop working immediately"
  // (block_end_user's description and its success message) — which is only
  // true if request-time resolution checks it. Before this check, is_blocked
  // was read at sign-in and refresh alone, so a blocked user's live token
  // kept working for up to seven days. Read as the service role: the users
  // table is row-level secured against the app role (lib/services/end-user-blocked.ts).
  // A missing table or column means nobody was ever blocked; any other failure
  // fails open like the revocation check above, and just as loudly.
  try {
    const schemaName = branch?.schemaName ?? `workspace_${projectId}`
    // 'blocked', not null: the caller answers 403 — the promised behavior —
    // instead of silently serving the request as an anonymous caller.
    if (await readEndUserBlocked(db, schemaName, String(payload.userId))) return 'blocked'
  } catch (err: any) {
    const text = String(err?.message ?? err)
    const absent = err?.code === '42P01' || err?.code === '42703' || text.includes('42P01') || text.includes('42703')
    if (!absent) {
      console.error(
        `[EndUserIdentity] is_blocked check FAILED OPEN for project ${projectId}: ${text}. ` +
        `A blocked user's token would have been accepted.`,
      )
    }
  }
  // An authenticated data request is use: count the end user active this month
  // (throttled to one write a day, never blocks). A preview branch's test users
  // are not the month's active users.
  if (!branch && caller.countActivity !== false) {
    const email = typeof payload.email === 'string' ? payload.email : null
    // Backenly's signed probe using its own check account is not the month's
    // active user (lib/security/platform-probe.ts); everyone else is.
    noteEndUserActivity(projectId, String(payload.userId), email, {
      platformProbe: caller.carriesProbeToken === true && isCheckAccountAddress(email),
    })
  }
  return {
    userId: String(payload.userId),
    role: payload.role ?? 'user',
    session: verdict.claims,
    email: typeof payload.email === 'string' ? payload.email : null,
    iat: typeof payload.iat === 'number' ? payload.iat : null,
    exp: typeof payload.exp === 'number' ? payload.exp : null,
  }
}

/**
 * The refusal for a user token that did not verify because it belongs to the
 * other environment, or null when it is simply not valid (which the data plane
 * answers as it always has, by serving the request with no user).
 */
export async function crossEnvironmentUserToken(
  projectId: string,
  rawTokenInput: string,
  branch: EndUserBranch | null,
): Promise<{ code: string; error: string } | null> {
  const project = await authorizingProject(projectId)
  if (!project?.jwtSecret) return null
  return crossEnvironmentToken(bareToken(rawTokenInput), resolveJwtSecret(project.jwtSecret), branch)
}

/** SHA-256 hash used to look up API keys — shared so every route hashes identically. */
export function hashApiKey(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex')
}
