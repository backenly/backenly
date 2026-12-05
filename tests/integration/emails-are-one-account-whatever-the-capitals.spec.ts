/**
 * AN EMAIL ADDRESS IS ONE ACCOUNT, WHATEVER ITS CAPITALS
 * ======================================================
 *
 * Production audit, 2026-12-05 (A1): signing up again with the same address in
 * capitals answered 201 and made a second account, and sign-in opened whichever
 * spelling was typed. Forgot-password, resend-verification, magic links and
 * email codes lowercased the address and then compared it exactly, so an
 * account made as `Ana@…` never got a reset email, and a magic link or a code
 * for `ana@…` made a second account. Phone keyboards capitalise the first
 * letter by default.
 *
 * Now: a new account's address is stored trimmed and lowercased (as Supabase
 * lowercases every address); every lookup takes the account stored with
 * exactly the spelling given, else the one that differs from it only in
 * capitals, else none (two that differ only in capitals, which only accounts
 * made before this can be, and neither given exactly); a users table made from
 * now on holds each address once.
 *
 * Real database, the real Express runtime and the real Next routes.
 */

import '@/tests/helpers/real-web-standard'
import http from 'http'
import type { AddressInfo } from 'net'
import crypto from 'crypto'
import { NextRequest } from 'next/server'

const mailedCodes: Array<{ email: string; code: string }> = []
jest.mock('@/lib/services/end-user-auth-email', () => {
  const actual = jest.requireActual('@/lib/services/end-user-auth-email')
  return {
    ...actual,
    sendEndUserEmailCode: async (_projectId: string, email: string, code: string) => {
      mailedCodes.push({ email, code })
      return true
    },
    sendEndUserPasswordResetEmail: async () => true,
  }
})

import app from '@/server/app'
import { prisma } from '@/lib/db/prisma'
import { POST as nextSignup } from '@/app/api/v1/[projectId]/auth/signup/route'
import { POST as nextSignin } from '@/app/api/v1/[projectId]/auth/signin/route'
import { hashPassword } from '@/lib/auth/password'
import { issueEndUserPasswordReset, verifyMagicLink } from '@/lib/services/end-user-auth-flows'
import { requestEmailCode, verifyEmailCode } from '@/lib/services/end-user-email-codes'
import { adminCreateUser, adminListUsers } from '@/lib/services/end-user-admin'
import { ensureAuthUsersTable } from '@/lib/services/end-user-auth-table'
import { executeAction } from '@/lib/ai/minimal-executor'
import { mainAuthEnvironment } from '@/lib/branches/auth-environment'
import { flushRecordedRequests } from '@/lib/traffic/request-recorder'

const PASSWORD = 'Correct-Horse-Battery-9!'
const OTHER_PASSWORD = 'Another-Staple-Battery-7!'
let ownerId: string
const projects: string[] = []
let server: http.Server
let base = ''
let ip = 0

type Answer = { status: number; body: any }
const nextIp = () => `10.95.${Math.floor(++ip / 250) % 250}.${ip % 250}`

/** A project whose users table was made before addresses were stored lowercased. */
async function project(): Promise<{ id: string; schema: string }> {
  const row = await prisma.project.create({
    data: { name: 'emails-one-account', userId: ownerId, jwtSecret: crypto.randomBytes(32).toString('hex') },
    select: { id: true },
  })
  projects.push(row.id)
  const schema = `workspace_${row.id}`
  await prisma.$executeRawUnsafe(`CREATE SCHEMA IF NOT EXISTS "${schema}"`)
  await prisma.$executeRawUnsafe(
    `CREATE TABLE "${schema}"."users" (
       id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text UNIQUE NOT NULL, password text, name text,
       role text NOT NULL DEFAULT 'user', is_blocked boolean NOT NULL DEFAULT false, last_login timestamptz,
       created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())`,
  )
  await prisma.projectAuthConfig.create({ data: { projectId: row.id, emailCodesEnabled: true } })
  return { id: row.id, schema }
}

/** An account as an older table can hold it: the address exactly as it was typed. */
async function legacyAccount(schema: string, email: string, password = PASSWORD): Promise<string> {
  const [row] = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
    `INSERT INTO "${schema}"."users" (email, password, name) VALUES ($1, $2, 'Legacy') RETURNING id::text AS id`,
    email,
    await hashPassword(password),
  )
  return row.id
}

async function accountsFor(schema: string, address: string): Promise<Array<{ id: string; email: string }>> {
  return prisma.$queryRawUnsafe(`SELECT id::text AS id, email FROM "${schema}"."users" WHERE lower(email) = lower($1) ORDER BY email`, address)
}

async function next(route: typeof nextSignup, projectId: string, action: string, body: unknown): Promise<Answer> {
  const res = await route(
    new NextRequest(`https://backenly.test/api/v1/${projectId}/auth/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': nextIp() },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ projectId }) },
  )
  return { status: res.status, body: await res.json() }
}

async function runtime(projectId: string, action: string, body: unknown): Promise<Answer> {
  const res = await fetch(`${base}/api/v1/${projectId}/auth/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': nextIp() },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: await res.json() }
}

const doors = [
  ['the Next routes', (p: string, b: unknown) => next(nextSignup, p, 'signup', b), (p: string, b: unknown) => next(nextSignin, p, 'signin', b)],
  ['the runtime', (p: string, b: unknown) => runtime(p, 'signup', b), (p: string, b: unknown) => runtime(p, 'signin', b)],
] as const

async function eventually(check: () => boolean, ms = 10_000): Promise<boolean> {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (check()) return true
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return check()
}

beforeAll(async () => {
  ownerId = (await prisma.user.create({
    data: { email: `one-account-${crypto.randomBytes(6).toString('hex')}@example.test`, password: 'x', name: 'One Account Suite' },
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

describe.each(doors)('on %s', (_door, signUp, signIn) => {
  it('a second sign-up with the address in other capitals is refused, and the address is stored lowercased', async () => {
    const { id, schema } = await project()

    const first = await signUp(id, { email: ' Ana@Example.test ', password: PASSWORD })
    expect(first.status).toBe(201)
    expect(first.body.data.user.email).toBe('ana@example.test')

    const again = await signUp(id, { email: 'ANA@example.test', password: OTHER_PASSWORD })
    expect(again.status).toBe(409)
    expect(await accountsFor(schema, 'ana@example.test')).toHaveLength(1)
  }, 60_000)

  it('sign-in finds the account whatever the capitals typed', async () => {
    const { id } = await project()
    const up = await signUp(id, { email: 'bea@example.test', password: PASSWORD })

    const res = await signIn(id, { email: 'Bea@EXAMPLE.test', password: PASSWORD })

    expect(res.status).toBe(200)
    expect(String(res.body.data.user.id)).toBe(String(up.body.data.user.id))
  }, 60_000)

  it('sign-in finds an account an older table holds in capitals', async () => {
    const { id, schema } = await project()
    const cleo = await legacyAccount(schema, 'Cleo@example.test')

    const res = await signIn(id, { email: 'cleo@example.test', password: PASSWORD })

    expect(res.status).toBe(200)
    expect(String(res.body.data.user.id)).toBe(cleo)
  }, 60_000)

  it('two older accounts that differ only in capitals: the exact spelling wins, and any other spelling is refused', async () => {
    const { id, schema } = await project()
    const upper = await legacyAccount(schema, 'Dana@example.test', PASSWORD)
    await legacyAccount(schema, 'dana@example.test', OTHER_PASSWORD)

    const exact = await signIn(id, { email: 'Dana@example.test', password: PASSWORD })
    expect(exact.status).toBe(200)
    expect(String(exact.body.data.user.id)).toBe(upper)

    const neither = await signIn(id, { email: 'DANA@example.test', password: PASSWORD })
    expect(neither.status).toBe(401)
    expect(neither.body.error.message).toBe('Invalid email or password')
  }, 60_000)
})

describe('an account an older table holds in capitals', () => {
  it('gets its password reset', async () => {
    const { id, schema } = await project()
    await legacyAccount(schema, 'Cleo@example.test')

    expect(await issueEndUserPasswordReset(id, 'cleo@example.test')).toEqual({ found: true, emailSent: true })
  }, 60_000)

  it('is the account a magic link signs in, and no second one is made', async () => {
    const { id, schema } = await project()
    const cleo = await legacyAccount(schema, 'Cleo@example.test')
    const token = crypto.randomBytes(32).toString('hex')
    await prisma.$executeRawUnsafe(
      `CREATE TABLE "${schema}"."_magic_links" (
         id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text NOT NULL, token text NOT NULL UNIQUE,
         expires_at timestamptz NOT NULL, used_at timestamptz, created_at timestamptz NOT NULL DEFAULT now())`,
    )
    await prisma.$executeRawUnsafe(
      `INSERT INTO "${schema}"."_magic_links" (email, token, expires_at) VALUES ('cleo@example.test', $1, now() + interval '15 minutes')`,
      token,
    )

    const res = await verifyMagicLink(id, token)

    expect(res.status).toBe(200)
    expect(String(res.body.data.user.id)).toBe(cleo)
    expect(await accountsFor(schema, 'cleo@example.test')).toEqual([{ id: cleo, email: 'Cleo@example.test' }])
  }, 60_000)

  it('is the account an email code signs in, and no second one is made', async () => {
    const { id, schema } = await project()
    const cleo = await legacyAccount(schema, 'Cleo@example.test')
    const env = mainAuthEnvironment(id)

    expect((await requestEmailCode(id, { email: 'cleo@example.test' }, { ip: nextIp(), env })).status).toBe(200)
    expect(await eventually(() => mailedCodes.some((m) => m.email === 'cleo@example.test'))).toBe(true)
    const code = mailedCodes.filter((m) => m.email === 'cleo@example.test').pop()!.code
    const res = await verifyEmailCode(id, { email: 'cleo@example.test', code }, { ip: nextIp(), env })

    expect(res.status).toBe(200)
    expect(String(res.body.data.user.id)).toBe(cleo)
    expect(await accountsFor(schema, 'cleo@example.test')).toHaveLength(1)
  }, 60_000)

  it('is found by the admin users API, which refuses to create a second one', async () => {
    const { id, schema } = await project()
    const cleo = await legacyAccount(schema, 'Cleo@example.test')
    const ctx = { projectId: id, env: mainAuthEnvironment(id) }

    const listed = await adminListUsers(ctx, { email: 'CLEO@EXAMPLE.TEST' })
    expect(listed.status).toBe(200)
    expect(listed.body.data.users.map((u: { id: string }) => u.id)).toEqual([cleo])

    const created = await adminCreateUser(ctx, { email: 'cleo@example.test' })
    expect(created.status).toBe(409)
    expect(await accountsFor(schema, 'cleo@example.test')).toHaveLength(1)
  }, 60_000)

  it('is the account the agent blocks by address', async () => {
    const { id, schema } = await project()
    const cleo = await legacyAccount(schema, 'Cleo@example.test')

    // `confirmed`: the call as a person's approval runs it.
    const res = await executeAction({ action: 'BLOCK_USER', params: { email: 'cleo@example.test', confirmed: true } } as any, id, undefined, 0, undefined, false)

    expect(res).toMatchObject({ success: true })
    const [row] = await prisma.$queryRawUnsafe<Array<{ is_blocked: boolean }>>(`SELECT is_blocked FROM "${schema}"."users" WHERE id = $1::uuid`, cleo)
    expect(row.is_blocked).toBe(true)
  }, 60_000)
})

describe('a users table made from now on', () => {
  it('holds each address once, whatever its capitals', async () => {
    const row = await prisma.project.create({
      data: { name: 'emails-one-account-new', userId: ownerId, jwtSecret: crypto.randomBytes(32).toString('hex') },
      select: { id: true },
    })
    projects.push(row.id)
    const schema = `workspace_${row.id}`

    await ensureAuthUsersTable(row.id, { email: null })

    const indexes = await prisma.$queryRawUnsafe<Array<{ indexname: string }>>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = 'users'`,
      schema,
    )
    expect(indexes.map((i) => i.indexname)).toContain('users_email_lower_unique')
    await prisma.$executeRawUnsafe(`INSERT INTO "${schema}"."users" (email) VALUES ('eve@example.test')`)
    await expect(prisma.$executeRawUnsafe(`INSERT INTO "${schema}"."users" (email) VALUES ('Eve@example.test')`)).rejects.toThrow()
  }, 60_000)
})
