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
import jwt from 'jsonwebtoken'
import { NextRequest } from 'next/server'

import { prisma } from '@/lib/db/prisma'
import { createProvisionedProject } from '@/lib/projects/provision'
import { resolveJwtSecret } from '@/lib/services/jwtSecretManager'
import { resolveEndUserFromToken } from '@/server/lib/end-user-identity'
import { issueEndUserSession } from '@/lib/auth/end-user-session'
import { clearSessionCache, REFRESH_REUSE_GRACE_SECONDS } from '@/lib/auth/end-user-sessions'
import { clearRequestModeCache } from '@/lib/security/security-mode'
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

beforeAll(async () => {
  process.env.BACKENLY_EDITION = 'cloud'
  ownerId = (await prisma.user.create({ data: { email: `sessions-owner-${crypto.randomBytes(6).toString('hex')}@example.test` } })).id
  const project = await createProvisionedProject({ name: 'end-user-sessions', userId: ownerId })
  projectId = project.id
  schema = project.postgresSchema
}, 120_000)

afterEach(() => {
  clearSessionCache()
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
    clearSessionCache()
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
    clearSessionCache()
    expect(await userOf(user.token)).toBeNull()
    expect((await refresh(user.token)).status).toBe(401)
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

describe('blocking a user', () => {
  it('ends every session, and unblocking them brings none back', async () => {
    const user = await newUser()
    const phone = await signIn(user.email)
    const r = await executeAction({ action: 'BLOCK_USER', params: { userId: user.id, confirmed: true } } as any, projectId, undefined, 0, undefined, false)
    expect(r.success).toBe(true)
    for (const t of [user.token, phone]) expect((await rowOf(claims(t).session_id)).revoked_reason).toBe('blocked')
    await prisma.$executeRawUnsafe(`UPDATE "${schema}"."users" SET is_blocked = FALSE WHERE id::text = $1`, user.id)
    clearSessionCache()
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
