/**
 * Auth-surface rate limiting.
 *
 * IP + identifier (email) composite limits. The counters live in whichever
 * store the deployment declares — see lib/security/rate-limit-backend.ts — and
 * the policies below are the same numbers either way.
 *
 * ── This used to be per-process, and said so ────────────────────────────────
 *
 * The store was an in-memory Map, which is a real control on one process and
 * none across several: an attacker reaching N instances got N budgets, so the
 * effective limit was (limit x instances). That was bounded in practice, since
 * self-host runs one web process and the Cloud task ran desired_count = 1, but
 * neither fact was visible to the limiter and raising a replica count is a
 * capacity decision nobody would security-review.
 *
 * Two things now hold it:
 *
 *   - the deployment declares its instance count, and one that declares more
 *     than one without a shared store refuses to boot;
 *   - a shared Redis store exists, so declaring more than one is possible
 *     without weakening anything.
 *
 * ── consume() is async, and that is the point ───────────────────────────────
 *
 * It was synchronous, which is what made a shared store impossible to add
 * without touching every caller. Making it a Promise is the change that lets
 * the counter live somewhere other than this process's heap. Every call site
 * is already inside an async route handler, so each one gains one `await`.
 *
 * Returns a structured result. Routes 429 on `allowed === false` and put
 * `retryAfter` in the `Retry-After` header.
 */

import { getRateLimitBackend, type RateLimitResult } from './rate-limit-backend'
import { clientIpFromHeaders } from './client-ip'

export type { RateLimitResult }

/**
 * Consume one token from the bucket identified by `key`.
 * Returns whether the action is allowed and how long to wait if not.
 */
export async function consume(
  key: string,
  limit: number,
  windowMs: number,
): Promise<RateLimitResult> {
  if (limit <= 0 || windowMs <= 0) {
    // Misconfiguration — fail closed (deny). Better to deny than to silently
    // disable a security control because someone passed limit=0.
    //
    // Reported as `store_unavailable`, not `limit_exceeded`: nothing was
    // counted and the caller has done nothing wrong, so telling them they have
    // made too many attempts would be the same lie a store outage would tell.
    return {
      allowed: false,
      outcome: 'store_unavailable',
      remaining: 0,
      retryAfter: 60,
      resetAt: Date.now() + 60_000,
    }
  }
  return getRateLimitBackend().consume(key, limit, windowMs)
}

/**
 * Reset a key (e.g. on successful login — drop the failed-attempts counter).
 */
export async function reset(key: string): Promise<void> {
  await getRateLimitBackend().reset(key)
}

/**
 * Give back the one unit this caller's `consume` took, once the attempt turned
 * out not to be the thing the budget counts. See RateLimitBackend.refund.
 */
export async function refund(key: string): Promise<void> {
  await getRateLimitBackend().refund(key)
}

/**
 * The client address for a limit key: the rightmost X-Forwarded-For entry that
 * is not a trusted proxy (lib/security/client-ip.ts), never the leftmost, which
 * is whatever the client chose to send. Falls back to 'unknown', which still
 * works as a coarse bucket.
 */
export function clientIp(request: { headers: { get: (n: string) => string | null } }): string {
  return clientIpFromHeaders(request) ?? 'unknown'
}

// ── Preset policies — pick one per surface to keep things consistent ────────

export const AUTH_LIMITS = {
  // ── Signing up and signing in to Backenly itself ─────────────────────────
  //
  // A conference room, a classroom, an office or a mobile carrier puts
  // everyone behind one public address, and a budget keyed on the address
  // alone is shared by all of them. So none of these is sized for one person:
  // the guessing controls count failures, guessing one account's password is
  // the account lockout's job (five wrong passwords lock it for 30 minutes,
  // from whichever addresses they came), and the rest are ceilings sized for
  // a room. lib/security/platform-auth-limits.ts holds the keys and the order
  // the routes spend them in.
  //
  // Password sign-in, POST /api/auth/login: every attempt from one address,
  // and failed attempts from one address, as end-user sign-in counts them.
  login: {
    ip:         { limit: 300, windowMs: 15 * 60_000 },
    ipFailures: { limit: 30,  windowMs: 15 * 60_000 },
  },
  // Sign-up, POST /api/auth/register.
  signup: {
    // Every attempt from one address, counted before the captcha: a ceiling
    // on the captcha checks and password hashing one address can buy.
    ip:                 { limit: 300, windowMs: 60 * 60_000 },
    // Sign-ups that mail something (a code, or the note that the address
    // already has an account), from one address. Two hundred an hour when a
    // captcha was solved for each; the ten an hour it always was when no
    // captcha provider is configured.
    mailed:             { limit: 200, windowMs: 60 * 60_000 },
    mailedUnchallenged: { limit: 10,  windowMs: 60 * 60_000 },
  },
  // A fresh code for a sign-up already started, POST /api/auth/register/resend.
  // It mails only an address a sign-up above admitted, and each address at
  // most once a minute and five times an hour (emailCode.send).
  signupResend: { ip: { limit: 100, windowMs: 60 * 60_000 } },
  // Checking a sign-up code, POST /api/auth/register/verify: every check from
  // one address, and wrong or expired codes from one address across codes.
  // A code that proves the address gives its unit back. Each code also dies
  // after its own five wrong tries.
  signupCode: {
    ip:         { limit: 300, windowMs: 15 * 60_000 },
    ipFailures: { limit: 30,  windowMs: 15 * 60_000 },
  },
  // Google and GitHub sign-in callbacks and Google One Tap, per provider.
  // The state is signed and only a sign-in the provider completed gets
  // anywhere, so this is not a guessing control: it is a ceiling on the token
  // exchanges one address can start. An app's own users' provider callbacks are
  // held to it too, per project (server/routes/oauth.ts).
  oauthCallback: { ip: { limit: 300, windowMs: 15 * 60_000 } },
  // MCP dynamic client registration, POST /api/mcp/oauth/register. Each one
  // can cost a row. A room's agents register within minutes of each other,
  // since an MCP host registers before its first browser sign-in, so the
  // minute allows a burst; the hour holds the daily ceiling where five a
  // minute put it, 7,200.
  mcpRegistration: {
    minute: { limit: 60,  windowMs: 60_000 },
    hour:   { limit: 300, windowMs: 60 * 60_000 },
  },

  forgotPassword: { ip: { limit: 5, windowMs: 15 * 60_000 }, email: { limit: 3, windowMs: 60 * 60_000 } },
  resetPassword: { ip: { limit: 10, windowMs: 15 * 60_000 } },
  verifyEmail:   { ip: { limit: 20, windowMs: 60 * 60_000 } },
  twoFactor:     { ip: { limit: 10, windowMs: 15 * 60_000 } },
  // Emailed codes (lib/auth/email-code.ts). `send` is keyed on the address
  // before any lookup, so it answers the same whether or not an account
  // exists, and it is what stops a form being used to flood a stranger's
  // inbox. `verify` counts every check from one address across codes, for the
  // code checks that have no budget of their own (sign-up's is signupCode);
  // each code also dies after its own five wrong tries.
  emailCode: {
    send:   { cooldown: { limit: 1, windowMs: 60_000 }, email: { limit: 5, windowMs: 60 * 60_000 } },
    verify: { ip: { limit: 30, windowMs: 15 * 60_000 } },
  },

  // ── The END-USER auth surface, /api/v1/{projectId}/auth/* ────────────────
  //
  // These had no throttling of any kind. They are unauthenticated by design -
  // they are how a customer's own users sign in - but the platform's
  // /api/auth/login has IP brute-force protection and account lockout, and the
  // end-user equivalent had neither. That left credential stuffing against
  // every end user of every project unthrottled.
  //
  // Keyed per project as well as per IP, so one project under attack cannot
  // lock out sign-in for a different project sharing an egress address, and a
  // single IP cannot spend one global budget across every tenant.
  //
  // Sign-in counts FAILED attempts, not attempts. It used to spend 10 per 15
  // minutes on every request, successful ones included, per address and per
  // account. That is not a brute-force control, it is a cap on sign-ins: a
  // shop's shoppers behind one office, campus or mobile-carrier NAT shared ten
  // sign-ins between them, a frontend that signs in from its own server shared
  // ten across its whole user base, and a developer testing their own login
  // locked themselves out on the eleventh go. Guessing is made of failures, so
  // failures are what is budgeted (lib/security/end-user-signin-limit.ts).
  endUserSignin: {
    // Every attempt from one address, successful or not. Not the guessing
    // control (the two below are): a ceiling on how much password hashing one
    // address can buy. Supabase allows 150 password sign-ins per 5 minutes
    // per IP; this is lower and has no burst allowance on top.
    ip:              { limit: 300, windowMs: 15 * 60_000 },
    // Failed attempts from one address against any account in the project:
    // credential stuffing from a single source.
    ipFailures:      { limit: 30,  windowMs: 15 * 60_000 },
    // Failed attempts against one account from any address: guessing one
    // person's password. Ten, Auth0's default brute-force threshold.
    accountFailures: { limit: 10,  windowMs: 15 * 60_000 },
  },
  // Sign-up was 10 per hour per address, every attempt. A shop's launch from one
  // campus or office address, or a frontend signing users up from its own
  // server, was refused on the eleventh customer. But that limit was also the
  // only brake on sign-up's one oracle, "An account with this email already
  // exists", so it is split rather than simply raised
  // (lib/security/end-user-signup-limit.ts):
  endUserSignup: {
    // Every attempt from one address: accounts created, MAU and rows.
    ip:          { limit: 60, windowMs: 60 * 60_000 },
    // Answers that the address is already registered, from one address: the
    // existence oracle stays exactly as tight as it was.
    ipConflicts: { limit: 10, windowMs: 60 * 60_000 },
  },
  // Asking for a reset link, a verification link or a magic link, per address
  // of origin and per project; each has its own budget with these numbers. Using
  // a reset link (POST /auth/reset-password and the hosted reset form) has its
  // own too (endUserResetKey), so asking for links never uses up the tries to
  // use one.
  endUserRecover: { ip: { limit: 5,  windowMs: 15 * 60_000 } },
  // Emailed sign-in for an app's own users (lib/services/end-user-email-codes.ts):
  // the six-digit code request, and the per-address limit the email-link
  // request shares. Keyed per project, and on the address before any lookup,
  // so a limit answers the same whether or not the address has an account.
  endUserEmailSignIn: {
    // One email a minute and five an hour to one address, so the form cannot
    // flood a stranger's inbox.
    cooldown: { limit: 1,    windowMs: 60_000 },
    hourly:   { limit: 5,    windowMs: 60 * 60_000 },
    // Code requests from one address of origin, across addresses.
    ip:       { limit: 20,   windowMs: 60 * 60_000 },
    // Every code one project mails: a ceiling on what it can be made to mail. A
    // request that mails nothing gives its unit back (lib/services/end-user-email-codes.ts).
    project:  { limit: 1000, windowMs: 60 * 60_000 },
    // Verify attempts from one address of origin, across codes; each code also
    // dies after its own five wrong tries.
    verify:   { limit: 30,   windowMs: 60 * 60_000 },
  },
  // GET /auth/me, the signed-in user: no API key is needed, so the project
  // key's own rate limit never applies, and each call with a valid token reads
  // the project's database. An app asks it on page loads, often many users
  // behind one address, so the budget is a ceiling on hammering, not on use.
  endUserMe: { ip: { limit: 300, windowMs: 60_000 } },
} as const

/** The budget for using a reset link from one address, per project: both runtimes count it under this key. */
export function endUserResetKey(projectId: string, ip: string): string {
  return `v1:endUserReset:${projectId}:${ip}`
}

/**
 * Convenience: check both IP and identifier limits, deny if either trips.
 */
export async function consumeComposite(
  ipKey: string,
  ipPolicy: { limit: number; windowMs: number },
  identifierKey?: string,
  identifierPolicy?: { limit: number; windowMs: number },
): Promise<RateLimitResult> {
  const ipResult = await consume(ipKey, ipPolicy.limit, ipPolicy.windowMs)
  if (!ipResult.allowed) return ipResult
  if (identifierKey && identifierPolicy) {
    const idResult = await consume(identifierKey, identifierPolicy.limit, identifierPolicy.windowMs)
    if (!idResult.allowed) return idResult
  }
  return ipResult
}
