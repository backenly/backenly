/**
 * BACKENLY'S OWN SIGN-UP AND SIGN-IN, FOR A ROOM BEHIND ONE ADDRESS
 * ================================================================
 * The budgets in lib/security/platform-auth-limits.ts, on the limiter the
 * routes use. The routes themselves are driven end to end, sixty people from
 * one address, in __tests__/auth/shared-address-room.test.ts; this holds the
 * shape of the policy and the refund rule, and runs on every push.
 */

import { AUTH_LIMITS, consume } from '@/lib/security/auth-rate-limit'
import {
  admitClientRegistration,
  admitLoginAttempt,
  admitLoginRequest,
  admitSignupCodeAttempt,
  admitSignupMail,
  platformAuthKeys,
} from '@/lib/security/platform-auth-limits'

/** A fresh address per case, so no case spends another's budget. */
let n = 0
const address = () => `198.51.100.${(n = (n % 250) + 1)}:${Math.random().toString(36).slice(2)}`

describe('the policy', () => {
  it('counts every attempt against ceilings well above what a room spends, and failures against the guessing budgets', () => {
    // A room of a hundred, with retries, stays far inside every ceiling.
    expect(AUTH_LIMITS.login.ip.limit).toBeGreaterThanOrEqual(200)
    expect(AUTH_LIMITS.signup.ip.limit).toBeGreaterThanOrEqual(200)
    expect(AUTH_LIMITS.signupCode.ip.limit).toBeGreaterThanOrEqual(200)
    expect(AUTH_LIMITS.oauthCallback.ip.limit).toBeGreaterThanOrEqual(200)
    // A ceiling that sat near a failure budget would quietly become one again.
    expect(AUTH_LIMITS.login.ip.limit).toBeGreaterThan(AUTH_LIMITS.login.ipFailures.limit * 5)
    expect(AUTH_LIMITS.signupCode.ip.limit).toBeGreaterThan(AUTH_LIMITS.signupCode.ipFailures.limit * 5)
  })

  it('keeps sign-up mail at ten an hour per address when no captcha proved the sign-up', () => {
    expect(AUTH_LIMITS.signup.mailedUnchallenged).toEqual({ limit: 10, windowMs: 60 * 60_000 })
    expect(AUTH_LIMITS.signup.mailed.limit).toBeGreaterThanOrEqual(100)
  })

  it("keeps client registration's daily ceiling where five a minute put it", () => {
    const { minute, hour } = AUTH_LIMITS.mcpRegistration
    expect(minute.limit).toBeGreaterThanOrEqual(60)
    expect(hour.limit * (24 * 60 * 60_000) / hour.windowMs).toBe(5 * 60 * 24)
  })

  it('leaves the budgets Backenly Cloud enterprise sign-in counts against unchanged', () => {
    expect(AUTH_LIMITS.emailCode.verify.ip).toEqual({ limit: 30, windowMs: 15 * 60_000 })
    expect(AUTH_LIMITS.forgotPassword.ip).toEqual({ limit: 5, windowMs: 15 * 60_000 })
    expect(AUTH_LIMITS.resetPassword.ip).toEqual({ limit: 10, windowMs: 15 * 60_000 })
  })
})

describe('sign-in from one address', () => {
  it('admits every sign-in of a room that gets its password right', async () => {
    const ip = address()
    for (let i = 0; i < AUTH_LIMITS.login.ipFailures.limit * 4; i++) {
      expect((await admitLoginRequest(ip)).allowed).toBe(true)
      const attempt = await admitLoginAttempt(ip)
      expect(attempt.denied).toBeNull()
      await attempt.succeeded()
    }
  })

  it('refuses the address once its failures are used up, whatever the next password', async () => {
    const ip = address()
    for (let i = 0; i < AUTH_LIMITS.login.ipFailures.limit; i++) {
      expect((await admitLoginAttempt(ip)).denied).toBeNull()
    }
    const next = await admitLoginAttempt(ip)
    expect(next.denied).toMatchObject({ allowed: false, outcome: 'limit_exceeded' })
    expect(next.denied!.retryAfter).toBeGreaterThan(0)
  })

  it('gives back only the attempt’s own unit: signing in between guesses does not wipe them', async () => {
    const ip = address()
    for (let i = 0; i < AUTH_LIMITS.login.ipFailures.limit - 1; i++) await admitLoginAttempt(ip)
    const right = await admitLoginAttempt(ip)
    await right.succeeded()
    await right.succeeded() // twice is still one unit
    expect((await admitLoginAttempt(ip)).denied).toBeNull() // the last unit
    expect((await admitLoginAttempt(ip)).denied).not.toBeNull()
  })
})

describe('sign-up mail and code checks from one address', () => {
  it('allows ten mailed sign-ups an hour without a captcha and two hundred with one', async () => {
    const plain = address()
    for (let i = 0; i < 10; i++) expect((await admitSignupMail(plain, false)).denied).toBeNull()
    expect((await admitSignupMail(plain, false)).denied).not.toBeNull()

    const solved = address()
    for (let i = 0; i < AUTH_LIMITS.signup.mailed.limit; i++) expect((await admitSignupMail(solved, true)).denied).toBeNull()
    expect((await admitSignupMail(solved, true)).denied).not.toBeNull()
  })

  it('gives a sign-up that mailed nothing its unit back', async () => {
    const ip = address()
    for (let i = 0; i < 9; i++) await admitSignupMail(ip, false)
    const throttled = await admitSignupMail(ip, false)
    await throttled.nothingSent()
    expect((await admitSignupMail(ip, false)).denied).toBeNull()
    expect((await admitSignupMail(ip, false)).denied).not.toBeNull()
  })

  it('counts wrong codes, not right ones', async () => {
    const ip = address()
    for (let i = 0; i < AUTH_LIMITS.signupCode.ipFailures.limit * 3; i++) {
      const right = await admitSignupCodeAttempt(ip)
      expect(right.denied).toBeNull()
      await right.succeeded()
    }
    for (let i = 0; i < AUTH_LIMITS.signupCode.ipFailures.limit; i++) await admitSignupCodeAttempt(ip)
    expect((await admitSignupCodeAttempt(ip)).denied).not.toBeNull()
  })
})

describe('MCP client registration from one address', () => {
  it('admits a burst of sixty in a minute and refuses the next', async () => {
    const ip = address()
    for (let i = 0; i < AUTH_LIMITS.mcpRegistration.minute.limit; i++) {
      expect((await admitClientRegistration(ip)).allowed).toBe(true)
    }
    expect((await admitClientRegistration(ip)).allowed).toBe(false)
  })

  it('refuses an address that has used up its hour, in a fresh minute', async () => {
    const ip = address()
    const { hour } = AUTH_LIMITS.mcpRegistration
    for (let i = 0; i < hour.limit; i++) await consume(platformAuthKeys.mcpRegistrationHour(ip), hour.limit, hour.windowMs)
    expect(await admitClientRegistration(ip)).toMatchObject({ allowed: false, outcome: 'limit_exceeded' })
  })
})
