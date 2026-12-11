/**
 * THE email_verified COLUMN FOLLOWS THE PROJECT'S SETTING
 * =======================================================
 *
 * Production audit, 2026-12-05 (A4, A7): an unauthenticated resend-verification
 * call added an `email_verified` column to a project's `users` table while the
 * project did not require verification. Users who existed then were recorded
 * verified; the next sign-up was recorded unverified, so turning verification
 * on would have locked that person out, although the Auth page promises
 * "People who signed up earlier count as verified". Backenly's own drift check
 * then reported the column as a change made outside the governed pipeline, and
 * the resend answered "a verification link has been sent" while nothing was.
 *
 * Pinned here, against real workspace schemas, the real route handlers on both
 * runtimes and, for the drift check, the real change ledger:
 *
 *  1. No request but the switch adds the column: not resend, not a made-up
 *     verification token, not a magic-link sign-in. Resend says when nothing
 *     is sent.
 *  2. A sign-up while verification is off is recorded as verified.
 *  3. Turning verification on records everyone who has an account at that
 *     moment as verified, also where the column was already there.
 *  4. The column Backenly adds itself (the switch, the admin users API) is a
 *     governed change, which its drift check does not report.
 */

import '@/tests/helpers/real-web-standard'
import http from 'http'
import type { AddressInfo } from 'net'
import crypto from 'crypto'
import type { NextRequest } from 'next/server'

jest.mock('@/lib/email/project-smtp', () => {
  const actual = jest.requireActual('@/lib/email/project-smtp')
  // A sender is active, so turning verification on is allowed; nothing is sent.
  return { ...actual, getSmtpConfigView: jest.fn(async () => ({ activeSource: 'project' })) }
})

import app from '@/server/app'
import { prisma } from '@/lib/db/prisma'
import { POST as signup } from '@/app/api/v1/[projectId]/auth/signup/route'
import { POST as resendVerification } from '@/app/api/v1/[projectId]/auth/resend-verification/route'
import { hashPassword } from '@/lib/auth/password'
import {
  ensureEmailVerifiedColumn,
  verifyEndUserEmail,
  verifyMagicLink,
} from '@/lib/services/end-user-auth-flows'
import { saveAuthEmailPolicy } from '@/lib/services/auth-email-policy'
import { adminCreateUser } from '@/lib/services/end-user-admin'
import { mainAuthEnvironment } from '@/lib/branches/auth-environment'
import { captureSchemaSnapshot } from '@/lib/services/workspace-schema-snapshot'
import { detectShadowMutations } from '@/lib/core/drift-detector'
import { flushRecordedRequests } from '@/lib/traffic/request-recorder'

const PASSWORD = 'Correct-Horse-Battery-9'
let ownerId: string
const projects: string[] = []
let server: http.Server
let base = ''

let ipCounter = 0
function request(body: Record<string, unknown>): NextRequest {
  ipCounter += 1
  const headers = new Map<string, string>([
    ['content-type', 'application/json'],
    ['x-forwarded-for', `198.51.100.${ipCounter % 250}`],
  ])
  return {
    headers: { get: (name: string) => headers.get(name.toLowerCase()) ?? null },
    json: async () => body,
    url: 'http://localhost/api/v1/x/auth',
  } as unknown as NextRequest
}

async function call(handler: typeof signup, projectId: string, body: Record<string, unknown>) {
  const res = await handler(request(body), { params: Promise.resolve({ projectId }) })
  return { status: res.status, body: await res.json() }
}

/**
 * A project whose users table predates verification: every column the auth
 * contract wants except email_verified, so nothing else is added to it, and two
 * existing accounts.
 */
async function project(requireEmailVerification: boolean | null): Promise<{ id: string; schema: string }> {
  const row = await prisma.project.create({
    data: { name: 'email-verified-follows-setting', userId: ownerId, jwtSecret: crypto.randomBytes(32).toString('hex') },
    select: { id: true },
  })
  projects.push(row.id)
  const schema = `workspace_${row.id}`
  await prisma.$executeRawUnsafe(`CREATE SCHEMA IF NOT EXISTS "${schema}"`)
  await prisma.$executeRawUnsafe(
    `CREATE TABLE "${schema}"."users" (
       id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
       email      text UNIQUE NOT NULL,
       password   text,
       name       text,
       role       text NOT NULL DEFAULT 'user',
       is_blocked boolean NOT NULL DEFAULT false,
       last_login timestamptz,
       created_at timestamptz NOT NULL DEFAULT now(),
       updated_at timestamptz NOT NULL DEFAULT now()
     )`,
  )
  const hash = await hashPassword(PASSWORD)
  await prisma.$executeRawUnsafe(
    `INSERT INTO "${schema}"."users" (email, password, name)
     VALUES ('existing-a@example.test', $1, 'A'), ('existing-b@example.test', $1, 'B')`,
    hash,
  )
  if (requireEmailVerification !== null) {
    await prisma.projectAuthConfig.create({ data: { projectId: row.id, requireEmailVerification } })
  }
  return { id: row.id, schema }
}

async function hasColumn(schema: string): Promise<boolean> {
  const rows = await prisma.$queryRawUnsafe<unknown[]>(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = 'users' AND column_name = 'email_verified'`,
    schema,
  )
  return rows.length > 0
}

async function hasTable(schema: string, table: string): Promise<boolean> {
  const rows = await prisma.$queryRawUnsafe<unknown[]>(
    `SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2`,
    schema,
    table,
  )
  return rows.length > 0
}

async function verifiedByEmail(schema: string): Promise<Record<string, boolean>> {
  const rows = await prisma.$queryRawUnsafe<{ email: string; email_verified: boolean }[]>(
    `SELECT email, email_verified FROM "${schema}"."users" ORDER BY email`,
  )
  return Object.fromEntries(rows.map((r) => [r.email, r.email_verified]))
}

/** Work a route does after answering gets the time it would need. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 600))

beforeAll(async () => {
  ownerId = (await prisma.user.create({
    data: { email: `verified-follows-${crypto.randomBytes(6).toString('hex')}@example.test`, password: 'x', name: 'Verified Column Suite' },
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
  await prisma.projectAuthConfig.deleteMany({ where: { projectId: { in: projects } } }).catch(() => {})
  await prisma.project.deleteMany({ where: { userId: ownerId } }).catch(() => {})
  await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
}, 120_000)

describe('no request but the switch adds the column', () => {
  it('resend with verification off says nothing was sent, and leaves users as it was', async () => {
    const { id, schema } = await project(null)

    const res = await call(resendVerification, id, { email: 'existing-a@example.test' })

    expect(res).toEqual({ status: 200, body: { data: { message: 'Email verification is off for this project, so no link was sent.' } } })
    await settle()
    expect(await hasColumn(schema)).toBe(false)
    expect(await hasTable(schema, '_email_verifications')).toBe(false)
  }, 60_000)

  it('a made-up verification token finds nothing and adds nothing', async () => {
    const { id, schema } = await project(false)

    const res = await verifyEndUserEmail(id, 'f'.repeat(64))

    expect(res.status).toBe(400)
    expect(await hasColumn(schema)).toBe(false)
    expect(await hasTable(schema, '_email_verifications')).toBe(false)
  }, 60_000)

  it('a magic-link sign-in signs in without adding it', async () => {
    const { id, schema } = await project(false)
    const token = crypto.randomBytes(32).toString('hex')
    await prisma.$executeRawUnsafe(
      `CREATE TABLE "${schema}"."_magic_links" (
         id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text NOT NULL, token text NOT NULL UNIQUE,
         expires_at timestamptz NOT NULL, used_at timestamptz, created_at timestamptz NOT NULL DEFAULT now())`,
    )
    await prisma.$executeRawUnsafe(
      `INSERT INTO "${schema}"."_magic_links" (email, token, expires_at) VALUES ('existing-a@example.test', $1, now() + interval '15 minutes')`,
      token,
    )

    const res = await verifyMagicLink(id, token)

    expect(res.status).toBe(200)
    expect(res.body.data.token).toBeTruthy()
    expect(await hasColumn(schema)).toBe(false)
  }, 60_000)
})

describe('a sign-up while verification is off', () => {
  it('is recorded as verified where the table records verification (Next route)', async () => {
    const { id, schema } = await project(false)
    await ensureEmailVerifiedColumn(id, schema)

    const res = await call(signup, id, { email: 'new@example.test', password: PASSWORD })

    expect(res.status).toBe(201)
    expect((await verifiedByEmail(schema))['new@example.test']).toBe(true)
  }, 60_000)

  it('is recorded as verified where the table records verification (runtime)', async () => {
    const { id, schema } = await project(false)
    await ensureEmailVerifiedColumn(id, schema)

    const res = await fetch(`${base}/api/v1/${id}/auth/signup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': `198.18.7.${crypto.randomInt(1, 250)}` },
      body: JSON.stringify({ email: 'new@example.test', password: PASSWORD }),
    })

    expect(res.status).toBe(201)
    expect((await verifiedByEmail(schema))['new@example.test']).toBe(true)
  }, 60_000)
})

describe('turning verification on', () => {
  it('records everyone who has an account at that moment as verified, also where the column was already there', async () => {
    const { id, schema } = await project(false)
    // A row written unverified while verification was off, as sign-up did.
    await ensureEmailVerifiedColumn(id, schema)
    await prisma.$executeRawUnsafe(`UPDATE "${schema}"."users" SET email_verified = false WHERE email = 'existing-a@example.test'`)

    const saved = await saveAuthEmailPolicy(id, { requireEmailVerification: true })

    expect(saved.ok).toBe(true)
    expect(await verifiedByEmail(schema)).toEqual({ 'existing-a@example.test': true, 'existing-b@example.test': true })
    // And a sign-up from then on is asked to verify.
    expect((await call(signup, id, { email: 'later@example.test', password: PASSWORD })).status).toBe(201)
    expect((await verifiedByEmail(schema))['later@example.test']).toBe(false)
  }, 60_000)
})

describe('Backenly does not report its own change as made outside the governed pipeline', () => {
  const originalEngineMode = process.env.ENGINE_MODE
  beforeAll(() => {
    // The change ledger records only outside integration mode.
    process.env.ENGINE_MODE = 'runtime'
  })
  afterAll(() => {
    process.env.ENGINE_MODE = originalEngineMode
  })

  const usersShadow = async (projectId: string) =>
    (await detectShadowMutations(projectId)).filter((f) => (f.details as { tableName?: string }).tableName === 'users')

  it('an anonymous resend changes nothing the check could report', async () => {
    const { id } = await project(false)
    await captureSchemaSnapshot(id, 'post_migration')

    expect((await call(resendVerification, id, { email: 'existing-a@example.test' })).status).toBe(200)
    await settle()

    expect(await usersShadow(id)).toEqual([])
  }, 120_000)

  it('the switch adds the column as a governed change', async () => {
    const { id, schema } = await project(false)
    await captureSchemaSnapshot(id, 'post_migration')

    expect((await saveAuthEmailPolicy(id, { requireEmailVerification: true })).ok).toBe(true)

    expect(await hasColumn(schema)).toBe(true)
    expect(await usersShadow(id)).toEqual([])
  }, 120_000)

  it('the admin users API recording emailVerified adds the column as a governed change', async () => {
    const { id, schema } = await project(false)
    await captureSchemaSnapshot(id, 'post_migration')

    const created = await adminCreateUser({ projectId: id, env: mainAuthEnvironment(id) }, { email: 'made-by-server@example.test', emailVerified: false })

    expect(created.status).toBe(201)
    expect(await hasColumn(schema)).toBe(true)
    expect(await usersShadow(id)).toEqual([])
  }, 120_000)
})
