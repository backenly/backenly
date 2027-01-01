export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { clientIpFromHeaders } from '@/lib/security/client-ip'
import { prisma } from '@/lib/db/postgres'
import { verifyPassword } from '@/lib/auth/password'
import { createSession } from '@/lib/auth/session'
import { logAuthEvent } from '@/lib/services/logging'
import { sendAccountLockedEmail } from '@/lib/auth/email'
import { isBlocked, recordSecurityEvent } from '@/lib/platform-controls'
import { admitLoginAttempt, admitLoginRequest } from '@/lib/security/platform-auth-limits'
import type { RateLimitResult } from '@/lib/security/auth-rate-limit'
import { throttleDecision } from '@/lib/security/rate-limit-decision'
import { z } from 'zod'
import crypto from 'crypto'

const loginSchema = z.object({
  email: z.string().email('Invalid email address'),
  password: z.string().min(1, 'Password is required'),
  totpCode: z.string().optional(), // Optional 2FA code
})

// The budgets for many people behind one address, and why they count
// failures: lib/security/platform-auth-limits.ts. One account's password and
// codes are guarded by the account lockout below, whichever addresses the
// guesses come from.

// ── Account-level lockout constants ──────────────────────────────────────────
const MAX_ACCOUNT_ATTEMPTS = 5
const ACCOUNT_LOCK_DURATION_MS = 30 * 60 * 1000 // 30 minutes

/**
 * The answer when the address has used a budget up. A burst of failures is
 * also put on the Security tab; the every-attempt ceiling is not a guessing
 * signal on its own.
 */
function tooManyAttempts(ip: string, result: RateLimitResult, budget: 'attempts' | 'failures'): NextResponse {
  if (budget === 'failures' && result.outcome === 'limit_exceeded') {
    recordSecurityEvent({
      kind: 'auth_anomaly',
      severity: 'high',
      ip: ip === 'unknown' ? null : ip,
      summary: `Login brute-force: ${ip} used up its failed sign-in budget`,
      detail: { ip, surface: 'login', budget },
    }).catch(() => {})
  }
  // A limiter that cannot count answers 503, not "too many attempts".
  const d = throttleDecision(result, 'RATE_LIMITED')
  return NextResponse.json(
    { error: d.status === 429 ? 'Too many login attempts. Please try again later.' : d.message, code: d.code },
    { status: d.status, headers: d.headers }
  )
}

/** The answer while an account is locked, with the time left on the lock. */
function accountLocked(lockedUntil: Date): NextResponse {
  const remainingMin = Math.ceil((lockedUntil.getTime() - Date.now()) / 60000)
  return NextResponse.json(
    {
      error: `Account temporarily locked due to too many failed login attempts. Try again in ${remainingMin} minute${remainingMin === 1 ? '' : 's'}, or check your email for an unlock link.`,
      code: 'ACCOUNT_LOCKED',
      lockedUntil: lockedUntil.toISOString(),
    },
    { status: 423 }
  )
}

export async function POST(request: NextRequest) {
  const ip = clientIpFromHeaders(request) ?? 'unknown'

  // 1. Every attempt from one address, against a ceiling well above a room.
  const admitted = await admitLoginRequest(ip)
  if (!admitted.allowed) return tooManyAttempts(ip, admitted, 'attempts')

  try {
    let body: unknown
    try {
      body = await request.json()
    } catch {
      return NextResponse.json(
        { error: 'Invalid JSON payload', code: 'MALFORMED_REQUEST' },
        { status: 400 }
      )
    }

    const { email, password, totpCode } = loginSchema.parse(body)

    // Failed attempts from one address: spent now, before anything is
    // checked, and given back only once the sign-in is complete.
    const attempt = await admitLoginAttempt(ip)
    if (attempt.denied) return tooManyAttempts(ip, attempt.denied, 'failures')

    // Founder blocklist — blocks IP / email / domain at the login surface so
    // an admin can stop an active abuser immediately. Reuses the same code
    // path as the OAuth callbacks and signup.
    const blockHit = await isBlocked({ email, ip: ip === 'unknown' ? null : ip })
    if (blockHit) {
      await recordSecurityEvent({
        kind: 'blocklist_hit',
        severity: 'warn',
        userEmail: email,
        ip: ip === 'unknown' ? null : ip,
        summary: `Blocked login attempt — ${blockHit.kind}=${blockHit.value}`,
        detail: { match: blockHit, surface: 'login' },
      })
      return NextResponse.json({ error: 'Invalid email or password' }, { status: 401 })
    }

    // 2. Load user
    const user = await prisma.user.findUnique({
      where: { email },
      include: { role: true },
    })

    if (!user) {
      // Don't reveal whether the account exists
      return NextResponse.json({ error: 'Invalid email or password' }, { status: 401 })
    }

    // 3. Account lockout check (#69)
    if (user.lockedUntil && user.lockedUntil > new Date()) return accountLocked(user.lockedUntil)

    // 4. An account with no password can't use password login. Google and
    // GitHub signups have none; so does an account Backenly Cloud's founders
    // created for an enterprise customer, until it chooses one. Telling an
    // email account to "sign in with your provider" sent it nowhere.
    if (!user.password) {
      const viaProvider = user.provider === 'google' || user.provider === 'github'
      return NextResponse.json(
        {
          error: viaProvider
            ? 'This account uses OAuth login. Please sign in with your provider.'
            : 'This account has no password yet. Choose one with “Forgot password?”.',
        },
        { status: 401 }
      )
    }

    // 5. Spend one of the account's attempts before the password or a code is
    // checked, the order the address budget above uses, and in one statement,
    // so attempts that arrive together are each counted. The last one locks
    // the account as it is spent; signing in clears the count and the lock.
    const spentAt = new Date()
    const lockedUntil = new Date(spentAt.getTime() + ACCOUNT_LOCK_DURATION_MS)
    const [spent] = await prisma.$queryRaw<Array<{ failedLoginAttempts: number }>>`
      UPDATE "users"
         SET "failedLoginAttempts" = CASE WHEN "failedLoginAttempts" + 1 < ${MAX_ACCOUNT_ATTEMPTS} THEN "failedLoginAttempts" + 1 ELSE 0 END,
             "lockedUntil" = CASE WHEN "failedLoginAttempts" + 1 < ${MAX_ACCOUNT_ATTEMPTS} THEN "lockedUntil" ELSE (${lockedUntil}::timestamptz AT TIME ZONE 'UTC') END,
             "updatedAt" = (${spentAt}::timestamptz AT TIME ZONE 'UTC')
       WHERE "id" = ${user.id}
         AND ("lockedUntil" IS NULL OR "lockedUntil" <= (${spentAt}::timestamptz AT TIME ZONE 'UTC'))
      RETURNING "failedLoginAttempts"`
    // Another attempt locked the account after it was read above.
    if (!spent) return accountLocked(lockedUntil)
    // The count starts again at the lock, so zero means this attempt locked it.
    const shouldLock = spent.failedLoginAttempts === 0
    const newCount = shouldLock ? MAX_ACCOUNT_ATTEMPTS : spent.failedLoginAttempts

    const recordFailedAttempt = async (reason: string) => {
      if (shouldLock) {
        // Tell the owner when the lock they are under ends (fire and forget: a
        // failed send must not change the response). The row's previous
        // lockedUntil is an expired lock's, which named a time already past.
        sendAccountLockedEmail(user.email, lockedUntil).catch(() => {})
        recordSecurityEvent({
          kind: 'auth_anomaly',
          severity: 'high',
          userId: user.id,
          userEmail: user.email,
          ip: ip === 'unknown' ? null : ip,
          summary: `Account locked after ${MAX_ACCOUNT_ATTEMPTS} failed logins: ${user.email}`,
          detail: { ip, surface: 'login', email: user.email, reason },
        }).catch(() => {})
      }

      await logAuthEvent({
        event: 'login',
        userId: user.id,
        success: false,
        metadata: { email, reason, attempt: newCount, locked: shouldLock },
      })
    }

    // 6. Verify password
    const isValid = await verifyPassword(password, user.password)

    if (!isValid) {
      await recordFailedAttempt('Invalid password')

      return NextResponse.json(
        {
          error: 'Invalid email or password',
          ...(shouldLock
            ? { detail: 'Account locked due to too many failed attempts. Check your email for an unlock link.' }
            : { attemptsRemaining: MAX_ACCOUNT_ATTEMPTS - newCount }),
        },
        { status: 401 }
      )
    }

    // 7. 2FA check — if user has 2FA enabled, require TOTP code (#71)
    if (user.twoFactorEnabled) {
      if (!totpCode) {
        // The password is right and no code was tried: the first half of a
        // two-factor sign-in, not a guess. Its own attempt goes back, and the
        // wrong codes already counted stay counted.
        await prisma.user.updateMany({
          where: shouldLock ? { id: user.id, lockedUntil } : { id: user.id, failedLoginAttempts: { gt: 0 } },
          data: shouldLock
            ? { failedLoginAttempts: newCount - 1, lockedUntil: null }
            : { failedLoginAttempts: { decrement: 1 } },
        })
        await attempt.succeeded()
        return NextResponse.json(
          { error: 'Two-factor authentication code required', code: 'TOTP_REQUIRED' },
          { status: 401 }
        )
      }

      const { verifyTOTP } = await import('@/lib/auth/totp')
      const totpValid = verifyTOTP(user.twoFactorSecret!, totpCode)

      if (!totpValid) {
        // Check backup codes
        const backupCodes = await prisma.twoFactorBackupCode.findMany({
          where: { userId: user.id, usedAt: null },
        })
        const { verifyPassword: verifyHash } = await import('@/lib/auth/password')
        const matchingCode = await (async () => {
          for (const bc of backupCodes) {
            if (await verifyHash(totpCode, bc.codeHash)) return bc
          }
          return null
        })()

        if (!matchingCode) {
          await recordFailedAttempt('Invalid 2FA code')
          return NextResponse.json(
            {
              error: 'Invalid two-factor authentication code',
              code: 'TOTP_INVALID',
              ...(shouldLock
                ? { detail: 'Account locked due to too many failed attempts. Check your email for an unlock link.' }
                : { attemptsRemaining: MAX_ACCOUNT_ATTEMPTS - newCount }),
            },
            { status: 401 }
          )
        }

        // Mark backup code as used
        await prisma.twoFactorBackupCode.update({
          where: { id: matchingCode.id },
          data: { usedAt: new Date() },
        })
      }
    }

    // 8. Successful login — reset lockout counters
    const now = new Date()
    await prisma.user.update({
      where: { id: user.id },
      data: {
        lastLogin: now,
        lastActiveAt: now,
        failedLoginAttempts: 0,
        lockedUntil: null,
      },
    })

    await attempt.succeeded()

    // 9. Create session with refresh token
    const { token, refreshToken, sessionId } = await createSession(
      user.id,
      user.email,
      user.role?.name,
      user.name || undefined,
      'email'
    )

    await logAuthEvent({
      event: 'login',
      userId: user.id,
      success: true,
      metadata: { email: user.email, provider: 'email' },
    })

    const response = NextResponse.json({
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        emailVerified: user.emailVerified,
        twoFactorEnabled: user.twoFactorEnabled,
        role: user.role?.name,
      },
      token,
      refreshToken,
    })

    response.cookies.set('auth-token', token, {
      httpOnly: true,
      secure: process.env.NODE_ENV !== 'development',
      sameSite: 'lax',
      maxAge: 60 * 60 * 24 * 7, // 7 days
      path: '/',
    })

    // Store refresh token in a separate long-lived httpOnly cookie
    if (refreshToken) {
      response.cookies.set('refresh-token', refreshToken, {
        httpOnly: true,
        secure: process.env.NODE_ENV !== 'development',
        sameSite: 'lax',
        maxAge: 60 * 60 * 24 * 30, // 30 days
        path: '/',
      })
    }

    return response
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: error.errors[0].message, code: 'VALIDATION_ERROR' },
        { status: 400 }
      )
    }

    console.error('Login error:', {
      message: error instanceof Error ? error.message : 'Unknown error',
      stack: error instanceof Error ? error.stack : undefined,
    })

    return NextResponse.json(
      {
        error: 'Failed to login',
        code: 'LOGIN_ERROR',
        details:
          process.env.NODE_ENV === 'development' && error instanceof Error
            ? error.message
            : undefined,
      },
      { status: 500 }
    )
  }
}
