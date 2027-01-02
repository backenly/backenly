import { NextResponse } from 'next/server'
import { v1ErrorBody } from '@/lib/api/v1/error-shape'
import { v1DbDeprecationHeaders } from '@/lib/api/v1/deprecation'
import { postgrestErrorBody } from '@/lib/api/v2/error-shape'
import type { NextRequest } from 'next/server'
import { jwtVerify } from 'jose'
import { domainRoutingMiddleware, shouldUseDomainRouting } from '@/lib/middleware/domainRouting'
import { exceededBodyLimit, isUploadRoute, MAX_BUFFERED_UPLOAD_FILE_BYTES } from '@/lib/storage/body-limits'
import { CLOUD_CONTROL_PLANE } from '@cloud/control-plane'
import { allowsAnyOrigin } from '@/lib/security/development-origin'
import { isMarketingPath } from '@/lib/marketing-surfaces'
import {
  hasMarkdownTwin,
  markdownPathFor,
  markdownRouteFor,
  NEGOTIATED_HEADER,
  pagePathForMarkdown,
  prefersMarkdown,
} from '@/lib/seo/markdown/paths'

// Inlined rather than imported from lib/auth/jwt, which pulls jsonwebtoken and
// node:crypto into the Edge middleware bundle.
function extractTokenFromHeader(authHeader: string | null): string | null {
  if (!authHeader) return null
  if (!authHeader.startsWith('Bearer ')) return null
  return authHeader.substring(7)
}

// ── Per-project CORS cache ────────────────────────────────────────────────────
const _corsCache = new Map<string, { origins: string[]; expiresAt: number }>()
const CORS_CACHE_TTL_MS = 60_000

async function getProjectAllowedOrigins(projectId: string): Promise<string[]> {
  const now = Date.now()
  const cached = _corsCache.get(projectId)
  if (cached && cached.expiresAt > now) return cached.origins

  try {
    // Edge Runtime supports fetch but not direct DB access — call a lightweight
    // internal endpoint protected by INTERNAL_API_TOKEN (or legacy AI_EXECUTION_TOKEN).
    const url = `${process.env.NEXT_PUBLIC_APP_URL ?? 'http://localhost:3000'}/api/internal/project-origins?projectId=${encodeURIComponent(projectId)}`
    const internalSecret = process.env.INTERNAL_API_TOKEN ?? process.env.AI_EXECUTION_TOKEN ?? ''
    const res = await fetch(url, {
      headers: { 'x-internal-secret': internalSecret },
      signal: AbortSignal.timeout(2_000),
    })
    if (res.ok) {
      const json = await res.json() as { origins: string[] }
      const origins = Array.isArray(json.origins) ? json.origins : []
      _corsCache.set(projectId, { origins, expiresAt: now + CORS_CACHE_TTL_MS })
      return origins
    }
  } catch {
    // DB unavailable or slow — default to open (SDK routes are API-key authed)
  }

  return []
}

/**
 * 🔒 CTO-GRADE SECURITY + DOMAIN ROUTING + CORS
 *
 * 1. Handle CORS (OPTIONS + headers) FIRST
 * 2. Domain routing for project subdomains
 * 3. Apply normal auth middleware
 */

// ✅ PUBLIC ROUTES — landing + pricing + legal + auth aliases (exact match)
const publicRoutes = [
  '/',
  '/pricing',
  '/contact',
  '/login',
  '/signup',
  // Legal — must be reachable by anonymous visitors / regulators.
  '/privacy',
  '/terms',
  '/refund-policy',
  '/changelog',     // what changed in Backenly (app/changelog), for anyone
  '/changelog/rss.xml', // the changelog as RSS (app/changelog/rss.xml)
]

// ✅ PUBLIC PATH PREFIXES — marketing/SEO pages with dynamic slugs.
// Anonymous visitors (and search-engine crawlers) need to reach these without
// hitting the auth wall. Each entry matches any path under the prefix.
const publicPathPrefixes = [
  '/alternatives',
  '/comparisons',
  '/features',
  '/use-cases',
  '/docs',
  '/resources',     // the docs moved to /docs and next.config redirects every
                    // /resources URL there; the prefix stays public so an auth
                    // wall can never win the race
  '/mcp',           // the page is gone and next.config redirects it, but the
                    // prefix stays public so an auth wall can never win the race
  '/quickstart',    // same: the page was deleted and 301s to /docs/connect. The
                    // prefix stays public so the redirect always resolves for
                    // anonymous visitors following an indexed or npm link
  '/report/',       // shared change reports — access IS the revocable token, no session
  '/.well-known/',  // security.txt etc.
  '/startups',      // Backenly for Startups application (Cloud overlay). Anyone
                    // can apply; signing in is a step inside the page
  '/guides',        // technical guides (app/guides)
  '/agents',        // per-agent setup pages (app/agents)
  '/migrate',       // move a project in from Supabase, Firebase or Postgres (app/migrate)
]

// ✅ MARKETING SURFACES — the hosted service's shop window. The lists, and why a
// self-hosted install sends them to /app, live in lib/marketing-surfaces.ts,
// which Backenly Cloud's click analytics reads as well.

// 🔑 SIGNED-IN SURFACES — where an anonymous visitor is sent to sign in.
//
// Every other path that is neither public nor one of these is answered with the
// 404 page. It used to redirect to /auth/login as well, so a mistyped or retired
// URL answered "sign in" instead of "not found": crawlers count that as a soft
// 404, and a dead link from another site landed its visitors on a login form.
// The page behind such a path is still never rendered for an anonymous visitor.
const signInPrefixes = ['/app', '/admin']

function requiresSignIn(pathname: string): boolean {
  return signInPrefixes.some(prefix => pathname === prefix || pathname.startsWith(prefix + '/'))
}

/**
 * www → the canonical host.
 *
 * www.backenly.com served every page as a second copy of the site. The page
 * canonicals point at backenly.com, but a permanent redirect is what makes
 * search engines merge the two and send every link to one URL. The canonical
 * host is NEXT_PUBLIC_APP_URL's, so a self-hosted install redirects its own www
 * host and nothing else. Only page reads move: API calls keep their method and
 * body where they were sent.
 */
function wwwRedirect(request: NextRequest): NextResponse | null {
  const appUrl = process.env.NEXT_PUBLIC_APP_URL
  if (!appUrl) return null
  let canonical: URL
  try {
    canonical = new URL(appUrl)
  } catch {
    return null
  }
  if (request.headers.get('host')?.toLowerCase() !== `www.${canonical.host}`) return null
  if (request.method !== 'GET' && request.method !== 'HEAD') return null
  const { pathname, search } = request.nextUrl
  if (pathname === '/api' || pathname.startsWith('/api/')) return null
  return NextResponse.redirect(new URL(`${pathname}${search}`, canonical.origin), 301)
}

// ✅ PUBLIC API ROUTES (Auth endpoints + webhook receivers)
const publicApiRoutes = [
  '/api/auth/login',
  '/api/auth/register',
  '/api/auth/signup',
  '/api/auth/logout',
  '/api/auth/refresh',
  '/api/auth/refresh-token',
  '/api/auth/verify-email',
  '/api/auth/forgot-password',
  '/api/auth/reset-password',
  '/api/auth/2fa/verify',
  '/api/auth/sso',
  '/api/auth/platform-google',
  '/api/auth/platform-github',
  '/api/auth/platform-providers',
  '/api/health',
  '/api/integrations/approvals/slack',
  '/api/integrations/approvals/discord',
  '/api/internal/',                 // Internal middleware-to-server endpoints
  '/api/v1/',                       // Project runtime API — API key auth
  '/api/v2/',                       // PostgREST-grammar data API — API key auth, served by the runtime
  '/api/mcp',                       // MCP server — scope='mcp' API key auth at route level.
                                    // No trailing slash: also covers the bare /api/mcp remote
                                    // (Streamable-HTTP) endpoint, which authenticates itself.
  '/api/cli/',                      // @backenly/cli — same scoped x-api-key auth (mcpGuard) at route level
  '/api/cron/',                     // Cron jobs — CRON_SECRET at route level
  '/api/billing/webhook',           // Paddle webhook — signature-verified
  // '/api/feedback/support' and '/api/feedback/feature-request' were allowed
  // here, but no routes exist at those paths — the real support and
  // feature-request routes authenticate. With startsWith matching, a future
  // route under either prefix would have silently skipped auth, so the dead
  // allowances are removed rather than kept.
  '/api/import/worker/',            // Import sandbox tasks (lib/import/worker-api.ts): no session; every call
                                    // proves its one job with that job's token, and Cloud only (cloudOnly)
  '/api/startups/',                 // Startup program (Cloud overlay): applying is anonymous, gated by
                                    // Turnstile, rate limits and an emailed code; the status and claim
                                    // routes authenticate the session themselves
  '/api/enterprise/sign-in/',       // Backenly Enterprise code sign-in (Cloud overlay): anonymous by
                                    // nature, gated by rate limits and an emailed code. Choosing a
                                    // password after it (/api/enterprise/password) needs the session.
  '/api/connect/',                  // Legacy provider handshake flow (routes self-authenticate; flagged for removal)
]

// ✅ PUBLIC API ROUTES matched exactly, not as prefixes, so a route added under
// one later is not public by accident.
const publicApiExactRoutes = [
  '/api/regions',                   // The Cloud regions as served and which are open (app/api/regions); nothing per account
  '/api/contact',                   // The contact page's message form (app/api/contact): anonymous by nature, gated by
                                    // Turnstile, hourly limits per network and address, and Cloud only
  '/api/auth/session',              // Who is signed in, if anyone: answers a signed-out browser with { user: null }
                                    // instead of a 401 (app/api/auth/session checks the token itself)
]

// Production: strict allowlist. Development: also accept localhost via a
// separate check below in handleCORS. We never want localhost in prod allow-list.
const ALLOWED_ORIGINS_PROD = [
  'https://backenly.com',
  'https://www.backenly.com',
]
const ALLOWED_ORIGINS_DEV = [
  ...ALLOWED_ORIGINS_PROD,
  'http://localhost:3000',
  'http://localhost:3001',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:3001',
]

const SDK_ROUTE_PREFIX = '/api/v1/'

async function handleCORS(request: NextRequest): Promise<NextResponse | null> {
  const originHeader = request.headers.get('origin')
  const { pathname } = request.nextUrl

  if (!pathname.startsWith('/api') || !originHeader) {
    return null
  }

  // MCP surface owns its CORS end-to-end (route-level optionsResponse/withCors
  // in lib/mcp/cors.ts). It is permissive by design — auth is via x-api-key,
  // not cookies, so there is no CSRF surface to lock down per-origin. Returning
  // null here keeps this middleware from short-circuiting the OPTIONS preflight
  // with a headerless 204; instead the request reaches the route's own OPTIONS
  // handler, which emits `access-control-allow-origin: *`. Without this, a
  // browser-based MCP client from any third-party origin fails preflight on the
  // JSON POST endpoints (/tool, /chat, /db/*).
  if (pathname.startsWith('/api/mcp')) {
    return null
  }

  let origin: string | null = originHeader

  if (origin === 'null') return null
  if (origin.includes(',') || origin.includes(' ')) return null

  try {
    const originUrl = new URL(origin)
    if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return null
  } catch {
    return null
  }

  // /api/v2 is the same audience as /api/v1: a customer's frontend calling its
  // own project with an anon key, from its own origin.
  const isSdkRoute = pathname.startsWith(SDK_ROUTE_PREFIX) || pathname.startsWith('/api/v2/')
  let allowedOrigin: string | null = null

  if (isSdkRoute) {
    // SDK routes: API-key authenticated. Per-project allowedOrigins, fall back
    // to allow-any if no restrictions configured.
    const projectIdMatch = pathname.match(/^\/api\/v[12]\/([^/]+)/)
    const projectId = projectIdMatch?.[1]

    if (projectId) {
      const projectOrigins = await getProjectAllowedOrigins(projectId)
      // Connected development origins (localhost, a LAN address) never make
      // the list exclusive: connecting the dev server used to lock out the
      // app's deployed origin (lib/security/development-origin.ts).
      if (allowsAnyOrigin(projectOrigins)) {
        allowedOrigin = origin
      } else {
        allowedOrigin = projectOrigins.includes(origin) ? origin : null
        if (!allowedOrigin && process.env.NODE_ENV === 'development' &&
            (origin.includes('localhost') || origin.includes('127.0.0.1'))) {
          allowedOrigin = origin
        }
      }
    } else {
      allowedOrigin = origin
    }
  } else {
    // Platform routes: strict allow-list. Dev includes localhost and local IPs; prod does not.
    const list = process.env.NODE_ENV === 'production' ? ALLOWED_ORIGINS_PROD : ALLOWED_ORIGINS_DEV
    allowedOrigin = list.includes(origin) ? origin : null
    if (!allowedOrigin && process.env.NODE_ENV === 'development' &&
        (origin.includes('localhost') || origin.includes('127.0.0.1') || origin.includes('192.168.') || origin.includes('10.') || origin.includes('.local') || origin.includes('trycloudflare.com') || origin.includes('ngrok') || origin.includes('loca.lt') || origin.includes('pinggy.link'))) {
      allowedOrigin = origin
    }
  }

  // `Prefer`, `Range` and `Range-Unit` are the PostgREST control headers. They
  // belong on BOTH runtimes: nginx routes /api/v1/* through Express but the
  // Next-owned v1 surfaces answer here, and a header allow-list that differs
  // between the two doors is exactly how a fix lands on one and not the other.
  // See the long note in server/app.ts for what their absence did. `apikey`
  // and `X-Client-Info` are what supabase-js sends on every request to /api/v2.
  const allowedHeaders = isSdkRoute
    ? 'Content-Type, Authorization, X-Requested-With, X-User-Id, X-Project-Id, X-User-Token, x-api-key, apikey, X-Client-Info, Prefer, Range, Range-Unit, Accept-Profile, Content-Profile'
    : 'Content-Type, Authorization, X-Requested-With'
  /** Response headers cross-origin JavaScript is permitted to read. */
  const exposedHeaders = 'Content-Range, Content-Location, Location, Range-Unit, Preference-Applied, X-Backenly-Environment, Retry-After, Deprecation, Link'

  // SDK (/api/v1/*) auth is via x-api-key in headers, NOT cookies. Don't
  // advertise credentials — that prevents browsers from sending cookies and
  // resolves the "wildcard + credentials" inconsistency that was here before.
  const allowCredentials = isSdkRoute ? 'false' : 'true'

  if (request.method === 'OPTIONS') {
    const headers = new Headers()
    if (allowedOrigin) {
      headers.set('Access-Control-Allow-Origin', allowedOrigin)
      headers.set('Vary', 'Origin')
      headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS')
      headers.set('Access-Control-Allow-Headers', allowedHeaders)
      if (isSdkRoute) headers.set('Access-Control-Expose-Headers', exposedHeaders)
      headers.set('Access-Control-Allow-Credentials', allowCredentials)
      headers.set('Access-Control-Max-Age', '86400')
    }
    return new NextResponse(null, { status: 204, headers })
  }

  if (allowedOrigin) {
    const response = NextResponse.next()
    response.headers.set('Access-Control-Allow-Origin', allowedOrigin)
    response.headers.set('Vary', 'Origin')
    response.headers.set('Access-Control-Allow-Credentials', allowCredentials)
    response.headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS')
    response.headers.set('Access-Control-Allow-Headers', allowedHeaders)
    if (isSdkRoute) response.headers.set('Access-Control-Expose-Headers', exposedHeaders)
    return response
  }

  return null
}

/**
 * A marketing page's Markdown copy (lib/seo/markdown/paths.ts): asked for at
 * <page>.md, or at the page itself with an Accept header that prefers
 * text/markdown. Rewritten to the route that renders it, which is told which
 * of the two it was so a negotiated answer can say `Vary: Accept`.
 */
function markdownRewrite(request: NextRequest): NextResponse | null {
  const { pathname } = request.nextUrl
  const fromUrl = pagePathForMarkdown(pathname)
  const page =
    fromUrl ?? (hasMarkdownTwin(pathname) && prefersMarkdown(request.headers.get('accept')) ? pathname : null)
  if (page === null) return null
  const headers = new Headers(request.headers)
  if (fromUrl === null) headers.set(NEGOTIATED_HEADER, '1')
  else headers.delete(NEGOTIATED_HEADER)
  return NextResponse.rewrite(new URL(markdownRouteFor(page), request.url), { request: { headers } })
}

/**
 * Point an agent reading only the response headers at the page's Markdown copy
 * (RFC 8288). Only on Cloud, where the copies exist.
 *
 * No `Vary: Accept` here: Next sets the page's Vary itself and drops one added
 * at this point (checked on a running server). It is not needed for safety: the
 * negotiated Markdown answer is `private`, so no shared cache can store it and
 * hand it to a browser; at worst a cache gives an agent the HTML page.
 */
function advertiseMarkdown(response: NextResponse, pathname: string): NextResponse {
  if (!CLOUD_CONTROL_PLANE || !hasMarkdownTwin(pathname)) return response
  response.headers.set('Link', `<${markdownPathFor(pathname)}>; rel="alternate"; type="text/markdown"`)
  return response
}

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl

  const toCanonicalHost = wwwRedirect(request)
  if (toCanonicalHost) return toCanonicalHost

  // STEP 0: CORS
  const corsResponse = await handleCORS(request)
  if (corsResponse) {
    if (request.method === 'OPTIONS') return corsResponse
  }

  // STEP 1: Domain routing for independent project URLs
  if (shouldUseDomainRouting(request)) {
    const domainResponse = await domainRoutingMiddleware(request)
    if (domainResponse) return domainResponse
  }

  // STEP 1b: Markdown copies of the marketing pages, for agents. Before the
  // static-file pass below, which would take /pricing.md for a file.
  if (CLOUD_CONTROL_PLANE && (request.method === 'GET' || request.method === 'HEAD')) {
    const markdown = markdownRewrite(request)
    if (markdown) return markdown
  }

  // STEP 2: Static files and Next.js internals
  if (
    pathname.startsWith('/_next') ||
    pathname.startsWith('/static') ||
    pathname.includes('.')
  ) {
    return NextResponse.next()
  }

  const applyCorsHeaders = (response: NextResponse) => {
    if (corsResponse && corsResponse.headers.get('Access-Control-Allow-Origin')) {
      response.headers.set('Access-Control-Allow-Origin', corsResponse.headers.get('Access-Control-Allow-Origin')!)
      response.headers.set('Vary', 'Origin')
      const credentials = corsResponse.headers.get('Access-Control-Allow-Credentials')
      if (credentials) response.headers.set('Access-Control-Allow-Credentials', credentials)
      response.headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS')
      const allowedHeaders = corsResponse.headers.get('Access-Control-Allow-Headers')
      if (allowedHeaders) response.headers.set('Access-Control-Allow-Headers', allowedHeaders)
      // The headers a cross-origin app may read (Content-Range, Retry-After…),
      // which handleCORS names for the SDK routes. They were left off every
      // answer but the preflight, and the forwarder drops the runtime's own
      // CORS headers (lib/runtime/forward-to-runtime.ts), so an app reading a
      // count through this server found none.
      const exposedHeaders = corsResponse.headers.get('Access-Control-Expose-Headers')
      if (exposedHeaders) response.headers.set('Access-Control-Expose-Headers', exposedHeaders)
    }
    return response
  }

  // A body larger than this route takes (lib/storage/body-limits.ts) is refused
  // here, before any route runs: Next would otherwise hand the route the first
  // N bytes of it, which the upload routes answered with 500. Upload routes get
  // the upload ceiling, every other route the 10 MB it always had. Only a
  // declared Content-Length can be judged before the body arrives.
  const exceeded = exceededBodyLimit(pathname, request.headers.get('content-length'))
  if (exceeded !== null) {
    const upload = isUploadRoute(pathname)
    const code = upload ? 'FILE_TOO_LARGE' : 'PAYLOAD_TOO_LARGE'
    const message = upload
      ? `An upload through the server carries at most ${MAX_BUFFERED_UPLOAD_FILE_BYTES / (1024 * 1024)} MB. Use a multipart upload for larger files.`
      : `Request body is larger than the ${exceeded / (1024 * 1024)} MB this endpoint accepts.`
    // Each door's own error shape. v2's is PostgREST's { code, message,
    // details, hint }. On v1 every error carries a top-level code and message,
    // and `error` is what the runtime sends for this same refusal
    // (server/app.ts), the words: the web tier sent an object there, so a body
    // over the limit was the one refusal of a request body whose `error` was
    // not a string (production QA, 2026-11-27). An upload keeps the nested
    // error its own routes answer with, which the SDK's upload reads.
    const body = pathname.startsWith('/api/v2/')
      ? postgrestErrorBody(413, { error: { code, message } })
      : pathname.startsWith('/api/v1/')
        ? v1ErrorBody(413, upload ? { error: { code, message } } : { error: message, code })
        : { success: false, code, message }
    // A /db route answered here says it is deprecated, as every /db response
    // does (lib/api/v1/deprecation.ts).
    return applyCorsHeaders(NextResponse.json(body, { status: 413, headers: v1DbDeprecationHeaders(pathname) ?? undefined }))
  }

  // ✅ Public API routes
  if (publicApiRoutes.some(route => pathname.startsWith(route)) || publicApiExactRoutes.includes(pathname)) {
    return applyCorsHeaders(NextResponse.next())
  }

  // ✅ Storage file download — the route does its OWN access control:
  //   • public file        → anyone, no auth
  //   • private + ?token=  → HMAC signed URL
  //   • private, no token  → authenticated project owner (via authenticateRequest)
  // It must be reachable anonymously so public files (avatars, images embedded
  // in apps built on Backenly) actually load. Scoped to the `…/download`
  // sub-path only, so the list / metadata / delete routes stay behind auth.
  if (/^\/api\/storage\/files\/[^/]+\/download$/.test(pathname)) {
    return applyCorsHeaders(NextResponse.next())
  }

  // ✅ Auth pages
  if (pathname.startsWith('/auth')) {
    return applyCorsHeaders(NextResponse.next())
  }

  // 🚫 Marketing belongs to Cloud. Off Cloud, send the operator to the product.
  if (!CLOUD_CONTROL_PLANE && isMarketingPath(pathname)) {
    return NextResponse.redirect(new URL('/app', request.url))
  }

  // ✅ Exact public routes
  const isPublicRoute = publicRoutes.some(route => pathname === route)
  if (isPublicRoute) {
    return applyCorsHeaders(advertiseMarkdown(NextResponse.next(), pathname))
  }

  // ✅ Public path prefixes — marketing/SEO + .well-known
  const isPublicPrefix = publicPathPrefixes.some(prefix => pathname.startsWith(prefix))
  if (isPublicPrefix) {
    return applyCorsHeaders(advertiseMarkdown(NextResponse.next(), pathname))
  }

  // 🔒 Everything else requires auth
  const token = request.cookies.get('auth-token')?.value || extractTokenFromHeader(request.headers.get('authorization'))

  if (!token) {
    if (pathname.startsWith('/api')) {
      const response = NextResponse.json(
        { error: 'Unauthorized', message: 'Authentication required' },
        { status: 401 }
      )
      return applyCorsHeaders(response)
    }
    if (!requiresSignIn(pathname)) {
      // Rewritten to a path no route serves, so Next answers with the 404
      // page and a 404 status, whatever page (if any) lives at `pathname`.
      return NextResponse.rewrite(new URL('/_not-a-page', request.url))
    }
    const loginUrl = new URL('/auth/login', request.url)
    // With its query: a link to ?intro=create has to still be that after signing in.
    loginUrl.searchParams.set('redirect', `${pathname}${request.nextUrl.search}`)
    return NextResponse.redirect(loginUrl)
  }

  try {
    const jwtSecretValue = process.env.JWT_SECRET
    if (!jwtSecretValue) {
      console.error('[Middleware] JWT_SECRET not set')
      const response = NextResponse.json(
        { error: 'Server misconfiguration' },
        { status: 503 }
      )
      return applyCorsHeaders(response)
    }
    const secret = new TextEncoder().encode(jwtSecretValue)
    // Pin algorithm — defense against alg=none regressions.
    const { payload } = await jwtVerify(token, secret, { algorithms: ['HS256'] })

    const requestHeaders = new Headers(request.headers)
    requestHeaders.set('x-user-id', payload.userId as string)
    requestHeaders.set('x-user-email', payload.email as string)
    if (payload.role) {
      requestHeaders.set('x-user-role', payload.role as string)
    }

    // 🔒 ADMIN PROTECTION
    const FOUNDER_EMAIL = process.env.FOUNDER_EMAIL
    const isAdminRoute = pathname.startsWith('/admin') || pathname.startsWith('/api/admin/')
    if (isAdminRoute) {
      const userEmail = payload.email as string
      const userRole = payload.role as string | undefined
      const isFounder = FOUNDER_EMAIL && userEmail?.toLowerCase() === FOUNDER_EMAIL.toLowerCase()
      const isAdminRole = userRole === 'admin' || userRole === 'super_admin'
      if (!isFounder && !isAdminRole) {
        if (pathname.startsWith('/api/')) {
          return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
        }
        return NextResponse.redirect(new URL('/app', request.url))
      }
    }

    // 🔒 Enforce project-specific URLs for workspace routes
    const workspaceRoutes = [
      '/app/monitoring',
      '/app/workflows',
      '/app/connect',
      '/app/users',
      '/app/projects/[projectId]/database',
      '/app/projects/[projectId]/api-builder',
      '/app/projects/[projectId]/auth',
      '/app/projects/[projectId]/inspector',
    ]

    const isWorkspaceRoute = workspaceRoutes.some(route => {
      const normalizedRoute = route.replace('[projectId]', '[a-f0-9-]+')
      const regex = new RegExp(`^${normalizedRoute}`)
      return regex.test(pathname)
    })

    const projectMatch = pathname.match(/\/app\/projects\/([a-f0-9-]+)/)
    const hasProjectInUrl = !!projectMatch

    if (isWorkspaceRoute && !hasProjectInUrl) {
      const dashboardUrl = new URL('/app', request.url)
      return NextResponse.redirect(dashboardUrl)
    }

    const response = NextResponse.next({
      request: { headers: requestHeaders },
    })
    // A signed-in page must not outlive its session in the browser's caches.
    // Next serves the console as static HTML (`s-maxage=31536000`), and Back
    // reuses a stored page without asking the server, so after signing out
    // Back repainted the console instead of reaching the login redirect above.
    // Outside dev, Next only sets its own Cache-Control when none is present.
    if (!pathname.startsWith('/api')) {
      response.headers.set('Cache-Control', 'private, no-store')
    }
    return applyCorsHeaders(response)
  } catch {
    // Invalid token — clear and redirect. Never log the token itself.
    if (pathname.startsWith('/api')) {
      const response = NextResponse.json(
        { error: 'Invalid session', message: 'Please login again' },
        { status: 401 }
      )
      return applyCorsHeaders(response)
    }

    const loginUrl = new URL('/auth/login', request.url)
    loginUrl.searchParams.set('error', 'invalid_session')
    const response = NextResponse.redirect(loginUrl)
    response.cookies.delete('auth-token')
    return response
  }
}

export const config = {
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico).*)',
  ],
}
