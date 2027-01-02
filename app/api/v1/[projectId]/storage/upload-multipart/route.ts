export const dynamic = 'force-dynamic'

import { NextRequest } from 'next/server'
import { v1ApiMiddleware, requirePermission, requireStorageWriter, requireUploadRule, requireBucketCreator } from '@/lib/api/v1/middleware'
import { decidedByPolicies, uploadsForCreatedBucket } from '@/lib/storage/upload-access'
import { createErrorResponse, createSuccessResponse, ErrorCodes } from '@/lib/api/v1/errors'
import { prisma } from '@/lib/db'
import { assertQuotaAvailable, incrementStorageUsed, QuotaExceededError } from '@/lib/services/storageQuota'
import { getS3Client, getS3Config, isS3Configured } from '@/lib/services/s3-config'
import crypto from 'crypto'
import path from 'path'
import fs from 'fs/promises'
import os from 'os'
import { recordedV1 } from '@/lib/traffic/recorded-v1'
import { cacheControlFor, clampIsPublic } from '@/lib/storage/access-policy'
import { apiUploader, uploaderOf } from '@/lib/storage/uploader'
import { forgetFileNames, keepFileNames, storedFileName, withFileName } from '@/lib/storage/file-names'
import { isUploadRejected, inferredMimeForExtension } from '@/lib/storage/upload-policy'
import { assertBucketAccepts, uploadRefusalCode } from '@/lib/storage/file-rules'
import { confirmClaim, createClaimedRow, directMustNotOverwrite, exactObjectName, fileExistsError, nameHeld } from '@/lib/storage/object-claims'
import { linkAfterUpload } from '@/lib/storage/sql-policies'
import { objectName, storageKeyName } from '@/lib/storage/object-name'
import { recordStorageObject } from '@/lib/storage/object-metadata'
import type { EndUserSqlClaims } from '@/lib/services/rls-session'

const CHUNK_UPLOAD_DIR = process.env.CHUNK_TEMP_DIR || path.join(os.tmpdir(), 'backenly-chunks')
// Maximum total assembled file size (2 GB)
const MAX_ASSEMBLED_BYTES = parseInt(
  process.env.STORAGE_SIGNED_MAX_BYTES || String(2 * 1024 * 1024 * 1024),
  10
)
// Maximum individual chunk size (10 MB)
const MAX_CHUNK_BYTES = 10 * 1024 * 1024
// S3 takes parts of 5 MiB to 5 GiB, except the last, which may be smaller
// (https://docs.aws.amazon.com/AmazonS3/latest/userguide/qfacts.html). With the
// 10 MB cap above, every part of an S3 upload but its last is 5 to 10 MiB.
const MIN_S3_PART_BYTES = 5 * 1024 * 1024

const PART_SIZE_RULE = 'Every part except the last must be at least 5 MiB (5,242,880 bytes) and at most 10 MiB; the last may be smaller.'

/** The name S3 gives a refusal (the SDK's error name, its Code otherwise). */
function s3ErrorName(err: unknown): string {
  return String((err as { name?: unknown } | null)?.name ?? (err as { Code?: unknown } | null)?.Code ?? '')
}

/** UploadPart refusals that are the request's own mistake. */
const PART_CLIENT_ERRORS = new Set(['InvalidArgument', 'EntityTooLarge', 'BadDigest', 'InvalidDigest', 'IncompleteBody', 'MissingContentLength'])

/**
 * What uploading one part answers when S3 refuses it (UploadPart's errors),
 * and whether the upload is over. Every refusal was answered 500 with S3's own
 * message. An upload S3 no longer has is over; a mistake in the part is the
 * caller's to fix; anything else is S3's trouble, and the part can be sent again.
 */
function partRefusal(err: unknown, partNumber: number): { status: 400 | 409 | 503; code: string; message: string; reason: string; over: boolean } {
  const name = s3ErrorName(err)
  if (name === 'NoSuchUpload') {
    return {
      status: 409, code: ErrorCodes.CONFLICT, reason: 'UPLOAD_NOT_OPEN', over: true,
      message: 'This upload is no longer open in storage: it was aborted, completed or it expired. Start a new one.',
    }
  }
  if (PART_CLIENT_ERRORS.has(name)) {
    return {
      status: 400, code: ErrorCodes.BAD_REQUEST, reason: 'INVALID_PART', over: false,
      message: `S3 refused part ${partNumber} (${name}). Send the part's bytes, whole, as the request body, with a partNumber from 1 to 10,000. The upload is still open.`,
    }
  }
  return {
    status: 503, code: ErrorCodes.SERVICE_UNAVAILABLE, reason: 'STORAGE_UNAVAILABLE', over: false,
    message: `Storage could not take part ${partNumber} right now. Send it again in a moment.`,
  }
}

/**
 * What completing an S3 multipart upload answers when S3 refuses it
 * (CompleteMultipartUpload's errors: EntityTooSmall, InvalidPart,
 * InvalidPartOrder, NoSuchUpload, MalformedXML), and whether the upload is
 * over. Nothing caught these, so every one left the route as an empty 500 and
 * the upload stayed "uploading" (production audit, 2026-12-05, S9). Anything
 * else S3 answers is its own trouble: 503, try again, the upload kept as it is.
 */
function completeRefusal(err: unknown): { status: 400 | 409 | 503; code: string; message: string; reason: string; over: boolean } {
  const name = s3ErrorName(err)
  switch (name) {
    case 'EntityTooSmall':
      return {
        status: 400, code: ErrorCodes.BAD_REQUEST, reason: 'PART_TOO_SMALL', over: true,
        message: `S3 refused the parts: one before the last is smaller than 5 MiB. ${PART_SIZE_RULE} This upload has been aborted; start a new one with larger parts.`,
      }
    case 'InvalidPart':
    case 'InvalidPartOrder':
    case 'MalformedXML':
      return {
        status: 400, code: ErrorCodes.BAD_REQUEST, reason: 'INVALID_PARTS', over: false,
        message: 'S3 could not match the parts list to the uploaded parts. Send every part you uploaded, each with the ETag its upload answered, in ascending part order. The upload is still open.',
      }
    case 'NoSuchUpload':
      return {
        status: 409, code: ErrorCodes.CONFLICT, reason: 'UPLOAD_NOT_OPEN', over: true,
        message: 'This upload is no longer open in storage: it was aborted or it expired. Start a new one.',
      }
    default:
      return {
        status: 503, code: ErrorCodes.SERVICE_UNAVAILABLE, reason: 'STORAGE_UNAVAILABLE', over: false,
        message: 'Storage could not complete the upload right now. Try completing it again in a moment.',
      }
  }
}

// uploadId comes from the URL; without validation it can be `../../etc/...`
// and path.join() won't confine it. We accept ONLY UUIDs (the form we mint).
const UPLOAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function isValidUploadId(id: string): boolean {
  return typeof id === 'string' && UPLOAD_ID_RE.test(id)
}

/**
 * Resolve a chunk dir/file path and assert it stays inside CHUNK_UPLOAD_DIR.
 * Defense-in-depth alongside UUID validation; a future change to uploadId
 * format will still be caught here.
 */
function safeChunkPath(uploadId: string, partFile?: string): string | null {
  if (!isValidUploadId(uploadId)) return null
  // turbopackIgnore: runtime chunk-upload directory, absent at build time.
  const root = path.resolve(/*turbopackIgnore: true*/ CHUNK_UPLOAD_DIR)
  const target = partFile
    ? path.resolve(root, uploadId, partFile)
    : path.resolve(root, uploadId)
  const rel = path.relative(root, target)
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null
  return target
}

/** What the steps after initiate know about the caller. */
interface Caller {
  projectId: string
  apiKey: { serviceRole?: boolean | null }
  endUserId: string | null
  endUserRole?: string | null
  endUserClaims?: EndUserSqlClaims | null
}

/** The file a started upload is storing, as the bucket's rule is asked about it at each later step. */
async function uploadingOf(projectId: string, row: { id: string; name: string; size: bigint; mimeType: string | null }) {
  return {
    name: (await withFileName(projectId, { id: row.id, name: row.name })).name,
    size: row.size,
    mimeType: row.mimeType,
  }
}

/**
 * An upload that finished is a stored file, which its upload id still finds. Its
 * steps are over: aborting it removed the file, with nobody asked whether this
 * user may delete it, and so did completing it again once S3 had forgotten the
 * upload.
 */
const isStored = (row: { metadata: unknown }) => (row.metadata as { status?: unknown } | null)?.status === 'complete'

/** How long the call completing an upload keeps the others away. S3 can need minutes for a large file; a server that stopped midway lets go after this. */
const COMPLETING_MS = 10 * 60 * 1000
const BEING_COMPLETED = `coalesce(("metadata"->>'completingAt')::bigint, 0) >= $2::bigint`

/**
 * One call completes an upload. A client that asks again while S3 is still at it
 * would otherwise have two do it: the second is told the upload is gone, or is
 * refused what the first was allowed, and removes the file the first is storing.
 * False when another call has it.
 */
async function takeCompletion(fileId: string): Promise<boolean> {
  const now = Date.now()
  const taken = await prisma.$executeRawUnsafe(
    `UPDATE "storage_files" SET "metadata" = jsonb_set("metadata"::jsonb, '{completingAt}', to_jsonb($3::bigint))
      WHERE "id" = $1 AND "metadata"->>'status' = 'uploading' AND NOT (${BEING_COMPLETED})`,
    fileId,
    now - COMPLETING_MS,
    now,
  )
  return taken === 1
}

/** The completion given back, where it ended with neither a stored file nor an upload that is over: the client may ask again at once. */
async function giveBackCompletion(fileId: string): Promise<void> {
  await prisma
    .$executeRawUnsafe(`UPDATE "storage_files" SET "metadata" = "metadata"::jsonb - 'completingAt' WHERE "id" = $1 AND "metadata"->>'status' = 'uploading'`, fileId)
    .catch((err: any) => console.warn('[Multipart] The completion was not given back', { fileId, error: err?.message }))
}

/**
 * The tracking row of an upload that is over, and its name. Never a stored file,
 * nor one another call is completing: `completing` is the call that has it.
 * Answers whether it was there to forget.
 */
async function forgetUpload(projectId: string, fileId: string, { completing = false } = {}): Promise<boolean> {
  const gone = await prisma
    .$executeRawUnsafe(
      `DELETE FROM "storage_files" WHERE "id" = $1 AND coalesce("metadata"->>'status', '') <> 'complete' AND ($3::boolean OR NOT (${BEING_COMPLETED}))`,
      fileId,
      Date.now() - COMPLETING_MS,
      completing,
    )
    .catch(() => 0)
  if (gone > 0) await forgetFileNames(projectId, [fileId]).catch(() => {})
  return gone > 0
}

/** The upload with this id in this project, and its bucket: binds the two, so a caller with a valid key cannot reach another project's. */
const findUpload = (projectId: string, uploadId: string) =>
  prisma.storageFile
    .findFirst({
      where: { projectId, deletedAt: null, metadata: { path: ['uploadId'], equals: uploadId } },
      include: {
        bucket: {
          select: {
            id: true,
            name: true,
            accessPolicy: true,
            uploadPolicy: true,
            overwriteStrategy: true,
            maxFileSizeBytes: true,
          },
        },
      },
    })
    .catch(() => null)
type Upload = NonNullable<Awaited<ReturnType<typeof findUpload>>>

/** The refusal of a file over its bucket's own limit, or null. */
function enforceBucketSizeLimit(sizeBytes: bigint, maxFileSizeBytes: bigint | null | undefined) {
  if (!maxFileSizeBytes || sizeBytes <= maxFileSizeBytes) return null
  const mb = (b: bigint) => (Number(b) / (1024 * 1024)).toFixed(2)
  return createErrorResponse(
    ErrorCodes.FILE_TOO_LARGE,
    `File size (${mb(sizeBytes)}MB) exceeds bucket's maximum allowed size (${mb(maxFileSizeBytes)}MB)`,
    413,
    { reason: 'FILE_TOO_LARGE' },
  )
}

/** The refusal of an assembled file over the most any upload may be, or null. */
function assembledTooLarge(sizeBytes: bigint) {
  if (sizeBytes <= BigInt(MAX_ASSEMBLED_BYTES)) return null
  const limitGB = (MAX_ASSEMBLED_BYTES / (1024 ** 3)).toFixed(1)
  return createErrorResponse(ErrorCodes.FILE_TOO_LARGE, `File exceeds ${limitGB} GB limit`, 413, { reason: 'FILE_TOO_LARGE' })
}

/** What completing an upload that was completed before answers, its first answer lost: the same, as confirm-upload gives. */
async function storedAnswer(upload: Upload, caller: Caller) {
  const { storageService } = await import('@/lib/services/storage')
  const url = await storageService.getFileUrl(upload.id, caller.projectId).catch(() => null)
  return createSuccessResponse({
    id: upload.id,
    name: (await withFileName(caller.projectId, upload)).name,
    url: await linkAfterUpload(caller.projectId, upload.bucket, caller, upload.id, url),
    path: upload.path,
  })
}

/**
 * Every step after initiate (a part, complete, abort) is for the end user who
 * started the upload, or for a server holding a service-role key.
 */
function notTheUploader(fileRecord: { uploadedBy: string | null }, caller: Caller, step: string) {
  if (caller.apiKey.serviceRole || fileRecord.uploadedBy === caller.endUserId) return null
  return createErrorResponse(
    ErrorCodes.FORBIDDEN,
    `Only the end user who started this upload, or a server-side service key, may ${step} it.`,
    403,
  )
}

/**
 * Chunked / multipart upload for large video files.
 *
 * Three-step flow (mirrors the AWS S3 multipart API):
 *
 * 1. INITIATE  POST ?action=initiate  → returns { uploadId }
 * 2. UPLOAD    PUT  ?action=upload&uploadId=...&partNumber=1&totalParts=N  → upload chunk
 *              (at most 10 MB; with S3, every part but the last at least 5 MiB)
 * 3. COMPLETE  POST ?action=complete&uploadId=...&totalParts=N  → assemble + store
 *
 * Abort: DELETE ?uploadId=...  — cleans up temp chunks.
 *
 * When STORAGE_DRIVER=s3 the initiation step creates a real S3 multipart
 * upload and each subsequent part is uploaded directly to S3 via a pre-signed
 * URL — the server is not in the upload path for individual chunks.
 */

// ── INITIATE ──────────────────────────────────────────────────────────────────
async function handleInitiate(request: NextRequest, context: Caller & { apiKey: any }) {
  let body: any
  try { body = await request.json() } catch {
    return createErrorResponse(ErrorCodes.BAD_REQUEST, 'Request body must be JSON', 400)
  }

  const { filename, contentType: declaredType, contentLength, bucket: bucketName = 'videos' } = body
  // exact: the file's name is exactly `filename` (folders with "/"), claimed
  // now and refused (409 FILE_EXISTS) if another file holds it or is being
  // uploaded to it (lib/storage/object-claims.ts).
  const exact = body.exact === true
  const requestedPublic = body.isPublic === undefined || body.isPublic === null ? undefined : body.isPublic === true || body.isPublic === 'true'

  if (!filename || !declaredType || contentLength === undefined || contentLength === null) {
    return createErrorResponse(ErrorCodes.BAD_REQUEST, 'filename, contentType, and contentLength are required', 400)
  }
  if (typeof declaredType !== 'string') {
    return createErrorResponse(ErrorCodes.BAD_REQUEST, 'contentType must be a string', 400)
  }
  if (typeof contentLength !== 'number' || !Number.isSafeInteger(contentLength) || contentLength <= 0) {
    return createErrorResponse(ErrorCodes.BAD_REQUEST, 'contentLength must be a positive whole number of bytes', 400)
  }
  // The file's name in the bucket, kept as given (folders with "/"), as every
  // upload path keeps it (lib/storage/object-name.ts). It used to be the name
  // with every other character replaced by "_".
  const checkedName = exact ? exactObjectName(filename) : objectName(filename)
  if (typeof checkedName !== 'string') {
    return createErrorResponse(ErrorCodes.BAD_REQUEST, checkedName.message, 400, { reason: checkedName.code })
  }
  const nameInBucket: string = checkedName
  // A file sent without a type of its own has the one its extension names. Decided
  // once, here: the bucket's rules, its policies and the stored file all see the
  // same type, and the local driver checks it again when the parts are assembled.
  const contentType: string =
    declaredType === 'application/octet-stream' ? (inferredMimeForExtension(nameInBucket) ?? declaredType) : declaredType
  if (contentLength > MAX_ASSEMBLED_BYTES) {
    const limitGB = (MAX_ASSEMBLED_BYTES / (1024 ** 3)).toFixed(1)
    return createErrorResponse(ErrorCodes.BAD_REQUEST, `File exceeds ${limitGB} GB limit`, 400)
  }

  // Per-project storage quota check before initiating the upload
  try {
    await assertQuotaAvailable(context.projectId, contentLength)
  } catch (err) {
    if (err instanceof QuotaExceededError) {
      return createErrorResponse(ErrorCodes.PLAN_LIMIT_EXCEEDED, err.message, 413)
    }
    throw err
  }

  let bucketRecord = await prisma.storageBucket.findFirst({
    where: { projectId: context.projectId, name: bucketName },
  })
  if (!bucketRecord) {
    // Only the app's server creates a bucket by uploading into it; anyone else
    // is told to create it first (lib/storage/upload-access.ts).
    const creatorCheck = requireBucketCreator(context, bucketName)
    if (creatorCheck) return creatorCheck
    // An upload never opens a bucket: one it creates is private until its owner
    // sets the access policy. The server alone uploads into it, as into any
    // bucket made without saying, except the SDK's `default`.
    //
    // Buckets auto-created by this multipart route provision video formats
    // (from EXTENSION_MIME in lib/storage/upload-policy.ts) alongside the default
    // types (.jpg, .png, .pdf, .txt, .csv) so video uploads like .mp4 are accepted (#594),
    // while keeping existing buckets and non-video types supported.
    const defaultExtensions = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.pdf', '.txt', '.csv']
    const defaultMimeTypes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf', 'text/plain', 'text/csv']
    const videoExtensions = ['.mp4', '.webm', '.ogv', '.mov', '.avi']
    const videoMimeTypes = ['video/mp4', 'video/webm', 'video/ogg', 'video/quicktime', 'video/x-msvideo']

    // history: provisioned by the first upload, on the data plane, which never waits for the change lock
    bucketRecord = await prisma.storageBucket.create({
      data: {
        name: bucketName,
        projectId: context.projectId,
        isPublic: false,
        maxFileSizeBytes: BigInt(MAX_ASSEMBLED_BYTES),
        uploadPolicy: uploadsForCreatedBucket(bucketName),
        // Combine default allowed extensions with video extensions so the newly created
        // bucket accepts both general files and video formats without duplicating entries.
        allowedExtensions: Array.from(new Set([...defaultExtensions, ...videoExtensions])),
        allowedMimeTypes: Array.from(new Set([...defaultMimeTypes, ...videoMimeTypes])),
      },
    })
  }
  // The bucket says who may upload into it, before anything is started.
  const uploadRuleCheck = await requireUploadRule(context, bucketRecord, { name: nameInBucket, size: contentLength, mimeType: contentType })
  if (uploadRuleCheck) return uploadRuleCheck

  // The bucket's own limit and file types, before anything is opened on either driver.
  const sizeLimitRefusal = enforceBucketSizeLimit(BigInt(contentLength), bucketRecord.maxFileSizeBytes)
  if (sizeLimitRefusal) return sizeLimitRefusal

  try {
    assertBucketAccepts(bucketRecord, { name: nameInBucket, mimeType: contentType })
  } catch (err: any) {
    if (isUploadRejected(err)) {
      return createErrorResponse(uploadRefusalCode(err), err.message, err.status, { reason: err.code })
    }
    throw err
  }
  // The file follows its bucket unless the upload says otherwise, and never past
  // it (lib/storage/access-policy.ts).
  const isPublic = clampIsPublic(requestedPublic, bucketRecord.accessPolicy)
  // Who is sending it, recorded on the tracking row and carried to the file
  // (lib/storage/uploader.ts): the signed-in end user, else the key.
  const uploader = apiUploader(context)
  // Whether the name must not be written over: then the tracking row claims it
  // under its lock, so a second upload of it is refused now.
  const noOverwrite = directMustNotOverwrite(bucketRecord, exact)
  const claimed = <T>(storedName: string, create: (db: Pick<typeof prisma, 'storageFile'>) => Promise<T>): Promise<T> =>
    noOverwrite ? createClaimedRow(bucketRecord!.id, storedName, nameInBucket, (tx) => create(tx)) : create(prisma)
  // Asked before anything is opened, so a name already held costs nothing;
  // the claim under the lock below settles a race.
  if (noOverwrite && (await nameHeld(prisma, bucketRecord.id, await storedFileName(context.projectId, nameInBucket)))) {
    return createErrorResponse(ErrorCodes.CONFLICT, fileExistsError(nameInBucket).message, 409)
  }

  // S3 multipart initiation
  if (process.env.STORAGE_DRIVER === 's3' && isS3Configured()) {
    try {
      const { CreateMultipartUploadCommand } = await import('@aws-sdk/client-s3')
      const s3 = getS3Client()
      const { bucket: s3Bucket } = getS3Config()
      const uploadId = crypto.randomUUID()
      // The key is recorded on the platform row (its path), so a regional
      // project's names only by their stand-in (lib/storage/file-names.ts).
      // Its last part is always the cleaned file name: the key is unique by
      // its upload id, whatever the file's name in the bucket.
      const s3Key = `projects/${context.projectId}/buckets/${bucketName}/${uploadId}/${await storedFileName(context.projectId, storageKeyName(nameInBucket))}`
      // A public object says how long it may be kept, as the S3 driver's
      // uploads do (lib/services/s3Storage.ts): set here, on the object the
      // parts assemble into.
      const cacheControl = cacheControlFor(bucketRecord.accessPolicy, isPublic)
      const cmd = new CreateMultipartUploadCommand({
        Bucket: s3Bucket,
        Key: s3Key,
        ContentType: contentType,
        ...(cacheControl.startsWith('public') ? { CacheControl: cacheControl } : {}),
        Metadata: { projectId: context.projectId, bucketId: bucketRecord.id },
      })
      const { UploadId: s3UploadId } = await s3.send(cmd)

      // Store pending file record.
      // CRITICAL: `path` must equal the S3 object key (the download layer uses
      // it verbatim as the Key). Storing the shorter `{uploadId}/{filename}`
      // made completed multipart uploads undownloadable → NoSuchKey.
      const fileId = crypto.randomUUID()
      const stored = await keepFileNames(context.projectId, fileId, { name: nameInBucket, originalName: '' })
      const fileRecord = await claimed(stored.name, (db) => db.storageFile.create({
        data: {
          id: fileId,
          bucketId: bucketRecord!.id,
          projectId: context.projectId,
          name: stored.name,
          path: s3Key,
          size: BigInt(contentLength),
          mimeType: contentType,
          isPublic,
          // The end user who started it (requireStorageWriter): it may be aborted
          // by them, and the finished file is theirs under owner_only.
          uploadedBy: context.endUserId ?? null,
          metadata: { uploadId, s3UploadId, s3Key, status: 'uploading', uploader: { ...uploader }, ...(exact ? { exact: true } : {}) },
        },
      })).catch(async (claimErr: unknown) => {
        // Lost the race for the name: the upload just opened is closed again.
        if (isUploadRejected(claimErr)) {
          const { AbortMultipartUploadCommand } = await import('@aws-sdk/client-s3')
          await s3.send(new AbortMultipartUploadCommand({ Bucket: s3Bucket, Key: s3Key, UploadId: s3UploadId })).catch(() => null)
        }
        throw claimErr
      })

      return createSuccessResponse({
        uploadId,
        fileId: fileRecord.id,
        s3UploadId,
        bucket: bucketName,
        driver: 's3',
        instructions: 'Upload each part via PUT /storage/upload-multipart?action=upload&uploadId=...&partNumber=N&totalParts=N then call ?action=complete',
      })
    } catch (err: any) {
      // A name another file holds is the caller's answer, not a reason to try the local path.
      if (isUploadRejected(err)) return createErrorResponse(ErrorCodes.CONFLICT, err.message, err.status)
      console.error('[Multipart] S3 initiate error:', err)
    }
  }

  // Local temp-file fallback
  const uploadId = crypto.randomUUID()
  const chunkDir = path.join(CHUNK_UPLOAD_DIR, uploadId)
  await fs.mkdir(chunkDir, { recursive: true })

  const fileId = crypto.randomUUID()
  const stored = await keepFileNames(context.projectId, fileId, { name: nameInBucket, originalName: '' })
  try {
  await claimed(stored.name, (db) => db.storageFile.create({
    data: {
      id: fileId,
      bucketId: bucketRecord!.id,
      projectId: context.projectId,
      name: stored.name,
      path: `${uploadId}/${stored.name}`,
      size: BigInt(contentLength),
      mimeType: contentType,
      isPublic,
      uploadedBy: context.endUserId ?? null,
      metadata: { uploadId, chunkDir, status: 'uploading', contentType, bucketId: bucketRecord!.id, uploader: { ...uploader }, ...(exact ? { exact: true } : {}) },
    },
  }))
  } catch (err: any) {
    await fs.rm(chunkDir, { recursive: true, force: true }).catch(() => null)
    if (isUploadRejected(err)) return createErrorResponse(ErrorCodes.CONFLICT, err.message, err.status)
    throw err
  }

  return createSuccessResponse({
    uploadId,
    bucket: bucketName,
    driver: 'local',
    instructions: 'Upload each chunk via PUT ?action=upload&uploadId=...&partNumber=N&totalParts=N then call POST ?action=complete',
    note: process.env.STORAGE_DRIVER !== 's3' ? 'Configure STORAGE_DRIVER=s3 for production large-file support.' : undefined,
  })
}

// ── UPLOAD CHUNK ──────────────────────────────────────────────────────────────
async function handleUploadChunk(request: NextRequest, uploadId: string, partNumber: number, totalParts: number, caller: Caller) {
  const { projectId } = caller
  if (!uploadId || partNumber < 1 || totalParts < 1) {
    return createErrorResponse(ErrorCodes.BAD_REQUEST, 'uploadId, partNumber, and totalParts are required', 400)
  }
  if (!isValidUploadId(uploadId)) {
    return createErrorResponse(ErrorCodes.BAD_REQUEST, 'Invalid uploadId', 400)
  }
  // partNumber bounded to a sane range — prevents 0-padded filenames being
  // crafted to escape via prefix tricks (defense-in-depth alongside isValidUploadId).
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10_000) {
    return createErrorResponse(ErrorCodes.BAD_REQUEST, 'partNumber out of range', 400)
  }
  if (!Number.isInteger(totalParts) || totalParts < 1 || totalParts > 10_000) {
    return createErrorResponse(ErrorCodes.BAD_REQUEST, 'totalParts out of range', 400)
  }

  // The fileRecord lookup binds uploadId ↔ projectId, so a caller with a
  // valid API key can't write into another tenant's session.
  const fileRecord = await findUpload(projectId, uploadId)
  if (!fileRecord) {
    return createErrorResponse(ErrorCodes.NOT_FOUND, 'Upload session not found', 404)
  }
  const notYours = notTheUploader(fileRecord, caller, 'add a part to')
  if (notYours) return notYours
  if (isStored(fileRecord)) return createErrorResponse(ErrorCodes.CONFLICT, 'This upload is complete, so it takes no more parts.', 409)
  // The bucket's rule as it is now: one changed to server_only since the
  // upload started takes no more parts from an end user.
  const uploadRuleCheck = await requireUploadRule(
    caller,
    fileRecord.bucket,
    decidedByPolicies(fileRecord.bucket.uploadPolicy) ? await uploadingOf(projectId, fileRecord) : null,
  )
  if (uploadRuleCheck) return uploadRuleCheck

  const chunkBuffer = Buffer.from(await request.arrayBuffer())
  if (chunkBuffer.length > MAX_CHUNK_BYTES) {
    return createErrorResponse(ErrorCodes.BAD_REQUEST, `Chunk exceeds ${MAX_CHUNK_BYTES / (1024 * 1024)} MB limit`, 400)
  }

  // S3: upload part only when this upload session was initiated on S3 (local
  // fallback sessions omit s3UploadId/s3Key and must write chunks locally).
  const meta: any = fileRecord.metadata || {}
  if (process.env.STORAGE_DRIVER === 's3' && isS3Configured() && meta.s3UploadId && meta.s3Key) {
    // S3 refuses to complete an upload with a part before the last under
    // 5 MiB: said at the part, not after every part is sent.
    if (partNumber < totalParts && chunkBuffer.length < MIN_S3_PART_BYTES) {
      return createErrorResponse(
        ErrorCodes.BAD_REQUEST,
        `Part ${partNumber} of ${totalParts} is ${chunkBuffer.length.toLocaleString('en-US')} bytes. ${PART_SIZE_RULE}`,
        400,
        { reason: 'PART_TOO_SMALL' },
      )
    }
    try {
      const { UploadPartCommand } = await import('@aws-sdk/client-s3')
      const s3 = getS3Client()
      const { bucket: s3Bucket } = getS3Config()
      const result = await s3.send(new UploadPartCommand({
        Bucket: s3Bucket,
        Key: meta.s3Key,
        UploadId: meta.s3UploadId,
        PartNumber: partNumber,
        Body: chunkBuffer,
      }))
      return createSuccessResponse({ partNumber, etag: result.ETag, uploaded: chunkBuffer.length })
    } catch (err: unknown) {
      const refusal = partRefusal(err, partNumber)
      console.warn(`[Multipart] S3 refused part ${partNumber} of upload ${uploadId}: ${refusal.reason}`, (err as { message?: string } | null)?.message)
      // An upload S3 no longer has ends as an abort does: its tracking row and name gone.
      if (refusal.over) await forgetUpload(projectId, fileRecord.id)
      return createErrorResponse(refusal.code, refusal.message, refusal.status, { reason: refusal.reason })
    }
  }

  // Local: write chunk to temp dir. Resolve + confine; reject if escape.
  const chunkDir = safeChunkPath(uploadId)
  const chunkPath = safeChunkPath(uploadId, `part_${String(partNumber).padStart(5, '0')}`)
  if (!chunkDir || !chunkPath) {
    return createErrorResponse(ErrorCodes.BAD_REQUEST, 'Invalid chunk path', 400)
  }
  await fs.mkdir(chunkDir, { recursive: true })
  await fs.writeFile(chunkPath, chunkBuffer)

  return createSuccessResponse({ partNumber, uploaded: chunkBuffer.length })
}

// ── COMPLETE ──────────────────────────────────────────────────────────────────
async function handleComplete(request: NextRequest, uploadId: string, totalParts: number, caller: Caller) {
  const { projectId } = caller
  if (!uploadId || totalParts < 1) {
    return createErrorResponse(ErrorCodes.BAD_REQUEST, 'uploadId and totalParts are required', 400)
  }
  if (!isValidUploadId(uploadId)) {
    return createErrorResponse(ErrorCodes.BAD_REQUEST, 'Invalid uploadId', 400)
  }
  if (!Number.isInteger(totalParts) || totalParts > 10_000) {
    return createErrorResponse(ErrorCodes.BAD_REQUEST, 'totalParts out of range', 400)
  }

  const fileRecord = await findUpload(projectId, uploadId)

  if (!fileRecord) {
    return createErrorResponse(ErrorCodes.NOT_FOUND, 'Upload session not found', 404)
  }
  const notYours = notTheUploader(fileRecord, caller, 'complete')
  if (notYours) return notYours
  if (isStored(fileRecord)) return storedAnswer(fileRecord, caller)
  // Completing puts the file in its bucket, so the bucket's rule as it is now
  // decides, as it did for each part.
  const uploading = decidedByPolicies(fileRecord.bucket.uploadPolicy) ? await uploadingOf(projectId, fileRecord) : null
  const uploadRuleCheck = await requireUploadRule(caller, fileRecord.bucket, uploading)
  if (uploadRuleCheck) return uploadRuleCheck

  if (!(await takeCompletion(fileRecord.id))) {
    const now = await findUpload(projectId, uploadId)
    if (now && isStored(now)) return storedAnswer(now, caller)
    return createErrorResponse(ErrorCodes.CONFLICT, 'This upload is already being completed. Ask again in a moment.', 409)
  }
  try {
    return await finishUpload(request, uploadId, totalParts, caller, fileRecord, uploading)
  } finally {
    await giveBackCompletion(fileRecord.id)
  }
}

/** The rest of completing an upload, for the one call that has it (takeCompletion). `uploading`: the file as policies are asked about it, where they decide. */
async function finishUpload(
  request: NextRequest,
  uploadId: string,
  totalParts: number,
  caller: Caller,
  fileRecord: Upload,
  uploading: Awaited<ReturnType<typeof uploadingOf>> | null,
) {
  const { projectId } = caller
  const meta: any = fileRecord.metadata || {}

  // S3: complete multipart upload
  if (process.env.STORAGE_DRIVER === 's3' && isS3Configured() && meta.s3UploadId) {
    let etags: any[] = []
    try {
      const body = await request.json()
      etags = body.parts || []
    } catch {
      return createErrorResponse(ErrorCodes.BAD_REQUEST, 'Body must be { parts: [{ partNumber, etag }] }', 400)
    }
    if (!Array.isArray(etags) || etags.length === 0) {
      return createErrorResponse(ErrorCodes.BAD_REQUEST, 'Body must be { parts: [{ partNumber, etag }] }, one entry for each part uploaded.', 400)
    }

    const { CompleteMultipartUploadCommand, AbortMultipartUploadCommand } = await import('@aws-sdk/client-s3')
    const s3 = getS3Client()
    const { bucket: s3Bucket } = getS3Config()
    const completeCmd = new CompleteMultipartUploadCommand({
      Bucket: s3Bucket,
      Key: meta.s3Key,
      UploadId: meta.s3UploadId,
      MultipartUpload: { Parts: etags.map(p => ({ PartNumber: p.partNumber, ETag: p.etag })) },
    })
    let completed: { ETag?: string }
    try {
      completed = await s3.send(completeCmd)
    } catch (err: unknown) {
      const refusal = completeRefusal(err)
      console.warn(`[Multipart] S3 refused to complete upload ${uploadId}: ${refusal.reason}`, (err as { message?: string } | null)?.message)
      // An upload that can no longer complete ends as an abort does: S3 told
      // to drop the parts, the tracking row and its name gone.
      if (refusal.over) {
        await s3.send(new AbortMultipartUploadCommand({ Bucket: s3Bucket, Key: meta.s3Key, UploadId: meta.s3UploadId })).catch(() => null)
        await forgetUpload(projectId, fileRecord.id, { completing: true })
      }
      return createErrorResponse(refusal.code, refusal.message, refusal.status, { reason: refusal.reason })
    }

    // The size given at initiate is only what the client said, and S3 takes parts
    // adding up to any other. The limits, the plan's storage and the project's
    // policies are asked about the file S3 put together, which is nobody's to read
    // until its row says it is stored. One that cannot be measured or checked is
    // not stored: S3 has closed the upload, so completing it again cannot help.
    let size = fileRecord.size
    let refused: Awaited<ReturnType<typeof requireUploadRule>> = null
    const { DeleteObjectCommand, HeadObjectCommand } = await import('@aws-sdk/client-s3')
    try {
      const head = await s3.send(new HeadObjectCommand({ Bucket: s3Bucket, Key: meta.s3Key }))
      if (typeof head.ContentLength !== 'number') throw new Error('S3 gave no size')
      size = BigInt(head.ContentLength)
      refused = assembledTooLarge(size) ?? enforceBucketSizeLimit(size, fileRecord.bucket.maxFileSizeBytes)
      if (!refused) await assertQuotaAvailable(projectId, size)
      if (!refused && uploading && !caller.apiKey.serviceRole && size !== fileRecord.size) {
        refused = await requireUploadRule(caller, fileRecord.bucket, { ...uploading, size })
      }
    } catch (err) {
      if (err instanceof QuotaExceededError) {
        refused = createErrorResponse(ErrorCodes.PLAN_LIMIT_EXCEEDED, err.message, 413)
      } else {
        console.warn('[Multipart] The completed file could not be checked', { uploadId, error: (err as { message?: string } | null)?.message })
        refused = createErrorResponse(ErrorCodes.SERVICE_UNAVAILABLE, 'The file could not be read back, so it was not stored. Upload it again.', 503)
      }
    }
    if (refused) {
      await s3.send(new DeleteObjectCommand({ Bucket: s3Bucket, Key: meta.s3Key })).catch(() => null)
      await forgetUpload(projectId, fileRecord.id, { completing: true })
      return refused
    }

    // Real, resolvable URL — `path` equals the S3 key so getFileUrl presigns
    // (or returns the public CDN URL for) the exact assembled object. The old
    // hardcoded `{bucket}.s3.amazonaws.com` URL was wrong on Backblaze/R2 and
    // inaccessible for private buckets.
    const { storageService } = await import('@/lib/services/storage')
    let url: string | null = null
    try {
      url = await storageService.getFileUrl(fileRecord.id, projectId)
    } catch (err: any) {
      console.warn('[Multipart] Could not generate file URL:', err?.message)
    }
    // Marked complete. A name that must not be written over is checked and
    // marked under its lock in one transaction: still this upload's, or the
    // upload is refused and its object removed, since its claim ran out and
    // another upload took the name meanwhile (lib/storage/object-claims.ts).
    const stored = { size, metadata: { ...meta, url, status: 'complete', ...(completed.ETag ? { etag: completed.ETag } : {}) } }
    const kept = directMustNotOverwrite(fileRecord.bucket, meta.exact === true)
      ? await confirmClaim(fileRecord.bucketId, fileRecord.name, fileRecord.id, stored)
      : (await prisma.storageFile.update({ where: { id: fileRecord.id }, data: stored }), true)
    if (!kept) {
      const { DeleteObjectCommand } = await import('@aws-sdk/client-s3')
      await s3.send(new DeleteObjectCommand({ Bucket: s3Bucket, Key: meta.s3Key })).catch(() => null)
      await prisma.storageFile.update({ where: { id: fileRecord.id }, data: { deletedAt: new Date(), metadata: { ...meta, status: 'conflict' } } })
      return createErrorResponse(ErrorCodes.CONFLICT, fileExistsError((await withFileName(projectId, fileRecord)).name).message, 409)
    }
    // Its record in the project's own database, for a customer-managed
    // project, before the upload reports success (lib/storage/object-metadata.ts).
    const name = (await withFileName(projectId, fileRecord)).name
    await recordStorageObject(projectId, {
      id: fileRecord.id,
      bucketId: fileRecord.bucketId,
      bucketName: fileRecord.bucket.name,
      path: name,
      size,
      mimeType: fileRecord.mimeType,
      etag: completed.ETag ?? null,
      version: fileRecord.version,
      uploadedBy: fileRecord.uploadedBy,
      createdAt: fileRecord.createdAt,
    })
    // Track storage usage (non-blocking)
    if (size) {
      incrementStorageUsed(projectId, size).catch(
        (err: any) => console.warn('[Storage] Failed to increment storage usage:', err?.message)
      )
    }
    return createSuccessResponse({
      id: fileRecord.id,
      name,
      url: await linkAfterUpload(projectId, fileRecord.bucket, caller, fileRecord.id, url),
      path: fileRecord.path,
    })
  }

  // Local: assemble chunks into final file. We re-derive the chunk dir from
  // the validated uploadId — ignore meta.chunkDir, which used to be trusted
  // from the DB (still attacker-influenceable if a session was tampered).
  const { storageService } = await import('@/lib/services/storage')
  const chunkDir = safeChunkPath(uploadId)
  if (!chunkDir) {
    return createErrorResponse(ErrorCodes.BAD_REQUEST, 'Invalid uploadId', 400)
  }

  const bucket = await prisma.storageBucket.findUnique({ where: { id: fileRecord.bucketId } })
  if (!bucket) {
    return createErrorResponse(ErrorCodes.NOT_FOUND, 'Bucket not found', 404)
  }

  // Check the real size on disk first using fs.stat across all chunk files.
  // The contentLength sent at initiate is only what the client declared;
  // summing actual bytes on disk guards against oversized payloads before writing to destination.
  const chunkPaths: string[] = []
  let realTotalBytes = BigInt(0)
  for (let i = 1; i <= totalParts; i++) {
    const chunkPath = safeChunkPath(uploadId, `part_${String(i).padStart(5, '0')}`)
    if (!chunkPath) {
      return createErrorResponse(ErrorCodes.BAD_REQUEST, `Invalid chunk part ${i}`, 400)
    }
    try {
      // Measure real chunk size on disk and track total bytes
      const st = await fs.stat(chunkPath)
      realTotalBytes += BigInt(st.size)
      chunkPaths.push(chunkPath)
    } catch {
      return createErrorResponse(ErrorCodes.BAD_REQUEST, `Missing chunk part ${i}`, 400)
    }
  }

  /**
   * Helper to clean up temporary chunks from disk and remove the pending tracking row
   * from the database whenever an upload is rejected or fails during complete.
   */
  const cleanupRefusal = async () => {
    // Awaited: the answer says the chunks are gone, so they are gone before it is sent.
    await fs.rm(chunkDir, { recursive: true, force: true }).catch(() => null)
    await prisma.storageFile.delete({ where: { id: fileRecord.id } }).catch(() => null)
    await forgetFileNames(projectId, [fileRecord.id]).catch(() => {})
  }

  // The project's policies were asked about the size given at initiate: where
  // the parts add up to another, they are asked about that one.
  if (uploading && realTotalBytes !== fileRecord.size) {
    const refused = await requireUploadRule(caller, fileRecord.bucket, { ...uploading, size: realTotalBytes })
    if (refused) {
      await cleanupRefusal()
      return refused
    }
  }

  // Check real total size against the 2 GB max assembled limit
  const overMaximum = assembledTooLarge(realTotalBytes)
  if (overMaximum) {
    await cleanupRefusal()
    return overMaximum
  }

  // Check real total size against the bucket's own limit
  const localLimitRefusal = enforceBucketSizeLimit(realTotalBytes, bucket.maxFileSizeBytes)
  if (localLimitRefusal) {
    await cleanupRefusal()
    return localLimitRefusal
  }

  // Check project quota against the real total bytes
  try {
    await assertQuotaAvailable(projectId, realTotalBytes)
  } catch (err: any) {
    await cleanupRefusal()
    if (err instanceof QuotaExceededError) {
      return createErrorResponse(ErrorCodes.PLAN_LIMIT_EXCEEDED, err.message, 413)
    }
    throw err
  }
  const targetName = (await withFileName(projectId, fileRecord)).name
  const mimeType = fileRecord.mimeType || 'application/octet-stream'

  let storedFile: { id: string; name: string; path: string; url: string; size: bigint }
  try {
    const uploadOptions = {
      isPublic: fileRecord.isPublic,
      projectId,
      uploadedBy: fileRecord.uploadedBy ?? undefined,
      uploader: uploaderOf(fileRecord) ?? undefined,
      // The name this upload claimed at initiate, held by its tracking row.
      exact: meta.exact === true || decidedByPolicies(fileRecord.bucket.uploadPolicy),
      claimedBy: fileRecord.id,
      // What the bucket's limits and the project's policies were just asked about.
      expectedBytes: realTotalBytes,
    }
    if (storageService.uploadFromChunks) {
      storedFile = await storageService.uploadFromChunks(bucket.id, chunkPaths, { name: targetName, mimeType }, uploadOptions)
    } else {
      // A driver that cannot take chunks from disk (S3, when its own multipart
      // could not start and the parts landed here) keeps the buffered path and
      // its 100 MB limit, as before.
      const parts: Buffer[] = []
      for (const chunkPath of chunkPaths) parts.push(await fs.readFile(chunkPath))
      storedFile = await storageService.uploadFile(bucket.id, { name: targetName, buffer: Buffer.concat(parts), mimeType }, uploadOptions)
    }
  } catch (error: any) {
    // After a refusal, remove the chunk directory and the pending row, as the abort handler does.
    await cleanupRefusal()

    if (isUploadRejected(error)) {
      return createErrorResponse(uploadRefusalCode(error), error.message, error.status, { reason: error.code })
    }

    throw error
  }

  // Clean up temp chunks
  fs.rm(chunkDir, { recursive: true, force: true }).catch(() => null)

  // uploadFromChunks wrote the REAL row (correct path, quota counted inside it).
  // The pending tracking row is deleted, not kept: updating it in place left
  // an active second row whose path `${uploadId}/${filename}` no reader can
  // serve, and the extra incrementStorageUsed here counted the same bytes a
  // second time. The id handed back is the row downloads actually resolve.
  await prisma.storageFile.delete({ where: { id: fileRecord.id } }).catch(
    (err: any) => console.warn('[Multipart] Could not remove pending record:', err?.message)
  )
  await forgetFileNames(projectId, [fileRecord.id]).catch(() => {})

  return createSuccessResponse({
    id: storedFile.id,
    name: storedFile.name,
    url: await linkAfterUpload(projectId, bucket, caller, storedFile.id, storedFile.url),
    path: storedFile.path,
    size: Number(realTotalBytes),
  })
}

// ── Route dispatcher ───────────────────────────────────────────────────────────

async function handlePOST(request: NextRequest, props: { params: Promise<{ projectId: string }> }) {
  const params = await props.params;
  const middleware = await v1ApiMiddleware(request, params)
  if (middleware.response) return middleware.response
  const { context } = middleware
  const permCheck = requirePermission(context, ['write', 'admin'])
  if (permCheck) return permCheck
  const writerCheck = requireStorageWriter(context)
  if (writerCheck) return writerCheck

  const action = request.nextUrl.searchParams.get('action')

  if (action === 'initiate') {
    return handleInitiate(request, context)
  }

  if (action === 'complete') {
    const uploadId = request.nextUrl.searchParams.get('uploadId') || ''
    const totalParts = parseInt(request.nextUrl.searchParams.get('totalParts') || '0', 10)
    return handleComplete(request, uploadId, totalParts, context)
  }

  return createErrorResponse(ErrorCodes.BAD_REQUEST, 'Use ?action=initiate or ?action=complete', 400)
}

async function handlePUT(request: NextRequest, props: { params: Promise<{ projectId: string }> }) {
  const params = await props.params;
  const middleware = await v1ApiMiddleware(request, params)
  if (middleware.response) return middleware.response
  const { context } = middleware
  const permCheck = requirePermission(context, ['write', 'admin'])
  if (permCheck) return permCheck
  const writerCheck = requireStorageWriter(context)
  if (writerCheck) return writerCheck

  const uploadId = request.nextUrl.searchParams.get('uploadId') || ''
  const partNumber = parseInt(request.nextUrl.searchParams.get('partNumber') || '0', 10)
  const totalParts = parseInt(request.nextUrl.searchParams.get('totalParts') || '0', 10)

  return handleUploadChunk(request, uploadId, partNumber, totalParts, context)
}

async function handleDELETE(request: NextRequest, props: { params: Promise<{ projectId: string }> }) {
  const params = await props.params;
  const middleware = await v1ApiMiddleware(request, params)
  if (middleware.response) return middleware.response
  const { context } = middleware
  // Aborting removes the upload's file record, so it is held to what writing
  // is: the write permission, from the end user who started the upload or a
  // service-role key.
  const permCheck = requirePermission(context, ['write', 'admin'])
  if (permCheck) return permCheck
  const writerCheck = requireStorageWriter(context)
  if (writerCheck) return writerCheck

  const uploadId = request.nextUrl.searchParams.get('uploadId') || ''
  if (!uploadId) return createErrorResponse(ErrorCodes.BAD_REQUEST, 'uploadId is required', 400)
  if (!isValidUploadId(uploadId)) return createErrorResponse(ErrorCodes.BAD_REQUEST, 'Invalid uploadId', 400)

  const fileRecord = await prisma.storageFile.findFirst({
    where: { projectId: context.projectId, metadata: { path: ['uploadId'], equals: uploadId } },
  }).catch(() => null)

  if (fileRecord) {
    const notYours = notTheUploader(fileRecord, context, 'abort')
    if (notYours) return notYours
    if (isStored(fileRecord)) {
      return createErrorResponse(ErrorCodes.CONFLICT, 'This upload is complete, so there is nothing to abort. To remove the file, delete it.', 409)
    }
  }

  if (fileRecord) {
    // Not one another call has stored, or is storing, since it was read above.
    if (!(await forgetUpload(context.projectId, fileRecord.id)) && (await prisma.storageFile.count({ where: { id: fileRecord.id } })) > 0) {
      return createErrorResponse(ErrorCodes.CONFLICT, 'This upload is being completed, so it was not aborted. To remove the file, delete it.', 409)
    }
    const meta: any = fileRecord.metadata || {}
    // Abort S3 multipart upload if applicable.
    // Previously this built `new S3Client({ region })` with NO endpoint and NO
    // credentials — so on Backblaze/R2 it pointed at AWS and silently failed,
    // leaking incomplete multipart uploads (which providers bill for). Use the
    // shared, fully-configured client.
    if (process.env.STORAGE_DRIVER === 's3' && meta.s3UploadId && meta.s3Key && isS3Configured()) {
      const { AbortMultipartUploadCommand } = await import('@aws-sdk/client-s3')
      const s3 = getS3Client()
      const { bucket: s3Bucket } = getS3Config()
      await s3.send(new AbortMultipartUploadCommand({
        Bucket: s3Bucket,
        Key: meta.s3Key,
        UploadId: meta.s3UploadId,
      })).catch(() => null)
    }
    // Clean up local temp dir — re-derive via safeChunkPath, ignore meta.chunkDir.
    const cleanupDir = safeChunkPath(uploadId)
    if (cleanupDir) {
      fs.rm(cleanupDir, { recursive: true, force: true }).catch(() => null)
    }
  }

  return createSuccessResponse({ aborted: true, uploadId })
}

export const POST = recordedV1(handlePOST)
export const PUT = recordedV1(handlePUT)
export const DELETE = recordedV1(handleDELETE)
