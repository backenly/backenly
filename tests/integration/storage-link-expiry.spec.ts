/**
 * A link's expiresAt says when the link stops working.
 *
 * Production audit (2026-12-05, S13):
 *   - /storage/sign gave a public file, whose address never expires, an
 *     expiresAt (one time for the whole batch);
 *   - a file still flagged public in a bucket made private since got no
 *     expiresAt from GET /storage/files/{id}, though its link expires;
 *   - a CDN link asked for 10 seconds lasted 60, the CDN's floor, while the
 *     answer said 10.
 * Also: a presigned S3 link ends when the credentials that signed it expire,
 * which for a task role's temporary credentials can be before the expiry the
 * link names; the answer said the named time.
 *
 * Routes on the local driver against the test database; the S3 driver's
 * links are made with fake credentials and a generated CDN key, locally.
 */
import '@/tests/helpers/real-web-standard'

process.env.STORAGE_DRIVER = 'local'
process.env.STORAGE_SECRET = 'link-expiry-suite-secret-0123456789abcdef'

import crypto, { generateKeyPairSync } from 'crypto'
import { NextRequest } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { hashApiKey } from '@/server/lib/end-user-identity'

let ownerId: string
let projectId: string
let serviceKey: string
let publicFileId: string
let privateFileId: string
let flaggedFileId: string

beforeAll(async () => {
  ownerId = (await prisma.user.create({ data: { email: `link-expiry-${crypto.randomBytes(6).toString('hex')}@example.test`, password: 'not-a-real-hash', name: 'owner' } })).id
  projectId = (await prisma.project.create({ data: { name: 'link-expiry', userId: ownerId } })).id
  const pub = await prisma.storageBucket.create({ data: { name: 'public', projectId, isPublic: true, accessPolicy: 'public_read' } })
  const priv = await prisma.storageBucket.create({ data: { name: 'private', projectId, accessPolicy: 'private' } })
  const file = (bucketId: string, name: string, isPublic: boolean) =>
    prisma.storageFile.create({ data: { bucketId, projectId, name, path: `${projectId}/${bucketId}/${crypto.randomUUID()}.png`, size: BigInt(5), mimeType: 'image/png', isPublic } })
  publicFileId = (await file(pub.id, 'logo.png', true)).id
  privateFileId = (await file(priv.id, 'invoice.png', false)).id
  // Uploaded while the bucket was public, which has been made private since.
  flaggedFileId = (await file(priv.id, 'was-public.png', true)).id
  const raw = 'svc_' + 'live_' + crypto.randomBytes(24).toString('hex')
  await prisma.apiKey.create({
    data: {
      name: 'link-expiry', keyPrefix: raw.slice(0, 16), permissions: ['read', 'write', 'admin'],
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

const secondsFromNow = (iso: string) => (new Date(iso).getTime() - Date.now()) / 1000

const sign = async (body: unknown) => {
  const { POST } = await import('@/app/api/v1/[projectId]/storage/sign/route')
  const res = await POST(
    new NextRequest(`http://test.local/api/v1/${projectId}/storage/sign`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': serviceKey }, body: JSON.stringify(body) }),
    { params: Promise.resolve({ projectId }) },
  )
  expect(res.status).toBe(200)
  return (await res.json()).data as Array<{ fileId: string; signedUrl: string; expiresAt: string | null }>
}
const getOne = async (fileId: string, qs = '') => {
  const { GET } = await import('@/app/api/v1/[projectId]/storage/files/[fileId]/route')
  const res = await GET(new NextRequest(`http://test.local/api/v1/${projectId}/storage/files/${fileId}${qs}`, { headers: { 'x-api-key': serviceKey } }), {
    params: Promise.resolve({ projectId, fileId }),
  })
  expect(res.status).toBe(200)
  return (await res.json()).data as { url: string; expiresAt?: string }
}

describe('/storage/sign', () => {
  it('gives a public file no expiry, and each other link its own', async () => {
    const [pub, priv] = await sign({ fileIds: [publicFileId, privateFileId], expiresIn: 60 })
    expect(pub.fileId).toBe(publicFileId)
    expect(pub.expiresAt).toBeNull()
    expect(priv.expiresAt).not.toBeNull()
    expect(secondsFromNow(priv.expiresAt!)).toBeGreaterThan(55)
    expect(secondsFromNow(priv.expiresAt!)).toBeLessThanOrEqual(60)
  }, 60_000)
})

describe('GET /storage/files/{id}', () => {
  it('gives a file flagged public in a bucket made private the expiry of its link', async () => {
    const data = await getOne(flaggedFileId)
    expect(data.url).toContain('token=')
    expect(data.expiresAt).toBeDefined()
    expect(secondsFromNow(data.expiresAt!)).toBeGreaterThan(3590)
    expect(secondsFromNow(data.expiresAt!)).toBeLessThanOrEqual(3600)
  }, 60_000)

  it('gives a public file in a public bucket no expiry, as before', async () => {
    const data = await getOne(publicFileId)
    expect(data.url).not.toContain('token=')
    expect(data.expiresAt).toBeUndefined()
  }, 60_000)
})

describe('the S3 driver says when its links end', () => {
  const S3_ENV: Record<string, string> = {
    STORAGE_S3_BUCKET: 'link-expiry',
    STORAGE_S3_REGION: 'ap-south-1',
    STORAGE_S3_ACCESS_KEY: 'link-expiry-not-a-real-key',
    STORAGE_S3_SECRET_KEY: 'link-expiry-not-a-real-secret',
  }
  const CDN_ENV = ['STORAGE_CDN_URL', 'STORAGE_CDN_KEY_PAIR_ID', 'STORAGE_CDN_PRIVATE_KEY']
  const saved: Record<string, string | undefined> = {}
  beforeAll(() => {
    for (const k of [...Object.keys(S3_ENV), ...CDN_ENV, 'STORAGE_S3_ENDPOINT', 'NEXT_PUBLIC_APP_URL']) saved[k] = process.env[k]
    Object.assign(process.env, S3_ENV)
    for (const k of [...CDN_ENV, 'STORAGE_S3_ENDPOINT', 'NEXT_PUBLIC_APP_URL']) delete process.env[k]
  })
  afterAll(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  it('a signed CDN link asked for 10 seconds lasts 10 seconds, and says so', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    Object.assign(process.env, {
      STORAGE_CDN_URL: 'https://cdn.example.test',
      STORAGE_CDN_KEY_PAIR_ID: 'KTESTKEYPAIR',
      STORAGE_CDN_PRIVATE_KEY: privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(),
    })
    try {
      const { S3StorageService } = await import('@/lib/services/s3Storage')
      const link = await new S3StorageService().getFileLink(privateFileId, projectId, 10)
      const expires = Number(new URL(link.url).searchParams.get('Expires'))
      expect(link.expiresAt).not.toBeNull()
      expect(link.expiresAt!.getTime()).toBe(expires * 1000)
      expect(expires - Date.now() / 1000).toBeGreaterThan(8)
      expect(expires - Date.now() / 1000).toBeLessThanOrEqual(10)
    } finally {
      for (const k of CDN_ENV) delete process.env[k]
    }
  }, 60_000)

  it('a presigned link ends when the credentials that signed it expire, if that is sooner', async () => {
    const { S3StorageService } = await import('@/lib/services/s3Storage')
    const { getS3Client } = await import('@/lib/services/s3-config')
    const client = getS3Client()
    const config = client.config as unknown as { credentials: () => Promise<unknown> }
    const original = config.credentials
    const credentialsEnd = new Date(Date.now() + 30 * 60 * 1000)
    config.credentials = async () => ({ accessKeyId: 'ASIATEMPORARY', secretAccessKey: 'temporary-secret', sessionToken: 'temporary-token', expiration: credentialsEnd })
    try {
      const svc = new S3StorageService()
      const long = await svc.getFileLink(privateFileId, projectId, 7200)
      expect(new URL(long.url).searchParams.get('X-Amz-Expires')).toBe('7200')
      expect(long.expiresAt!.getTime()).toBe(credentialsEnd.getTime())
      const short = await svc.getFileLink(privateFileId, projectId, 60)
      expect((short.expiresAt!.getTime() - Date.now()) / 1000).toBeLessThanOrEqual(60)
    } finally {
      config.credentials = original
    }
  }, 60_000)
})
