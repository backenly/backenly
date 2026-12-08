/**
 * A file's name may be in any script.
 *
 * Production audit (2026-12-05, S1): uploading `café.png`, `✓.png` or
 * `日本.png` answered 500 "Failed to upload file". The S3 driver sent the name
 * as S3 metadata, an `x-amz-meta-*` header: Node refuses a header value with a
 * character above U+00FF, and sends one from U+0080 to U+00FF as a Latin-1
 * byte the request was not signed over. The SDK sends a file's own name, so
 * `backend.storage.upload(file)` failed for `résumé.pdf`.
 *
 * The S3 driver runs against a stand-in for S3 on 127.0.0.1 that records what
 * arrives, so Node's own header check and the SDK's serialization are the
 * real ones; nothing leaves this machine. The download's Content-Disposition
 * is read from the real route on the local driver.
 */
import '@/tests/helpers/real-web-standard'

process.env.STORAGE_DRIVER = 'local'
process.env.STORAGE_SECRET = 'non-ascii-names-suite-secret-0123456789abcdef'
process.env.STORAGE_DIR = require('path').join(require('os').tmpdir(), `non-ascii-names-${process.pid}`)

import http from 'http'
import crypto from 'crypto'
import type { AddressInfo } from 'net'
import { NextRequest } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { hashApiKey } from '@/server/lib/end-user-identity'

/** What the stand-in received: each request's x-amz-meta-* headers, as the bytes on the wire. */
const received: Array<Record<string, Buffer>> = []
let server: http.Server
let ownerId: string
let projectId: string
let serviceKey: string
let privateBucketId: string

const S3_ENV = ['STORAGE_S3_ENDPOINT', 'STORAGE_S3_BUCKET', 'STORAGE_S3_REGION', 'STORAGE_S3_ACCESS_KEY', 'STORAGE_S3_SECRET_KEY'] as const
const savedEnv: Record<string, string | undefined> = {}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const meta: Record<string, Buffer> = {}
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i].toLowerCase()
      if (name.startsWith('x-amz-meta-')) meta[name] = Buffer.from(req.rawHeaders[i + 1], 'latin1')
    }
    received.push(meta)
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { ETag: '"0"' })
      res.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  for (const k of S3_ENV) savedEnv[k] = process.env[k]
  Object.assign(process.env, {
    STORAGE_S3_ENDPOINT: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    STORAGE_S3_BUCKET: 'non-ascii-names',
    STORAGE_S3_REGION: 'ap-south-1',
    STORAGE_S3_ACCESS_KEY: 'non-ascii-names-not-a-real-key',
    STORAGE_S3_SECRET_KEY: 'non-ascii-names-not-a-real-secret',
  })

  ownerId = (await prisma.user.create({ data: { email: `non-ascii-${crypto.randomBytes(6).toString('hex')}@example.test`, password: 'not-a-real-hash', name: 'owner' } })).id
  projectId = (await prisma.project.create({ data: { name: 'non-ascii-names', userId: ownerId } })).id
  privateBucketId = (await prisma.storageBucket.create({ data: { name: 'photos', projectId, accessPolicy: 'private' } })).id
  await prisma.storageBucket.create({ data: { name: 'docs', projectId, isPublic: true, accessPolicy: 'public_read' } })
  const raw = 'svc_' + 'live_' + crypto.randomBytes(24).toString('hex')
  await prisma.apiKey.create({
    data: {
      name: 'non-ascii-names', keyPrefix: raw.slice(0, 16), permissions: ['read', 'write', 'admin'],
      capabilities: [], userId: ownerId, projectId, keyType: 'public', serviceRole: true, keyHash: hashApiKey(raw),
    },
  })
  serviceKey = raw
}, 120_000)

afterAll(async () => {
  for (const k of S3_ENV) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await prisma.storageFile.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.storageBucket.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.apiKey.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
}, 60_000)

const printableAscii = (bytes: Buffer) => bytes.every((b) => b >= 0x20 && b <= 0x7e)

describe('the S3 driver stores a file whatever script its name is in', () => {
  it.each(['café.png', '✓.png', '日本 写真.png', 'résumé (final).png'])('%s', async (name) => {
    const { S3StorageService } = await import('@/lib/services/s3Storage')
    const before = received.length
    const stored = await new S3StorageService().uploadFile(
      privateBucketId,
      { name, buffer: Buffer.from('png bytes'), mimeType: 'image/png' },
      { projectId },
    )
    expect(stored.name).toBe(name)
    const row = await prisma.storageFile.findUnique({ where: { id: String(stored.id) }, select: { name: true } })
    expect(row?.name).toBe(name)

    // What went over the wire is ASCII, and the name reads back from it.
    const sent = received.slice(before)
    expect(sent).toHaveLength(1)
    for (const value of Object.values(sent[0])) expect(printableAscii(value)).toBe(true)
    expect(decodeURIComponent(sent[0]['x-amz-meta-originalname'].toString('latin1'))).toBe(name)
  }, 60_000)

  it('leaves out a name too long for S3 metadata, and still stores the file under it', async () => {
    const { S3StorageService } = await import('@/lib/services/s3Storage')
    const name = `${'写'.repeat(400)}.png`
    const before = received.length
    const stored = await new S3StorageService().uploadFile(
      privateBucketId,
      { name, buffer: Buffer.from('png bytes'), mimeType: 'image/png' },
      { projectId },
    )
    expect(stored.name).toBe(name)
    const sent = received.slice(before)
    expect(sent).toHaveLength(1)
    expect(sent[0]['x-amz-meta-originalname']).toBeUndefined()
    for (const value of Object.values(sent[0])) expect(printableAscii(value)).toBe(true)
  }, 60_000)
})

describe('a download is saved under the file’s own name', () => {
  const uploadAndDownload = async (name: string) => {
    const { POST } = await import('@/app/api/v1/[projectId]/storage/upload/route')
    const form = new FormData()
    form.set('file', new File(['%PDF-1.4 bytes'], 'any.pdf', { type: 'application/pdf' }))
    form.set('bucket', 'docs')
    form.set('path', name)
    const up = await POST(
      new NextRequest(`http://test.local/api/v1/${projectId}/storage/upload`, { method: 'POST', headers: { 'x-api-key': serviceKey }, body: form }),
      { params: Promise.resolve({ projectId }) },
    )
    expect(up.status).toBe(200)
    const { data } = await up.json()
    const { GET } = await import('@/app/api/storage/files/[fileId]/download/route')
    const res = await GET(new NextRequest(`http://test.local/api/storage/files/${data.id}/download`), { params: Promise.resolve({ fileId: data.id }) })
    expect(res.status).toBe(200)
    return res.headers.get('content-disposition')
  }

  it('gives a name in any script as filename*, after an ASCII filename', async () => {
    expect(await uploadAndDownload('résumé 日本.pdf')).toBe(
      `attachment; filename="r_sum_ __.pdf"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%E6%97%A5%E6%9C%AC.pdf`,
    )
  }, 60_000)

  it('saves a name kept in folders under its last part', async () => {
    expect(await uploadAndDownload('reports/q1/report (final).pdf')).toBe(
      `attachment; filename="report (final).pdf"; filename*=UTF-8''report%20%28final%29.pdf`,
    )
  }, 60_000)
})
