/**
 * "REQUIRE A VERIFIED EMAIL" MEANS NO SESSION BEFORE THE ADDRESS IS VERIFIED
 * ==========================================================================
 *
 * Production audit, 2026-12-05 (A2): with the setting on, sign-up still
 * returned a session. With it an unverified user read /auth/me, wrote a row of
 * the app's own (201) and refreshed the token (200); only sign-in refused them
 * (403 EMAIL_NOT_VERIFIED). A sign-up token lasts seven days and refresh
 * renews it, so the account never had to verify.
 *
 * Supabase's behaviour, which this follows: while email confirmation is on,
 * signUp returns the user and no session (auth-js: "@returns A user if the
 * server has autoconfirm OFF"), and the user signs in after confirming.
 *
 * Real database, the real Express runtime and the real Next routes.
 */

import '@/tests/helpers/real-web-standard'
import http from 'http'
import type { AddressInfo } from 'net'
import crypto from 'crypto'
import { NextRequest } from 'next/server'

import app from '@/server/app'
import { prisma } from '@/lib/db/prisma'
import { POST as nextSignup } from '@/app/api/v1/[projectId]/auth/signup/route'
import { POST as nextRefresh } from '@/app/api/v1/[projectId]/auth/refresh-token/route'
import { startSessionFor } from '@/lib/auth/end-user-session'
import { mainAuthEnvironment } from '@/lib/branches/auth-environment'
import { hashPassword } from '@/lib/auth/password'
import { flushRecordedRequests } from '@/lib/traffic/request-recorder'

const PASSWORD = 'Correct-Horse-Battery-9!'
const CHECK_YOUR_INBOX = 'Account created. Check your inbox for a link to verify your email, then sign in.'
let ownerId: string
const projects: string[] = []
let server: http.Server
let base = ''
let ip = 0

type Answer = { status: number; body: any }

async function project(requireEmailVerification: boolean): Promise<{ id: string; schema: string; secret: string }> {
  const secret = crypto.randomBytes(32).toString('hex')
  const row = await prisma.project.create({
    data: { name: 'verified-email-before-session', userId: ownerId, jwtSecret: secret },
    select: { id: true },
  })
  projects.push(row.id)
  const schema = `workspace_${row.id}`
  await prisma.$executeRawUnsafe(`CREATE SCHEMA IF NOT EXISTS "${schema}"`)
  await prisma.$executeRawUnsafe(
    `CREATE TABLE "${schema}"."users" (
       id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text UNIQUE NOT NULL, password text, name text,
       role text NOT NULL DEFAULT 'user', is_blocked boolean NOT NULL DEFAULT false,
       email_verified boolean NOT NULL DEFAULT false, last_login timestamptz,
       created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())`,
  )
  await prisma.projectAuthConfig.create({ data: { projectId: row.id, requireEmailVerification } })
  return { id: row.id, schema, secret }
}

async function nextPost(route: typeof nextSignup, projectId: string, action: string, body: unknown, token?: string): Promise<Answer> {
  ip++
  const res = await route(
    new NextRequest(`https://backenly.test/api/v1/${projectId}/auth/${action}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': `10.92.0.${ip % 250}`,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ projectId }) },
  )
  return { status: res.status, body: await res.json() }
}

async function runtimePost(projectId: string, action: string, body: unknown, token?: string): Promise<Answer> {
  ip++
  const res = await fetch(`${base}/api/v1/${projectId}/auth/${action}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': `10.93.0.${ip % 250}`,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: await res.json() }
}

/** An account recorded unverified, with a session issued before the address had to be verified. */
async function unverifiedWithSession(p: { id: string; schema: string; secret: string }): Promise<{ id: string; token: string }> {
  const email = `pending-${crypto.randomBytes(4).toString('hex')}@example.test`
  const [user] = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
    `INSERT INTO "${p.schema}"."users" (email, password, email_verified) VALUES ($1, $2, false) RETURNING id::text AS id`,
    email,
    await hashPassword(PASSWORD),
  )
  const { token } = await startSessionFor({
    projectId: p.id,
    env: mainAuthEnvironment(p.id),
    projectSecret: p.secret,
    user: { id: user.id, email, role: 'user' },
    method: 'password',
  })
  return { id: user.id, token }
}

async function sessionsOf(schema: string, email: string): Promise<number> {
  const rows = await prisma.$queryRawUnsafe<Array<{ n: number }>>(
    `SELECT count(*)::int AS n FROM "${schema}"."_sessions" s JOIN "${schema}"."users" u ON u.id::text = s.user_id::text WHERE u.email = $1`,
    email,
  ).catch(() => [{ n: 0 }])
  return rows[0]?.n ?? 0
}

beforeAll(async () => {
  ownerId = (await prisma.user.create({
    data: { email: `verify-first-${crypto.randomBytes(6).toString('hex')}@example.test`, password: 'x', name: 'Verify First Suite' },
    select: { id: true },
  })).id
  server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}, 180_000)

afterAll(async () => {
  await flushRecordedRequests().catch(() => {})
  for (const id of projects) {
    await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "workspace_${id}" CASCADE`).catch(() => {})
  }
  await prisma.project.deleteMany({ where: { userId: ownerId } }).catch(() => {})
  await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
}, 120_000)

describe('with "Require a verified email" on', () => {
  it.each([
    ['the Next route', (projectId: string, body: unknown) => nextPost(nextSignup, projectId, 'signup', body)],
    ['the runtime', (projectId: string, body: unknown) => runtimePost(projectId, 'signup', body)],
  ])('sign-up on %s creates the account with no session', async (_door, signUp) => {
    const p = await project(true)
    const email = `new-${crypto.randomBytes(4).toString('hex')}@example.test`

    const res = await signUp(p.id, { email, password: PASSWORD })

    expect(res.status).toBe(201)
    expect(res.body.data).toMatchObject({ user: { email }, token: null, emailVerificationRequired: true, message: CHECK_YOUR_INBOX })
    expect(await sessionsOf(p.schema, email)).toBe(0)
  }, 60_000)

  it.each([
    ['the Next route', (projectId: string, token: string) => nextPost(nextRefresh, projectId, 'refresh-token', {}, token)],
    ['the runtime', (projectId: string, token: string) => runtimePost(projectId, 'refresh-token', {}, token)],
  ])('refresh on %s does not renew an unverified account’s session, and does once it is verified', async (_door, refresh) => {
    const p = await project(true)
    const user = await unverifiedWithSession(p)

    const refused = await refresh(p.id, user.token)
    expect(refused.status).toBe(403)
    expect(refused.body.error).toMatchObject({
      code: 'FORBIDDEN',
      message: 'Please verify your email before signing in. Check your inbox for the verification link.',
      details: { reason: 'EMAIL_NOT_VERIFIED' },
    })

    await prisma.$executeRawUnsafe(`UPDATE "${p.schema}"."users" SET email_verified = true WHERE id = $1::uuid`, user.id)
    const renewed = await refresh(p.id, user.token)
    expect(renewed.status).toBe(200)
    expect(renewed.body.data.token).toBeTruthy()
  }, 60_000)
})

describe('with it off, nothing changes', () => {
  it('sign-up returns a session, and a session of an account recorded unverified still renews', async () => {
    const p = await project(false)
    const email = `new-${crypto.randomBytes(4).toString('hex')}@example.test`

    const up = await nextPost(nextSignup, p.id, 'signup', { email, password: PASSWORD })
    expect(up.status).toBe(201)
    expect(typeof up.body.data.token).toBe('string')
    expect(up.body.data.emailVerificationRequired).toBeUndefined()

    const user = await unverifiedWithSession(p)
    expect((await runtimePost(p.id, 'refresh-token', {}, user.token)).status).toBe(200)
  }, 60_000)
})
