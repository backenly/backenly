/**
 * Platform login 2FA lockout (#1134):
 *
 * Invalid TOTP / backup-code attempts on POST /api/auth/login must increment
 * User.failedLoginAttempts and trigger User.lockedUntil after MAX_ACCOUNT_ATTEMPTS,
 * preventing an attacker holding the password from rotating IPs to brute-force 2FA.
 */

import '../helpers/next-request-polyfill'
import { randomUUID } from 'crypto'
import { NextRequest } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { hashPassword } from '@/lib/auth/password'
import { POST as loginPOST } from '@/app/api/auth/login/route'

let userId = ''
let email = ''
const password = 'Valid-Password-123!'

beforeAll(async () => {
  email = `login-2fa-lockout-${randomUUID().slice(0, 8)}@backenly.test`
  const hashedPassword = await hashPassword(password)
  const user = await prisma.user.create({
    data: {
      email,
      name: '2FA Lockout Test',
      password: hashedPassword,
      twoFactorEnabled: true,
      twoFactorSecret: 'JBSWY3DPEHPK3PXP',
      emailVerified: true,
    },
  })
  userId = user.id
}, 60_000)

afterAll(async () => {
  if (userId) {
    await prisma.auditLog.deleteMany({ where: { userId } }).catch(() => {})
    await prisma.user.deleteMany({ where: { id: userId } }).catch(() => {})
  }
}, 60_000)

function loginReq(totpCode: string, ipOctet: number) {
  return new NextRequest('https://backenly.test/api/auth/login', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': `198.51.100.${ipOctet}`,
    },
    body: JSON.stringify({ email, password, totpCode }),
  } as any)
}

describe('POST /api/auth/login 2FA lockout', () => {
  it('increments failedLoginAttempts on TOTP_INVALID and locks the account on the 5th failure', async () => {
    for (let attempt = 1; attempt <= 4; attempt++) {
      const res = await loginPOST(loginReq('000000', attempt))
      const body = await res.json()
      expect(res.status).toBe(401)
      expect(body.code).toBe('TOTP_INVALID')
      expect(body.attemptsRemaining).toBe(5 - attempt)

      const row = await prisma.user.findUniqueOrThrow({
        where: { id: userId },
        select: { failedLoginAttempts: true, lockedUntil: true },
      })
      expect(row.failedLoginAttempts).toBe(attempt)
      expect(row.lockedUntil).toBeNull()
    }

    // 5th invalid TOTP locks the account
    const fifth = await loginPOST(loginReq('000000', 5))
    const fifthBody = await fifth.json()
    expect(fifth.status).toBe(401)
    expect(fifthBody.code).toBe('TOTP_INVALID')
    expect(fifthBody.detail).toMatch(/Account locked/i)

    const lockedRow = await prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { failedLoginAttempts: true, lockedUntil: true },
    })
    expect(lockedRow.failedLoginAttempts).toBe(0)
    expect(lockedRow.lockedUntil).not.toBeNull()
    expect(lockedRow.lockedUntil!.getTime()).toBeGreaterThan(Date.now())

    // Subsequent attempt from a fresh IP is rejected with 423 ACCOUNT_LOCKED
    const sixth = await loginPOST(loginReq('000000', 6))
    const sixthBody = await sixth.json()
    expect(sixth.status).toBe(423)
    expect(sixthBody.code).toBe('ACCOUNT_LOCKED')
  }, 30_000)
})
