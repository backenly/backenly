/**
 * Completing a multipart upload that S3 refuses says why.
 *
 * Production audit (2026-12-05, S9): completing a multipart upload passed the
 * parts to S3 with no error handling. Parts under S3's 5 MiB minimum (every
 * part but the last) failed as an empty 500, and the file stayed
 * "uploading". The route caps a part at 10 MB and never mentioned the minimum.
 *
 * The route runs for real against the test database with STORAGE_DRIVER=s3;
 * S3's answers are stubbed (S3Client.send), shaped as the SDK throws them.
 */
import '@/tests/helpers/real-web-standard'

import crypto from 'crypto'
import { NextRequest } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { hashApiKey } from '@/server/lib/end-user-identity'

let ownerId: string
let projectId: string
let serviceKey: string
let bucketId: string
const savedEnv = { ...process.env }

beforeAll(async () => {
  Object.assign(process.env, {
    STORAGE_DRIVER: 's3',
    STORAGE_S3_BUCKET: 'multipart-errors',
    STORAGE_S3_REGION: 'ap-south-1',
    STORAGE_S3_ACCESS_KEY: 'multipart-errors-not-a-real-key',
    STORAGE_S3_SECRET_KEY: 'multipart-errors-not-a-real-secret',
  })
  delete process.env.STORAGE_S3_ENDPOINT
  ownerId = (await prisma.user.create({ data: { email: `multipart-errors-${crypto.randomBytes(6).toString('hex')}@example.test`, password: 'not-a-real-hash', name: 'owner' } })).id
  projectId = (await prisma.project.create({ data: { name: 'multipart-errors', userId: ownerId } })).id
  bucketId = (await prisma.storageBucket.create({ data: { name: 'videos', projectId } })).id
  const raw = 'svc_' + 'live_' + crypto.randomBytes(24).toString('hex')
  await prisma.apiKey.create({
    data: {
      name: 'multipart-errors', keyPrefix: raw.slice(0, 16), permissions: ['read', 'write', 'admin'],
      capabilities: [], userId: ownerId, projectId, keyType: 'public', serviceRole: true, keyHash: hashApiKey(raw),
    },
  })
  serviceKey = raw
}, 120_000)

afterAll(async () => {
  process.env = savedEnv
  await prisma.storageFile.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.storageBucket.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.apiKey.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
}, 60_000)

/** An open S3 multipart upload's tracking row, as ?action=initiate writes it. */
async function openUpload() {
  const uploadId = crypto.randomUUID()
  const s3Key = `projects/${projectId}/buckets/videos/${uploadId}/clip.mp4`
  const row = await prisma.storageFile.create({
    data: {
      bucketId, projectId, name: `clip-${uploadId.slice(0, 8)}.mp4`, path: s3Key, size: BigInt(12 * 1024 * 1024), mimeType: 'video/mp4', isPublic: false,
      metadata: { uploadId, s3UploadId: `S3-${uploadId}`, s3Key, status: 'uploading' },
    },
    select: { id: true },
  })
  return { uploadId, s3Key, rowId: row.id }
}

/** S3 as the SDK reports a refusal: an error named for S3's code. */
function s3Error(name: string, status: number) {
  const e = new Error(`S3 says ${name}`) as Error & { $metadata: unknown; $fault: string }
  e.name = name
  e.$metadata = { httpStatusCode: status }
  e.$fault = status >= 500 ? 'server' : 'client'
  return e
}

/**
 * Run one step with S3 answering `complete` for CompleteMultipartUpload (and
 * `part` for UploadPart); returns the answer and the commands sent.
 */
async function withS3<T>(complete: () => unknown, step: () => Promise<T>, part: () => unknown = () => ({ ETag: '"part"' })) {
  const { S3Client } = await import('@aws-sdk/client-s3')
  const sent: Array<{ name: string; input: any }> = []
  const send = jest.spyOn(S3Client.prototype, 'send').mockImplementation(async (cmd: any) => {
    const name = cmd?.constructor?.name
    sent.push({ name, input: cmd.input })
    if (name === 'CompleteMultipartUploadCommand') return complete()
    if (name === 'UploadPartCommand') return part()
    return {}
  })
  try {
    return { result: await step(), sent }
  } finally {
    send.mockRestore()
  }
}

async function complete(uploadId: string, parts: unknown = [{ partNumber: 1, etag: '"a"' }, { partNumber: 2, etag: '"b"' }]) {
  const { POST } = await import('@/app/api/v1/[projectId]/storage/upload-multipart/route')
  const res = await POST(
    new NextRequest(`http://test.local/api/v1/${projectId}/storage/upload-multipart?action=complete&uploadId=${uploadId}&totalParts=2`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': serviceKey },
      body: JSON.stringify({ parts }),
    }),
    { params: Promise.resolve({ projectId }) },
  )
  return { status: res.status, body: await res.json() }
}

async function putPart(uploadId: string, partNumber: number, totalParts: number, bytes: number) {
  const { PUT } = await import('@/app/api/v1/[projectId]/storage/upload-multipart/route')
  const res = await PUT(
    new NextRequest(`http://test.local/api/v1/${projectId}/storage/upload-multipart?action=upload&uploadId=${uploadId}&partNumber=${partNumber}&totalParts=${totalParts}`, {
      method: 'PUT',
      headers: { 'x-api-key': serviceKey },
      body: Buffer.alloc(bytes),
    }),
    { params: Promise.resolve({ projectId }) },
  )
  return { status: res.status, body: await res.json() }
}

const statusOf = async (rowId: string) => {
  const row = await prisma.storageFile.findUnique({ where: { id: rowId }, select: { metadata: true } })
  return row ? (row.metadata as { status?: string }).status : 'gone'
}

describe('completing a multipart upload S3 refuses', () => {
  it('parts too small: 400 with the rule, and the upload is aborted', async () => {
    const up = await openUpload()
    const { result, sent } = await withS3(() => { throw s3Error('EntityTooSmall', 400) }, () => complete(up.uploadId))
    expect(result.status).toBe(400)
    expect(result.body.error).toMatchObject({ code: 'BAD_REQUEST', details: { reason: 'PART_TOO_SMALL' } })
    expect(result.body.error.message).toMatch(/at least 5 MiB/)
    expect(sent.map((c) => c.name)).toContain('AbortMultipartUploadCommand')
    expect(sent.find((c) => c.name === 'AbortMultipartUploadCommand')?.input).toMatchObject({ Key: up.s3Key, UploadId: `S3-${up.uploadId}` })
    expect(await statusOf(up.rowId)).toBe('gone')
  }, 60_000)

  it('a wrong parts list: 400, and the upload stays open for a corrected one', async () => {
    const up = await openUpload()
    const { result, sent } = await withS3(() => { throw s3Error('InvalidPart', 400) }, () => complete(up.uploadId))
    expect(result.status).toBe(400)
    expect(result.body.error.details).toEqual({ reason: 'INVALID_PARTS' })
    expect(sent.map((c) => c.name)).not.toContain('AbortMultipartUploadCommand')
    expect(await statusOf(up.rowId)).toBe('uploading')
  }, 60_000)

  it('an upload S3 no longer has: 409, and its row is gone', async () => {
    const up = await openUpload()
    const { result } = await withS3(() => { throw s3Error('NoSuchUpload', 404) }, () => complete(up.uploadId))
    expect(result.status).toBe(409)
    expect(result.body.error.details).toEqual({ reason: 'UPLOAD_NOT_OPEN' })
    expect(await statusOf(up.rowId)).toBe('gone')
  }, 60_000)

  it('S3 having trouble: 503, try again, the upload kept', async () => {
    const up = await openUpload()
    const { result } = await withS3(() => { throw s3Error('SlowDown', 503) }, () => complete(up.uploadId))
    expect(result.status).toBe(503)
    expect(result.body.error.details).toEqual({ reason: 'STORAGE_UNAVAILABLE' })
    expect(await statusOf(up.rowId)).toBe('uploading')
  }, 60_000)

  it('an empty parts list is refused before S3 is asked', async () => {
    const up = await openUpload()
    const { result, sent } = await withS3(() => { throw s3Error('MalformedXML', 400) }, () => complete(up.uploadId, []))
    expect(result.status).toBe(400)
    expect(sent.map((c) => c.name)).not.toContain('CompleteMultipartUploadCommand')
  }, 60_000)
})

describe('a part under 5 MiB before the last', () => {
  it('is refused when it is sent, and the last part may be small', async () => {
    const up = await openUpload()
    const small = await withS3(() => ({}), () => putPart(up.uploadId, 1, 2, 1024 * 1024))
    expect(small.result.status).toBe(400)
    expect(small.result.body.error.details).toEqual({ reason: 'PART_TOO_SMALL' })
    expect(small.sent.map((c) => c.name)).not.toContain('UploadPartCommand')
    const last = await withS3(() => ({}), () => putPart(up.uploadId, 2, 2, 1024))
    expect(last.result.status).toBe(200)
    expect(last.sent.map((c) => c.name)).toContain('UploadPartCommand')
  }, 60_000)
})

/**
 * Uploading a part S3 refuses says why, too: every refusal was answered 500
 * with S3's own message.
 */
describe('a part S3 refuses', () => {
  const MiB = 1024 * 1024
  const noCompletion = () => ({})

  it('an upload S3 no longer has: 409, and its row is gone', async () => {
    const up = await openUpload()
    const { result } = await withS3(noCompletion, () => putPart(up.uploadId, 2, 2, 1024), () => { throw s3Error('NoSuchUpload', 404) })
    expect(result.status).toBe(409)
    expect(result.body.error).toMatchObject({ code: 'CONFLICT', details: { reason: 'UPLOAD_NOT_OPEN' } })
    expect(await statusOf(up.rowId)).toBe('gone')
  }, 60_000)

  it('a mistake in the part: 400, and the upload stays open', async () => {
    const up = await openUpload()
    const { result } = await withS3(noCompletion, () => putPart(up.uploadId, 1, 2, 5 * MiB), () => { throw s3Error('InvalidArgument', 400) })
    expect(result.status).toBe(400)
    expect(result.body.error).toMatchObject({ code: 'BAD_REQUEST', details: { reason: 'INVALID_PART' } })
    expect(await statusOf(up.rowId)).toBe('uploading')
  }, 60_000)

  it('S3 having trouble: 503, send the part again, the upload kept', async () => {
    const up = await openUpload()
    const { result } = await withS3(noCompletion, () => putPart(up.uploadId, 2, 2, 1024), () => { throw s3Error('InternalError', 500) })
    expect(result.status).toBe(503)
    expect(result.body.error).toMatchObject({ code: 'SERVICE_UNAVAILABLE', details: { reason: 'STORAGE_UNAVAILABLE' } })
    expect(await statusOf(up.rowId)).toBe('uploading')
  }, 60_000)

  it('never answers with S3’s own words', async () => {
    const up = await openUpload()
    const { result } = await withS3(noCompletion, () => putPart(up.uploadId, 2, 2, 1024), () => { throw s3Error('AccessDenied', 403) })
    expect(result.status).toBe(503)
    expect(JSON.stringify(result.body)).not.toContain('S3 says')
  }, 60_000)
})
