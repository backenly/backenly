/**
 * SIX-DIGIT EMAIL CODES
 * =====================
 *
 * An app's users sign in by typing a code emailed to them
 * (lib/services/end-user-email-codes.ts). This proves, on a real provisioned
 * project, through the runtime app and the web routes, with the mail read off a
 * real SMTP server:
 *
 *   - codes are off until a project turns them on;
 *   - a request answers the same for every address, and only an address that
 *     may sign in gets mail: one email carrying the code and its link;
 *   - the code signs in once, as `otp`, bound to its address; five wrong tries
 *     kill it; expiry kills it; a new request replaces it; of parallel verifies
 *     of the right code one signs in;
 *   - the link asks before it signs in, signs in on POST, and uses the code up;
 *   - closed sign-up never creates an account by code; open sign-up does;
 *   - an account the team created signs in with a code;
 *   - the per-address and verify throttles answer 429 with Retry-After.
 */

jest.mock('@cloud/entitlements', () => {
  const actual = jest.requireActual('@cloud/entitlements')
  const { selfHostedEntitlements } = jest.requireActual('@/lib/entitlements/self-hosted')
  return { ...actual, cloudEntitlements: async () => ({ ...selfHostedEntitlements(), planName: 'BUILDER' }) }
})
jest.mock('@/lib/postgrest/registration', () => {
  const actual = jest.requireActual('@/lib/postgrest/registration')
  return {
    ...actual,
    registerSchemaByName: async (schema: string) => ({ registered: true, schema }),
    ensureSchemaRegistered: async (projectId: string) => ({ registered: true, schema: `workspace_${projectId}` }),
    unregisterSchema: async () => {},
  }
})

import '@/tests/helpers/real-web-standard'

import http from 'http'
import type { AddressInfo } from 'net'
import crypto from 'crypto'
import jwt from 'jsonwebtoken'
import { NextRequest } from 'next/server'

import app from '@/server/app'
import { prisma } from '@/lib/db/prisma'
import { createProvisionedProject } from '@/lib/projects/provision'
import { hashApiKey, resolveEndUserFromToken } from '@/server/lib/end-user-identity'
import { saveAuthEmailPolicy } from '@/lib/services/auth-email-policy'
import { forgetSessionsTables } from '@/lib/auth/end-user-sessions'
import { reset as resetLimit } from '@/lib/security/auth-rate-limit'
import { flushRecordedRequests } from '@/lib/traffic/request-recorder'
import { POST as nextRequestCode } from '@/app/api/v1/[projectId]/auth/otp/route'
import { POST as nextVerifyCode } from '@/app/api/v1/[projectId]/auth/otp/verify/route'
import { SmtpSink, trustCertificate } from '../helpers/smtp-sink'
import { BackenlyClient, createSupabaseCompatClient } from '@backenly/sdk'

jest.setTimeout(120_000)

const SMTP_KEYS = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM'] as const
const ORIGINAL: Record<string, string | undefined> = {}
const originalEdition = process.env.BACKENLY_EDITION
const PASSWORD = 'Correct-Horse-9-staple'

let sink: SmtpSink
let untrust: (() => void) | null = null
let server: http.Server
let base: string
let ownerId: string
let projectId: string
let schema: string
let serviceKey: string
let ip = 0

type Answer = { status: number; body: any; headers: Headers }

const address = (label: string) => `${label}-${crypto.randomBytes(5).toString('hex')}@example.test`
const nextIp = () => {
  ip++
  return `10.94.${Math.floor(ip / 250) % 250}.${ip % 250}`
}

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
  const res = await fetch(`${base}/api/v1/${projectId}${path}`, {
    method,
    redirect: 'manual',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': nextIp(), ...headers },
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  let parsed: any = text
  try {
    parsed = JSON.parse(text)
  } catch {
    /* an HTML page */
  }
  return { status: res.status, body: parsed, headers: res.headers }
}

const requestCode = (email: string, extra: Record<string, unknown> = {}, from?: string) =>
  call('POST', '/auth/otp', { email, ...extra }, from ? { 'x-forwarded-for': from } : {})
const verifyCode = (email: string, code: string, from?: string) =>
  call('POST', '/auth/otp/verify', { email, code }, from ? { 'x-forwarded-for': from } : {})

const mailTo = (email: string) => sink.received.filter((m) => m.rcptTo.some((r) => r.toLowerCase() === email.toLowerCase()))

/** The newest email to an address, decoded from quoted-printable: its code and its link token. */
async function codeMail(email: string, count = 1): Promise<{ code: string; linkToken: string | null; body: string }> {
  for (let i = 0; i < 100 && mailTo(email).length < count; i++) await new Promise((r) => setTimeout(r, 100))
  const mails = mailTo(email)
  if (mails.length < count) throw new Error(`expected ${count} email(s) to ${email}, got ${mails.length}`)
  const raw = mails[mails.length - 1].raw
  const body = raw.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/gi, (_m, hex) => String.fromCharCode(parseInt(hex, 16)))
  const code = /Subject: (\d{6}) is your /.exec(body)?.[1]
  if (!code) throw new Error('no code in the subject')
  return { code, linkToken: /otp\/link\?token=([0-9a-f]{64})/.exec(body)?.[1] ?? null, body }
}

/** Waits long enough for a request's after-answer work to have run, then says how many emails reached the address. */
async function settledMailCount(email: string): Promise<number> {
  await new Promise((r) => setTimeout(r, 1_500))
  return mailTo(email).length
}

const liveCodes = async (email: string) =>
  prisma.$queryRawUnsafe<Array<{ id: string }>>(
    `SELECT id::text AS id FROM "${schema}"."_email_codes" WHERE email = $1 AND consumed_at IS NULL`,
    email,
  )
const usersWith = async (email: string) =>
  prisma.$queryRawUnsafe<Array<{ id: string }>>(`SELECT id::text AS id FROM "${schema}"."users" WHERE email = $1`, email)

/** Clears the per-address limit, so a test can ask again within the minute. */
const allowAnotherRequest = async (email: string) => {
  await resetLimit(`v1:endUserEmailSignIn:code:cooldown:${projectId}:${email}`)
  await resetLimit(`v1:endUserEmailSignIn:code:hour:${projectId}:${email}`)
}

async function member(label: string): Promise<string> {
  const email = address(label)
  const r = await call('POST', '/auth/signup', { email, password: PASSWORD })
  expect(r.status).toBe(201)
  return email
}

beforeAll(async () => {
  if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
  process.env.BACKENLY_EDITION = 'cloud'
  for (const k of SMTP_KEYS) ORIGINAL[k] = process.env[k]
  sink = new SmtpSink()
  await sink.start()
  untrust = trustCertificate(sink.certificate)
  // The deployment's email, as the web service holds it on Cloud.
  process.env.SMTP_HOST = '127.0.0.1'
  process.env.SMTP_PORT = String(sink.port)
  process.env.SMTP_USER = 'sink-user'
  process.env.SMTP_PASS = 'sink-password-not-real'
  process.env.SMTP_FROM = 'Backenly <auth@example.test>'

  ownerId = (await prisma.user.create({ data: { email: `codes-owner-${crypto.randomBytes(6).toString('hex')}@example.test` } })).id
  const project = await createProvisionedProject({ name: 'email-codes', userId: ownerId })
  projectId = project.id
  schema = project.postgresSchema

  const raw = `proj_live_${crypto.randomBytes(24).toString('hex')}`
  await prisma.apiKey.create({
    data: {
      name: 'email-codes-service', keyPrefix: raw.slice(0, 16), permissions: ['read', 'write'], capabilities: [],
      userId: ownerId, projectId, keyType: 'public', serviceRole: true, keyHash: hashApiKey(raw),
    },
  })
  serviceKey = raw

  server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}, 180_000)

afterEach(() => forgetSessionsTables())

afterAll(async () => {
  for (const k of SMTP_KEYS) {
    if (ORIGINAL[k] === undefined) delete process.env[k]
    else process.env[k] = ORIGINAL[k]
  }
  untrust?.()
  await sink?.stop().catch(() => {})
  await flushRecordedRequests().catch(() => {})
  if (schema) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  if (ownerId) {
    await prisma.apiKey.deleteMany({ where: { userId: ownerId } }).catch(() => {})
    await prisma.project.deleteMany({ where: { userId: ownerId } }).catch(() => {})
    await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
  }
  if (originalEdition === undefined) delete process.env.BACKENLY_EDITION
  else process.env.BACKENLY_EDITION = originalEdition
  server?.closeAllConnections()
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
}, 120_000)

describe('before a project turns them on', () => {
  it('refuses a code request and a verification, and sends nothing', async () => {
    const email = await member('off')
    const asked = await requestCode(email)
    expect(asked.status).toBe(403)
    expect(asked.body.error).toMatchObject({ code: 'FORBIDDEN' })
    expect((await verifyCode(email, '123456')).status).toBe(403)
    expect(await settledMailCount(email)).toBe(0)
  })
})

describe('with codes on', () => {
  beforeAll(async () => {
    // With an App URL: a code's email carries its link only when the link can
    // take the person back to the app (code-email-link-needs-an-app-url.spec.ts).
    expect(await saveAuthEmailPolicy(projectId, { emailCodesEnabled: true, appUrl: 'https://app.example.test' })).toMatchObject({
      ok: true,
      policy: { emailCodesEnabled: true, emailCodeMinutes: 10 },
    })
  })

  it('answers the same for every address, and mails only one that may sign in: the code and its link in one email', async () => {
    const known = await member('known')
    const stranger = address('stranger')
    const forKnown = await requestCode(known, { createUser: false })
    const forStranger = await requestCode(stranger, { createUser: false })
    expect(forKnown.status).toBe(200)
    expect(forStranger.status).toBe(200)
    expect(forStranger.body).toEqual(forKnown.body)

    const mail = await codeMail(known)
    expect(mail.code).toMatch(/^\d{6}$/)
    expect(mail.linkToken).toMatch(/^[0-9a-f]{64}$/)
    // In the body, the code comes before the link, and the email says to type it into the app.
    const content = mail.body.slice(mail.body.search(/\r?\n\r?\n/))
    expect(content.indexOf(mail.code)).toBeGreaterThan(-1)
    expect(content.indexOf(mail.code)).toBeLessThan(content.indexOf('otp/link?token='))
    expect(mail.body).toContain('Go back to the')
    expect(await settledMailCount(stranger)).toBe(0)
    expect(await liveCodes(stranger)).toHaveLength(0)
    expect(await usersWith(stranger)).toHaveLength(0)
  })

  it('signs in once with the code, as otp, and the link is used up with it', async () => {
    const email = await member('once')
    await requestCode(email)
    const { code, linkToken } = await codeMail(email)

    const signedIn = await verifyCode(email, code)
    expect(signedIn.status).toBe(200)
    const claims = jwt.decode(signedIn.body.data.token) as any
    expect(claims.amr).toEqual([{ method: 'otp', timestamp: claims.auth_time }])
    expect(await resolveEndUserFromToken(projectId, signedIn.body.data.token, null, { countActivity: false })).toMatchObject({
      userId: String(signedIn.body.data.user.id),
    })

    const again = await verifyCode(email, code)
    expect(again.status).toBe(400)
    expect(again.body.error).toMatchObject({ code: 'INVALID_CODE' })
    const viaLink = await call('POST', '/auth/otp/link', `token=${linkToken}`, { 'content-type': 'application/x-www-form-urlencoded' })
    expect(viaLink.status).toBe(400)
  })

  it('binds a code to its address', async () => {
    const owner = await member('bound-a')
    const other = await member('bound-b')
    await requestCode(owner)
    const { code } = await codeMail(owner)
    const wrongAddress = await verifyCode(other, code)
    expect(wrongAddress.status).toBe(400)
    expect(wrongAddress.body.error.message).toBe((await verifyCode(owner, '000000' === code ? '111111' : '000000')).body.error.message)
    expect((await verifyCode(owner, code)).status).toBe(200)
  })

  it('kills a code after five wrong tries, the right one included after them', async () => {
    const email = await member('locked')
    await requestCode(email)
    const { code } = await codeMail(email)
    const wrong = code === '999999' ? '999998' : '999999'
    for (let i = 0; i < 5; i++) expect((await verifyCode(email, wrong)).status).toBe(400)
    expect((await verifyCode(email, code)).status).toBe(400)
  })

  it('kills an expired code', async () => {
    const email = await member('expired')
    await requestCode(email)
    const { code } = await codeMail(email)
    await prisma.$executeRawUnsafe(`UPDATE "${schema}"."_email_codes" SET expires_at = now() - interval '1 second' WHERE email = $1`, email)
    expect((await verifyCode(email, code)).status).toBe(400)
  })

  it('replaces the old code with a new request', async () => {
    const email = await member('resend')
    await requestCode(email)
    const first = await codeMail(email, 1)
    await allowAnotherRequest(email)
    await requestCode(email)
    const second = await codeMail(email, 2)
    expect(await liveCodes(email)).toHaveLength(1)
    if (first.code !== second.code) expect((await verifyCode(email, first.code)).status).toBe(400)
    expect((await verifyCode(email, second.code)).status).toBe(200)
  })

  it('starts one session from parallel verifies of the right code', async () => {
    const email = await member('parallel')
    await requestCode(email)
    const { code } = await codeMail(email)
    const answers = await Promise.all(Array.from({ length: 5 }, () => verifyCode(email, code)))
    expect(answers.filter((a) => a.status === 200)).toHaveLength(1)
    expect(answers.filter((a) => a.status === 400)).toHaveLength(4)
  })

  it('asks before the link signs in, then signs in on POST and uses the code up', async () => {
    await prisma.projectAuthConfig.update({ where: { projectId }, data: { appUrl: 'https://app.example.test' } })
    const email = await member('link')
    await requestCode(email)
    const { code, linkToken } = await codeMail(email)

    const page = await call('GET', `/auth/otp/link?token=${linkToken}`)
    expect(page.status).toBe(200)
    expect(String(page.body)).toContain('type the six-digit code')
    expect(page.headers.get('content-security-policy')).toContain("form-action 'self' https://app.example.test")
    // Opening the page used nothing up.
    expect(await liveCodes(email)).toHaveLength(1)

    const posted = await call('POST', '/auth/otp/link', `token=${linkToken}`, { 'content-type': 'application/x-www-form-urlencoded' })
    expect(posted.status).toBe(303)
    const location = posted.headers.get('location') ?? ''
    expect(location.startsWith('https://app.example.test#backenly_token=')).toBe(true)
    const token = decodeURIComponent(location.split('#backenly_token=')[1])
    expect((jwt.decode(token) as any).amr[0].method).toBe('otp')
    expect((await verifyCode(email, code)).status).toBe(400)
  })

  it('creates an account by code where sign-up is open, and never where it is closed', async () => {
    const newcomer = address('newcomer')
    await requestCode(newcomer)
    const { code } = await codeMail(newcomer)
    const created = await verifyCode(newcomer, code)
    expect(created.status).toBe(200)
    expect(await usersWith(newcomer)).toHaveLength(1)

    expect(await saveAuthEmailPolicy(projectId, { allowSignUps: false })).toMatchObject({ ok: true })
    try {
      const outsider = address('outsider')
      const asked = await requestCode(outsider, { createUser: true })
      expect(asked.status).toBe(200)
      expect(await settledMailCount(outsider)).toBe(0)
      expect(await usersWith(outsider)).toHaveLength(0)
    } finally {
      expect(await saveAuthEmailPolicy(projectId, { allowSignUps: true })).toMatchObject({ ok: true })
    }
  })

  it('signs in an account the team created through the admin users API', async () => {
    expect(await saveAuthEmailPolicy(projectId, { allowSignUps: false })).toMatchObject({ ok: true })
    try {
      const email = address('team-made')
      const created = await call('POST', '/auth/admin/users', { email, role: 'member' }, { 'x-api-key': serviceKey })
      expect(created.status).toBe(201)
      await requestCode(email, { createUser: false })
      const { code } = await codeMail(email)
      const signedIn = await verifyCode(email, code)
      expect(signedIn.status).toBe(200)
      expect(String(signedIn.body.data.user.id)).toBe(String(created.body.data.user.id))
    } finally {
      expect(await saveAuthEmailPolicy(projectId, { allowSignUps: true })).toMatchObject({ ok: true })
    }
  })

  it("counts only codes it mails against the project's hourly ceiling", async () => {
    const { consume } = await import('@/lib/security/auth-rate-limit')
    const { projectCodeCeilingKey } = await import('@/lib/services/end-user-email-codes')
    const { AUTH_LIMITS } = await import('@/lib/security/auth-rate-limit')
    const { limit, windowMs } = AUTH_LIMITS.endUserEmailSignIn.project
    const left = async () => (await consume(projectCodeCeilingKey(projectId), limit, windowMs)).remaining
    const before = await left()
    // Five addresses with no account, from five clients: each answered 200, none mailed.
    const strangers = [1, 2, 3, 4, 5].map((i) => address(`ceiling-${i}`))
    for (const [i, stranger] of strangers.entries()) {
      expect((await requestCode(stranger, { createUser: false }, `10.96.0.${i + 1}`)).status).toBe(200)
    }
    for (const stranger of strangers) expect(await settledMailCount(stranger)).toBe(0)
    // Only this check's own unit is gone, not the five requests'.
    expect(await left()).toBe(before - 1)

    // A code that is mailed counts.
    const known = await member('ceiling-known')
    expect((await requestCode(known, {}, '10.96.0.9')).status).toBe(200)
    await codeMail(known)
    expect(await left()).toBe(before - 3)
  })

  it('answers a second request to one address within the minute with 429 and Retry-After', async () => {
    const email = await member('cooldown')
    expect((await requestCode(email)).status).toBe(200)
    const second = await requestCode(email)
    expect(second.status).toBe(429)
    expect(Number(second.headers.get('retry-after'))).toBeGreaterThan(0)
  })

  it('stops guessing from one client after thirty verifies an hour', async () => {
    const from = '10.95.0.1'
    const statuses: number[] = []
    for (let i = 0; i < 31; i++) statuses.push((await verifyCode(address('guess'), '123456', from)).status)
    expect(statuses.slice(0, 30).every((s) => s === 400)).toBe(true)
    expect(statuses[30]).toBe(429)
  })

  it('answers through the web routes exactly as the runtime does', async () => {
    const email = await member('web')
    const res = await nextRequestCode(
      new NextRequest(`https://backenly.test/api/v1/${projectId}/auth/otp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': nextIp() },
        body: JSON.stringify({ email }),
      }),
      { params: Promise.resolve({ projectId }) },
    )
    expect(res.status).toBe(200)
    const { code } = await codeMail(email)
    const verified = await nextVerifyCode(
      new NextRequest(`https://backenly.test/api/v1/${projectId}/auth/otp/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': nextIp() },
        body: JSON.stringify({ email, token: code }),
      }),
      { params: Promise.resolve({ projectId }) },
    )
    expect(verified.status).toBe(200)
    expect((await verified.json()).data.token).toEqual(expect.any(String))
  })

  it('is what the SDK and its supabase-js entry point call', async () => {
    const email = await member('sdk')
    const sdk = new BackenlyClient({ projectId, apiKey: serviceKey, apiUrl: base })
    expect(await sdk.auth.requestEmailCode({ email })).toEqual({ message: expect.any(String) })
    const { code } = await codeMail(email)
    await expect(sdk.auth.verifyEmailCode({ email, code: code === '000000' ? '111111' : '000000' })).rejects.toMatchObject({
      code: 'INVALID_CODE',
      status: 400,
    })
    expect(sdk.getUserToken()).toBeNull()
    const signedIn = await sdk.auth.verifyEmailCode({ email, code })
    expect(sdk.getUserToken()).toBe(signedIn.token)
    const sessions = await sdk.auth.listSessions()
    expect(sessions.filter((s) => s.current)).toHaveLength(1)
    await sdk.auth.revokeSession(sessions.find((s) => s.current)!.id)
    expect(sdk.getUserToken()).toBeNull()

    const other = await member('sdk-compat')
    const sb = createSupabaseCompatClient(`${base}/api/v1/${projectId}`, serviceKey)
    expect(await sb.auth.signInWithOtp({ email: other })).toEqual({ data: { user: null, session: null }, error: null })
    const mail = await codeMail(other)
    const verified = await sb.auth.verifyOtp({ email: other, token: mail.code, type: 'email' })
    expect(verified.error).toBeNull()
    expect(verified.data.session?.access_token).toEqual(expect.any(String))
    expect((await sb.auth.verifyOtp({ email: other, token: mail.code, type: 'email' })).error).toMatchObject({ code: 'INVALID_CODE' })
  }, 60_000)
})
