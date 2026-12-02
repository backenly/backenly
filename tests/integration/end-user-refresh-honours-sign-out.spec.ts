/**
 * A SIGNED-OUT END-USER SESSION IS NEVER RENEWED, AND ONLY A SESSION IS
 * ====================================================================
 *
 * /auth/refresh-token checked a session's signature, its project, that its
 * user exists and is not blocked, and then issued a new session under a new
 * jti. It never read the revocation list /auth/logout writes, so anyone still
 * holding a signed-out token could refresh it into a live session, again and
 * again: signing out lasted until the next refresh. Found by the independent
 * review of #937. Its review found the rest:
 *
 *   - refresh renewed any token the project signed that named a user,
 *     including a realtime ticket, which travels in a URL (so logs keep it),
 *     into a seven-day session; the data doors read a ticket as a session too;
 *   - /auth/logout kept a revocation only until the token's own expiry, though
 *     refresh renews a session for seven days past it and every pruner deletes
 *     rows past expires_at;
 *   - /auth/logout answered "Logged out successfully" when nothing was signed
 *     out: a revocation that was not recorded, a token of the other
 *     environment, a token with no session id.
 *
 * Through the real Next routes and the shared flows, against a real database,
 * on a project provisioned the normal way; only PostgREST's schema registry
 * and the Cloud entitlement lookup are stubbed, as in
 * end-user-session-tokens.spec.ts.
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
import { endUserTokenSecret } from '@/lib/branches/auth-environment'
import {
  REVOCATION_KEPT_PAST_EXPIRY_SECONDS,
  logoutEndUser,
  refreshEndUserToken,
} from '@/lib/services/end-user-auth-flows'
import { resolveEndUserFromToken } from '@/server/lib/end-user-identity'
import { POST as signup } from '@/app/api/v1/[projectId]/auth/signup/route'
import { POST as refresh } from '@/app/api/v1/[projectId]/auth/refresh-token/route'
import { POST as logout } from '@/app/api/v1/[projectId]/auth/logout/route'

let ownerId: string
let projectId: string
let mainSchema: string
let ip = 0

async function call(route: typeof signup, action: string, body: unknown) {
  ip++
  const res = await route(
    new NextRequest(`https://backenly.test/api/v1/${projectId}/auth/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.89.0.${ip}` },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ projectId }) },
  )
  return { status: res.status, body: (await res.json()) as any }
}

const originalEdition = process.env.BACKENLY_EDITION

beforeAll(async () => {
  // Cloud: the edition that provisions projects, and the one the Next routes serve.
  process.env.BACKENLY_EDITION = 'cloud'
  ownerId = (await prisma.user.create({
    data: { email: `refresh-sign-out-${crypto.randomBytes(6).toString('hex')}@example.test` },
  })).id
  const project = await createProvisionedProject({ name: 'refresh-sign-out', userId: ownerId })
  projectId = project.id
  mainSchema = project.postgresSchema
}, 120_000)

afterAll(async () => {
  if (mainSchema) {
    await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${mainSchema}_br_refreshtest" CASCADE`).catch(() => {})
    await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${mainSchema}" CASCADE`).catch(() => {})
  }
  if (ownerId) {
    await prisma.project.deleteMany({ where: { userId: ownerId } }).catch(() => {})
    await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
  }
  if (originalEdition === undefined) delete process.env.BACKENLY_EDITION
  else process.env.BACKENLY_EDITION = originalEdition
}, 120_000)

let userId: string
let email: string

const now = () => Math.floor(Date.now() / 1000)

async function projectSecret(): Promise<string> {
  const p = await prisma.project.findUnique({ where: { id: projectId }, select: { jwtSecret: true } })
  return resolveJwtSecret(p!.jwtSecret!)
}

/** A token the project signs, with these claims (a session for the signed-up user unless overridden). */
async function signed(claims: Record<string, unknown>, secret?: string): Promise<string> {
  return jwt.sign(
    { userId, email, projectId, role: 'user', jti: crypto.randomUUID(), iat: now() - 60, ...claims },
    secret ?? (await projectSecret()),
    { algorithm: 'HS256' },
  )
}

/** A session for the signed-up user, as the project would sign one, ending at `exp` (seconds). */
const sessionEnding = (exp: number) => signed({ iat: Math.min(now(), exp - 3600), exp })

const jtiOf = (token: string) => (jwt.decode(token) as { jti: string }).jti

async function ensureList(schema = mainSchema): Promise<void> {
  await prisma.$executeRawUnsafe(
    `CREATE TABLE IF NOT EXISTS "${schema}"."_token_blacklist" (jti text PRIMARY KEY, expires_at timestamptz NOT NULL, revoked_at timestamptz NOT NULL DEFAULT now())`,
  )
}

const revocation = async (token: string, schema = mainSchema) =>
  (await prisma.$queryRawUnsafe<{ expires_at: Date }[]>(
    `SELECT expires_at FROM "${schema}"."_token_blacklist" WHERE jti = $1`,
    jtiOf(token),
  ))[0] ?? null

beforeAll(async () => {
  email = 'refresh-sign-out@example.test'
  const res = await call(signup, 'signup', { email, password: 'Correct-Horse-9' })
  expect(res.status).toBe(201)
  userId = String(res.body.data.user.id)
}, 60_000)

it('renews a live session (the control)', async () => {
  const token = await sessionEnding(now() + 3600)
  const res = await call(refresh, 'refresh-token', { token })
  expect(res.status).toBe(200)
  expect(await resolveEndUserFromToken(projectId, res.body.data.token)).toMatchObject({ userId })
}, 60_000)

it('never renews a session its user signed out of', async () => {
  const token = await sessionEnding(now() + 3600)
  expect((await call(logout, 'logout', { token })).status).toBe(200)
  expect(await resolveEndUserFromToken(projectId, token)).toBeNull()

  const res = await call(refresh, 'refresh-token', { token })
  expect(res.status).toBe(401)
  expect(res.body.error).toMatchObject({ code: 'UNAUTHORIZED', message: 'This session was signed out. Please sign in again.' })
  // Asking again changes nothing.
  expect((await call(refresh, 'refresh-token', { token })).status).toBe(401)
}, 60_000)

it("keeps a sign-out past the session's whole refresh grace, through a later sign-out's prune", async () => {
  // Expired an hour ago: still renewable for almost seven days (the control).
  const exp = now() - 3600
  const expired = await sessionEnding(exp)
  expect((await call(refresh, 'refresh-token', { token: expired })).status).toBe(200)

  expect((await call(logout, 'logout', { token: expired })).status).toBe(200)
  const kept = await revocation(expired)
  expect(kept).not.toBeNull()
  expect(Math.round(kept!.expires_at.getTime() / 1000)).toBe(exp + REVOCATION_KEPT_PAST_EXPIRY_SECONDS)

  // Another sign-out prunes the revocations no session can use any more.
  const other = await sessionEnding(now() + 3600)
  expect((await call(logout, 'logout', { token: other })).status).toBe(200)
  expect(await revocation(expired)).not.toBeNull()

  expect((await call(refresh, 'refresh-token', { token: expired })).status).toBe(401)
}, 60_000)

it('extends a revocation written with the shorter retention when the session is signed out again', async () => {
  await ensureList()
  const exp = now() + 3600
  const token = await sessionEnding(exp)
  // As /auth/logout wrote it before: kept only until the token's own expiry.
  await prisma.$executeRawUnsafe(
    `INSERT INTO "${mainSchema}"."_token_blacklist" (jti, expires_at) VALUES ($1, to_timestamp($2::double precision))`,
    jtiOf(token),
    exp,
  )
  expect((await call(logout, 'logout', { token })).status).toBe(200)
  expect(Math.round((await revocation(token))!.expires_at.getTime() / 1000)).toBe(exp + REVOCATION_KEPT_PAST_EXPIRY_SECONDS)
}, 60_000)

it('never renews a realtime ticket, fresh or expired, and no data door reads one as a session', async () => {
  // As lib/realtime/sse-ticket.ts mints one: the project's secret, the user, typ 'sse', 30 seconds.
  const ticket = (exp: number) => signed({ typ: 'sse', keyId: null, svc: false, iat: exp - 30, exp })
  for (const t of [await ticket(now() + 30), await ticket(now() - 3600)]) {
    const res = await call(refresh, 'refresh-token', { token: t })
    expect(res.status).toBe(401)
    expect(res.body.error.message).toBe('This token is not a session that can be renewed. Please sign in again.')
  }
  expect(await resolveEndUserFromToken(projectId, await ticket(now() + 30))).toBeNull()
}, 60_000)

it('never renews a token with no expiry, and keeps it revoked for good once signed out', async () => {
  const forever = await signed({})
  expect((await call(refresh, 'refresh-token', { token: forever })).status).toBe(401)
  expect((await call(logout, 'logout', { token: forever })).status).toBe(200)
  expect((await revocation(forever))!.expires_at.getUTCFullYear()).toBe(9999)
  expect(await resolveEndUserFromToken(projectId, forever)).toBeNull()
}, 60_000)

it('says a token with no session id cannot be signed out, instead of "Logged out successfully", and never renews it', async () => {
  const p = await projectSecret()
  const noJti = jwt.sign({ userId, email, projectId, role: 'user' }, p, { algorithm: 'HS256', expiresIn: '1h' })
  const res = await call(logout, 'logout', { token: noJti })
  expect(res.status).toBe(422)
  expect(res.body.error).toMatchObject({ code: 'SIGN_OUT_UNSUPPORTED' })
  // It ends when it expires, as the answer says: refresh does not extend it.
  expect((await call(refresh, 'refresh-token', { token: noJti })).status).toBe(401)
}, 60_000)

describe('a preview branch', () => {
  const branch = { id: crypto.randomUUID(), name: 'refresh-test' }
  const schemaName = () => `${mainSchema}_br_refreshtest`
  const env = () => ({ schemaName: schemaName(), branch })
  let branchToken: string

  beforeAll(async () => {
    await prisma.$executeRawUnsafe(`CREATE SCHEMA "${schemaName()}"`)
    await prisma.$executeRawUnsafe(
      `CREATE TABLE "${schemaName()}".users (id uuid PRIMARY KEY, email text, role text NOT NULL DEFAULT 'user', is_blocked boolean NOT NULL DEFAULT false)`,
    )
    await prisma.$executeRawUnsafe(`INSERT INTO "${schemaName()}".users (id, email) VALUES ($1::uuid, $2)`, userId, email)
    branchToken = await signed({ br: branch.id, exp: now() + 3600 }, endUserTokenSecret(await projectSecret(), branch))
  }, 60_000)

  it("is not signed out on production: the answer names the token's environment", async () => {
    const res = await logoutEndUser(projectId, branchToken)
    expect(res.status).toBe(401)
    expect(res.body.error).toMatchObject({ code: 'BRANCH_TOKEN_ON_MAIN' })
  }, 60_000)

  it("signs a branch session out in the branch's own list, and refresh there never renews it", async () => {
    expect((await refreshEndUserToken(projectId, branchToken, env())).status).toBe(200)
    expect((await logoutEndUser(projectId, branchToken, env())).status).toBe(200)
    expect(await revocation(branchToken, schemaName())).not.toBeNull()
    await ensureList()
    expect(await revocation(branchToken)).toBeNull()
    expect((await refreshEndUserToken(projectId, branchToken, env())).status).toBe(401)
  }, 60_000)
})

it('says a sign-out failed when its revocation could not be recorded, and refresh is not stopped by a list that holds none', async () => {
  const token = await sessionEnding(now() + 3600)
  // A list that cannot take this session's jti (a uuid is not an integer): the write fails.
  await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS "${mainSchema}"."_token_blacklist"`)
  await prisma.$executeRawUnsafe(
    `CREATE TABLE "${mainSchema}"."_token_blacklist" (jti integer PRIMARY KEY, expires_at timestamptz NOT NULL, revoked_at timestamptz NOT NULL DEFAULT now())`,
  )
  try {
    const res = await call(logout, 'logout', { token })
    expect(res.status).toBe(503)
    expect(res.body.error).toMatchObject({ code: 'SIGN_OUT_FAILED' })
    // Such a list could never have recorded a sign-out, so it does not stop a renewal either.
    expect((await call(refresh, 'refresh-token', { token })).status).toBe(200)
  } finally {
    await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS "${mainSchema}"."_token_blacklist"`)
  }
}, 60_000)
