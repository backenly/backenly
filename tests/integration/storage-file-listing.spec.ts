/**
 * A file listing lists stored files, by a real prefix, with a real total.
 *
 * Production audit (2026-12-05, S5), on GET /storage/files:
 *   - a signed upload that was never sent was listed, with a size and a link
 *     that did not work;
 *   - `prefix=d9a0` matched `qa-d9a0-signed.png`: prefix was a
 *     case-insensitive substring, with LIKE wildcards left live;
 *   - `offset=-1` answered 500;
 *   - `total` was the size of the page.
 * The console's listing and the agent's list_files listed unfinished uploads
 * too. Real routes, the real executor and the real test database.
 */
import '@/tests/helpers/real-web-standard'

process.env.STORAGE_DRIVER = 'local'
process.env.STORAGE_SECRET = 'file-listing-suite-secret-0123456789abcdef'

import crypto from 'crypto'
import { NextRequest } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { hashApiKey } from '@/server/lib/end-user-identity'

let ownerId: string
let projectId: string
let serviceKey: string
let publishableKey: string
let photosId: string
let mixedId: string

const STORED = ['d9a0/real.png', 'qa-d9a0-signed.png', 'D9A0/upper.png', 'a_b.png', 'axb.png', '100%.png', '100x.png', 'photos/one.png', 'photos/two.png', 'photos/three.png']
const IN_FLIGHT = { 'never-sent.png': 'pending', 'half-done.mp4': 'uploading', 'gave-up.mp4': 'aborted', 'lost-name.png': 'conflict' }

const mkKey = async (serviceRole: boolean) => {
  const raw = (serviceRole ? 'svc_' : 'proj_') + 'live_' + crypto.randomBytes(24).toString('hex')
  await prisma.apiKey.create({
    data: {
      name: serviceRole ? 'svc' : 'publishable', keyPrefix: raw.slice(0, 16), keyHash: hashApiKey(raw),
      permissions: serviceRole ? ['read', 'write', 'admin'] : ['read', 'write'], capabilities: [],
      userId: ownerId, projectId, keyType: 'public', scope: 'runtime', serviceRole, rateLimit: 1000,
    },
  })
  return raw
}

beforeAll(async () => {
  ownerId = (await prisma.user.create({ data: { email: `file-listing-${crypto.randomBytes(6).toString('hex')}@example.test`, password: 'not-a-real-hash', name: 'owner' } })).id
  projectId = (await prisma.project.create({ data: { name: 'file-listing', userId: ownerId } })).id
  photosId = (await prisma.storageBucket.create({ data: { name: 'photos', projectId, isPublic: true, accessPolicy: 'public_read' } })).id
  mixedId = (await prisma.storageBucket.create({ data: { name: 'mixed', projectId, isPublic: true, accessPolicy: 'public_read' } })).id
  serviceKey = await mkKey(true)
  publishableKey = await mkKey(false)
  const base = Date.now()
  let i = 0
  const row = (bucketId: string, name: string, extra: Record<string, unknown> = {}) => ({
    bucketId, projectId, name, path: `/nowhere/${crypto.randomUUID()}`, size: BigInt(70), mimeType: 'image/png', isPublic: true,
    createdAt: new Date(base - 1000 * i++), ...extra,
  })
  await prisma.storageFile.createMany({
    data: [
      ...STORED.map((name) => row(photosId, name)),
      // A file whose signed upload was confirmed carries status complete.
      row(photosId, 'confirmed.png', { metadata: { status: 'complete' } }),
      ...Object.entries(IN_FLIGHT).map(([name, status]) => row(photosId, name, { metadata: { status, uploadId: crypto.randomUUID() } })),
      ...Array.from({ length: 5 }, (_, n) => row(mixedId, `public-${n}.png`)),
      ...Array.from({ length: 7 }, (_, n) => row(mixedId, `private-${n}.png`, { isPublic: false })),
    ],
  })
}, 120_000)

afterAll(async () => {
  await prisma.storageFile.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.storageBucket.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.apiKey.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
}, 60_000)

const list = async (qs: string, key = serviceKey) => {
  const { GET } = await import('@/app/api/v1/[projectId]/storage/files/route')
  const res = await GET(new NextRequest(`http://test.local/api/v1/${projectId}/storage/files?${qs}`, { headers: { 'x-api-key': key } }), {
    params: Promise.resolve({ projectId }),
  })
  const body = await res.json()
  return { status: res.status, names: ((body.data ?? []) as Array<{ name: string }>).map((f) => f.name), meta: body.meta, body }
}

describe('GET /storage/files', () => {
  it('lists stored files and leaves out uploads that never finished', async () => {
    const { status, names, meta } = await list('bucket=photos')
    expect(status).toBe(200)
    expect(names.sort()).toEqual([...STORED, 'confirmed.png'].sort())
    expect(meta.total).toBe(STORED.length + 1)
  }, 60_000)

  it('reads prefix as the start of the name, exactly', async () => {
    expect((await list('bucket=photos&prefix=d9a0')).names).toEqual(['d9a0/real.png'])
    expect((await list('bucket=photos&prefix=D9A0')).names).toEqual(['D9A0/upper.png'])
    expect((await list('bucket=photos&prefix=photos/')).names.sort()).toEqual(['photos/one.png', 'photos/three.png', 'photos/two.png'])
  }, 60_000)

  it('takes the wildcards in a prefix literally', async () => {
    expect((await list('bucket=photos&prefix=a_')).names).toEqual(['a_b.png'])
    expect((await list(`bucket=photos&prefix=${encodeURIComponent('100%')}`)).names).toEqual(['100%.png'])
  }, 60_000)

  it.each([['offset=-1'], ['offset=1.5'], ['offset=abc'], ['limit=0'], ['limit=-5'], ['limit=abc']])('answers 400 to %s', async (qs) => {
    const { status, body } = await list(`bucket=photos&${qs}`)
    expect(status).toBe(400)
    expect(body.error?.code).toBe('VALIDATION_ERROR')
  }, 60_000)

  it('caps limit at 1000', async () => {
    expect((await list('bucket=photos&limit=5000')).meta.limit).toBe(1000)
  }, 60_000)

  it('answers the total across pages, and whether there are more', async () => {
    const first = await list('bucket=photos&limit=2')
    expect(first.names).toHaveLength(2)
    expect(first.meta).toEqual({ limit: 2, page: 0, total: STORED.length + 1, hasMore: true })
    const last = await list(`bucket=photos&limit=2&offset=${STORED.length - 1}`)
    expect(last.names).toHaveLength(2)
    expect(last.meta.hasMore).toBe(false)
  }, 60_000)

  it('fills a page, and counts, only the files the caller may read', async () => {
    // A publishable key reads the public files of a public_read bucket.
    const page = await list('bucket=mixed&limit=3', publishableKey)
    expect(page.names).toHaveLength(3)
    for (const name of page.names) expect(name).toMatch(/^public-/)
    expect(page.meta).toEqual({ limit: 3, page: 0, total: 5, hasMore: true })
    // The server sees all twelve.
    expect((await list('bucket=mixed&limit=3')).meta.total).toBe(12)
  }, 60_000)
})

describe('the console’s listing and the agent’s list_files', () => {
  it('the storage service lists and counts no unfinished upload', async () => {
    const { storageService } = await import('@/lib/services/storage')
    const files = await storageService.listFiles(photosId, projectId, { limit: 100 })
    expect(files.map((f) => f.name)).not.toEqual(expect.arrayContaining(['never-sent.png']))
    expect(await storageService.countFiles(photosId, projectId)).toBe(STORED.length + 1)
    // The console's search keeps matching any part of the name, any case, wildcards literal.
    expect((await storageService.listFiles(photosId, projectId, { search: 'D9A0' })).map((f) => f.name).sort()).toEqual(['D9A0/upper.png', 'd9a0/real.png', 'qa-d9a0-signed.png'])
    expect((await storageService.listFiles(photosId, projectId, { search: '_b' })).map((f) => f.name)).toEqual(['a_b.png'])
  }, 60_000)

  it('list_files leaves out unfinished uploads and takes a prefix literally', async () => {
    const { executeAction } = await import('@/lib/ai/minimal-executor')
    const all = await executeAction({ action: 'LIST_FILES', params: { bucketName: 'photos', limit: 100 } } as never, projectId)
    const allNames = ((all as { data?: { files?: Array<{ name: string }> } }).data?.files ?? []).map((f) => f.name)
    expect(allNames.length).toBe(STORED.length + 1)
    expect(allNames).not.toContain('never-sent.png')
    const wild = await executeAction({ action: 'LIST_FILES', params: { bucketName: 'photos', prefix: 'a_' } } as never, projectId)
    expect(((wild as { data?: { files?: Array<{ name: string }> } }).data?.files ?? []).map((f) => f.name)).toEqual(['a_b.png'])
  }, 60_000)
})

/**
 * Bucket counts leave unfinished uploads out too: a bucket holding eleven
 * stored files and four uploads that never finished said fifteen, in the
 * console's bucket list, the storage stats and the agent's list_buckets.
 */
describe('bucket counts', () => {
  const STORED_COUNT = STORED.length + 1
  it('count stored files only, in the bucket list, the bucket and project stats', async () => {
    const { storageService } = await import('@/lib/services/storage')
    const photos = (await storageService.listBuckets(projectId)).find((b) => b.name === 'photos')
    expect(photos?.fileCount).toBe(STORED_COUNT)
    expect(Number(photos?.totalSize)).toBe(STORED_COUNT * 70)
    const stats = await storageService.getBucketStats(photosId, projectId)
    expect(stats.fileCount).toBe(STORED_COUNT)
    const project = await storageService.getProjectStats(projectId)
    expect(project.totalFiles).toBe(STORED_COUNT + 12)
    expect(project.buckets.find((b) => b.name === 'photos')?.fileCount).toBe(STORED_COUNT)
  }, 60_000)

  it('the agent’s list_buckets says the same count', async () => {
    const { executeAction } = await import('@/lib/ai/minimal-executor')
    const r = await executeAction({ action: 'LIST_BUCKETS', params: {} } as never, projectId)
    expect((r as { message: string }).message).toContain(`**photos** — ${STORED_COUNT} files`)
  }, 60_000)
})

describe('metering, downloads, and automatic expiration of abandoned uploads (#596)', () => {
  it('excludes pending and abandoned uploads from measureFileBytes usage metering', async () => {
    const { measureFileBytes } = await import('@/lib/usage/file-storage')
    // photos has (STORED.length + 1) stored 70-byte files + 4 unfinished 70-byte rows;
    // mixed has 12 stored 70-byte files. Total stored = (11 + 12) * 70 = 1610 bytes.
    const measured = await measureFileBytes([projectId])
    expect(measured.get(projectId)).toBe(BigInt((STORED.length + 1 + 12) * 70))
  }, 60_000)

  it('returns 404 on metadata and download routes for unfinished uploads', async () => {
    const pendingRow = await prisma.storageFile.findFirstOrThrow({
      where: { projectId, bucketId: photosId, name: 'never-sent.png' },
      select: { id: true },
    })

    const { GET: getV1File } = await import('@/app/api/v1/[projectId]/storage/files/[fileId]/route')
    const v1Res = await getV1File(
      new NextRequest(`http://test.local/api/v1/${projectId}/storage/files/${pendingRow.id}`, { headers: { 'x-api-key': serviceKey } }),
      { params: Promise.resolve({ projectId, fileId: pendingRow.id }) },
    )
    expect(v1Res.status).toBe(404)

    const { GET: downloadFile } = await import('@/app/api/storage/files/[fileId]/download/route')
    const dlRes = await downloadFile(
      new NextRequest(`http://test.local/api/storage/files/${pendingRow.id}/download`),
      { params: Promise.resolve({ fileId: pendingRow.id }) },
    )
    expect(dlRes.status).toBe(404)
  }, 60_000)

  it('expires abandoned signed and multipart uploads automatically even in dry-run sweep mode', async () => {
    const { SIGNED_UPLOAD_CLAIM_MS, MULTIPART_UPLOAD_CLAIM_MS } = await import('@/lib/storage/object-claims')
    const { sweepRegionStorage, TERMINAL_UPLOAD_GRACE_MS } = await import('@/lib/storage/storage-lifecycle')
    const { serviceRegion } = await import('@/lib/data-plane/serving')
    const { POST: confirmUpload } = await import('@/app/api/v1/[projectId]/storage/confirm-upload/route')

    const now = Date.now()
    const stalePending = await prisma.storageFile.create({
      data: {
        bucketId: photosId,
        projectId,
        name: 'stale-pending.bin',
        path: `projects/${projectId}/buckets/photos/${crypto.randomUUID()}/stale-pending.bin`,
        size: BigInt(1024 * 1024 * 1024),
        createdAt: new Date(now - SIGNED_UPLOAD_CLAIM_MS - 60_000),
        metadata: { status: 'pending', uploadId: crypto.randomUUID() },
      },
    })
    const freshPending = await prisma.storageFile.create({
      data: {
        bucketId: photosId,
        projectId,
        name: 'fresh-pending.bin',
        path: `projects/${projectId}/buckets/photos/${crypto.randomUUID()}/fresh-pending.bin`,
        size: BigInt(1024),
        createdAt: new Date(now - 60_000),
        metadata: { status: 'pending', uploadId: crypto.randomUUID() },
      },
    })
    const staleMultipart = await prisma.storageFile.create({
      data: {
        bucketId: photosId,
        projectId,
        name: 'stale-multipart.bin',
        path: `projects/${projectId}/buckets/photos/${crypto.randomUUID()}/stale-multipart.bin`,
        size: BigInt(2 * 1024 * 1024),
        createdAt: new Date(now - MULTIPART_UPLOAD_CLAIM_MS - 60_000),
        metadata: { status: 'uploading', uploadId: crypto.randomUUID() },
      },
    })
    const staleAborted = await prisma.storageFile.create({
      data: {
        bucketId: photosId,
        projectId,
        name: 'stale-aborted.bin',
        path: `projects/${projectId}/buckets/photos/${crypto.randomUUID()}/stale-aborted.bin`,
        size: BigInt(512),
        createdAt: new Date(now - TERMINAL_UPLOAD_GRACE_MS - 60_000),
        metadata: { status: 'aborted', uploadId: crypto.randomUUID() },
      },
    })
    const oldComplete = await prisma.storageFile.create({
      data: {
        bucketId: photosId,
        projectId,
        name: 'old-complete.bin',
        path: `projects/${projectId}/buckets/photos/${crypto.randomUUID()}/old-complete.bin`,
        size: BigInt(512),
        createdAt: new Date(now - 30 * 24 * 60 * 60 * 1000),
        metadata: { status: 'complete' },
      },
    })

    const fakeS3 = {
      send: jest.fn().mockResolvedValue({ Contents: [], NextContinuationToken: undefined }),
    } as any

    const sweep = await sweepRegionStorage(serviceRegion(), { mode: 'dry-run', location: { client: fakeS3, bucket: 'test-bucket' } })
    expect(sweep).not.toBeNull()
    expect(sweep!.deletedIncomplete).toBeGreaterThanOrEqual(3)

    const refreshed = await prisma.storageFile.findMany({
      where: { id: { in: [stalePending.id, freshPending.id, staleMultipart.id, staleAborted.id, oldComplete.id] } },
      select: { id: true, deletedAt: true },
    })
    const byId = new Map(refreshed.map((r) => [r.id, r]))
    expect(byId.get(stalePending.id)?.deletedAt).not.toBeNull()
    expect(byId.get(staleMultipart.id)?.deletedAt).not.toBeNull()
    expect(byId.get(staleAborted.id)?.deletedAt).not.toBeNull()
    expect(byId.get(freshPending.id)?.deletedAt).toBeNull()
    expect(byId.get(oldComplete.id)?.deletedAt).toBeNull()

    // An expired pending upload can no longer be confirmed.
    const confirmRes = await confirmUpload(
      new NextRequest(`http://test.local/api/v1/${projectId}/storage/confirm-upload`, {
        method: 'POST',
        headers: { 'x-api-key': serviceKey, 'content-type': 'application/json' },
        body: JSON.stringify({ fileId: stalePending.id }),
      }),
      { params: Promise.resolve({ projectId }) },
    )
    expect(confirmRes.status).toBe(404)
  }, 60_000)
})
