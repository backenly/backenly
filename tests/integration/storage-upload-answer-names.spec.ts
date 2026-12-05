/**
 * An upload says the name the file got.
 *
 * Production QA (2026-12-04, K5): an upload's answer had `path` set to the
 * internal storage key and did not include the name sent, so passing that
 * path to /storage/sign answered "File not found" for a file that exists.
 * Production audit (2026-12-05, S7): a second upload of an existing name
 * (without `exact`) became `qa-d9a0_1.png`, and the answer did not say which
 * name it got.
 *
 * Every upload answer carries `name` now, beside the fields it already had.
 * Real routes and the real test database; the S3 calls confirm-upload makes
 * are stubbed.
 */
import '@/tests/helpers/real-web-standard'

process.env.STORAGE_DRIVER = 'local'
process.env.STORAGE_SECRET = 'upload-answer-names-suite-secret-0123456789'
process.env.STORAGE_DIR = require('path').join(require('os').tmpdir(), `upload-answer-names-${process.pid}`)

import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import crypto from 'crypto'
import { NextRequest } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { hashApiKey } from '@/server/lib/end-user-identity'

let ownerId: string
let projectId: string
let serviceKey: string
let photosId: string

beforeAll(async () => {
  ownerId = (await prisma.user.create({ data: { email: `answer-names-${crypto.randomBytes(6).toString('hex')}@example.test`, password: 'not-a-real-hash', name: 'owner' } })).id
  projectId = (await prisma.project.create({ data: { name: 'upload-answer-names', userId: ownerId } })).id
  photosId = (await prisma.storageBucket.create({ data: { name: 'photos', projectId, isPublic: true, accessPolicy: 'public_read' } })).id
  const raw = 'svc_' + 'live_' + crypto.randomBytes(24).toString('hex')
  await prisma.apiKey.create({
    data: {
      name: 'upload-answer-names', keyPrefix: raw.slice(0, 16), permissions: ['read', 'write', 'admin'],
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

const upload = async (name: string) => {
  const { POST } = await import('@/app/api/v1/[projectId]/storage/upload/route')
  const form = new FormData()
  form.set('file', new File(['bytes'], 'f.png', { type: 'image/png' }))
  form.set('bucket', 'photos')
  form.set('path', name)
  const res = await POST(
    new NextRequest(`http://test.local/api/v1/${projectId}/storage/upload`, { method: 'POST', headers: { 'x-api-key': serviceKey }, body: form }),
    { params: Promise.resolve({ projectId }) },
  )
  expect(res.status).toBe(200)
  return (await res.json()).data
}
const post = async (route: string, body: unknown, query = '') => {
  const mod = await import(`@/app/api/v1/[projectId]/storage/${route}/route`)
  const res = await mod.POST(
    new NextRequest(`http://test.local/api/v1/${projectId}/storage/${route}${query}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': serviceKey },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ projectId }) },
  )
  return { status: res.status, body: await res.json() }
}

describe('the form upload', () => {
  it('answers the name, which /storage/sign takes', async () => {
    const data = await upload('k5/receipt.png')
    expect(data.name).toBe('k5/receipt.png')
    expect(typeof data.path).toBe('string') // the storage key, as before
    const signed = await post('sign', { bucket: 'photos', paths: [data.name] })
    expect(signed.status).toBe(200)
    expect(signed.body.data[0]).toMatchObject({ fileId: data.id, path: 'k5/receipt.png' })
    expect(signed.body.data[0].signedUrl).toBeTruthy()
  }, 60_000)

  it('answers the numbered name when another file held the one sent', async () => {
    expect((await upload('qa-d9a0.png')).name).toBe('qa-d9a0.png')
    expect((await upload('qa-d9a0.png')).name).toBe('qa-d9a0_1.png')
  }, 60_000)
})

describe('confirm-upload', () => {
  it('answers the name, the first time and when asked again', async () => {
    const saved = { ...process.env }
    Object.assign(process.env, {
      STORAGE_DRIVER: 's3',
      STORAGE_S3_BUCKET: 'upload-answer-names',
      STORAGE_S3_REGION: 'ap-south-1',
      STORAGE_S3_ACCESS_KEY: 'upload-answer-names-not-a-real-key',
      STORAGE_S3_SECRET_KEY: 'upload-answer-names-not-a-real-secret',
    })
    delete process.env.STORAGE_S3_ENDPOINT
    const { S3Client } = await import('@aws-sdk/client-s3')
    const send = jest.spyOn(S3Client.prototype, 'send').mockResolvedValue({ ContentLength: 5, ETag: '"e"' } as never)
    try {
      const uploadId = crypto.randomUUID()
      const s3Key = `projects/${projectId}/buckets/photos/${uploadId}/scan.pdf`
      const row = await prisma.storageFile.create({
        data: { bucketId: photosId, projectId, name: 'r1/scan.pdf', path: s3Key, size: BigInt(5), mimeType: 'application/pdf', isPublic: true, metadata: { uploadId, status: 'pending', s3Key } },
      })
      const first = await post('confirm-upload', { fileId: row.id })
      expect(first.status).toBe(200)
      expect(first.body.data).toMatchObject({ id: row.id, name: 'r1/scan.pdf', path: s3Key, status: 'complete' })
      const again = await post('confirm-upload', { fileId: row.id })
      expect(again.body.data).toMatchObject({ id: row.id, name: 'r1/scan.pdf', status: 'complete' })
    } finally {
      send.mockRestore()
      process.env = saved
    }
  }, 60_000)
})

describe('a multipart upload', () => {
  it('answers the name when it completes (local)', async () => {
    const init = await post('upload-multipart', { bucket: 'videos', filename: 'clips/intro.mp4', contentType: 'video/mp4', contentLength: 5 }, '?action=initiate')
    expect(init.status).toBe(200)
    const { uploadId } = init.body.data
    const chunkDir = path.join(process.env.CHUNK_TEMP_DIR || path.join(os.tmpdir(), 'backenly-chunks'), uploadId)
    await fs.mkdir(chunkDir, { recursive: true })
    await fs.writeFile(path.join(chunkDir, 'part_00001'), Buffer.from('bytes'))
    const done = await post('upload-multipart', {}, `?action=complete&uploadId=${uploadId}&totalParts=1`)
    expect(done.status).toBe(200)
    expect(done.body.data.name).toBe('clips/intro.mp4')
  }, 60_000)
})
