/**
 * HTTP client for backenly.com.
 *
 * Uses native `fetch` (Node 20+, which the MCP SDK requires). Adds `x-api-key` + `x-correlation-id` on
 * every request. Retries idempotent failures (HTTP 5xx, network) with
 * exponential backoff. Surfaces typed errors so the MCP host can show them
 * usefully to the LLM.
 *
 * Retry strategy:
 *   - GET requests retry on network errors and any 5xx.
 *   - POST requests NEVER auto-retry. A 504 means the gateway stopped
 *     waiting, not that the server stopped working: backend_chat keeps
 *     applying changes for up to 90 s, and a resent body launches a second
 *     run on the same project (duplicate tables, triggers, migrations). A
 *     network error on a POST is equally ambiguous — the connection can die
 *     after the request was delivered. The error is surfaced with its status
 *     and detail so the agent can read state and decide; the remote transport
 *     and the CLI already behave this way.
 *   - 3 attempts max, 250ms / 1s / 3s delays (with jitter).
 */

import { randomUUID } from 'crypto'
import type { Config } from './config.js'

const MAX_ATTEMPTS = 3
const RETRY_DELAYS_MS = [250, 1_000, 3_000]

/**
 * A failed request to backenly.com. Carries the HTTP `status` (undefined for a
 * network-layer failure) so callers can branch WITHOUT parsing the message —
 * the boot path needs to tell a definitively-wrong key (401/403, fatal) from a
 * transient outage (retry / degrade), and prose is the wrong thing to switch on.
 */
export class BackenlyHttpError extends Error {
  /** HTTP status, or undefined when the request never reached a response (DNS, TLS, reset). */
  readonly status?: number
  /** Machine code from the JSON body (`{ code }`), when the server sent one. */
  readonly code?: string
  /**
   * What the server managed to do before it failed — `partialEvents` from a
   * brain run, or any other diagnostic the body carried.
   *
   * This used to be dropped on the floor. The server sends a full account of a
   * failed brain run (which tools ran, which failed, how far it got) and the
   * client reduced the whole thing to one sentence, so an agent debugging a
   * failure had strictly less information than the server had already given it.
   */
  readonly detail?: unknown

  /**
   * The server's JSON body, when it sent one. A tool call hands this to the
   * agent as the result, so a refusal carries its own `code`, `hint` and
   * `applied` rather than the sentence this error's message makes of them.
   */
  readonly body?: Record<string, unknown>

  constructor(message: string, opts: { status?: number; code?: string; detail?: unknown; body?: Record<string, unknown> } = {}) {
    super(message)
    this.name = 'BackenlyHttpError'
    this.status = opts.status
    this.code = opts.code
    this.detail = opts.detail
    this.body = opts.body
  }

  /** True when the server authenticated us and said no — a bad or wrong-scope key. */
  get isAuthFailure(): boolean {
    return this.status === 401 || this.status === 403
  }
}

/** A tool as the manifest lists it. */
export interface ManifestTool {
  name: string
  tier?: string
  description: string
  inputSchema: Record<string, unknown>
  /** MCP ToolAnnotations; absent from an older server. */
  annotations?: {
    title?: string
    readOnlyHint?: boolean
    destructiveHint?: boolean
    idempotentHint?: boolean
    openWorldHint?: boolean
  }
}

/** A resource as the manifest lists it: `tool` is the read it delegates to. */
export interface ManifestResource {
  uri: string
  name: string
  description: string
  mimeType: string
  tool: string
}

/**
 * GET /api/mcp/manifest. `instructions` and `resources` arrived with manifest
 * 1.1.0; an older server omits them and the package serves its own.
 */
export interface Manifest {
  ok: boolean
  server: { name: string; version: string; projectId: string }
  tools: ManifestTool[]
  instructions?: string
  resources?: ManifestResource[]
}

export class BackenlyClient {
  constructor(private cfg: Config) {}

  private async request<T = unknown>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<T> {
    const url = `${this.cfg.endpoint}${path}`
    const correlationId = randomUUID()

    let lastError: Error | null = null

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const init: RequestInit = {
        method,
        headers: {
          'x-api-key': this.cfg.apiKey,
          'x-correlation-id': correlationId,
          'content-type': 'application/json',
          'user-agent': `@backenly/mcp-server (attempt ${attempt + 1}/${MAX_ATTEMPTS})`,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }

      let response: Response
      try {
        response = await fetch(url, init)
      } catch (err) {
        // Network-layer error — retryable. No status: the request never got a
        // response, so callers must treat this as transient, not auth-fatal.
        lastError = new BackenlyHttpError(
          `Could not reach Backenly at ${this.cfg.endpoint}: ${err instanceof Error ? err.message : String(err)}`,
          { code: 'NETWORK' },
        )
        // Only GETs retry here: a POST's connection can die AFTER the request
        // was delivered, and the mutation may be running to completion
        // server-side. Resending it is how one long backend_chat became three.
        if (method === 'GET' && attempt < MAX_ATTEMPTS - 1) {
          await sleep(jitter(RETRY_DELAYS_MS[attempt]))
          continue
        }
        throw lastError
      }

      const text = await response.text()
      let parsed: any = null
      try { parsed = text ? JSON.parse(text) : null } catch { /* keep parsed=null */ }

      if (response.ok) {
        return (parsed ?? {}) as T
      }

      // Decide whether to retry. GET → any 5xx is fair game. POST → never:
      // a 502/503/504 is the gateway giving up on a request the server may
      // still be executing (the brain runs up to 90 s), so a resend
      // double-executes the mutation.
      // A paused project answers 503 but will keep answering it until a person
      // resumes the project, so retrying only delays telling the agent why. A
      // deleted one answers 410 PROJECT_DELETED, which is not retried either.
      const paused = parsed?.code === 'PROJECT_PAUSED'
      const deleted = parsed?.code === 'PROJECT_DELETED'
      const retryable =
        !paused &&
        attempt < MAX_ATTEMPTS - 1 &&
        method === 'GET' && response.status >= 500 && response.status < 600

      // `summary` is read too. The tool endpoint used to report a failure's
      // reason ONLY in `summary`, so reading just error/message produced
      // "HTTP 400 from /api/mcp/tool (TOOL_ERROR)" while the actual reason sat
      // unread in the same body. Both ends are fixed; this half also protects
      // against any future handler that picks a different field.
      const errorMsg = (parsed && (parsed.error || parsed.message || parsed.summary)) ||
        `HTTP ${response.status} from ${path}`
      const codeSuffix = parsed?.code ? ` (${parsed.code})` : ''
      // Where to send the user, so the agent can say it rather than guess.
      const resumeSuffix =
        typeof parsed?.resumeUrl !== 'string'
          ? ''
          : paused
            ? ` The project owner can resume it at ${parsed.resumeUrl}.`
            : deleted
              ? ` The project owner can restore it at ${parsed.resumeUrl}.`
              : ''
      // Carry the server's own account of the failure through instead of
      // reducing it to one sentence — see BackenlyHttpError.detail.
      const trail = parsed?.partialEvents ?? parsed?.events ?? parsed?.applied ?? null
      lastError = new BackenlyHttpError(`${errorMsg}${codeSuffix}${resumeSuffix}`, {
        status: response.status,
        code: typeof parsed?.code === 'string' ? parsed.code : undefined,
        detail: Array.isArray(trail) && trail.length > 0 ? trail.slice(-25) : undefined,
        body: parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined,
      })

      if (retryable) {
        const retryAfter = parseRetryAfter(response.headers.get('retry-after'))
        const delay = retryAfter ?? jitter(RETRY_DELAYS_MS[attempt])
        await sleep(delay)
        continue
      }

      throw lastError
    }

    throw lastError ?? new Error('Request failed after retries.')
  }

  // ── Endpoints ────────────────────────────────────────────────────────────
  health() {
    return this.request<{ ok: boolean; projectId: string; project: { id: string; name: string } | null; toolCount: number }>(
      'GET',
      '/api/mcp/health',
    )
  }

  manifest() {
    return this.request<Manifest>('GET', '/api/mcp/manifest')
  }

  callTool(tool: string, args: Record<string, unknown>) {
    return this.request<{
      ok: boolean
      summary?: string
      data?: unknown
      error?: string
      needsUser?: boolean
    }>('POST', '/api/mcp/tool', { tool, args })
  }

  chat(message: string) {
    return this.request<{
      ok: boolean
      summary?: string
      needsUser?: boolean
      iterations?: number
      toolsRun?: string[]
      events?: Array<{ type: string; [k: string]: any }>
      error?: string
      /**
       * Fields the route sends that this type used to omit — so they were dropped
       * before `dispatch` could forward them, and the escalation id survived only
       * as prose inside `summary`.
       *
       *   status       'awaiting_approval' when the request was parked for human review
       *   approval     { id, status, poll, note } — the id to poll with check_approval
       *   code         stable failure slug (RATE_LIMITED, BRAIN_TIMEOUT, …)
       *   retryable    whether an identical retry is worth making
       *   applied      mutations that DID land, even on failure
       */
      status?: string
      approval?: { id: string; status: string; poll: string; note: string } | null
      code?: string
      retryable?: boolean
      retryAfterMs?: number
      partial?: boolean
      applied?: string[]
      /**
       * Did a verification pass actually run against the live catalog?
       *
       * The brain holds back a verification reserve and stops taking new steps
       * while it remains, so a partial result now normally arrives VERIFIED. The
       * transport's hard wall clock is the one path that cannot be, and it says
       * `verified: false`. An agent must be able to tell those apart without
       * reading prose — "reported the applied changes directly" gave it no way to.
       */
      verified?: boolean
      verifyWith?: string | string[]
    }>('POST', '/api/mcp/chat', { message })
  }

  dbQuery(args: Record<string, unknown>)  { return this.request<{ ok: boolean; rows?: any[]; count?: number; error?: string }>('POST', '/api/mcp/db/query', args) }
  dbInsert(args: Record<string, unknown>) { return this.request<{ ok: boolean; row?: any; error?: string }>('POST', '/api/mcp/db/insert', args) }
  dbUpdate(args: Record<string, unknown>) { return this.request<{ ok: boolean; updated?: number; rows?: any[]; error?: string }>('POST', '/api/mcp/db/update', args) }
  dbDelete(args: Record<string, unknown>) { return this.request<{ ok: boolean; deleted?: number; error?: string }>('POST', '/api/mcp/db/delete', args) }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

// Add ±30% jitter so retries from many clients don't synchronise.
function jitter(ms: number): number {
  return Math.round(ms * (0.7 + Math.random() * 0.6))
}

function parseRetryAfter(header: string | null): number | null {
  if (!header) return null
  const asNum = Number(header)
  if (Number.isFinite(asNum) && asNum >= 0) return Math.min(asNum * 1000, 30_000)
  const asDate = Date.parse(header)
  if (Number.isFinite(asDate)) {
    const delta = asDate - Date.now()
    return delta > 0 ? Math.min(delta, 30_000) : 0
  }
  return null
}
