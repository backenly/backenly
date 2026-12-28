/**
 * Regression suite for issue #1128:
 * Deleting a file (via bulk delete with duplicate IDs, repeated single-file delete,
 * concurrent v1 DELETE requests, or local bucket deletion containing soft-deleted rows)
 * must decrement Project.storageUsed at most once per stored file.
 */
import '@/tests/helpers/real-web-standard'

import crypto from 'crypto'
import { NextRequest } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { createSession } from '@/lib/auth/session'
import { hashApiKey } from '@/server/lib/end-user-identity'
import { LocalStorageService } from '@/lib/services/storage'
import { S3StorageService } from '@/lib/services/s3Storage'

let ownerId: string
let ownerToken: string
let projectId: string
let serviceKey: string
let bucketId: string
const savedEnv = { ...process.env }

beforeAll(async () => {
  process.env.BACKENLY_EDITION = 'cloud'
  const email = `delete-quota-${crypto.randomBytes(6).toString('hex')}@example.test`
  const user = await prisma.user.create({
    data: { email, password: 'not-a-real-hash', name: 'owner' },
    select: { id: true },
  })
  ownerId = user.id
  const session = await createSession(ownerId, email, 'user')
  ownerToken = session.token

  projectId = (
    await prisma.project.create({
      data: { name: 'delete-quota', userId: ownerId },
      select: { id: true },
    })
  ).id

  bucketId = (
    await prisma.storageBucket.create({
      data: { name: 'files', projectId },
      select: { id: true },
    })
  ).id

  const raw = 'svc_' + 'live_' + crypto.randomBytes(24).toString('hex')
  await prisma.apiKey.create({
    data: {
      name: 'delete-quota-svc',
      keyPrefix: raw.slice(0, 16),
      permissions: ['read', 'write', 'admin'],
      capabilities: [],
      userId: ownerId,
      projectId,
      keyType: 'public',
      serviceRole: true,
      keyHash: hashApiKey(raw),
    },
  })
  serviceKey = raw
}, 120_000)

afterEach(async () => {
  await prisma.storageFile.deleteMany({ where: { projectId } })
  await prisma.storageBucket.deleteMany({ where: { projectId, id: { not: bucketId } } })
  await prisma.project.update({ where: { id: projectId }, data: { storageUsed: BigInt(0) } })
})

afterAll(async () => {
  process.env = savedEnv
  await prisma.storageFile.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.storageBucket.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.apiKey.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.session.deleteMany({ where: { userId: ownerId } }).catch(() => {})
  await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
}, 60_000)

async function seedStoredFiles(sizes: number[], targetBucketId = bucketId) {
  const rows = await Promise.all(
    sizes.map((size, i) =>
      prisma.storageFile.create({
        data: {
          bucketId: targetBucketId,
          projectId,
          name: `file-${i}-${crypto.randomUUID().slice(0, 8)}.png`,
          path: `projects/${projectId}/buckets/${targetBucketId}/${crypto.randomUUID()}.png`,
          size: BigInt(size),
          mimeType: 'image/png',
          metadata: { status: 'complete' },
        },
        select: { id: true, size: true },
      }),
    ),
  )
  const totalAdded = sizes.reduce((acc, s) => acc + BigInt(s), BigInt(0))
  await prisma.project.update({
    where: { id: projectId },
    data: { storageUsed: { increment: totalAdded } },
  })
  return rows
}

async function storageUsedOf(): Promise<bigint> {
  const p = await prisma.project.findUniqueOrThrow({
    where: { id: projectId },
    select: { storageUsed: true },
  })
  return p.storageUsed
}

describe('storage deletion quota accounting (#1128)', () => {
  it('decrements storageUsed only once when DELETE /api/storage/files/bulk receives duplicate fileIds', async () => {
    const [fileA, fileB] = await seedStoredFiles([1000, 500])
    expect(await storageUsedOf()).toBe(BigInt(1500))

    const { DELETE } = await import('@/app/api/storage/files/bulk/route')
    const res = await DELETE(
      new NextRequest('http://test.local/api/storage/files/bulk', {
        method: 'DELETE',
        headers: {
          authorization: `Bearer ${ownerToken}`,
          'x-project-id': projectId,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ fileIds: [fileA.id, fileA.id, fileA.id] }),
      }),
    )

    expect(res.status).toBe(200)
    expect(await storageUsedOf()).toBe(fileB.size)

    const rowA = await prisma.storageFile.findUniqueOrThrow({
      where: { id: fileA.id },
      select: { deletedAt: true },
    })
    expect(rowA.deletedAt).not.toBeNull()
  }, 60_000)

  it('decrements storageUsed only once when DELETE /api/storage/files/{fileId} is called repeatedly and never goes negative', async () => {
    const [fileA] = await seedStoredFiles([750])
    expect(await storageUsedOf()).toBe(BigInt(750))

    const { DELETE } = await import('@/app/api/storage/files/[fileId]/route')
    const callDelete = () =>
      DELETE(
        new NextRequest(`http://test.local/api/storage/files/${fileA.id}`, {
          method: 'DELETE',
          headers: {
            authorization: `Bearer ${ownerToken}`,
            'x-project-id': projectId,
          },
        }),
        { params: Promise.resolve({ fileId: fileA.id }) },
      )

    expect((await callDelete()).status).toBe(200)
    expect(await storageUsedOf()).toBe(BigInt(0))

    expect((await callDelete()).status).toBe(200)
    expect(await storageUsedOf()).toBe(BigInt(0))
  }, 60_000)

  it('decrements storageUsed only once under concurrent DELETE /api/v1/{projectId}/storage/files/{fileId} calls', async () => {
    const [fileA, fileB] = await seedStoredFiles([1200, 400])
    expect(await storageUsedOf()).toBe(BigInt(1600))

    const { DELETE } = await import('@/app/api/v1/[projectId]/storage/files/[fileId]/route')
    const callV1Delete = () =>
      DELETE(
        new NextRequest(`http://test.local/api/v1/${projectId}/storage/files/${fileA.id}`, {
          method: 'DELETE',
          headers: { 'x-api-key': serviceKey },
        }),
        { params: Promise.resolve({ projectId, fileId: fileA.id }) },
      )

    const [res1, res2] = await Promise.all([callV1Delete(), callV1Delete()])
    // The one that looks the file up after the other has deleted it is told there is none.
    const statuses = [res1.status, res2.status].sort()
    expect(statuses[0]).toBe(200)
    expect([200, 404]).toContain(statuses[1])
    expect(await storageUsedOf()).toBe(fileB.size)
  }, 60_000)

  it('gives back the stored size of an upload confirmed while its delete was starting', async () => {
    const [upload, other] = await seedStoredFiles([1000, 400])
    await prisma.storageFile.update({ where: { id: upload.id }, data: { size: BigInt(10), metadata: { status: 'pending' } } })

    // The delete looks the row up while it is pending; it is confirmed before the delete claims it.
    const look = prisma.storageFile.findUnique.bind(prisma.storageFile)
    const spy = jest.spyOn(prisma.storageFile, 'findUnique').mockImplementationOnce((async (args: any) => {
      const row = await look(args)
      await prisma.storageFile.update({ where: { id: upload.id }, data: { size: BigInt(1000), metadata: { status: 'complete' } } })
      return row
    }) as any)
    try {
      await new LocalStorageService().deleteFile(upload.id, projectId)
      expect(spy).toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
    expect(await storageUsedOf()).toBe(other.size)
  }, 60_000)

  it('does not re-decrement storageUsed for already soft-deleted files when deleting a local bucket', async () => {
    const extraBucket = await prisma.storageBucket.create({
      data: { name: `bucket-${crypto.randomUUID().slice(0, 8)}`, projectId },
      select: { id: true },
    })

    const [alreadyDeleted, activeInBucket] = await seedStoredFiles([900, 300], extraBucket.id)
    const [otherBucketFile] = await seedStoredFiles([500])

    const localStorage = new LocalStorageService()

    await localStorage.deleteFile(alreadyDeleted.id, projectId)
    expect(await storageUsedOf()).toBe(activeInBucket.size + otherBucketFile.size)

    await localStorage.deleteBucket(extraBucket.id, projectId)
    expect(await storageUsedOf()).toBe(otherBucketFile.size)
  }, 60_000)

  it('decrements storageUsed only once when S3StorageService.deleteFiles receives duplicate or already-deleted IDs', async () => {
    Object.assign(process.env, {
      STORAGE_S3_BUCKET: 'delete-quota-test',
      STORAGE_S3_REGION: 'ap-south-1',
      STORAGE_S3_ACCESS_KEY: 'delete-quota-not-a-real-key',
      STORAGE_S3_SECRET_KEY: 'delete-quota-not-a-real-secret',
    })
    delete process.env.STORAGE_S3_ENDPOINT

    const [fileA, fileB] = await seedStoredFiles([800, 250])
    const s3 = new S3StorageService()

    await s3.deleteFiles([fileA.id, fileA.id], projectId)
    expect(await storageUsedOf()).toBe(fileB.size)

    await s3.deleteFile(fileA.id, projectId)
    expect(await storageUsedOf()).toBe(fileB.size)
  }, 60_000)
})
