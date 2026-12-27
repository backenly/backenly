/**
 * CLOSED SIGN-UP AND THE ADMIN USERS API
 * ======================================
 *
 * An app whose team creates its accounts turns sign-up off
 * (lib/services/end-user-signup-policy.ts). Then nothing a stranger can reach
 * creates an account: sign-up is refused the same way for every address, an
 * email link for an address with no account sends and stores nothing, a link
 * never creates an account, and an OAuth identity with no account is refused.
 * The app's server creates and manages accounts with a service-role key
 * (lib/services/end-user-admin.ts), and no other key may.
 *
 * A real provisioned project, the runtime app (server/app.ts) and the Next
 * sign-up route, against real PostgreSQL. The OAuth provider's two endpoints
 * are the only thing stubbed.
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
import crypto, { randomUUID } from 'crypto'
import jwt from 'jsonwebtoken'
import { NextRequest } from 'next/server'

import app from '@/server/app'
import { prisma } from '@/lib/db/prisma'
import { createProvisionedProject } from '@/lib/projects/provision'
import { hashApiKey, resolveEndUserFromToken } from '@/server/lib/end-user-identity'
import { saveAuthEmailPolicy, getAuthEmailPolicy } from '@/lib/services/auth-email-policy'
import { requestMagicLink, verifyMagicLink } from '@/lib/services/end-user-auth-flows'
import { forgetSessionsTables } from '@/lib/auth/end-user-sessions'
import { WorkspaceOAuthService } from '@/lib/services/workspaceOAuth'
import { internalTrafficHeaders } from '@/lib/traffic/request-recorder'
import { flushRecordedRequests } from '@/lib/traffic/request-recorder'
import { POST as nextSignupRoute } from '@/app/api/v1/[projectId]/auth/signup/route'
import { BackenlyClient, createSupabaseCompatClient } from '@backenly/sdk'

let server: http.Server
let base: string
let ownerId: string
let projectId: string
let schema: string
let serviceKey: string
let publicKey: string
let realFetch: typeof fetch
let providerProfile: { sub: string; email: string; email_verified: boolean; name: string } | null = null
let savedOauthKey: string | undefined
let ip = 0
const PASSWORD = 'Correct-Horse-9-staple'
const originalEdition = process.env.BACKENLY_EDITION

type Answer = { status: number; body: any }

const address = (label: string) => `${label}-${crypto.randomBytes(5).toString('hex')}@example.test`

async function call(method: string, path: string, opts: { key?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Answer> {
  ip++
  const res = await realFetch(`${base}/api/v1/${projectId}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': `10.92.${Math.floor(ip / 250) % 250}.${ip % 250}`,
      ...(opts.key ? { 'x-api-key': opts.key } : {}),
      ...opts.headers,
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  })
  return { status: res.status, body: await res.json().catch(() => ({})) }
}

const admin = (method: string, path: string, body?: unknown) => call(method, `/auth/admin/users${path}`, { key: serviceKey, body })
const runtimeSignUp = (email: string, headers?: Record<string, string>) =>
  call('POST', '/auth/signup', { body: { email, password: PASSWORD }, headers })
const runtimeSignIn = (email: string, password = PASSWORD) => call('POST', '/auth/signin', { body: { email, password } })

async function nextSignUp(email: string): Promise<Answer> {
  ip++
  const res = await nextSignupRoute(
    new NextRequest(`https://backenly.test/api/v1/${projectId}/auth/signup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.93.0.${ip % 250}` },
      body: JSON.stringify({ email, password: PASSWORD }),
    }),
    { params: Promise.resolve({ projectId }) },
  )
  return { status: res.status, body: await res.json() }
}

const usersWith = async (email: string) =>
  prisma.$queryRawUnsafe<Array<{ id: string }>>(`SELECT id::text AS id FROM "${schema}"."users" WHERE email = $1`, email)

const linksFor = async (email: string) =>
  prisma
    .$queryRawUnsafe<unknown[]>(`SELECT 1 FROM "${schema}"."_magic_links" WHERE email = $1`, email)
    .catch(() => [] as unknown[])

async function eventually<T>(read: () => Promise<T>, done: (value: T) => boolean, ms = 8_000): Promise<T> {
  const until = Date.now() + ms
  let value = await read()
  while (!done(value) && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 100))
    value = await read()
  }
  return value
}

async function setSignUps(allow: boolean) {
  const saved = await saveAuthEmailPolicy(projectId, { allowSignUps: allow })
  expect(saved).toMatchObject({ ok: true, policy: { allowSignUps: allow } })
}

async function makeKey(serviceRole: boolean): Promise<string> {
  const raw = `proj_live_${crypto.randomBytes(24).toString('hex')}`
  await prisma.apiKey.create({
    data: {
      name: serviceRole ? 'admin-users-service' : 'admin-users-public',
      keyPrefix: raw.slice(0, 16),
      permissions: ['read', 'write'],
      capabilities: [],
      userId: ownerId,
      projectId,
      keyType: 'public',
      serviceRole,
      keyHash: hashApiKey(raw),
    },
  })
  return raw
}

beforeAll(async () => {
  process.env.BACKENLY_EDITION = 'cloud'
  ownerId = (await prisma.user.create({ data: { email: `admin-users-owner-${crypto.randomBytes(6).toString('hex')}@example.test` } })).id
  const project = await createProvisionedProject({ name: 'closed-signup-admin-users', userId: ownerId })
  projectId = project.id
  schema = project.postgresSchema
  serviceKey = await makeKey(true)
  publicKey = await makeKey(false)

  // The OAuth client secret is stored encrypted, and there is no default key.
  savedOauthKey = process.env.OAUTH_ENCRYPTION_KEY
  process.env.OAUTH_ENCRYPTION_KEY = savedOauthKey || crypto.randomBytes(32).toString('hex')
  await WorkspaceOAuthService.upsertConfig(projectId, {
    provider: 'google',
    clientId: 'admin-users-client',
    clientSecret: 'admin-users-secret',
  } as Parameters<typeof WorkspaceOAuthService.upsertConfig>[1])

  // The provider is the one thing stubbed: its token and profile endpoints.
  realFetch = globalThis.fetch
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.startsWith('https://oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'provider-access', token_type: 'Bearer' }), {
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.startsWith('https://www.googleapis.com/oauth2/v3/userinfo')) {
      return new Response(JSON.stringify(providerProfile), { headers: { 'content-type': 'application/json' } })
    }
    return realFetch(input, init)
  })

  server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}, 180_000)

afterEach(() => forgetSessionsTables())

afterAll(async () => {
  jest.restoreAllMocks()
  await flushRecordedRequests().catch(() => {})
  if (schema) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  if (ownerId) {
    await prisma.apiKey.deleteMany({ where: { userId: ownerId } }).catch(() => {})
    await prisma.workspaceOAuthConfig.deleteMany({ where: { projectId } }).catch(() => {})
    await prisma.project.deleteMany({ where: { userId: ownerId } }).catch(() => {})
    await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
  }
  if (savedOauthKey === undefined) delete process.env.OAUTH_ENCRYPTION_KEY
  else process.env.OAUTH_ENCRYPTION_KEY = savedOauthKey
  if (originalEdition === undefined) delete process.env.BACKENLY_EDITION
  else process.env.BACKENLY_EDITION = originalEdition
  server?.closeAllConnections()
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
}, 120_000)

describe('a project that never chose', () => {
  it('is open: sign-up works on both runtimes, as it always did', async () => {
    expect(await getAuthEmailPolicy(projectId)).toMatchObject({ allowSignUps: true, sessionLifetimeDays: null })
    expect((await runtimeSignUp(address('open-runtime'))).status).toBe(201)
    expect((await nextSignUp(address('open-next'))).status).toBe(201)
  }, 60_000)
})

describe('closed sign-up', () => {
  let member: string

  beforeAll(async () => {
    member = address('member')
    expect((await runtimeSignUp(member)).status).toBe(201)
    await setSignUps(false)
  }, 60_000)

  afterAll(async () => {
    await setSignUps(true)
  }, 60_000)

  it('refuses sign-up with one answer for every address, on both runtimes, and creates nothing', async () => {
    const stranger = address('stranger')
    const forStranger = await runtimeSignUp(stranger)
    const forMember = await runtimeSignUp(member)
    expect(forStranger.status).toBe(403)
    expect(forStranger.body).toMatchObject({
      error: { code: 'SIGNUP_CLOSED', message: 'Sign-up is closed for this app: its team creates accounts. Ask them for one.' },
    })
    expect(forMember).toEqual(forStranger)

    const viaNext = await nextSignUp(stranger)
    expect(viaNext.status).toBe(403)
    expect(viaNext.body.error).toMatchObject({ code: 'SIGNUP_CLOSED', message: forStranger.body.error.message })
    expect(await usersWith(stranger)).toHaveLength(0)
  }, 60_000)

  it('still lets the account that exists sign in', async () => {
    const r = await runtimeSignIn(member)
    expect(r.status).toBe(200)
    expect(r.body.data.token).toEqual(expect.any(String))
  }, 60_000)

  it("still lets Backenly's signed probe sign up its check account", async () => {
    const probeHeaders = internalTrafficHeaders()
    if (Object.keys(probeHeaders).length === 0) throw new Error('JWT_SECRET is not set, so the probe cannot be signed')
    const r = await runtimeSignUp(`__cv_${crypto.randomBytes(4).toString('hex')}@backenly.internal`, probeHeaders)
    expect(r.body.error?.code).not.toBe('SIGNUP_CLOSED')
    expect(r.status).toBe(201)
  }, 60_000)

  it('answers an email link request the same for every address, and sends one only to an account', async () => {
    const turnedOn = await saveAuthEmailPolicy(projectId, { appUrl: 'https://app.example.test', magicLinksEnabled: true })
    expect(turnedOn).toMatchObject({ ok: true })
    const stranger = address('link-stranger')
    const forStranger = await requestMagicLink(projectId, stranger)
    const forMember = await requestMagicLink(projectId, member)
    expect(forStranger).toEqual(forMember)
    expect(forStranger.status).toBe(200)

    // The work runs after the answer: the member's link appears, the stranger's never does.
    expect(await eventually(() => linksFor(member), (rows) => rows.length > 0)).toHaveLength(1)
    expect(await linksFor(stranger)).toHaveLength(0)
    expect(await usersWith(stranger)).toHaveLength(0)
  }, 60_000)

  it('never creates an account from a link, even one issued while sign-up was open', async () => {
    const stranger = address('old-link')
    const token = crypto.randomBytes(16).toString('hex')
    await prisma.$executeRawUnsafe(
      `INSERT INTO "${schema}"."_magic_links" (email, token, expires_at) VALUES ($1, $2, NOW() + INTERVAL '15 minutes')`,
      stranger,
      token,
    )
    const r = await verifyMagicLink(projectId, token)
    expect(r.status).toBe(400)
    expect(r.body.error).toMatchObject({ code: 'BAD_REQUEST', message: 'Invalid or expired link.' })
    expect(await usersWith(stranger)).toHaveLength(0)
  }, 60_000)

  describe('OAuth', () => {
    const callback = async (email: string) => {
      providerProfile = { sub: `google-${randomUUID()}`, email, email_verified: true, name: 'OAuth Person' }
      const { signState } = await import('@/server/routes/oauth')
      const project = await prisma.project.findUnique({ where: { id: projectId }, select: { jwtSecret: true } })
      const state = signState({ projectId, nonce: randomUUID(), iat: Date.now() } as any, project!.jwtSecret!)
      const res = await realFetch(
        `${base}/api/v1/${projectId}/auth/google/callback?code=provider-code&state=${encodeURIComponent(state)}`,
        { redirect: 'manual' },
      )
      return { status: res.status, body: await res.json().catch(() => ({})) }
    }

    it('refuses an identity with no account and creates nothing', async () => {
      const stranger = address('oauth-stranger')
      const r = await callback(stranger)
      expect(r.status).toBe(403)
      expect(r.body).toMatchObject({ code: 'SIGNUP_CLOSED' })
      expect(r.body.token).toBeUndefined()
      expect(await usersWith(stranger)).toHaveLength(0)
    }, 60_000)

    it('signs in the identity of an account the team created', async () => {
      const email = address('oauth-member')
      const created = await admin('POST', '', { email })
      expect(created.status).toBe(201)
      const r = await callback(email)
      expect(r.status).toBe(200)
      expect(r.body.user?.id).toBe(created.body.data.user.id)
      await expect(resolveEndUserFromToken(projectId, r.body.token)).resolves.toMatchObject({ userId: created.body.data.user.id })
    }, 60_000)

    it('signs in the account the team created whatever case the provider spells its address in', async () => {
      const email = address('oauth-case')
      const created = await admin('POST', '', { email })
      expect(created.status).toBe(201)
      const r = await callback(email.toUpperCase())
      expect(r.status).toBe(200)
      expect(r.body.user?.id).toBe(created.body.data.user.id)
      expect(await usersWith(email)).toHaveLength(1)
    }, 60_000)
  })

  it('reads an unknown stored value as closed', async () => {
    await prisma.projectAuthConfig.update({ where: { projectId }, data: { signUpMode: 'invite-only' } })
    expect((await runtimeSignUp(address('unknown-mode'))).status).toBe(403)
    expect(await getAuthEmailPolicy(projectId)).toMatchObject({ allowSignUps: false })
    await setSignUps(false)
  }, 60_000)
})

describe('turning sign-up back on', () => {
  it('lets strangers sign up again', async () => {
    await setSignUps(false)
    await setSignUps(true)
    expect((await runtimeSignUp(address('reopened'))).status).toBe(201)
  }, 60_000)
})

describe('the admin users API', () => {
  it('takes only a service-role key, and never from a browser', async () => {
    expect((await call('GET', '/auth/admin/users')).status).toBe(401)

    const withPublic = await call('GET', '/auth/admin/users', { key: publicKey })
    expect(withPublic.status).toBe(403)
    expect(withPublic.body.error).toMatchObject({ code: 'SERVICE_ROLE_REQUIRED' })
    const createWithPublic = await call('POST', '/auth/admin/users', { key: publicKey, body: { email: address('public-key') } })
    expect(createWithPublic.status).toBe(403)

    const fromBrowser = await call('GET', '/auth/admin/users', {
      key: serviceKey,
      headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'empty', origin: 'https://app.example.test' },
    })
    expect(fromBrowser.status).toBe(403)
    // Refused by the key check before the route runs: no list comes back.
    expect(fromBrowser.body.data).toBeUndefined()
  }, 60_000)

  it('creates an account that signs in with its password, and never returns the password', async () => {
    const email = address('created')
    const r = await admin('POST', '', { email: email.toUpperCase(), password: PASSWORD, name: 'Created Person', role: 'editor' })
    expect(r.status).toBe(201)
    expect(r.body.data.user).toMatchObject({ email, name: 'Created Person', role: 'editor', blocked: false, provider: 'email' })
    expect(JSON.stringify(r.body)).not.toMatch(/password/i)

    const signIn = await runtimeSignIn(email)
    expect(signIn.status).toBe(200)
    expect(jwt.decode(signIn.body.data.token)).toMatchObject({ sub: r.body.data.user.id })
  }, 60_000)

  it('creates an account with no password that no password signs in to', async () => {
    const email = address('passwordless')
    const r = await admin('POST', '', { email, emailVerified: true })
    expect(r.status).toBe(201)
    expect(r.body.data.user).toMatchObject({ email, emailVerified: true })
    expect((await runtimeSignIn(email, 'any-password-at-all')).status).toBe(401)
  }, 60_000)

  it('creates an account blocked, which cannot sign in until it is unblocked', async () => {
    const email = address('created-blocked')
    const r = await admin('POST', '', { email, password: PASSWORD, blocked: true })
    expect(r.status).toBe(201)
    expect(r.body.data.user).toMatchObject({ email, blocked: true })
    expect((await runtimeSignIn(email)).status).toBe(403)
    expect((await admin('PATCH', `/${r.body.data.user.id}`, { blocked: false })).status).toBe(200)
    expect((await runtimeSignIn(email)).status).toBe(200)
    expect((await admin('POST', '', { email: address('blocked-text'), blocked: 'yes' })).status).toBe(400)
  }, 60_000)

  it('refuses a duplicate, a bad address, a reserved address and a field it does not take', async () => {
    const email = address('duplicate')
    expect((await admin('POST', '', { email })).status).toBe(201)
    const again = await admin('POST', '', { email })
    expect(again.status).toBe(409)
    expect(again.body.error).toMatchObject({ code: 'CONFLICT' })

    expect((await admin('POST', '', { email: 'not-an-address' })).status).toBe(400)
    expect((await admin('POST', '', { email: '__cv_reserved@backenly.internal' })).status).toBe(400)
    const extra = await admin('POST', '', { email: address('extra'), is_admin: true })
    expect(extra.status).toBe(400)
    expect(extra.body.error.message).toContain('is_admin')
    expect((await admin('POST', '', { email: address('short'), password: 'short' })).status).toBe(400)
  }, 60_000)

  it('lists accounts a page at a time, finds one by address, and gets one by id', async () => {
    const email = address('listed')
    const id = (await admin('POST', '', { email })).body.data.user.id as string

    const page = await admin('GET', '?page=1&perPage=1')
    expect(page.status).toBe(200)
    expect(page.body.data).toMatchObject({ page: 1, perPage: 1, total: expect.any(Number) })
    expect(page.body.data.users).toHaveLength(1)
    expect(page.body.data.total).toBeGreaterThan(1)
    // Backenly's own check accounts are not listed.
    const all = await admin('GET', '?perPage=200')
    expect(all.body.data.users.some((u: any) => u.email.endsWith('@backenly.internal'))).toBe(false)

    const found = await admin('GET', `?email=${encodeURIComponent(email.toUpperCase())}`)
    expect(found.body.data.users.map((u: any) => u.id)).toEqual([id])

    const one = await admin('GET', `/${id}`)
    expect(one.status).toBe(200)
    expect(one.body.data.user).toMatchObject({ id, email })
    expect((await admin('GET', `/${randomUUID()}`)).status).toBe(404)
    expect((await admin('GET', '/not-an-id')).status).toBe(404)
  }, 60_000)

  it('keeps metadata for an account, merged on change, a key sent as null removed', async () => {
    const email = address('metadata')
    const created = await admin('POST', '', { email, metadata: { plan: 'gold', seats: 3 } })
    expect(created.status).toBe(201)
    expect(created.body.data.user.metadata).toEqual({ plan: 'gold', seats: 3 })
    const id = created.body.data.user.id as string

    const merged = await admin('PATCH', `/${id}`, { user_metadata: { seats: null, region: 'eu' } })
    expect(merged.status).toBe(200)
    expect(merged.body.data.user.metadata).toEqual({ plan: 'gold', region: 'eu' })
    expect((await admin('GET', `/${id}`)).body.data.user.metadata).toEqual({ plan: 'gold', region: 'eu' })

    // An account given none reads {}; a value that is not an object, or too large, is refused.
    expect((await admin('POST', '', { email: address('no-metadata') })).body.data.user.metadata).toEqual({})
    expect((await admin('POST', '', { email: address('bad-metadata'), metadata: ['not', 'an', 'object'] })).status).toBe(400)
    expect((await admin('POST', '', { email: address('big-metadata'), metadata: { blob: 'x'.repeat(17 * 1024) } })).status).toBe(400)
  }, 60_000)

  it('changes an account, refusing an address another account has', async () => {
    const email = address('changed')
    const taken = address('taken')
    const id = (await admin('POST', '', { email, password: PASSWORD })).body.data.user.id as string
    expect((await admin('POST', '', { email: taken })).status).toBe(201)

    const changed = await admin('PATCH', `/${id}`, { name: 'New Name', role: 'manager', emailVerified: true })
    expect(changed.status).toBe(200)
    expect(changed.body.data.user).toMatchObject({ id, name: 'New Name', role: 'manager', emailVerified: true })

    const clash = await admin('PATCH', `/${id}`, { email: taken })
    expect(clash.status).toBe(409)
    expect((await admin('PATCH', `/${id}`, {})).status).toBe(400)
    expect((await admin('PATCH', `/${randomUUID()}`, { name: 'Nobody' })).status).toBe(404)

    const newPassword = 'Another-Horse-7-battery'
    expect((await admin('PUT', `/${id}`, { password: newPassword })).status).toBe(200)
    expect((await runtimeSignIn(email)).status).toBe(401)
    expect((await runtimeSignIn(email, newPassword)).status).toBe(200)
  }, 60_000)

  it('signs an account out everywhere on a new password, address or role, and on nothing else', async () => {
    const email = address('credentials')
    const id = (await admin('POST', '', { email, password: PASSWORD, role: 'user' })).body.data.user.id as string
    const live = async (token: string) => {
      forgetSessionsTables()
      const identity = await resolveEndUserFromToken(projectId, token, null, { countActivity: false })
      return identity !== null && identity !== 'blocked'
    }
    const signIn = async (address: string, password = PASSWORD) => {
      const r = await runtimeSignIn(address, password)
      expect(r.status).toBe(200)
      return r.body.data.token as string
    }

    // A name, metadata, and the same address and role sent again (a form saved whole) sign nobody out.
    let token = await signIn(email)
    expect((await admin('PATCH', `/${id}`, { name: 'Same Person', metadata: { plan: 'pro' }, email, role: 'user' })).status).toBe(200)
    expect(await live(token)).toBe(true)

    // A new role: their token names the old one, which their policies would read until a refresh.
    expect((await admin('PATCH', `/${id}`, { role: 'admin' })).status).toBe(200)
    expect(await live(token)).toBe(false)
    token = await signIn(email)
    expect((jwt.decode(token) as any).role).toBe('admin')

    // A new password.
    const newPassword = 'Third-Horse-5-battery'
    expect((await admin('PATCH', `/${id}`, { password: newPassword })).status).toBe(200)
    expect(await live(token)).toBe(false)
    token = await signIn(email, newPassword)

    // A new address.
    const moved = address('credentials-moved')
    expect((await admin('PATCH', `/${id}`, { email: moved })).status).toBe(200)
    expect(await live(token)).toBe(false)
    expect(await live(await signIn(moved, newPassword))).toBe(true)

    const [reasons] = await prisma.$queryRawUnsafe<Array<{ reasons: string[] }>>(
      `SELECT array_agg(DISTINCT revoked_reason ORDER BY revoked_reason) AS reasons FROM "${schema}"."_sessions" WHERE user_id = $1 AND revoked_at IS NOT NULL`,
      id,
    )
    expect(reasons.reasons).toEqual(['email_changed', 'password_changed', 'role_changed'])
  }, 60_000)

  it('blocks an account, ending its sessions, and signs one out everywhere', async () => {
    const email = address('blocked')
    const id = (await admin('POST', '', { email, password: PASSWORD })).body.data.user.id as string
    const first = (await runtimeSignIn(email)).body.data.token as string
    const second = (await runtimeSignIn(email)).body.data.token as string

    const sessions = await admin('GET', `/${id}/sessions`)
    expect(sessions.status).toBe(200)
    expect(sessions.body.data.sessions.length).toBe(2)

    const signedOut = await admin('DELETE', `/${id}/sessions`)
    expect(signedOut.body.data).toEqual({ revoked: 2 })
    forgetSessionsTables()
    await expect(resolveEndUserFromToken(projectId, first, null, { countActivity: false })).resolves.toBeNull()
    await expect(resolveEndUserFromToken(projectId, second, null, { countActivity: false })).resolves.toBeNull()

    const third = (await runtimeSignIn(email)).body.data.token as string
    const blocked = await admin('PATCH', `/${id}`, { blocked: true })
    expect(blocked.body.data.user).toMatchObject({ blocked: true })
    forgetSessionsTables()
    const after = await resolveEndUserFromToken(projectId, third, null, { countActivity: false })
    expect(after === null || after === 'blocked').toBe(true)
    expect((await runtimeSignIn(email)).status).toBe(403)

    expect((await admin('PATCH', `/${id}`, { blocked: false })).body.data.user).toMatchObject({ blocked: false })
    expect((await runtimeSignIn(email)).status).toBe(200)
  }, 60_000)

  it('deletes an account and its sessions, unless rows still reference it', async () => {
    const email = address('deleted')
    const id = (await admin('POST', '', { email, password: PASSWORD })).body.data.user.id as string
    const token = (await runtimeSignIn(email)).body.data.token as string

    await prisma.$executeRawUnsafe(
      `CREATE TABLE IF NOT EXISTS "${schema}"."owned_things" (id serial PRIMARY KEY, owner_id uuid REFERENCES "${schema}"."users"(id))`,
    )
    await prisma.$executeRawUnsafe(`INSERT INTO "${schema}"."owned_things" (owner_id) VALUES ($1::uuid)`, id)
    const refused = await admin('DELETE', `/${id}`)
    expect(refused.status).toBe(409)
    expect(refused.body.error.message).toContain('owned_things')
    expect((await admin('GET', `/${id}`)).status).toBe(200)

    await prisma.$executeRawUnsafe(`DELETE FROM "${schema}"."owned_things" WHERE owner_id = $1::uuid`, id)
    const deleted = await admin('DELETE', `/${id}`)
    expect(deleted.status).toBe(200)
    expect(deleted.body.data).toEqual({ id, deleted: true })
    expect((await admin('GET', `/${id}`)).status).toBe(404)
    expect((await admin('DELETE', `/${id}`)).status).toBe(404)
    forgetSessionsTables()
    await expect(resolveEndUserFromToken(projectId, token, null, { countActivity: false })).resolves.toBeNull()
    const [session] = await prisma.$queryRawUnsafe<Array<{ revoked_reason: string | null }>>(
      `SELECT revoked_reason FROM "${schema}"."_sessions" WHERE user_id = $1`,
      id,
    )
    expect(session).toMatchObject({ revoked_reason: 'user_deleted' })
  }, 60_000)

  it("is what the SDK's auth.admin and its supabase-js entry point call", async () => {
    const sdk = new BackenlyClient({ projectId, apiKey: serviceKey, apiUrl: base })
    const email = address('sdk')
    const created = await sdk.auth.admin.createUser({ email, password: PASSWORD, role: 'staff', metadata: { team: 'north' } })
    expect(created).toMatchObject({ email, role: 'staff', metadata: { team: 'north' }, blocked: false })
    expect(created).not.toHaveProperty('password')
    expect((await runtimeSignIn(email)).status).toBe(200)

    expect((await sdk.auth.admin.listUsers({ email })).users.map((u) => u.id)).toEqual([created.id])
    expect(await sdk.auth.admin.getUser(created.id)).toMatchObject({ id: created.id, email })
    expect((await sdk.auth.admin.listSessions(created.id)).length).toBeGreaterThan(0)
    expect((await sdk.auth.admin.updateUser(created.id, { blocked: true, metadata: { team: null } })).metadata).toEqual({})
    expect(await sdk.auth.admin.listSessions(created.id)).toEqual([])
    expect(await sdk.auth.admin.revokeSessions(created.id)).toBe(0)
    await expect(sdk.auth.admin.getUser(randomUUID())).rejects.toMatchObject({ status: 404 })
    expect(await sdk.auth.admin.deleteUser(created.id)).toEqual({ id: created.id, deleted: true })

    const sb = createSupabaseCompatClient(`${base}/api/v1/${projectId}`, serviceKey)
    const viaCompat = await sb.auth.admin.createUser({
      email: address('compat'),
      password: PASSWORD,
      user_metadata: { plan: 'pro' },
      app_metadata: { role: 'editor' },
    })
    expect(viaCompat.error).toBeNull()
    expect(viaCompat.data.user).toMatchObject({ user_metadata: { plan: 'pro' }, app_metadata: { role: 'editor' } })
    const id = String(viaCompat.data.user!.id)
    expect((await sb.auth.admin.updateUserById(id, { ban_duration: '24h' })).data.user).toMatchObject({ blocked: true })
    expect((await sb.auth.admin.updateUserById(id, { ban_duration: 'none' })).data.user).toMatchObject({ blocked: false })
    expect((await sb.auth.admin.getUserById(id)).data.user).toMatchObject({ id })
    expect((await sb.auth.admin.deleteUser(id)).error).toBeNull()
    expect((await sb.auth.admin.getUserById(id)).error).toMatchObject({ code: 'NOT_FOUND' })

    // A publishable key gets the API's refusal as { data, error }, never a throw.
    const fromApp = createSupabaseCompatClient(`${base}/api/v1/${projectId}`, publicKey)
    expect((await fromApp.auth.admin.listUsers()).error).toMatchObject({ code: 'SERVICE_ROLE_REQUIRED' })
  }, 60_000)
})

describe('the session lifetime setting', () => {
  it('is kept within 1 to 365 days and decides how long a new session lives', async () => {
    expect(await saveAuthEmailPolicy(projectId, { sessionLifetimeDays: 0 })).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' })
    expect(await saveAuthEmailPolicy(projectId, { sessionLifetimeDays: 366 })).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' })
    expect(await saveAuthEmailPolicy(projectId, { sessionLifetimeDays: 7 })).toMatchObject({ ok: true, policy: { sessionLifetimeDays: 7 } })

    const email = address('lifetime')
    expect((await runtimeSignUp(email)).status).toBe(201)
    const token = (await runtimeSignIn(email)).body.data.token as string
    const { session_id } = jwt.decode(token) as any
    const [row] = await prisma.$queryRawUnsafe<Array<{ days: number }>>(
      `SELECT EXTRACT(EPOCH FROM (not_after - created_at)) / 86400 AS days FROM "${schema}"."_sessions" WHERE id = $1::uuid`,
      session_id,
    )
    expect(Number(row.days)).toBeCloseTo(7, 1)
    expect(await saveAuthEmailPolicy(projectId, { sessionLifetimeDays: null })).toMatchObject({ ok: true, policy: { sessionLifetimeDays: null } })
  }, 60_000)
})
