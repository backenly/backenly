/**
 * A deleted project stops counting toward its account's quotas the moment it is
 * deleted: its users, its database and its files. It is kept seven days so it
 * can be restored (lib/projects/deletion.ts), and counts again if it is.
 *
 * Production audit 2026-12-05, item J6: deleting a large project to get under a
 * limit freed nothing for a week, because every quota reading summed the
 * account's projects, deleted ones included, and a usage read measured the
 * deleted project's database again.
 *
 * Real database. Stubbed: the plan (OSS has no quotas, so nothing would be
 * enforced at all) and the overage policy (commercial).
 */
jest.mock('@/lib/entitlements', () => {
  const actual = jest.requireActual('@/lib/entitlements')
  const plan = {
    planName: 'SANDBOX',
    maxMonthlyActiveUsers: 2,
    maxPostgresStorageMb: 512,
    maxFileStorageMb: 1024,
    maxAiFunctionInvocationsPerMonth: 10_000,
    includedEgressMb: 5 * 1024,
  }
  return { ...actual, getAccountEntitlements: jest.fn(async () => plan), getOveragePolicy: jest.fn(async () => null) }
})

import crypto from 'crypto'

import { prisma } from '@/lib/db/prisma'
import { accountUsage } from '@/lib/usage/pool'
import { accountDbStorage, canAcceptNewEndUser } from '@/lib/quota/kernel'
import { getProjectQuota } from '@/lib/services/storageQuota'
import { measureAccountDbStorage } from '@/lib/usage/storage-on-read'

const MB = 1024 * 1024
const month = new Date().toISOString().slice(0, 7)
let ownerId: string
let liveId: string
let deletedId: string

async function project(name: string, usedMb: number, fileMb: number, users: number, deleted: boolean): Promise<string> {
  const { id } = await prisma.project.create({
    data: { name, userId: ownerId, storageUsed: BigInt(fileMb * MB), ...(deleted ? { deletedAt: new Date() } : {}) },
    select: { id: true },
  })
  await prisma.projectUsage.create({ data: { projectId: id, month, dbStorageUsedMb: usedMb } })
  for (let i = 0; i < users; i++) {
    await prisma.projectActiveUser.create({ data: { projectId: id, endUserId: `user-${i}`, month } })
  }
  return id
}

beforeAll(async () => {
  ownerId = (
    await prisma.user.create({
      data: { email: `deleted-usage-${crypto.randomBytes(6).toString('hex')}@example.test`, password: 'not-a-real-hash', name: 'Usage' },
      select: { id: true },
    })
  ).id
  liveId = await project('still-here', 10, 1, 1, false)
  deletedId = await project('deleted-yesterday', 500, 300, 2, true)
}, 60_000)

afterAll(async () => {
  await prisma.project.deleteMany({ where: { userId: ownerId } }).catch(() => {})
  await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
}, 60_000)

it("leaves a deleted project's users, database and files out of the account's pooled usage", async () => {
  const usage = await accountUsage(ownerId)

  expect(usage.mau).toBe(1)
  expect(usage.dbBytes).toBe(BigInt(10 * MB))
  expect(usage.fileBytes).toBe(BigInt(1 * MB))
})

it("lets the account's apps sign up a new user once the deleted project's users no longer count", async () => {
  // One user in the live project against a cap of two; the deleted project's two used to fill it.
  expect((await canAcceptNewEndUser(liveId)).allowed).toBe(true)
})

it("leaves a deleted project out of the database and file storage the quotas check", async () => {
  expect((await accountDbStorage(liveId))?.usedBytes).toBe(10 * MB)
  expect((await getProjectQuota(liveId)).used).toBe(BigInt(1 * MB))
})

it("does not measure a deleted project's database when the account's usage is read", async () => {
  // Both readings are stale, so a read would measure every project it covers.
  await prisma.$executeRawUnsafe(
    `UPDATE "project_usage" SET "updatedAt" = (now() AT TIME ZONE 'UTC') - interval '30 minutes' WHERE "projectId" = ANY($1::text[])`,
    [liveId, deletedId],
  )

  await measureAccountDbStorage(ownerId)

  const deleted = await prisma.projectUsage.findUnique({ where: { projectId_month: { projectId: deletedId, month } } })
  expect(deleted?.dbStorageUsedMb).toBe(500)
  expect(Date.now() - deleted!.updatedAt.getTime()).toBeGreaterThan(20 * 60_000)
})

it('counts a restored project again', async () => {
  await prisma.project.update({ where: { id: deletedId }, data: { deletedAt: null } })

  const usage = await accountUsage(ownerId)

  expect(usage.mau).toBe(3)
  expect(usage.fileBytes).toBe(BigInt(301 * MB))
})
