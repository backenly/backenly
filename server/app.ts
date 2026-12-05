import express from 'express'
import cors from 'cors'
import helmet from 'helmet'

import authRoutes from './routes/auth'
import oauthRoutes from './routes/oauth'
import databaseRoutes from './routes/database'
import realtimeRoutes from './routes/realtime'
import presenceRoutes from './routes/presence'
import broadcastRoutes from './routes/broadcast'
import triggerRoutes from './routes/triggers'
import logRoutes from './routes/logs'
import bootstrapRoutes from './routes/bootstrap'
import dynamicRoutes from './routes/dynamic'
import v2Routes from './routes/v2'
import { nextProxy } from './routes/next-proxy'
import { asyncRoute } from './lib/async-route'
import { projectServingGate } from './lib/serving-gate'
import { postgrestErrorShape } from './lib/v2-error-shape'
import { v1ErrorShape } from './lib/v1-error-shape'
import { v1DbDeprecationHeaders } from '@/lib/api/v1/deprecation'
import { recordRuntimeRequest, INTERNAL_TRAFFIC_HEADER, isInternalTraffic } from '@/lib/traffic/request-recorder'
import { meterNodeResponse } from '@/lib/usage/egress'
import { branchIdForRequest, refuseBranchKeyOffDataPlane } from '@/lib/branches/key-scope'
import { refuseMisplacedKey } from '@/lib/security/key-placement'
import { isRegionError } from '@/lib/data-plane/regional'
import { isAuthorizationUnavailable } from '@/lib/auth-projection/read'
import { MISDIRECTED_REDIRECT_HEADERS, misdirection } from '@/lib/data-plane/serving'
import { DATA_ANSWER_HEADERS, isDataAnswerPath } from '@/lib/security/data-answers'

const app = express()

// ── Security ───────────────────────────────────────────────────────────────────
app.use(helmet({ contentSecurityPolicy: false }))

// A function's answer and the REST APIs' are data for the app that called
// them, never a page of this origin (lib/security/data-answers.ts). Every
// answer on those paths, Backenly's own errors included, carries the sandbox
// policy and nosniff.
app.use((req, res, next) => {
  if (isDataAnswerPath(req.path)) {
    for (const [name, value] of Object.entries(DATA_ANSWER_HEADERS)) res.setHeader(name, value)
  }
  next()
})

// Public runtime API — every authenticated route uses x-api-key (no cookies),
// so we don't need credentials:true. CORS_ORIGIN may be a comma-separated list
// in env; the previous wildcard fallback is gone — we fail closed if it isn't
// set in production (no quiet allow-all on a public surface).
const corsOriginsRaw = process.env.CORS_ORIGIN ?? ''
const corsOrigins = corsOriginsRaw.split(',').map(s => s.trim()).filter(Boolean)
const isProd = process.env.NODE_ENV === 'production'

if (isProd && corsOrigins.length === 0) {
  // Surface this loudly at boot so a misconfigured env never goes silent.
  console.error('[Runtime Server] FATAL: CORS_ORIGIN must be set in production. Refusing to start with allow-all.')
  process.exit(1)
}

app.use(cors({
  origin: (origin, callback) => {
    // Server-to-server / curl (no Origin) — allow; API-key check still applies.
    if (!origin) return callback(null, true)
    if (corsOrigins.length === 0) {
      // Dev fallback only.
      return callback(null, true)
    }
    if (corsOrigins.includes(origin) || corsOrigins.includes('*')) {
      return callback(null, true)
    }
    // Explicit project-level CORS lives in the Next.js middleware (per-project
    // allowedOrigins). The Express runtime trusts whatever the global env says.
    return callback(null, false)
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  // ── The PostgREST control headers, which this list used to omit ────────────
  //
  // /api/v2 is advertised as "PostgREST's native grammar, passed through
  // untouched". `Prefer` is how that grammar expresses the three things every
  // client needs on a write:
  //
  //   return=representation   — give me back the row I just created
  //   resolution=merge-duplicates — upsert
  //   count=exact             — how many rows match
  //
  // Leaving it out of the preflight response did not weaken those features, it
  // removed them from every BROWSER: the preflight succeeds, the browser then
  // refuses to send the real request, and the app sees `TypeError: Failed to
  // fetch` with no status, no body and nothing naming CORS. Reads kept working
  // (a GET carries no Prefer), so the platform looked half-alive and the
  // evidence pointed at the client. Node-based tests cannot catch this at all —
  // they do not enforce CORS.
  //
  // Every Supabase migrant writes `.insert(…).select().single()` on day one, and
  // that is `Prefer: return=representation`. It died here.
  //
  // `Range` / `Range-Unit` are PostgREST's pagination pair, needed for the same
  // reason. `apikey` and `X-Client-Info` are what supabase-js sends on every
  // request: /api/v2 reads `apikey` as the key (server/routes/v2.ts), and a
  // preflight that did not allow it kept supabase-js out of every browser.
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'x-api-key',
    'apikey',
    'X-Client-Info',
    'X-User-Token',
    'Prefer',
    'Range',
    'Range-Unit',
    'Accept-Profile',
    'Content-Profile',
    'X-Requested-With',
  ],
  // ── Response headers a browser is otherwise not allowed to READ ────────────
  //
  // Allowing `Prefer: count=exact` through without exposing `Content-Range` is
  // half a fix: PostgREST answers the count in that header, and cross-origin
  // JavaScript cannot see a response header unless it is named here. The client
  // would send a correct request and get a body with no way to read the total.
  // `Location` is the same story for a created row's URI, and `Retry-After` for
  // when to send again after a 503 the data plane could not serve yet, or a 429.
  // `Deprecation` and `Link` say a /db route is deprecated and where its
  // successor on /api/v2 is (lib/api/v1/deprecation.ts).
  exposedHeaders: ['Content-Range', 'Content-Location', 'Location', 'Range-Unit', 'Preference-Applied', 'X-Backenly-Environment', 'Retry-After', 'Deprecation', 'Link'],
  maxAge: 86400,
}))

// ── v2 answers every error in PostgREST's shape ────────────────────────────────
// Before every gate and the body parser, so a refusal from any of them (region,
// serving, key placement, a body too large, a server error) reaches a v2 client
// as { code, message, details, hint }, like PostgREST's own errors.
// server/lib/v2-error-shape.ts.
app.use('/api/v2', postgrestErrorShape)

// ── v1 errors all carry a top-level code and message ─────────────────────────────
// Added beside whatever an error body already says, never moved or removed: v1
// is a contract apps read. Before the gates, so their refusals are covered too.
// lib/api/v1/error-shape.ts.
app.use('/api/v1', v1ErrorShape)

// ── /db is deprecated: /api/v2 is the REST API ───────────────────────────────────
// Every /api/v1/{projectId}/db response says so, a gate's refusal included, so
// this runs before the gates: Deprecation (RFC 9745) and a Link to the same table
// on /api/v2 (rel="successor-version"). Nothing else about /db changes.
// lib/api/v1/deprecation.ts.
app.use('/api/v1', (req, res, next) => {
  const headers = v1DbDeprecationHeaders(req.originalUrl)
  if (headers) for (const [name, value] of Object.entries(headers)) res.setHeader(name, value)
  next()
})

// ── Traffic ─────────────────────────────────────────────────────────────────────
// Every request to a project's runtime API is recorded once it finishes, first
// in the chain so a request the gate refuses is recorded too: a paused or
// locked project answering 503 is exactly what the traffic signals should see.
// See lib/traffic/request-recorder.ts for why this table was empty.
app.use(['/api/v1/:projectId', '/api/v2/:projectId'], (req, res, next) => {
  const startedAt = Date.now()
  // From the URL rather than req.params: a mount-path parameter is not reliably
  // populated on an app-level use() across Express versions.
  const projectId = /^\/api\/v[12]\/([^/?#]+)/.exec(req.originalUrl)?.[1] ?? null
  // Egress is counted here only when this process is the edge. Behind Next (AWS,
  // compose) every request carries the internal marker the forwarder adds, and
  // Next has already counted the bytes. lib/usage/egress.ts.
  if (projectId && !isInternalTraffic(req.get(INTERNAL_TRAFFIC_HEADER))) {
    meterNodeResponse(res, projectId)
  }
  res.on('finish', () => {
    const served = {
      projectId,
      method: req.method,
      pathname: req.originalUrl,
      statusCode: res.statusCode,
      durationMs: Date.now() - startedAt,
      internalHeader: req.get(INTERNAL_TRAFFIC_HEADER),
      // Read to keep the console's own requests and keyless refusals out (isProjectTraffic).
      headers: { get: (name: string) => req.get(name) ?? null },
      search: new URL(req.originalUrl, 'http://runtime.internal').search,
    }
    // A forwarded request is not recorded here at all (Next already did), so
    // it needs no branch lookup either.
    if (isInternalTraffic(served.internalHeader)) return recordRuntimeRequest(served)
    // The key's branch, so preview traffic stays out of production's health
    // signals. Cached alongside the branch-key check below.
    void branchIdForRequest(
      { get: (name: string) => req.get(name) },
      new URL(req.originalUrl, 'http://runtime.internal'),
    ).then(branchId => recordRuntimeRequest({ ...served, branchId }))
  })
  next()
})

// ── Each region's projects are served only in that region ─────────────────────
// Before the serving gate, the Next proxy and every router: a project of another
// region is answered 421 WRONG_REGION with its own address, and nothing about it
// is looked up or checked here. Behind Next the same check has already run
// (lib/traffic/recorded-v1.ts); on a single-box layout this is the only one.
// lib/data-plane/serving.ts.
app.use(['/api/v1/:projectId', '/api/v2/:projectId'], asyncRoute(async (req, res, next) => {
  const projectId = /^\/api\/v[12]\/([^/?#]+)/.exec(req.originalUrl)?.[1]
  if (projectId) {
    // A person opening an emailed link for another region's project is sent
    // on to its region (EMAILED_LINK_PAGES); everything else is refused.
    const url = new URL(req.originalUrl, 'http://runtime.internal')
    const refusal = await misdirection(projectId, process.env.NEXT_PUBLIC_APP_URL || 'https://backenly.com', process.env, {
      method: req.method,
      pathname: url.pathname,
      search: url.search,
      host: req.get('x-forwarded-host')?.split(',')[0] ?? req.get('host'),
    })
    if (refusal?.location) {
      res.set(MISDIRECTED_REDIRECT_HEADERS).redirect(refusal.status, refusal.location)
      return
    }
    if (refusal) {
      res.status(refusal.status).json(refusal.body)
      return
    }
  }
  next()
}))

// ── Project serving gate ───────────────────────────────────────────────────────
// Before the Next proxy and before every router, because it is the one check
// they all need and none of them used to make: founder lockdown was enforced by
// the Next-owned surfaces only, so /db, /v2, end-user auth, functions and
// realtime kept serving a sealed project. See lib/projects/serving-state.ts.
app.use(['/api/v1/:projectId', '/api/v2/:projectId'], asyncRoute(projectServingGate))

// ── A key is served only where it belongs ──────────────────────────────────────
// An MCP key drives an agent's tools and is never an app's key, so the runtime
// refuses it from anywhere; a service-role key never answers a browser. Refused
// here, before the Next proxy, every router and any rate-limit accounting, so no
// surface can forget either rule. lib/security/key-placement.ts.
app.use(['/api/v1', '/api/v2'], asyncRoute(async (req, res, next) => {
  const refusal = await refuseMisplacedKey(
    req.originalUrl,
    { get: (name: string) => req.get(name) },
    new URL(req.originalUrl, 'http://runtime.internal'),
    req.method,
  )
  if (refusal) {
    res.status(refusal.status).json(refusal.body)
    return
  }
  next()
}))

// ── A branch-bound key stays on the data plane ─────────────────────────────────
// Only /db/*, /api/v2 and end-user sign-up, sign-in, refresh and logout are
// served from a preview branch. Every other v1 surface (the emailed auth flows,
// functions, storage, realtime, logs, the Next-owned sections) resolves to main,
// so a branch key reaching one would read or write production. Refused here, before the Next proxy and every router, so a router
// added later is covered without knowing about branches. lib/branches/key-scope.ts.
app.use('/api/v1', asyncRoute(async (req, res, next) => {
  const refusal = await refuseBranchKeyOffDataPlane(
    req.originalUrl,
    { get: (name: string) => req.get(name) },
    new URL(req.originalUrl, 'http://runtime.internal'),
  )
  if (refusal) {
    res.status(refusal.status).json(refusal.body)
    return
  }
  next()
}))

// ── Next.js-owned v1 surfaces (storage, orgs, stats, checkout, …) ──────────────
// nginx sends ALL /api/v1/* here, but these routes only exist in the Next app.
// Forward them BEFORE body parsing so multipart uploads stream untouched, and
// before the dynamic catch-all which would misread them as table CRUD.
app.use('/api/v1', nextProxy)

// ── Body parsing ───────────────────────────────────────────────────────────────
app.use(express.json({ limit: '10mb' }))
app.use(express.urlencoded({ extended: true }))

// ── Health check ───────────────────────────────────────────────────────────────
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'backenly-runtime', timestamp: new Date().toISOString() })
})

// ── v1 Routes — mount all specific routes BEFORE the catch-all ─────────────────
const BASE = '/api/v1'

// Auth (no API key required — public registration/login for end users)
app.use(BASE, authRoutes)

// End-user OAuth (Google/GitHub/…) — GET /:projectId/auth/:provider[/callback].
// Mounted before the dynamic catch-all, which hard-404s any path containing
// "auth". No API key: the provider redirect flow is browser-initiated.
app.use(BASE, oauthRoutes)

// Database CRUD (requires API key)
app.use(BASE, databaseRoutes)

// Realtime SSE (NOW requires API key — UUID-obscurity is not security)
app.use(BASE, realtimeRoutes)

// Presence (NOW requires API key)
app.use(BASE, presenceRoutes)

// Broadcast (NOW requires API key)
app.use(BASE, broadcastRoutes)

// Triggers (platform JWT cookie auth)
app.use(BASE, triggerRoutes)

// Logs (API key)
app.use(BASE, logRoutes)

// Bootstrap — origin-based handshake, no API key required.
// MUST be mounted before the dynamic catch-all (which would otherwise
// claim /:projectId/bootstrap as a generic resource path).
app.use(BASE, bootstrapRoutes)

// Dynamic catch-all (API key or JWT)
// v2: PostgREST's native grammar. Mounted on its own base, so the v1 catch-all
// never sees these paths and cannot misread them as table CRUD.
app.use('/api/v2', v2Routes)

app.use(BASE, dynamicRoutes)

// ── Global error handler ───────────────────────────────────────────────────────
//
// Reachable at last. Express 4 does not await its handlers, so until every
// route was wrapped in `asyncRoute` an async rejection never arrived here - it
// became an unhandled rejection and Node terminated the process. This is where
// a dependency failure now becomes a 500 instead.
app.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  console.error('[Runtime Server] Unhandled error:', err?.message ?? 'unknown')

  // Once the headers are out there is no status left to set, and writing a JSON
  // body into a half-sent response corrupts it. The realtime SSE route commits
  // its headers with flushHeaders() and then streams for minutes, so a failure
  // after that point lands here with nothing sendable. Express's default
  // handler destroys the socket, which is the only correct answer.
  if (res.headersSent) return next(err)

  // A body the JSON parser could not read, or one over its limit: the caller's
  // to fix, and body-parser marks it so (its own 4xx status, `expose`). Answered
  // as a 500, a client's malformed JSON read as the platform failing, in the
  // response and in every error count (found by fuzzing the data API).
  if (err?.expose === true && Number.isInteger(err.status) && err.status >= 400 && err.status < 500) {
    // Over the limit says so and names it, as the web tier's own limit does
    // (middleware.ts): "could not be read" is what a malformed body gets, and a
    // caller could not tell a batch that was too big from one that was broken.
    if (err.type === 'entity.too.large') {
      const mb = Number(err.limit) / (1024 * 1024)
      res.status(413).json({
        error: Number.isFinite(mb) && mb > 0
          ? `Request body is larger than the ${mb} MB this endpoint accepts.`
          : 'Request body is larger than this endpoint accepts.',
        code: 'PAYLOAD_TOO_LARGE',
      })
      return
    }
    res.status(err.status).json({
      error: err.type === 'entity.parse.failed' ? 'The request body is not valid JSON.' : 'The request body could not be read.',
      code: 'BAD_REQUEST',
    })
    return
  }

  // The project's data is in a region this process has no connection to, or
  // its row names a region this build does not know. Nothing was read from
  // another region's database instead (lib/data-plane/regional.ts). Retryable
  // once the deployment is configured, so 503 rather than 500, with the code
  // an operator can search for and without the variable names.
  if (isRegionError(err)) {
    res.status(503).json({
      error: "This project's data region is not reachable from this server.",
      code: err.code,
    })
    return
  }

  // The region's copy of what authorizes the request was past its bound and
  // home could not be asked (lib/auth-projection/read.ts). Refused, never
  // served on stale authorization; retryable.
  if (isAuthorizationUnavailable(err)) {
    res.status(503).json({ error: 'This request could not be authorized right now. Try again shortly.', code: err.code })
    return
  }

  res.status(500).json({ error: 'Internal server error', code: 'INTERNAL_ERROR' })
})

export default app
