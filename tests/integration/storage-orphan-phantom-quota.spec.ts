/**
 * Orphan/phantom StorageFile cleanup quota accounting (#1135):
 *
 * When detectAndCleanOrphans soft-deletes live phantom StorageFile rows whose
 * S3 objects are missing, active stored files must decrement Project.storageUsed
 * (via softDeleteStorageFile), while unconfirmed pending uploads leave storageUsed untouched.
 */

import { randomUUID } from 'crypto'
import type { S3Client } from '@aws-sdk/client-s3'
import { prisma } from '@/lib/db/prisma'
import { detectAndCleanOrphans } from '@/lib/storage/storage-lifecycle'
import { serviceRegion } from '@/lib/data-plane/serving'

let userId = ''
let projectId = ''
let bucketId = ''

beforeAll(async () => {
  const user = await prisma.user.create({
    data: {
      email: `phantom-quota-${randomUUID().slice(0, 8)}@backenly.test`,
      name: 'Phantom Quota Test',
      password: 'not-a-real-hash',
    },
  })
  userId = user.id

  const project = await prisma.project.create({
    data: {
      name: `phantom-quota-${randomUUID().slice(0, 6)}`,
      userId,
      storageUsed: BigInt(5000),
    },
  })
  projectId = project.id

  const bucket = await prisma.storageBucket.create({
    data: {
      projectId,
      name: 'uploads',
      isPublic: false,
    },
  })
  bucketId = bucket.id
}, 60_000)

afterAll(async () => {
  if (projectId) {
    await prisma.storageFile.deleteMany({ where: { projectId } }).catch(() => {})
    await prisma.storageBucket.deleteMany({ where: { projectId } }).catch(() => {})
    await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  }
  if (userId) {
    await prisma.user.deleteMany({ where: { id: userId } }).catch(() => {})
  }
}, 60_000)

describe('detectAndCleanOrphans phantom soft-delete quota accounting', () => {
  it('decrements Project.storageUsed for stored phantom files and skips pending uploads', async () => {
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000)

    const storedPhantom = await prisma.storageFile.create({
      data: {
        projectId,
        bucketId,
        name: 'missing-stored.bin',
        path: `${projectId}/${bucketId}/missing-stored.bin`,
        size: BigInt(4096),
        mimeType: 'application/octet-stream',
        metadata: { status: 'complete' },
        createdAt: twoHoursAgo,
      },
    })

    const pendingPhantom = await prisma.storageFile.create({
      data: {
        projectId,
        bucketId,
        name: 'abandoned-pending.bin',
        path: `${projectId}/${bucketId}/abandoned-pending.bin`,
        size: BigInt(904),
        mimeType: 'application/octet-stream',
        metadata: { status: 'pending' },
        createdAt: twoHoursAgo,
      },
    })

    const emptyS3 = {
      send: async () => ({ Contents: [], NextContinuationToken: undefined }),
    } as unknown as S3Client

    const res = await detectAndCleanOrphans(emptyS3, 'test-bucket', false, serviceRegion())
    expect(res.errors).toEqual([])

    const [storedAfter, pendingAfter, projectAfter] = await Promise.all([
      prisma.storageFile.findUniqueOrThrow({ where: { id: storedPhantom.id }, select: { deletedAt: true } }),
      prisma.storageFile.findUniqueOrThrow({ where: { id: pendingPhantom.id }, select: { deletedAt: true } }),
      prisma.project.findUniqueOrThrow({ where: { id: projectId }, select: { storageUsed: true } }),
    ])

    expect(storedAfter.deletedAt).not.toBeNull()
    expect(pendingAfter.deletedAt).not.toBeNull()
    // 5000 - 4096 = 904 (pendingPhantom's 904 bytes were never added to storageUsed, so not subtracted)
    expect(projectAfter.storageUsed).toBe(BigInt(904))
  }, 30_000)
})
