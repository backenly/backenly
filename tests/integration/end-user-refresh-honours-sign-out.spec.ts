/**
 * A SIGNED-OUT END-USER SESSION IS NEVER RENEWED
 * ==============================================
 *
 * /auth/refresh-token checked a session's signature, its project, that its
 * user exists and is not blocked, and then issued a new session under a new
 * jti. It never read the revocation list /auth/logout writes, so anyone still
 * holding a signed-out token could refresh it into a live session, again and
 * again: signing out lasted until the next refresh. Found by the independent
 * review of #937.
 *
 * A second gap sat under it: /auth/logout kept a revocation only until the
 * token's own expiry, and every pruner deletes rows past expires_at, while
 * refresh renews a session up to seven days past its expiry. A revocation is
 * now kept until the session can no longer be renewed. And a sign-out whose
 * revocation could not be recorded answered "Logged out successfully" while
 * the session kept working; it now answers 503 SIGN_OUT_FAILED.
 *
 * Through the real Next routes, against a real database, on a project
 * provisioned the normal way; only PostgREST's schema registry and the Cloud
 * entitlement lookup are stubbed, as in end-user-session-tokens.spec.ts.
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
import { REFRESH_GRACE_SECONDS } from '@/lib/services/end-user-auth-flows'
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
  if (mainSchema) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${mainSchema}" CASCADE`).catch(() => {})
  if (ownerId) {
    await prisma.project.deleteMany({ where: { userId: ownerId } }).catch(() => {})
    await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
  }
  if (originalEdition === undefined) delete process.env.BACKENLY_EDITION
  else process.env.BACKENLY_EDITION = originalEdition
}, 120_000)

let userId: string
let email: string

/** A session for the signed-up user, as the project would sign one, ending at `exp` (seconds). */
async function sessionEnding(exp: number): Promise<string> {
  const p = await prisma.project.findUnique({ where: { id: projectId }, select: { jwtSecret: true } })
  const now = Math.floor(Date.now() / 1000)
  return jwt.sign(
    { userId, email, projectId, role: 'user', jti: crypto.randomUUID(), iat: Math.min(now, exp - 3600), exp },
    resolveJwtSecret(p!.jwtSecret!),
    { algorithm: 'HS256' },
  )
}

const revocation = async (token: string) =>
  (await prisma.$queryRawUnsafe<{ expires_at: Date }[]>(
    `SELECT expires_at FROM "${mainSchema}"."_token_blacklist" WHERE jti = $1`,
    (jwt.decode(token) as { jti: string }).jti,
  ))[0] ?? null

beforeAll(async () => {
  email = 'refresh-sign-out@example.test'
  const res = await call(signup, 'signup', { email, password: 'Correct-Horse-9' })
  expect(res.status).toBe(201)
  userId = String(res.body.data.user.id)
}, 60_000)

it('renews a live session (the control)', async () => {
  const token = await sessionEnding(Math.floor(Date.now() / 1000) + 3600)
  const res = await call(refresh, 'refresh-token', { token })
  expect(res.status).toBe(200)
  expect(await resolveEndUserFromToken(projectId, res.body.data.token)).toMatchObject({ userId })
}, 60_000)

it('never renews a session its user signed out of', async () => {
  const token = await sessionEnding(Math.floor(Date.now() / 1000) + 3600)
  expect((await call(logout, 'logout', { token })).status).toBe(200)
  expect(await resolveEndUserFromToken(projectId, token)).toBeNull()

  const res = await call(refresh, 'refresh-token', { token })
  expect(res.status).toBe(401)
  expect(res.body.error).toMatchObject({ code: 'UNAUTHORIZED', message: 'This session was signed out. Please sign in again.' })
  // Asking again changes nothing.
  expect((await call(refresh, 'refresh-token', { token })).status).toBe(401)
}, 60_000)

it("keeps a sign-out until the session's refresh grace has passed, through a later sign-out's prune", async () => {
  // Expired an hour ago: still renewable for almost seven days (the control).
  const exp = Math.floor(Date.now() / 1000) - 3600
  const expired = await sessionEnding(exp)
  expect((await call(refresh, 'refresh-token', { token: expired })).status).toBe(200)

  expect((await call(logout, 'logout', { token: expired })).status).toBe(200)
  const kept = await revocation(expired)
  expect(kept).not.toBeNull()
  expect(Math.round(kept!.expires_at.getTime() / 1000)).toBe(exp + REFRESH_GRACE_SECONDS)

  // Another sign-out prunes the revocations no session can use any more.
  const other = await sessionEnding(Math.floor(Date.now() / 1000) + 3600)
  expect((await call(logout, 'logout', { token: other })).status).toBe(200)
  expect(await revocation(expired)).not.toBeNull()

  expect((await call(refresh, 'refresh-token', { token: expired })).status).toBe(401)
}, 60_000)

it('extends a revocation written with the shorter retention when the session is signed out again', async () => {
  const exp = Math.floor(Date.now() / 1000) + 3600
  const token = await sessionEnding(exp)
  // As /auth/logout wrote it before: kept only until the token's own expiry.
  await prisma.$executeRawUnsafe(
    `INSERT INTO "${mainSchema}"."_token_blacklist" (jti, expires_at) VALUES ($1, to_timestamp($2::double precision))`,
    (jwt.decode(token) as { jti: string }).jti,
    exp,
  )
  expect((await call(logout, 'logout', { token })).status).toBe(200)
  expect(Math.round((await revocation(token))!.expires_at.getTime() / 1000)).toBe(exp + REFRESH_GRACE_SECONDS)
}, 60_000)

it('says a sign-out failed when its revocation could not be recorded, instead of "Logged out successfully"', async () => {
  const token = await sessionEnding(Math.floor(Date.now() / 1000) + 3600)
  // A list that cannot take this session's jti (a uuid is not an integer): the write fails.
  await prisma.$executeRawUnsafe(`DROP TABLE "${mainSchema}"."_token_blacklist"`)
  await prisma.$executeRawUnsafe(
    `CREATE TABLE "${mainSchema}"."_token_blacklist" (jti integer PRIMARY KEY, expires_at timestamptz NOT NULL, revoked_at timestamptz NOT NULL DEFAULT now())`,
  )
  try {
    const res = await call(logout, 'logout', { token })
    expect(res.status).toBe(503)
    expect(res.body.error).toMatchObject({ code: 'SIGN_OUT_FAILED' })
  } finally {
    await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS "${mainSchema}"."_token_blacklist"`)
  }
}, 60_000)
