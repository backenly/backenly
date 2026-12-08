/**
 * END-USER AUTH LIMITS ANSWER ONE DOCUMENTED CODE, WITH THE SAME LIMITS ON BOTH RUNTIMES
 * =====================================================================================
 *
 * Production audit, 2026-12-05 (A7): forgot-password and reset shared one
 * budget of 5 per 15 minutes per address and answered RATE_LIMITED, while the
 * sign-in lockout answered RATE_LIMIT_EXCEEDED, a code the errors docs do not
 * list. The runtime counted forgot-password, resend-verification and magic
 * links in its own memory, ten an hour, against the Next routes' five per
 * fifteen minutes in the shared store, and its reset route had no limit.
 *
 * Now every end-user auth limit answers 429 RATE_LIMITED; both runtimes count
 * the same budgets in the same store; using a reset link has its own budget;
 * and a forgot-password past its per-address budget gets the same words as
 * any other.
 *
 * Each case fills the exact budget a route spends (the shared store, as the
 * routes see it), then makes one request. Real Express runtime and Next routes.
 */

import '@/tests/helpers/real-web-standard'
import http from 'http'
import type { AddressInfo } from 'net'
import crypto from 'crypto'
import { NextRequest } from 'next/server'

import app from '@/server/app'
import { prisma } from '@/lib/db/prisma'
import { POST as nextSignup } from '@/app/api/v1/[projectId]/auth/signup/route'
import { POST as nextSignin } from '@/app/api/v1/[projectId]/auth/signin/route'
import { POST as nextForgot } from '@/app/api/v1/[projectId]/auth/forgot-password/route'
import { POST as nextReset } from '@/app/api/v1/[projectId]/auth/reset-password/route'
import { AUTH_LIMITS, consume } from '@/lib/security/auth-rate-limit'
import { flushRecordedRequests } from '@/lib/traffic/request-recorder'

const SENT = 'If an account with that email exists, a password reset link has been sent.'
let server: http.Server
let base = ''
let ownerId: string
let projectId: string
let n = 0
const freshIp = () => `10.99.${Math.floor(++n / 250) % 250}.${n % 250}`

type Answer = { status: number; body: any }

async function exhaust(key: string, policy: { limit: number; windowMs: number }): Promise<void> {
  for (let i = 0; i < policy.limit; i++) await consume(key, policy.limit, policy.windowMs)
}

async function runtime(action: string, body: unknown, ip: string): Promise<Answer> {
  const res = await fetch(`${base}/api/v1/${projectId}/auth/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: await res.json() }
}

async function web(route: typeof nextSignup, action: string, body: unknown, ip: string): Promise<Answer> {
  const res = await route(
    new NextRequest(`https://backenly.test/api/v1/${projectId}/auth/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ projectId }) },
  )
  return { status: res.status, body: await res.json() }
}

beforeAll(async () => {
  ownerId = (await prisma.user.create({
    data: { email: `throttle-codes-${crypto.randomBytes(6).toString('hex')}@example.test`, password: 'x', name: 'Throttle Codes Suite' },
    select: { id: true },
  })).id
  projectId = (await prisma.project.create({
    data: { name: 'throttle-codes', userId: ownerId, jwtSecret: crypto.randomBytes(32).toString('hex') },
    select: { id: true },
  })).id
  await prisma.$executeRawUnsafe(`CREATE SCHEMA IF NOT EXISTS "workspace_${projectId}"`)
  await prisma.$executeRawUnsafe(
    `CREATE TABLE "workspace_${projectId}"."users" (
       id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text UNIQUE NOT NULL, password text, name text,
       role text NOT NULL DEFAULT 'user', is_blocked boolean NOT NULL DEFAULT false, last_login timestamptz,
       created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())`,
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

describe('sign-up and sign-in answer the documented code', () => {
  it.each([
    ['sign-up on the runtime', 'signup', (ip: string) => runtime('signup', { email: 'a@example.test', password: 'Correct-Horse-9!' }, ip), `v1:endUserSignup:`, AUTH_LIMITS.endUserSignup.ip],
    ['sign-up on the Next route', 'signup', (ip: string) => web(nextSignup, 'signup', { email: 'a@example.test', password: 'Correct-Horse-9!' }, ip), `v1:endUserSignup:`, AUTH_LIMITS.endUserSignup.ip],
    ['sign-in on the runtime', 'signin', (ip: string) => runtime('signin', { email: 'a@example.test', password: 'x' }, ip), `v1:endUserSignin:ip:`, AUTH_LIMITS.endUserSignin.ip],
    ['sign-in on the Next route', 'signin', (ip: string) => web(nextSignin, 'signin', { email: 'a@example.test', password: 'x' }, ip), `v1:endUserSignin:ip:`, AUTH_LIMITS.endUserSignin.ip],
  ])('%s', async (_name, _action, send, prefix, policy) => {
    const ip = freshIp()
    await exhaust(`${prefix}${projectId}:${ip}`, policy)

    const res = await send(ip)

    expect(res.status).toBe(429)
    expect(res.body.error.code).toBe('RATE_LIMITED')
  }, 60_000)
})

describe('the runtime counts the emailed flows in the shared budgets', () => {
  it.each([
    ['forgot-password', 'v1:endUserRecover:', { email: 'a@example.test' }],
    ['resend-verification', 'v1:endUserResendVerify:', { email: 'a@example.test' }],
    ['magic-link', 'v1:endUserMagicLink:', { email: 'a@example.test' }],
  ])('%s', async (action, prefix, body) => {
    const ip = freshIp()
    await exhaust(`${prefix}${projectId}:${ip}`, AUTH_LIMITS.endUserRecover.ip)

    const res = await runtime(action, body, ip)

    expect(res.status).toBe(429)
    expect(res.body.error.code).toBe('RATE_LIMITED')
  }, 60_000)
})

describe('using a reset link has its own budget', () => {
  it.each([
    ['the runtime', (ip: string) => runtime('reset-password', { token: 'f'.repeat(64), password: 'Correct-Horse-9!' }, ip)],
    ['the Next route', (ip: string) => web(nextReset, 'reset-password', { token: 'f'.repeat(64), password: 'Correct-Horse-9!' }, ip)],
  ])('on %s: asking for links does not use it up, and running it out is refused', async (_door, reset) => {
    const ip = freshIp()
    await exhaust(`v1:endUserRecover:${projectId}:${ip}`, AUTH_LIMITS.endUserRecover.ip)

    const tried = await reset(ip)
    expect(tried.status).toBe(400)

    await exhaust(`v1:endUserReset:${projectId}:${ip}`, AUTH_LIMITS.endUserRecover.ip)
    const refused = await reset(ip)
    expect(refused.status).toBe(429)
    expect(refused.body.error.code).toBe('RATE_LIMITED')
  }, 60_000)
})

describe('forgot-password past its per-address budget', () => {
  it.each([
    ['the runtime', (email: string) => runtime('forgot-password', { email }, freshIp())],
    ['the Next route', (email: string) => web(nextForgot, 'forgot-password', { email }, freshIp())],
  ])('answers on %s with the words every address gets', async (_door, forgot) => {
    const email = `target-${crypto.randomBytes(4).toString('hex')}@example.test`
    await exhaust(`v1:endUserRecover:target:${projectId}:${email}`, AUTH_LIMITS.endUserRecover.ip)

    expect(await forgot(email)).toEqual({ status: 200, body: { data: { message: SENT } } })
  }, 60_000)
})
