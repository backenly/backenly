/**
 * SIGNING UP AND SIGNING IN TO BACKENLY FROM ONE SHARED ADDRESS
 * =============================================================
 *
 * Backenly's own sign-up, sign-in and MCP client registration are reached
 * from wherever people are: a conference room, a classroom, an office or a
 * mobile carrier, each of which puts everyone behind one public address. The
 * budgets on those routes were keyed on the address alone and sized for one
 * person, so a room shared one person's budget:
 *
 *   - sign-up allowed ten attempts an hour per address, counted before the
 *     captcha, so the eleventh person to sign up from a room was refused;
 *   - the sign-up code check allowed thirty checks per 15 minutes, right
 *     codes included;
 *   - password sign-in kept its own per-process counter: five attempts per
 *     address, cleared only by a successful sign-in from that address, so
 *     any five wrong passwords in a row (five people, one typo each) refused
 *     every sign-in from the room for up to 15 minutes, right passwords
 *     included. Being outside the shared limiter, it also stayed per process
 *     on a deployment that declared a shared store;
 *   - Google and GitHub sign-in allowed twenty per address per 15 minutes;
 *   - MCP dynamic client registration allowed five a minute, and every MCP
 *     host registers before its first browser sign-in.
 *
 * ── What each budget is now ─────────────────────────────────────────────────
 *
 * Guessing is made of failures, so the guessing controls count failures and
 * refund an attempt that succeeds, as end-user sign-in has since October
 * (lib/security/end-user-signin-limit.ts). Guessing one account's password is
 * the account lockout's job, which /api/auth/login keeps per account: five
 * wrong passwords lock it for 30 minutes from whichever addresses they came.
 * OWASP's Authentication Cheat Sheet asks for exactly that split (the failed
 * login counter belongs to the account, not to the source address, which an
 * attacker changes at will), and Auth0 likewise blocks a user and address
 * pair, not an address, and throttles an address on its own only at far
 * higher volumes.
 *
 * Everything else is a ceiling on work (password hashing, captcha checks,
 * token exchanges, rows), sized for a room rather than a person. The numbers
 * are in AUTH_LIMITS (lib/security/auth-rate-limit.ts); every key is here, so
 * a test can exhaust exactly the bucket a route spends.
 *
 * ── Spent first, refunded on success ────────────────────────────────────────
 *
 * A failure budget is consumed before the outcome is known and refunded once
 * the attempt succeeds, so a burst of concurrent guesses cannot all pass the
 * check before any of them is counted. It is a refund of the attempt's own
 * unit, never a reset: succeeding between guesses does not wipe the guesses.
 */

import { consume, refund, AUTH_LIMITS, type RateLimitResult } from './auth-rate-limit'

export const platformAuthKeys = {
  loginAttempts: (ip: string) => `login:ip:${ip}`,
  loginFailures: (ip: string) => `login:ipFailures:${ip}`,
  signupAttempts: (ip: string) => `signup:ip:${ip}`,
  signupMailed: (ip: string) => `signup:mailed:${ip}`,
  signupResend: (ip: string) => `email-code:resend:ip:${ip}`,
  signupCodeAttempts: (ip: string) => `signup-code:ip:${ip}`,
  signupCodeFailures: (ip: string) => `signup-code:ipFailures:${ip}`,
  mcpRegistrationMinute: (ip: string) => `mcp-register:${ip}`,
  mcpRegistrationHour: (ip: string) => `mcp-register:hour:${ip}`,
}

/** An attempt whose failure unit was spent before its outcome was known. */
export interface CountedAttempt {
  /** Why this attempt is refused, or null when it may go on. */
  denied: RateLimitResult | null
  /** It succeeded: give its unit back. Safe to call more than once. */
  succeeded(): Promise<void>
}

async function spendFailureUnit(
  key: string,
  policy: { limit: number; windowMs: number },
): Promise<CountedAttempt> {
  const result = await consume(key, policy.limit, policy.windowMs)
  if (!result.allowed) return { denied: result, succeeded: async () => {} }
  let refunded = false
  return {
    denied: null,
    async succeeded() {
      if (refunded) return
      refunded = true
      await refund(key)
    },
  }
}

// ── POST /api/auth/login ────────────────────────────────────────────────────

/** Count one request from `ip` against the every-attempt ceiling, before the body is read. */
export function admitLoginRequest(ip: string): Promise<RateLimitResult> {
  const { limit, windowMs } = AUTH_LIMITS.login.ip
  return consume(platformAuthKeys.loginAttempts(ip), limit, windowMs)
}

/**
 * Spend one unit of the address's failure budget for a sign-in attempt. The
 * route refunds it only once the sign-in is complete, the second factor
 * included, so knowing the password does not make guessing the authenticator
 * code free.
 */
export function admitLoginAttempt(ip: string): Promise<CountedAttempt> {
  return spendFailureUnit(platformAuthKeys.loginFailures(ip), AUTH_LIMITS.login.ipFailures)
}

// ── POST /api/auth/register and /api/auth/register/resend ──────────────────

/** Count one sign-up request from `ip`, before the captcha is checked. */
export function admitSignupRequest(ip: string): Promise<RateLimitResult> {
  const { limit, windowMs } = AUTH_LIMITS.signup.ip
  return consume(platformAuthKeys.signupAttempts(ip), limit, windowMs)
}

export interface SignupMail {
  denied: RateLimitResult | null
  /** Nothing was mailed after all (the address's own throttle, or delivery failed): give the unit back. */
  nothingSent(): Promise<void>
}

/**
 * Spend one unit of the address's mailing budget for a sign-up that passed
 * every check. `challenged` is whether a captcha was solved for it: without a
 * captcha provider the budget stays at the ten an hour it always was.
 */
export async function admitSignupMail(ip: string, challenged: boolean): Promise<SignupMail> {
  const { limit, windowMs } = challenged ? AUTH_LIMITS.signup.mailed : AUTH_LIMITS.signup.mailedUnchallenged
  const attempt = await spendFailureUnit(platformAuthKeys.signupMailed(ip), { limit, windowMs })
  return { denied: attempt.denied, nothingSent: attempt.succeeded }
}

/** Count one request for a fresh sign-up code from `ip`. */
export function admitSignupResend(ip: string): Promise<RateLimitResult> {
  const { limit, windowMs } = AUTH_LIMITS.signupResend.ip
  return consume(platformAuthKeys.signupResend(ip), limit, windowMs)
}

// ── POST /api/auth/register/verify ──────────────────────────────────────────

/** Count one sign-up code check from `ip` against the every-attempt ceiling. */
export function admitSignupCodeRequest(ip: string): Promise<RateLimitResult> {
  const { limit, windowMs } = AUTH_LIMITS.signupCode.ip
  return consume(platformAuthKeys.signupCodeAttempts(ip), limit, windowMs)
}

/** Spend one unit of the address's wrong-code budget; the route refunds it when the code proves the address. */
export function admitSignupCodeAttempt(ip: string): Promise<CountedAttempt> {
  return spendFailureUnit(platformAuthKeys.signupCodeFailures(ip), AUTH_LIMITS.signupCode.ipFailures)
}

// ── POST /api/mcp/oauth/register ────────────────────────────────────────────

/** Count one dynamic client registration from `ip` against the minute and the hour. */
export async function admitClientRegistration(ip: string): Promise<RateLimitResult> {
  const { minute, hour } = AUTH_LIMITS.mcpRegistration
  const burst = await consume(platformAuthKeys.mcpRegistrationMinute(ip), minute.limit, minute.windowMs)
  if (!burst.allowed) return burst
  return consume(platformAuthKeys.mcpRegistrationHour(ip), hour.limit, hour.windowMs)
}
