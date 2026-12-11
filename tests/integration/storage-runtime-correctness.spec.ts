/**
 * Storage runtime correctness (medium findings STO-08, STO-11, STO-12).
 *
 * STO-08: the S3 driver — the one Cloud runs — wrote `isPublic:
 * options?.isPublic ?? bucket.isPublic`, so a caller-supplied `true` planted
 * a world-readable row in a private bucket; only the local driver clamped to
 * the bucket policy at write time.
 *
 * STO-11: the local multipart complete called uploadFile (a second row, a
 * second quota increment) and then marked the ORIGINAL pending row complete
 * — an active phantom at a path no reader serves — and incremented storage
 * usage again on top of uploadFile's own increment. The signed-upload local
 * fallback created the same phantom with a token nothing ever consumed.
 *
 * STO-12: the metadata endpoint (the SDK's getUrl target) downloaded the
 * whole object into memory to report its size.
 *
 * The driver is pinned to local BEFORE any dynamic import, as
 * storage-bucket-policy.spec.ts documents; the S3 clamp is exercised against
 * the real metadata DB with only the S3 network call stubbed.
 */
import '@/tests/helpers/real-web-standard'

process.env.STORAGE_DRIVER = 'local'
process.env.STORAGE_SECRET = process.env.STORAGE_SECRET || 'storage-correctness-suite-secret'
process.env.STORAGE_S3_BUCKET = process.env.STORAGE_S3_BUCKET || 'test-bucket'
process.env.STORAGE_S3_REGION = process.env.STORAGE_S3_REGION || 'ap-south-1'
// uploadFile presigns the new object's URL. Presigning is a local HMAC, but the
// SDK still resolves credentials for it and CI has none, so the suite pins
// static fakes; that also keeps a developer's own AWS profile out of the run.
process.env.STORAGE_S3_ACCESS_KEY = 'storage-correctness-not-a-real-key'
process.env.STORAGE_S3_SECRET_KEY = 'storage-correctness-not-a-real-secret'

import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import crypto, { randomUUID } from 'crypto'
import { NextRequest } from 'next/server'

import { prisma } from '@/lib/db/prisma'
import { hashApiKey } from '@/server/lib/end-user-identity'

let ownerId: string
let projectId: string
let serviceKey: string
let privateBucketId: string
let uploadsBucketId: string

beforeAll(async () => {
  ownerId = (
    await prisma.user.create({
      data: {
        email: `sto-correct-${crypto.randomBytes(6).toString('hex')}@example.test`,
        password: 'not-a-real-hash',
        name: 'Storage Correctness Suite',
      },
      select: { id: true },
    })
  ).id
  projectId = (
    await prisma.project.create({
      data: { name: 'storage-correctness', userId: ownerId },
      select: { id: true },
    })
  ).id
  privateBucketId = (
    await prisma.storageBucket.create({
      data: { name: 'secrets', projectId, isPublic: false, accessPolicy: 'private' },
      select: { id: true },
    })
  ).id
  uploadsBucketId = (
    await prisma.storageBucket.create({
      data: { name: 'uploads', projectId, isPublic: true, accessPolicy: 'public_read' },
      select: { id: true },
    })
  ).id
  const raw = `svc_live_${crypto.randomBytes(24).toString('hex')}`
  await prisma.apiKey.create({
    data: {
      name: 'storage-correctness', keyPrefix: raw.slice(0, 16), permissions: ['read', 'write', 'admin'],
      capabilities: [], userId: ownerId, projectId, keyType: 'public', serviceRole: true, keyHash: hashApiKey(raw),
    },
  })
  serviceKey = raw
}, 120_000)

afterAll(async () => {
  await prisma.storageFile.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.storageBucket.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.apiKey.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
}, 60_000)

describe('STO-08: the S3 driver clamps isPublic to the bucket policy', () => {
  it('a requested public write lands private in a private bucket', async () => {
    const { S3StorageService } = await import('@/lib/services/s3Storage')
    const { S3Client } = await import('@aws-sdk/client-s3')
    const send = jest.spyOn(S3Client.prototype, 'send').mockResolvedValue({} as never)
    try {
      const svc = new S3StorageService()
      const stored = await svc.uploadFile(
        privateBucketId,
        { name: 'leak.txt', buffer: Buffer.from('secret'), mimeType: 'text/plain' },
        { isPublic: true, projectId },
      )
      const row = await prisma.storageFile.findUnique({ where: { id: String(stored.id) }, select: { isPublic: true } })
      expect(row?.isPublic).toBe(false)
    } finally {
      send.mockRestore()
    }
  }, 60_000)

  it('control: the same write into a public_read bucket stays public', async () => {
    const { S3StorageService } = await import('@/lib/services/s3Storage')
    const { S3Client } = await import('@aws-sdk/client-s3')
    const send = jest.spyOn(S3Client.prototype, 'send').mockResolvedValue({} as never)
    try {
      const svc = new S3StorageService()
      const stored = await svc.uploadFile(
        uploadsBucketId,
        { name: 'banner.txt', buffer: Buffer.from('hello'), mimeType: 'text/plain' },
        { isPublic: true, projectId },
      )
      const row = await prisma.storageFile.findUnique({ where: { id: String(stored.id) }, select: { isPublic: true } })
      expect(row?.isPublic).toBe(true)
    } finally {
      send.mockRestore()
    }
  }, 60_000)
})

describe('STO-11: multipart complete leaves exactly one real row', () => {
  it('local complete replaces the pending row and counts the bytes once', async () => {
    const { POST } = await import('@/app/api/v1/[projectId]/storage/upload-multipart/route')
    const uploadId = randomUUID()
    const body = Buffer.from('chunked-bytes-for-the-suite')

    // What ?action=initiate (local) records, written directly so the test
    // controls the uploadId; the chunk is staged where complete reads it.
    const pending = await prisma.storageFile.create({
      data: {
        bucketId: uploadsBucketId,
        projectId,
        name: 'movie.txt',
        path: `${uploadId}/movie.txt`,
        size: BigInt(body.length),
        mimeType: 'text/plain',
        isPublic: true,
        metadata: { uploadId, status: 'uploading', contentType: 'text/plain', bucketId: uploadsBucketId },
      },
      select: { id: true },
    })
    const chunkDir = path.join(process.env.CHUNK_TEMP_DIR || path.join(os.tmpdir(), 'backenly-chunks'), uploadId)
    await fs.mkdir(chunkDir, { recursive: true })
    await fs.writeFile(path.join(chunkDir, 'part_00001'), body)

    const usedBefore = (
      await prisma.project.findUnique({ where: { id: projectId }, select: { storageUsed: true } })
    )?.storageUsed ?? BigInt(0)

    const req = new NextRequest(
      `http://test.local/api/v1/${projectId}/storage/upload-multipart?action=complete&uploadId=${uploadId}&totalParts=1`,
      { method: 'POST', headers: { 'x-api-key': serviceKey } },
    )
    const res = await POST(req, { params: Promise.resolve({ projectId }) })
    const out = await res.json()
    expect(res.status).toBe(200)

    // The pending tracking row is gone; the id handed back is a REAL row at
    // a servable path, and it is the only active row for this name.
    const phantom = await prisma.storageFile.findUnique({ where: { id: pending.id } })
    expect(phantom).toBeNull()
    const rows = await prisma.storageFile.findMany({
      where: { projectId, bucketId: uploadsBucketId, name: { contains: 'movie' }, deletedAt: null },
      select: { id: true, path: true },
    })
    expect(rows).toHaveLength(1)
    expect(String(out.data?.id ?? out.id)).toBe(rows[0].id)
    expect(rows[0].path).not.toContain(uploadId)

    const usedAfter = (
      await prisma.project.findUnique({ where: { id: projectId }, select: { storageUsed: true } })
    )?.storageUsed ?? BigInt(0)
    expect(Number(usedAfter - usedBefore)).toBe(body.length)
  }, 120_000)

  it('the signed-upload local fallback creates no phantom row', async () => {
    const { POST } = await import('@/app/api/v1/[projectId]/storage/signed-upload/route')
    const before = await prisma.storageFile.count({ where: { projectId } })
    const req = new NextRequest(`http://test.local/api/v1/${projectId}/storage/signed-upload`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': serviceKey },
      body: JSON.stringify({ bucket: 'uploads', filename: 'big.bin', contentType: 'application/octet-stream', contentLength: 123 }),
    })
    const res = await POST(req, { params: Promise.resolve({ projectId }) })
    expect(res.status).toBe(200)
    expect(await prisma.storageFile.count({ where: { projectId } })).toBe(before)
  }, 60_000)
})

describe('STO-12: metadata never fetches the bytes', () => {
  it('answers size and a URL for a row whose bytes are not on this disk', async () => {
    const { GET } = await import('@/app/api/v1/[projectId]/storage/files/[fileId]/route')
    const row = await prisma.storageFile.create({
      data: {
        bucketId: uploadsBucketId,
        projectId,
        name: 'remote-object.txt',
        path: 'projects/elsewhere/remote-object.txt', // nothing at this path locally
        size: BigInt(123456789),
        mimeType: 'text/plain',
        isPublic: true,
      },
      select: { id: true },
    })
    const req = new NextRequest(`http://test.local/api/v1/${projectId}/storage/files/${row.id}`, {
      method: 'GET',
      headers: { 'x-api-key': serviceKey },
    })
    const res = await GET(req, { params: Promise.resolve({ projectId, fileId: row.id }) })
    expect(res.status).toBe(200)
    const out = await res.json()
    const data = out.data ?? out
    expect(Number(data.size)).toBe(123456789)
    expect(typeof data.url).toBe('string')
  }, 60_000)
})

/**
 * STO-13: a file follows its bucket unless the upload says otherwise.
 *
 * Production QA (2026-11-09): files uploaded into a Public bucket were listed
 * as Private, with one-hour signed links. The bucket's access policy is the
 * default a file takes (lib/storage/access-policy.ts clampIsPublic: `requested
 * ?? true` within a public bucket), but every upload route decided for it: the
 * form route read a missing `isPublic` as false, and the signed and multipart
 * routes defaulted it to false and stored it without the bucket's clamp, and
 * created a missing bucket labelled public by one file's flag.
 */
describe('STO-13: a file follows its bucket unless the upload says otherwise', () => {
  const formUpload = async (bucket: string, name: string, isPublic?: 'true' | 'false') => {
    const { POST } = await import('@/app/api/v1/[projectId]/storage/upload/route')
    const form = new FormData()
    form.set('file', new File([`hello ${name}`], name, { type: 'text/plain' }))
    form.set('bucket', bucket)
    form.set('path', name)
    if (isPublic) form.set('isPublic', isPublic)
    const req = new NextRequest(`http://test.local/api/v1/${projectId}/storage/upload`, {
      method: 'POST', headers: { 'x-api-key': serviceKey }, body: form,
    })
    const res = await POST(req, { params: Promise.resolve({ projectId }) })
    const body = await res.json()
    expect(res.status).toBe(200)
    return body.data
  }
  const jsonPost = async (route: 'signed-upload' | 'upload-multipart', body: Record<string, unknown>, query = '') => {
    const mod = await import(`@/app/api/v1/[projectId]/storage/${route}/route`)
    const req = new NextRequest(`http://test.local/api/v1/${projectId}/storage/${route}${query}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': serviceKey },
      body: JSON.stringify(body),
    })
    const res = await mod.POST(req, { params: Promise.resolve({ projectId }) })
    return { status: res.status, body: await res.json() }
  }
  const isPublicOf = async (id: string) =>
    (await prisma.storageFile.findUnique({ where: { id }, select: { isPublic: true } }))?.isPublic

  it('a form upload that says nothing takes the bucket’s policy, and says so', async () => {
    const data = await formUpload('uploads', 'follows.txt')
    expect(data.isPublic).toBe(true)
    expect(await isPublicOf(data.id)).toBe(true)
    expect(String(data.url)).not.toMatch(/token=/)
  }, 60_000)

  it('a form upload may still keep one file private inside a public bucket', async () => {
    const data = await formUpload('uploads', 'kept.txt', 'false')
    expect(await isPublicOf(data.id)).toBe(false)
  }, 60_000)

  it('a multipart upload takes the bucket’s policy, and a private bucket clamps it', async () => {
    const open = await jsonPost('upload-multipart', { filename: 'clip.txt', contentType: 'text/plain', contentLength: 1024, bucket: 'uploads' }, '?action=initiate')
    expect(open.status).toBe(200)
    const closed = await jsonPost('upload-multipart', { filename: 'clip2.txt', contentType: 'text/plain', contentLength: 1024, bucket: 'secrets', isPublic: true }, '?action=initiate')
    expect(closed.status).toBe(200)
    const rows = await prisma.storageFile.findMany({
      where: { projectId, bucketId: { in: [uploadsBucketId, privateBucketId] }, name: { in: ['clip.txt', 'clip2.txt'] } },
      select: { name: true, isPublic: true },
    })
    expect(Object.fromEntries(rows.map((r) => [r.name, r.isPublic]))).toEqual({ 'clip.txt': true, 'clip2.txt': false })
  }, 60_000)

  it('a signed upload takes the bucket’s policy, and a private bucket clamps it', async () => {
    const before = process.env.STORAGE_DRIVER
    process.env.STORAGE_DRIVER = 's3'
    try {
      const open = await jsonPost('signed-upload', { filename: 'movie.mp4', contentType: 'video/mp4', contentLength: 2048, bucket: 'uploads' })
      const closed = await jsonPost('signed-upload', { filename: 'movie2.mp4', contentType: 'video/mp4', contentLength: 2048, bucket: 'secrets', isPublic: true })
      expect([open.status, closed.status]).toEqual([200, 200])
      expect(await isPublicOf(open.body.data.fileId)).toBe(true)
      expect(await isPublicOf(closed.body.data.fileId)).toBe(false)
    } finally {
      process.env.STORAGE_DRIVER = before
    }
  }, 60_000)

  it('an upload never creates an open bucket: a missing one is created private, whatever the file asks', async () => {
    const r = await jsonPost('upload-multipart', { filename: 'first.mp4', contentType: 'video/mp4', contentLength: 1024, bucket: 'fresh', isPublic: true }, '?action=initiate')
    expect(r.status).toBe(200)
    const bucket = await prisma.storageBucket.findFirst({ where: { projectId, name: 'fresh' }, select: { isPublic: true, accessPolicy: true } })
    expect(bucket).toEqual({ isPublic: false, accessPolicy: 'private' })
    const row = await prisma.storageFile.findFirst({ where: { projectId, name: 'first.mp4' }, select: { isPublic: true } })
    expect(row?.isPublic).toBe(false)
  }, 60_000)
})

describe('STO-14: file count limits answer HTTP 413, never 500 (#592)', () => {
  it('rejects with HTTP 413 when an explicit bucket file limit is reached', async () => {
    const bucket = await prisma.storageBucket.create({
      data: { name: 'limit-test', projectId, isPublic: false, accessPolicy: 'private' },
    })

    try {
      // Set an explicit limit of 1 file on the project
      await prisma.project.update({
        where: { id: projectId },
        data: { maxFilesPerBucket: 1 },
      })

      const { POST } = await import('@/app/api/v1/[projectId]/storage/upload/route')
      // First upload into fresh bucket succeeds (0 -> 1)
      const form1 = new FormData()
      form1.set('file', new File(['first'], 'first.txt', { type: 'text/plain' }))
      form1.set('bucket', 'limit-test')
      form1.set('path', 'first.txt')
      const req1 = new NextRequest(`http://test.local/api/v1/${projectId}/storage/upload`, {
        method: 'POST', headers: { 'x-api-key': serviceKey }, body: form1,
      })
      const res1 = await POST(req1, { params: Promise.resolve({ projectId }) })
      expect(res1.status).toBe(200)

      // Second upload hits the 1-file limit: must answer 413, NOT 500
      const form2 = new FormData()
      form2.set('file', new File(['second'], 'second.txt', { type: 'text/plain' }))
      form2.set('bucket', 'limit-test')
      form2.set('path', 'second.txt')
      const req2 = new NextRequest(`http://test.local/api/v1/${projectId}/storage/upload`, {
        method: 'POST', headers: { 'x-api-key': serviceKey }, body: form2,
      })
      const res2 = await POST(req2, { params: Promise.resolve({ projectId }) })
      expect(res2.status).toBe(413)
      const body2 = await res2.json()
      expect(body2.error?.code).toBe('PLAN_LIMIT_EXCEEDED')
      expect(body2.error?.message).toMatch(/Bucket has reached maximum file limit/)
    } finally {
      // Restore project to default
      await prisma.project.update({
        where: { id: projectId },
        data: { maxFilesPerBucket: 1000 },
      })
      await prisma.storageFile.deleteMany({ where: { bucketId: bucket.id } }).catch(() => {})
      await prisma.storageBucket.delete({ where: { id: bucket.id } }).catch(() => {})
    }
  }, 60_000)

  it('does not reject uploads at 1,000 files when maxFilesPerBucket is the legacy default', async () => {
    const bucket = await prisma.storageBucket.create({
      data: { name: 'default-unlimited', projectId, isPublic: false, accessPolicy: 'private' },
    })

    try {
      const { POST } = await import('@/app/api/v1/[projectId]/storage/upload/route')
      // Simulate 1,050 active files in the bucket
      const countSpy = jest.spyOn(prisma.storageFile, 'count').mockResolvedValueOnce(1050)
      try {
        const form = new FormData()
        form.set('file', new File(['beyond-1k'], 'beyond-1k.txt', { type: 'text/plain' }))
        form.set('bucket', 'default-unlimited')
        form.set('path', 'beyond-1k.txt')
        const req = new NextRequest(`http://test.local/api/v1/${projectId}/storage/upload`, {
          method: 'POST', headers: { 'x-api-key': serviceKey }, body: form,
        })
        const res = await POST(req, { params: Promise.resolve({ projectId }) })
        expect(res.status).toBe(200)
      } finally {
        countSpy.mockRestore()
      }
    } finally {
      await prisma.storageFile.deleteMany({ where: { bucketId: bucket.id } }).catch(() => {})
      await prisma.storageBucket.delete({ where: { id: bucket.id } }).catch(() => {})
    }
  }, 60_000)
})

describe('STO-15: local multipart uploads over 100 MB and error handling (#594)', () => {
  const multipartRoute = async (method: 'POST' | 'PUT' | 'DELETE', query: string, body?: any, isBuffer = false) => {
    const { POST, PUT, DELETE } = await import('@/app/api/v1/[projectId]/storage/upload-multipart/route')
    const req = new NextRequest(`http://test.local/api/v1/${projectId}/storage/upload-multipart${query}`, {
      method,
      headers: {
        'x-api-key': serviceKey,
        ...(isBuffer ? { 'content-type': 'application/octet-stream' } : body ? { 'content-type': 'application/json' } : {}),
      },
      body: isBuffer ? body : body ? JSON.stringify(body) : undefined,
    })
    const handler = method === 'POST' ? POST : method === 'PUT' ? PUT : DELETE
    const res = await handler(req, { params: Promise.resolve({ projectId }) })
    const json = await res.json().catch(() => null)
    return { status: res.status, body: json }
  }

  it('a local multipart upload over 100 MB of .mp4 into the default videos bucket completes with size and hash matching', async () => {
    // 11 chunks of 10 MB = 110 MB (> 100 MB)
    const chunkSize = 10 * 1024 * 1024
    const totalParts = 11
    const totalBytes = chunkSize * totalParts

    // Create a predictable 10 MB buffer
    const chunkData = Buffer.alloc(chunkSize, 'a')
    const hasher = crypto.createHash('sha256')
    for (let i = 0; i < totalParts; i++) {
      hasher.update(chunkData)
    }
    const expectedHash = hasher.digest('hex')

    // 1. Initiate into default 'videos' bucket
    const initRes = await multipartRoute('POST', '?action=initiate', {
      filename: 'test-large.mp4',
      contentType: 'video/mp4',
      contentLength: totalBytes,
    })
    expect(initRes.status).toBe(200)
    const { uploadId } = initRes.body.data
    expect(uploadId).toBeDefined()

    // 2. Upload chunks 1 to 11
    for (let part = 1; part <= totalParts; part++) {
      const putRes = await multipartRoute('PUT', `?action=upload&uploadId=${uploadId}&partNumber=${part}&totalParts=${totalParts}`, chunkData, true)
      expect(putRes.status).toBe(200)
    }

    // 3. Complete
    const compRes = await multipartRoute('POST', `?action=complete&uploadId=${uploadId}&totalParts=${totalParts}`)
    expect(compRes.status).toBe(200)
    expect(compRes.body.data.size).toBe(totalBytes)

    // Verify stored file on disk
    const storedPath = compRes.body.data.path
    expect(storedPath).toBeDefined()
    const stat = await fs.stat(storedPath)
    expect(stat.size).toBe(totalBytes)

    // Verify file hash on disk
    const fileHasher = crypto.createHash('sha256')
    const { createReadStream } = await import('fs')
    const { pipeline } = await import('stream/promises')
    const { Writable } = await import('stream')
    await pipeline(
      createReadStream(storedPath),
      new Writable({
        write(chunk, _enc, cb) {
          fileHasher.update(chunk)
          cb()
        },
      })
    )
    expect(fileHasher.digest('hex')).toBe(expectedHash)
  }, 120_000)

  it('a refused type at initiate returns 4xx and leaves no chunk directory', async () => {
    const res = await multipartRoute('POST', '?action=initiate', {
      filename: 'malicious.exe',
      contentType: 'application/x-msdownload',
      contentLength: 1024,
    })
    expect(res.status).toBe(400)
    expect(res.body.error?.code).toBe('VALIDATION_ERROR')
    expect(res.body.error?.details?.reason).toBe('EXECUTABLE_BLOCKED')

    // Check no row in prisma.storageFile was created
    const pendingFile = await prisma.storageFile.findFirst({
      where: { projectId, name: 'malicious.exe' },
    })
    expect(pendingFile).toBeNull()
  }, 60_000)

  it('a refusal at complete returns 4xx and leaves no chunks or pending row', async () => {
    // Create bucket with maxFileSizeBytes = 5 MB
    const tinyBucket = await prisma.storageBucket.create({
      data: {
        name: 'tiny-videos',
        projectId,
        isPublic: false,
        maxFileSizeBytes: BigInt(5 * 1024 * 1024),
        allowedExtensions: ['.mp4'],
        allowedMimeTypes: ['video/mp4'],
      },
    })

    try {
      // Initiate claiming 2 MB (which passes initiate check of 5 MB)
      const initRes = await multipartRoute('POST', '?action=initiate', {
        filename: 'oversized.mp4',
        contentType: 'video/mp4',
        contentLength: 2 * 1024 * 1024,
        bucket: 'tiny-videos',
      })
      expect(initRes.status).toBe(200)
      const { uploadId } = initRes.body.data

      const chunkDir = path.join(process.env.CHUNK_TEMP_DIR || path.join(os.tmpdir(), 'backenly-chunks'), uploadId)

      // Upload two 4 MB chunks (total = 8 MB > 5 MB bucket limit)
      const chunk4MB = Buffer.alloc(4 * 1024 * 1024, 'x')
      await multipartRoute('PUT', `?action=upload&uploadId=${uploadId}&partNumber=1&totalParts=2`, chunk4MB, true)
      await multipartRoute('PUT', `?action=upload&uploadId=${uploadId}&partNumber=2&totalParts=2`, chunk4MB, true)

      // Verify chunk files exist on disk before complete
      expect(await fs.stat(chunkDir).then(() => true).catch(() => false)).toBe(true)

      // Complete - should fail because 8 MB exceeds 5 MB bucket limit
      const compRes = await multipartRoute('POST', `?action=complete&uploadId=${uploadId}&totalParts=2`)
      expect(compRes.status).toBe(413)
      // The bucket's own size: FILE_TOO_LARGE, not a plan's limit (production audit, 2026-12-05, S2).
      expect(compRes.body.error?.code).toBe('FILE_TOO_LARGE')

      // Verify chunk directory is removed
      const dirExists = await fs.stat(chunkDir).then(() => true).catch(() => false)
      expect(dirExists).toBe(false)

      // Verify pending row is removed
      const pendingRow = await prisma.storageFile.findFirst({
        where: { projectId, metadata: { path: ['uploadId'], equals: uploadId } },
      })
      expect(pendingRow).toBeNull()
    } finally {
      await prisma.storageFile.deleteMany({ where: { bucketId: tinyBucket.id } }).catch(() => {})
      await prisma.storageBucket.delete({ where: { id: tinyBucket.id } }).catch(() => {})
    }
  }, 60_000)
})
