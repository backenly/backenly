/**
 * Regression suite for issue #1126:
 * POST /api/v1/{projectId}/storage/confirm-upload must re-check account quota,
 * bucket file size limit, and bucket file-type/extension rules against the real
 * S3 object metadata, and must delete the S3 object and retire the pending row
 * when confirmation is refused.
 */
import '@/tests/helpers/real-web-standard'

import crypto from 'crypto'
import { NextRequest } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { hashApiKey } from '@/server/lib/end-user-identity'
import { getFileStorageLimitBytes } from '@/lib/quota/kernel'

jest.mock('@/lib/quota/kernel', () => {
  const real = jest.requireActual('@/lib/quota/kernel')
  return {
    ...real,
    getFileStorageLimitBytes: jest.fn(real.getFileStorageLimitBytes),
  }
})

const mockedLimit = getFileStorageLimitBytes as jest.MockedFunction<typeof getFileStorageLimitBytes>

let ownerId: string
let projectId: string
let serviceKey: string
const savedEnv = { ...process.env }

beforeAll(async () => {
  Object.assign(process.env, {
    STORAGE_DRIVER: 's3',
    STORAGE_S3_BUCKET: 'confirm-checks',
    STORAGE_S3_REGION: 'ap-south-1',
    STORAGE_S3_ACCESS_KEY: 'confirm-checks-not-a-real-key',
    STORAGE_S3_SECRET_KEY: 'confirm-checks-not-a-real-secret',
  })
  delete process.env.STORAGE_S3_ENDPOINT

  ownerId = (
    await prisma.user.create({
      data: {
        email: `confirm-checks-${crypto.randomBytes(6).toString('hex')}@example.test`,
        password: 'not-a-real-hash',
        name: 'owner',
      },
    })
  ).id

  projectId = (
    await prisma.project.create({
      data: { name: 'confirm-checks', userId: ownerId },
    })
  ).id

  const raw = 'svc_' + 'live_' + crypto.randomBytes(24).toString('hex')
  await prisma.apiKey.create({
    data: {
      name: 'confirm-checks-svc',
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
  mockedLimit.mockReset()
  const real = jest.requireActual('@/lib/quota/kernel')
  mockedLimit.mockImplementation(real.getFileStorageLimitBytes)
  await prisma.storageFile.deleteMany({ where: { projectId } })
  await prisma.storageBucket.deleteMany({ where: { projectId } })
  await prisma.project.update({ where: { id: projectId }, data: { storageUsed: BigInt(0) } })
})

afterAll(async () => {
  process.env = savedEnv
  await prisma.storageFile.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.storageBucket.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.apiKey.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
}, 60_000)

async function callSignedUpload(body: Record<string, unknown>) {
  const { POST } = await import('@/app/api/v1/[projectId]/storage/signed-upload/route')
  const res = await POST(
    new NextRequest(`http://test.local/api/v1/${projectId}/storage/signed-upload`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': serviceKey },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ projectId }) },
  )
  return { status: res.status, body: await res.json() }
}

async function callConfirmUpload(fileId: string) {
  const { POST } = await import('@/app/api/v1/[projectId]/storage/confirm-upload/route')
  const res = await POST(
    new NextRequest(`http://test.local/api/v1/${projectId}/storage/confirm-upload`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': serviceKey },
      body: JSON.stringify({ fileId }),
    }),
    { params: Promise.resolve({ projectId }) },
  )
  return { status: res.status, body: await res.json() }
}

async function withS3Head<T>(
  headHandler: (input: any) => Record<string, unknown> | Promise<Record<string, unknown>>,
  fn: () => Promise<T>,
) {
  const { S3Client } = await import('@aws-sdk/client-s3')
  const deletedKeys: string[] = []
  const sent: Array<{ name: string; input: any }> = []
  const send = jest.spyOn(S3Client.prototype, 'send').mockImplementation(async (cmd: any) => {
    const name = cmd?.constructor?.name
    sent.push({ name, input: cmd.input })
    if (name === 'HeadObjectCommand') return headHandler(cmd.input)
    if (name === 'DeleteObjectCommand') {
      deletedKeys.push(cmd.input.Key)
      return {}
    }
    return {}
  })
  try {
    return { result: await fn(), deletedKeys, sent }
  } finally {
    send.mockRestore()
  }
}

describe('POST /storage/confirm-upload quota and bucket-rule enforcement (#1126)', () => {
  it('blocks multiple signed uploads that exceed account storage quota at confirm-upload and deletes the S3 object', async () => {
    await prisma.storageBucket.create({
      data: { projectId, name: 'docs', maxFileSizeBytes: BigInt(10 * 1024 * 1024) },
    })
    mockedLimit.mockResolvedValue(BigInt(1000))

    // Both signed-upload requests see storageUsed=0 and individually fit under 1000 bytes.
    const first = await callSignedUpload({
      bucket: 'docs',
      filename: 'first.png',
      contentType: 'image/png',
      contentLength: 600,
    })
    const second = await callSignedUpload({
      bucket: 'docs',
      filename: 'second.png',
      contentType: 'image/png',
      contentLength: 600,
    })
    expect(first.status).toBe(200)
    expect(second.status).toBe(200)

    const { result, deletedKeys } = await withS3Head(
      () => ({ ContentLength: 600, ContentType: 'image/png', ETag: '"e1"' }),
      async () => {
        const res1 = await callConfirmUpload(first.body.data.fileId)
        const res2 = await callConfirmUpload(second.body.data.fileId)
        return { res1, res2 }
      },
    )

    expect(result.res1.status).toBe(200)
    expect(result.res2.status).toBe(413)
    expect(result.res2.body.error.code).toBe('PLAN_LIMIT_EXCEEDED')

    const secondRow = await prisma.storageFile.findUniqueOrThrow({
      where: { id: second.body.data.fileId },
      select: { path: true, deletedAt: true, metadata: true },
    })
    expect(deletedKeys).toEqual([secondRow.path])
    expect(secondRow.deletedAt).not.toBeNull()
    expect((secondRow.metadata as any)?.status).toBe('failed')

    const project = await prisma.project.findUniqueOrThrow({
      where: { id: projectId },
      select: { storageUsed: true },
    })
    expect(project.storageUsed).toBe(BigInt(600))
  }, 60_000)

  it('rejects confirm-upload when S3 object size exceeds bucket.maxFileSizeBytes and deletes the S3 object', async () => {
    await prisma.storageBucket.create({
      data: { projectId, name: 'small', maxFileSizeBytes: BigInt(1024) },
    })

    const signed = await callSignedUpload({
      bucket: 'small',
      filename: 'note.png',
      contentType: 'image/png',
      contentLength: 100,
    })
    expect(signed.status).toBe(200)

    const { result, deletedKeys } = await withS3Head(
      () => ({ ContentLength: 2048, ContentType: 'image/png', ETag: '"big"' }),
      () => callConfirmUpload(signed.body.data.fileId),
    )

    expect(result.status).toBe(413)
    expect(result.body.error.code).toBe('FILE_TOO_LARGE')

    const row = await prisma.storageFile.findUniqueOrThrow({
      where: { id: signed.body.data.fileId },
      select: { path: true, deletedAt: true, metadata: true },
    })
    expect(deletedKeys).toEqual([row.path])
    expect(row.deletedAt).not.toBeNull()
    expect((row.metadata as any)?.status).toBe('failed')

    const project = await prisma.project.findUniqueOrThrow({
      where: { id: projectId },
      select: { storageUsed: true },
    })
    expect(project.storageUsed).toBe(BigInt(0))
  }, 60_000)

  it('rejects confirm-upload when S3 Content-Type violates bucket rules or mismatches extension and deletes the S3 object', async () => {
    await prisma.storageBucket.create({
      data: {
        projectId,
        name: 'images',
        allowedMimeTypes: ['image/png'],
        allowedExtensions: ['.png'],
        maxFileSizeBytes: BigInt(1024 * 1024),
      },
    })

    const signed = await callSignedUpload({
      bucket: 'images',
      filename: 'avatar.png',
      contentType: 'image/png',
      contentLength: 256,
    })
    expect(signed.status).toBe(200)

    const { result, deletedKeys } = await withS3Head(
      () => ({ ContentLength: 256, ContentType: 'text/html', ETag: '"xss"' }),
      () => callConfirmUpload(signed.body.data.fileId),
    )

    expect(result.status).toBe(400)

    const row = await prisma.storageFile.findUniqueOrThrow({
      where: { id: signed.body.data.fileId },
      select: { path: true, deletedAt: true, metadata: true },
    })
    expect(deletedKeys).toEqual([row.path])
    expect(row.deletedAt).not.toBeNull()
    expect((row.metadata as any)?.status).toBe('failed')
  }, 60_000)

  it('re-checks updated bucket rules before confirming a previously signed upload', async () => {
    const bucket = await prisma.storageBucket.create({
      data: {
        projectId,
        name: 'strict-later',
        allowedMimeTypes: ['image/png', 'application/pdf'],
        allowedExtensions: ['.png', '.pdf'],
        maxFileSizeBytes: BigInt(1024 * 1024),
      },
    })

    const signed = await callSignedUpload({
      bucket: 'strict-later',
      filename: 'doc.pdf',
      contentType: 'application/octet-stream',
      contentLength: 300,
    })
    expect(signed.status).toBe(200)

    // Narrow bucket rules while the upload is pending.
    await prisma.storageBucket.update({
      where: { id: bucket.id },
      data: { allowedMimeTypes: ['image/png'], allowedExtensions: ['.png'] },
    })

    const { result, deletedKeys } = await withS3Head(
      () => ({ ContentLength: 300, ContentType: 'application/octet-stream', ETag: '"pdf"' }),
      () => callConfirmUpload(signed.body.data.fileId),
    )

    expect(result.status).toBe(400)

    const row = await prisma.storageFile.findUniqueOrThrow({
      where: { id: signed.body.data.fileId },
      select: { path: true, deletedAt: true, metadata: true },
    })
    expect(deletedKeys).toEqual([row.path])
    expect(row.deletedAt).not.toBeNull()
    expect((row.metadata as any)?.status).toBe('failed')
  }, 60_000)

  // The second confirm read the upload as pending, and the first finishes
  // while it is asking S3: the order that used to delete the stored file.
  it.each([
    { exact: false, limit: 1000, why: 'its own bytes would no longer fit' },
    { exact: false, limit: 5000, why: 'there is room for it' },
    { exact: true, limit: 5000, why: 'it claimed its name' },
  ])('stores and counts an upload confirmed twice at once a single time when $why', async ({ exact, limit }) => {
    await prisma.storageBucket.create({
      data: { projectId, name: 'twice', maxFileSizeBytes: BigInt(1024 * 1024) },
    })
    mockedLimit.mockResolvedValue(BigInt(limit))
    const signed = await callSignedUpload({
      bucket: 'twice',
      filename: 'once.png',
      contentType: 'image/png',
      contentLength: 600,
      ...(exact ? { exact: true } : {}),
    })
    expect(signed.status).toBe(200)
    const { fileId } = signed.body.data

    let first: Awaited<ReturnType<typeof callConfirmUpload>> | undefined
    let asked = 0
    const { result: second, deletedKeys } = await withS3Head(
      async () => {
        if (asked++ === 0) first = await callConfirmUpload(fileId)
        return { ContentLength: 600, ContentType: 'image/png', ETag: '"e"' }
      },
      () => callConfirmUpload(fileId),
    )

    expect(asked).toBe(2)
    expect(first?.status).toBe(200)
    expect(second.status).toBe(200)
    expect(second.body.data).toMatchObject({ id: fileId, size: 600, status: 'complete' })
    expect(deletedKeys).toEqual([])
    const row = await prisma.storageFile.findUniqueOrThrow({ where: { id: fileId }, select: { deletedAt: true, metadata: true } })
    expect(row.deletedAt).toBeNull()
    expect((row.metadata as any)?.status).toBe('complete')
    const project = await prisma.project.findUniqueOrThrow({ where: { id: projectId }, select: { storageUsed: true } })
    expect(project.storageUsed).toBe(BigInt(600))
  }, 60_000)

  it('confirms valid signed upload within quota and bucket rules and updates storageUsed', async () => {
    await prisma.storageBucket.create({
      data: {
        projectId,
        name: 'valid-bucket',
        allowedMimeTypes: ['application/pdf'],
        allowedExtensions: ['.pdf'],
        maxFileSizeBytes: BigInt(1024 * 1024),
      },
    })
    mockedLimit.mockResolvedValue(BigInt(5000))

    const signed = await callSignedUpload({
      bucket: 'valid-bucket',
      filename: 'report.pdf',
      contentType: 'application/octet-stream',
      contentLength: 400,
    })
    expect(signed.status).toBe(200)

    const { result, deletedKeys } = await withS3Head(
      () => ({ ContentLength: 420, ContentType: 'application/pdf', ETag: '"ok"' }),
      () => callConfirmUpload(signed.body.data.fileId),
    )

    expect(result.status).toBe(200)
    expect(result.body.data).toMatchObject({
      id: signed.body.data.fileId,
      size: 420,
      status: 'complete',
    })
    expect(deletedKeys).toEqual([])

    const row = await prisma.storageFile.findUniqueOrThrow({
      where: { id: signed.body.data.fileId },
      select: { size: true, mimeType: true, deletedAt: true, metadata: true },
    })
    expect(row.size).toBe(BigInt(420))
    expect(row.mimeType).toBe('application/pdf')
    expect(row.deletedAt).toBeNull()
    expect((row.metadata as any)?.status).toBe('complete')

    const project = await prisma.project.findUniqueOrThrow({
      where: { id: projectId },
      select: { storageUsed: true },
    })
    expect(project.storageUsed).toBe(BigInt(420))
  }, 60_000)
})
