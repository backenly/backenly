import '../helpers/real-web-standard'

import crypto from 'crypto'
import fsp from 'fs/promises'
import os from 'os'
import path from 'path'

const initialChunkRoot = process.env.CHUNK_TEMP_DIR || path.join(os.tmpdir(), 'backenly-chunks')

const mockFindFirst = jest.fn()
const mockIsS3Configured = jest.fn()
const mockS3Send = jest.fn()

jest.mock('@/lib/traffic/recorded-v1', () => ({
  recordedV1: (handler: any) => handler,
}))

jest.mock('@/lib/api/v1/middleware', () => ({
  v1ApiMiddleware: jest.fn(async (_req: any, params: { projectId: string }) => ({
    context: {
      projectId: params.projectId,
      permissions: ['read', 'write', 'admin'],
      apiKey: { id: 'key-1', serviceRole: true },
    },
  })),
  requirePermission: jest.fn(() => null),
  requireStorageWriter: jest.fn(() => null),
  requireUploadRule: jest.fn(async () => null),
  requireBucketCreator: jest.fn(() => null),
}))

jest.mock('@/lib/db', () => ({
  prisma: {
    storageFile: {
      findFirst: (...args: any[]) => mockFindFirst(...args),
    },
  },
}))

jest.mock('@/lib/services/s3-config', () => ({
  isS3Configured: () => mockIsS3Configured(),
  getS3Client: () => ({ send: (...args: any[]) => mockS3Send(...args) }),
  getS3Config: () => ({ bucket: 'test-bucket', region: 'us-east-1' }),
}))

jest.mock('@aws-sdk/client-s3', () => ({
  UploadPartCommand: class MockUploadPartCommand {
    input: any
    constructor(input: any) {
      this.input = input
    }
  },
}))

jest.mock('@/lib/storage/upload-access', () => ({
  decidedByPolicies: jest.fn(() => false),
  uploadsForCreatedBucket: jest.fn(),
}))

jest.mock('@/lib/storage/file-names', () => ({
  forgetFileNames: jest.fn(async () => {}),
  keepFileNames: jest.fn(async () => {}),
  storedFileName: jest.fn(),
  withFileName: jest.fn(async (_p: string, r: any) => r),
}))

import { NextRequest } from 'next/server'
import { PUT } from '@/app/api/v1/[projectId]/storage/upload-multipart/route'

describe('PUT /api/v1/[projectId]/storage/upload-multipart chunk routing (#1158)', () => {
  const savedEnv = { ...process.env }

  beforeEach(() => {
    jest.clearAllMocks()
    process.env = {
      ...savedEnv,
      STORAGE_DRIVER: 's3',
    }
    mockIsS3Configured.mockReturnValue(true)
    mockS3Send.mockResolvedValue({ ETag: '"etag-part-1"' })
  })

  afterAll(() => {
    process.env = savedEnv
  })

  it('writes chunks locally when session is a local fallback even if STORAGE_DRIVER=s3 and chunk < 5 MiB', async () => {
    const uploadId = crypto.randomUUID()
    const chunkDir = path.join(initialChunkRoot, uploadId)
    mockFindFirst.mockResolvedValue({
      id: 'file-local-1',
      projectId: 'proj-1',
      metadata: {
        uploadId,
        chunkDir,
        status: 'uploading',
      },
      bucket: {
        id: 'bucket-1',
        name: 'docs',
        accessPolicy: 'private',
        uploadPolicy: 'server_only',
        overwriteStrategy: 'fail',
        maxFileSizeBytes: null,
      },
    })

    try {
      const payload = Buffer.from('small-local-chunk-bytes')
      const req = new NextRequest(
        `https://app.backenly.test/api/v1/proj-1/storage/upload-multipart?uploadId=${uploadId}&partNumber=1&totalParts=2`,
        {
          method: 'PUT',
          body: payload,
        }
      )

      const res = await PUT(req, { params: Promise.resolve({ projectId: 'proj-1' }) })
      const body = await res.json()

      expect(res.status).toBe(200)
      expect(body.data).toMatchObject({ partNumber: 1, uploaded: payload.length })
      expect(mockS3Send).not.toHaveBeenCalled()

      const written = await fsp.readFile(path.join(chunkDir, 'part_00001'))
      expect(written.equals(payload)).toBe(true)
    } finally {
      await fsp.rm(chunkDir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('routes S3-initiated sessions (with s3UploadId and s3Key) through S3 UploadPartCommand', async () => {
    const uploadId = crypto.randomUUID()
    mockFindFirst.mockResolvedValue({
      id: 'file-s3-1',
      projectId: 'proj-1',
      metadata: {
        uploadId,
        s3UploadId: 'aws-upload-id-123',
        s3Key: `projects/proj-1/buckets/docs/${uploadId}/video.mp4`,
        status: 'uploading',
      },
      bucket: {
        id: 'bucket-1',
        name: 'docs',
        accessPolicy: 'private',
        uploadPolicy: 'server_only',
        overwriteStrategy: 'fail',
        maxFileSizeBytes: null,
      },
    })

    // Non-final part (partNumber=1, totalParts=2) under 5 MiB must still hit the S3 validation rule
    const smallReq = new NextRequest(
      `https://app.backenly.test/api/v1/proj-1/storage/upload-multipart?uploadId=${uploadId}&partNumber=1&totalParts=2`,
      {
        method: 'PUT',
        body: Buffer.from('too-small-for-s3'),
      }
    )
    const smallRes = await PUT(smallReq, { params: Promise.resolve({ projectId: 'proj-1' }) })
    expect(smallRes.status).toBe(400)
    expect(mockS3Send).not.toHaveBeenCalled()

    // Final part (partNumber=2, totalParts=2) uses S3 UploadPartCommand
    const finalPayload = Buffer.from('final-s3-part')
    const finalReq = new NextRequest(
      `https://app.backenly.test/api/v1/proj-1/storage/upload-multipart?uploadId=${uploadId}&partNumber=2&totalParts=2`,
      {
        method: 'PUT',
        body: finalPayload,
      }
    )
    const finalRes = await PUT(finalReq, { params: Promise.resolve({ projectId: 'proj-1' }) })
    const finalBody = await finalRes.json()

    expect(finalRes.status).toBe(200)
    expect(finalBody.data).toMatchObject({ partNumber: 2, etag: '"etag-part-1"', uploaded: finalPayload.length })
    expect(mockS3Send).toHaveBeenCalledTimes(1)
    expect(mockS3Send.mock.calls[0][0].input).toMatchObject({
      Bucket: 'test-bucket',
      Key: `projects/proj-1/buckets/docs/${uploadId}/video.mp4`,
      UploadId: 'aws-upload-id-123',
      PartNumber: 2,
    })
  })
})
