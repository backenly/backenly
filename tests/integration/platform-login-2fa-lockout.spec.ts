/**
 * Platform login 2FA lockout (#1134):
 *
 * Invalid TOTP / backup-code attempts on POST /api/auth/login must increment
 * User.failedLoginAttempts and trigger User.lockedUntil after MAX_ACCOUNT_ATTEMPTS,
 * preventing an attacker holding the password from rotating IPs to brute-force 2FA.
 * An attempt is spent before it is checked, so five is the limit however the
 * attempts arrive, and a right password sent without its code gets its own back.
 */

import '../helpers/next-request-polyfill'
import { randomUUID } from 'crypto'
import { NextRequest } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { hashPassword } from '@/lib/auth/password'
import { generateTOTP } from '@/lib/auth/totp'
import { POST as loginPOST } from '@/app/api/auth/login/route'

let userId = ''
let email = ''
const otherIds: string[] = []
const password = 'Valid-Password-123!'
const twoFactorSecret = 'JBSWY3DPEHPK3PXP'

beforeAll(async () => {
  email = `login-2fa-lockout-${randomUUID().slice(0, 8)}@backenly.test`
  const hashedPassword = await hashPassword(password)
  const user = await prisma.user.create({
    data: {
      email,
      name: '2FA Lockout Test',
      password: hashedPassword,
      twoFactorEnabled: true,
      twoFactorSecret,
      emailVerified: true,
    },
  })
  userId = user.id
}, 60_000)

afterAll(async () => {
  const ids = [userId, ...otherIds].filter(Boolean)
  await prisma.auditLog.deleteMany({ where: { userId: { in: ids } } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: { in: ids } } }).catch(() => {})
}, 60_000)

/** An account of its own for one case, with the same password and authenticator. */
async function anotherAccount() {
  const row = await prisma.user.create({
    data: {
      email: `login-2fa-lockout-${randomUUID().slice(0, 8)}@backenly.test`,
      name: '2FA Lockout Test',
      password: await hashPassword(password),
      twoFactorEnabled: true,
      twoFactorSecret,
      emailVerified: true,
    },
    select: { id: true, email: true },
  })
  otherIds.push(row.id)
  return row
}

async function lockStateOf(id: string) {
  const row = await prisma.user.findUniqueOrThrow({
    where: { id },
    select: { failedLoginAttempts: true, lockedUntil: true },
  })
  return { counted: row.failedLoginAttempts, locked: row.lockedUntil !== null && row.lockedUntil > new Date() }
}

/** Without a code, this is the first half of a two-factor sign-in. */
function loginReq(totpCode: string | undefined, ipOctet: number, address = email) {
  return new NextRequest('https://backenly.test/api/auth/login', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': `198.51.100.${ipOctet}`,
    },
    body: JSON.stringify({ email: address, password, totpCode }),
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

  it('checks no more than five codes, however many arrive together', async () => {
    const other = await anotherAccount()
    const answers = await Promise.all(
      Array.from({ length: 12 }, async (_, i) => (await loginPOST(loginReq('wrong-code', 20 + i, other.email))).json()),
    )
    expect(answers.filter((a) => a.code === 'TOTP_INVALID')).toHaveLength(5)
    expect(answers.filter((a) => a.code === 'ACCOUNT_LOCKED')).toHaveLength(7)
    // One lock, told once.
    expect(answers.filter((a) => /Account locked/i.test(a.detail ?? ''))).toHaveLength(1)
    expect(await lockStateOf(other.id)).toEqual({ counted: 0, locked: true })
  }, 30_000)

  it('gives a right password sent without its code its attempt back, and keeps the wrong codes counted', async () => {
    const other = await anotherAccount()
    const passwordOnly = async (ipOctet: number) =>
      (await (await loginPOST(loginReq(undefined, ipOctet, other.email))).json()).code

    // One more than the account has attempts.
    for (let i = 0; i < 6; i++) expect(await passwordOnly(40 + i)).toBe('TOTP_REQUIRED')
    expect(await lockStateOf(other.id)).toEqual({ counted: 0, locked: false })

    // After four wrong codes it spends the last attempt, which locks, so the lock has to go back too.
    for (let i = 0; i < 4; i++) await loginPOST(loginReq('wrong-code', 50 + i, other.email))
    expect(await passwordOnly(60)).toBe('TOTP_REQUIRED')
    expect(await lockStateOf(other.id)).toEqual({ counted: 4, locked: false })
  }, 30_000)

  it('signs in with the right code after four wrong ones, and clears the count', async () => {
    const other = await anotherAccount()
    for (let i = 0; i < 4; i++) await loginPOST(loginReq('wrong-code', 70 + i, other.email))
    const res = await loginPOST(loginReq(generateTOTP(twoFactorSecret), 80, other.email))
    expect(res.status).toBe(200)
    expect(await lockStateOf(other.id)).toEqual({ counted: 0, locked: false })
  }, 30_000)
})
