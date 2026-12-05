/**
 * Per-user limits on the AI routes.
 *
 * Counted in the deployment's rate-limit store (lib/security/auth-rate-limit
 * `consume()`, lib/security/rate-limit-backend.ts: a shared Redis where the
 * deployment runs more than one instance, this process's memory where it runs
 * one), as every other limit is.
 *
 * Each allowed request used to be written as an ApiRequestLog row under the
 * route's path, so every instance counted the same requests. That table is the
 * project's own traffic: Monitoring, Logs and `backenly logs` read it, so every
 * question to the dashboard assistant showed there as "POST /api/ai/chat ->
 * 200" wherever a reader did not leave /api/ paths out.
 */

import { consume } from '@/lib/security/auth-rate-limit'

// ---------------------------------------------------------------------------
// AI Route Rate Limiter
//
// AI endpoints call a model and are the most expensive calls in the system.
// Limits fire before any model call.
// ---------------------------------------------------------------------------

const AI_WINDOW_MS = 60_000 // 1-minute window

// Limits per user per minute
const AI_CHAT_LIMIT          = 20  // chat route   — model inference + DB reads
const AGENT_EXECUTION_LIMIT  = 10  // autonomous agent: schema writes + integrations
const SCHEMA_WRITE_LIMIT     = 15  // table/column mutations
const INTEGRATION_SETUP_LIMIT = 5  // integration executor calls (expensive, has side-effects)

async function windowCheck(userId: string, route: string, limit: number): Promise<RateLimitResult> {
  const result = await consume(`ai-route:${route}:${userId}`, limit, AI_WINDOW_MS)
  if (result.outcome === 'store_unavailable') {
    // Fail open, as this limiter always has: a store outage must not stop the assistant.
    console.error('[AI Rate Limit] the rate-limit store is unavailable; failing open')
    return { allowed: true, limit, remaining: limit, resetAt: Date.now() + AI_WINDOW_MS }
  }
  if (!result.allowed) {
    return { allowed: false, limit, remaining: 0, resetAt: result.resetAt, retryAfter: result.retryAfter }
  }
  return { allowed: true, limit, remaining: result.remaining, resetAt: result.resetAt }
}

/**
 * Rate-limit the AI chat endpoint by userId.
 * Async — await it before any model call. `projectId` is the project asked
 * about; the limit is the person's, across projects.
 */
export async function enforceAiChatRateLimit(userId: string, projectId: string): Promise<RateLimitResult> {
  if (process.env.NODE_ENV === 'test' || process.env.ENGINE_MODE === 'integration') {
    return { allowed: true, limit: AI_CHAT_LIMIT, remaining: AI_CHAT_LIMIT, resetAt: Date.now() + AI_WINDOW_MS }
  }
  return windowCheck(userId, '/api/ai/chat', AI_CHAT_LIMIT)
}

/**
 * Rate-limit autonomous agent execution actions (schema writes, integrations).
 * Stricter than chat — these mutate the database.
 */
export async function enforceAgentExecutionRateLimit(userId: string, projectId: string): Promise<RateLimitResult> {
  if (process.env.NODE_ENV === 'test' || process.env.ENGINE_MODE === 'integration') {
    return { allowed: true, limit: AGENT_EXECUTION_LIMIT, remaining: AGENT_EXECUTION_LIMIT, resetAt: Date.now() + AI_WINDOW_MS }
  }
  return windowCheck(userId, '/api/ai/agent', AGENT_EXECUTION_LIMIT)
}

/**
 * Rate-limit integration executor calls (Stripe, auth, email, etc.).
 * Most expensive: external API calls + DB mutations.
 */
export async function enforceIntegrationRateLimit(userId: string, projectId: string): Promise<RateLimitResult> {
  if (process.env.NODE_ENV === 'test' || process.env.ENGINE_MODE === 'integration') {
    return { allowed: true, limit: INTEGRATION_SETUP_LIMIT, remaining: INTEGRATION_SETUP_LIMIT, resetAt: Date.now() + AI_WINDOW_MS }
  }
  return windowCheck(userId, '/api/ai/integration', INTEGRATION_SETUP_LIMIT)
}

/**
 * Rate-limit raw schema write operations.
 */
export async function enforceSchemaWriteRateLimit(userId: string, projectId: string): Promise<RateLimitResult> {
  if (process.env.NODE_ENV === 'test' || process.env.ENGINE_MODE === 'integration') {
    return { allowed: true, limit: SCHEMA_WRITE_LIMIT, remaining: SCHEMA_WRITE_LIMIT, resetAt: Date.now() + AI_WINDOW_MS }
  }
  return windowCheck(userId, '/api/ai/schema', SCHEMA_WRITE_LIMIT)
}

interface RateLimitResult {
  allowed: boolean
  limit: number
  remaining: number
  resetAt: number
  retryAfter?: number
}

// enforceApiDefinitionRateLimit was removed on 2026-07-21. It had zero callers
// for its entire life. Rate limiting is enforced per API KEY
// (enforceRateLimitByKeyId in server/lib/auth.ts) on both /api/v1 and /api/v2 —
// there is no per-ApiDefinition enforcement point, and under PostgREST there
// cannot be one, because the API is the schema and no per-endpoint record sits
// in the request path. Keeping the function alive made a whole detector look
// legitimate: see the note on the deleted detectMissingRateLimits.

/**
 * Get Rate Limit Headers
 * 
 * Standard headers for rate limit info
 */
export function getRateLimitHeaders(result: RateLimitResult): Record<string, string> {
  const headers: Record<string, string> = {
    'X-RateLimit-Limit': String(result.limit),
    'X-RateLimit-Remaining': String(result.remaining),
    'X-RateLimit-Reset': String(Math.floor(result.resetAt / 1000)),
  }

  if (result.retryAfter) {
    headers['Retry-After'] = String(result.retryAfter)
  }

  return headers
}
