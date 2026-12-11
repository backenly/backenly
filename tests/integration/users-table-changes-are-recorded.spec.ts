/**
 * CHANGES AUTH MAKES TO THE USERS TABLE ARE RECORDED, AND NOT FLAGGED AS DRIFT
 * ===========================================================================
 *
 * Production audit, 2026-12-05 (follow-up to A4): auth code changes a
 * project's `users` table from requests. The first sign-up creates it; a
 * sign-up, a link or the admin users API adds the columns sign-in needs; every
 * sign-in ran an ALTER adding last_login; the admin users API added metadata;
 * an agent's block added is_blocked. None of it was a governed change, so
 * Backenly's own drift check (detectShadowMutations) reported each addition as
 * a change "made outside the governed pipeline" and asked the owner to approve
 * it, and the project's history never showed it.
 *
 * Now each runs only when something is missing, as one governed change: in
 * the history, with the schema baseline moved, so the drift check is quiet. A
 * table that needs nothing opens no change.
 *
 * Real database and the real change ledger (ENGINE_MODE=runtime).
 */

import '@/tests/helpers/real-web-standard'
import crypto from 'crypto'
import { NextRequest } from 'next/server'

import { prisma } from '@/lib/db/prisma'
import { POST as signup } from '@/app/api/v1/[projectId]/auth/signup/route'
import { POST as signin } from '@/app/api/v1/[projectId]/auth/signin/route'
import { hashPassword } from '@/lib/auth/password'
import { adminCreateUser } from '@/lib/services/end-user-admin'
import { executeAction } from '@/lib/ai/minimal-executor'
import { mainAuthEnvironment } from '@/lib/branches/auth-environment'
import { captureSchemaSnapshot } from '@/lib/services/workspace-schema-snapshot'
import { detectShadowMutations } from '@/lib/core/drift-detector'
import { closeChangeLockPool } from '@/lib/changes/lock'

const PASSWORD = 'Correct-Horse-Battery-9!'
const originalEngineMode = process.env.ENGINE_MODE
let ownerId: string
const projects: string[] = []
let ip = 0

const COMPLETE = `id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text UNIQUE NOT NULL, password text, name text,
  role text NOT NULL DEFAULT 'user', is_blocked boolean NOT NULL DEFAULT false, last_login timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()`

/** A project with its schema, a users table of `columns` (none when null), and a schema baseline taken now. */
async function project(columns: string | null): Promise<{ id: string; schema: string }> {
  const row = await prisma.project.create({
    data: { name: 'users-table-recorded', userId: ownerId, jwtSecret: crypto.randomBytes(32).toString('hex') },
    select: { id: true },
  })
  projects.push(row.id)
  const schema = `workspace_${row.id}`
  await prisma.$executeRawUnsafe(`CREATE SCHEMA IF NOT EXISTS "${schema}"`)
  if (columns) await prisma.$executeRawUnsafe(`CREATE TABLE "${schema}"."users" (${columns})`)
  await captureSchemaSnapshot(row.id, 'post_migration')
  return { id: row.id, schema }
}

async function call(route: typeof signup, projectId: string, action: string, body: unknown): Promise<{ status: number; body: any }> {
  const res = await route(
    new NextRequest(`https://backenly.test/api/v1/${projectId}/auth/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.97.${Math.floor(++ip / 250) % 250}.${ip % 250}` },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ projectId }) },
  )
  return { status: res.status, body: await res.json() }
}

const usersDrift = async (projectId: string) =>
  (await detectShadowMutations(projectId)).filter((f) => (f.details as { tableName?: string }).tableName === 'users')

async function columns(schema: string): Promise<string[]> {
  const rows = await prisma.$queryRawUnsafe<Array<{ column_name: string }>>(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'users'`,
    schema,
  )
  return rows.map((r) => r.column_name)
}

async function changeTitles(projectId: string): Promise<string[]> {
  return (await prisma.backendChange.findMany({ where: { projectId }, orderBy: { seq: 'asc' }, select: { title: true } })).map((c) => c.title)
}

async function eventually(check: () => Promise<boolean>, ms = 10_000): Promise<boolean> {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (await check()) return true
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return check()
}

beforeAll(async () => {
  process.env.ENGINE_MODE = 'runtime'
  ownerId = (await prisma.user.create({
    data: { email: `users-recorded-${crypto.randomBytes(6).toString('hex')}@example.test`, password: 'x', name: 'Users Table Suite' },
    select: { id: true },
  })).id
}, 60_000)

afterAll(async () => {
  for (const id of projects) {
    await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "workspace_${id}" CASCADE`).catch(() => {})
  }
  await prisma.project.deleteMany({ where: { userId: ownerId } }).catch(() => {})
  await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
  await closeChangeLockPool()
  process.env.ENGINE_MODE = originalEngineMode
}, 120_000)

it('the first sign-up creates the users table as a governed change', async () => {
  const { id, schema } = await project(null)

  expect((await call(signup, id, 'signup', { email: 'first@example.test', password: PASSWORD })).status).toBe(201)

  expect(await columns(schema)).toContain('email')
  expect(await changeTitles(id)).toContain('Create the users table for sign-in')
  expect(await usersDrift(id)).toEqual([])
}, 120_000)

it('a sign-up adds the auth columns a users table lacks as a governed change', async () => {
  const { id, schema } = await project('id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text UNIQUE NOT NULL, password text')

  expect((await call(signup, id, 'signup', { email: 'second@example.test', password: PASSWORD })).status).toBe(201)

  expect(await columns(schema)).toEqual(expect.arrayContaining(['role', 'is_blocked', 'last_login']))
  expect(await changeTitles(id)).toContain('Add name, role, is_blocked, last_login, createdAt and updatedAt to users for sign-in')
  expect(await usersDrift(id)).toEqual([])
}, 120_000)

it('a sign-in on a table without last_login adds it as a governed change', async () => {
  const { id, schema } = await project(COMPLETE.replace('last_login timestamptz,', ''))
  await prisma.$executeRawUnsafe(`INSERT INTO "${schema}"."users" (email, password) VALUES ('signs-in@example.test', $1)`, await hashPassword(PASSWORD))
  await captureSchemaSnapshot(id, 'post_migration')

  expect((await call(signin, id, 'signin', { email: 'signs-in@example.test', password: PASSWORD })).status).toBe(200)

  expect(await eventually(async () => (await columns(schema)).includes('last_login'))).toBe(true)
  expect(await changeTitles(id)).toContain('Add last_login to users')
  expect(await usersDrift(id)).toEqual([])
}, 120_000)

it('the admin users API adds metadata as a governed change', async () => {
  const { id, schema } = await project(COMPLETE)

  const created = await adminCreateUser({ projectId: id, env: mainAuthEnvironment(id) }, { email: 'made@example.test', metadata: { plan: 'team' } })

  expect(created.status).toBe(201)
  expect(await columns(schema)).toContain('metadata')
  expect(await changeTitles(id)).toContain('Add metadata to users')
  expect(await usersDrift(id)).toEqual([])
}, 120_000)

it("an agent's block adds is_blocked as a governed change", async () => {
  const { id, schema } = await project(COMPLETE.replace('is_blocked boolean NOT NULL DEFAULT false,', ''))
  await prisma.$executeRawUnsafe(`INSERT INTO "${schema}"."users" (email) VALUES ('blocked@example.test')`)
  await captureSchemaSnapshot(id, 'post_migration')

  // `confirmed`: the call as a person's approval runs it.
  const res = await executeAction({ action: 'BLOCK_USER', params: { email: 'blocked@example.test', confirmed: true } } as any, id, undefined, 0, undefined, false)

  expect(res).toMatchObject({ success: true })
  expect(await changeTitles(id)).toContain('Add is_blocked to users')
  expect(await usersDrift(id)).toEqual([])
}, 120_000)

it('a users table that needs nothing opens no change', async () => {
  const { id } = await project(COMPLETE)
  // The first sign-up gives the table its row-level security: one change.
  expect((await call(signup, id, 'signup', { email: 'one@example.test', password: PASSWORD })).status).toBe(201)
  const after = (await changeTitles(id)).length

  expect((await call(signup, id, 'signup', { email: 'two@example.test', password: PASSWORD })).status).toBe(201)

  expect(await changeTitles(id)).toHaveLength(after)
}, 120_000)
