/**
 * Express-native v1 API authentication + rate-limiting middleware.
 * Mirrors the logic of lib/api/v1/middleware.ts without any next/server dependency.
 *
 * Rate limiting strategy:
 *   Hard limit  — returns HTTP 429 when requestCount >= rateLimit.
 *                 Uses an atomic conditional UPDATE so concurrent requests
 *                 cannot race past the limit.
 *   Soft signal — adds X-RateLimit-* headers on every successful response so
 *                 clients can back off gracefully before hitting the hard wall.
 *   In a region  — where the authorization copy is enforced, the key and its
 *                 project come from the region's copy and the request is
 *                 counted in the region's window (lib/auth-projection/rate.ts),
 *                 the one counter the key has there.
 */

import { Request, Response, NextFunction } from 'express'
import { countInRegion, regionalRateCounting, type RateKey } from '@/lib/auth-projection/rate'
import { authorizingKeyByHash, authorizingProject } from '@/lib/auth-projection/read'
import type { CloudRegionId } from '@/lib/regions'
import { clientIpFromNodeRequest } from '@/lib/security/client-ip'
import { clientWindowOf, countKeyedRequest, describeClientWindow, isSharedKey } from '@/lib/security/shared-key-rate'
import crypto from 'crypto'
import { prisma } from '@/lib/db'
import { verifyPassword } from '@/lib/auth/password'
import { sendError, ErrorCodes } from './response'
import { classifyKeyFailure, type ApiKeyFailureDiagnostic } from '@/lib/middleware/apiKeyFailureDiagnostic'
import { recordSecurityEvent } from '@/lib/platform-controls'
import { isInternalOrigin } from '@/lib/security/internal-origin'
import {
  detectBrowserOrigin,
  recordServiceRoleBrowserBlock,
  serviceRoleRefusalMessage,
} from '@/lib/security/service-role-exposure'
import { MCP_KEY_HINT, MCP_KEY_IN_APP, isMcpCredential, mcpKeyRefusalMessage } from '@/lib/security/key-placement'
import { ADMIN_KEY_IN_BROWSER, adminKeyInBrowser, isRlsBoundAdminKey } from '@/lib/security/admin-key-placement'
import { touchProjectActivity } from '@/lib/projects/activity'
import { endUserBearerToken } from '@/lib/security/end-user-bearer'
import { carriesInternalToken } from '@/lib/security/platform-probe'
import {
  invalidTokenChallenge,
  presentedUserToken,
  type UserTokenRejection,
} from '@/lib/security/user-token-rejection'
import { endUserSqlClaims, type EndUserSqlClaims } from '@/lib/services/rls-session'
import { resolveEndUserFromToken } from './end-user-identity'
import { headerValue } from './header-value'

export interface V1ApiContext {
  projectId: string
  endUserId?: string | null
  endUserRole?: string | null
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

declare global {
  namespace Express {
    interface Request {
      v1Context?: V1ApiContext
    }
  }
}

// ── API Key Resolution ────────────────────────────────────────────────────────

/**
 * Authenticate an x-api-key or Authorization: Bearer API key against the DB.
 * Returns the full apiKey record (used for rate limiting) on success.
 */
async function resolveApiKey(req: Request) {
  let providedKey: string | null = null

  const xApiKey = req.headers['x-api-key']
  if (xApiKey) {
    providedKey = Array.isArray(xApiKey) ? xApiKey[0] : xApiKey
  } else {
    const authHeader = req.headers['authorization']
    const auth = Array.isArray(authHeader) ? authHeader[0] : authHeader
    if (auth?.startsWith('Bearer ')) {
      providedKey = auth.substring(7)
    }
  }

  // ?apiKey= fallback — browser EventSource cannot send headers, so the SSE
  // route (and the SDK/dashboard clients) pass the key as a query parameter.
  // Mirrors lib/api/v1/middleware.ts, which has accepted this all along;
  // without it every browser realtime connection 401s in production.
  if (!providedKey) {
    const qp = req.query?.apiKey ?? req.query?.api_key
    if (typeof qp === 'string' && qp) providedKey = qp
  }

  if (!providedKey) {
    return {
      error: 'API key required. Use x-api-key header or Authorization: Bearer',
      diagnostic: classifyKeyFailure(null, 'missing'),
    }
  }

  // Strategy 1: SHA-256 hash lookup (newer keys — lib/auth/apiKeyAuth.ts)
  const keyHash = crypto.createHash('sha256').update(providedKey).digest('hex')

  // In a region whose copy is enforced, a hashed key comes from the copy while it
  // is fresh, from home otherwise (lib/auth-projection/read.ts), and is counted in
  // the region (rate.ts): what the Next-owned routes and dynamic.ts already do, so
  // a key has one counter whichever route it calls, and a copied key's request
  // reads nothing in Mumbai before its response (the gates before this one read
  // the copy too). A key neither has goes on to the legacy lookup below.
  const region = regionalRateCounting()
  if (region) {
    const key = await authorizingKeyByHash(keyHash)
    if (key) {
      if (key.expiresAt && key.expiresAt < new Date()) {
        return {
          error: 'API key has expired',
          diagnostic: classifyKeyFailure(providedKey, 'expired'),
        }
      }
      return { apiKeyRecord: key, regional: { region, keyHash } }
    }
  }

  // The region's lookup above already asked home for this hash.
  let apiKeyRecord = region ? null : await prisma.apiKey.findFirst({ where: { keyHash } })

  // Strategy 2: prefix + bcrypt lookup (older keys — lib/middleware/apiKeyAuth.ts)
  if (!apiKeyRecord) {
    const keyPrefix = providedKey.substring(0, 8)
    const candidates = await prisma.apiKey.findMany({
      where: {
        keyPrefix,
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      },
    })
    for (const candidate of candidates) {
      if (await verifyPassword(providedKey, candidate.key)) {
        apiKeyRecord = candidate
        break
      }
    }
  }

  if (!apiKeyRecord) {
    // Distinguish expired-but-known from genuinely-unknown so the hint fits.
    const expired = await prisma.apiKey.findFirst({
      where: { keyHash, expiresAt: { not: null, lte: new Date() } },
      select: { id: true },
    })
    return {
      error: 'Invalid API key',
      diagnostic: classifyKeyFailure(providedKey, expired ? 'expired' : 'unknown_key'),
    }
  }
  if (apiKeyRecord.expiresAt && apiKeyRecord.expiresAt < new Date()) {
    return {
      error: 'API key has expired',
      diagnostic: classifyKeyFailure(providedKey, 'expired'),
    }
  }

  return { apiKeyRecord }
}

// ── Hard Rate Limiting ────────────────────────────────────────────────────────

interface RateLimitDecision {
  allowed: boolean
  remaining: number
  resetAt: Date
  retryAfter?: number
}

/**
 * Atomic rate limit check and increment for an API key.
 *
 * Uses ApiKey.requestCount + ApiKey.resetAt (window expiry).
 *
 * Algorithm:
 *   1. If window has expired (resetAt <= now): reset counter, allow request.
 *   2. Otherwise: attempt an atomic UPDATE WHERE requestCount < limit.
 *      - If 1 row updated → allowed.
 *      - If 0 rows updated → limit reached → 429.
 *
 * This is race-condition-free: two concurrent requests cannot both "win" the
 * conditional update when only one slot remains.
 */
async function enforceHardRateLimit(apiKeyRecord: any): Promise<RateLimitDecision> {
  const now = new Date()
  const limit: number = apiKeyRecord.rateLimit ?? 1000
  const windowMs: number = (apiKeyRecord.rateLimitWindow ?? 3600) * 1000
  const windowEnd = new Date(now.getTime() + windowMs)

  // Window expired → reset and allow
  if (!apiKeyRecord.resetAt || apiKeyRecord.resetAt <= now) {
    // history: usage bookkeeping (last used, rate-limit window), not configuration
    await prisma.apiKey.update({
      where: { id: apiKeyRecord.id },
      data: { requestCount: 1, resetAt: windowEnd, lastUsed: now },
    })
    return { allowed: true, remaining: limit - 1, resetAt: windowEnd }
  }

  // Within window: atomic increment (only succeeds if count is still under limit)
  // history: usage bookkeeping (last used, rate-limit window), not configuration
  const updated = await prisma.apiKey.updateMany({
    where: { id: apiKeyRecord.id, requestCount: { lt: limit } },
    data: { requestCount: { increment: 1 }, lastUsed: now },
  })

  if (updated.count === 0) {
    const retryAfter = Math.max(
      1,
      Math.ceil((apiKeyRecord.resetAt.getTime() - now.getTime()) / 1000)
    )
    return {
      allowed: false,
      remaining: 0,
      resetAt: apiKeyRecord.resetAt,
      retryAfter,
    }
  }

  return {
    allowed: true,
    remaining: Math.max(0, limit - apiKeyRecord.requestCount - 1),
    resetAt: apiKeyRecord.resetAt,
  }
}

/**
 * Count a request against a key's window: in the region when it counts there
 * (lib/auth-projection/rate.ts), at home otherwise. A key every user of an app
 * sends is counted per `client`, the caller's address (lib/security/shared-key-rate.ts).
 */
export async function enforceKeyRateLimit(key: RateKey, client: string | null = null): Promise<RateLimitDecision> {
  const region = regionalRateCounting()
  if (region) return countKeyedRequest(key, client, (limit) => countInRegion(region, { ...key, rateLimit: limit }))
  return enforceRateLimitByKeyId(key.id, client)
}

/**
 * Enforce rate limiting by API key ID, at home: per `client` for a key every
 * user of an app sends, as enforceKeyRateLimit.
 * Exported so dynamic.ts (which has its own auth flow) can reuse it.
 */
export async function enforceRateLimitByKeyId(keyId: string, client: string | null = null): Promise<RateLimitDecision> {
  const record = await prisma.apiKey.findUnique({
    where: { id: keyId },
    select: {
      id: true,
      rateLimit: true,
      rateLimitWindow: true,
      requestCount: true,
      resetAt: true,
      keyHash: true,
      keyType: true,
      serviceRole: true,
    },
  })
  if (!record) {
    // Key not found — let the auth middleware handle it; just allow here
    return { allowed: true, remaining: 0, resetAt: new Date() }
  }
  return countKeyedRequest(
    { id: record.id, keyHash: record.keyHash ?? '', rateLimit: record.rateLimit, rateLimitWindow: record.rateLimitWindow, shared: isSharedKey(record) },
    client,
    (limit) => enforceHardRateLimit({ ...record, rateLimit: limit }),
  )
}

// ── v1 Auth Middleware ────────────────────────────────────────────────────────

/**
 * Express middleware: validates API key + project ownership + rate limit.
 * Attaches V1ApiContext to req.v1Context on success.
 * Sets standard X-RateLimit-* headers on every response.
 * `countRequest` is false only for a presence write (v1PresenceAuthMiddleware).
 */
export async function v1AuthMiddleware(req: Request, res: Response, next: NextFunction, countRequest = true) {
  const projectId = req.params.projectId

  if (!projectId) {
    sendError(res, ErrorCodes.BAD_REQUEST, 'Invalid project ID', 400)
    return
  }

  const resolved = await resolveApiKey(req)
  if ('error' in resolved) {
    // Self-diagnosing 401: thread the structured diagnostic and a deep-link
    // to the dashboard into the response so the developer (or the SDK's
    // DevTools banner) can see WHY their request was rejected and how to
    // fix it — without opening Network tab or grepping the codebase.
    const d: ApiKeyFailureDiagnostic | undefined = (resolved as any).diagnostic
    const origin = (req.headers['origin'] as string | undefined)
      ?? (req.headers['referer'] as string | undefined)
      ?? null
    const ip = clientIpFromNodeRequest(req)

    // Feed the Connection Health dashboard surface — non-blocking.
    // SKIP internal origins (Backenly's own domains and the console's origin): the dashboard
    // dogfooding the v1 runtime is not a customer frontend. Mirrors the
    // Next-side writer in lib/api/v1/middleware.ts — this Express path is
    // the one that actually serves /api/v1/* in production.
    if (!isInternalOrigin(origin)) {
      recordSecurityEvent({
        kind: 'auth_failure',
        severity: 'info',
        projectId,
        ip,
        summary: `Auth failed (${d?.kind ?? 'unknown'}) from ${origin ?? 'unknown origin'}`,
        detail: {
          kind: d?.kind ?? 'unknown',
          sentKeyShape: d?.sentKeyShape ?? null,
          origin,
          path: req.originalUrl ?? req.url,
          method: req.method,
          userAgent: req.headers['user-agent'] ?? null,
        },
      }).catch(() => {})
    }

    sendError(
      res,
      ErrorCodes.UNAUTHORIZED,
      resolved.error,
      401,
      d
        ? {
            kind: d.kind,
            sentKeyShape: d.sentKeyShape,
            hint: d.hint,
            fixUrl: `https://backenly.com/app/projects/${projectId}/connect`,
          }
        : undefined,
    )
    return
  }

  const { apiKeyRecord } = resolved
  /** Set when the key was authorized from the region's copy: the project and the count stay in the region too. */
  const regional: { region: CloudRegionId; keyHash: string } | null = 'regional' in resolved ? resolved.regional : null

  // An MCP key is refused by the key-type check below as well, but its wording
  // ("Dashboard keys") names a different credential and sent agents looking for
  // one. The runtime's doors refuse it first; this answers the same way for a
  // request a door let through. lib/security/key-placement.ts.
  if (isMcpCredential(apiKeyRecord)) {
    sendError(res, MCP_KEY_IN_APP, mcpKeyRefusalMessage(apiKeyRecord.name ?? null), 403, { hint: MCP_KEY_HINT })
    return
  }

  if (apiKeyRecord.keyType !== 'public') {
    sendError(
      res,
      ErrorCodes.FORBIDDEN,
      'Dashboard keys cannot access public API endpoints. Use a public API key instead.',
      403
    )
    return
  }

  if (!apiKeyRecord.projectId) {
    sendError(res, ErrorCodes.FORBIDDEN, 'Public API key must be scoped to a project', 403)
    return
  }

  if (apiKeyRecord.projectId !== projectId) {
    sendError(res, ErrorCodes.FORBIDDEN, 'API key does not have access to this project', 403)
    return
  }

  // ── A service-role key must never answer a browser ──────────────────────────
  //
  // This key bypasses every RLS policy in the project by design. That is correct
  // on a server and a total breach in a browser: every row of every table,
  // readable by anyone who opens developer tools, with no policy in the way.
  //
  // Refused rather than logged, because logging it reports a leak the owner
  // cannot un-ship, while refusing it turns the mistake into a 403 on their own
  // machine the first time they run the code. Placed BEFORE the rate-limit
  // accounting on purpose — a refused request must not consume the caller's
  // budget, or a leaked key in a deployed bundle would exhaust the quota of the
  // server code legitimately sharing it.
  if (apiKeyRecord.serviceRole) {
    const verdict = detectBrowserOrigin(req.headers as Record<string, string | string[] | undefined>)
    if (verdict.isBrowser) {
      recordServiceRoleBrowserBlock({
        projectId,
        apiKeyId: apiKeyRecord.id,
        keyName: apiKeyRecord.name ?? null,
        keyPrefix: apiKeyRecord.keyPrefix ?? null,
        verdict,
        method: req.method,
        path: req.originalUrl ?? req.url ?? '',
      }).catch(() => {})

      sendError(
        res,
        ErrorCodes.FORBIDDEN,
        serviceRoleRefusalMessage(apiKeyRecord.name ?? null),
        403,
        {
          kind: 'service_role_in_browser',
          detectedVia: verdict.signal,
          origin: verdict.origin,
          fixUrl: `https://backenly.com/app/projects/${projectId}/connect`,
        },
      )
      return
    }
  }

  // An admin-role key bound by row-level security: server-only, refused from
  // the cutoff date on and recorded until then (lib/security/admin-key-placement.ts).
  if (isRlsBoundAdminKey(apiKeyRecord)) {
    const verdict = detectBrowserOrigin(req.headers as Record<string, string | string[] | undefined>)
    const refused = adminKeyInBrowser(
      { id: apiKeyRecord.id, name: apiKeyRecord.name ?? null, keyPrefix: apiKeyRecord.keyPrefix ?? null, projectId },
      verdict,
      { method: req.method, path: req.originalUrl ?? req.url ?? '' },
    )
    if (refused) {
      sendError(res, ADMIN_KEY_IN_BROWSER, refused.message, 403, {
        kind: 'admin_key_in_browser',
        detectedVia: verdict.signal,
        origin: verdict.origin,
        fixUrl: `https://backenly.com/app/projects/${projectId}/settings`,
      })
      return
    }
  }

  const project = regional
    ? await authorizingProject(projectId)
    : await prisma.project.findUnique({ where: { id: projectId }, select: { id: true } })
  if (!project) {
    sendError(res, ErrorCodes.NOT_FOUND, 'Project not found', 404)
    return
  }

  // ── Hard rate limiting ──────────────────────────────────────────────────────
  // Per client for a key every user of an app sends (lib/security/shared-key-rate.ts).
  const limit: number = apiKeyRecord.rateLimit ?? 1000
  const rateKey: RateKey = {
    id: apiKeyRecord.id,
    keyHash: regional?.keyHash ?? ('keyHash' in apiKeyRecord ? apiKeyRecord.keyHash : null) ?? '',
    rateLimit: limit,
    rateLimitWindow: apiKeyRecord.rateLimitWindow ?? 3600,
    shared: isSharedKey(apiKeyRecord),
  }
  const rl = countRequest
    ? await countKeyedRequest(rateKey, clientIpFromNodeRequest(req), (perKey) =>
        regional
          ? countInRegion(regional.region, { ...rateKey, rateLimit: perKey })
          : enforceHardRateLimit({ ...apiKeyRecord, rateLimit: perKey }),
      )
    : null

  // Always send rate limit headers so clients can self-throttle: the window
  // that decides (each address's for a shared key, any other key's own limit).
  const window = clientWindowOf(rateKey)
  if (rl) {
    res.setHeader('X-RateLimit-Limit', String(window.limit))
    res.setHeader('X-RateLimit-Remaining', String(rl.remaining))
    res.setHeader('X-RateLimit-Reset', String(Math.floor(rl.resetAt.getTime() / 1000)))
  }

  if (rl && !rl.allowed) {
    if (rl.retryAfter) res.setHeader('Retry-After', String(rl.retryAfter))
    sendError(
      res,
      ErrorCodes.RATE_LIMIT_EXCEEDED,
      `Rate limit exceeded. You may make ${describeClientWindow(window)}. Try again in ${rl.retryAfter ?? 'a moment'} second(s).`,
      429,
      { retryAfter: rl.retryAfter, limit: window.limit, resetAt: rl.resetAt.toISOString() }
    )
    return
  }

  req.v1Context = {
    projectId,
    apiKey: {
      id: apiKeyRecord.id,
      userId: apiKeyRecord.userId,
      permissions: apiKeyRecord.permissions,
      role: apiKeyRecord.role,
      keyType: apiKeyRecord.keyType,
      capabilities: apiKeyRecord.capabilities,
      serviceRole: apiKeyRecord.serviceRole,
    },
  }

  // Authenticated, in quota, and past the serving gate: real use.
  void touchProjectActivity(projectId)

  next()
}

/**
 * v1AuthMiddleware for a presence write, which spends nothing of the key's
 * limit: the presence route counts it per address and per user instead
 * (lib/security/shared-key-rate.ts).
 */
export async function v1PresenceAuthMiddleware(req: Request, res: Response, next: NextFunction) {
  return v1AuthMiddleware(req, res, next, false)
}

/**
 * Resolve optional end-user identity from `X-User-Token` or
 * `Authorization: Bearer <endUserJwt>` (never from URL query parameters) after
 * `v1AuthMiddleware`, populating `endUserId`, `endUserRole`, and `endUserClaims`
 * on `req.v1Context` to match Next's `v1ApiMiddleware`.
 */
export async function v1EndUserMiddleware(req: Request, res: Response, next: NextFunction) {
  const ctx = req.v1Context
  if (!ctx || ctx.apiKey.serviceRole) {
    next()
    return
  }

  const userToken =
    presentedUserToken(headerValue(req.headers['x-user-token'])) ??
    endUserBearerToken(headerValue(req.headers['authorization']))
  if (!userToken) {
    next()
    return
  }

  const sessionRefusal: { message: string | null } = { message: null }
  const tokenRefusal: { rejection: UserTokenRejection | null } = { rejection: null }
  const endUser = await resolveEndUserFromToken(ctx.projectId, userToken, null, {
    carriesProbeToken: carriesInternalToken({
      headers: { get: (name: string) => headerValue(req.headers[name.toLowerCase()]) },
    }),
    onSessionRefused: (message) => { sessionRefusal.message = message },
    onTokenRejected: (rejection) => { tokenRefusal.rejection = rejection },
  })

  if (sessionRefusal.message) {
    sendError(res, ErrorCodes.UNAUTHORIZED, sessionRefusal.message, 401)
    return
  }

  if (endUser === 'blocked') {
    sendError(res, ErrorCodes.FORBIDDEN, 'This account has been blocked by the project owner.', 403)
    return
  }

  if (!endUser) {
    if (tokenRefusal.rejection) {
      res.setHeader('WWW-Authenticate', invalidTokenChallenge(tokenRefusal.rejection.error))
      sendError(res, tokenRefusal.rejection.code, tokenRefusal.rejection.error, 401, {
        hint: tokenRefusal.rejection.hint,
      })
      return
    }
    next()
    return
  }

  ctx.endUserId = endUser.userId
  ctx.endUserRole = endUser.role
  ctx.endUserClaims = endUserSqlClaims(
    { email: endUser.email, iat: endUser.iat, exp: endUser.exp },
    endUser.session ?? null,
  )
  next()
}

// ── Permission helpers ─────────────────────────────────────────────────────────

/**
 * `required` is a set of ALTERNATIVES — holding ANY one grants access (e.g.
 * ['read','admin'] means "a read key OR an admin key"). This MUST be OR
 * (`some`), not AND (`every`): every route's list ends in 'admin', so
 * AND-semantics collapsed every endpoint to admin-only and 403'd valid keys.
 */
export function hasPermission(permissions: string[], required: string | string[]): boolean {
  const perms = Array.isArray(required) ? required : [required]
  if (permissions.includes('admin')) return true
  return perms.some(p => permissions.includes(p))
}

export function checkPermission(
  res: Response,
  context: V1ApiContext,
  required: string | string[]
): boolean {
  // Service-role keys (backend-only) and admin-role keys are full-access by
  // definition — they bypass granular permission gates.
  if (context.apiKey.serviceRole || context.apiKey.role === 'admin') {
    return true
  }
  if (!hasPermission(context.apiKey.permissions, required)) {
    sendError(res, ErrorCodes.FORBIDDEN, 'Insufficient permissions', 403, {
      required: Array.isArray(required) ? required : [required],
    })
    return false
  }
  return true
}

export function hasCapability(capabilities: string[], required: string): boolean {
  if (capabilities.length === 0) return true
  return capabilities.includes(required)
}

const endpointCapabilityMap: Record<string, string> = {
  '/database': 'database',
  '/auth': 'auth',
  '/storage': 'storage',
  '/functions': 'functions',
  '/ai': 'ai',
  '/logs': 'database',
}

export function checkCapability(
  res: Response,
  context: V1ApiContext,
  path: string
): boolean {
  for (const [segment, capability] of Object.entries(endpointCapabilityMap)) {
    if (path.includes(segment)) {
      if (!hasCapability(context.apiKey.capabilities, capability)) {
        sendError(
          res,
          ErrorCodes.FORBIDDEN,
          `API key does not have '${capability}' capability`,
          403,
          {
            required: capability,
            available:
              context.apiKey.capabilities.length === 0 ? 'all' : context.apiKey.capabilities,
          }
        )
        return false
      }
      break
    }
  }
  return true
}
