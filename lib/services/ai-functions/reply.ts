/**
 * What the caller of a function is sent.
 *
 * A function's log lines are the developer's. They are kept with the run,
 * where the console shows them, and sent back only to a service-role key; an
 * app's own key, and so an end user's browser, gets the function's answer
 * without them. They used to go to every caller.
 *
 * A route module (an http function) answers for itself at /fn/{name}: its
 * status, its body and its content type go out as it wrote them, except a type
 * a browser would show as a page or run as script, which goes out as
 * text/plain (lib/security/data-answers.ts). It was wrapped as
 * { success, name, result: { status, body, headers }, logs, durationMs }, so a
 * frontend reading the handler's own `error` found nothing and showed "Request
 * failed (400)".
 *
 * A run the function runner turned away is a 503, never the function's 500
 * (runnerRefusal).
 */

import { dataAnswerType } from '@/lib/security/data-answers'

/** A run the function runner turned away, as the HTTP surfaces answer it. */
export interface RunnerRefusal {
  status: 503
  code: 'FUNCTION_RUNNER_BUSY' | 'FUNCTION_RUNNER_UNAVAILABLE'
  error: string
  /** Seconds to wait before trying again, for a Retry-After header; only when busy. */
  retryAfter?: number
}

/**
 * The answer to a run the function runner turned away, or null when it ran.
 *
 * Neither refusal is the function's doing, so neither is its 500: the server
 * had no free function slot (FUNCTION_RUNNER_BUSY, with Retry-After), or this
 * deployment cannot run functions (FUNCTION_RUNNER_UNAVAILABLE). Both are 503,
 * which retry policies and monitors read as the service's state, not the
 * request's or the function's.
 */
export function runnerRefusal(result: { errorCode?: string; error?: string; retryAfterSeconds?: number }): RunnerRefusal | null {
  if (result.errorCode === 'RUNNER_BUSY') {
    return {
      status: 503,
      code: 'FUNCTION_RUNNER_BUSY',
      error: result.error || 'Too many functions are running on this server right now. Try again in a few seconds.',
      retryAfter: Math.max(1, Math.ceil(result.retryAfterSeconds ?? 5)),
    }
  }
  if (result.errorCode === 'RUNNER_UNAVAILABLE') {
    return { status: 503, code: 'FUNCTION_RUNNER_UNAVAILABLE', error: result.error || 'Functions cannot run on this server.' }
  }
  return null
}

/**
 * The status a completed run is answered with on POST /functions and
 * /functions/invoke: the one its handler chose, as at /fn/{name}, or 200 for a
 * plain function, which chooses none. They answered 200 whatever the handler
 * said, so a function that answered 401 or 503 reached its caller as a
 * success (#604). A status a response can't have is a 200.
 */
export function completedRunStatus(httpStatus: number | undefined): number {
  return typeof httpStatus === 'number' && Number.isInteger(httpStatus) && httpStatus >= 200 && httpStatus <= 599
    ? httpStatus
    : 200
}

/** Whether a response with this status may have a body: 204, 205 and 304 may not. */
export function statusHasBody(status: number): boolean {
  return status !== 204 && status !== 205 && status !== 304
}

/** The log lines this caller may be sent: all of them to a service-role key, none to anyone else. */
export function logsFor(logs: string[] | undefined, serviceRole: boolean): { logs?: string[] } {
  return serviceRole ? { logs: logs ?? [] } : {}
}

/** Standard response headers safe to pass through from a route module on Backenly's origin. */
const SAFE_ANSWER_HEADERS = new Set([
  'cache-control',
  'content-disposition',
  'etag',
  'last-modified',
  'vary',
  'retry-after',
  'link',
])

/**
 * Only http(s) absolute URLs and single-leading-slash relative paths are passed
 * through as Location; javascript:, data:, vbscript:, protocol-relative // and
 * control characters are dropped.
 */
function safeLocationHeader(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return null
  if (trimmed.startsWith('/')) return /^\/[\\/]/.test(trimmed) ? null : trimmed
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? trimmed : null
  } catch {
    return null
  }
}

/**
 * The headers of a route module's answer that are passed on: its content type
 * (through dataAnswerType in lib/security/data-answers.ts), safe standard
 * response metadata, and validated Location redirects. Set-Cookie, CSP,
 * X-Content-Type-Options, CORS and unlisted headers stay withheld because
 * /fn/{name} shares Backenly's origin.
 */
export function answerHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers ?? {})) {
    const lower = name.toLowerCase()
    if (typeof value !== 'string') continue
    if (lower === 'content-type') out[lower] = dataAnswerType(value)
    else if (lower === 'location') {
      const safe = safeLocationHeader(value)
      if (safe !== null) out[lower] = safe
    } else if (SAFE_ANSWER_HEADERS.has(lower)) out[lower] = value
  }
  return out
}
