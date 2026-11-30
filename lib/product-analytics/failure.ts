/**
 * Why something failed, as analytics records it: a reason that compares across
 * forms (lib/product-analytics/events.ts FAILURE_REASONS) and the API's own
 * machine code when there was one. Never the error's message: messages can
 * quote what the person typed.
 */

import type { FailureReason } from './events'

export interface Failure {
  reason: FailureReason
  code?: string
}

const CODE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,47}$/

/** Codes Backenly's routes send, by what they mean, matched on the code's words. */
const BY_CODE: Array<[RegExp, FailureReason]> = [
  [/TOTP|2FA|SECOND_FACTOR|MFA/i, 'needs_second_factor'],
  [/VERIF|UNVERIFIED|CONFIRM_EMAIL/i, 'needs_verification'],
  [/TURNSTILE|CHALLENGE|CAPTCHA|BOT/i, 'challenge_failed'],
  [/RATE|TOO_MANY|THROTTL|SLOW_DOWN/i, 'rate_limited'],
  [/EXISTS|TAKEN|DUPLICATE|ALREADY|IN_USE/i, 'already_exists'],
  [/LIMIT|QUOTA|CAP_|_CAP|PLAN_REQUIRED|UPGRADE/i, 'limit_reached'],
  [/NOT_FOUND|UNKNOWN_|NO_SUCH/i, 'not_found'],
  [/INVALID|MALFORMED|REQUIRED|MISSING|TOO_(SHORT|LONG|WEAK)|WEAK|VALIDATION/i, 'invalid_input'],
  [/FORBIDDEN|DENIED|NOT_ALLOWED|BLOCKED|REJECTED|DISABLED|CLOSED|SUSPENDED|LOCKED|UNAUTHORI[SZ]ED/i, 'not_allowed'],
  [/UNAVAILABLE|SERVER|INTERNAL|TIMEOUT|FAILED/i, 'server'],
]

/** A reason for an HTTP status, when no code says more. */
export function reasonForStatus(status: number | null | undefined): FailureReason {
  if (!status) return 'unknown'
  if (status === 400 || status === 422) return 'invalid_input'
  if (status === 401 || status === 403) return 'not_allowed'
  if (status === 402) return 'limit_reached'
  if (status === 404) return 'not_found'
  if (status === 409) return 'already_exists'
  if (status === 429) return 'rate_limited'
  if (status >= 500) return 'server'
  return 'unknown'
}

/** A reason for a machine code, or null when the code says nothing recognisable. */
export function reasonForCode(code: string | null | undefined): FailureReason | null {
  if (!code) return null
  for (const [pattern, reason] of BY_CODE) if (pattern.test(code)) return reason
  return null
}

/**
 * The failure behind a thrown error: its `code` (LoginError, AuthRequestError
 * and most API helpers carry one) and `status` when present; a network failure
 * when fetch itself threw.
 */
export function failureOf(error: unknown, fallback: FailureReason = 'unknown'): Failure {
  const record = (error && typeof error === 'object' ? error : {}) as { code?: unknown; status?: unknown; name?: unknown }
  const code = typeof record.code === 'string' && CODE.test(record.code) ? record.code : undefined
  const status = typeof record.status === 'number' ? record.status : undefined
  // fetch rejects with a TypeError when the request never got an answer.
  if (!code && !status && error instanceof TypeError) return { reason: 'network' }
  const reason = reasonForCode(code) ?? (status ? reasonForStatus(status) : fallback)
  return code ? { reason, code } : { reason }
}
