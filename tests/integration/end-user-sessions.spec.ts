/**
 * AN END USER'S SESSIONS
 * ======================
 *
 * Every sign-in starts a session (lib/auth/end-user-sessions.ts): a row in the
 * project's `_sessions` table and a token carrying sub, session_id, amr, aal
 * and auth_time. Before sessions, a token was a jti and an expiry: a refresh
 * signed a new one and the old one kept working, nothing said how or when the
 * user had signed in, and signing out one device could not be told apart from
 * the others.
 *
 * Real provisioned project, the real routes and the shared check every data
 * door makes (server/lib/end-user-identity.ts), against real PostgreSQL.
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

import crypto from 'crypto'
import http from 'http'
import type { AddressInfo } from 'net'
import jwt from 'jsonwebtoken'
import { NextRequest } from 'next/server'

import { prisma } from '@/lib/db/prisma'
import { createProvisionedProject } from '@/lib/projects/provision'
import { resolveJwtSecret } from '@/lib/services/jwtSecretManager'
import { resolveEndUserFromToken } from '@/server/lib/end-user-identity'
import { issueEndUserSession } from '@/lib/auth/end-user-session'
import { ACCESS_TOKEN_LIFETIME_SECONDS, forgetSessionsTables, REFRESH_REUSE_GRACE_SECONDS } from '@/lib/auth/end-user-sessions'
import { clearRequestModeCache } from '@/lib/security/security-mode'
import { realtimeRefusal } from '@/lib/realtime/visibility'
import { executeAction } from '@/lib/ai/minimal-executor'
import { POST as signupRoute } from '@/app/api/v1/[projectId]/auth/signup/route'
import { POST as signinRoute } from '@/app/api/v1/[projectId]/auth/signin/route'
import { POST as refreshRoute } from '@/app/api/v1/[projectId]/auth/refresh-token/route'
import { POST as logoutRoute } from '@/app/api/v1/[projectId]/auth/logout/route'
import { GET as sessionsRoute } from '@/app/api/v1/[projectId]/auth/sessions/route'
import { DELETE as revokeRoute } from '@/app/api/v1/[projectId]/auth/sessions/[sessionId]/route'

let ownerId: string
let projectId: string
let schema: string
let ip = 0
const PASSWORD = 'Correct-Horse-9-staple'
const originalEdition = process.env.BACKENLY_EDITION

type Answer = { status: number; body: any }

async function post(route: (req: NextRequest, ctx: any) => Promise<Response>, action: string, body: unknown, token?: string): Promise<Answer> {
  ip++
  const res = await route(
    new NextRequest(`https://backenly.test/api/v1/${projectId}/auth/${action}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': `10.91.0.${ip % 250}`,
        'user-agent': 'sessions-suite',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ projectId }) },
  )
  return { status: res.status, body: await res.json() }
}

const signIn = async (email: string) => {
  const r = await post(signinRoute, 'signin', { email, password: PASSWORD })
  expect(r.status).toBe(200)
  return r.body.data.token as string
}
const refresh = (token: string) => post(refreshRoute, 'refresh-token', {}, token)
const logout = (token: string, scope?: string) => post(logoutRoute, 'logout', scope ? { scope } : {}, token)
const claims = (token: string) => jwt.decode(token) as any
/** The shared check every data door makes: the user's id, or null. */
const userOf = async (token: string) => {
  const identity = await resolveEndUserFromToken(projectId, token, null, { countActivity: false })
  return identity && identity !== 'blocked' ? identity.userId : identity
}
const rowOf = async (sessionId: string) =>
  (await prisma.$queryRawUnsafe<any[]>(`SELECT * FROM "${schema}"."_sessions" WHERE id = $1::uuid`, sessionId))[0]

async function newUser(): Promise<{ id: string; email: string; token: string }> {
  const email = `session-${crypto.randomBytes(5).toString('hex')}@example.test`
  const r = await post(signupRoute, 'signup', { email, password: PASSWORD, name: 'Session User' })
  expect(r.status).toBe(201)
  return { id: String(r.body.data.user.id), email, token: r.body.data.token }
}

async function projectSecret(): Promise<string> {
  const p = await prisma.project.findUnique({ where: { id: projectId }, select: { jwtSecret: true } })
  return resolveJwtSecret(p!.jwtSecret!)
}

/** A token as sign-in issued them before sessions: no session_id, issued at `iat` (seconds; now when absent). */
async function legacyToken(user: { id: string; email: string }, iat?: number): Promise<string> {
  return jwt.sign(
    { userId: user.id, email: user.email, projectId, role: 'user', jti: crypto.randomUUID(), ...(iat !== undefined ? { iat } : {}) },
    await projectSecret(),
    { algorithm: 'HS256', expiresIn: 3600 },
  )
}

/** `token`'s own claims signed again with `over` on top: the same session, as a token the project signed. */
async function resigned(token: string, over: Record<string, unknown>): Promise<string> {
  const { exp: _exp, iat: _iat, ...rest } = claims(token)
  return jwt.sign({ ...rest, iat: Math.floor(Date.now() / 1000), ...over }, await projectSecret(), { algorithm: 'HS256', noTimestamp: false })
}

const secondsFromNow = (value: Date | string | null) => (value === null ? null : Math.round((new Date(value).getTime() - Date.now()) / 1000))

beforeAll(async () => {
  process.env.BACKENLY_EDITION = 'cloud'
  ownerId = (await prisma.user.create({ data: { email: `sessions-owner-${crypto.randomBytes(6).toString('hex')}@example.test` } })).id
  const project = await createProvisionedProject({ name: 'end-user-sessions', userId: ownerId })
  projectId = project.id
  schema = project.postgresSchema
}, 120_000)

afterEach(() => {
  forgetSessionsTables()
  clearRequestModeCache()
})

afterAll(async () => {
  if (schema) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  if (ownerId) {
    await prisma.project.deleteMany({ where: { userId: ownerId } }).catch(() => {})
    await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
  }
  if (originalEdition === undefined) delete process.env.BACKENLY_EDITION
  else process.env.BACKENLY_EDITION = originalEdition
}, 120_000)

describe('a sign-in', () => {
  it('starts a session whose signed token says who, which session, how and when', async () => {
    const before = Math.floor(Date.now() / 1000) - 5
    const user = await newUser()
    const verified = jwt.verify(user.token, await projectSecret(), { algorithms: ['HS256'] }) as any
    expect(verified).toMatchObject({ sub: user.id, userId: expect.anything(), aal: 'aal1' })
    expect(verified.session_id).toMatch(/^[0-9a-f-]{36}$/)
    expect(verified.amr).toEqual([{ method: 'password', timestamp: verified.auth_time }])
    expect(verified.auth_time).toBeGreaterThanOrEqual(before)
    const row = await rowOf(verified.session_id)
    expect(row).toMatchObject({ user_id: user.id, current_jti: verified.jti, aal: 'aal1', revoked_at: null, user_agent: 'sessions-suite' })
    expect(await userOf(user.token)).toBe(user.id)
  })

  it('always starts a new session, so its sign-in time is the sign-in', async () => {
    const user = await newUser()
    const again = await signIn(user.email)
    expect(claims(again).session_id).not.toBe(claims(user.token).session_id)
    expect(await userOf(user.token)).toBe(user.id)
    expect(await userOf(again)).toBe(user.id)
  })

  it("from a function's createSession names its own method", async () => {
    const user = await newUser()
    const { token } = await issueEndUserSession(projectId, user.id)
    expect(claims(token).amr).toEqual([{ method: 'custom', timestamp: claims(token).auth_time }])
    expect(await userOf(token)).toBe(user.id)
  })
})

describe('a refresh', () => {
  it('keeps the session, its sign-in method and time, and retires the replaced token after the grace', async () => {
    const user = await newUser()
    const first = claims(user.token)
    const r = await refresh(user.token)
    expect(r.status).toBe(200)
    const next = claims(r.body.data.token)
    expect(next).toMatchObject({ session_id: first.session_id, auth_time: first.auth_time, amr: first.amr, sub: user.id })
    expect(next.jti).not.toBe(first.jti)
    // Within the grace both work: a request already in flight is not cut off.
    expect(await userOf(user.token)).toBe(user.id)
    expect(await userOf(r.body.data.token)).toBe(user.id)

    await prisma.$executeRawUnsafe(
      `UPDATE "${schema}"."_sessions" SET rotated_at = now() - make_interval(secs => $2) WHERE id = $1::uuid`,
      first.session_id,
      REFRESH_REUSE_GRACE_SECONDS + 1,
    )
    forgetSessionsTables()
    expect(await userOf(user.token)).toBeNull()
    expect(await userOf(r.body.data.token)).toBe(user.id)
    // The replaced token cannot be refreshed into a live one either.
    expect((await refresh(user.token)).status).toBe(401)
  })

  it('racing another on the same token leaves both holding a working token', async () => {
    const user = await newUser()
    const [a, b] = await Promise.all([refresh(user.token), refresh(user.token)])
    expect([a.status, b.status]).toEqual([200, 200])
    expect(claims(a.body.data.token).jti).toBe(claims(b.body.data.token).jti)
    expect(await userOf(a.body.data.token)).toBe(user.id)
    expect(await userOf(b.body.data.token)).toBe(user.id)
  })

  it('refuses a session past its absolute limit', async () => {
    const user = await newUser()
    await prisma.$executeRawUnsafe(
      `UPDATE "${schema}"."_sessions" SET not_after = now() - interval '1 second' WHERE id = $1::uuid`,
      claims(user.token).session_id,
    )
    forgetSessionsTables()
    expect(await userOf(user.token)).toBeNull()
    expect((await refresh(user.token)).status).toBe(401)
  })
})

describe("a session's absolute limit", () => {
  const DAY = 24 * 60 * 60

  it('is none on a project that set none, so its users are never signed out for time, as before sessions', async () => {
    const user = await newUser()
    expect((await rowOf(claims(user.token).session_id)).not_after).toBeNull()
    const { exp, iat } = claims(user.token)
    expect(exp - iat).toBe(ACCESS_TOKEN_LIFETIME_SECONDS)
    const r = await refresh(user.token)
    expect(r.status).toBe(200)
    expect(claims(r.body.data.token).exp - claims(r.body.data.token).iat).toBe(ACCESS_TOKEN_LIFETIME_SECONDS)
  })

  it("is 30 days on a project whose migrations manage its security, and the project's own once it sets one", async () => {
    await prisma.project.update({ where: { id: projectId }, data: { securityMode: 'customer' } as any })
    try {
      clearRequestModeCache()
      const user = await newUser()
      expect(secondsFromNow((await rowOf(claims(user.token).session_id)).not_after)).toBeGreaterThan(30 * DAY - 120)
      expect(secondsFromNow((await rowOf(claims(user.token).session_id)).not_after)).toBeLessThanOrEqual(30 * DAY)

      const { saveAuthEmailPolicy } = await import('@/lib/services/auth-email-policy')
      expect(await saveAuthEmailPolicy(projectId, { sessionLifetimeDays: 2 })).toMatchObject({ ok: true, policy: { sessionLifetimeDays: 2 } })
      const later = await signIn(user.email)
      const limit = secondsFromNow((await rowOf(claims(later).session_id)).not_after)!
      expect(limit).toBeGreaterThan(2 * DAY - 120)
      expect(limit).toBeLessThanOrEqual(2 * DAY)
      // A token never outlives its session.
      expect(claims(later).exp - claims(later).iat).toBeLessThanOrEqual(2 * DAY)
      // The session started before keeps the limit it started with.
      expect(secondsFromNow((await rowOf(claims(user.token).session_id)).not_after)).toBeGreaterThan(29 * DAY)
      expect(await saveAuthEmailPolicy(projectId, { sessionLifetimeDays: 0 })).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' })
    } finally {
      await prisma.projectAuthConfig.updateMany({ where: { projectId }, data: { sessionLifetimeDays: null } as any })
      await prisma.project.update({ where: { id: projectId }, data: { securityMode: 'managed' } as any })
    }
  })
})

describe('a token fresh from a refresh on another process', () => {
  it('is accepted at once, though this process cached the session as it was before', async () => {
    const user = await newUser()
    // This process reads the session, and keeps it for a few seconds.
    expect(await userOf(user.token)).toBe(user.id)
    // Another process refreshes it: the row moves on, and this process's cache does not hear of it.
    const next = crypto.randomUUID()
    await prisma.$executeRawUnsafe(
      `UPDATE "${schema}"."_sessions" SET previous_jti = current_jti, current_jti = $2, rotated_at = now() WHERE id = $1::uuid`,
      claims(user.token).session_id,
      next,
    )
    const fresh = await resigned(user.token, { jti: next, exp: Math.floor(Date.now() / 1000) + 600 })
    expect(await userOf(fresh)).toBe(user.id)
    // A token the session never had is still refused.
    expect(await userOf(await resigned(user.token, { jti: crypto.randomUUID(), exp: Math.floor(Date.now() / 1000) + 600 }))).toBeNull()
  })
})

describe('a session ended somewhere else', () => {
  // Another process ends it, so nothing in this one is told: what
  // forgetSessionsTables() used to stand in for. Each process kept a session's
  // row for five seconds, and went on answering from it.
  const endedElsewhere = (token: string) =>
    prisma.$executeRawUnsafe(`UPDATE "${schema}"."_sessions" SET revoked_at = now() WHERE id = $1::uuid`, claims(token).session_id)

  it('is refused on the very next request, though this process served it a moment ago', async () => {
    const user = await newUser()
    for (let i = 0; i < 3; i++) expect(await userOf(user.token)).toBe(user.id)
    await endedElsewhere(user.token)
    expect(await userOf(user.token)).toBeNull()
  })

  it('is refused at once for a token from before sessions too', async () => {
    const user = await newUser()
    const old = await legacyToken(user, Math.floor(Date.now() / 1000) - 60)
    expect(await userOf(old)).toBe(user.id)
    await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "${schema}"."_session_cutoffs" (user_id text PRIMARY KEY, not_before timestamptz NOT NULL)`)
    await prisma.$executeRawUnsafe(
      `INSERT INTO "${schema}"."_session_cutoffs" VALUES ($1, now() + interval '1 second') ON CONFLICT (user_id) DO UPDATE SET not_before = EXCLUDED.not_before`,
      user.id,
    )
    expect(await userOf(old)).toBeNull()
  })

  it('ends a realtime stream at its next check, and a refresh on the same device does not', async () => {
    const user = await newUser()
    const { session_id, auth_time, amr, aal } = claims(user.token)
    const stream = {
      projectId, endUserId: user.id, endUserRole: 'user', serviceRole: false,
      endUserClaims: { email: null, session: { session_id, auth_time, amr, aal }, iat: null, exp: null },
    }
    expect(await realtimeRefusal(stream)).toBeNull()
    const refreshed = await refresh(user.token)
    expect(refreshed.status).toBe(200)
    expect(await realtimeRefusal(stream)).toBeNull()
    await endedElsewhere(user.token)
    expect(await realtimeRefusal(stream)).toEqual({ type: 'error', code: 'SESSION_NOT_VALID', message: expect.stringContaining('signed out') })
    // Nobody signed in, or a server's key: no session to end.
    expect(await realtimeRefusal({ ...stream, endUserId: null, endUserClaims: null })).toBeNull()
    expect(await realtimeRefusal({ ...stream, serviceRole: true })).toBeNull()
  })
})

describe('signing out', () => {
  it("one session leaves another device's working", async () => {
    const user = await newUser()
    const phone = await signIn(user.email)
    expect((await logout(user.token)).status).toBe(200)
    expect(await userOf(user.token)).toBeNull()
    expect(await userOf(phone)).toBe(user.id)
    expect((await rowOf(claims(user.token).session_id)).revoked_reason).toBe('logout')
  })

  it("with scope others ends every other session and keeps this one", async () => {
    const user = await newUser()
    const laptop = await signIn(user.email)
    const tablet = await signIn(user.email)
    expect((await logout(laptop, 'others')).status).toBe(200)
    expect(await userOf(laptop)).toBe(user.id)
    expect(await userOf(user.token)).toBeNull()
    expect(await userOf(tablet)).toBeNull()
  })

  it('with scope global ends all of them', async () => {
    const user = await newUser()
    const laptop = await signIn(user.email)
    expect((await logout(laptop, 'global')).status).toBe(200)
    expect(await userOf(laptop)).toBeNull()
    expect(await userOf(user.token)).toBeNull()
  })

  it('of other sessions takes a token that works now: never an expired, signed-out or replaced one', async () => {
    const user = await newUser()
    const phone = await signIn(user.email)
    const expired = await resigned(user.token, { exp: Math.floor(Date.now() / 1000) - 60 })
    for (const scope of ['others', 'global']) {
      const r = await logout(expired, scope)
      expect(r.status).toBe(401)
      expect(r.body.error?.message ?? r.body.error).toMatch(/expired/i)
    }
    expect(await userOf(phone)).toBe(user.id)

    // Replaced by a refresh, past the grace.
    const r = await refresh(user.token)
    expect(r.status).toBe(200)
    await prisma.$executeRawUnsafe(
      `UPDATE "${schema}"."_sessions" SET rotated_at = now() - make_interval(secs => $2) WHERE id = $1::uuid`,
      claims(user.token).session_id,
      REFRESH_REUSE_GRACE_SECONDS + 1,
    )
    forgetSessionsTables()
    expect((await logout(user.token, 'global')).status).toBe(401)
    expect(await userOf(phone)).toBe(user.id)

    // Signed out.
    const tablet = await signIn(user.email)
    expect((await logout(tablet)).status).toBe(200)
    expect((await logout(tablet, 'global')).status).toBe(401)
    expect(await userOf(phone)).toBe(user.id)
    // An expired token still signs its own session out.
    expect((await logout(expired)).status).toBe(200)
  })

  it("everywhere also ends the user's tokens from before sessions, and they are not renewed", async () => {
    const user = await newUser()
    const other = await newUser()
    const legacy = await legacyToken(user, Math.floor(Date.now() / 1000) - 120)
    const othersLegacy = await legacyToken(other, Math.floor(Date.now() / 1000) - 120)
    expect(await userOf(legacy)).toBe(user.id)

    expect((await logout(user.token, 'global')).status).toBe(200)
    expect(await userOf(legacy)).toBeNull()
    expect((await refresh(legacy)).status).toBe(401)
    // Another user's are not touched.
    expect(await userOf(othersLegacy)).toBe(other.id)
    // A new sign-in works.
    expect(await userOf(await signIn(user.email))).toBe(user.id)
  })

  it('of the others from a token from before sessions keeps that one, and ends the older ones', async () => {
    const user = await newUser()
    const older = await legacyToken(user, Math.floor(Date.now() / 1000) - 300)
    const presenting = await legacyToken(user, Math.floor(Date.now() / 1000) - 10)
    expect((await logout(presenting, 'others')).status).toBe(200)
    expect(await userOf(presenting)).toBe(user.id)
    expect(await userOf(older)).toBeNull()
    expect(await userOf(user.token)).toBeNull()
  })

  it('refuses a scope it does not know, and signs nothing out', async () => {
    const user = await newUser()
    expect((await logout(user.token, 'everyone')).status).toBe(400)
    expect(await userOf(user.token)).toBe(user.id)
  })
})

describe('the sessions a user can see', () => {
  const list = async (token: string) => {
    const res = await sessionsRoute(
      new NextRequest(`https://backenly.test/api/v1/${projectId}/auth/sessions`, { headers: { authorization: `Bearer ${token}` } }),
      { params: Promise.resolve({ projectId }) },
    )
    return { status: res.status, body: (await res.json()) as any }
  }
  const revoke = async (token: string, sessionId: string) => {
    const res = await revokeRoute(
      new NextRequest(`https://backenly.test/api/v1/${projectId}/auth/sessions/${sessionId}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${token}` },
      }),
      { params: Promise.resolve({ projectId, sessionId }) },
    )
    return { status: res.status, body: (await res.json()) as any }
  }

  it('are listed with this one marked, and one of them can be signed out', async () => {
    const user = await newUser()
    const phone = await signIn(user.email)
    const listed = await list(phone)
    expect(listed.status).toBe(200)
    const ids = listed.body.data.sessions.map((s: any) => s.id)
    expect(ids).toEqual(expect.arrayContaining([claims(user.token).session_id, claims(phone).session_id]))
    expect(listed.body.data.sessions.find((s: any) => s.current).id).toBe(claims(phone).session_id)
    expect(listed.body.data.sessions[0].amr[0].method).toBe('password')

    expect((await revoke(phone, claims(user.token).session_id)).status).toBe(200)
    expect(await userOf(user.token)).toBeNull()
    expect(await userOf(phone)).toBe(user.id)
    expect((await revoke(phone, claims(user.token).session_id)).status).toBe(404)
  })

  it("never include or sign out another user's", async () => {
    const alice = await newUser()
    const bob = await newUser()
    expect((await list(alice.token)).body.data.sessions.map((s: any) => s.id)).not.toContain(claims(bob.token).session_id)
    expect((await revoke(alice.token, claims(bob.token).session_id)).status).toBe(404)
    expect(await userOf(bob.token)).toBe(bob.id)
  })
})

describe("the runtime's sessions routes", () => {
  let server: http.Server
  let base = ''
  let publicKey = ''

  beforeAll(async () => {
    const { default: app } = await import('@/server/app')
    const { hashApiKey } = await import('@/server/lib/end-user-identity')
    const raw = `proj_live_${crypto.randomBytes(24).toString('hex')}`
    await prisma.apiKey.create({
      data: {
        name: 'sessions-suite', keyPrefix: raw.slice(0, 16), permissions: ['read', 'write'], capabilities: [],
        userId: ownerId, projectId, keyType: 'public', serviceRole: false, keyHash: hashApiKey(raw),
      },
    })
    publicKey = raw
    server = http.createServer(app)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    const { flushRecordedRequests } = await import('@/lib/traffic/request-recorder')
    await flushRecordedRequests().catch(() => {})
    await prisma.apiKey.deleteMany({ where: { projectId, name: 'sessions-suite' } }).catch(() => {})
    server?.closeAllConnections()
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
  })

  it('take the token as X-User-Token, as the SDK sends it, as well as a Bearer token', async () => {
    const user = await newUser()
    const phone = await signIn(user.email)
    const listed = await fetch(`${base}/api/v1/${projectId}/auth/sessions`, { headers: { 'x-api-key': publicKey, 'x-user-token': phone } })
    expect(listed.status).toBe(200)
    const body = (await listed.json()) as any
    expect(body.data.sessions.find((s: any) => s.current).id).toBe(claims(phone).session_id)
    expect(body.data.sessions.every((s: any) => s.notAfter === null)).toBe(true)

    const revoked = await fetch(`${base}/api/v1/${projectId}/auth/sessions/${claims(user.token).session_id}`, {
      method: 'DELETE',
      headers: { 'x-api-key': publicKey, 'x-user-token': phone },
    })
    expect(revoked.status).toBe(200)
    expect(await userOf(user.token)).toBeNull()
    expect(await userOf(phone)).toBe(user.id)
  })
})

/**
 * Every door that runs a signed-in user's query hands SQL the session their
 * token names, so a project's policy reading backenly_session_is_live() or
 * backenly_jwt() decides alike on each: the /database routes, functions and
 * realtime streams (lib/services/rls-session.ts), as the REST API already did.
 * Before, only the REST API's token carried it, and a session-gated policy
 * refused every other door's live session.
 */
describe('the session every door hands to SQL', () => {
  let publicKey = ''

  beforeAll(async () => {
    const { hashApiKey } = await import('@/server/lib/end-user-identity')
    const raw = `proj_live_${crypto.randomBytes(24).toString('hex')}`
    await prisma.apiKey.create({
      data: {
        name: 'claims-suite', keyPrefix: raw.slice(0, 16), permissions: ['read', 'write'], capabilities: [],
        userId: ownerId, projectId, keyType: 'public', serviceRole: false, keyHash: hashApiKey(raw),
      },
    })
    publicKey = raw
  })

  afterAll(async () => {
    await prisma.apiKey.deleteMany({ where: { projectId, name: 'claims-suite' } }).catch(() => {})
  })

  /** What SQL sees as this context's caller, read through the helpers. */
  async function seen(context: { endUserId: string | null; endUserRole: string | null; endUserClaims?: any }) {
    const { executeWithUserContext } = await import('@/lib/services/workspace-rls')
    const [row] = await executeWithUserContext<{ live: boolean; session_id: string | null; email: string | null }>(
      projectId,
      context.endUserId ?? '',
      false,
      `SELECT "${schema}".backenly_session_is_live() AS live,
              "${schema}".backenly_jwt()->>'session_id' AS session_id,
              "${schema}".backenly_jwt()->>'email' AS email`,
      [],
      context.endUserRole ?? 'user',
      context.endUserClaims ?? null,
    )
    return row
  }

  it("reach a /database query from the token the request carried, and end with the session", async () => {
    const { v1ApiMiddleware } = await import('@/lib/api/v1/middleware')
    const user = await newUser()
    const request = new NextRequest(`https://backenly.test/api/v1/${projectId}/database/query`, {
      headers: { 'x-api-key': publicKey, 'x-user-token': user.token, 'user-agent': 'claims-suite' },
    })
    const { context, response } = await v1ApiMiddleware(request, { projectId })
    expect(response).toBeUndefined()
    expect(context.endUserClaims).toMatchObject({ email: user.email, session: { session_id: claims(user.token).session_id } })
    expect(await seen(context)).toEqual({ live: true, session_id: claims(user.token).session_id, email: user.email })

    // Without them, SQL sees the user but no session: what every door but REST handed it before.
    expect(await seen({ ...context, endUserClaims: null })).toMatchObject({ live: false, session_id: null })

    // Signed out, the same claims are refused by the helper, as a policy would refuse them.
    expect((await logout(user.token)).status).toBe(200)
    expect((await seen(context)).live).toBe(false)
  })

  it('reach a realtime stream through its ticket, without the address a URL would log, and a ticket without a user carries none', async () => {
    const { mintSseTicket, redeemSseTicket } = await import('@/lib/realtime/sse-ticket')
    const { endUserSqlClaims } = await import('@/lib/services/rls-session')
    const user = await newUser()
    const session = { sub: user.id, session_id: claims(user.token).session_id, amr: claims(user.token).amr, aal: 'aal1' as const, auth_time: claims(user.token).auth_time }
    const endUserClaims = endUserSqlClaims(claims(user.token), session)
    const secret = await projectSecret()

    const minted = await mintSseTicket(secret, { projectId, endUserId: user.id, endUserRole: 'user', endUserClaims })
    const redeemed = await redeemSseTicket(projectId, secret, minted.ticket)
    expect(redeemed.ok).toBe(true)
    const subscriber = (redeemed as any).claims
    expect(subscriber.endUserClaims).toEqual({ ...endUserClaims, email: null })
    expect(JSON.stringify(jwt.decode(minted.ticket))).not.toContain(user.email)
    expect(await seen(subscriber)).toEqual({ live: true, session_id: session.session_id, email: null })

    const anonymous = await mintSseTicket(secret, { projectId, endUserClaims })
    const anon = await redeemSseTicket(projectId, secret, anonymous.ticket)
    expect((anon as any).claims.endUserClaims).toBeNull()
  })
})

describe('blocking a user', () => {
  it('ends every session, and unblocking them brings none back', async () => {
    const user = await newUser()
    const phone = await signIn(user.email)
    const r = await executeAction({ action: 'BLOCK_USER', params: { userId: user.id, confirmed: true } } as any, projectId, undefined, 0, undefined, false)
    expect(r.success).toBe(true)
    for (const t of [user.token, phone]) expect((await rowOf(claims(t).session_id)).revoked_reason).toBe('blocked')
    await prisma.$executeRawUnsafe(`UPDATE "${schema}"."users" SET is_blocked = FALSE WHERE id::text = $1`, user.id)
    forgetSessionsTables()
    expect(await userOf(user.token)).toBeNull()
    expect(await userOf(phone)).toBeNull()
  })
})

describe('a token the project did not issue as a session', () => {
  it('naming a session that does not exist, or another user\'s, is refused', async () => {
    const alice = await newUser()
    const bob = await newUser()
    const forge = async (extra: Record<string, unknown>) =>
      jwt.sign(
        { userId: alice.id, sub: alice.id, email: alice.email, projectId, role: 'user', jti: crypto.randomUUID(), aal: 'aal1', auth_time: 1, amr: [{ method: 'password', timestamp: 1 }], ...extra },
        await projectSecret(),
        { algorithm: 'HS256', expiresIn: 600 },
      )
    expect(await userOf(await forge({ session_id: crypto.randomUUID() }))).toBeNull()
    expect(await userOf(await forge({ session_id: claims(bob.token).session_id }))).toBeNull()
    expect(await userOf(await forge({ session_id: 'not-a-uuid' }))).toBeNull()
  })

  it('from before sessions keeps working on a managed project, and is refused once the project manages its own security', async () => {
    const user = await newUser()
    const legacy = jwt.sign(
      { userId: user.id, email: user.email, projectId, role: 'user', jti: crypto.randomUUID() },
      await projectSecret(),
      { algorithm: 'HS256', expiresIn: 600 },
    )
    expect(await userOf(legacy)).toBe(user.id)
    await prisma.project.update({ where: { id: projectId }, data: { securityMode: 'customer' } as any })
    try {
      clearRequestModeCache()
      expect(await userOf(legacy)).toBeNull()
      expect((await refresh(legacy)).status).toBe(401)
      // A session's token is not affected.
      expect(await userOf(user.token)).toBe(user.id)
    } finally {
      await prisma.project.update({ where: { id: projectId }, data: { securityMode: 'managed' } as any })
    }
  })
})
