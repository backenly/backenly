export const dynamic = 'force-dynamic'

import { NextRequest } from 'next/server'
import { v1ApiMiddleware, requirePermission, requireStorageWriter, requireUploadRule, requireBucketCreator } from '@/lib/api/v1/middleware'
import { uploadsForCreatedBucket } from '@/lib/storage/upload-access'
import { createErrorResponse, createSuccessResponse, ErrorCodes } from '@/lib/api/v1/errors'
import { prisma } from '@/lib/db'
import { assertQuotaAvailable, QuotaExceededError } from '@/lib/services/storageQuota'
import { getS3Client, getS3Config, isS3Configured } from '@/lib/services/s3-config'
import crypto from 'crypto'
import { recordedV1 } from '@/lib/traffic/recorded-v1'
import { clampIsPublic } from '@/lib/storage/access-policy'
import { apiUploader } from '@/lib/storage/uploader'
import { keepFileNames, storedFileName } from '@/lib/storage/file-names'
import { createClaimedRow, directMustNotOverwrite, exactObjectName, fileExistsError, nameHeld } from '@/lib/storage/object-claims'
import { objectName, storageKeyName } from '@/lib/storage/object-name'
import { isUploadRejected, inferredMimeForExtension } from '@/lib/storage/upload-policy'
import { assertBucketAccepts, uploadRefusalCode } from '@/lib/storage/file-rules'

/** A SHA-256 as S3 takes it in x-amz-checksum-sha256: 32 bytes, base64. */
const SHA256_BASE64 = /^[A-Za-z0-9+/]{43}=$/

const ALLOWED_VIDEO_TYPES = new Set([
  'video/mp4', 'video/webm', 'video/ogg', 'video/quicktime',
  'video/x-msvideo', 'video/x-matroska', 'video/3gpp',
])
const ALLOWED_IMAGE_TYPES = new Set([
  'image/jpeg', 'image/png', 'image/gif', 'image/webp',
  'image/svg+xml', 'image/avif',
])
const ALLOWED_AUDIO_TYPES = new Set([
  'audio/mpeg', 'audio/ogg', 'audio/wav', 'audio/flac',
  'audio/aac', 'audio/webm',
])
const MAX_SIGNED_UPLOAD_BYTES = parseInt(
  process.env.STORAGE_SIGNED_MAX_BYTES || String(2 * 1024 * 1024 * 1024), // 2 GB default
  10
)
const SIGNED_URL_TTL_SECONDS = parseInt(
  process.env.STORAGE_SIGNED_URL_TTL || '900', // 15 minutes default
  10
)

/**
 * POST /v1/{projectId}/storage/signed-upload
 *
 * Generate a pre-signed URL for a direct client-to-storage upload.
 * Best for large files (videos, 3D assets) that would be impractical
 * to stream through the application server.
 *
 * When STORAGE_DRIVER=s3: returns a real AWS S3 pre-signed PUT URL so the
 * client uploads directly to S3 — the server is not in the upload path.
 *
 * When STORAGE_DRIVER=local (development): returns a one-time upload token
 * that can be used with POST /v1/{projectId}/storage/upload.
 *
 * Body: {
 *   filename: string,        // e.g. "clip_001.mp4"
 *   contentType: string,     // MIME type, e.g. "video/mp4"
 *   contentLength: number,   // file size in bytes
 *   bucket?: string,         // default: "videos". It must exist, unless the call
 *                            // comes from a service-role key, which creates it.
 *   path?: string,           // optional folder inside the bucket: the file's name is
 *                            // path + "/" + filename, kept as given (lib/storage/object-name.ts)
 *   isPublic?: boolean,      // default: the bucket's access policy
 *   exact?: boolean,         // the file's name is exactly path + "/" + filename, claimed
 *                            // now: 409 FILE_EXISTS if another file holds it or is being
 *                            // uploaded to it (lib/storage/object-claims.ts)
 *   checksumSha256?: string, // base64 SHA-256 of the bytes; S3 refuses a PUT whose bytes
 *                            // differ, and it is recorded with the file
 * }
 *
 * Response: {
 *   uploadUrl: string,       // PUT to this URL directly from the client
 *   fileId: string,          // record created in DB — use to track the upload
 *   fields?: object,         // S3 POST policy fields (only for POST-policy uploads)
 *   expiresAt: string,       // ISO timestamp when the URL expires
 *   method: 'PUT' | 'POST',
 *   maxBytes: number,
 *   headers?: object,        // headers the PUT must send (Content-Type, the checksum)
 * }
 */
async function handlePOST(request: NextRequest, props: { params: Promise<{ projectId: string }> }) {
  const params = await props.params;
  try {
    const middleware = await v1ApiMiddleware(request, params)
    if (middleware.response) return middleware.response

    const { context } = middleware

    const permCheck = requirePermission(context, ['write', 'admin'])
    if (permCheck) return permCheck
    const writerCheck = requireStorageWriter(context)
    if (writerCheck) return writerCheck

    // ── Parse & validate body ─────────────────────────────────────────────
    let body: any
    try {
      body = await request.json()
    } catch {
      return createErrorResponse(ErrorCodes.BAD_REQUEST, 'Request body must be JSON', 400)
    }

    const { filename, contentType, contentLength, bucket: bucketName = 'videos', path: pathPrefix = '' } = body
    const exact = body.exact === true
    const checksumSha256: string | null = typeof body.checksumSha256 === 'string' ? body.checksumSha256.trim() : null
    if (checksumSha256 !== null && !SHA256_BASE64.test(checksumSha256)) {
      return createErrorResponse(ErrorCodes.BAD_REQUEST, '"checksumSha256" must be the base64 SHA-256 of the file (44 characters).', 400)
    }
    const requestedPublic = body.isPublic === undefined || body.isPublic === null ? undefined : body.isPublic === true || body.isPublic === 'true'

    if (!filename || typeof filename !== 'string') {
      return createErrorResponse(ErrorCodes.BAD_REQUEST, '"filename" is required', 400)
    }
    if (!contentType || typeof contentType !== 'string') {
      return createErrorResponse(ErrorCodes.BAD_REQUEST, '"contentType" is required', 400)
    }
    // A whole number of bytes: the bucket's size check below takes it as a
    // BigInt, which throws on 1.5, and S3 signs it as the PUT's Content-Length.
    if (typeof contentLength !== 'number' || !Number.isSafeInteger(contentLength) || contentLength <= 0) {
      return createErrorResponse(ErrorCodes.BAD_REQUEST, '"contentLength" must be a positive whole number of bytes', 400)
    }
    if (contentLength > MAX_SIGNED_UPLOAD_BYTES) {
      const limitGB = (MAX_SIGNED_UPLOAD_BYTES / (1024 ** 3)).toFixed(1)
      return createErrorResponse(
        ErrorCodes.BAD_REQUEST,
        `File size (${(contentLength / (1024 ** 2)).toFixed(0)} MB) exceeds the maximum allowed size of ${limitGB} GB.`,
        400
      )
    }

    const isAllowedType =
      ALLOWED_VIDEO_TYPES.has(contentType) ||
      ALLOWED_IMAGE_TYPES.has(contentType) ||
      ALLOWED_AUDIO_TYPES.has(contentType) ||
      contentType === 'application/octet-stream'
    if (!isAllowedType) {
      return createErrorResponse(
        ErrorCodes.BAD_REQUEST,
        `Content type "${contentType}" is not supported for signed upload. Use /storage/upload for other file types.`,
        400
      )
    }

    // ── Per-project storage quota check ──────────────────────────────────
    try {
      await assertQuotaAvailable(context.projectId, contentLength)
    } catch (err) {
      if (err instanceof QuotaExceededError) {
        return createErrorResponse(ErrorCodes.FORBIDDEN, err.message, 413)
      }
      throw err
    }

    // ── Resolve / auto-create bucket ──────────────────────────────────────
    let bucketRecord = await prisma.storageBucket.findFirst({
      where: { projectId: context.projectId, name: bucketName },
    })
    if (!bucketRecord) {
      // Only the app's server creates a bucket by uploading into it; anyone
      // else is told to create it first (lib/storage/upload-access.ts).
      const creatorCheck = requireBucketCreator(context, bucketName)
      if (creatorCheck) return creatorCheck
      // history: provisioned by the first upload, on the data plane, which never waits for the change lock
      // An upload never opens a bucket: one it creates is private until its
      // owner sets the access policy. Labelling it public from one file's flag
      // left isPublic and accessPolicy disagreeing.
      bucketRecord = await prisma.storageBucket.create({
        data: {
          name: bucketName,
          projectId: context.projectId,
          isPublic: false,
          // Who may upload into it: the server alone, as for any bucket made
          // without saying, except the SDK's `default`.
          uploadPolicy: uploadsForCreatedBucket(bucketName),
        },
      })
    }
    // The file's name in the bucket: the folder and file name as given,
    // path + "/" + filename, checked rather than rewritten, as the form
    // upload keeps it (lib/storage/object-name.ts). Exact names keep their
    // stricter rule. The name used to be the file name alone with every other
    // character replaced by "_", so `qa/u1` + `my photo é.png` was stored as
    // `my_photo__.png`.
    const prefix = typeof pathPrefix === 'string' ? pathPrefix.replace(/^\/+|\/+$/g, '') : ''
    const asked = prefix ? `${prefix}/${filename}` : filename
    const checked = exact ? exactObjectName(asked) : objectName(asked)
    // The bucket says who may upload into it, before anything is signed.
    const uploadRuleCheck = await requireUploadRule(
      context,
      bucketRecord,
      typeof checked === 'string' ? { name: checked, size: contentLength, mimeType: contentType, checksumSha256 } : null,
    )
    if (uploadRuleCheck) return uploadRuleCheck

    // Enforce the bucket's per-file size limit and allowed file types before signing.
    const requestedBytes = BigInt(contentLength)
    if (bucketRecord.maxFileSizeBytes && requestedBytes > bucketRecord.maxFileSizeBytes) {
      const mb = (b: bigint) => (Number(b) / (1024 * 1024)).toFixed(2)
      return createErrorResponse(
        ErrorCodes.FILE_TOO_LARGE,
        `File size (${mb(requestedBytes)}MB) exceeds bucket's maximum allowed size (${mb(bucketRecord.maxFileSizeBytes)}MB)`,
        413,
        { reason: 'FILE_TOO_LARGE' },
      )
    }
    const effectiveMimeType =
      contentType === 'application/octet-stream'
        ? (inferredMimeForExtension(filename) ?? contentType)
        : contentType
    try {
      assertBucketAccepts(bucketRecord, { name: filename, mimeType: effectiveMimeType })
    } catch (err: any) {
      if (isUploadRejected(err)) {
        return createErrorResponse(uploadRefusalCode(err), err.message, err.status, { reason: err.code })
      }
      throw err
    }

    const effectiveMaxBytes = bucketRecord.maxFileSizeBytes
      ? Math.min(MAX_SIGNED_UPLOAD_BYTES, Number(bucketRecord.maxFileSizeBytes))
      : MAX_SIGNED_UPLOAD_BYTES
    // The file follows its bucket unless the upload says otherwise, and never
    // past it (lib/storage/access-policy.ts).
    const isPublic = clampIsPublic(requestedPublic, bucketRecord.accessPolicy)

    // ── Build storage path ────────────────────────────────────────────────
    const uploadId = crypto.randomUUID()
    if (typeof checked !== 'string') {
      return createErrorResponse(ErrorCodes.BAD_REQUEST, checked.message, 400, { reason: checked.code })
    }
    const objectNameInBucket = checked
    // An exact upload, or a bucket that refuses overwrites, claims its name
    // now, so a second signer for it is refused before anything is sent.
    const noOverwrite = directMustNotOverwrite(bucketRecord, exact)
    // The key under the bucket: unique by its upload id, ending in the file
    // name cleaned to what a key carries. The folders stay in the name, not in
    // the key. The path is recorded on the platform row, so a regional
    // project's file name appears in it only as a stand-in
    // (lib/storage/file-names.ts).
    const storagePath = [uploadId, await storedFileName(context.projectId, storageKeyName(objectNameInBucket))].join('/')

    const expiresAt = new Date(Date.now() + SIGNED_URL_TTL_SECONDS * 1000)

    // ── S3 pre-signed URL (production path) ───────────────────────────────
    if (process.env.STORAGE_DRIVER === 's3' && isS3Configured()) {
      try {
        const { PutObjectCommand } = await import('@aws-sdk/client-s3')
        const { getSignedUrl } = await import('@aws-sdk/s3-request-presigner')

        // Shared client + config — correct region for Backblaze/AWS (see s3-config.ts).
        const s3Client = getS3Client()
        const { bucket: s3Bucket } = getS3Config()

        const s3Key = `projects/${context.projectId}/buckets/${bucketName}/${storagePath}`
        const command = new PutObjectCommand({
          Bucket: s3Bucket,
          Key: s3Key,
          ContentType: contentType,
          ContentLength: contentLength,
          // Signed in: S3 refuses a PUT whose bytes do not have this SHA-256.
          ...(checksumSha256 ? { ChecksumSHA256: checksumSha256 } : {}),
          Metadata: {
            projectId: context.projectId,
            bucketId: bucketRecord.id,
            uploadId,
          },
        })

        // The checksum stays a header the PUT must send, so S3 checks the bytes against it.
        const uploadUrl = await getSignedUrl(s3Client, command, {
          expiresIn: SIGNED_URL_TTL_SECONDS,
          ...(checksumSha256 ? { unhoistableHeaders: new Set(['x-amz-checksum-sha256']) } : {}),
        })

        // Create a pending file record in DB so we can track the upload.
        //
        // CRITICAL: `path` MUST equal the S3 object key the client PUTs to.
        // The download layer (S3StorageService.getFile / getFileUrl) uses
        // `path` verbatim as the S3 Key. Previously we stored the shorter
        // `storagePath` (missing the `projects/{pid}/buckets/{bucket}/` prefix),
        // so every signed upload resolved to a non-existent key → NoSuchKey →
        // undownloadable. The real download URL is minted at confirm-upload
        // time via getFileUrl, so we no longer store a bogus amazonaws.com URL.
        const fileId = crypto.randomUUID()
        const stored = await keepFileNames(context.projectId, fileId, { name: objectNameInBucket, originalName: '' })
        const createRow = (db: Pick<typeof prisma, 'storageFile'>) => db.storageFile.create({
          data: {
            id: fileId,
            bucketId: bucketRecord.id,
            projectId: context.projectId,
            name: stored.name,
            path: s3Key,
            size: BigInt(contentLength),
            mimeType: contentType,
            isPublic,
            // Who is sending it (lib/storage/uploader.ts): the signed-in end
            // user, else the key. The end user is the uploader owner_only
            // buckets compare against, as with the form upload.
            uploadedBy: context.endUserId ?? null,
            metadata: {
              uploadId,
              status: 'pending',
              s3Key,
              uploader: { ...apiUploader(context) },
              ...(exact ? { exact: true } : {}),
              ...(checksumSha256 ? { checksumSha256 } : {}),
            },
          },
        })
        let fileRecord: Awaited<ReturnType<typeof createRow>>
        try {
          fileRecord = noOverwrite
            ? await createClaimedRow(bucketRecord.id, stored.name, objectNameInBucket, (tx) => createRow(tx))
            : await createRow(prisma)
        } catch (claimErr) {
          if (isUploadRejected(claimErr)) return createErrorResponse(ErrorCodes.CONFLICT, claimErr.message, 409)
          throw claimErr
        }

        return createSuccessResponse({
          uploadUrl,
          fileId: fileRecord.id,
          expiresAt: expiresAt.toISOString(),
          method: 'PUT',
          maxBytes: effectiveMaxBytes,
          storagePath,
          name: objectNameInBucket,
          headers: { 'Content-Type': contentType, ...(checksumSha256 ? { 'x-amz-checksum-sha256': checksumSha256 } : {}) },
          instructions: 'PUT the file directly to uploadUrl with the headers listed in "headers". No authentication header needed. Then call POST /storage/confirm-upload with the fileId.',
        })
      } catch (s3Err: any) {
        console.error('[SignedUpload] S3 pre-sign error:', s3Err)
        // Fall through to local token fallback
      }
    }

    // ── Local / development fallback ──────────────────────────────────────
    // Issue a one-time token that the client uses with POST /storage/upload.
    // This is NOT production-grade for large files but works in dev/staging.
    // A name that must not be written over is refused now when it is taken;
    // the upload then claims it under its lock (POST /storage/upload, exact).
    if (noOverwrite && (await nameHeld(prisma, bucketRecord.id, await storedFileName(context.projectId, objectNameInBucket)))) {
      return createErrorResponse(ErrorCodes.CONFLICT, fileExistsError(objectNameInBucket).message, 409)
    }
    const oneTimeToken = crypto.randomBytes(32).toString('hex')
    const tokenExpiry = expiresAt.toISOString()

    // No pending StorageFile row here. Nothing ever consumed one — the
    // fallback upload goes through POST /storage/upload, which creates the
    // real row itself — so the row this used to create stayed active
    // forever: a phantom object in every listing and count, at a path no
    // reader could serve.

    const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000'

    return createSuccessResponse({
      uploadUrl: `${appUrl}/api/v1/${context.projectId}/storage/upload`,
      uploadToken: oneTimeToken,
      fileId: uploadId,
      expiresAt: tokenExpiry,
      method: 'POST',
      maxBytes: effectiveMaxBytes,
      storagePath,
      name: objectNameInBucket,
      // What the upload sends with it: the file's name, exact when it must not
      // be written over, whether it is public, and the checksum it was signed with.
      fields: {
        bucket: bucketName,
        path: objectNameInBucket,
        ...(exact ? { exact: 'true' } : {}),
        isPublic: String(isPublic),
        ...(checksumSha256 ? { checksumSha256 } : {}),
      },
      note: process.env.STORAGE_DRIVER !== 's3'
        ? 'Development mode: upload via POST /storage/upload with this token. Configure STORAGE_DRIVER=s3 for production direct-to-S3 uploads.'
        : 'S3 credentials not configured — see STORAGE_S3_BUCKET, STORAGE_S3_REGION, STORAGE_S3_ENDPOINT env vars.',
    })
  } catch (error: any) {
    console.error('[SignedUpload] Error:', error)
    return createErrorResponse(ErrorCodes.INTERNAL_ERROR, 'Failed to generate signed upload URL', 500)
  }
}

export const POST = recordedV1(handlePOST)
