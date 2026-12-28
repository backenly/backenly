export const dynamic = 'force-dynamic'

import { NextRequest } from 'next/server'
import { v1ApiMiddleware, requirePermission, requireStorageWriter, requireUploadRule } from '@/lib/api/v1/middleware'
import { createErrorResponse, createSuccessResponse, ErrorCodes } from '@/lib/api/v1/errors'
import { prisma } from '@/lib/db'
import { assertQuotaAvailable, incrementStorageUsed, QuotaExceededError } from '@/lib/services/storageQuota'
import { storageService } from '@/lib/services/storage'
import { recordedV1 } from '@/lib/traffic/recorded-v1'
import { getS3Client, getS3Config, isS3Configured } from '@/lib/services/s3-config'
import { NOT_COMPLETE, confirmClaim, fileExistsError, directMustNotOverwrite } from '@/lib/storage/object-claims'
import { decidedByPolicies } from '@/lib/storage/upload-access'
import { assertBucketAccepts, MAX_RULE_FILE_BYTES, uploadRefusalCode } from '@/lib/storage/file-rules'
import { inferredMimeForExtension, isUploadRejected } from '@/lib/storage/upload-policy'
import { linkAfterUpload } from '@/lib/storage/sql-policies'
import { recordStorageObject } from '@/lib/storage/object-metadata'
import { withFileName } from '@/lib/storage/file-names'

function isS3ObjectKey(s3Key: string | null): s3Key is string {
  return Boolean(s3Key && process.env.STORAGE_DRIVER === 's3' && isS3Configured())
}

async function deleteS3Object(s3Key: string | null): Promise<void> {
  if (!isS3ObjectKey(s3Key)) return
  const { DeleteObjectCommand } = await import('@aws-sdk/client-s3')
  await getS3Client()
    .send(new DeleteObjectCommand({ Bucket: getS3Config().bucket, Key: s3Key }))
    .catch((err: any) => console.warn('[ConfirmUpload] Could not remove the object of a refused upload:', err?.message))
}

/**
 * Retire a refused upload and remove its object. The row is claimed first, and
 * only while it is not complete: a second confirm of the same upload can be
 * refused for the space the first one just took, and must not delete the file
 * the first one stored. False when there was nothing left to retire.
 */
async function rejectUploadedObject(
  fileRecord: { id: string; metadata: unknown },
  s3Key: string | null,
  status: 'failed' | 'conflict',
): Promise<boolean> {
  const meta = (fileRecord.metadata && typeof fileRecord.metadata === 'object' ? fileRecord.metadata : {}) as Record<string, unknown>
  const retired = await prisma.storageFile.updateMany({
    where: { id: fileRecord.id, deletedAt: null, ...NOT_COMPLETE },
    data: { deletedAt: new Date(), metadata: { ...meta, status } },
  })
  if (retired.count === 0) return false
  await deleteS3Object(s3Key)
  return true
}

function enforceSignedSizeLimit(sizeBytes: bigint, maxFileSizeBytes: bigint | null | undefined) {
  const mb = (b: bigint) => (Number(b) / (1024 * 1024)).toFixed(2)
  if (sizeBytes > MAX_RULE_FILE_BYTES) {
    return createErrorResponse(
      ErrorCodes.FILE_TOO_LARGE,
      `File size (${mb(sizeBytes)}MB) exceeds the ${mb(MAX_RULE_FILE_BYTES)}MB limit for a signed upload.`,
      413,
      { reason: 'FILE_TOO_LARGE' },
    )
  }
  if (maxFileSizeBytes && sizeBytes > maxFileSizeBytes) {
    return createErrorResponse(
      ErrorCodes.FILE_TOO_LARGE,
      `File size (${mb(sizeBytes)}MB) exceeds bucket's maximum allowed size (${mb(maxFileSizeBytes)}MB)`,
      413,
      { reason: 'FILE_TOO_LARGE' },
    )
  }
  return null
}

/**
 * POST /v1/{projectId}/storage/confirm-upload
 *
 * Confirms that a direct-to-S3 (pre-signed URL) upload has completed.
 * The client calls this endpoint after PUT-ing the file to S3 so the server can:
 *   1. Check the object is there, and record its size, ETag and SHA-256
 *      (when the upload sent one) from S3 itself
 *   2. Check a name that must not be written over is still this upload's
 *      (lib/storage/object-claims.ts): an upload that outlived its claim, and
 *      found the name taken, is refused (409 FILE_EXISTS) and its object removed
 *   3. Mark the StorageFile record status from 'pending' → 'complete', and write
 *      its record in the project's own database when the project keeps one
 *      (lib/storage/object-metadata.ts)
 *   4. Increment the project's storage quota usage
 *
 * Required because the server is NOT in the S3 upload path — it only issues
 * the pre-signed URL, then the client uploads directly to S3.  Without this
 * step, storage usage tracking would be inaccurate and the file stays 'pending'.
 *
 * Body: { fileId: string }
 *
 * Response: { id, name, path, url, size, status: 'complete' }: `name` is the file's
 * name in its bucket, `path` its storage key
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

    let fileId: string | undefined
    try {
      const body = await request.json()
      fileId = typeof body?.fileId === 'string' ? body.fileId.trim() : undefined
    } catch {
      return createErrorResponse(ErrorCodes.BAD_REQUEST, 'Request body must be JSON with a "fileId" field.', 400)
    }

    if (!fileId) {
      return createErrorResponse(ErrorCodes.BAD_REQUEST, '"fileId" is required', 400)
    }

    const fileRecord = await prisma.storageFile.findFirst({
      where: { id: fileId, projectId: context.projectId, deletedAt: null },
      include: {
        bucket: {
          select: {
            id: true,
            name: true,
            accessPolicy: true,
            uploadPolicy: true,
            overwriteStrategy: true,
            maxFileSizeBytes: true,
            allowedMimeTypes: true,
            allowedExtensions: true,
            blockExecutables: true,
          },
        },
      },
    })

    if (!fileRecord) {
      return createErrorResponse(ErrorCodes.NOT_FOUND, 'File record not found', 404)
    }
    // Confirming is the last step of an upload, and it answers with the file's
    // link, so it is for the end user who started the upload, or for a server
    // holding a service-role key, as every step of a multipart upload is.
    if (!context.apiKey.serviceRole && fileRecord.uploadedBy !== context.endUserId) {
      return createErrorResponse(
        ErrorCodes.FORBIDDEN,
        'Only the end user who started this upload, or a server-side service key, may confirm it.',
        403,
      )
    }

    const meta: any = fileRecord.metadata || {}

    // Mint the real, resolvable download URL. `path` now equals the S3 object
    // key, so getFileUrl presigns (or returns the public CDN URL for) the exact
    // object the client just PUT. Falls back to any previously stored url.
    let url: string | null = meta.url ?? null
    try {
      url = await storageService.getFileUrl(fileRecord.id, context.projectId)
    } catch (err: any) {
      console.warn('[ConfirmUpload] Could not generate file URL:', err?.message)
    }

    // The file's name in its bucket, read from the region for a regional project.
    const name = (await withFileName(context.projectId, { id: fileRecord.id, name: fileRecord.name })).name

    // If already confirmed, return current state (idempotent)
    if (meta.status === 'complete') {
      return createSuccessResponse({
        id: fileRecord.id,
        name,
        path: fileRecord.path,
        url: await linkAfterUpload(context.projectId, fileRecord.bucket, context, fileRecord.id, url),
        size: Number(fileRecord.size),
        status: 'complete',
      })
    }

    // Confirming puts the file in its bucket, so the bucket's rule as it is now
    // decides who may: a bucket changed to server_only since the upload began
    // takes it only from a service-role key, and policies are asked again, so a
    // reservation that ran out or a session that ended meanwhile is refused. One
    // already confirmed is answered above, as it was.
    const uploading = {
      name,
      size: fileRecord.size,
      mimeType: fileRecord.mimeType,
      checksumSha256: typeof meta.checksumSha256 === 'string' ? meta.checksumSha256 : null,
    }
    const uploadRuleCheck = await requireUploadRule(context, fileRecord.bucket, uploading)
    if (uploadRuleCheck) return uploadRuleCheck

    // The answer when another call settled this upload first: the stored file,
    // or not found when it was refused or deleted.
    const settledAnswer = async () => {
      const latest = await prisma.storageFile.findFirst({
        where: { id: fileRecord.id, deletedAt: null },
        select: { size: true, metadata: true },
      })
      if ((latest?.metadata as { status?: string } | null)?.status !== 'complete') {
        return createErrorResponse(ErrorCodes.NOT_FOUND, 'File record not found', 404)
      }
      return createSuccessResponse({
        id: fileRecord.id,
        name,
        path: fileRecord.path,
        url: await linkAfterUpload(context.projectId, fileRecord.bucket, context, fileRecord.id, url),
        size: Number(latest!.size),
        status: 'complete',
      })
    }

    // What S3 itself has at the key: the object must be there, and its size,
    // ETag and SHA-256 are recorded from it, not from what the signer was told.
    let size = fileRecord.size
    let etag: string | null = null
    let checksumSha256: string | null = typeof meta.checksumSha256 === 'string' ? meta.checksumSha256 : null
    let mimeType = fileRecord.mimeType
    const byPolicies = decidedByPolicies(fileRecord.bucket.uploadPolicy)
    const s3Key = typeof meta.s3Key === 'string' ? meta.s3Key : null
    const hasS3Object = isS3ObjectKey(s3Key)
    if (hasS3Object) {
      try {
        const { HeadObjectCommand } = await import('@aws-sdk/client-s3')
        const head = await getS3Client().send(
          new HeadObjectCommand({ Bucket: getS3Config().bucket, Key: s3Key, ChecksumMode: 'ENABLED' }),
        )
        if (typeof head.ContentLength !== 'number') {
          return createErrorResponse(ErrorCodes.SERVICE_UNAVAILABLE, 'The file could not be read back just now, so it was not confirmed. Try again.', 503)
        }
        size = BigInt(head.ContentLength)
        etag = head.ETag ?? null
        checksumSha256 = head.ChecksumSHA256 ?? checksumSha256
        // The link does not hold the PUT to a type; read what S3 actually received
        // so bucket file-type rules, policies, and metadata check and record it.
        const headContentType = head.ContentType ? head.ContentType.split(';')[0].trim() : ''
        if (headContentType && headContentType.toLowerCase() !== (mimeType ?? '').toLowerCase()) {
          mimeType = headContentType
        }
      } catch (err: any) {
        if (err?.name === 'NotFound' || err?.$metadata?.httpStatusCode === 404) {
          return createErrorResponse(ErrorCodes.CONFLICT, 'Nothing has been uploaded to this link yet: PUT the file to uploadUrl first, then confirm.', 409)
        }
        console.warn('[ConfirmUpload] Could not read the object from S3:', err?.message)
        return createErrorResponse(ErrorCodes.SERVICE_UNAVAILABLE, 'The file could not be read back just now, so it was not confirmed. Try again.', 503)
      }
    }

    // Re-check bucket size and file-type rules against the actual S3 object
    // (or updated bucket rules) before confirming or metering usage.
    const sizeRefusal = enforceSignedSizeLimit(size, fileRecord.bucket.maxFileSizeBytes)
    if (sizeRefusal) {
      return (await rejectUploadedObject(fileRecord, s3Key, 'failed')) ? sizeRefusal : settledAnswer()
    }

    if (hasS3Object) {
      const rawMime = (mimeType || 'application/octet-stream').split(';')[0].trim().toLowerCase()
      const effectiveMimeType =
        rawMime === 'application/octet-stream'
          ? (inferredMimeForExtension(name) ?? rawMime)
          : rawMime
      try {
        assertBucketAccepts(fileRecord.bucket, { name, mimeType: effectiveMimeType })
      } catch (err: any) {
        if (isUploadRejected(err)) {
          if (!(await rejectUploadedObject(fileRecord, s3Key, 'failed'))) return settledAnswer()
          return createErrorResponse(uploadRefusalCode(err), err.message, err.status, { reason: err.code })
        }
        throw err
      }
    }

    // Pending signed uploads do not reserve project quota, so concurrent or
    // oversized uploads must re-check account quota against the real size.
    try {
      await assertQuotaAvailable(context.projectId, size)
    } catch (err: any) {
      if (err instanceof QuotaExceededError) {
        if (!(await rejectUploadedObject(fileRecord, s3Key, 'failed'))) return settledAnswer()
        return createErrorResponse(ErrorCodes.PLAN_LIMIT_EXCEEDED, err.message, 413)
      }
      throw err
    }

    // Another file than the one just asked about, by its size, its SHA-256 or its
    // type: asked about that one.
    if (byPolicies && (size !== uploading.size || checksumSha256 !== uploading.checksumSha256 || mimeType !== uploading.mimeType)) {
      const refused = await requireUploadRule(context, fileRecord.bucket, { name, size, mimeType, checksumSha256 })
      if (refused) {
        // One that could not be decided just now keeps its object, to be confirmed again.
        if (refused.status >= 500) return refused
        return (await rejectUploadedObject(fileRecord, s3Key, 'failed')) ? refused : settledAnswer()
      }
    }

    // Marked complete. A name that must not be written over is checked and
    // marked under its lock in one transaction: still this upload's, or the
    // upload is refused and its object removed, since its claim ran out and
    // another upload took the name meanwhile.
    const stored = {
      size,
      mimeType,
      metadata: { ...meta, status: 'complete', url, ...(etag ? { etag } : {}), ...(checksumSha256 ? { checksumSha256 } : {}) },
    }
    if (directMustNotOverwrite(fileRecord.bucket, meta.exact === true)) {
      if (!(await confirmClaim(fileRecord.bucketId, fileRecord.name, fileRecord.id, stored))) {
        if (!(await rejectUploadedObject(fileRecord, s3Key, 'conflict'))) return settledAnswer()
        return createErrorResponse(ErrorCodes.CONFLICT, fileExistsError(name).message, 409)
      }
    } else {
      const claim = await prisma.storageFile.updateMany({
        where: { id: fileRecord.id, deletedAt: null, ...NOT_COMPLETE },
        data: stored,
      })
      if (claim.count === 0) return settledAnswer()
    }

    // Its record in the project's own database, for a customer-managed project,
    // before the upload reports success.
    await recordStorageObject(context.projectId, {
      id: fileRecord.id,
      bucketId: fileRecord.bucketId,
      bucketName: fileRecord.bucket.name,
      path: name,
      size,
      mimeType,
      checksumSha256,
      etag,
      version: fileRecord.version,
      uploadedBy: fileRecord.uploadedBy,
      createdAt: fileRecord.createdAt,
    })

    // Increment quota usage before responding so immediate subsequent quota checks see the update.
    if (size) {
      await incrementStorageUsed(context.projectId, size).catch(
        (err: any) => console.warn('[Storage] Failed to increment storage usage after confirm-upload:', err?.message)
      )
    }

    return createSuccessResponse({
      id: fileRecord.id,
      name,
      path: fileRecord.path,
      url: await linkAfterUpload(context.projectId, fileRecord.bucket, context, fileRecord.id, url),
      size: Number(size),
      status: 'complete',
      ...(checksumSha256 ? { checksumSha256 } : {}),
    })
  } catch (error: any) {
    console.error('[ConfirmUpload] Error:', error)
    return createErrorResponse(ErrorCodes.INTERNAL_ERROR, 'Failed to confirm upload', 500)
  }
}

export const POST = recordedV1(handlePOST)
