/**
 * Signed-upload route enforces the target bucket's file rules:
 * allowedExtensions, allowedMimeTypes (including type/* families),
 * blockExecutables, and maxFileSizeBytes — including when the caller
 * declares contentType: "application/octet-stream".
 */

import '@/tests/helpers/real-web-standard'
import { randomBytes, randomUUID } from 'crypto'
import { prisma } from '@/lib/db/prisma'
import { hashApiKey } from '@/server/lib/end-user-identity'

const DB_URL = process.env.TEST_DATABASE_URL

function assertSafeTestDatabase(): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
  if (!DB_URL) throw new Error('Refusing: TEST_DATABASE_URL is not set')
  const dbName = DB_URL.split('/').pop()?.split('?')[0] ?? ''
  if (!/test/i.test(dbName)) throw new Error(`Refusing: "${dbName}" is not a test database`)
  if (process.env.DATABASE_URL !== DB_URL) throw new Error('Refusing: DATABASE_URL is not the test database')
}

let ownerId = ''
let projectId = ''
let svcKey = ''

function signedUploadReq(body: Record<string, unknown>): any {
  const headers = new Headers()
  headers.set('x-api-key', svcKey)
  headers.set('content-type', 'application/json')
  const path = `/api/v1/${projectId}/storage/signed-upload`
  return {
    method: 'POST',
    url: `http://localhost:3000${path}`,
    nextUrl: { pathname: path, searchParams: new URLSearchParams() },
    headers,
    cookies: { get: () => undefined },
    json: async () => body,
  }
}

async function callSignedUpload(body: Record<string, unknown>) {
  const { POST } = await import('@/app/api/v1/[projectId]/storage/signed-upload/route')
  const res: any = await POST(signedUploadReq(body), { params: Promise.resolve({ projectId }) })
  return { status: res.status, body: await res.json() }
}

beforeAll(async () => {
  assertSafeTestDatabase()
  process.env.STORAGE_DRIVER = 'local'
  process.env.STORAGE_DIR = `${require('os').tmpdir()}/.signed-upload-rules-test-${process.pid}`
  process.env.STORAGE_SECRET = process.env.STORAGE_SECRET || `t${'0'.repeat(40)}`

  const u = await prisma.user.create({
    data: { email: `sur-${randomUUID()}@test.invalid`, name: 'Signed Upload Rules Test' },
    select: { id: true },
  })
  ownerId = u.id
  const p = await prisma.project.create({
    data: {
      name: `sur-${randomUUID().slice(0, 8)}`,
      userId: u.id,
      jwtSecret: `signed-upload-rules-${'s'.repeat(30)}`,
    },
    select: { id: true },
  })
  projectId = p.id
  await prisma.$executeRawUnsafe(`CREATE SCHEMA IF NOT EXISTS "workspace_${projectId}"`)

  const raw = `proj_live_${randomBytes(24).toString('hex')}`
  await prisma.apiKey.create({
    data: {
      name: 'svc',
      keyPrefix: raw.slice(0, 16),
      keyHash: hashApiKey(raw),
      permissions: ['read', 'write'],
      capabilities: [],
      userId: ownerId,
      projectId,
      keyType: 'public',
      scope: 'runtime',
      serviceRole: true,
      rateLimit: 1000,
    },
  })
  svcKey = raw

  await prisma.storageBucket.createMany({
    data: [
      {
        name: 'images-only',
        projectId,
        isPublic: false,
        accessPolicy: 'private',
        uploadPolicy: 'server_only',
        allowedExtensions: [],
        allowedMimeTypes: ['image/*'],
        blockExecutables: true,
        maxFileSizeBytes: BigInt(5 * 1024 * 1024), // 5 MB
      },
      {
        name: 'videos-only',
        projectId,
        isPublic: false,
        accessPolicy: 'private',
        uploadPolicy: 'server_only',
        allowedExtensions: [],
        allowedMimeTypes: ['video/*'],
        blockExecutables: true,
        maxFileSizeBytes: BigInt(500 * 1024 * 1024), // 500 MB
      },
      {
        name: 'default-rules',
        projectId,
        isPublic: false,
        accessPolicy: 'private',
        uploadPolicy: 'server_only',
      },
    ],
  })
})

afterAll(async () => {
  if (projectId) {
    await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "workspace_${projectId}" CASCADE`).catch(() => {})
    await prisma.project.delete({ where: { id: projectId } }).catch(() => {})
  }
  if (ownerId) {
    await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
  }
})

describe('POST /v1/{projectId}/storage/signed-upload bucket rules', () => {
  it('rejects a video on an images-only bucket', async () => {
    const res = await callSignedUpload({
      bucket: 'images-only',
      filename: 'clip.mp4',
      contentType: 'video/mp4',
      contentLength: 1024 * 1024,
    })
    expect(res.status).toBe(400)
    expect(res.body.error?.code).toBe('VALIDATION_ERROR')
    expect(res.body.error?.details?.reason).toBe('MIME_TYPE_NOT_ALLOWED')
  })

  it('rejects a video on a bucket with default 8-extension rules', async () => {
    const res = await callSignedUpload({
      bucket: 'default-rules',
      filename: 'clip.mp4',
      contentType: 'video/mp4',
      contentLength: 1024 * 1024,
    })
    expect(res.status).toBe(400)
    expect(res.body.error?.code).toBe('VALIDATION_ERROR')
    expect(res.body.error?.details?.reason).toBe('EXTENSION_NOT_ALLOWED')
  })

  it('rejects a file exceeding the bucket maxFileSizeBytes', async () => {
    const res = await callSignedUpload({
      bucket: 'images-only',
      filename: 'big.png',
      contentType: 'image/png',
      contentLength: 6 * 1024 * 1024,
    })
    expect(res.status).toBe(413)
    expect(res.body.error?.code).toBe('FILE_TOO_LARGE')
    expect(res.body.error?.details?.reason).toBe('FILE_TOO_LARGE')
  })

  it('rejects an executable even when contentType is application/octet-stream', async () => {
    const res = await callSignedUpload({
      bucket: 'videos-only',
      filename: 'payload.exe',
      contentType: 'application/octet-stream',
      contentLength: 1024,
    })
    expect(res.status).toBe(400)
    expect(res.body.error?.code).toBe('VALIDATION_ERROR')
    expect(res.body.error?.details?.reason).toBe('EXECUTABLE_BLOCKED')
  })

  it('rejects clip.mp4 with application/octet-stream on an images-only bucket', async () => {
    const res = await callSignedUpload({
      bucket: 'images-only',
      filename: 'clip.mp4',
      contentType: 'application/octet-stream',
      contentLength: 1024 * 1024,
    })
    expect(res.status).toBe(400)
    expect(res.body.error?.code).toBe('VALIDATION_ERROR')
    expect(res.body.error?.details?.reason).toBe('MIME_TYPE_NOT_ALLOWED')
  })

  it('accepts clip.mp4 with application/octet-stream on a video/* bucket within size limit', async () => {
    const res = await callSignedUpload({
      bucket: 'videos-only',
      filename: 'clip.mp4',
      contentType: 'application/octet-stream',
      contentLength: 100 * 1024 * 1024,
    })
    expect(res.status).toBe(200)
    expect(res.body.data?.maxBytes).toBe(500 * 1024 * 1024)
  })

  it('refuses a contentLength that is not a whole number of bytes with 400, not 500', async () => {
    const res = await callSignedUpload({
      bucket: 'images-only',
      filename: 'photo.png',
      contentType: 'image/png',
      contentLength: 1.5,
    })
    expect(res.status).toBe(400)
    expect(res.body.error?.code).toBe('BAD_REQUEST')
  })

  it('accepts clip.mp4 with video/mp4 on a video/* bucket within size limit', async () => {
    const res = await callSignedUpload({
      bucket: 'videos-only',
      filename: 'clip.mp4',
      contentType: 'video/mp4',
      contentLength: 100 * 1024 * 1024,
    })
    expect(res.status).toBe(200)
    expect(res.body.data?.maxBytes).toBe(500 * 1024 * 1024)
  })
})
