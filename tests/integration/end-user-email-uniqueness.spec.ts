/**
 * Users tables made before addresses were stored lowercased: the report says
 * which can hold each address once and lists accounts that differ only in
 * capitals; adding the index happens only where none do, and the script's
 * default run changes nothing.
 *
 * Production audit, 2026-12-05 (A1). Real database.
 */

import { execFileSync } from 'child_process'
import path from 'path'
import crypto from 'crypto'
import { prisma } from '@/lib/db/prisma'
import { addEmailUniqueness, emailUniquenessReport } from '@/lib/services/end-user-email-uniqueness'

let ownerId: string
const projects: string[] = []

async function project(emails: string[] | null): Promise<{ id: string; schema: string }> {
  const row = await prisma.project.create({
    data: { name: 'email-uniqueness', userId: ownerId, jwtSecret: crypto.randomBytes(32).toString('hex') },
    select: { id: true },
  })
  projects.push(row.id)
  const schema = `workspace_${row.id}`
  await prisma.$executeRawUnsafe(`CREATE SCHEMA IF NOT EXISTS "${schema}"`)
  if (emails) {
    await prisma.$executeRawUnsafe(`CREATE TABLE "${schema}"."users" (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text UNIQUE NOT NULL)`)
    for (const email of emails) await prisma.$executeRawUnsafe(`INSERT INTO "${schema}"."users" (email) VALUES ($1)`, email)
  }
  return { id: row.id, schema }
}

async function hasIndex(schema: string): Promise<boolean> {
  const rows = await prisma.$queryRawUnsafe<unknown[]>(
    `SELECT 1 FROM pg_indexes WHERE schemaname = $1 AND tablename = 'users' AND indexname = 'users_email_lower_unique'`,
    schema,
  )
  return rows.length > 0
}

beforeAll(async () => {
  ownerId = (await prisma.user.create({
    data: { email: `email-unique-${crypto.randomBytes(6).toString('hex')}@example.test`, password: 'x', name: 'Email Uniqueness Suite' },
    select: { id: true },
  })).id
}, 60_000)

afterAll(async () => {
  for (const id of projects) {
    await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "workspace_${id}" CASCADE`).catch(() => {})
  }
  await prisma.project.deleteMany({ where: { userId: ownerId } }).catch(() => {})
  await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
}, 60_000)

it('adds the index where no two addresses differ only in capitals, and then holds each address once', async () => {
  const { id, schema } = await project(['ana@example.test', 'Bea@example.test'])
  expect(await emailUniquenessReport(id)).toEqual({ projectId: id, state: 'can_add', duplicates: [] })

  const result = await addEmailUniqueness(id)

  expect(result).toEqual({ projectId: id, state: 'unique', duplicates: [], added: true })
  expect(await hasIndex(schema)).toBe(true)
  await expect(prisma.$executeRawUnsafe(`INSERT INTO "${schema}"."users" (email) VALUES ('BEA@example.test')`)).rejects.toThrow()
}, 60_000)

it('lists accounts that differ only in capitals, and changes nothing there', async () => {
  const { id, schema } = await project(['Dana@example.test', 'dana@example.test', 'eve@example.test'])

  const result = await addEmailUniqueness(id)

  expect(result.added).toBe(false)
  expect(result.state).toBe('duplicates')
  expect(result.duplicates).toEqual([
    { address: 'dana@example.test', accounts: [expect.objectContaining({ email: 'Dana@example.test' }), expect.objectContaining({ email: 'dana@example.test' })] },
  ])
  expect(await hasIndex(schema)).toBe(false)
  const rows = await prisma.$queryRawUnsafe<unknown[]>(`SELECT 1 FROM "${schema}"."users"`)
  expect(rows).toHaveLength(3)
}, 60_000)

it('says when a project has no users table', async () => {
  const { id } = await project(null)
  expect(await emailUniquenessReport(id)).toEqual({ projectId: id, state: 'no_users_table', duplicates: [] })
}, 60_000)

it('the script changes nothing unless told to apply', async () => {
  const { id, schema } = await project(['fay@example.test'])
  const tsx = path.join(process.cwd(), 'node_modules', '.bin', 'tsx')

  const out = execFileSync(tsx, ['--tsconfig', 'tsconfig.json', 'scripts/end-user-email-uniqueness.ts', '--project', id], {
    cwd: process.cwd(),
    env: process.env,
    encoding: 'utf8',
  })

  expect(out).toContain('Dry run: nothing is changed.')
  expect(out).toContain(`${id}  can hold each address once`)
  expect(await hasIndex(schema)).toBe(false)
}, 120_000)
