/**
 * One rule for a file's name, on every upload path.
 *
 * Production audit (2026-12-05):
 *   S3  `/storage/signed-upload` with path `qa/u1` and filename
 *       `my photo é.png` stored the file as `my_photo__.png`: the folder
 *       dropped and the name rewritten, though the SDK says the name is
 *       path + "/" + filename. A listing of `qa/` never found it.
 *   S7  `/storage/upload` stored `../../qa-d9a0-c.png` under exactly that name.
 *
 * Also pinned: the local driver's renames kept only the file name, so a
 * second `qa/x/dup.png` landed as `dup_1.png` in the bucket's root, and the
 * S3 driver's storage key took its extension from the whole name, folders
 * included.
 *
 * Real routes and the real test database; the signed upload's S3 branch
 * presigns locally with fake credentials, and the S3 driver's PutObject is
 * stubbed, so nothing leaves this machine.
 */
import '@/tests/helpers/real-web-standard'

process.env.STORAGE_DRIVER = 'local'
process.env.STORAGE_SECRET = 'upload-names-suite-secret-0123456789abcdef'
process.env.STORAGE_DIR = require('path').join(require('os').tmpdir(), `upload-names-${process.pid}`)

import crypto from 'crypto'
import { NextRequest } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { hashApiKey } from '@/server/lib/end-user-identity'

let ownerId: string
let projectId: string
let serviceKey: string
let photosId: string

const S3_ENV: Record<string, string> = {
  STORAGE_S3_BUCKET: 'upload-names',
  STORAGE_S3_REGION: 'ap-south-1',
  STORAGE_S3_ACCESS_KEY: 'upload-names-not-a-real-key',
  STORAGE_S3_SECRET_KEY: 'upload-names-not-a-real-secret',
}
const saved: Record<string, string | undefined> = {}

beforeAll(async () => {
  for (const k of [...Object.keys(S3_ENV), 'STORAGE_S3_ENDPOINT']) saved[k] = process.env[k]
  Object.assign(process.env, S3_ENV)
  delete process.env.STORAGE_S3_ENDPOINT
  ownerId = (await prisma.user.create({ data: { email: `upload-names-${crypto.randomBytes(6).toString('hex')}@example.test`, password: 'not-a-real-hash', name: 'owner' } })).id
  projectId = (await prisma.project.create({ data: { name: 'upload-names', userId: ownerId } })).id
  photosId = (await prisma.storageBucket.create({ data: { name: 'photos', projectId, isPublic: true, accessPolicy: 'public_read' } })).id
  await prisma.storageBucket.create({ data: { name: 'docs', projectId, isPublic: true, accessPolicy: 'public_read', overwriteStrategy: 'version' } })
  const raw = 'svc_' + 'live_' + crypto.randomBytes(24).toString('hex')
  await prisma.apiKey.create({
    data: {
      name: 'upload-names', keyPrefix: raw.slice(0, 16), permissions: ['read', 'write', 'admin'],
      capabilities: [], userId: ownerId, projectId, keyType: 'public', serviceRole: true, keyHash: hashApiKey(raw),
    },
  })
  serviceKey = raw
}, 120_000)

afterAll(async () => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  await prisma.storageFile.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.storageBucket.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.apiKey.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
}, 60_000)

const upload = async (name: string, bucket = 'photos', type = 'image/png', fileName = 'f.png') => {
  const { POST } = await import('@/app/api/v1/[projectId]/storage/upload/route')
  const form = new FormData()
  form.set('file', new File(['bytes'], fileName, { type }))
  form.set('bucket', bucket)
  form.set('path', name)
  const res = await POST(
    new NextRequest(`http://test.local/api/v1/${projectId}/storage/upload`, { method: 'POST', headers: { 'x-api-key': serviceKey }, body: form }),
    { params: Promise.resolve({ projectId }) },
  )
  return { status: res.status, body: await res.json() }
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
const list = async (qs: string) => {
  const { GET } = await import('@/app/api/v1/[projectId]/storage/files/route')
  const res = await GET(new NextRequest(`http://test.local/api/v1/${projectId}/storage/files?${qs}`, { headers: { 'x-api-key': serviceKey } }), {
    params: Promise.resolve({ projectId }),
  })
  return (await res.json()).data as Array<{ name: string }>
}
const nameOf = async (id: string) => (await prisma.storageFile.findUnique({ where: { id }, select: { name: true } }))?.name

describe('a name that cannot be read back as folders and a name is refused, on every path', () => {
  it.each([
    ['../../qa-d9a0-c.png'],
    ['a/../b.png'],
    ['./b.png'],
    ['a//b.png'],
    ['folder/'],
    ['a\\b.png'],
    ['bell\u0007.png'],
    ['photo‮gnp.png'],
    [`${'n'.repeat(1021)}.png`],
  ])('the form upload refuses %j', async (name) => {
    const res = await upload(name)
    expect(res.status).toBe(400)
    expect(res.body.error?.details?.reason).toBe('INVALID_OBJECT_NAME')
    expect(await prisma.storageFile.count({ where: { projectId, name } })).toBe(0)
  }, 60_000)

  it('the signed upload refuses a ".." folder', async () => {
    const res = await post('signed-upload', { bucket: 'photos', path: 'qa/..', filename: 'x.png', contentType: 'image/png', contentLength: 5 })
    expect(res.status).toBe(400)
    expect(res.body.error?.details?.reason).toBe('INVALID_OBJECT_NAME')
  }, 60_000)

  it('the multipart upload refuses an empty folder', async () => {
    const res = await post('upload-multipart', { bucket: 'videos', filename: 'clips//a.mp4', contentType: 'video/mp4', contentLength: 5 }, '?action=initiate')
    expect(res.status).toBe(400)
    expect(res.body.error?.details?.reason).toBe('INVALID_OBJECT_NAME')
  }, 60_000)
})

describe('a name is kept as given', () => {
  it('in any script, with spaces, folders kept, leading slashes dropped', async () => {
    const a = await upload('日本/my photo é.png')
    expect(a.status).toBe(200)
    expect(await nameOf(a.body.data.id)).toBe('日本/my photo é.png')
    const b = await upload('/top.png')
    expect(b.status).toBe(200)
    expect(await nameOf(b.body.data.id)).toBe('top.png')
  }, 60_000)

  it('/storage/sign still finds a name asked with a leading slash', async () => {
    const res = await post('sign', { bucket: 'photos', paths: ['/top.png'] })
    expect(res.status).toBe(200)
    expect(res.body.data[0].signedUrl).toBeTruthy()
  }, 60_000)

  it('the signed upload names the file path + "/" + filename (local fallback)', async () => {
    const res = await post('signed-upload', { bucket: 'photos', path: 'qa/u1', filename: 'my photo é.png', contentType: 'image/png', contentLength: 5 })
    expect(res.status).toBe(200)
    expect(res.body.data.name).toBe('qa/u1/my photo é.png')
    expect(res.body.data.fields.path).toBe('qa/u1/my photo é.png')
  }, 60_000)

  it('the signed upload names the file path + "/" + filename (S3), with a clean key, and a listing of the folder finds it', async () => {
    process.env.STORAGE_DRIVER = 's3'
    try {
      const res = await post('signed-upload', { bucket: 'photos', path: 'qa/u2', filename: 'my photo é.png', contentType: 'image/png', contentLength: 5 })
      expect(res.status).toBe(200)
      expect(res.body.data.method).toBe('PUT')
      expect(res.body.data.name).toBe('qa/u2/my photo é.png')
      const row = await prisma.storageFile.findUnique({ where: { id: res.body.data.fileId }, select: { name: true, path: true, metadata: true } })
      expect(row?.name).toBe('qa/u2/my photo é.png')
      expect(row?.path).toMatch(new RegExp(`^projects/${projectId}/buckets/photos/[0-9a-f-]{36}/my_photo__\\.png$`))
      // What confirm-upload records once the bytes are there.
      await prisma.storageFile.update({ where: { id: res.body.data.fileId }, data: { metadata: { ...(row?.metadata as object), status: 'complete' } } })
    } finally {
      process.env.STORAGE_DRIVER = 'local'
    }
    expect((await list('bucket=photos&prefix=qa/')).map((f) => f.name)).toContain('qa/u2/my photo é.png')
  }, 60_000)

  it('the multipart upload keeps the folders and the name (local)', async () => {
    const res = await post('upload-multipart', { bucket: 'videos', filename: 'clips/my clip é.mp4', contentType: 'video/mp4', contentLength: 5 }, '?action=initiate')
    expect(res.status).toBe(200)
    const row = await prisma.storageFile.findFirst({ where: { projectId, metadata: { path: ['uploadId'], equals: res.body.data.uploadId } }, select: { name: true } })
    expect(row?.name).toBe('clips/my clip é.mp4')
  }, 60_000)
})

describe('a renamed file keeps its folders', () => {
  it('auto_rename on the local driver: qa/x/dup.png → qa/x/dup_1.png', async () => {
    expect((await upload('dup.png')).status).toBe(200)
    expect((await upload('dup.png')).status).toBe(200)
    expect((await upload('qa/x/dup.png')).status).toBe(200)
    const second = await upload('qa/x/dup.png')
    expect(second.status).toBe(200)
    expect(await nameOf(second.body.data.id)).toBe('qa/x/dup_1.png')
  }, 60_000)

  it('version on the local driver: reports/q1/doc.pdf → reports/q1/doc_v2.pdf', async () => {
    expect((await upload('reports/q1/doc.pdf', 'docs', 'application/pdf', 'doc.pdf')).status).toBe(200)
    const second = await upload('reports/q1/doc.pdf', 'docs', 'application/pdf', 'doc.pdf')
    expect(second.status).toBe(200)
    expect(await nameOf(second.body.data.id)).toBe('reports/q1/doc_v2.pdf')
  }, 60_000)
})

describe('the S3 driver’s storage key carries only the extension of the name’s last part', () => {
  it.each([
    ['v1.2/photo', 'application/octet-stream', /\/[0-9a-f-]{36}-[0-9a-f]{32}$/],
    ['a.b/c.PNG', 'image/png', /\/[0-9a-f-]{36}-[0-9a-f]{32}\.png$/],
    ['notes.v2/readme.txt', 'text/plain', /\/[0-9a-f-]{36}-[0-9a-f]{32}\.txt$/],
  ])('%s', async (name, mimeType, key) => {
    const { S3StorageService } = await import('@/lib/services/s3Storage')
    const { S3Client } = await import('@aws-sdk/client-s3')
    const send = jest.spyOn(S3Client.prototype, 'send').mockResolvedValue({} as never)
    try {
      const bucket = await prisma.storageBucket.create({
        data: { name: `keys-${crypto.randomBytes(4).toString('hex')}`, projectId, allowedExtensions: [], allowedMimeTypes: [] },
      })
      const stored = await new S3StorageService().uploadFile(bucket.id, { name, buffer: Buffer.from('x'), mimeType }, { projectId })
      expect(stored.path).toMatch(new RegExp(`^${projectId}/${bucket.id}`))
      expect(stored.path.slice(`${projectId}/${bucket.id}`.length)).toMatch(key)
    } finally {
      send.mockRestore()
    }
  }, 60_000)
})
