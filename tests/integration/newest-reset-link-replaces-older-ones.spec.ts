/**
 * A NEW PASSWORD RESET LINK REPLACES THE OLDER ONES, EVEN WHEN ASKED FOR TWICE AT ONCE
 * ===================================================================================
 *
 * Production audit, 2026-12-05 (A7): two forgot-password requests in a row
 * sent two working reset links. Each request answers first and does its work
 * after (so the answer's timing says nothing about whether the account
 * exists), so two requests a moment apart overlap; deleting the unused links
 * and storing the new one were two statements, and both requests deleted
 * before either stored. Now the two are one transaction holding a lock on the
 * address, so at most one link works at a time, the newest.
 *
 * Real database.
 */

import crypto from 'crypto'
import { prisma } from '@/lib/db/prisma'
import { issueEndUserPasswordReset } from '@/lib/services/end-user-auth-flows'

let ownerId: string
let projectId: string
let schema: string

const liveLinks = async (email: string) =>
  (await prisma.$queryRawUnsafe<Array<{ n: number }>>(
    `SELECT count(*)::int AS n FROM "${schema}"."_password_resets" WHERE email = $1 AND used_at IS NULL`,
    email,
  ))[0].n

beforeAll(async () => {
  ownerId = (await prisma.user.create({
    data: { email: `reset-race-${crypto.randomBytes(6).toString('hex')}@example.test`, password: 'x', name: 'Reset Race Suite' },
    select: { id: true },
  })).id
  projectId = (await prisma.project.create({
    data: { name: 'reset-race', userId: ownerId, jwtSecret: crypto.randomBytes(32).toString('hex') },
    select: { id: true },
  })).id
  schema = `workspace_${projectId}`
  await prisma.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`)
  await prisma.$executeRawUnsafe(`CREATE TABLE "${schema}".users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text UNIQUE NOT NULL, password text)`)
  await prisma.$executeRawUnsafe(`INSERT INTO "${schema}".users (email, password) VALUES ('ana@example.test', 'x')`)
}, 60_000)

afterAll(async () => {
  await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  await prisma.project.deleteMany({ where: { userId: ownerId } }).catch(() => {})
  await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
}, 60_000)

it('one after the other, the second link replaces the first', async () => {
  await issueEndUserPasswordReset(projectId, 'ana@example.test')
  await issueEndUserPasswordReset(projectId, 'ana@example.test')

  expect(await liveLinks('ana@example.test')).toBe(1)
}, 60_000)

it('asked for at the same moment, still only one link works', async () => {
  let most = 0
  for (let i = 0; i < 10; i++) {
    await Promise.all([
      issueEndUserPasswordReset(projectId, 'ana@example.test'),
      issueEndUserPasswordReset(projectId, 'ana@example.test'),
      issueEndUserPasswordReset(projectId, 'ana@example.test'),
    ])
    most = Math.max(most, await liveLinks('ana@example.test'))
  }

  expect(most).toBe(1)
}, 120_000)
