/**
 * Dynamic catch-all route — Express version.
 *
 * Handles generic CRUD for generated tables:
 *   GET    /api/v1/:resource
 *   GET    /api/v1/:resource/:id
 *   POST   /api/v1/:resource
 *   PUT    /api/v1/:resource/:id
 *   PATCH  /api/v1/:resource/:id
 *   DELETE /api/v1/:resource/:id
 *
 * projectId is DERIVED from the API key — never from the URL or query params.
 */

import { Router } from 'express'
import { carriesInternalToken } from '@/lib/security/platform-probe'
import { headerValue } from '../lib/header-value'
import type { Request, Response } from 'express'
import { prisma } from '@/lib/db'
import { isRegionError } from '@/lib/data-plane/regional'
import { authorizingKeyByHash, isAuthorizationUnavailable } from '@/lib/auth-projection/read'
import { verify } from 'jsonwebtoken'
import { enforceKeyRateLimit, enforceRateLimitByKeyId } from '../lib/auth'
import { clientIpFromNodeRequest } from '@/lib/security/client-ip'
import { isSharedKey } from '@/lib/security/shared-key-rate'
import { regionalRateCounting, type RateKey } from '@/lib/auth-projection/rate'
import { hashApiKey, resolveEndUserFromToken, crossEnvironmentUserToken, type EndUserIdentity } from '../lib/end-user-identity'
import { handleViaPostgrest } from './postgrest-handler'
import { handleRpcViaPostgrest } from './rpc-handler'
import { ADMIN_KEY_IN_BROWSER, adminKeyInBrowser, isRlsBoundAdminKey } from '@/lib/security/admin-key-placement'
import { isFunctionSwitchedOff } from '@/lib/services/ai-functions/status'
import { isFunctionAnswerPath, isRpcAnswerPath, isTableAnswerPath } from '@/lib/security/data-answers'
import { v1NotFoundBody } from '@/lib/api/v1/route-not-found'
import {
  SERVICE_ROLE_IN_BROWSER,
  detectBrowserOrigin,
  recordServiceRoleBrowserBlock,
  serviceRoleRefusalMessage,
} from '@/lib/security/service-role-exposure'
import {
  MCP_KEY_HINT,
  MCP_KEY_IN_APP,
  isKeyPlacementRefusal,
  isMcpCredential,
  mcpKeyRefusalMessage,
} from '@/lib/security/key-placement'
import { endUserBearerToken } from '@/lib/security/end-user-bearer'
import { endUserSqlClaims, type EndUserSqlClaims } from '@/lib/services/rls-session'
import {
  invalidTokenChallenge,
  isUserTokenRefusal,
  presentedUserToken,
  USER_TOKEN_EXPIRED,
  type UserTokenRejection,
} from '@/lib/security/user-token-rejection'
import { asyncRoute } from '../lib/async-route'
import { markAsWritten } from '../lib/v1-error-shape'
import { refuseUnlessServing } from '../lib/serving-gate'
import { touchProjectActivity } from '@/lib/projects/activity'
import { ENVIRONMENT_HEADER, environmentHeaderValue } from '@/lib/branches/key-scope'
import {
  isGrowingWrite,
  projectRestriction,
  restrictionDetails,
  restrictionMessage,
  RESTRICTED_CODE,
} from '@/lib/usage/restrictions'

const router = Router()

// ── Auth helpers (no NextRequest dependency) ──────────────────────────────────

interface AuthResolution {
  success: boolean
  projectId?: string
  keyId?: string
  userId?: string
  // RLS identity for the workspace DB session.
  endUserId?: string
  /** What the runtime verified about that end user (address, role, session), for the claims SQL reads. */
  endUser?: { email: string | null; role: string; session: EndUserIdentity['session'] } | null
  /** The same, with the token's own times, for SQL run here rather than through PostgREST: a function's ctx.db. */
  endUserClaims?: EndUserSqlClaims | null
  isServiceRole?: boolean
  userRole?: string
  /**
   * Branch schema this credential is bound to, or undefined for main.
   * Resolved from ApiKey.branchId during authentication and never from the
   * request, because a client-settable value here selects a PostgreSQL schema.
   */
  branchSchema?: string
  /** The bound branch's name, for the X-Backenly-Environment response header. */
  branchName?: string
  /**
   * The key's granular permission set, for the method gate both data doors
   * apply. Only set when a KEY authenticated: Bearer identities carry their
   * authority in the token (end-user RLS, platform service-role), not here.
   */
  permissions?: string[]
  /** What the key's rate-limit window is counted by, when a key authenticated. */
  rateKey?: RateKey
  error?: string
  code?: string
  /** Replaces the generic "include a credential" hint when the credential was present but wrong. */
  hint?: string
}

/**
 * Exported so /api/v2 authenticates through the EXACT same path. Two auth
 * implementations for two surfaces over one data plane is how a fix lands on
 * one and not the other.
 */
/**
 * The method gate for a key's granular permissions, shared by both data doors.
 *
 * `set_key_permissions` and the key editor have always written
 * `ApiKey.permissions`, and the legacy Express routers checked it — but the
 * data plane (/db here and /api/v2) never did, so a key narrowed to ['read']
 * kept writing and the tool's "✅ permissions updated" changed nothing that
 * mattered. Service-role keys bypass by definition, as in checkPermission;
 * 'admin' grants everything via hasPermission. Returns true when it REFUSED
 * (response already sent), mirroring refuseUnlessServing's contract.
 */
export function refuseIfKeyLacksMethodPermission(
  req: Request,
  res: Response,
  auth: AuthResolution,
): boolean {
  if (!auth.keyId || auth.isServiceRole) return false
  const required = req.method === 'GET' || req.method === 'HEAD' ? 'read' : 'write'
  const permissions = auth.permissions ?? []
  const allowed = permissions.includes('admin') || permissions.includes(required)
  if (allowed) return false
  res.status(403).json({
    code: 'INSUFFICIENT_KEY_PERMISSIONS',
    error: `This API key does not have '${required}' permission.`,
    required,
    permissions,
    hint: `The key's permission set is ${JSON.stringify(permissions)}. Use a key with '${required}' access, or update this key's permissions.`,
  })
  return true
}

/**
 * The status for a refused authentication on a data door. A refusal of a
 * valid credential (a key used where it may not be, an end user the project
 * blocked) is 403: the caller is known and refused, and 401 would send them to
 * re-issue a credential that is fine. Anything else is 401.
 */
export function authRefusalStatus(code: string | undefined): 401 | 403 {
  return isKeyPlacementRefusal(code) || code === 'END_USER_BLOCKED' ? 403 : 401
}

/**
 * The end-user token in `Authorization: Bearer`, for a request that brings the
 * project's key in x-api-key and no X-User-Token. Only a token that names a
 * project (an end-user token) is taken; a platform session token is not one,
 * and the key path never reads it as a user. The rule is shared with the Next
 * v1 routes (lib/security/end-user-bearer.ts).
 */
export function endUserBearer(req: Request): string | undefined {
  return endUserBearerToken(req.headers['authorization'] as string | undefined)
}

export async function getProjectIdFromAuth(
  req: Request,
  /**
   * `functionCall`: the request calls a function (/fn/{name}). A function may
   * check a token of its own making, so there a token Backenly cannot read is
   * left to the function, as before; only this project's own token that has
   * expired, or whose session ended, is refused.
   */
  { functionCall = false }: { functionCall?: boolean } = {},
): Promise<AuthResolution> {
  const xApiKey = req.headers['x-api-key'] as string | undefined
  if (xApiKey) {
    const keyHash = hashApiKey(xApiKey)
    // The region's copy while it is fresh, home otherwise (lib/auth-projection/read.ts).
    const key = await authorizingKeyByHash(keyHash)
    if (!key) return { success: false, error: 'Invalid API key', code: 'INVALID_API_KEY' }
    if (key.expiresAt && key.expiresAt < new Date()) return { success: false, error: 'API key has expired', code: 'API_KEY_EXPIRED' }
    if (!key.projectId) return { success: false, error: 'API key is not associated with a project', code: 'NO_PROJECT_ID' }

    // ── An MCP credential is never an app's key ──────────────────────────────
    //
    // This function used to serve any row its hash matched, as service role, so
    // an agent's own MCP key worked as a data key from curl and from Node and
    // was shipped in app code. The runtime's doors refuse it first
    // (lib/security/key-placement.ts); this is the same rule at the point that
    // grants data access, for a request a door let through. Checked before the
    // browser rule because it applies from anywhere.
    if (isMcpCredential(key)) {
      return { success: false, error: mcpKeyRefusalMessage(key.name ?? null), code: MCP_KEY_IN_APP, hint: MCP_KEY_HINT }
    }

    // ── A service-role key must never answer a browser ────────────────────────
    //
    // This is the path /api/v2 and the PostgREST handler authenticate through,
    // so it is the one that actually serves tenant data — the guard belongs here
    // as much as in v1AuthMiddleware, and putting it in only one of them is how a
    // fix lands on one surface and not the other (see this function's own
    // docstring). A service-role key short-circuits every RLS policy; from a
    // browser that is every row of every table, exposed to anyone with devtools.
    if (key.serviceRole) {
      const verdict = detectBrowserOrigin(req.headers as Record<string, string | string[] | undefined>)
      if (verdict.isBrowser) {
        recordServiceRoleBrowserBlock({
          projectId: key.projectId,
          apiKeyId: key.id,
          keyName: key.name ?? null,
          keyPrefix: key.keyPrefix ?? null,
          verdict,
          method: req.method,
          path: req.originalUrl ?? req.url ?? '',
        }).catch(() => {})
        return {
          success: false,
          error: serviceRoleRefusalMessage(key.name ?? null),
          code: SERVICE_ROLE_IN_BROWSER,
        }
      }
    }
    // An admin-role key bound by row-level security: server-only, refused from
    // the cutoff date on and recorded until then (lib/security/admin-key-placement.ts).
    if (isRlsBoundAdminKey(key)) {
      const refused = adminKeyInBrowser(
        { id: key.id, name: key.name ?? null, keyPrefix: key.keyPrefix ?? null, projectId: key.projectId },
        detectBrowserOrigin(req.headers as Record<string, string | string[] | undefined>),
        { method: req.method, path: req.originalUrl ?? req.url ?? '' },
      )
      if (refused) return { success: false, error: refused.message, code: ADMIN_KEY_IN_BROWSER }
    }
    // Counted in the region, the key's last use goes home with its count
    // (lib/auth-projection/rate.ts), rather than as a write per request.
    if (!regionalRateCounting()) {
      // history: usage bookkeeping (last used, rate-limit window), not configuration
      prisma.apiKey.update({ where: { id: key.id }, data: { lastUsed: new Date() } }).catch(console.error)
    }

    // A key bound to a branch that was merged or discarded must NOT silently
    // fall back to main. That is the one failure mode branch routing can have
    // that is worse than an error: a staging credential quietly starts reading
    // and writing production, and every request succeeds while it does it.
    if (key.branch && key.branch.status !== 'active') {
      return {
        success: false,
        error:
          'This key is bound to a branch that is no longer active. Issue a key for another ' +
          'branch, or a main key, rather than letting it fall back to production data.',
        code: 'BRANCH_INACTIVE',
      }
    }

    // RLS identity:
    //   - service-role key → bypass RLS (backends, cron, internal tools)
    //   - non-service key + X-User-Token → act as that end-user (own_rows)
    //   - non-service key + Authorization: Bearer <end-user token>, when no
    //     X-User-Token is sent → the same, through the same resolver
    //   - non-service key, no user token → no user context (own_rows → empty)
    //
    // On a branch key the user token must have been issued on that branch.
    // A production token used to be accepted here, so a preview test read the
    // branch as a production user id; it is now refused by name, as is a
    // branch token sent with a main key.
    let endUserId: string | undefined
    let endUserVerified: { email: string | null; role: string; session: EndUserIdentity['session'] } | null = null
    let endUserClaims: EndUserSqlClaims | null = null
    let userRole: string | undefined
    if (!key.serviceRole) {
      // An empty X-User-Token, or "null" or "undefined", is no token at all.
      const userToken = presentedUserToken(req.headers['x-user-token'] as string | undefined) ?? endUserBearer(req)
      const branch = key.branch
        ? { id: key.branch.id, name: key.branch.name, schemaName: key.branch.schemaName }
        : null
      const sessionRefusal: { message: string | null } = { message: null }
      const tokenRefusal: { rejection: UserTokenRejection | null } = { rejection: null }
      const endUser = await resolveEndUserFromToken(key.projectId, userToken, branch, {
        carriesProbeToken: carriesInternalToken({ headers: { get: (name: string) => headerValue(req.headers[name.toLowerCase()]) } }),
        onSessionRefused: (message) => { sessionRefusal.message = message },
        onTokenRejected: (rejection) => { tokenRefusal.rejection = rejection },
      })
      // The project's own token for a session that was signed out, ended or
      // replaced by a newer token: 401, so the app signs in or refreshes,
      // rather than reading as a stranger (lib/auth/end-user-sessions.ts).
      if (sessionRefusal.message) {
        return { success: false, error: sessionRefusal.message, code: 'SESSION_NOT_VALID' }
      }
      if (endUser === 'blocked') {
        // The promised behavior of block_end_user: a 403 on the next
        // request, not a silent downgrade to the anonymous identity.
        return {
          success: false,
          error: 'This account has been blocked by the project owner.',
          code: 'END_USER_BLOCKED',
        }
      }
      if (endUser) {
        endUserId = endUser.userId
        userRole = endUser.role
        endUserVerified = { email: endUser.email ?? null, role: endUser.role, session: endUser.session ?? null }
        endUserClaims = endUserSqlClaims(endUser, endUser.session ?? null)
      } else if (userToken) {
        const other = await crossEnvironmentUserToken(key.projectId, userToken, branch)
        if (other) {
          return {
            success: false,
            error: other.error,
            code: other.code,
            hint: 'Sign the user in with the same key you use for data requests.',
          }
        }
        // A token was sent and is not a session of this project (expired,
        // badly signed, another project's): 401, so the app refreshes or signs
        // in again, rather than reading as a signed-out visitor with no signal
        // (production audit 2026-12-05, D8). Without a token the request is
        // still a signed-out visitor's.
        const rejection = tokenRefusal.rejection
        if (rejection && (!functionCall || rejection.code === USER_TOKEN_EXPIRED)) {
          return { success: false, error: rejection.error, code: rejection.code, hint: rejection.hint }
        }
      }
    }

    // ── Branch routing is ON, and both hazards it had are closed ─────────────
    //
    // Neither was assumed away; both were measured on PG 16 and then fixed.
    //
    //   ROW SECURITY — `LIKE ... INCLUDING ALL` copies no RLS. A clone had
    //   relrowsecurity = false and zero policies, and a non-privileged role read
    //   every fixture row. lib/branches/rls-clone.ts now replicates policies plus
    //   ENABLE/FORCE before any data exists; after it, that role sees 0 rows
    //   without an identity and 1 with one, and every policy's catalog rendering
    //   matches main byte for byte.
    //
    //   SEQUENCES — the same clone copied serial DEFAULTs verbatim, so the branch
    //   shared main's counters: one insert either side produced ids 1 and 2 from
    //   the same sequence. lib/branches/sequence-isolation.ts gives each cloned
    //   column its own sequence, level with main and OWNED BY its table.
    //
    // Both are re-verified against the live catalog before a branch is ever
    // registered (lib/postgrest/registration.ts), and that check fails CLOSED —
    // an unverifiable branch is not a servable branch.
    //
    // The schema still comes from the KEY and never from a request header; see
    // profileForBranchSchema for why a header would be a cross-tenant bypass.
    return {
      success: true,
      projectId: key.projectId,
      keyId: key.id,
      userId: key.userId,
      endUserId,
      endUser: endUserVerified,
      endUserClaims,
      isServiceRole: !!key.serviceRole,
      userRole,
      branchSchema: key.branch?.schemaName,
      branchName: key.branch?.name,
      permissions: key.permissions ?? [],
      rateKey: { id: key.id, keyHash, rateLimit: key.rateLimit, rateLimitWindow: key.rateLimitWindow, shared: isSharedKey(key) },
    }
  }

  const authHeader = req.headers['authorization'] as string | undefined
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.substring(7)
    try {
      // Decode without verification first to extract projectId, then re-verify
      // with the correct secret. End-user tokens are signed with project.jwtSecret;
      // platform tokens are signed with JWT_SECRET. We try both.
      const unverified: any = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString())

      if (unverified?.projectId) {
        // A token issued on a preview branch only means something with that
        // branch's key. Alone, it would resolve to production, where its
        // signature does not verify anyway; say why rather than "invalid".
        if (typeof unverified.br === 'string') {
          return {
            success: false,
            error:
              'This end-user token was issued on a preview branch, so it is not valid on production. ' +
              "Send it as X-User-Token together with that branch's preview key in x-api-key.",
            code: 'BRANCH_TOKEN_ON_MAIN',
            hint: 'Sign the user in with the same key you use for data requests.',
          }
        }
        // An end-user token says WHO is asking; the project's key says through
        // what. The key carries the project's permission set and rate limit,
        // and with it the token goes through the one end-user resolver (its
        // revocation, block and branch checks). So the data plane takes an
        // end-user token only together with a key, as the client docs and the
        // SDK always send it; Authorization: Bearer is still read as the token
        // when the key comes in x-api-key.
        return {
          success: false,
          error: "End-user tokens are accepted with the project's key: send the key as x-api-key and this token as X-User-Token (or keep it in Authorization).",
          code: 'API_KEY_REQUIRED',
          hint: "Add the project's publishable key in the x-api-key header.",
        }
      }

      // Platform token — verify with JWT_SECRET (no fallback string; fail
      // closed if env not set). Platform owners operate as service-role over
      // their own project's data (dashboard-style full access).
      const jwtSecret = process.env.JWT_SECRET
      if (!jwtSecret) return { success: false, error: 'Server misconfiguration', code: 'CONFIG_ERROR' }
      const decoded: any = verify(token, jwtSecret, { algorithms: ['HS256'] })
      if (!decoded?.userId) return { success: false, error: 'Invalid token', code: 'INVALID_TOKEN' }
      const user = await prisma.user.findUnique({
        where: { id: decoded.userId },
        select: { id: true, projects: { take: 1, select: { id: true } } },
      })
      if (!user || user.projects.length === 0) return { success: false, error: 'No project found for user', code: 'NO_PROJECT' }
      return { success: true, projectId: user.projects[0].id, userId: user.id, isServiceRole: true }
    } catch (err) {
      // An unreachable region, or authorization that could not be checked, is
      // the server's fault, not the token's.
      if (isRegionError(err) || isAuthorizationUnavailable(err)) throw err
      return { success: false, error: 'Invalid or expired token', code: 'INVALID_TOKEN' }
    }
  }

  return { success: false, error: 'Authentication required', code: 'NO_AUTH_PROVIDED' }
}

// ── Request handler ────────────────────────────────────────────────────────────

// Auth sub-paths that must never be intercepted by the dynamic catch-all.
// Requests to these paths without an explicit route handler should return a
// clear 404 rather than a confusing "Invalid or expired token" 401.
const AUTH_PATH_SEGMENTS = new Set([
  'login', 'signin', 'signup', 'register', 'logout', 'refresh-token',
  'forgot-password', 'reset-password', 'me', 'session', 'token',
])

// UUID matcher used to detect the leading project-id segment in SDK URLs
// like /api/v1/{projectId}/db/{tableName}.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Count the request against the key's rate limit and answer 429 past it.
 * True when the request was refused (the answer is sent). A request without a
 * key (a platform session) is not counted here.
 */
async function refusedByKeyRateLimit(req: Request, res: Response, keyId: string | undefined, rateKey: RateKey | undefined): Promise<boolean> {
  if (!keyId) return false
  const client = clientIpFromNodeRequest(req)
  const rl = rateKey ? await enforceKeyRateLimit(rateKey, client) : await enforceRateLimitByKeyId(keyId, client)
  res.setHeader('X-RateLimit-Remaining', String(rl.remaining))
  res.setHeader('X-RateLimit-Reset', String(Math.floor(rl.resetAt.getTime() / 1000)))
  if (rl.allowed) return false
  if (rl.retryAfter) res.setHeader('Retry-After', String(rl.retryAfter))
  res.status(429).json({
    error: {
      code: 'RATE_LIMIT_EXCEEDED',
      message: `Rate limit exceeded. Try again in ${rl.retryAfter ?? 'a moment'} second(s).`,
      details: { retryAfter: rl.retryAfter, resetAt: rl.resetAt.toISOString() },
    },
  })
  return true
}

async function handleDynamicRequest(req: Request, res: Response) {
  const rawPath = (req.params as any)[0]?.split('/').filter(Boolean) || []

  // ── Public discovery: GET /api/v1/{projectId} ────────────────────────────────
  // No auth, no API key. Returns a friendly catalogue so the user clicking the
  // "open production endpoint" link from the dashboard sees their backend is
  // alive — instead of a raw auth error JSON. Every data route under this URL
  // still requires the API key.
  if (
    req.method === 'GET' &&
    rawPath.length === 1 &&
    UUID_RE.test(rawPath[0])
  ) {
    return serveProjectDiscovery(rawPath[0], req, res)
  }

  // Block auth-looking paths from reaching the API-key auth layer.
  // This catches e.g. /auth/login when the explicit route wasn't matched,
  // preventing the JWT-verification error from returning a misleading 401.
  const hasAuthSegment = rawPath.includes('auth')
  const lastSegment = rawPath[rawPath.length - 1] ?? ''
  if (hasAuthSegment || AUTH_PATH_SEGMENTS.has(lastSegment)) {
    // The routes there are, the same answer the auth router gives.
    const [projectId, ...rest] = rawPath
    res.status(404).json(v1NotFoundBody(projectId ?? '', rest))
    return
  }

  const authResult = await getProjectIdFromAuth(req, { functionCall: isFunctionAnswerPath(req.baseUrl + req.path) })
  if (!authResult.success) {
    // A refused end-user token says so in RFC 6750's challenge, as PostgREST does.
    if (isUserTokenRefusal(authResult.code)) {
      res.setHeader('WWW-Authenticate', invalidTokenChallenge(authResult.error ?? 'The end-user token is not valid.'))
    }
    // A valid key used in the wrong place is refused, not unauthenticated: 401
    // would send the developer to re-issue a key that is fine. Matches /api/v2.
    res.status(authRefusalStatus(authResult.code)).json({
      error: authResult.error || 'Authentication required',
      code: authResult.code || 'AUTHENTICATION_REQUIRED',
      hint: authResult.hint ?? "Include the project's key in x-api-key, and an end user's token in X-User-Token.",
    })
    return
  }

  const { projectId, keyId, userId, endUserId, endUser, endUserClaims, isServiceRole, userRole, branchSchema, branchName } = authResult

  // The project served here is the KEY's, which the URL-keyed serving gate
  // never saw when the path is the legacy `/api/v1/{table}` form. Judge it now
  // that it is known, or a paused or locked project's key walks straight past.
  if (await refuseUnlessServing(res, projectId)) return
  if (refuseIfKeyLacksMethodPermission(req, res, authResult)) return
  void touchProjectActivity(projectId)

  // Strip the URL prefix that the SDK and verifier always include:
  //   /api/v1/{projectId}/db/{tableName}[/{id}]   →  pathSegments = [tableName, …]
  // The executeServerlessApi() executor expects pathSegments[0] to be the API
  // name (table). Previously we passed [projectId, 'db', tableName] verbatim,
  // so the executor looked up an API named after the projectId and returned
  // 404 ("availableApis": [...table names])  on every single CRUD call.
  //
  // Tolerant: only strip segments we recognise. Calls without the projectId
  // (Next.js style: /api/v1/{tableName}) still work because the leading
  // segment is not a UUID and not skipped.
  let path = [...rawPath]
  if (path.length > 0 && UUID_RE.test(path[0]) && path[0] === projectId) {
    path = path.slice(1)
  }
  // Strip a leading `/db/` collection prefix that the SDK uses for CRUD.
  // We only strip when there is a following segment (the table name), so
  // a hypothetical /api/v1/db endpoint still routes correctly. Only a `db`
  // written as a plain segment, not one percent-decoding made (%64b): those
  // are the paths every server gives a table's answer its headers on
  // (isTableAnswerPath, lib/security/data-answers.ts).
  if (path.length >= 2 && path[0].toLowerCase() === 'db' && isTableAnswerPath(req.baseUrl + req.path)) {
    path = path.slice(1)
  }

  // ── /rpc/{fn}: a project's own PostgreSQL function (server/routes/rpc-handler.ts) ──
  // After authentication, the serving gate and the key's method permission, as
  // /db. Only on the path as sent (isRpcAnswerPath), never one percent-decoding
  // made, so it is answered with the headers every server gives a data answer.
  if (path.length === 2 && path[0].toLowerCase() === 'rpc' && isRpcAnswerPath(req.baseUrl + req.path)) {
    // A call spends the key's rate limit, as a /db request does below: a
    // function can do as much work as any query, so it is no way around it.
    if (await refusedByKeyRateLimit(req, res, keyId, authResult.rateKey)) return
    // Past the database grace period the data API is read-only: a POST call
    // may write, so it is refused as a growing write is. GET runs read-only.
    if (req.method.toUpperCase() === 'POST') {
      const restriction = await projectRestriction(projectId!, 'db_bytes')
      if (restriction.restricted) {
        res.status(403).json({
          error: {
            code: RESTRICTED_CODE,
            message: restrictionMessage('db_bytes', restriction),
            details: restrictionDetails('db_bytes', restriction),
          },
        })
        return
      }
    }
    res.setHeader(ENVIRONMENT_HEADER, environmentHeaderValue(branchSchema ? branchName : null))
    await handleRpcViaPostgrest(req, res, path[1], {
      projectId: projectId!,
      endUserId,
      endUser,
      isServiceRole,
      branchSchema,
    })
    return
  }

  // ── /fn/{name} — invoke a callable AI function by name ──────────────────
  // This is what the API Builder exposes as "Business Logic" endpoints.
  // We dispatch here (instead of falling through to the generic API
  // executor) because functions are addressed by name, not by table.
  // Only `manual` triggerType functions are directly callable; auto-fired
  // triggers (on_db_*, on_signup, cron) reject with 405 to make the reason
  // obvious instead of silently 404'ing in the executor lookup.
  //
  // Only on a function's path as sent, too: `fn` and `db` written as plain
  // segments, not ones percent-decoding made (%66n, fn%2F{name}). Those are the
  // paths every server in front of this one gives a function's answer its
  // headers on (isFunctionAnswerPath, lib/security/data-answers.ts).
  if (path.length >= 2 && path[0].toLowerCase() === 'fn' && isFunctionAnswerPath(req.baseUrl + req.path)) {
    const fnName = path[1]
    try {
      const fn = await prisma.aiFunction.findFirst({
        where: { projectId: projectId!, name: fnName },
        select: { id: true, status: true, triggerType: true },
      })
      if (!fn) {
        res.status(404).json({
          error: `Function "${fnName}" not found`,
          code: 'FUNCTION_NOT_FOUND',
        })
        return
      }
      // ── `status` records the last RUN. It does not gate invocation. ─────────
      //
      // This used to refuse anything that was not exactly 'active', which put
      // functions into a state they could not leave. The sequence:
      //
      //   1. a call throws — a bad row, a downstream timeout, anything
      //   2. the executor writes status='error' (executor.ts, on every throw)
      //   3. every subsequent call 409s with FUNCTION_INACTIVE
      //   4. status only clears on a SUCCESSFUL run, which step 3 prevents
      //
      // So one transient failure permanently removed a deployed endpoint, and
      // regenerating it left a window where callers got FUNCTION_INACTIVE for a
      // function that plainly existed. Reported from a real build.
      //
      // The field conflates two things: whether the function is DEPLOYED, and
      // how it LAST behaved. Only the first is a reason to refuse a request. A
      // function whose previous run errored is still deployed, and the next call
      // may well be the one that works — which is also the only way it can
      // recover on its own.
      //
      // A deliberate OFF remains a real refusal: that one is an owner's act,
      // not a side effect of a runtime error. The console toggle and MCP
      // set_active write 'inactive' — this gate once listed only the older
      // 'disabled'/'deleted' spellings, so a switched-off function stayed live
      // here while every other surface said it was off.
      if (isFunctionSwitchedOff(fn.status)) {
        res.status(409).json({
          error: `Function "${fnName}" is switched off`,
          code: 'FUNCTION_DISABLED',
          // Switching it back on is the remedy; regenerating it, which this
          // used to suggest by a name agents cannot call, replaced its code.
          hint: `Switch it back on from the project's Functions page, or over MCP with functions { action: "set_active", name: "${fnName}", active: true }.`,
        })
        return
      }
      const CALLABLE_TRIGGER_TYPES = new Set(['manual', 'http'])
      if (!CALLABLE_TRIGGER_TYPES.has(fn.triggerType)) {
        res.status(405).json({
          error: `Function "${fnName}" is an auto-fired trigger (${fn.triggerType}) and cannot be invoked directly via REST. It runs automatically when the trigger event occurs.`,
          code: 'FUNCTION_NOT_CALLABLE',
          triggerType: fn.triggerType,
        })
        return
      }

      // GET → no body; POST/PUT/PATCH → body becomes the event data.
      // Query params are always merged in so `?key=value` works for GET too.
      const queryData: Record<string, any> = {}
      Object.entries(req.query || {}).forEach(([k, v]) => {
        queryData[k] = Array.isArray(v) ? v[0] : v
      })
      const bodyData = req.body && typeof req.body === 'object' ? req.body : {}
      const eventData = { ...queryData, ...bodyData }

      // Forward the caller's auth/signature headers to the function handler —
      // generated route modules read x-user-token / x-admin-key directly.
      const { pickFnHeaders } = await import('@/lib/services/ai-functions/forward-headers')
      const fwdHeaders = pickFnHeaders(h => req.headers[h])

      const { executeAiFunction } = await import('@/lib/services/ai-functions/executor')
      const { answerHeaders, logsFor, runnerRefusal, statusHasBody } = await import('@/lib/services/ai-functions/reply')
      const result = await executeAiFunction(fn.id, projectId!, {
        type: 'manual',
        data: eventData,
      }, {
        // Match the Next.js path: pass the resolved RLS identity so functions
        // that touch workspace tables honour own_rows for end-users while
        // service-role callers retain full access. With the caller's session,
        // as there: without it ctx.db was refused every table whose policy
        // asks for a live one (#1122).
        endUserId,
        endUserRole: userRole,
        endUserClaims: endUserClaims ?? null,
        serviceRole: isServiceRole,
        // Recorded as an HTTP call, which it is; the event keeps type 'manual'.
        trigger: 'http',
        headers: fwdHeaders,
      })

      // A run the plan refused is a 402, as on POST /functions and
      // /functions/invoke. It was a 500, which tells a client to retry and
      // monitoring that the app is down; PLAN_LIMIT_EXCEEDED tells it not to
      // retry in a loop (#604).
      if (!result.success && result.errorCode === 'PLAN_LIMIT_EXCEEDED') {
        res.status(402).json({
          error: result.error || 'Plan limit exceeded',
          code: 'PLAN_LIMIT_EXCEEDED',
          upgradeRequired: true,
          ...(result.requiredPlan ? { requiredPlan: result.requiredPlan } : {}),
        })
        return
      }

      // Turned away by the function runner: the function did not run, and
      // the answer is the server's 503, not the function's 500.
      const refusal = runnerRefusal(result)
      if (refusal) {
        if (refusal.retryAfter) res.setHeader('Retry-After', String(refusal.retryAfter))
        res.status(refusal.status).json({ error: refusal.error, code: refusal.code, ...(refusal.retryAfter ? { retryAfter: refusal.retryAfter } : {}) })
        return
      }

      if (!result.success) {
        res.status(500).json({
          error: result.error || 'Function execution failed',
          code: 'FUNCTION_EXECUTION_ERROR',
          ...logsFor(result.logs, !!isServiceRole),
          durationMs: result.durationMs,
        })
        return
      }

      // A route module answers for itself: its status, its body and its safe
      // headers, as it wrote them (lib/services/ai-functions/reply.ts).
      // A Response's text, such as new Response('pong'), goes out as that text;
      // bodiless statuses (204, 205, 304) and empty redirects send no body.
      if (result.answer) {
        const { status, body, headers, text } = result.answer
        const code = status >= 100 && status <= 599 ? status : 200
        const { vary, ...safeHeaders } = answerHeaders(headers)
        const out = markAsWritten(res).status(code).set(safeHeaders)
        // Beside the Origin that CORS varies on, not in its place.
        if (vary) out.append('Vary', vary)
        if (!statusHasBody(code) || (body === null && !text && ((code >= 300 && code < 400) || !safeHeaders['content-type']))) {
          out.end()
        } else if (text && typeof body === 'string') {
          out.send(body)
        } else {
          out.json(body ?? null)
        }
        return
      }

      // ── Answer with the status the function actually chose ──────────────────
      //
      // This used to be an unconditional 200, with the handler's real status
      // buried at `result.status` in the body. So a function answering 404, 401
      // or 422 came back over the wire as a success:
      //
      //   HTTP/1.1 200 OK
      //   {"success":true,"result":{"status":404,"body":{"error":"Not found"}}}
      //
      // Which breaks every standard consumer at once. `fetch(...).ok` is true.
      // `res.raise_for_status()` passes. Retry middleware never retries the 503.
      // Uptime monitors report the endpoint healthy while it 500s internally.
      // Error-rate dashboards read zero. Every client has to learn a
      // Backenly-specific convention to find out whether its own request
      // worked, and any client that does not know the convention silently
      // treats failures as successes.
      //
      // The envelope is kept alongside it for callers that already read
      // `result`/`logs`, so this narrows nothing — it only makes the status line
      // tell the truth.
      const httpStatus =
        typeof result.httpStatus === 'number' && result.httpStatus >= 100 && result.httpStatus <= 599
          ? result.httpStatus
          : 200

      // The status is the function's choice, not one of Backenly's errors.
      markAsWritten(res).status(httpStatus).json({
        success: httpStatus < 400,
        name: fnName,
        result: result.returnValue ?? null,
        ...logsFor(result.logs, !!isServiceRole),
        durationMs: result.durationMs,
      })
      return
    } catch (err: any) {
      console.error(`[fn/${fnName}] Invocation error:`, err)
      res.status(500).json({
        error: err.message || 'Failed to invoke function',
        code: 'INTERNAL_ERROR',
      })
      return
    }
  }

  // Enforce hard rate limit on API key routes (JWT-authed dynamic routes skip this)
  if (await refusedByKeyRateLimit(req, res, keyId, authResult.rateKey)) return

  // ── PostgREST data plane ────────────────────────────────────────────────
  //
  // The ONLY data plane. serverlessApiExecutor and runtimeApiExecutor were
  // deleted on 2026-07-21 once every project was migrated; this used to fall
  // back to them when PostgREST errored.
  //
  // That fallback is gone deliberately. While two engines existed it was the
  // right call — the old one was still correct for un-migrated projects, so
  // degrading to it beat erroring. With one engine it would do the opposite:
  // silently paper over a PostgREST failure by serving from a plane whose RLS
  // contract no longer matches the policies, which is precisely the
  // half-migrated state that returned empty tables for two months without
  // anyone noticing. A data plane that fails loudly is worth more than one that
  // quietly answers differently.
  // Past the database grace period the data API is read-only: writes that add
  // or change rows are refused, reads and deletes are not (lib/usage/restrictions.ts).
  if (isGrowingWrite(req.method)) {
    const restriction = await projectRestriction(projectId!, 'db_bytes')
    if (restriction.restricted) {
      res.status(403).json({
        error: {
          code: RESTRICTED_CODE,
          message: restrictionMessage('db_bytes', restriction),
          details: restrictionDetails('db_bytes', restriction),
        },
      })
      return
    }
  }

  res.setHeader(ENVIRONMENT_HEADER, environmentHeaderValue(branchSchema ? branchName : null))
  const handled = await handleViaPostgrest(req, res, path, {
    projectId: projectId!,
    endUserId,
    endUser,
    isServiceRole,
    branchSchema,
  })
  if (handled) return

  // handleViaPostgrest returns false for shapes it does not model: sub-resources
  // like /search and /bulk, and paths deeper than /table/:id. Under the old
  // engine those reached the legacy executor. They have no PostgREST equivalent
  // in this shape, so they are refused explicitly rather than 500ing somewhere
  // further down.
  // The route vocabulary comes from lib/api/v1/route-not-found, shared with the
  // Next catch-all, because this exact message is where drift does the most
  // damage: it is what a developer reads at the moment they are already lost.
  // It once said "CRUD is /{table} and /{table}/{id}" — dropping the `/db`
  // prefix — while the agent instructions said `/db/<table>` and generate_api
  // reported "live at /products". Three surfaces, three answers, and a caller
  // who followed this one got another 404 with no way to tell which document
  // was wrong. One source now, so there is nothing to keep in sync.
  const notFound = v1NotFoundBody(projectId!, path)
  // Same field names and shape the Next catch-all returns, and every other v1
  // error: `error` is the sentence, `code` beside it. This one nested both
  // inside `error`, so a client reading `error` as text got an object
  // (found by fuzzing the data API against its OpenAPI document).
  res.status(404).json({
    error:
      `No data-plane route for ${req.method} /${path.join('/')}. ` +
      (notFound.hint ? `${notFound.hint} ` : '') +
      `/db is deprecated, kept for existing apps: /api/v2/{projectId}/{table} is the REST API, in ` +
      `PostgREST's grammar, with joins, aggregates and embedded resources.`,
    code: 'ROUTE_NOT_SUPPORTED',
    availableRoutes: notFound.availableRoutes,
    docs: notFound.docs,
  })
}

// ── Public discovery doc ─────────────────────────────────────────────────────
//
// UNREACHABLE. Kept only because deleting it during unrelated work is how a
// reviewer loses the record of why it is unreachable.
//
// `nextProxy` is mounted on /api/v1 BEFORE this router and treats a bare
// /:projectId as Next-owned, so GET /api/v1/{projectId} never arrives here —
// it is answered by app/api/v1/[projectId]/route.ts. Verified against
// production: the live response lacks fields this function returns.
//
// Two divergent implementations of one endpoint existed for a while, and the
// dead one was the better of the two: it derived resources from the live
// ApiDefinition catalogue, while the served one hardcoded cart/checkout/stats
// for every project regardless of whether those tables existed. That has been
// corrected in the Next route. Change that file, not this one.
//
// Shape is intentionally inspired by Stripe/Twilio "API root" responses: the
// caller learns what they can do *with* this backend without leaking a single
// row of customer data.
async function serveProjectDiscovery(projectId: string, req: Request, res: Response) {
  try {
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: {
        id: true,
        name: true,
        isDeployed: true,
        publicEnabled: true,
        projectStatus: true,
        environment: true,
        publicUrl: true,
      },
    })

    if (!project) {
      res.status(404).json({ error: 'Project not found', code: 'PROJECT_NOT_FOUND' })
      return
    }

    const isLive =
      !!project.isDeployed &&
      !!project.publicEnabled &&
      project.projectStatus === 'LIVE'

    // Derive the canonical base URL from the request itself so the document
    // works whether the caller hits backenly.com, an alias, or a private host.
    const forwardedProto = (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim()
    const proto = forwardedProto || (req.secure ? 'https' : 'http')
    const host = (req.headers['x-forwarded-host'] as string | undefined)?.split(',')[0]?.trim()
              || req.headers.host
              || 'backenly.com'
    const baseUrl = project.publicUrl || `${proto}://${host}/api/v1/${projectId}`
    // The REST API: /api/v2 on this host. /db under the base is deprecated,
    // kept for existing apps (lib/api/v1/deprecation.ts).
    const restUrl = `${proto}://${host}/api/v2/${projectId}`

    // Read the CATALOG — the twin of the Next-side document in
    // app/api/v1/[projectId]/route.ts, and it had the same defect.
    //
    // This pulled from ApiDefinition, which has had no create path since the
    // PostgREST cutover, so on every project built after it the resource list
    // was EMPTY. The comment claimed the response "reflects what was actually
    // generated"; it reflected a projection nothing writes. This router itself
    // registers GET/POST/PUT/PATCH/DELETE on /* a few lines below, so the verb
    // set is a property of the runtime, not of a stored row.
    const { listExposedTables } = await import('@/lib/mcp/schema-introspection')
    const exposed = await listExposedTables(projectId).catch(() => [] as Array<{ name: string }>)

    const resources = exposed
      .map(t => t.name)
      .sort((a, b) => a.localeCompare(b))
      .map(name => ({
        resource: name,
        url: `${restUrl}/${name}`,
        methods: ['GET', 'POST', 'PATCH', 'DELETE'],
        authRequired: true,
      }))

    res.status(200).json({
      project: project.name,
      projectId: project.id,
      status: isLive ? 'live' : 'inactive',
      environment: project.environment ?? 'production',
      baseUrl,
      restUrl,
      authentication: {
        scheme: 'apiKey',
        header: 'x-api-key',
        alternativeScheme: 'bearer',
        alternativeHeader: 'Authorization: Bearer <token>',
        note: 'All data routes below require authentication. Get a key from the dashboard → Connect Frontend.',
      },
      sdk: {
        javascript: 'https://backenly.com/backenly-sdk.js',
        usage: `const backend = new BackenlyClient({ projectId: "${project.id}", apiKey: "<your-api-key>" })`,
      },
      endpoints: {
        auth: {
          signUp: `POST ${baseUrl}/auth/signup`,
          signIn: `POST ${baseUrl}/auth/signin`,
        },
        database: resources.length > 0 ? resources : `POST ${restUrl}/{table}`,
        storage: {
          upload: `POST ${baseUrl}/storage/upload`,
          list:   `GET  ${baseUrl}/storage/files`,
        },
        realtime: `GET ${baseUrl}/realtime`,
        health:   `GET ${baseUrl}/healthz`,
      },
      docs: 'https://backenly.com/docs',
    })
  } catch (err: any) {
    console.error('[/api/v1/:projectId discovery] error:', err?.message ?? err)
    res.status(500).json({ error: 'Internal server error', code: 'INTERNAL_ERROR' })
  }
}

router.get('/*', asyncRoute(handleDynamicRequest))
router.post('/*', asyncRoute(handleDynamicRequest))
router.put('/*', asyncRoute(handleDynamicRequest))
router.patch('/*', asyncRoute(handleDynamicRequest))
router.delete('/*', asyncRoute(handleDynamicRequest))

export default router
