/**
 * MCP guard — the shared pre-flight + post-flight wrapper every /api/mcp/*
 * route runs through.
 *
 * Why a single guard (and not a Next.js middleware): Next middleware runs on
 * the Edge, but we need Prisma + node-only crypto. A small handler-side
 * wrapper keeps the routes thin without losing Node features.
 *
 * Responsibilities:
 *
 *   1. Authenticate (delegates to `authenticateMcp`).
 *   1b. Refuse a paused project, before the rate limit is spent.
 *   1c. Stamp the project's activity clock (only once past 1b).
 *   2. Per-key rate limit — ApiKey.rateLimit / rateLimitWindow. Sliding
 *      window using the existing `requestCount` + `resetAt` columns. Prevents
 *      a runaway host-LLM loop from DOSing the brain.
 *   3. Post-call usage log — write an ApiKeyUsage row so the dashboard can
 *      show per-key activity AND so we can debug misbehaving hosts.
 *   4. Audit log on every MUTATION through MCP. Reads are excluded — they'd
 *      flood the audit trail with low-signal noise.
 *
 * There is no plan quota step. An MCP call from a coding agent is not an API
 * request: it is never capped and never counted toward the account's API
 * requests. Tools that run a model are gated by AI credits where they run.
 */

import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { quotesKeptHere } from '@/lib/data-plane/residency'
import { withholdSecrets } from '@/lib/mcp/withhold-secrets'
import {
  authenticateMcp,
  mcpAuthFailureResponse,
  type McpAuthResult,
} from './auth'
import {
  getProjectServingState,
  pausedAnswer,
  pausedMessage,
  pausedDetails,
} from '@/lib/projects/serving-state'
import { touchProjectActivity } from '@/lib/projects/activity'

export interface McpGuardAuth {
  keyId: string
  projectId: string
  userId: string
  scope: string
  /** Key was issued read-only. Every mutating route MUST call `refuseIfReadOnly`. */
  readOnly: boolean
  /** An OAuth connection approved on the consent screen, or an MCP key (lib/mcp/auth.ts). */
  via?: 'oauth' | 'key'
}

/**
 * Guard result: when `response` is set, the route MUST return it (auth failed
 * / project paused / rate limited). Otherwise `auth` is populated and the
 * route may proceed.
 *
 * We use plain optional fields rather than a discriminated union so the
 * Next.js strict TS build narrows reliably without needing helper predicates.
 */
export interface McpGuardResult {
  response: NextResponse | null
  auth: McpGuardAuth | null
}

/** Pre-flight: auth + pause check + rate limit. Returns either a green-light or an HTTP response. */
export async function mcpGuard(request: NextRequest): Promise<McpGuardResult> {
  const auth = await authenticateMcp(request)
  const failure = mcpAuthFailureResponse(auth)
  if (failure) return { response: failure, auth: null }

  // A paused project, refused BEFORE rate limiting so a call that cannot run
  // does not spend the key's window. The agent gets a stable code and the
  // place to resume, rather than a tool failure that reads like a bug in its
  // own request.
  const serving = await getProjectServingState(auth.projectId!)
  if (serving.kind === 'paused') {
    const paused = pausedAnswer(serving.reason)
    return {
      auth: null,
      response: NextResponse.json(
        {
          ok: false,
          error: pausedMessage(serving.reason),
          code: paused.code,
          ...pausedDetails(auth.projectId!, serving),
        },
        { status: paused.status },
      ),
    }
  }

  // The owner's agent operating the backend is real use. Stamped after the
  // pause check, so a refused call never moves the clock, and before the rate
  // limit, because a rate-limited agent is still someone using this project.
  void touchProjectActivity(auth.projectId!)

  // Per-key sliding-window rate limit. Uses the existing requestCount +
  // resetAt columns on ApiKey. We do NOT block on a transactional contention
  // — if the increment races with another request, both go through. We are
  // protecting against runaway loops, not adversarial floods.
  const rate = await checkRateLimit(auth.keyId!)
  if (!rate.allowed) {
    return {
      auth: null,
      response: NextResponse.json(
        {
          ok: false,
          error: `Rate limit exceeded: ${rate.used}/${rate.limit} requests in the current window. Resets at ${rate.resetAt.toISOString()}.`,
          code: 'RATE_LIMITED',
          limit: rate.limit,
          used: rate.used,
          resetAt: rate.resetAt.toISOString(),
        },
        {
          status: 429,
          headers: {
            'retry-after': String(Math.max(1, Math.ceil((rate.resetAt.getTime() - Date.now()) / 1000))),
            'x-ratelimit-limit': String(rate.limit),
            'x-ratelimit-remaining': String(Math.max(0, rate.limit - rate.used)),
            'x-ratelimit-reset': rate.resetAt.toISOString(),
          },
        },
      ),
    }
  }

  return {
    response: null,
    auth: {
      keyId: auth.keyId!,
      projectId: auth.projectId!,
      userId: auth.userId!,
      scope: auth.scope ?? 'mcp',
      readOnly: auth.readOnly === true,
      ...(auth.via ? { via: auth.via } : {}),
    },
  }
}

/**
 * Refuse a mutating call made with a read-only key.
 *
 * Returns the response to send, or null when the caller may proceed. Lives here
 * rather than in each route so the two transports cannot disagree about what
 * "read-only" means: stdio reaches /api/mcp/db/* directly and the remote
 * transport reaches /api/mcp/tool, and both land on this one predicate.
 *
 * 403 rather than 401: the key is valid and the caller should not retry with a
 * different credential unless a human deliberately issues one. `code` is the
 * stable slug the stdio server surfaces to the agent.
 */
export function refuseIfReadOnly(
  auth: McpGuardAuth,
  toolName: string,
): NextResponse | null {
  if (!auth.readOnly) return null
  // An OAuth connection is read-only because the person left "Read-only access"
  // ticked on the consent screen, its default. It is widened by connecting
  // again with the box unticked, not by issuing a key.
  const oauth = auth.via === 'oauth'
  return NextResponse.json(
    {
      ok: false,
      code: 'READ_ONLY_KEY',
      error:
        `${oauth ? 'This connection was approved with read-only access' : 'This MCP key is read-only'}, ` +
        `so "${toolName}" was refused before it ran. Nothing was changed.`,
      hint: oauth
        ? 'Reads still work — use run_query for SQL and read_backend_state for structure. To make changes, a ' +
          'project admin ends this connection under the project → Connect → Agents, then connects the MCP host ' +
          'again and unticks "Read-only access" on the consent screen. An agent cannot widen its own access.'
        : 'Reads still work — use run_query for SQL and read_backend_state for structure. ' +
          'To make changes, a human must issue a read-write MCP key from ' +
          'the Backenly dashboard under the project → Connect → Agents. An agent cannot upgrade its own key.',
    },
    { status: 403 },
  )
}

interface RateCheckResult {
  allowed: boolean
  used: number
  limit: number
  resetAt: Date
}

async function checkRateLimit(keyId: string): Promise<RateCheckResult> {
  try {
    const key = await prisma.apiKey.findUnique({
      where: { id: keyId },
      select: { rateLimit: true, rateLimitWindow: true, requestCount: true, resetAt: true },
    })
    if (!key) return { allowed: true, used: 0, limit: 0, resetAt: new Date() }

    const limit = key.rateLimit || 600
    const windowSec = key.rateLimitWindow || 60
    const now = new Date()

    const expired = !key.resetAt || key.resetAt < now
    if (expired) {
      const nextReset = new Date(now.getTime() + windowSec * 1000)
      // history: usage bookkeeping (last used, rate-limit window), not configuration
      await prisma.apiKey.update({
        where: { id: keyId },
        data: { requestCount: 1, resetAt: nextReset },
      })
      return { allowed: true, used: 1, limit, resetAt: nextReset }
    }

    if (key.requestCount >= limit) {
      return { allowed: false, used: key.requestCount, limit, resetAt: key.resetAt! }
    }

    // history: usage bookkeeping (last used, rate-limit window), not configuration
    await prisma.apiKey.update({
      where: { id: keyId },
      data: { requestCount: { increment: 1 } },
    })
    return { allowed: true, used: key.requestCount + 1, limit, resetAt: key.resetAt! }
  } catch {
    // Fail-open. A bug in rate limiting must not take down a customer's host.
    return { allowed: true, used: 0, limit: 0, resetAt: new Date() }
  }
}

export interface McpCallContext {
  keyId: string
  projectId: string
  userId: string
  endpoint: string
  startedAt: number
}

/**
 * Post-flight: write usage log + (for mutations) audit log. Fire-and-forget —
 * never block the response on telemetry writes.
 *
 * Both rows keep a slice of the summary, and a summary can carry a credential
 * the tool just handed the agent (a new API key, a rotated signing secret), so
 * it is stored with those withheld. Pass the tool's `data` so values it names
 * are withheld too; it is read here and never stored.
 *
 * A project kept in another region gets no summary and no error message: both
 * can quote its rows (lib/data-plane/residency.ts). The tool, status, timing
 * and an error that is a code (READ_ONLY_KEY, MIGRATION_FAILED), which quotes
 * nothing, are still recorded.
 */
export function recordMcpCall(
  ctx: McpCallContext,
  result: {
    statusCode: number
    tool?: string
    mutation?: boolean
    summary?: string
    error?: string
    data?: unknown
  },
): void {
  const responseTime = Date.now() - ctx.startedAt
  quotesKeptHere(ctx.projectId)
    .then((quote) => writeMcpCallRows(ctx, result, responseTime, quote))
    .catch(() => {})
}

/** An error code (BAD_BODY, MIGRATION_FAILED): a name the platform chose, never a message about data. */
const ERROR_CODE = /^[A-Z][A-Z0-9_]{1,63}$/

function writeMcpCallRows(
  ctx: McpCallContext,
  result: Parameters<typeof recordMcpCall>[1],
  responseTime: number,
  quote: boolean,
): void {
  const summary = !quote || result.summary === undefined ? undefined : withholdSecrets(result.summary, result.data)
  const error =
    result.error === undefined ? undefined
      : quote ? withholdSecrets(result.error, result.data)
        : ERROR_CODE.test(result.error) ? result.error : undefined

  prisma.apiKeyUsage
    .create({
      data: {
        apiKeyId: ctx.keyId,
        endpoint: ctx.endpoint,
        method: 'POST',
        statusCode: result.statusCode,
        responseTime,
        metadata: {
          tool: result.tool,
          mutation: !!result.mutation,
          summary: summary?.slice(0, 200),
          error: error?.slice(0, 200),
        },
      },
    })
    .catch(() => {})

  if (result.mutation && result.statusCode >= 200 && result.statusCode < 300) {
    prisma.auditLog
      .create({
        data: {
          projectId: ctx.projectId,
          userId: ctx.userId,
          action: 'MCP_TOOL_CALL',
          type: 'mcp',
          details: JSON.stringify({
            tool: result.tool,
            endpoint: ctx.endpoint,
            summary: summary?.slice(0, 240),
            ms: responseTime,
            at: new Date().toISOString(),
          }),
          timestamp: new Date(),
        },
      })
      .catch(() => {})
  }
}
