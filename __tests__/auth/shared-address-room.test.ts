/**
 * A ROOM OF PEOPLE BEHIND ONE ADDRESS SIGNS UP AND SIGNS IN
 * =========================================================
 * A conference room, a classroom or an office reaches Backenly from one public
 * address. The budgets on Backenly's own sign-up and sign-in were keyed on the
 * address alone and sized for one person: the eleventh sign-up from the room
 * in an hour was refused, thirty code checks used up the room's quarter hour,
 * five wrong passwords in a row (five people, one typo each) refused every
 * sign-in from it, and twenty Google or GitHub sign-ins did.
 *
 * Here sixty people do it all from one address through the real routes, with
 * real bcrypt, the real code store and mail received by a real SMTP server.
 * The same file holds the other half: one person or script hammering from that
 * address is still stopped (lib/security/platform-auth-limits.ts).
 *
 * The captcha is the one stand-in. Turnstile is verified in Backenly Cloud's
 * overlay, so `@cloud/platform-signals` answers as it does when a captcha was
 * solved, or as it does when no captcha provider is configured.
 */
import '@/tests/helpers/real-web-standard'
import { randomUUID } from 'crypto'
import { NextRequest } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { hashPassword } from '@/lib/auth/password'
import { AUTH_LIMITS, consume } from '@/lib/security/auth-rate-limit'
import { platformAuthKeys } from '@/lib/security/platform-auth-limits'
import { SmtpSink, trustCertificate } from '../../tests/helpers/smtp-sink'

const mockCaptcha = { solved: true }
jest.mock('@cloud/platform-signals', () => {
  const actual = jest.requireActual('@cloud/platform-signals')
  return {
    ...actual,
    verifySignupChallenge: async () => (mockCaptcha.solved ? { ok: true } : { ok: true, unconfigured: true }),
  }
})

import { POST as register } from '@/app/api/auth/register/route'
import { POST as verifySignup } from '@/app/api/auth/register/verify/route'
import { POST as login } from '@/app/api/auth/login/route'
import { GET as googleCallback } from '@/app/api/auth/platform-google/callback/route'
import { GET as githubCallback } from '@/app/api/auth/platform-github/callback/route'

const PASSWORD = 'Correct-Horse-Battery-9'
const WRONG = 'Correct-Horse-Battery-8'
const ROOM = 60

const ENV_KEYS = ['BACKENLY_EDITION', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM'] as const
const ORIGINAL_ENV: Record<string, string | undefined> = {}

let sink: SmtpSink
let untrust: (() => void) | null = null
const emails: string[] = []
const addresses: string[] = []

/** One public address per case, as a venue's network has. */
let octet = 0
function venue(): string {
  octet += 1
  const ip = `203.0.113.${octet}`
  addresses.push(ip)
  return ip
}

function person(i: number): string {
  const email = `room-${i}-${randomUUID()}@example.test`
  emails.push(email)
  return email
}

function post(path: string, body: Record<string, unknown>, ip: string): NextRequest {
  return new NextRequest(`https://backenly.test${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify(body),
  })
}

async function call(handler: (r: NextRequest) => Promise<Response>, path: string, body: Record<string, unknown>, ip: string) {
  const res = await handler(post(path, body, ip))
  return { status: res.status, body: await res.json() }
}

function codeFor(email: string): string {
  const mail = sink.received.filter(m => m.rcptTo.some(r => r.toLowerCase() === email.toLowerCase()))
  const m = mail[mail.length - 1]?.raw.match(/(\d{6}) is your Backenly verification code/)
  if (!m) throw new Error(`no sign-up code reached ${email}`)
  return m[1]
}

/** An account made directly, so a sign-in case does not depend on the sign-up one. */
async function account(passwordHash: string): Promise<string> {
  const email = person(0)
  await prisma.user.create({ data: { email, password: passwordHash, name: 'Room member', emailVerified: true } })
  return email
}

beforeAll(async () => {
  if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
  if (!/test/i.test(process.env.TEST_DATABASE_URL?.split('/').pop() ?? '')) throw new Error('Refusing: not a test database')
  for (const k of ENV_KEYS) ORIGINAL_ENV[k] = process.env[k]
  sink = new SmtpSink()
  await sink.start()
  untrust = trustCertificate(sink.certificate)
}, 120_000)

beforeEach(() => {
  process.env.BACKENLY_EDITION = 'cloud'
  process.env.SMTP_HOST = '127.0.0.1'
  process.env.SMTP_PORT = String(sink.port)
  process.env.SMTP_USER = 'sink-user'
  process.env.SMTP_PASS = 'sink-password-not-real'
  process.env.SMTP_FROM = 'Backenly <auth@example.test>'
  mockCaptcha.solved = true
})

afterAll(async () => {
  for (const k of ENV_KEYS) {
    if (ORIGINAL_ENV[k] === undefined) delete process.env[k]
    else process.env[k] = ORIGINAL_ENV[k]
  }
  const users = await prisma.user.findMany({ where: { email: { in: emails } }, select: { id: true } })
  const ids = users.map(u => u.id)
  if (ids.length) {
    await prisma.session.deleteMany({ where: { userId: { in: ids } } })
    await prisma.auditLog.deleteMany({ where: { userId: { in: ids } } })
    await prisma.user.deleteMany({ where: { id: { in: ids } } }).catch(() => {})
  }
  await prisma.securityEvent.deleteMany({ where: { OR: [{ userEmail: { in: emails } }, { ip: { in: addresses } }] } }).catch(() => {})
  await prisma.authEmailCode.deleteMany({ where: { email: { in: emails } } })
  untrust?.()
  await sink?.stop().catch(() => {})
})

describe('sixty people behind one address', () => {
  it('all sign up and enter their codes, a quarter of them after mistyping one first', async () => {
    const ip = venue()
    for (let i = 0; i < ROOM; i++) {
      const email = person(i)
      const signedUp = await call(register, '/api/auth/register', { email, password: PASSWORD }, ip)
      expect({ person: i, status: signedUp.status }).toEqual({ person: i, status: 200 })

      const code = codeFor(email)
      if (i % 4 === 0) {
        const typo = await call(verifySignup, '/api/auth/register/verify', { email, code: code === '000000' ? '111111' : '000000' }, ip)
        expect({ person: i, status: typo.status }).toEqual({ person: i, status: 400 })
      }
      const verified = await call(verifySignup, '/api/auth/register/verify', { email, code }, ip)
      expect({ person: i, status: verified.status, created: verified.body.status }).toEqual({ person: i, status: 200, created: 'created' })
    }
  }, 240_000)

  it("all sign in, and the room's mistyped passwords do not lock anyone else out", async () => {
    const ip = venue()
    const hash = await hashPassword(PASSWORD)
    const room = await Promise.all(Array.from({ length: ROOM }, () => account(hash)))

    // Six people in a row mistype their password once.
    for (const email of room.slice(0, 6)) {
      const typo = await call(login, '/api/auth/login', { email, password: WRONG }, ip)
      expect({ email, status: typo.status }).toEqual({ email, status: 401 })
    }
    // Everyone then signs in.
    for (const email of room) {
      const signedIn = await call(login, '/api/auth/login', { email, password: PASSWORD }, ip)
      expect({ email, status: signedIn.status }).toEqual({ email, status: 200 })
      expect(signedIn.body.token).toBeTruthy()
    }
  }, 240_000)

  it('all come back from Google and GitHub sign-in without being turned away', async () => {
    const ip = venue()
    for (const [provider, callback] of [['google', googleCallback], ['github', githubCallback]] as const) {
      for (let i = 0; i < 100; i++) {
        const res = await callback(new NextRequest(`https://backenly.test/api/auth/platform-${provider}/callback`, {
          headers: { 'x-forwarded-for': ip },
        }))
        // No code from the provider: refused for that, never for the address.
        expect({ provider, i, location: res.headers.get('location') }).toEqual({
          provider,
          i,
          location: expect.stringContaining('error=no_code'),
        })
      }
    }
  }, 60_000)
})

describe('one person or script hammering from that address is still stopped', () => {
  it("locks one account after five wrong passwords, whichever addresses they came from", async () => {
    const email = await account(await hashPassword(PASSWORD))
    for (let i = 0; i < 5; i++) {
      const guess = await call(login, '/api/auth/login', { email, password: WRONG }, venue())
      expect(guess.status).toBe(401)
    }
    const owner = await call(login, '/api/auth/login', { email, password: PASSWORD }, venue())
    expect(owner.status).toBe(423)
    expect(owner.body.code).toBe('ACCOUNT_LOCKED')
  }, 60_000)

  it('refuses an address once its failed sign-ins are used up, the right password included', async () => {
    const ip = venue()
    const email = await account(await hashPassword(PASSWORD))
    for (let i = 0; i < AUTH_LIMITS.login.ipFailures.limit; i++) {
      const stuffing = await call(login, '/api/auth/login', { email: person(i), password: WRONG }, ip)
      expect({ i, status: stuffing.status }).toEqual({ i, status: 401 })
    }
    const refused = await call(login, '/api/auth/login', { email, password: PASSWORD }, ip)
    expect(refused.status).toBe(429)
    expect(refused.body.code).toBe('RATE_LIMITED')

    // The account itself is fine from anywhere else.
    expect((await call(login, '/api/auth/login', { email, password: PASSWORD }, venue())).status).toBe(200)
  }, 60_000)

  it('refuses an address once its wrong codes are used up, the right code included', async () => {
    const ip = venue()
    const email = person(0)
    expect((await call(register, '/api/auth/register', { email, password: PASSWORD }, venue())).status).toBe(200)
    const code = codeFor(email)

    for (let i = 0; i < AUTH_LIMITS.signupCode.ipFailures.limit; i++) {
      const guess = await call(verifySignup, '/api/auth/register/verify', { email: person(i), code: '123456' }, ip)
      expect({ i, status: guess.status }).toEqual({ i, status: 400 })
    }
    expect((await call(verifySignup, '/api/auth/register/verify', { email, code }, ip)).status).toBe(429)
    expect((await call(verifySignup, '/api/auth/register/verify', { email, code }, venue())).status).toBe(200)
  }, 60_000)

  it('mails one address at most once a minute', async () => {
    const ip = venue()
    const email = person(0)
    expect((await call(register, '/api/auth/register', { email, password: PASSWORD }, ip)).status).toBe(200)
    expect((await call(register, '/api/auth/register', { email, password: PASSWORD }, ip)).status).toBe(429)
  }, 60_000)

  it('without a captcha provider, mails ten sign-ups an hour from one address, as before', async () => {
    mockCaptcha.solved = false
    const ip = venue()
    for (let i = 0; i < 10; i++) {
      expect((await call(register, '/api/auth/register', { email: person(i), password: PASSWORD }, ip)).status).toBe(200)
    }
    const eleventh = await call(register, '/api/auth/register', { email: person(10), password: PASSWORD }, ip)
    expect(eleventh.status).toBe(429)
  }, 120_000)

  it('with a captcha, still refuses an address that has mailed its hour of sign-ups', async () => {
    const ip = venue()
    const { limit, windowMs } = AUTH_LIMITS.signup.mailed
    for (let i = 0; i < limit; i++) await consume(platformAuthKeys.signupMailed(ip), limit, windowMs)
    const next = await call(register, '/api/auth/register', { email: person(0), password: PASSWORD }, ip)
    expect(next.status).toBe(429)
  }, 60_000)

  it('turns away an address past its Google and GitHub sign-in ceiling', async () => {
    const ip = venue()
    for (const [provider, callback] of [['google', googleCallback], ['github', githubCallback]] as const) {
      const at = (url: string) => callback(new NextRequest(url, { headers: { 'x-forwarded-for': ip } }))
      for (let i = 0; i < AUTH_LIMITS.oauthCallback.ip.limit; i++) {
        await at(`https://backenly.test/api/auth/platform-${provider}/callback`)
      }
      const past = await at(`https://backenly.test/api/auth/platform-${provider}/callback`)
      expect({ provider, location: past.headers.get('location') }).toEqual({ provider, location: expect.stringContaining('error=rate_limited') })
    }
  }, 60_000)
})
