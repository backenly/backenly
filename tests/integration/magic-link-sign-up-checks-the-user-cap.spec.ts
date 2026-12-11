/**
 * A FIRST MAGIC-LINK SIGN-IN IS A SIGN-UP, AND IS HELD TO THE PLAN'S USER CAP
 * ==========================================================================
 *
 * Production audit, 2026-12-05 (A8): a magic-link sign-in for an address with
 * no account creates one, and it did so without asking whether the project's
 * plan allows another monthly active user. Sign-up, email codes, OAuth and the
 * admin users API all ask (canAcceptNewEndUser). Now this path does too; people
 * who already have an account keep signing in.
 *
 * Real database; the plan's answer is set by the test.
 */

const CAP_MESSAGE = 'This app has reached the number of people its plan allows this month.'
jest.mock('@/lib/quota/kernel', () => ({
  ...jest.requireActual('@/lib/quota/kernel'),
  trackEndUserActive: jest.fn(async () => {}),
  canAcceptNewEndUser: jest.fn(async () => ({ allowed: false, message: CAP_MESSAGE })),
}))

import crypto from 'crypto'
import { prisma } from '@/lib/db/prisma'
import { verifyMagicLink } from '@/lib/services/end-user-auth-flows'

let ownerId: string
let projectId: string
let schema: string

async function link(email: string): Promise<string> {
  const token = crypto.randomBytes(32).toString('hex')
  await prisma.$executeRawUnsafe(
    `INSERT INTO "${schema}"."_magic_links" (email, token, expires_at) VALUES ($1, $2, now() + interval '15 minutes')`,
    email,
    token,
  )
  return token
}

const accounts = async (email: string) =>
  (await prisma.$queryRawUnsafe<unknown[]>(`SELECT 1 FROM "${schema}"."users" WHERE email = $1`, email)).length

beforeAll(async () => {
  ownerId = (await prisma.user.create({
    data: { email: `magic-cap-${crypto.randomBytes(6).toString('hex')}@example.test`, password: 'x', name: 'Magic Cap Suite' },
    select: { id: true },
  })).id
  projectId = (await prisma.project.create({
    data: { name: 'magic-cap', userId: ownerId, jwtSecret: crypto.randomBytes(32).toString('hex') },
    select: { id: true },
  })).id
  schema = `workspace_${projectId}`
  await prisma.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`)
  await prisma.$executeRawUnsafe(
    `CREATE TABLE "${schema}"."users" (
       id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text UNIQUE NOT NULL, password text, name text,
       role text NOT NULL DEFAULT 'user', is_blocked boolean NOT NULL DEFAULT false, last_login timestamptz,
       created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())`,
  )
  await prisma.$executeRawUnsafe(
    `CREATE TABLE "${schema}"."_magic_links" (
       id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text NOT NULL, token text NOT NULL UNIQUE,
       expires_at timestamptz NOT NULL, used_at timestamptz, created_at timestamptz NOT NULL DEFAULT now())`,
  )
  await prisma.$executeRawUnsafe(`INSERT INTO "${schema}"."users" (email, password) VALUES ('member@example.test', 'x')`)
}, 60_000)

afterAll(async () => {
  await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  await prisma.project.deleteMany({ where: { userId: ownerId } }).catch(() => {})
  await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
}, 60_000)

it('refuses to create an account once the plan allows no more people this month', async () => {
  const res = await verifyMagicLink(projectId, await link('newcomer@example.test'))

  expect(res).toEqual({ status: 403, body: { error: { code: 'FORBIDDEN', message: CAP_MESSAGE } } })
  expect(await accounts('newcomer@example.test')).toBe(0)
}, 60_000)

it('still signs in someone who already has an account', async () => {
  const res = await verifyMagicLink(projectId, await link('member@example.test'))

  expect(res.status).toBe(200)
  expect(res.body.data.token).toBeTruthy()
}, 60_000)
