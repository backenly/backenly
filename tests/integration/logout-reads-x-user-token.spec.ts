/**
 * LOGOUT SIGNS OUT THE TOKEN WHEREVER THE CLIENT SENT IT
 * ======================================================
 *
 * Production audit, 2026-12-05 (A3): `POST /auth/logout` with `X-User-Token`
 * (the header the SDK sends after sign-in, and the docs teach for data
 * requests) and `scope: global` answered "Logged out successfully.", and the
 * same token still answered /auth/me with 200. Only `Authorization: Bearer`
 * and `{ token }` were read; with neither, "no token" was answered as signed
 * out. Now X-User-Token is read too, as /auth/me and /auth/sessions read it,
 * and a request with no token at all is told nothing was signed out.
 *
 * Real database, the real Express runtime and the real Next route.
 */

import '@/tests/helpers/real-web-standard'
import http from 'http'
import type { AddressInfo } from 'net'
import crypto from 'crypto'
import { NextRequest } from 'next/server'

import app from '@/server/app'
import { prisma } from '@/lib/db/prisma'
import { POST as nextLogout } from '@/app/api/v1/[projectId]/auth/logout/route'
import { flushRecordedRequests } from '@/lib/traffic/request-recorder'

const PASSWORD = 'Correct-Horse-Battery-9!'
let server: http.Server
let base = ''
let ownerId: string
let projectId: string
let ip = 0

type Answer = { status: number; body: any }
const nextIp = () => `10.96.${Math.floor(++ip / 250) % 250}.${ip % 250}`

async function shopper(): Promise<string> {
  const res = await fetch(`${base}/api/v1/${projectId}/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': nextIp() },
    body: JSON.stringify({ email: `shopper-${crypto.randomBytes(4).toString('hex')}@example.test`, password: PASSWORD }),
  })
  const body = await res.json()
  expect(res.status).toBe(201)
  return body.data.token
}

async function me(token: string): Promise<number> {
  const res = await fetch(`${base}/api/v1/${projectId}/auth/me`, { headers: { 'x-user-token': token, 'x-forwarded-for': nextIp() } })
  return res.status
}

async function runtimeLogout(headers: Record<string, string>, body: unknown = {}): Promise<Answer> {
  const res = await fetch(`${base}/api/v1/${projectId}/auth/logout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': nextIp(), ...headers },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: await res.json() }
}

async function webLogout(headers: Record<string, string>, body: unknown = {}): Promise<Answer> {
  const res = await nextLogout(
    new NextRequest(`https://backenly.test/api/v1/${projectId}/auth/logout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': nextIp(), ...headers },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ projectId }) },
  )
  return { status: res.status, body: await res.json() }
}

beforeAll(async () => {
  ownerId = (await prisma.user.create({
    data: { email: `logout-header-${crypto.randomBytes(6).toString('hex')}@example.test`, password: 'x', name: 'Logout Header Suite' },
    select: { id: true },
  })).id
  projectId = (await prisma.project.create({
    data: { name: 'logout-header', userId: ownerId, jwtSecret: crypto.randomBytes(32).toString('hex') },
    select: { id: true },
  })).id
  await prisma.$executeRawUnsafe(`CREATE SCHEMA IF NOT EXISTS "workspace_${projectId}"`)
  await prisma.$executeRawUnsafe(
    `CREATE TABLE "workspace_${projectId}"."users" (
       id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text UNIQUE NOT NULL, password text NOT NULL,
       name text, role text DEFAULT 'user', is_blocked boolean NOT NULL DEFAULT false,
       last_login timestamptz, created_at timestamptz NOT NULL DEFAULT now())`,
  )
  server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}, 180_000)

afterAll(async () => {
  await flushRecordedRequests().catch(() => {})
  await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "workspace_${projectId}" CASCADE`).catch(() => {})
  await prisma.project.deleteMany({ where: { userId: ownerId } }).catch(() => {})
  await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
}, 120_000)

describe.each([
  ['the runtime', runtimeLogout],
  ['the Next route', webLogout],
])('on %s', (_door, logout) => {
  it('signs out a token sent as X-User-Token', async () => {
    const token = await shopper()

    const out = await logout({ 'x-user-token': token }, { scope: 'global' })

    expect(out).toEqual({ status: 200, body: { data: { message: 'Logged out successfully.' } } })
    expect(await me(token)).toBe(401)
  }, 60_000)

  it('signs out the token in X-User-Token when Authorization carries a project key', async () => {
    const token = await shopper()

    const out = await logout({ authorization: `Bearer ${'proj_live_' + 'x'.repeat(24)}`, 'x-user-token': token })

    expect(out.status).toBe(200)
    expect(await me(token)).toBe(401)
  }, 60_000)

  it('answers 401 when no token was sent, instead of saying it signed out', async () => {
    const out = await logout({})

    expect(out.status).toBe(401)
    expect(out.body.error).toMatchObject({ code: 'UNAUTHORIZED', message: expect.stringContaining('No session token was sent') })
  }, 60_000)

  it('still signs out a token sent as Authorization: Bearer', async () => {
    const token = await shopper()

    expect((await logout({ authorization: `Bearer ${token}` })).status).toBe(200)
    expect(await me(token)).toBe(401)
  }, 60_000)
})
