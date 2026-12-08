/**
 * Verifies POST /v1/{projectId}/storage/signed-upload enforces bucket rules
 * (allowedExtensions, allowedMimeTypes, blockExecutables, maxFileSizeBytes)
 * without requiring a live Postgres instance.
 */
import '@/tests/helpers/real-web-standard'

const mockBucketFindFirst = jest.fn()
const mockAssertQuotaAvailable = jest.fn().mockResolvedValue(undefined)

jest.mock('@/lib/db', () => ({
  prisma: {
    storageBucket: {
      findFirst: (...args: unknown[]) => mockBucketFindFirst(...args),
      create: jest.fn(),
    },
  },
}))

jest.mock('@/lib/api/v1/middleware', () => ({
  v1ApiMiddleware: jest.fn().mockResolvedValue({
    context: {
      projectId: 'proj-1',
      apiKeyId: 'key-1',
      keyType: 'public',
      serviceRole: true,
      permissions: ['read', 'write'],
      endUserId: null,
    },
  }),
  requirePermission: jest.fn().mockReturnValue(null),
  requireStorageWriter: jest.fn().mockReturnValue(null),
  requireUploadRule: jest.fn().mockResolvedValue(null),
  requireBucketCreator: jest.fn().mockReturnValue(null),
}))

jest.mock('@/lib/services/storageQuota', () => ({
  assertQuotaAvailable: (...args: unknown[]) => mockAssertQuotaAvailable(...args),
  QuotaExceededError: class QuotaExceededError extends Error {},
}))

jest.mock('@/lib/traffic/recorded-v1', () => ({
  recordedV1: (handler: unknown) => handler,
}))

jest.mock('@/lib/storage/file-names', () => ({
  keepFileNames: jest.fn(),
  storedFileName: jest.fn().mockResolvedValue('clip.mp4'),
}))

const BUCKETS: Record<string, any> = {
  'images-only': {
    id: 'b-img',
    name: 'images-only',
    projectId: 'proj-1',
    isPublic: false,
    accessPolicy: 'private',
    uploadPolicy: 'server_only',
    allowedExtensions: [],
    allowedMimeTypes: ['image/*'],
    blockExecutables: true,
    maxFileSizeBytes: BigInt(5 * 1024 * 1024),
  },
  'videos-only': {
    id: 'b-vid',
    name: 'videos-only',
    projectId: 'proj-1',
    isPublic: false,
    accessPolicy: 'private',
    uploadPolicy: 'server_only',
    allowedExtensions: [],
    allowedMimeTypes: ['video/*'],
    blockExecutables: true,
    maxFileSizeBytes: BigInt(500 * 1024 * 1024),
  },
  'default-rules': {
    id: 'b-def',
    name: 'default-rules',
    projectId: 'proj-1',
    isPublic: false,
    accessPolicy: 'private',
    uploadPolicy: 'server_only',
    allowedExtensions: ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.pdf', '.txt', '.csv'],
    allowedMimeTypes: ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf', 'text/plain', 'text/csv'],
    blockExecutables: true,
    maxFileSizeBytes: BigInt(10 * 1024 * 1024),
  },
}

async function callSignedUpload(body: Record<string, unknown>) {
  const { POST } = await import('@/app/api/v1/[projectId]/storage/signed-upload/route')
  const req: any = {
    method: 'POST',
    url: 'http://localhost:3000/api/v1/proj-1/storage/signed-upload',
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => body,
  }
  const res: any = await POST(req, { params: Promise.resolve({ projectId: 'proj-1' }) })
  return { status: res.status, body: await res.json() }
}

beforeEach(() => {
  process.env.STORAGE_DRIVER = 'local'
  mockBucketFindFirst.mockImplementation(({ where }: any) => Promise.resolve(BUCKETS[where.name] ?? null))
})

describe('signed-upload bucket rule enforcement', () => {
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
