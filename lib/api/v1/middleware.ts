import { NextRequest, NextResponse } from 'next/server'
import { clientIpFromHeaders } from '@/lib/security/client-ip'
import { authenticateApiKey } from '@/lib/middleware/apiKeyAuth'
import { prisma } from '@/lib/db'
import { workspaceRawClient } from '@/lib/data-plane/regional'
import { readEndUserBlocked } from '@/lib/services/end-user-blocked'
import { createErrorResponse, ErrorCodes } from './errors'
import { checkUsage, getUsageMessage } from '@/lib/scaling/usage-monitor'
import { applySoftRateLimit } from '@/lib/scaling/usage-monitor'
import { scanRequest } from '@/lib/services/waf'
import crypto from 'crypto'
import { markFrontendConnected, markExternalUsage } from '@/lib/projects/milestones'
import { recordUsageMetrics } from '@/lib/platform-signals'
import { noteEndUserActivity } from '@/lib/quota/kernel'
import { isPlatformProbe } from '@/lib/security/platform-probe'
import { getPlatformControls, recordSecurityEvent } from '@/lib/platform-controls'
import { pausedAnswer, pausedDetails, pausedMessage } from '@/lib/projects/serving-state'
import { touchProjectActivity } from '@/lib/projects/activity'
import jwt from 'jsonwebtoken'
import { resolveJwtSecret } from '@/lib/services/jwtSecretManager'
import {
  SERVICE_ROLE_IN_BROWSER,
  detectBrowserOrigin,
  recordServiceRoleBrowserBlock,
  serviceRoleRefusalMessage,
} from '@/lib/security/service-role-exposure'
import { MCP_KEY_HINT, MCP_KEY_IN_APP, isMcpCredential, mcpKeyRefusalMessage } from '@/lib/security/key-placement'
import { ADMIN_KEY_IN_BROWSER, adminKeyInBrowser, isRlsBoundAdminKey } from '@/lib/security/admin-key-placement'
import { clientWindowOf, describeClientWindow, isSharedKey } from '@/lib/security/shared-key-rate'
import { endUserBearerToken } from '@/lib/security/end-user-bearer'
import { invalidTokenChallenge, presentedUserToken, USER_TOKEN_EXPIRED, userTokenRejection } from '@/lib/security/user-token-rejection'
import { checkEndUserSession, sessionRefusalMessage, type SessionClaims } from '@/lib/auth/end-user-sessions'
import { endUserSqlClaims, type EndUserSqlClaims } from '@/lib/services/rls-session'
import { isCustomerManagedForRequest } from '@/lib/security/security-mode'

import { INTERNAL_DOMAINS, isInternalOrigin } from '@/lib/security/internal-origin'
import { answersFromCopy, authorizingProject } from '@/lib/auth-projection/read'
import {
  listMissingRefusal,
  listedRule,
  mayCreateByUploading,
  missingBucketRefusal,
  notListedRefusal,
  policyRefusal,
  serverOnlyRefusal,
  uploadDecision,
} from '@/lib/storage/upload-access'
import { policyAllows, storagePolicyProblem } from '@/lib/storage/sql-policies'
import { isListedUploader, type ListAnswer } from '@/lib/storage/upload-list'

// Re-exported for existing importers; canonical home is lib/security/internal-origin.ts
// (framework-free so the Express runtime can share it).
export { INTERNAL_DOMAINS, isInternalOrigin }

function isExternalOrigin(request: NextRequest): boolean {
  const origin = request.headers.get('origin') || request.headers.get('referer') || ''
  if (!origin) return false
  try {
    const host = new URL(origin).hostname
    return !INTERNAL_DOMAINS.some(d => host === d || host.endsWith(`.${d}`))
  } catch {
    return false
  }
}

export interface V1ApiContext {
  projectId: string
  correlationId: string
  /**
   * End-user ID extracted from the project-scoped JWT in `X-User-Token`, or in
   * `Authorization: Bearer` when that header is absent.
   * Used by database routes to set `app.current_user_id` before executing
   * workspace queries so PostgreSQL RLS policies are enforced.
   * null when the request is a service-role / server-to-server call.
   */
  endUserId: string | null
  /**
   * End-user role from the project-scoped JWT (e.g. 'admin', 'user').
   * null when no X-User-Token is present or the token has no role claim.
   */
  endUserRole: string | null
  /**
   * The rest of what the verified end-user token tells SQL: address, session
   * and token times (lib/services/rls-session.ts). Absent without an end user.
   */
  endUserClaims?: EndUserSqlClaims | null
  apiKey: {
    id: string
    userId: string
    permissions: string[]
    role: string
    keyType: string
    capabilities: string[]
    serviceRole: boolean
  }
}

/**
 * Middleware for v1 public API routes
 * Validates API key, project ID, and ensures project ownership
 */
export async function v1ApiMiddleware(
  request: NextRequest,
  params: { projectId: string },
  /**
   * `countRequest: false` for a presence write, which the presence route counts per user (lib/security/shared-key-rate.ts).
   * `functionCall: true` for a route that calls a function: a function may check a token of its own
   * making, so there only this project's own expired token is refused (lib/security/user-token-rejection.ts).
   */
  { countRequest = true, functionCall = false }: { countRequest?: boolean; functionCall?: boolean } = {},
): Promise<{ context: V1ApiContext; response?: NextResponse }> {
  // 0. Generate correlation ID for request tracing
  const correlationId = request.headers.get('x-correlation-id') || crypto.randomUUID()

  // 0b. WAF scan (query params, headers, path — not body, consumed by route)
  const wafResult = scanRequest({
    query: Object.fromEntries(request.nextUrl.searchParams),
    headers: {
      'user-agent': request.headers.get('user-agent') || '',
      'referer': request.headers.get('referer') || '',
    },
    path: request.nextUrl.pathname,
  })
  if (wafResult.detected) {
    console.warn(`[WAF] Blocked ${wafResult.attackType} attack on ${request.nextUrl.pathname} (correlationId: ${correlationId})`)
    return {
      context: {} as V1ApiContext,
      response: createErrorResponse(
        ErrorCodes.BAD_REQUEST,
        'Request blocked by security policy',
        400,
        { code: 'WAF_BLOCKED', attackType: wafResult.attackType }
      ),
    }
  }

  // 1. Authenticate API key
  const auth = await authenticateApiKey(request, { count: countRequest })

  if (!auth.authenticated || !auth.apiKey) {
    // Self-diagnosing 401: return the SHAPE of what we received plus a
    // hint and a deep-link to the dashboard's Connect Frontend page.
    // Goal: turn "Invalid API key" + 2 hours of mystery into "you sent
    // 'undefined' — set the env var or paste the literal" + 10 seconds.
    const fr = auth.failureReason
    const origin = request.headers.get('origin') || request.headers.get('referer') || null

    // Fire a non-blocking telemetry event so the dashboard can surface
    // "X requests from origin Y failed in the last 5 minutes" without
    // any extra logging plumbing on this hot path.
    //
    // SKIP internal origins (Backenly's own domains and the console's origin,
    // lib/security/internal-origin.ts): those are dashboard pages dogfooding
    // the v1 runtime — surfacing them on Connection Health
    // would falsely tell the project owner "your frontend backenly.com is
    // failing" when in reality it's our own UI hitting the runtime without
    // an anon key. Real customer frontends (lovable.app, vercel.app, the
    // user's own domain) are never filtered.
    if (!isInternalOrigin(origin)) {
      recordSecurityEvent({
        kind: 'auth_failure',
        severity: 'info',
        projectId: params.projectId,
        ip: clientIpFromHeaders(request),
        summary: `Auth failed (${fr?.kind ?? 'unknown'}) from ${origin ?? 'unknown origin'}`,
        detail: {
          kind: fr?.kind ?? 'unknown',
          sentKeyShape: fr?.sentKeyShape ?? null,
          origin,
          path: request.nextUrl.pathname,
          method: request.method,
          userAgent: request.headers.get('user-agent') ?? null,
        },
      }).catch(() => {})
    }

    return {
      context: {} as V1ApiContext,
      response: createErrorResponse(
        ErrorCodes.UNAUTHORIZED,
        auth.error || 'API key authentication required',
        401,
        fr
          ? {
              kind: fr.kind,
              sentKeyShape: fr.sentKeyShape,
              hint: fr.hint,
              fixUrl: `https://backenly.com/app/projects/${params.projectId}/connect`,
            }
          : undefined,
        correlationId,
      ),
    }
  }

  // 2. Get full API key record to check keyType and capabilities. Already read
  // when it came through lib/auth-projection/read.ts, from the region's copy
  // while it is fresh; read again at home otherwise, as before.
  const apiKeyRecord = auth.record ?? (await prisma.apiKey.findUnique({
    where: { id: auth.apiKey.id },
  }))

  if (!apiKeyRecord) {
    return {
      context: {} as V1ApiContext,
      response: createErrorResponse(
        ErrorCodes.UNAUTHORIZED,
        'API key not found',
        401
      ),
    }
  }

  if (auth.rateLimited) {
    // Hard 429 — rate limit is enforced at the HTTP layer, not just logged.
    // Also surface a low-severity api_abuse signal so the founder sees keys
    // that are being hammered (noisy-neighbor / scraping / runaway loop).
    recordSecurityEvent({
      kind: 'api_abuse',
      severity: 'warn',
      userId: apiKeyRecord.userId,
      projectId: params.projectId,
      ip: clientIpFromHeaders(request),
      summary: `Rate limit hit on project ${params.projectId} (key ${apiKeyRecord.keyPrefix})`,
      detail: { apiKeyId: apiKeyRecord.id, path: request.nextUrl.pathname, limit: apiKeyRecord.rateLimit },
    }).catch(() => {})
    // The window that decided: each address's for a shared key, any other
    // key's own limit (lib/security/shared-key-rate.ts).
    const window = clientWindowOf({ ...apiKeyRecord, shared: isSharedKey(apiKeyRecord) })
    const retryAfter = Math.min(window.windowSeconds, 60)
    return {
      context: {} as V1ApiContext,
      response: NextResponse.json(
        { error: `Rate limit exceeded. You may make ${describeClientWindow(window)}. Try again in ${retryAfter} second(s).` },
        {
          status: 429,
          headers: {
            'Retry-After': String(retryAfter),
            'X-RateLimit-Limit': String(window.limit),
            'X-RateLimit-Remaining': '0',
            'X-RateLimit-Reset': String(Math.floor(Date.now() / 1000) + retryAfter),
          },
        }
      ),
    }
  }

  // 3. Validate project ID format
  const projectId = params.projectId
  if (!projectId || typeof projectId !== 'string') {
    return {
      context: {} as V1ApiContext,
      response: createErrorResponse(
        ErrorCodes.BAD_REQUEST,
        'Invalid project ID',
        400
      ),
    }
  }

  // 3. Verify project exists. In a region whose copy is enforced, its lock,
  // pause, owner and signing secret come from the copy while it is fresh
  // (lib/auth-projection/read.ts); everywhere else the row is read at home.
  const fromCopy = answersFromCopy()
  const homeRow = fromCopy ? null : await prisma.project.findUnique({ where: { id: projectId } })
  const project = fromCopy ? await authorizingProject(projectId) : homeRow

  if (!project) {
    return {
      context: {} as V1ApiContext,
      response: createErrorResponse(
        ErrorCodes.NOT_FOUND,
        'Project not found',
        404
      ),
    }
  }

  // ── Platform kill switches (founder /admin Control tab) ──────────────────
  // - Per-project lockdown:           any method → 503
  // - Platform maintenanceMode:       any method → 503
  // - Platform readOnly:              write methods (POST/PUT/PATCH/DELETE) → 503
  //
  // GETs are still allowed under readOnly so apps can keep serving traffic
  // while we hold the line on writes. Lockdown is total — reads + writes —
  // because a compromised project should be sealed completely.
  if (project.lockedDownAt) {
    await recordSecurityEvent({
      kind: 'lockdown',
      severity: 'high',
      projectId,
      ip: clientIpFromHeaders(request),
      summary: `Public request blocked — project "${homeRow?.name ?? projectId}" is locked down`,
      detail: { path: request.nextUrl.pathname, method: request.method },
    }).catch(() => {})
    return {
      context: {} as V1ApiContext,
      response: createErrorResponse(
        ErrorCodes.FORBIDDEN,
        'This project is currently locked by the platform operator. Contact support.',
        503,
      ),
    }
  }

  // Paused for inactivity: the same answer the runtime's serving gate gives,
  // from the row this middleware already loaded. Reached directly only when a
  // request bypasses the runtime; in production the gate refuses it first.
  if (project.pausedAt) {
    const paused = pausedAnswer(project.pauseReason)
    return {
      context: {} as V1ApiContext,
      response: createErrorResponse(
        paused.code,
        pausedMessage(project.pauseReason),
        paused.status,
        pausedDetails(projectId, { pausedAt: project.pausedAt, reason: project.pauseReason }),
      ),
    }
  }

  const path = request.nextUrl.pathname
  const isStatusEndpoint =
    path === `/api/v1/${projectId}` ||
    path === `/api/v1/${projectId}/healthz`

  // ── The publish gate is NOT enforced here, deliberately ────────────────────
  //
  // This used to refuse every request unless
  // `publicEnabled && isDeployed && projectStatus === 'LIVE'`.
  //
  // The problem is not the rule. It is that this middleware guards only the
  // Next-owned v1 surfaces — storage, orgs, stats, cart, checkout, webhooks
  // (see server/routes/next-proxy.ts). `/db/*`, `/auth/*`, `/fn/*` and
  // `/realtime/*` are served by the Express runtime, which has no equivalent
  // check. So on an unpublished project:
  //
  //   /db/*       works      — full CRUD over every table
  //   /auth/*     works      — end-users can sign up and sign in
  //   /fn/*       works      — every deployed function is callable
  //   /storage/*  403        — "This project is not published"
  //
  // Verified against a live PRIVATE project on 2026-07-22, and reported by the
  // developer who hit it: their entire backend worked and buckets alone were
  // unusable, with an error implying they had skipped a step that nothing else
  // required.
  //
  // A gate covering one of four public surfaces is not a security boundary —
  // anything it would protect is reachable through the other three. It only
  // produces the inconsistency above. So it is removed here rather than
  // extended: removing it grants no access that `/db/*` was not already
  // granting to the same key.
  //
  // ── If a real publish gate is wanted ───────────────────────────────────────
  //
  // It has to live where BOTH runtimes pass through — the API-key authentication
  // step in server/lib/auth.ts, which Express and Next both reach — and it is a
  // product decision (does a developer's own backend work before they press
  // Publish?) rather than a bug fix. Reinstating it here alone would restore the
  // inconsistency, not the protection.
  //
  // What still blocks a request on every surface: `lockedDownAt`, which the
  // runtime's serving gate (server/lib/serving-gate.ts) enforces in front of
  // all of /api/v1 and /api/v2 as well as here, API-key scope, quota, and RLS.
  //
  // Platform maintenance / read-only (below) are NOT yet every-surface gates:
  // they are checked here and in the bootstrap routes only, not on the Express
  // /db, /v2, auth or realtime paths.
  void isStatusEndpoint

  const platformControls = await getPlatformControls()
  const isWriteMethod = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method.toUpperCase())
  if (platformControls.maintenanceMode || (platformControls.readOnly && isWriteMethod)) {
    return {
      context: {} as V1ApiContext,
      response: createErrorResponse(
        ErrorCodes.FORBIDDEN,
        platformControls.maintenanceMode
          ? 'Platform is in maintenance mode. Try again shortly.'
          : 'Platform is in read-only mode right now.',
        503,
      ),
    }
  }

  // Check if user has access to this project
  // API key user must own the project or the API key must be scoped to this project
  if (project.userId !== auth.apiKey.userId) {
    // We'll verify project access via API key's projectId in step 6
  }

  // 4. Only public keys can access /v1 routes. An MCP key is named first: the
  // generic wording below ("Dashboard keys") describes a different credential
  // and sent agents looking for one. lib/security/key-placement.ts.
  if (isMcpCredential(apiKeyRecord)) {
    return {
      context: {} as V1ApiContext,
      response: createErrorResponse(
        MCP_KEY_IN_APP,
        mcpKeyRefusalMessage(apiKeyRecord.name ?? null),
        403,
        { hint: MCP_KEY_HINT },
      ),
    }
  }
  if (apiKeyRecord.keyType !== 'public') {
    return {
      context: {} as V1ApiContext,
      response: createErrorResponse(
        ErrorCodes.FORBIDDEN,
        'Dashboard keys cannot access public API endpoints. Use a public API key instead.',
        403
      ),
    }
  }

  // 5. Public keys MUST have a projectId
  if (!apiKeyRecord.projectId) {
    return {
      context: {} as V1ApiContext,
      response: createErrorResponse(
        ErrorCodes.FORBIDDEN,
        'Public API key must be scoped to a project',
        403
      ),
    }
  }

  // 6. Verify API key belongs to this project
  if (apiKeyRecord.projectId !== projectId) {
    // A valid API key being pointed at a DIFFERENT project's runtime is a
    // textbook cross-tenant probe — high severity, surfaced on Security tab.
    recordSecurityEvent({
      kind: 'cross_tenant',
      severity: 'high',
      userId: apiKeyRecord.userId,
      projectId,
      ip: clientIpFromHeaders(request),
      summary: `API key scoped to ${apiKeyRecord.projectId} used against project ${projectId}`,
      detail: { apiKeyId: apiKeyRecord.id, keyProjectId: apiKeyRecord.projectId, requestedProjectId: projectId, path: request.nextUrl.pathname },
    }).catch(() => {})
    return {
      context: {} as V1ApiContext,
      response: createErrorResponse(
        ErrorCodes.FORBIDDEN,
        'API key does not have access to this project',
        403
      ),
    }
  }

  // 7. A service-role key never answers a browser.
  //
  // The Express runtime has refused this since the guard was written; the Next
  // surfaces (storage, functions, stats, the rest) never did, so a service-role
  // key in a frontend was refused on /db and served on /storage. recordedV1
  // refuses it at the door, before authenticateApiKey above spends the key's
  // rate limit; this is the same rule for a request the door let through because
  // its lookup failed.
  if (apiKeyRecord.serviceRole) {
    const verdict = detectBrowserOrigin(Object.fromEntries(request.headers))
    if (verdict.isBrowser) {
      recordServiceRoleBrowserBlock({
        projectId,
        apiKeyId: apiKeyRecord.id,
        keyName: apiKeyRecord.name ?? null,
        keyPrefix: apiKeyRecord.keyPrefix ?? null,
        verdict,
        method: request.method,
        path: request.nextUrl.pathname,
      }).catch(() => {})
      return {
        context: {} as V1ApiContext,
        response: createErrorResponse(SERVICE_ROLE_IN_BROWSER, serviceRoleRefusalMessage(apiKeyRecord.name ?? null), 403),
      }
    }
  }

  // 7b. An admin-role key bound by row-level security: server-only, refused
  // from the cutoff date on and recorded until then (lib/security/admin-key-placement.ts).
  if (isRlsBoundAdminKey(apiKeyRecord)) {
    const refused = adminKeyInBrowser(
      { id: apiKeyRecord.id, name: apiKeyRecord.name ?? null, keyPrefix: apiKeyRecord.keyPrefix ?? null, projectId },
      detectBrowserOrigin(Object.fromEntries(request.headers)),
      { method: request.method, path: request.nextUrl.pathname },
    )
    if (refused) {
      return { context: {} as V1ApiContext, response: createErrorResponse(ADMIN_KEY_IN_BROWSER, refused.message, 403) }
    }
  }

  // No plan quota on API requests: they are unlimited on every plan. The
  // owner's monthly count for the Usage page is kept by the request recorder
  // every v1 route is wrapped in (lib/traffic/request-recorder.ts).

  // ── End-user identity for RLS context ─────────────────────────────────────
  // End-users receive a project-scoped JWT from /v1/{projectId}/auth/signin.
  // They must pass it as `X-User-Token: <jwt>` on every database request so
  // the server can set app.current_user_id before executing workspace queries.
  // Without X-User-Token, a token in `Authorization: Bearer` is the user when it
  // names a project, as on the runtime (lib/security/end-user-bearer.ts), and
  // passes the same checks below; the key then came in x-api-key or the query.
  // Service-role keys (serviceRole = true) bypass this — they see all rows.
  let endUserId: string | null = null
  let endUserRole: string | null = null
  let endUserClaims: EndUserSqlClaims | null = null
  let checkedSession: SessionClaims | null = null
  if (!apiKeyRecord.serviceRole) {
    // An empty X-User-Token, or "null" or "undefined", is no token at all.
    const userTokenHeader =
      presentedUserToken(request.headers.get('x-user-token')) ?? endUserBearerToken(request.headers.get('authorization'))
    if (userTokenHeader) {
      const rawToken = userTokenHeader.startsWith('Bearer ')
        ? userTokenHeader.substring(7)
        : userTokenHeader
      // Verify with the project's own jwtSecret — end-user tokens are signed
      // with project.jwtSecret (not the platform JWT_SECRET) to prevent cross-project replay.
      let payload: any = null
      let verifyError: unknown = null
      if (project.jwtSecret) {
        try {
          payload = jwt.verify(rawToken, resolveJwtSecret(project.jwtSecret), { algorithms: ['HS256'] }) as any
        } catch (err) {
          verifyError = err
        }
      }
      // A token that is not a session of this project (expired, badly signed,
      // another project's, a realtime ticket) is refused with 401, as the
      // runtime refuses it (lib/security/user-token-rejection.ts). It used to be
      // read as a signed-out visitor, so an app with an expired token showed
      // empty data and got no signal to refresh (production audit 2026-12-05, D8).
      if (!(payload?.projectId === projectId && payload.userId && payload.typ === undefined)) {
        const rejection = userTokenRejection(verifyError)
        if (!functionCall || rejection.code === USER_TOKEN_EXPIRED) {
          const response = createErrorResponse(rejection.code, rejection.error, 401, { hint: rejection.hint })
          response.headers.set('WWW-Authenticate', invalidTokenChallenge(rejection.error))
          return { context: {} as V1ApiContext, response }
        }
      }
      // Accept only project-scoped sessions issued for THIS project: never a
      // realtime ticket or other typed token, which only the door it was
      // minted for redeems (lib/realtime/sse-ticket.ts).
      if (payload?.projectId === projectId && payload.userId && payload.typ === undefined) {
        // The blacklist and the users table are in the project's database, in
        // its region. Resolved before the fail-open checks below, which accept
        // a token whose status cannot be read: for a region this process cannot
        // reach that would honour every revoked and blocked token, so the
        // error fails the request instead.
        const db = await workspaceRawClient(projectId)
        // Reject tokens that have been explicitly revoked via /auth/logout.
        // The blacklist table is created lazily — skip the check gracefully if
        // it does not yet exist (i.e. no user has ever logged out from this project).
        let blacklisted = false
        if (payload.jti) {
          try {
            const schemaName = `workspace_${projectId}`
            const rows = await db.$queryRawUnsafe<{ jti: string }[]>(
              `SELECT jti FROM "${schemaName}"."_token_blacklist" WHERE jti = $1 LIMIT 1`,
              payload.jti
            )
            blacklisted = rows.length > 0
          } catch {
            // Table doesn't exist yet — treat as not blacklisted
          }
        }

        // The session the token names, by the one check every door makes
        // (lib/auth/end-user-sessions.ts): signed out, ended, or moved on to a
        // newer token answers 401. A failed read throws and fails the request.
        // A token from before sessions passes, except on a project whose own
        // rules may read the session it does not have.
        if (!blacklisted) {
          const verdict = await checkEndUserSession(db, `workspace_${projectId}`, payload, {
            requireSession: payload.session_id === undefined ? await isCustomerManagedForRequest(projectId) : false,
          })
          if ('reason' in verdict) {
            return {
              context: {} as V1ApiContext,
              response: createErrorResponse(ErrorCodes.UNAUTHORIZED, sessionRefusalMessage(verdict.reason), 401),
            }
          }
          checkedSession = verdict.claims
        }

        // Blocking promises "existing JWT tokens stop working immediately" —
        // true only if request time checks it. Before this, is_blocked was
        // read at sign-in and refresh alone, so a blocked user's live token
        // kept serving data for up to seven days. Read as the service role:
        // the users table is row-level secured against the app role
        // (lib/services/end-user-blocked.ts). A missing table or column means
        // nobody was ever blocked; other failures fail open, loudly, like the
        // revocation check above.
        let blocked = false
        if (!blacklisted) {
          try {
            blocked = await readEndUserBlocked(db, `workspace_${projectId}`, String(payload.userId))
          } catch (err: any) {
            const text = String(err?.message ?? err)
            const absent =
              err?.code === '42P01' || err?.code === '42703' || text.includes('42P01') || text.includes('42703')
            if (!absent) {
              console.error(
                `[V1Middleware] is_blocked check FAILED OPEN for project ${projectId}: ${text}. ` +
                `A blocked user's token would have been accepted.`
              )
            }
          }
        }

        if (blocked) {
          return {
            context: {} as V1ApiContext,
            response: createErrorResponse(
              ErrorCodes.FORBIDDEN,
              'This account has been blocked by the project owner.',
              403
            ),
          }
        }

        if (!blacklisted) {
          endUserId = String(payload.userId)
          endUserRole = (payload as any).role ?? 'user'
          endUserClaims = endUserSqlClaims(payload, checkedSession)
          // An authenticated data request is use: count the end user active
          // this month (throttled to one write a day, never blocks).
          const email = typeof payload.email === 'string' ? payload.email : null
          noteEndUserActivity(projectId, endUserId, email, { platformProbe: isPlatformProbe(request, email) })
        } else {
          return {
            context: {} as V1ApiContext,
            response: createErrorResponse(
              ErrorCodes.UNAUTHORIZED,
              'Token has been revoked. Please sign in again.',
              401
            ),
          }
        }
      }
    }
  }

  // ── Founder Analytics: detect external usage (non-blocking) ───────────────
  const userId = apiKeyRecord.userId
  if (userId) {
    if (homeRow) {
      // Any API key usage = frontend connected
      if (!homeRow.isFrontendConnected) {
        markFrontendConnected(projectId, userId)
      }
      // Requests from an external domain = real external users
      if (!homeRow.hasExternalUsers && isExternalOrigin(request)) {
        markExternalUsage(projectId, userId)
      }
    } else {
      // The region's copy holds no milestones: they are settled at home, off
      // the request path, once per process for each project.
      void noteMilestonesAtHome(projectId, userId, isExternalOrigin(request))
    }
    // Track API call
    recordUsageMetrics(userId, projectId, { apiCalls: 1 })
  }

  // Every check above passed: this is the backend being used.
  void touchProjectActivity(projectId)

  return {
    context: {
      projectId,
      correlationId,
      endUserId,
      endUserRole,
      endUserClaims,
      apiKey: {
        id: apiKeyRecord.id,
        userId: apiKeyRecord.userId,
        permissions: apiKeyRecord.permissions,
        role: apiKeyRecord.role,
        keyType: apiKeyRecord.keyType,
        capabilities: apiKeyRecord.capabilities,
        serviceRole: apiKeyRecord.serviceRole,
      },
    },
  }
}

// Projects this process has seen past each milestone, so a request from the
// region's copy asks home about them once, not on every request. Bounded: a
// cleared set only means one more lookup.
const MILESTONE_MEMORY = 10_000
const frontendConnected = new Set<string>()
const externalUsers = new Set<string>()

async function noteMilestonesAtHome(projectId: string, userId: string, external: boolean): Promise<void> {
  if (frontendConnected.has(projectId) && (!external || externalUsers.has(projectId))) return
  try {
    const row = await prisma.project.findUnique({
      where: { id: projectId },
      select: { isFrontendConnected: true, hasExternalUsers: true },
    })
    if (!row) return
    if (frontendConnected.size >= MILESTONE_MEMORY) frontendConnected.clear()
    if (externalUsers.size >= MILESTONE_MEMORY) externalUsers.clear()
    if (!row.isFrontendConnected) markFrontendConnected(projectId, userId)
    frontendConnected.add(projectId)
    if (external) {
      if (!row.hasExternalUsers) markExternalUsage(projectId, userId)
      externalUsers.add(projectId)
    }
  } catch {
    // Bookkeeping only; the next request tries again.
  }
}

/**
 * Check whether an API key holds a required permission.
 *
 * `required` is a set of ALTERNATIVES — holding ANY one of them grants
 * access. Routes pass lists like ['read','admin'] meaning "a read key OR an
 * admin key may call this endpoint". (A single-string `required` behaves
 * identically under either reading.)
 *
 * This MUST be OR (`some`), not AND (`every`): every route's list ends in
 * 'admin', so AND-semantics silently collapsed every endpoint to admin-only
 * and returned a blanket 403 to perfectly valid read/write keys.
 */
export function hasPermission(
  permissions: string[],
  required: string | string[]
): boolean {
  const requiredPerms = Array.isArray(required) ? required : [required]

  // Admin has all permissions
  if (permissions.includes('admin')) {
    return true
  }

  return requiredPerms.some(perm => permissions.includes(perm))
}

/**
 * Require specific permission for endpoint
 */
export function requirePermission(
  context: V1ApiContext,
  permission: string | string[]
): NextResponse | null {
  // Service-role keys (backend-only) and admin-role keys are full-access by
  // definition — they bypass granular permission gates.
  if (context.apiKey.serviceRole || context.apiKey.role === 'admin') {
    return null
  }
  if (!hasPermission(context.apiKey.permissions, permission)) {
    return createErrorResponse(
      ErrorCodes.FORBIDDEN,
      'Insufficient permissions',
      403,
      { required: Array.isArray(permission) ? permission : [permission] }
    )
  }
  return null
}

/**
 * Who may write to a project's storage through the public API: a signed-in
 * end user (X-User-Token or a Bearer end-user session), or a server holding a
 * service-role key.
 *
 * A key alone is not enough. Every key but a service-role key may sit in a
 * browser bundle (service-role keys are refused from browsers), and the
 * publishable key sits in every one, so a write the key alone authorises is a
 * write by anyone who opens the app.
 */
export function requireStorageWriter(context: V1ApiContext): NextResponse | null {
  if (context.apiKey.serviceRole || context.endUserId) return null
  return createErrorResponse(
    'SIGN_IN_REQUIRED',
    "Changing files needs a signed-in user. Send the user's session token (X-User-Token), " +
      'or make the call from your server with a service-role key.',
    401,
  )
}

/** A file as it is about to be stored. `replaces`: the id of the stored file it takes the place of, where it would. */
export interface UploadingFile {
  name: string
  size: number | bigint
  mimeType?: string | null
  checksumSha256?: string | null
  replaces?: string | null
}

/**
 * Whether the bucket takes this upload (lib/storage/upload-access.ts): a
 * service-role key may upload into any bucket; a signed-in end user into one
 * whose uploads are signed_in, and into one whose uploads name a list when the
 * list has a row for them (lib/storage/upload-list.ts), and into one the
 * project's own policies decide when they let this file in
 * (lib/storage/sql-policies.ts). Asked after requireStorageWriter, once the
 * bucket is known, and again at every later step of an upload, so the bucket's
 * rule, its list and the policies as they are now decide.
 *
 * `file` is what is being uploaded, which only policies look at: the row it would
 * have, as it is about to be stored, and the stored file it would replace. Every
 * caller says it; a bucket they decide takes nothing from one that does not.
 */
export async function requireUploadRule(
  context: {
    projectId: string
    endUserId?: string | null
    endUserRole?: string | null
    endUserClaims?: EndUserSqlClaims | null
    apiKey: { serviceRole?: boolean | null }
  },
  bucket: { id: string; name: string; uploadPolicy?: string | null },
  file: UploadingFile | null,
): Promise<NextResponse | null> {
  const decision = uploadDecision(bucket.uploadPolicy, context.apiKey)
  if (decision.may === true) return null
  if (decision.may === false) {
    return createErrorResponse('UPLOADS_SERVER_ONLY', serverOnlyRefusal(bucket.name), 403, {
      bucket: bucket.name,
      uploads: 'server_only',
    })
  }

  if (decision.may === 'if_policies') {
    const details = { bucket: bucket.name, uploads: 'policies' }
    if (!file) return createErrorResponse('UPLOADS_NOT_ALLOWED', policyRefusal(bucket.name), 403, details)
    try {
      const row = {
        bucketId: bucket.id,
        bucketName: bucket.name,
        path: file.name,
        size: file.size,
        mimeType: file.mimeType ?? null,
        checksumSha256: file.checksumSha256 ?? null,
        replaces: file.replaces ?? null,
      }
      const answer = await policyAllows(context.projectId, context, 'create', row)
      // Taking the place of a stored file changes it too, as an upsert does.
      const refused = !answer.allowed ? answer : file.replaces ? await policyAllows(context.projectId, context, 'replace', row) : null
      return refused && !refused.allowed
        ? createErrorResponse('UPLOADS_NOT_ALLOWED', policyRefusal(bucket.name, refused.said), 403, details)
        : null
    } catch (err) {
      const problem = storagePolicyProblem(err)
      if (!problem) throw err
      return createErrorResponse(problem.code, problem.message, problem.status, details)
    }
  }

  const { list } = decision
  const details = { bucket: bucket.name, uploads: listedRule(list) }
  // requireStorageWriter lets in a service-role key or a signed-in user, and
  // the key was answered above. With no user to look up, nobody is listed.
  if (!context.endUserId) {
    return createErrorResponse('UPLOADS_LISTED_ONLY', notListedRefusal(bucket.name, list), 403, details)
  }
  let answer: ListAnswer
  try {
    answer = await isListedUploader(context.projectId, list, context.endUserId)
  } catch (err: any) {
    // Not decided either way: the list could not be read just now. Refused as
    // something to try again, never let through.
    console.warn(`[storage] Could not read the upload list of bucket ${bucket.name}:`, err?.message)
    return createErrorResponse(
      ErrorCodes.SERVICE_UNAVAILABLE,
      `Could not check who may upload into "${bucket.name}" just now, so nothing was uploaded. Try again.`,
      503,
      details,
    )
  }
  if (answer === 'listed') return null
  return answer === 'list_missing'
    ? createErrorResponse('UPLOADS_LIST_MISSING', listMissingRefusal(bucket.name, list), 403, details)
    : createErrorResponse('UPLOADS_LISTED_ONLY', notListedRefusal(bucket.name, list), 403, details)
}

/**
 * Whether this caller may create the bucket a signed or multipart upload names
 * when it does not exist (lib/storage/upload-access.ts): only a service-role
 * key may. Anyone else is answered 404, told to create the bucket first, and
 * nothing is made. The form upload's `default` bucket is not asked about here.
 */
export function requireBucketCreator(
  context: { apiKey: { serviceRole?: boolean | null } },
  bucketName: string,
): NextResponse | null {
  if (mayCreateByUploading(context.apiKey)) return null
  return createErrorResponse(ErrorCodes.NOT_FOUND, missingBucketRefusal(bucketName), 404, { bucket: bucketName })
}

/**
 * Map endpoint paths to capabilities
 */
const endpointCapabilityMap: Record<string, string> = {
  '/database': 'database',
  '/auth': 'auth',
  '/storage': 'storage',
  '/functions': 'functions',
  '/ai': 'ai',
  '/logs': 'database', // Logs are part of database capability
}

/**
 * Get required capability for an endpoint
 */
function getRequiredCapability(pathname: string): string | null {
  for (const [path, capability] of Object.entries(endpointCapabilityMap)) {
    if (pathname.includes(path)) {
      return capability
    }
  }
  return null
}

/**
 * Check if API key has required capability
 */
export function hasCapability(
  capabilities: string[],
  required: string
): boolean {
  // Empty capabilities array means all capabilities are allowed
  if (capabilities.length === 0) {
    return true
  }
  return capabilities.includes(required)
}

/**
 * Require specific capability for endpoint
 */
export function requireCapability(
  context: V1ApiContext,
  endpoint: string
): NextResponse | null {
  const requiredCapability = getRequiredCapability(endpoint)

  if (requiredCapability && !hasCapability(context.apiKey.capabilities, requiredCapability)) {
    return createErrorResponse(
      ErrorCodes.FORBIDDEN,
      `API key does not have '${requiredCapability}' capability`,
      403,
      {
        required: requiredCapability,
        available: context.apiKey.capabilities.length === 0 ? 'all' : context.apiKey.capabilities,
      }
    )
  }

  return null
}

/**
 * Require the end-user to have the 'admin' role in their project-scoped JWT.
 *
 * Use this in GENERATE_FUNCTION handlers for admin-only business endpoints
 * (e.g. GET /admin/users, GET /admin/stats, DELETE /admin/users/:id).
 *
 * Service-role API keys bypass this check because they are already restricted
 * to server-to-server calls and never exposed to untrusted clients.
 *
 * Returns a 403 NextResponse when the caller is not an admin, null otherwise.
 */
export function requireEndUserAdmin(context: V1ApiContext): NextResponse | null {
  // Service-role keys have full access — they're backend-only
  if (context.apiKey.serviceRole) return null

  if (context.endUserRole !== 'admin') {
    return createErrorResponse(
      ErrorCodes.FORBIDDEN,
      'Admin role required. This endpoint is restricted to users with role=admin.',
      403
    )
  }
  return null
}
